/**
 * Co-Author prompt assembly (CA-6).
 *
 * Builds the editor prompt the model sees, plus the tool set it calls. Pure —
 * all state comes in through {@link ChatModeAssembleInput.loaders}. Tools
 * propose edits (they never write); the user commits via the Apply RPC (CA-7).
 *
 * Prompt shape (what the model sees, via `prompt.finalPayload.messages` — the
 * only field the executor's `toSdkMessages` reads):
 *   1. system: base editor prompt + available-skills catalog + current card (profile.md + greetings)
 *      [+ the chat's BOUND lorebook entries as read-only reference, when any are bound — CA-13]
 *   2. user/assistant pairs: the chat's own last-N messages (conversation history)
 *
 * Lore is NOT RP keyword activation here. Co-author is an editor, not a
 * roleplay: the user curates which lorebooks feed the editor via the
 * right-panel picker (the same resolveContext-over-an-explicit-id-list pattern
 * the AI-assistant lorebook-writer uses), and those books' enabled entries are
 * rendered into the system message as read-only reference (never an edit
 * target — tools propose only profile/greetings). The activation-engine trace
 * fields stay empty; the trace UI simply shows fewer rows.
 */

import type { Attachment, CharacterId, ChatBranchId, ChatId, LoreEntryId, TrackerTemplate } from "@vibe-tavern/domain";
import { attachmentPromptTokens, brandId, promptVisibleAttachmentsOf, readTrackerTemplate } from "@vibe-tavern/domain";
import type { AssemblePromptResponse } from "@vibe-tavern/domain";
import type { ChatModeAssembleInput, ChatModeAssembleResult, CoauthorContextItem, CoauthorBoundResources } from "./chat-mode-strategy.js";
import { buildCoauthorTools } from "./coauthor-tools.js";
import { buildCoauthorWorkingDocument } from "./coauthor-working-document.js";
import { buildCoauthorCardBaseline } from "../coauthor/card-baseline.js";
import { renderReviewOutcomeSection } from "../agent/agent-review-outcome-lines.js";
import { isLoreWorkActive } from "../coauthor/lore/lore-work-trigger.js";
import { countHistoryPieces, estimateTokens, measureHistoryInputTokens, planHistoryCompaction, setModelHint, PROMPT_LAYER_ID } from "@vibe-tavern/prompt-pipeline";
import type { ToolCallPart, ToolResultPart } from "ai";
import { asToolProviderOptions } from "../../infrastructure/ai/tool-call-provider-options.js";
import { dirname } from "node:path";
import { getCoauthorModule, isSeedModule } from "../coauthor/modules/module-registry.js";
import { loadPromptAsset } from "../../shared/prompt-asset-loader.js";
import { resolveServicePromptText } from "../service-prompts/service-prompt-resolver.js";
import { resolveSummaryPrompt } from "../prompt/summary-prompt.js";
import type { SkillCatalogEntry } from "../coauthor/skills/skill-scanner.js";

/** The assembled co-author history message shape (matches SDK message parts
 *  one-to-one). Tool calls/results use the SDK v6 field names: a tool call
 *  carries `input` (the parsed args), a tool result carries `output`. Earlier
 *  these were built with `args`/`result` names and the mismatch was masked by
 *  `as any` at the provider mapping layer — so the provider silently dropped
 *  them. Typed here so the compiler catches any future drift. Exported so the
 *  TC-6 token-count backfill can map rows through the SAME derivation. */
export type CoauthorHistoryMessage =
  | { role: "user" | "assistant"; content: string; toolCalls?: ToolCallPart[]; attachments?: Attachment[]; messageId?: string }
  | { role: "tool"; content: ToolResultPart[] };

/**
 * Render the 'Available skills' catalog section (Wave 2 / CTX-S4). Metadata
 * only — id, description, and the portable root-relative manifest path the
 * model reads via `read_skill_file`. No skill BODY is loaded eagerly; the
 * model matches the request, reads the relevant SKILL.md, and follows links to
 * assets/references only as needed. Empty string when no skills are available
 * (the section is omitted entirely so the prompt is unchanged for a fresh
 * install with no built-ins).
 *
 * forks: 2 — 1) renderExperienceCopilotSkillCatalog (interactive/copilot/
 * experience-copilot-module.ts, copilot-local so its wording can diverge),
 * 2) renderAgentSkillCatalog (agent/agent-prompt.ts, the AS-7 generic twin,
 * currently byte-identical to copy 1). Per the fork rule a THIRD occurrence
 * must be surfaced to the owner with a unification proposal.
 */
function renderSkillCatalog(entries: readonly SkillCatalogEntry[], primarySkillIds?: readonly string[]): string {
  if (entries.length === 0) return "";
  const lines = [
    "# Available skills (Agent Skills flow)",
    "Skills are loaded on demand, IDE/CLI-style. To use one: pick the skill whose description matches the user's request, call `read_skill_file` with its manifest `path` to read its `SKILL.md`, obey that workflow, and read only the referenced assets/references the current task actually needs. Do NOT read a skill you do not need.",
  ];
  if (primarySkillIds && primarySkillIds.length > 0) {
    lines.push("", `Primary skill for this mode: ${primarySkillIds.map((id) => `**${id}**`).join(", ")}`);
  }
  lines.push(
    "",
    ...entries.map((e) => {
      const shadow = e.shadowsBuiltin ? " (user override of built-in)" : "";
      const desc = e.description.trim() || "(no description)";
      return `- **${e.id}**${shadow} — ${desc}  → read \`${e.rootRelativeManifestPath}\``;
    }),
  );
  return lines.join("\n");
}

/** Render the current card (profile.md + greetings) as read-only context for the model. */
function renderCurrentCard(profileMd: string, character: { firstMessage: string | null; alternateGreetings: string[] }): string {
  const greetings = [character.firstMessage ?? "", ...character.alternateGreetings];
  const greetingLines = greetings.map((g, i) => {
    const label = i === 0 ? "PRIMARY (firstMessage)" : `ALT ${i}`;
    return `### Greeting ${label}\n${g || "(empty)"}`;
  });
  return [`# Current profile.md`, "```yaml", profileMd, "```", "", "# Current greetings", ...greetingLines].join("\n");
}

/**
 * Render the character's current tracker template as read-only context
 * (CT-11), directly after {@link renderCurrentCard}'s card block. Fenced JSON
 * when a template exists and `none` otherwise. The delegate, not the Co-Author,
 * uses this as its refine base. The CALLER gates this on the module's tool set
 * — a module without `set_tracker_template` never sees the section, so its
 * prompt stays byte-identical to pre-CT-7a.
 */
function renderTrackerTemplateSection(template: TrackerTemplate | null): string {
  return [
    "# Current tracker template",
    "The tracker-template delegate uses this as the refine base when you call `set_tracker_template` with `action: \"refine\"`. Describe the requested change in the tool input; do not emit template JSON yourself.",
    ...(template === null ? ["none"] : ["```json", JSON.stringify(template, null, 2), "```"]),
  ].join("\n");
}

/** Render the supplied editor's authoritative review outcomes and card save state. */
function renderEditorReviewState(editorState: NonNullable<ChatModeAssembleInput["coauthorEditorState"]>): string {
  return [
    "# Editor review and save state",
    `- card buffer: ${editorState.card.cardClean ? "saved" : "unsaved"}`,
    "",
    ...renderReviewOutcomeSection(editorState.review),
  ].join("\n");
}

/** Render the chat's pinned Level-1 context entities as read-only reference
 *  blocks (CE-C1; generalizes CA-13's lorebook-only section). Each item is
 *  tagged with its kind so a mixed character/persona/lorebook/script set is
 *  unambiguous to the model. Empty string when nothing is pinned — so the
 *  section is omitted entirely and the prompt is unchanged. */
function renderContextBlocks(items: CoauthorContextItem[]): string {
  if (items.length === 0) return "";
  const TYPE_TAG = {
    character: "Character",
    persona: "Persona",
    lorebook: "Lorebook",
    script: "Script",
  } as const;
  const blocks = items.map((it) => {
    const title = it.title?.trim() ? it.title.trim() : "(untitled)";
    return `## [${TYPE_TAG[it.type]}] ${title}\n${it.content}`;
  });
  return ["# Pinned context (read-only reference — do NOT edit)", ...blocks].join("\n");
}

/** CE-C2: bound-lorebook awareness — names plus entry title/ID pairs (a
 * compact table of contents). IDs are intentionally visible: CE-B1's
 * cross-turn edit and re-delegation tools take a persisted `entryId`, so a
 * title alone leaves the model unable to target the entry. Entry CONTENT is
 * still NOT injected (that is Level 1 when the user pins the book). */
function renderBoundLorebooksAwareness(lorebooks: CoauthorBoundResources["lorebooks"]): string {
  if (lorebooks.length === 0) return "";
  const blocks = lorebooks.map((lb) => {
    const entries = lb.entries.length > 0
      ? lb.entries.map((entry) => `  - ${entry.title} [entryId: ${entry.id}]`).join("\n")
      : "  (no enabled entries)";
    return `## ${lb.name}\n${entries}`;
  });
  return [
    "# Bound lorebooks (awareness — titles + stable entry IDs only; use the shown entryId for an existing entry; ask the user to pin a book for full content)",
    ...blocks,
  ].join("\n");
}

/** CE-C3: bound-script awareness — name + description (summary) only. The
 *  script CODE is NOT injected; if the model needs it, the user pins the
 *  script as Level-1 context. */
function renderBoundScriptsAwareness(scripts: CoauthorBoundResources["scripts"]): string {
  if (scripts.length === 0) return "";
  const blocks = scripts.map((sc) => {
    const summary = sc.summary || "(no description)";
    return `## ${sc.name}\n${summary}`;
  });
  return [
    "# Bound scripts (awareness — summaries only; ask the user to pin a script for its full code)",
    ...blocks,
  ].join("\n");
}

/** The row shape {@link buildCoauthorHistoryMessages} reads — satisfied by
 *  the db MessageStore's Message (the assemble loader's rows and the TC-6
 *  backfill's rows alike), so both read the same mapping. */
export interface CoauthorHistorySourceRow {
  id: string;
  role: string;
  content: string;
  attachmentsJson?: string | null;
  toolCalls?: Array<{ id: string; name: string; args: unknown; providerOptions?: unknown }> | null;
  toolCallId?: string | null;
}

/** Whether a message row rides the co-author history — the ONE role filter,
 *  shared by the assembly and the TC-6 backfill (never a second copy). */
export function isCoauthorHistoryRole(role: string): boolean {
  return role === "user" || role === "assistant" || role === "tool";
}

/**
 * ONE derivation of the DB-row → co-author history mapping (TOKEN_COUNT_ONCE_
 * PLAN TC-3, extracted for TC-6): the prompt assembly and the token-count
 * backfill both map message rows through here, so the counted pieces and the
 * sent text can never drift apart. Role filter + tool-name resolution + the
 * SDK v6 part shapes, byte-identical to the inline code this replaced. Tool
 * results wrap the persisted string as a text output; a tool result's NAME
 * comes from the owning assistant's toolCalls (the carrier assistant is
 * always co-located — the tool-call/result pair invariant forbids splitting
 * them), which Google requires non-empty on `function_response.name`.
 */
export function buildCoauthorHistoryMessages(
  msgs: ReadonlyArray<CoauthorHistorySourceRow>,
): CoauthorHistoryMessage[] {
  const historyMsgs = msgs.filter((m) => isCoauthorHistoryRole(m.role));
  const toolNameById = new Map<string, string>();
  for (const m of historyMsgs) {
    if (m.toolCalls) {
      for (const tc of m.toolCalls) toolNameById.set(tc.id, tc.name);
    }
  }
  return historyMsgs.map((m): CoauthorHistoryMessage => {
    if (m.role === "tool") {
      // SDK v6 ToolResultPart.output is a discriminated union
      // (`{type:'text',value}` | `{type:'json',value}` | ...) — a plain
      // string is NOT valid. Wrap the persisted string result as a text
      // output.
      return {
        role: "tool",
        content: [{
          type: "tool-result",
          toolCallId: m.toolCallId ?? "",
          toolName: toolNameById.get(m.toolCallId ?? "") ?? "",
          output: { type: "text", value: m.content },
        }],
      };
    }
    // SDK v6 ToolCallPart: `input` (the parsed args), not `args`.
    const msg: CoauthorHistoryMessage = { role: m.role as "user" | "assistant", content: m.content };
    const attachments = promptVisibleAttachmentsOf(m.attachmentsJson);
    if (attachments?.length) {
      msg.attachments = attachments;
      msg.messageId = m.id;
    }
    if (m.toolCalls && m.toolCalls.length > 0) {
      msg.toolCalls = m.toolCalls.map((tc) => {
        const providerOptions = asToolProviderOptions(tc.providerOptions);
        return {
          type: "tool-call",
          toolCallId: tc.id,
          toolName: tc.name,
          input: tc.args,
          ...(providerOptions ? { providerOptions } : {}),
        };
      });
    }
    return msg;
  });
}

/**
 * ONE derivation of the co-author history pieces (TOKEN_COUNT_ONCE_PLAN
 * TC-3): the prompt formatter and the token counter map every message
 * through here, so the counted pieces and the sent text can never drift
 * apart. Tool results ride as their SDK JSON — unchanged from the joined
 * era. Exported so the TC-6 backfill and the exactness tests count the same
 * pieces the prompt sends.
 */
export function formatCoauthorHistoryPieces(messages: ReadonlyArray<CoauthorHistoryMessage>): string[] {
  return messages.map((message) => {
    const content = message.role === "tool"
      ? JSON.stringify(message.content)
      : `${message.content || ""}${message.toolCalls ? JSON.stringify(message.toolCalls) : ""}`;
    return `${message.role.toUpperCase()}: ${content}`;
  });
}

export function formatCoauthorHistoryMessages(messages: ReadonlyArray<CoauthorHistoryMessage>): string {
  return formatCoauthorHistoryPieces(messages).join("\n\n");
}

/**
 * The co-author history cost: the same pieces the prompt sends, counted
 * per message through the pipeline's shared separator arithmetic
 * (countHistoryPieces — side-aware, exact where fixture-pinned), plus
 * visible file weights. Tool messages carry no attachment weight.
 */
export function estimateCoauthorHistoryTokens(messages: ReadonlyArray<CoauthorHistoryMessage>): number {
  return countHistoryPieces(formatCoauthorHistoryPieces(messages))
    + messages.reduce((sum, message) => sum + (message.role === "tool" ? 0 : attachmentPromptTokens(message.attachments, estimateTokens)), 0);
}

/** Resolve the sources shared by prompt assembly and read-only budgeting. */
async function prepareCoauthorPrompt(input: ChatModeAssembleInput) {
  const { chatId, loaders } = input;

  // Pull the card state + conversation history up front. Co-author is a flat
  // editor chat — no branches. (Skills are catalog-only in the prompt; the
  // model reads them on demand via read_skill_file — CTX-S4.) History is
  // forwarded WHOLE: the only windowing is the provider-budget compaction
  // below (planHistoryCompaction), whose boundary walk preserves tool-call/
  // result pairs. A hard message cap here once orphaned a tool result at the
  // window head and Gemini 400ed the whole request (live 2026-08-19).
  const [chat, character, history] = await Promise.all([
    loaders.getChat(chatId),
    loaders.getCharacter(chatId),
    Promise.resolve(input.summaryHistory?.messages ?? loaders.getMessages(chatId))
      .then((msgs) => {
        const excludeSet = new Set<string>(input.excludeMessageIds || []);
        return buildCoauthorHistoryMessages(msgs.filter((m) => !excludeSet.has(m.id)));
      }),
  ]);
  // The db layer hands the character with a plain string id (brands apply at
  // boundaries); the loader interface takes the domain brand. One boundary
  // conversion here covers both loader calls below.
  const characterId = brandId<CharacterId>(character.id);

  // Card state + lorebook context + prompt assets are all independent once
  // we have the history (skill autodetect reads it), so fan them out together.
  // Lore is read-only reference (CA-13): the entries of the lorebooks the user
  // explicitly bound to this chat (right-panel picker) — NOT RP keyword
  // activation. Co-author is an editor, not a roleplay.
  // Resolve the active module. Seed modules (the common case) need no DB read —
  // only user-created modules do, so gate the loader call on isSeedModule.
  // basePrompt is INLINE on the module (CS-24). Skills are no longer eagerly
  // loaded or keyword-detected: the catalog (metadata only) is injected below
  // and the model reads SKILL.md/references on demand via read_skill_file.
  const userModules = isSeedModule(chat.coauthorModuleId)
    ? []
    : await loaders.getCoauthorUserModules();
  const module = await getCoauthorModule(chat.coauthorModuleId, userModules);
  const [savedProfileMd, contextItems, skillCatalog, branchSummaries, boundResources] = await Promise.all([
    loaders.getProfileMdText(characterId),
    loaders.getCoauthorContextItems(chatId),
    loaders.getSkillCatalog(),
    loaders.getChatSummaries(chatId, input.branchId ?? (chat.activeBranchId as ChatBranchId)),
    loaders.getCoauthorBoundResources(characterId),
  ]);
  // Snapshot absence intentionally leaves the historical storage bytes and
  // tool seed unchanged. A supplied editor state is canonicalized once and
  // shared by the display block and mutation tools.
  const workingDocument = input.coauthorEditorState === undefined
    ? { profileMd: savedProfileMd, character }
    : buildCoauthorWorkingDocument(savedProfileMd, input.coauthorEditorState);
  const profileMd = workingDocument.profileMd;
  const basePrompt = module.basePrompt;
  // Shared editor preamble (Role + tool mechanics + scope + macros) loaded from
  // coauthor/base.md. This is the universal co-author framing; the module's
  // basePrompt specializes it with mode-specific behavior. Prepending it here
  // keeps the tool mechanics in one place (DRY) and ensures every module — seed
  // or user, original or duplicated (M3) — carries the editing contract.
  const coauthorBase = input.db
    ? await resolveServicePromptText(input.db, "coauthor_base")
    : await loadPromptAsset("coauthor/base.md");
  const currentCard = renderCurrentCard(profileMd, workingDocument.character);
  const editorReviewBlock = input.coauthorEditorState === undefined
    ? ""
    : renderEditorReviewState(input.coauthorEditorState);
  // CT-7a: the current tracker template rides right after the card — but ONLY
  // for modules whose tool set enables `set_tracker_template` (the same gate
  // buildCoauthorTools applies to the tool itself). Tool-off modules omit the
  // section entirely, keeping their prompt byte-identical to pre-CT-7a.
  const trackerToolOn = !module.toolSet || module.toolSet.set_tracker_template === true;
  // Guard: minimal character fixtures (and any future caller) may omit
  // `extensions` — the section then renders as `none`, same as an absent
  // template (incident: CoauthorModeStrategy delegation test crashed on a
  // character mock without the field).
  const currentTrackerTemplate = character.extensions ? readTrackerTemplate(character.extensions) : null;
  const trackerTemplateBlock = trackerToolOn
    ? renderTrackerTemplateSection(currentTrackerTemplate)
    : "";
  const contextBlock = renderContextBlocks(contextItems);
  const boundLorebooksBlock = renderBoundLorebooksAwareness(boundResources.lorebooks);
  const boundScriptsBlock = renderBoundScriptsAwareness(boundResources.scripts);
  const skillCatalogBlock = renderSkillCatalog(skillCatalog, module.skillIds);
  const enabledSummaries = branchSummaries.filter((s) => s.includeInContext && s.content.trim());
  const memoryItems = enabledSummaries.length > 0
    ? enabledSummaries.map((s) => `[${s.source}] ${s.content.trim()}`)
    : (chat.summary?.trim() ? [`[chat] ${chat.summary.trim()}`] : []);
  const memoryBlock = memoryItems.length > 0
    ? ["# Conversation Summary", ...memoryItems].join("\n")
    : "";

  const sections = [coauthorBase, "", basePrompt];
  if (skillCatalogBlock) {
    sections.push("", skillCatalogBlock);
  }
  sections.push("", currentCard);
  // CT-7a: tracker-template section — empty string when the tool is toggled
  // off, so the push (and the prompt) is skipped entirely.
  if (trackerTemplateBlock) {
    sections.push("", trackerTemplateBlock);
  }
  // CE-C2/C3: bound-resource awareness sits right after the character card —
  // these are the character's OWNED lorebooks/scripts (a table of contents),
  // distinct from Level-1 pinned context (full content) appended further down.
  if (boundLorebooksBlock) {
    sections.push("", boundLorebooksBlock);
  }
  if (boundScriptsBlock) {
    sections.push("", boundScriptsBlock);
  }
  if (memoryBlock) {
    sections.push("", memoryBlock);
  }
  if (contextBlock) {
    // Omitted entirely when nothing is pinned — the prompt is then
    // unchanged for chats with no context bound.
    sections.push("", contextBlock);
  }
  if (editorReviewBlock) {
    sections.push("", editorReviewBlock);
  }
  return {
    chat, character, history, module, profileMd, currentTrackerTemplate, skillCatalog,
    // The working document's own character part (the editor's greetings when
    // the request carries editor state, the saved card's otherwise) — the card
    // baseline's greeting digests word THIS list on the clean path, the one the
    // tools compose on.
    workingCharacter: workingDocument.character,
    // The SAVED card's profile text as the loader read it — the card-baseline
    // source while the editor's buffer is dirty (see assembleCoauthorPrompt).
    savedProfileMd,
    coauthorBase, basePrompt, skillCatalogBlock, currentCard, boundLorebooksBlock,
    boundScriptsBlock, memoryBlock, contextBlock, boundResources, contextItems,
    systemContent: sections.join("\n"),
  };
}

type CoauthorPromptSources = Awaited<ReturnType<typeof prepareCoauthorPrompt>>;

function coauthorHistoryBudget(input: ChatModeAssembleInput, { history, systemContent }: CoauthorPromptSources) {
  setModelHint(input.model);
  return {
    messages: history,
    nonHistoryTokens: estimateTokens(systemContent),
    contextBudget: input.contextBudget,
    responseReserve: input.responseReserve,
    countHistoryTokens: estimateCoauthorHistoryTokens,
  };
}

export async function estimateCoauthorSummaryInputTokens(input: ChatModeAssembleInput): Promise<number> {
  const prepared = await prepareCoauthorPrompt(input);
  return measureHistoryInputTokens(coauthorHistoryBudget(input, prepared));
}

/** Assemble the editor prompt and its invocation-local tools. */
export async function assembleCoauthorPrompt(input: ChatModeAssembleInput): Promise<ChatModeAssembleResult> {
  const { chatId, model, loreDelegate, trackerDelegate, loreEntityLookup, contextSearchSession } = input;
  const prepared = await prepareCoauthorPrompt(input);
  const {
    chat, character, history, module, profileMd, currentTrackerTemplate, skillCatalog, workingCharacter,
    savedProfileMd,
    coauthorBase, basePrompt, skillCatalogBlock, currentCard, boundLorebooksBlock,
    boundScriptsBlock, memoryBlock, contextBlock, boundResources, contextItems, systemContent,
  } = prepared;
  // Field-baseline Apply (owner decision 2026-12-23): the digests of the card
  // the proposal was written against at the START of the turn — built ONCE per
  // turn and attached by every proposal-carrying tool result, so the client can
  // send them back and the Apply can decide per field (and refuse a field
  // changed on both sides).
  //
  // WHICH card that is follows the editor's buffer state (the supervisor's
  // reading): a request is allowed while the buffer is DIRTY (unsaved) — the
  // user's unsaved edits are part of what Apply is asked to write, never a
  // change behind its back — so a dirty buffer takes the SAVED card
  // (`savedProfileMd` + the saved `character`'s greetings, both still the
  // loader's rows in this scope): `live == base` holds, the proposal (unsaved
  // edits included) is written, and a real behind-the-back change on the same
  // field still conflicts. A CLEAN buffer, or no editor state at all, takes the
  // working document: a clean buffer is what was loaded, so a difference from
  // the saved card means another window saved a change the proposal was written
  // against — there the working-document base is the protection.
  const bufferDirty = input.coauthorEditorState?.card.cardClean === false;
  const cardBaseline = bufferDirty
    ? buildCoauthorCardBaseline({
        profileMd: savedProfileMd,
        firstMessage: character.firstMessage,
        alternateGreetings: character.alternateGreetings,
        trackerTemplate: currentTrackerTemplate,
      })
    : buildCoauthorCardBaseline({
        profileMd,
        firstMessage: workingCharacter.firstMessage,
        alternateGreetings: workingCharacter.alternateGreetings,
        trackerTemplate: currentTrackerTemplate,
      });
  const loreWorkActive = isLoreWorkActive(history);
  // Resolve reads against the same set of skill roots as the catalog.
  const skillRoots = [...new Set(skillCatalog.map((e) => dirname(e.skillDir)))];
  const budget = coauthorHistoryBudget(input, prepared);
  let recentMessagesForHistory = history;
  let compactionSummary: string | undefined;
  const compactionPlan = planHistoryCompaction(budget);
  let totalTokenEstimate: number;
  if (compactionPlan) {
    recentMessagesForHistory = compactionPlan.messages;
    totalTokenEstimate = budget.nonHistoryTokens + compactionPlan.preservedHistoryTokens;
    const beforeCompaction = compactionPlan.totalBeforeCompaction === undefined
      ? ""
      : `${compactionPlan.totalBeforeCompaction} tokens before, `;
    compactionSummary =
      `Kept ${recentMessagesForHistory.length} of ` +
      `${history.length} recent messages ` +
      `(~${compactionPlan.preservedHistoryTokens} tokens after compaction, ` +
      beforeCompaction +
      `budget: ${input.contextBudget}, reserve: ${compactionPlan.responseReserve})`;
  } else {
    totalTokenEstimate = measureHistoryInputTokens(budget);
  }

  const finalPayload = {
    messages: [
      { role: "system", content: systemContent },
      ...recentMessagesForHistory,
    ],
  };

  const layers: import("@vibe-tavern/domain").PromptLayerDto[] = [];
  
  layers.push({
    id: "coauthor-base",
    sourceType: "coauthor_module",
    sourceId: "base",
    sourceName: "Co-Author base (editor contract)",
    position: "in_prompt",
    priority: 1100,
    text: coauthorBase,
    enabled: true,
    reason: "",
    tokenCount: estimateTokens(coauthorBase)
  });

  layers.push({
    id: `module-${module.id}`,
    sourceType: "coauthor_module",
    sourceId: module.id,
    sourceName: `Module: ${module.name}`,
    position: "in_prompt",
    priority: 1000,
    text: basePrompt,
    enabled: true,
    reason: "",
    tokenCount: estimateTokens(basePrompt)
  });

  if (skillCatalogBlock) {
    layers.push({
      id: "skill_catalog",
      sourceType: "coauthor_skill",
      sourceId: "catalog",
      sourceName: `Available skills (${skillCatalog.length})`,
      position: "in_prompt",
      priority: 950,
      text: skillCatalogBlock,
      enabled: true,
      reason: "",
      tokenCount: estimateTokens(skillCatalogBlock)
    });
  }

  layers.push({
    id: "current_card",
    sourceType: "coauthor_profile",
    sourceId: character.id,
    sourceName: "Profile & Greetings",
    position: "in_prompt",
    priority: 900,
    text: currentCard,
    enabled: true,
    reason: "",
    tokenCount: estimateTokens(currentCard)
  });

  // CE-C2: bound-lorebook awareness (names + entry titles). Sits just below the
  // character card — these are the character's owned books as a table of
  // contents. Distinct from `pinned_context` (Level 1, full content) below.
  if (boundLorebooksBlock) {
    layers.push({
      id: "bound_lorebooks",
      sourceType: "coauthor_context",
      sourceId: "bound_lorebooks",
      sourceName: `Bound Lorebooks (${boundResources.lorebooks.length})`,
      position: "in_prompt",
      priority: 890,
      text: boundLorebooksBlock,
      enabled: true,
      reason: "",
      tokenCount: estimateTokens(boundLorebooksBlock)
    });
  }

  // CE-C3: bound-script awareness (names + summaries). Symmetric to bound lorebooks.
  if (boundScriptsBlock) {
    layers.push({
      id: "bound_scripts",
      sourceType: "coauthor_context",
      sourceId: "bound_scripts",
      sourceName: `Bound Scripts (${boundResources.scripts.length})`,
      position: "in_prompt",
      priority: 885,
      text: boundScriptsBlock,
      enabled: true,
      reason: "",
      tokenCount: estimateTokens(boundScriptsBlock)
    });
  }

  if (memoryBlock) {
    layers.push({
      id: "summary_memory",
      sourceType: "summary_memory",
      sourceId: "summary",
      sourceName: "Conversation Summary",
      position: "in_prompt",
      priority: 850,
      text: memoryBlock,
      enabled: true,
      reason: "",
      tokenCount: estimateTokens(memoryBlock)
    });
  }

  if (contextBlock) {
    layers.push({
      id: "pinned_context",
      sourceType: "coauthor_context",
      sourceId: "context",
      sourceName: `Pinned Context (${contextItems.length})`,
      position: "in_prompt",
      priority: 800,
      text: contextBlock,
      enabled: true,
      reason: "",
      tokenCount: estimateTokens(contextBlock)
    });
  }

  const preservedTokens = estimateCoauthorHistoryTokens(recentMessagesForHistory);
  layers.push({
    id: "chat_history",
    sourceType: "chat_history",
    sourceId: "history",
    sourceName: `Conversation History (${recentMessagesForHistory.length} msgs)`,
    position: "in_chat",
    priority: 100,
    text: "",
    enabled: true,
    reason: "",
    tokenCount: preservedTokens
  });

  if (compactionSummary) {
    layers.push({
      id: "compaction",
      sourceType: "compaction",
      sourceId: "compaction",
      sourceName: "Context Compaction",
      position: "hidden_system",
      priority: 50,
      text: compactionSummary,
      enabled: true,
      reason: "",
      tokenCount: 0
    });
  }

  // SC-8d: a summary build (`input.summary`) resolves the co-author summary
  // instruction — the strategy IS the co-author mode, so the key decision in
  // summaryPromptKeyForChatMode lands on `coauthor_summary` here. The
  // instruction rides the SAME layer id the RP pipeline emits, so
  // ChatSummaryService's shared `withSummaryPromptAsFinalUserMessage` tail
  // places it as the final user message for co-author chats exactly as it
  // does for RP. Normal co-author turns never set `summary` — byte-identical.
  if (input.summary) {
    const summaryInstruction = (
      input.db
        ? await resolveSummaryPrompt(input.db, "coauthor")
        : await loadPromptAsset("coauthor/summary.md")
    ).trim();
    layers.push({
      id: PROMPT_LAYER_ID.promptPresetSummary,
      sourceType: "service_prompt",
      sourceId: "coauthor_summary",
      sourceName: "Co-Author Summary Prompt",
      position: "in_chat",
      priority: 350,
      text: summaryInstruction,
      enabled: true,
      reason: "",
      tokenCount: estimateTokens(summaryInstruction)
    });
  }

  const prompt: AssemblePromptResponse = {
    layers,
    tokenAccounting: {
      total: totalTokenEstimate,
      recentHistory: recentMessagesForHistory.length,
    },
    // Co-author does NOT run the activation engine — no activation trace.
    // Pinned context AND bound-resource awareness (renderContextBlocks /
    // renderBoundLorebooksAwareness / renderBoundScriptsAwareness above) live
    // only in the system message; these trace fields stay empty so the trace UI
    // doesn't fabricate activation reasons for entries that were picked/bound,
    // not keyword-activated.
    activatedLoreEntries: [],
    activatedLoreDetail: [],
    scriptInjections: [],
    retrievedMemories: [],
    finalPayload,
  };

  return {
    branchId: input.branchId ?? (chat.activeBranchId as ChatBranchId),
    prompt,
    promptTraceDraft: {
      chatId: chatId,
      branchId: (input.branchId ?? (chat.activeBranchId as ChatBranchId)),
      model,
      presetName: module.name,
      presetId: null,
      assembledLayers: layers,
      tokenAccounting: {
        total: totalTokenEstimate,
      },
      activatedLoreEntries: [] as LoreEntryId[],
      activatedLoreDetail: [],
      scriptInjections: [],
      retrievedMemories: [],
      finalPayload,
      latencyMs: 0,
      compactionSummary,
    },
    tools: buildCoauthorTools({ toolSet: module.toolSet, profileMd, cardBaseline, skillRoots, loreDelegate, trackerDelegate, getCurrentTrackerTemplate: () => currentTrackerTemplate, loreEntityLookup, loreWorkActive, contextSearchSession }),
    maxSteps: module.maxSteps,
    coauthorModuleId: module.id,
    coauthorSkillId: null,
  };
}
