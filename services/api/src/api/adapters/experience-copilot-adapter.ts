import type { ExperienceCopilotRuntimeApi, ExperienceCopilotContextState, ExperienceCopilotCompactResult, ExperienceCopilotTurnDeleteRequest, ExperienceCopilotTurnDeleteResult } from "../contract/experience-copilot-contracts.js";
import type { StoreContainer, ExperienceCopilotThread, ExperienceCopilotMessage } from "@vibe-tavern/db";
import type { ExperienceCopilotThreadWire, ExperienceCopilotMessageWire, ExperienceCopilotContextLink, AgentKindSettingsWire, AgentKindSettingsPatchRequest, AgentChatSettingsWire, AgentChatSettingsPatchRequest, AgentThreadEventWire, AgentBranchForkSidechatResult, AgentBranchSidechatSummary, AgentChatSessionDeleteResult } from "@vibe-tavern/api-contracts";
import {
  toThreadWire,
  toMetricsWire,
  toMessageWire,
  toKindSettingsWire,
  toChatSettingsWire,
} from "./experience-copilot-wire-mappers.js";
import { buildAgentProviderDeps } from "./experience-copilot-provider-deps.js";
import { createAgentAttachmentActions, type AttachmentAssetCleanup, type AttachmentDescribeExecutor } from "./experience-copilot-attachment-actions.js";
import {
  createChatOwnerLifecycle,
  type ChatOwnerLifecycle,
} from "./experience-copilot-adapter-chat-owner.js";
import {
  createChatSettingsPair,
  type ChatSettingsPair,
} from "./experience-copilot-adapter-chat-settings.js";
import type { AttachmentSummaryExecutor } from "./chat-attachment-actions.js";
import { notFound } from "../../shared/errors.js";
import { resolveProfileImageRoute } from "./chat-image-route.js";
import { requireChatBranch } from "../../domain/chat/chat-branch-ownership.js";
import type { SkillLibraryService } from "../../domain/coauthor/skills/skill-library.js";
import { CopilotProfileResolver } from "../../domain/interactive/copilot/copilot-profile-resolver.js";
import {
	materializePendingSidechatProfileChange,
	recordSidechatProfileChange,
} from "../../domain/sidechat/sidechat-profile-change.js";
import {
  streamExperienceCopilot,
  type ExperienceCopilotStreamDeps,
} from "../../domain/interactive/copilot/experience-copilot-stream.js";
import {
  streamScriptAgentTurn,
  type ScriptAgentStreamDeps,
} from "../../domain/agent/script-agent/script-agent-stream.js";
import {
  streamSidechatTurn,
  type SidechatStreamDeps,
} from "../../domain/sidechat/sidechat-stream.js";
import type { SidechatTextAttachmentUploader } from "../../domain/sidechat/sidechat-character-attachments.js";
import { createSessionTrackerDelegate } from "../../runtime/session/session-runtime-tracker-delegate.js";
import { createTrackerDelegate } from "../../domain/coauthor/tracker/tracker-delegate.js";
import type { AgentTurnDeleteTurn } from "../../domain/agent/agent-regenerate.js";
import { buildContextSearchStoreReads } from "../../domain/context/context-search-store-reads.js";
import { PromptAssemblyService } from "../../domain/prompt/prompt-assembly-service.js";
import { StaticPromptResolver } from "../../domain/prompt/prompt-resolver.js";
import { RegexHookService } from "../../domain/regex/regex-hook-service.js";
import { ExperienceCopilotCompactionService } from "../../domain/interactive/copilot/experience-copilot-compaction.js";
import { ScriptAgentCompactionService } from "../../domain/agent/script-agent/script-agent-compaction.js";
import { SidechatOocCompactionService } from "../../domain/sidechat/sidechat-compaction.js";
import { listAgentThreadEvents } from "../../domain/sidechat/sidechat-events.js";
import { forkBranchSidechat, summarizeBranchSidechat } from "../../domain/sidechat/branch-sidechat-fork.js";
import { readContextLinks, replaceContextLinks } from "./experience-copilot-context-links.js";
import { readCopilotContextState, patchCopilotContextState } from "./experience-copilot-context-state.js";
import { deleteCopilotTurnWire, makeRegenerateDeleteTurn } from "./experience-copilot-turn-delete.js";
import { editCopilotMessageWire } from "./experience-copilot-message-edit.js";
import type { AgentCompactionService } from "../../domain/agent/agent-compaction.js";
import { getCopilotContextItems } from "../../domain/agent/agent-context.js";
import type { CopilotContextItem } from "../../domain/agent/agent-context.js";
import type { ExperienceCopilotStreamEvent } from "../../domain/interactive/copilot/experience-copilot-stream-contract.js";
import { readSkillFile } from "../../domain/coauthor/skills/skill-read-tool.js";
import {
  resolveKindForScript,
  getAgentKind,
  getChatOwnedAgentKind,
  requireKindServesChatMode,
  kindServesChatMode,
  AgentKindNotWiredError,
} from "../../domain/agent/agent-kind-registry.js";
import type { AgentKind, AgentKindId } from "../../domain/agent/agent-kind.js";
import type { ProviderProfileService } from "../../domain/providers/provider-profile-service.js";
import type { AttachmentAssetLoader } from "../../infrastructure/ai/vision-gate.js";
import { ExperienceCopilotRunAdapter, describeCopilotRun } from "./experience-copilot-run-adapter.js";
import { AgentReviewService } from "../../domain/agent/agent-review-service.js";
import { buildScriptAgentStreamDeps } from "./experience-copilot-script-deps.js";
import {
  createDirectorDelegateSlot,
  type DirectorMessageDelegateFactories,
} from "./experience-copilot-director-delegates.js";

type StreamBody = Parameters<ExperienceCopilotRuntimeApi["experienceCopilotStream"]>[1];

/** One kind's stream wiring: thread id + request body → the SSE-shaped event
 *  generator the route relays verbatim. */
type KindStream = (
  threadId: string,
  body: StreamBody,
  signal?: AbortSignal,
) => AsyncGenerator<ExperienceCopilotStreamEvent>;

/** The kind a thread resolves to when it has NO script row to resolve
 *  through — a draft (`scriptId === null`, pre-save) or a dangling soft link.
 *  Drafts have no script kind: today's draft semantics keep the experience
 *  wiring. */
const DRAFT_THREAD_KIND: AgentKindId = "experience";

/**
 * Experience-Copilot adapter (EXPERIENCE_EDITOR_REFACTOR_PLAN, Wave 2 / ER-6).
 *
 * Thin wiring between the route contract and the domain stream module. Owns the
 * dependency assembly: it hands the stream module the ER-3 store + script/visual
 * fetchers (from {@link StoreContainer}) + provider/model resolution (mirroring
 * the AI-assistant deps factory). No business logic lives here.
 */
export class ExperienceCopilotAdapter extends ExperienceCopilotRunAdapter implements ExperienceCopilotRuntimeApi {
  private readonly profileResolver: CopilotProfileResolver;
  private readonly compaction: ExperienceCopilotCompactionService | null;
  private readonly scriptCompaction: ScriptAgentCompactionService | null;
  private readonly sidechatCompaction: SidechatOocCompactionService | null;
  /** Per-kind stream wiring, built once (see constructor). Adding a kind =
   *  one entry here; the dispatch and the assert step read this table. */
  private readonly streamKinds: ReadonlyMap<AgentKindId, KindStream>;
  /** Per-kind manual-compaction services (only kinds that compact; empty
   *  when the adapter has no provider profile service). */
  private readonly compactionKinds: ReadonlyMap<AgentKindId, AgentCompactionService<ExperienceCopilotMessage>>;
  /** AP-9: the ONE regenerate row-deletion seam — the AP-8 store sibling over
   *  the same db the delete endpoint reads (there is no second deletion
   *  path); shared verbatim by every kind's stream deps. Assigned in the
   *  constructor body (it reads `this.stores`, which parameter properties
   * only make available there). */
  private readonly deleteTurnForRegenerate: AgentTurnDeleteTurn;
  private readonly providerDeps: ReturnType<typeof buildAgentProviderDeps>;
  private readonly attachmentActions: ReturnType<typeof createAgentAttachmentActions>;
  /** SC-0b chat-owner lifecycle — extracted module (arch-gate size cap);
   *  the three delegating members below are its only consumers. */
  private readonly chatOwnerLifecycle: ChatOwnerLifecycle;
  /** SC-0f (chat, kind) settings pair — extracted module (arch-gate size
   *  cap, DR-12); the two delegating members below are its only consumers. */
  private readonly chatSettingsPair: ChatSettingsPair;
  /** DMT-24: the Director message-tool delegate slot (extracted module —
   *  experience-copilot-director-delegates.ts, the size cap). The composition
   *  root configures it AFTER construction (the chat adapter owns the shared
   *  run registry, so it cannot be a constructor dependency); the sidechat
   *  stream deps below spread it at stream time. Unconfigured (lifecycle-only
   *  harnesses, pre-wiring) → the absent-seam refusals stay armed. Readonly
   *  public: the permission tests spread the SAME configured factories into
   *  their stream deps (one composition — wireDirectorMessageDelegates). */
  readonly directorDelegates = createDirectorDelegateSlot();

  /** DMT-24: the composition root injects the REAL chat-runtime delegates
   *  (runtime-api-adapter's wireDirectorMessageDelegates — the editor task
   *  and the branch-pinned RP regeneration over the shared stores). */
  configureDirectorMessageDelegates = (delegates: DirectorMessageDelegateFactories): void => {
    this.directorDelegates.configure(delegates);
  };

  constructor(
    private readonly stores: StoreContainer,
    /** Provider profile service for the compaction service (CM-5). Nullable so
     *  the lifecycle-only test harnesses can construct the adapter without it;
     *  the compaction method throws if absent. */
    private readonly providerProfileService?: ProviderProfileService,
    /** Copilot skill library (CP-5) — supplies the user-skill root for the
     *  two-root catalog the stream's prompt assembler scans. Optional so the
     *  lifecycle-only test harnesses can construct the adapter without it. */
    private readonly copilotSkillService?: SkillLibraryService,
    /** Script-agent skill library (AS-8d1) — supplies the SCRIPT kind's own
     *  user-skill root for its stream's two-root catalog scan (the experience
     * kind never reads it). Optional so the lifecycle-only test harnesses can
     *  construct the adapter without it. */
    private readonly scriptSkillService?: SkillLibraryService,
    /** Sidechat skill library (SIDECHAT_PLAN SC-5) — supplies the
     * `sidechat-ooc` kind's own user-skill root for its stream's
     * pinned-context skill arm (no other kind reads it; the sidechat's
     * assembly scans no skill catalog — SC-4b's shape). Optional so the
     * lifecycle-only test harnesses can construct the adapter without it
     * (then the sidechat stream attaches no context, the same contract the
     * script kind has without ITS library). */
    private readonly sidechatSkillService?: SkillLibraryService,
    /** Shared text-asset read for RP attachment rendering (CA-1f). */
    private readonly attachmentAssetLoader?: AttachmentAssetLoader,
    private readonly attachmentAssetCleanup?: AttachmentAssetCleanup,
    attachmentSummaryExecutor?: AttachmentSummaryExecutor,
    /** CA-4g1 test seam — the describe call the attachment actions' regenerate
     *  routes through (production runs vision-gate's real `describeAttachments`). */
    private readonly attachmentDescribeExecutor?: AttachmentDescribeExecutor,
    /** Step 5: uploads sidechat `@` character snapshots into the shared asset store. */
    private readonly uploadTextAttachment?: SidechatTextAttachmentUploader,
  ) {
    super(
      stores.experienceCopilot,
      async (threadId) => this.getKindStream(await this.resolveThreadKind(threadId)),
      async (thread) => describeCopilotRun(stores, thread, await this.resolveThreadKind(thread.id)),
    );
    this.providerDeps = buildAgentProviderDeps({ stores, attachmentAssetLoader });
    // The resolver is constructed FIRST — the chat-settings pair below
    // receives the same instance the stream wiring uses.
    this.profileResolver = new CopilotProfileResolver(stores);
    this.chatSettingsPair = createChatSettingsPair({
      chats: stores.chats,
      chatAgentSettings: stores.chatAgentSettings,
      experienceCopilot: stores.experienceCopilot,
      profileResolver: this.profileResolver,
    });
    this.attachmentActions = createAgentAttachmentActions({
      db: stores.db,
      store: stores.experienceCopilot,
      providers: providerProfileService,
      // NI-33: the explicit describe resolves its frozen image-description
      // operation from the persisted global setting (required dep — an
      // adopted target is unreadable without it).
      uiSettings: stores.uiSettings,
      assetLoader: attachmentAssetLoader,
      cleanup: attachmentAssetCleanup,
      execute: attachmentSummaryExecutor,
      ...(attachmentDescribeExecutor !== undefined ? { describe: attachmentDescribeExecutor } : {}),
    });
    this.deleteTurnForRegenerate = makeRegenerateDeleteTurn(stores.db);
    this.compaction = providerProfileService
      ? new ExperienceCopilotCompactionService(stores.experienceCopilot, providerProfileService, undefined, stores.db, attachmentAssetLoader)
      : null;
    this.scriptCompaction = providerProfileService
      ? new ScriptAgentCompactionService(stores.experienceCopilot, providerProfileService, undefined, stores.db, attachmentAssetLoader)
      : null;
    this.sidechatCompaction = providerProfileService
      ? new SidechatOocCompactionService(stores.experienceCopilot, providerProfileService, undefined, stores.db, attachmentAssetLoader)
      : null;
    this.streamKinds = new Map<AgentKindId, KindStream>([
      ["experience", (threadId, body, signal) => this.streamExperienceThread(threadId, body, signal)],
      ["script", (threadId, body, signal) =>
        streamScriptAgentTurn({ ...body, threadId }, this.buildScriptAgentStreamDeps(), signal)],
      ["sidechat-ooc", (threadId, body, signal) =>
        streamSidechatTurn({ ...body, threadId }, this.buildSidechatStreamDeps(), signal)],
    ]);
    this.compactionKinds = new Map<AgentKindId, AgentCompactionService<ExperienceCopilotMessage>>([
      ...(this.compaction !== null ? [["experience", this.compaction] as const] : []),
      ...(this.scriptCompaction !== null ? [["script", this.scriptCompaction] as const] : []),
      // SC-8c: the sidechat's own discussion digest — the manual compact
      //  button un-400s for the kind (the route dispatches through this
      //  table).
      ...(this.sidechatCompaction !== null ? [["sidechat-ooc", this.sidechatCompaction] as const] : []),
    ]);
    this.chatOwnerLifecycle = createChatOwnerLifecycle({
      db: stores.db, experienceCopilot: stores.experienceCopilot, chatAgentSettings: stores.chatAgentSettings,
      chats: stores.chats, kindAutoCompactDefault: (kindId) => this.kindAutoCompactDefault(kindId),
      agentRuns: this.agentRuns, compactionKinds: this.compactionKinds, cleanupAttachmentAssets: attachmentAssetCleanup,
    });
  }

  /** The ONE thread → agent-kind resolution (used by the assert step, the
   *  stream dispatch and manual compaction). SC-0b: a thread that carries an
   *  `agent_kind` (a chat-owned thread) resolves to THAT kind through the
   *  registry — `getAgentKind` throws `UnknownAgentKindError` when nothing is
   *  registered under the stored slug (the typed-error path; the route maps
   *  it to the same 400 as an unserved script kind). Everything else keeps
   *  today's script path: thread → script row →
   *  `resolveKindForScript(script.scriptKind)`. A missing thread is a
   *  `notFound`; a draft thread (`scriptId === null`) and a dangling script
   *  link resolve to the draft kind (today's draft semantics); an unserved
   *  script kind throws `NoAgentKindForScriptKindError` from the registry. */
  private async resolveThreadKind(threadId: string): Promise<AgentKindId> {
    const thread = await this.stores.experienceCopilot.getById(threadId);
    if (!thread) {
      throw notFound("ExperienceCopilotThread", `Copilot thread '${threadId}' was not found.`);
    }
    if (thread.agentKind !== null) return getAgentKind(thread.agentKind).id;
    if (thread.scriptId === null) return DRAFT_THREAD_KIND;
    return this.resolveScriptThreadKind(thread.scriptId);
  }

  /** The script arm of kind resolution, shared by the thread path above and
   *  the NEW-session path (AP-20): script row →
   *  `resolveKindForScript(script.scriptKind)`. A missing script row resolves
   *  to the draft kind — the same dangling-script semantics as
   *  {@link resolveThreadKind} (a copilot thread may predate its script row —
   *  the soft-link convention), so a creation for a not-yet-saved script
   *  reads the draft kind's default instead of throwing. */
  private async resolveScriptThreadKind(scriptId: string): Promise<AgentKindId> {
    const script = await this.stores.scripts.getById(scriptId);
    if (script === null) return DRAFT_THREAD_KIND;
    return resolveKindForScript(script.scriptKind).id;
  }

  /** AP-20: the kind's auto-compact default for a NEW session's thread row —
   *  one read through the kind-settings store, which resolves a NULL column
   *  (default absent) to ON. No `inheritLegacyPair` option: auto-compact
   *  never lived in the legacy ui_settings pair, so every no-row kind reads
   *  ON alike. */
  private async kindAutoCompactDefault(kindId: AgentKindId): Promise<boolean> {
    const settings = await this.stores.agentKindSettings.get(kindId);
    return settings.autoCompactDefault;
  }

  /** The stream wiring a resolved kind runs through. A kind the registry
   *  serves but this adapter has no table entry for is a typed
   *  `AgentKindNotWiredError` (the route maps it to the same 400 as an
   *  unserved kind) — never a silent fallback to another kind's wiring. */
  private getKindStream(kindId: AgentKindId): KindStream {
    const entry = this.streamKinds.get(kindId);
    if (entry === undefined) throw new AgentKindNotWiredError(kindId, "stream");
    return entry;
  }

  /** AS-2c kind resolution at the stream-turn start, through the ONE
   *  {@link resolveThreadKind}. Since AS-8b the STREAM dispatches by that
   *  resolution — a prompt/dice script's thread runs the `script` kind's
   *  assembly + tools, an interactive script's thread the experience ones —
   *  so this assert only rejects what the thread cannot be served by: an
   *  unserved script kind (`NoAgentKindForScriptKindError`), a resolved kind
   *  with no stream-table entry (`AgentKindNotWiredError`), plus a missing
   *  thread (`notFound`). It no longer pins the thread to the experience
   *  kind (the pre-dispatch mismatch 400 `copilot_thread_kind_mismatch` was
   *  removed with the dispatch). Draft threads and dangling script links
   *  resolve to the draft kind (today's draft semantics — the turn streams as
   *  before). */
  experienceCopilotAssertStreamKind = async (threadId: string): Promise<void> => {
    this.getKindStream(await this.resolveThreadKind(threadId));
  };

  /** The kind-agnostic pinned-context loader (CX-3) over the REAL stores +
   *  the GIVEN skill library, shared by every kind's stream deps (each kind
   *  passes its OWN library — the script kind reads the script library, the
   *  experience kind the copilot one — so a pinned skill resolves from the
   *  library the turn's catalog was scanned from).
   *  `getCopilotContextItems` is pure over its deps, and the store subset is
   *  structural (method syntax → bivariance for branded ids), so the
   *  StoreContainer slots in without adapters. The skill arm reads the
   *  manifest through the same sandboxed `readSkillFile` the tool uses (user
   *  root first, so a user shadow of a built-in wins — catalog precedence).
   *  `undefined` when the skill library is absent (lifecycle-only harnesses
   *  construct the adapter without one) → the stream attaches no context. */
  private buildContextItemsResolver(
    skillService: SkillLibraryService | undefined,
  ):
    | ((links: readonly ExperienceCopilotContextLink[]) => Promise<CopilotContextItem[]>)
    | undefined {
    if (skillService === undefined) return undefined;
    return (links) => {
      const { userRoot, builtinRoot } = skillService.roots();
      return getCopilotContextItems(links, {
        characters: this.stores.characters,
        personas: this.stores.personas,
        lorebooks: this.stores.lorebooks,
        scripts: this.stores.scripts,
        skills: {
          readCatalogEntry: (id: string) => skillService.readCatalogEntry(id),
          readFile: async (path: string) => {
            try {
              return (await readSkillFile(path, [userRoot, builtinRoot])).content;
            } catch {
              // Missing/unreadable manifest — the CX-2 skip contract (the
              // catalog entry exists but its file does not resolve).
              return null;
            }
          },
        },
      });
    };
  }

  /** AS-8b: the `script` kind's stream deps — thin seams over the extracted
   *  sibling (experience-copilot-script-deps.ts, the arch-gate size cap): the
   *  built deps are byte-identical to the pre-extraction method's return; the
   *  pinned-context resolver below stays this adapter's ONE derivation. */
  private buildScriptAgentStreamDeps(): ScriptAgentStreamDeps {
    return buildScriptAgentStreamDeps({
      stores: this.stores,
      providerDeps: this.providerDeps,
      profileResolver: this.profileResolver,
      scriptSkillService: this.scriptSkillService,
      contextItemsResolver: this.buildContextItemsResolver(this.scriptSkillService),
      scriptCompaction: this.scriptCompaction,
      deleteTurn: this.deleteTurnForRegenerate,
    });
  }

  // ─── Sidechat-OOC stream wiring (SIDECHAT_PLAN SC-4b) ─────────────────────

  /** The RP assembly service the sidechat seams read through (SC-2a's
   *  branch view and SC-3b's package loader both go through
   *  `buildPipelineContext` — the send path's own input source). Built lazily
   *  with the SAME construction recipe session-runtime uses for its instance
   *  (`StaticPromptResolver` + `RegexHookService` over the same stores);
   *  session-runtime's own instance is private to it, and the service is
   *  stateless over the stores, so this instance is behaviorally identical —
   *  the same standalone construction every sidechat test performs. Lazy so
   *  lifecycle-only harnesses that never stream a sidechat turn pay nothing. */
  private sidechatAssembly: PromptAssemblyService | null = null;
  private getSidechatAssembly(): PromptAssemblyService {
    if (this.sidechatAssembly === null) {
      this.sidechatAssembly = new PromptAssemblyService(
        this.stores,
        new StaticPromptResolver(this.stores, new RegexHookService(this.stores)),
        this.stores.content.fileStore,
      );
    }
    return this.sidechatAssembly;
  }

  /** SC-4b/SC-5: the `sidechat-ooc` kind's stream deps — the shared
   *  store/provider seams, the SC-2c sync + SC-3b package deps over the real
   *  stores and the RP assembly service, the chat-owned profile chain (the
   *  only kind of thread this stream can run for), and since SC-5 the SHARED
   *  kind-agnostic pinned-context resolver (`buildContextItemsResolver`)
   *  over the sidechat's OWN skill library — a pinned skill resolves from
   *  the sidechat roots, never another kind's (SC-4b's inert skill arm is
   *  gone). Since SC-8c the compaction service rides along so the stream
   *  wires the kind's auto-compaction rule (the discussion against the room
   *  left after the static context and the RP layer; absent → the kind never
   *  auto-compacts). No streamText (production runs the real one). */
  private buildSidechatStreamDeps(): SidechatStreamDeps {
    const assembly = this.getSidechatAssembly();
    const contextItemsResolver = this.buildContextItemsResolver(this.sidechatSkillService);
    return {
      store: this.stores.experienceCopilot,
      sync: {
        chats: this.stores.chats,
        messages: this.stores.messages,
        assembly,
        experienceCopilot: this.stores.experienceCopilot,
      },
      context: {
        chats: this.stores.chats,
        characters: this.stores.characters,
        messages: this.stores.messages,
        traces: this.stores.traces,
        chatSummaries: this.stores.chatSummaries,
        experienceCopilot: this.stores.experienceCopilot,
        // DR-4b: the branch-plan read for the <story_plan> context section.
        agentPlans: this.stores.agentPlans,
        // DK-5b: the branch-deck read for the <story_deck> context section.
        storyDecks: this.stores.storyDecks,
        // SC-23c: pinned-preset existence for the RP prompt view arm.
        presets: this.stores.presets,
        assembly,
        assetLoader: this.attachmentAssetLoader,
      },
      // SC-17: the variant-attach freeze — the same stores/assembly the sync
      // and context seams read, plus the store's frozen-event append.
      attach: {
        chats: this.stores.chats,
        messages: this.stores.messages,
        assembly,
        experienceCopilot: this.stores.experienceCopilot,
      },
      ...this.providerDeps,
      getCharacterById: (id) => this.stores.characters.getById(id),
      ...(this.uploadTextAttachment !== undefined ? { uploadTextAttachment: this.uploadTextAttachment } : {}),
      ...(this.attachmentAssetCleanup !== undefined ? { cleanupAsset: this.attachmentAssetCleanup } : {}),
      resolveProfileForChat: (thread) =>
        this.profileResolver.resolveForChat(thread.chatId, thread.agentKind),
      ...(contextItemsResolver !== undefined ? { resolveContextItems: contextItemsResolver } : {}),
      db: this.stores.db,
      ...(this.sidechatSkillService !== undefined ? { skillLibrary: this.sidechatSkillService } : {}),
      // SC-10: the ONE extracted store-reads mapping, built WITHOUT the
      // Co-Author skill catalog — the sidechat's search session indexes the
      // library + the branch only (skills use their own catalog/read channel).
      searchStoreReads: buildContextSearchStoreReads(this.stores),
      // SC-12: the shared agent-plan store's READ seam — `read_plan` over the
      // thread row's own branch plan (read-only; no plan-write tool exists).
      agentPlans: this.stores.agentPlans,
      // DR-4b: the director's tracker-template generator — the SAME session
      // binding the Co-Author's tracker generator resolves through
      // (`createSessionTrackerDelegate`: the lore provider/model pair with the
      // Co-Author pair as fallback — NO new user-facing setting). The stream
      // resolves it lazily per tool call, so OOC turns pay nothing.
      buildTrackerDelegate: () =>
        createSessionTrackerDelegate({
          stores: this.stores,
          buildDelegate: createTrackerDelegate,
        }),
      // SC-8c: the sidechat's own compaction service — the stream wires the
      //  auto hook to its discussion-against-room rule.
      ...(this.sidechatCompaction !== null ? { compaction: this.sidechatCompaction } : {}),
      // AP-9 regenerate row-deletion seam (the shared AP-8 store sibling).
      deleteTurn: this.deleteTurnForRegenerate,
      // DMT-24: the Director message-tool delegates the composition root
      //  injected (the editor + swipe generation factories) — absent until
      //  configured, which keeps the loud refusals armed.
      ...this.directorDelegates.sidechatStreamEntries(),
    };
  }

  /** The `experience` table entry: the experience kind's stream deps over the
   *  ER-3 store + script/visual fetchers + provider/model resolution. */
  private async *streamExperienceThread(
    threadId: string,
    body: StreamBody,
    signal?: AbortSignal,
  ): AsyncGenerator<ExperienceCopilotStreamEvent> {
    const contextItemsResolver = this.buildContextItemsResolver(this.copilotSkillService);
    const deps: ExperienceCopilotStreamDeps = {
      store: this.stores.experienceCopilot,
      reviews: new AgentReviewService(this.stores),
      agentPlans: this.stores.agentPlans,
      getScript: (scriptId: string) => this.stores.scripts.getById(scriptId),
      getBoundVisualIds: (scriptId: string) => this.stores.scripts.getBoundVisualIds(scriptId),
      getVisual: (id: string) => this.stores.experienceResources.getVisualById(id),
      ...this.providerDeps,
      // Profile resolution (CP-6): thread → script → copilot_profile_id → row,
      // falling back to the built-in seed. The stream already holds thread.scriptId.
      resolveProfile: (scriptId) => this.profileResolver.resolveForScript(scriptId),
      // SC-0f: a chat-owned thread's profile chain (the chat's own choice →
      // the kind default → the kind's built-in) — the stream consults it only
      // when the thread's owner columns say chat-owned; script/draft threads
      // keep the CP-6 path above byte-identically.
      resolveProfileForChat: (thread) =>
        this.profileResolver.resolveForChat(thread.chatId, thread.agentKind),
      // Two-root catalog user root (CP-4): absent → built-in root only.
      ...(this.copilotSkillService !== undefined
        ? { skillUserRoot: this.copilotSkillService.roots().userRoot }
        : {}),
      // CX-3: pinned-context resolution (shared loader — see
      // buildContextItemsResolver).
      ...(contextItemsResolver !== undefined ? { resolveContextItems: contextItemsResolver } : {}),
      // CM-6: fire-and-forget auto-compaction trigger (absent when the adapter
      // has no provider profile service — legacy/lifecycle-only harnesses).
      ...(this.compaction !== null
        ? { autoCompact: this.compaction.autoCompactAfterTurn.bind(this.compaction) }
        : {}),
      // AP-9 regenerate row-deletion seam (the shared AP-8 store sibling).
      deleteTurn: this.deleteTurnForRegenerate,
      // Skill roots are derived in the prompt assembler from the resolved skill
      // catalog (ER-16) and flow to the tool builder via `assembled.skillRoots`,
      // so no skill-root wiring is needed here.
    };
    yield* streamExperienceCopilot({ ...body, threadId }, deps, signal);
  }

  experienceCopilotGetActive = async (scriptId: string): Promise<ExperienceCopilotThreadWire | null> => {
    const thread = await this.stores.experienceCopilot.getActive(scriptId);
    return thread ? toThreadWire(thread) : null;
  };

  experienceCopilotGetReview: ExperienceCopilotRuntimeApi["experienceCopilotGetReview"] =
    (threadId) => new AgentReviewService(this.stores).get(threadId);
  experienceCopilotPutReview: ExperienceCopilotRuntimeApi["experienceCopilotPutReview"] =
    (threadId, envelope) => new AgentReviewService(this.stores).put(threadId, envelope);
  experienceCopilotDeleteReview: ExperienceCopilotRuntimeApi["experienceCopilotDeleteReview"] =
    (threadId) => new AgentReviewService(this.stores).delete(threadId);

  experienceCopilotListMessages = async (threadId: string): Promise<ExperienceCopilotMessageWire[]> => {
    const messages = await this.stores.experienceCopilot.listMessages(threadId);
    return messages.map((m) => toMessageWire(m));
  };

  experienceCopilotStartNewSession = async (
    scriptId: string,
    title?: string,
  ): Promise<ExperienceCopilotThreadWire> => {
    // AP-20: the new thread's auto_compact seeds from the script's agent-kind
    // default (script row → registry kind → kind-settings row) — the per-thread
    // toggle is authoritative from here on (later kind-default changes never
    // rewrite this thread).
    const autoCompact = await this.kindAutoCompactDefault(await this.resolveScriptThreadKind(scriptId));
    const thread = await this.stores.experienceCopilot.startNewSession(scriptId, title, autoCompact);
    return toThreadWire(thread);
  };

  experienceCopilotListSessions = async (scriptId: string): Promise<ExperienceCopilotThreadWire[]> => {
    const threads = await this.stores.experienceCopilot.listSessions(scriptId);
    return threads.map((t) => toThreadWire(t));
  };

  experienceCopilotActivate = async (sessionId: string): Promise<ExperienceCopilotThreadWire | null> => {
    const thread = await this.stores.experienceCopilot.activate(sessionId);
    return thread ? toThreadWire(thread) : null;
  };

  experienceCopilotArchive = async (sessionId: string): Promise<ExperienceCopilotThreadWire | null> => {
    const thread = await this.stores.experienceCopilot.archive(sessionId);
    return thread ? toThreadWire(thread) : null;
  };

  experienceCopilotRenameSession = async (
    sessionId: string,
    title: string,
  ): Promise<ExperienceCopilotThreadWire | null> => {
    // Normalize here so every caller (route validator, future callers) gets the
    // same storage semantics: trimmed, empty = "no custom title" (the UI then
    // falls back to the auto-numbered label).
    const thread = await this.stores.experienceCopilot.renameSession(sessionId, title.trim());
    return thread ? toThreadWire(thread) : null;
  };

  // ─── Chat-owner lifecycle (SIDECHAT_PLAN SC-0b) ────────────────────────────

  /** The kind param of the chat-owner routes: a REGISTERED kind that owns its
   *  threads. Both failures are the registry's typed errors
   *  (`UnknownAgentKindError` / `AgentKindNotChatOwnedError`) — the route maps
   *  them to a 400; validated FIRST because it needs no store I/O. Returns
   *  the resolved kind so the caller can read further descriptor facts
   *  (SC-7b's `servesChatModes`) without a second lookup. */
  private requireChatOwnedKind(kindId: string): AgentKind {
    return getChatOwnedAgentKind(kindId);
  }

  agentChatGetActive = async (
    chatId: string,
    branchId: string,
    kind: string,
  ): Promise<ExperienceCopilotThreadWire | null> => {
    // SC-0b lifecycle — thin seam over `experience-copilot-adapter-chat-owner.ts`
    // (extracted at the arch-gate size cap); the contracts are documented there.
    return this.chatOwnerLifecycle.getActive(chatId, branchId, kind);
  };

  agentChatListSessions = async (
    chatId: string,
    branchId: string,
    kind: string,
  ): Promise<ExperienceCopilotThreadWire[]> => {
    return this.chatOwnerLifecycle.listSessions(chatId, branchId, kind);
  };

  agentChatStartNewSession = async (chatId: string, branchId: string, kind: string, title?: string): Promise<ExperienceCopilotThreadWire> =>
    this.chatOwnerLifecycle.startNewSession(chatId, branchId, kind, title);

  experienceCopilotDeleteSession = async (scriptId: string, threadId: string): Promise<AgentChatSessionDeleteResult> =>
    this.chatOwnerLifecycle.deleteScriptSession(scriptId, threadId);

  agentChatDeleteSession = async (chatId: string, branchId: string, kind: string, threadId: string): Promise<AgentChatSessionDeleteResult> =>
    this.chatOwnerLifecycle.deleteSession(chatId, branchId, kind, threadId);

  // ─── Per-kind model settings (SIDECHAT_PLAN SC-0d) ──────────────────────

  /** Any REGISTERED kind is addressable here (no chat-owner restriction — a
   *  kind's remembered default exists regardless of who owns its threads);
   *  an unregistered kind is the registry's typed `UnknownAgentKindError`,
   *  validated FIRST (no store I/O) and mapped by the route to the shared
   *  400 shape. Returns the resolved kind so the caller reads further
   *  descriptor facts (SC-7b's `servesChatModes`) without a second lookup. */
  private requireRegisteredKind(kindId: string): AgentKind {
    return getAgentKind(kindId);
  }

  agentKindGetSettings = async (kind: string): Promise<AgentKindSettingsWire> => {
    const agentKind = this.requireRegisteredKind(kind);
    // SC-7: the legacy-pair fallback/seed applies only to the pre-split
    // kinds — the descriptor field is the one source of that fact.
    const settings = await this.stores.agentKindSettings.get(kind, {
      inheritLegacyPair: agentKind.inheritsLegacyCopilotPair,
    });
    // SC-7b: the entry carries the kind's served chat modes (the wire map
    // SC-13 hides the sidechat entry from) — read from the descriptor, the
    // one source, never stored.
    return toKindSettingsWire(settings, agentKind.servesChatModes);
  };

  agentKindPatchSettings = async (
    kind: string,
    body: AgentKindSettingsPatchRequest,
  ): Promise<AgentKindSettingsWire> => {
    const agentKind = this.requireRegisteredKind(kind);
    const settings = await this.stores.agentKindSettings.patch(kind, body, {
      inheritLegacyPair: agentKind.inheritsLegacyCopilotPair,
    });
    return toKindSettingsWire(settings, agentKind.servesChatModes);
  };

  // ─── Per-(chat, kind) profile choice (SIDECHAT_PLAN SC-0f) ──────────────
  // Thin seams over `experience-copilot-adapter-chat-settings.ts` (extracted
  // at the arch-gate size cap, DR-12); the validation order and the DR-12
  // profile-change separator write are documented there.

  agentChatGetSettings = async (
    chatId: string,
    kind: string,
  ): Promise<AgentChatSettingsWire> => {
    return this.chatSettingsPair.getSettings(chatId, kind);
  };

  agentChatPatchSettings = async (
    chatId: string,
    kind: string,
    body: AgentChatSettingsPatchRequest,
  ): Promise<AgentChatSettingsWire> => {
    return this.chatSettingsPair.patchSettings(chatId, kind, body);
  };

  /** SC-19a: the events route's read — thin wiring over the domain walk
   *  (sidechat-events.ts): ownership, the loader's own payload mapper, and
   *  the one-pass anchor computation all live there. */
  agentThreadListEvents = async (threadId: string): Promise<AgentThreadEventWire[]> =>
    listAgentThreadEvents({ store: this.stores.experienceCopilot }, threadId);

  // ─── Branch-sidechat fork + summary (SIDECHAT_PLAN SC-20) ────────────────

  /** SC-20: the fork + summary pair — thin wiring over the domain module
   *  (branch-sidechat-fork.ts), which owns the ownership guards, the typed
   *  400, the id remap, the store copy, and the plan copy. */
  private forkDeps() {
    return {
      chats: this.stores.chats,
      messages: this.stores.messages,
      experienceCopilot: this.stores.experienceCopilot,
      plans: this.stores.agentPlans,
      decks: this.stores.storyDecks,
    };
  }

  agentBranchForkSidechat = async (
    chatId: string,
    sourceBranchId: string,
    targetBranchId: string,
  ): Promise<AgentBranchForkSidechatResult> => {
    const copied = await forkBranchSidechat(this.forkDeps(), chatId, sourceBranchId, targetBranchId);
    return { copiedThreads: copied.map((thread) => ({ threadId: thread.threadId, agentKind: thread.agentKind })) };
  };

  agentBranchSidechatSummary = async (
    chatId: string,
    branchId: string,
  ): Promise<AgentBranchSidechatSummary> =>
    summarizeBranchSidechat(this.forkDeps(), chatId, branchId);

  experienceCopilotGetContext = async (threadId: string): Promise<ExperienceCopilotContextState> =>
    readCopilotContextState(this.stores.experienceCopilot, threadId);

  experienceCopilotPatchContext = async (
    threadId: string,
    body: { autoCompact?: boolean },
  ): Promise<ExperienceCopilotContextState> =>
    patchCopilotContextState(this.stores.experienceCopilot, threadId, body);

  experienceCopilotGetContextLinks = async (threadId: string): Promise<ExperienceCopilotContextLink[]> =>
    readContextLinks(this.stores.experienceCopilot, threadId);

  experienceCopilotSetContextLinks = async (
    threadId: string,
    links: ExperienceCopilotContextLink[],
  ): Promise<ExperienceCopilotContextLink[]> =>
    replaceContextLinks(this.stores.experienceCopilot, threadId, links);

  experienceCopilotCompact = async (
    threadId: string,
    body: { providerProfileId?: string; model?: string },
    signal?: AbortSignal,
  ): Promise<ExperienceCopilotCompactResult> => {
    if (this.compactionKinds.size === 0) {
      throw notFound("ProviderProfileService", "Copilot compaction is unavailable (no provider profile service).");
    }
    // Dispatch by the thread's kind: a script thread summarizes with the
    // SCRIPT service's prompt, never the experience one.
    const kindId = await this.resolveThreadKind(threadId);
    const compaction = this.compactionKinds.get(kindId);
    if (compaction === undefined) throw new AgentKindNotWiredError(kindId, "compaction");
    const { digest, metrics } = await compaction.compact({
      threadId,
      ...(body.providerProfileId !== undefined ? { providerProfileId: body.providerProfileId } : {}),
      ...(body.model !== undefined ? { model: body.model } : {}),
      ...(signal ? { signal } : {}),
    });
    return { digest: toMessageWire(digest), metrics: toMetricsWire(metrics) };
  };

  experienceCopilotSummarizeAttachment: ExperienceCopilotRuntimeApi['experienceCopilotSummarizeAttachment'] =
    (...args) => this.attachmentActions.summarizeAttachment(...args);

  experienceCopilotClearAttachmentSummary: ExperienceCopilotRuntimeApi['experienceCopilotClearAttachmentSummary'] =
    (...args) => this.attachmentActions.clearAttachmentSummary(...args);

  experienceCopilotSetAttachmentIncluded: ExperienceCopilotRuntimeApi['experienceCopilotSetAttachmentIncluded'] =
    (...args) => this.attachmentActions.setIncluded(...args);

  experienceCopilotDeleteAttachment: ExperienceCopilotRuntimeApi['experienceCopilotDeleteAttachment'] =
    (...args) => this.attachmentActions.deleteAttachment(...args);

  /** CA-4g1: the lightbox's image-description pair — thin delegates over the
   *  shared attachment-actions module (the ladder + the chat twin's rules). */
  experienceCopilotUpdateAttachmentDescription: ExperienceCopilotRuntimeApi['experienceCopilotUpdateAttachmentDescription'] =
    (...args) => this.attachmentActions.updateDescription(...args);

  experienceCopilotRegenerateAttachmentDescription: ExperienceCopilotRuntimeApi['experienceCopilotRegenerateAttachmentDescription'] =
    (...args) => this.attachmentActions.regenerateDescription(...args);

  /** CA-4e1: thin delegate — the profile lookup + the ONE image-route rule
   *  live in adapters/chat-image-route.ts (`resolveProfileImageRoute`). */
  experienceCopilotGetImageRoute: ExperienceCopilotRuntimeApi['experienceCopilotGetImageRoute'] =
    (providerProfileId, model) => {
      const providers = this.providerProfileService;
      if (!providers) throw notFound("ProviderProfile", "Provider profile service is unavailable.");
      return resolveProfileImageRoute(this.stores, providers, providerProfileId, model);
    };

  /** AP-8: delete one turn — thin wiring over adapters/experience-copilot-
   *  turn-delete.ts (the store sibling call + the error mapping live there;
   *  this file sits at its size cap). */
  experienceCopilotDeleteTurn = (
    threadId: string,
    body: ExperienceCopilotTurnDeleteRequest,
  ): Promise<ExperienceCopilotTurnDeleteResult> =>
    deleteCopilotTurnWire(this.stores.db, threadId, body, { store: this.stores.experienceCopilot, cleanup: this.attachmentAssetCleanup });

  /** AP-30: edit one assistant text row in place — thin wiring over
   *  adapters/experience-copilot-message-edit.ts (the turn-delete sibling
   *  pattern; this file sits at its size cap). */
  experienceCopilotEditMessage = (
    threadId: string,
    messageId: string,
    content: string,
  ): Promise<ExperienceCopilotMessageWire> =>
    editCopilotMessageWire(this.stores.experienceCopilot, threadId, messageId, content);

}
