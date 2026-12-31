import {
  brandId,
  PROVIDER_AUTH_KIND,
  type ActiveSummaryAttempt,
  type ActiveSummarySnapshot,
  type Attachment,
  type ChatBranchId,
  type ChatId,
  type ChatSummarySource,
  type EventBus,
  type ProviderPlanBinding,
  type StoredProviderProfileWithAuthorization,
} from "@vibe-tavern/domain";
import type { StoreContainer } from "@vibe-tavern/db";
import type { SessionRuntime } from "../../runtime/session/session-runtime.js";
import type { ConfigPatchResponse, SummaryResponse } from "../../api/contract/session-types.js";
import type { ProviderProfileService } from "../providers/provider-profile-service.js";
import { OpenAiPlanBackgroundDeniedError } from "../providers/siwc/openai-plan-invocation.js";
import { nonstreamingProviderExecute } from "../../infrastructure/ai/nonstreaming-provider-executor.js";
import { cancelled, notFound, validation } from "../../shared/errors.js";
import type { ChatSummaryBudget, EstimateChatSummaryBudgetInput, ManualSummaryRunState, ManualSummaryStopResponse } from "@vibe-tavern/api-contracts";
import { AgentRunRegistry } from "../agent/agent-run-registry.js";
import { BackgroundTaskLocks } from "../../shared/background-task-locks.js";
import type { AssemblePromptResponse } from "@vibe-tavern/domain";
import {
	resolveEffectiveSummaryProfile,
} from "./summary-generation-seam.js";
import { logSendDebug } from "../../shared/send-debug-log.js";
import { renderAttachmentsAsText, type AttachmentAssetLoader } from "../../infrastructure/ai/vision-gate.js";

export interface SummarizeChatInput {
  chatId: string;
  providerProfileId: string;
  model?: string;
  maxMessages: number;
  // SUM-2: per-call override. Absent = inherit from profile (legacy full path).
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export interface GenerateChatSummaryInput {
  chatId: string;
  providerProfileId: string;
  model?: string;
  summarizedFrom: number;
  summarizedTo: number;
  targetSummaryId?: string;
  label?: string;
  includeInContext?: boolean;
  excludeSummarized?: boolean;
  source?: 'manual' | 'auto';
  /** Shared lifecycle identity across start, terminal notification, active snapshot, and POST result. */
  attemptId?: string;
  // SUMMARY_PRIOR_CONTEXT_PLAN (SPC-3): prior-context controls threaded through
  // to assembleRangedSummaryPrompt. Auto fills both from autoSummaryConfig;
  // manual ranged omits maxPriorSummaries → lifecycle defaults to 10.
  includePriorSummaries?: boolean;
  maxPriorSummaries?: number;
  // SUM-2: per-call sampler overrides. Absent = inherit from the effective
  // provider profile. temperature/maxOutputTokens reach the executor as
  // overrides; contextBudget caps the assembler's history budget.
  temperature?: number;
  maxOutputTokens?: number;
  contextBudget?: number;
  signal?: AbortSignal;
}

export interface SummarizeChatResult {
  summary: string;
  snapshot: ConfigPatchResponse;
}

export interface GenerateChatSummaryResult {
  summary: string;
  chatSummary: Awaited<ReturnType<StoreContainer['chatSummaries']['create']>>;
  snapshot: SummaryResponse;
  attemptId: string;
}

type ManualSummaryOwner = { chatId: string; attemptId: string; from: number; to: number; label: string };
type AutoSummaryConfig = NonNullable<Awaited<ReturnType<StoreContainer["chats"]["getById"]>>>["autoSummaryConfig"];
type AutoSummaryPlanSelection = { profile: StoredProviderProfileWithAuthorization; binding: ProviderPlanBinding; useChatModel: boolean };
const manualSummaryKey = (chatId: string) => `summary:${chatId}`;

export class ChatSummaryService {
  private readonly autoSummaryLocks = new BackgroundTaskLocks();
  /** Independent from automatic summaries and chat/agent reply generation. */
  private readonly manualRuns = new AgentRunRegistry<ManualSummaryOwner>();
  /** In-memory view of active manual and automatic attempts paired with a monotonic sequence watermark. */
  private readonly activeAttempts = new Map<string, ActiveSummaryAttempt>();
  private nextAttemptSeq = 0;

  constructor(
    private readonly stores: StoreContainer,
    private readonly sessionRuntime: SessionRuntime,
    private readonly providerProfiles: ProviderProfileService,
    /** Typed bus for background notifications (W7). Optional so non-runtime callers (tests) need not supply one. */
    private readonly events: EventBus | null = null,
    private readonly execute: typeof nonstreamingProviderExecute = nonstreamingProviderExecute,
    private readonly assetLoader?: AttachmentAssetLoader,
  ) {}

  /** Atomic point-in-time snapshot of active manual and automatic attempts for watch ack / reconnect. */
  getActiveSummarySnapshot(chatIds?: readonly string[]): ActiveSummarySnapshot {
    const filter = chatIds ? new Set(chatIds) : null;
    const active: ActiveSummaryAttempt[] = [];
    for (const attempt of this.activeAttempts.values()) {
      if (filter === null || filter.has(attempt.chatId)) active.push({ ...attempt });
    }
    return { watermark: this.nextAttemptSeq, active };
  }

  private beginAttempt(meta: {
    chatId: string;
    source: ChatSummarySource;
    from: number;
    to: number;
    label: string;
    attemptId?: string;
    startedAt?: number;
  }): string {
    const attemptId = meta.attemptId ?? crypto.randomUUID();
    const seq = ++this.nextAttemptSeq;
    this.activeAttempts.set(attemptId, {
      chatId: meta.chatId,
      attemptId,
      source: meta.source,
      startedAt: meta.startedAt ?? Date.now(),
      from: meta.from,
      to: meta.to,
      label: meta.label,
    });
    this.events?.emit("chat.notification", {
      chatId: meta.chatId,
      kind: "summary.started",
      source: meta.source,
      attemptId,
      seq,
    });
    return attemptId;
  }

  private finishAttempt(
    attemptId: string,
    payload:
      | { readonly chatId: string; readonly kind: "summary.generated"; readonly source: ChatSummarySource; readonly summaryId: string; readonly label: string }
      | { readonly chatId: string; readonly kind: "summary.failed"; readonly source: ChatSummarySource }
      | { readonly chatId: string; readonly kind: "summary.cancelled"; readonly source: "manual" },
  ): void {
    this.activeAttempts.delete(attemptId);
    const seq = ++this.nextAttemptSeq;
    this.events?.emit("chat.notification", { ...payload, attemptId, seq });
  }

  /** BR-13b: whether a summary write is in flight — a manual summary run
   *  (the {@link manualRuns} registry) or an automatic summary task (the
   *  trailing lock set). The server's ONE busy answer (server-busy.ts) reads
   *  this through the runtime wiring, so a live merge is refused while a
   *  summary would still write into the database. */
  hasInFlightWork(): boolean {
    return this.manualRuns.active().length > 0 || this.autoSummaryLocks.hasAnyActive();
  }

  /** BR-1d: reserve before any await; the request never owns this signal.
   * Keep the original result/error in memory only until the waiting handler
   * settles, not serialized into a retained SSE log. */
  async startManualSummary(input: Omit<GenerateChatSummaryInput, "signal" | "source" | "attemptId">): Promise<GenerateChatSummaryResult> {
    const attemptId = crypto.randomUUID();
    const owner = { chatId: input.chatId, attemptId, ...resolveSummaryRange(input) };
    const request = { ...input };
    const service = this;
    const outcome: { current?: { ok: true; result: GenerateChatSummaryResult } | { ok: false; error: unknown } } = {};
    const run = this.manualRuns.start(manualSummaryKey(input.chatId), owner, async function* (signal) {
      try {
        outcome.current = { ok: true, result: await service.generateChatSummary({ ...request, source: "manual", attemptId, signal }) };
      } catch (error) {
        outcome.current = { ok: false, error: signal.aborted ? cancelled("Summary generation was cancelled.") : error };
        throw error;
      }
    });
    await run.done;
    if (!outcome.current) throw new Error("Manual summary run ended without a result.");
    if (!outcome.current.ok) throw outcome.current.error;
    return outcome.current.result;
  }

  getManualSummaryRun(chatId: string): ManualSummaryRunState {
    const run = this.manualRuns.active().find(({ threadId }) => threadId === manualSummaryKey(chatId));
    return run
      ? { from: run.owner.from, to: run.owner.to, label: run.owner.label, startedAt: run.startedAt, attemptId: run.owner.attemptId }
      : null;
  }

  stopManualSummary(chatId: string): ManualSummaryStopResponse {
    return { stopped: this.manualRuns.stop(manualSummaryKey(chatId)) };
  }

  async summarizeChat(input: SummarizeChatInput): Promise<SummarizeChatResult> {
    const providerProfileId = input.providerProfileId.trim();
    if (!providerProfileId) {
      throw validation("Provider profile is required for summarization.");
    }

    const maxMessages = normalizeMaxMessages(input.maxMessages);
    // SO-36: this route is an activity cause — the user asked for this run —
    // so a plan-bound profile is admitted without background consent.
    const profile = await this.providerProfiles.getProviderProfileForActivity(providerProfileId, "activity");
    if (!profile) {
      throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
    }
    const model = input.model?.trim() || profile.defaultModel?.trim();
    if (!model) {
      throw validation("Select a model for summarization.");
    }
    const effectiveProfile = await resolveEffectiveSummaryProfile(profile, model, this.providerProfiles);

    const chatId = brandId<ChatId>(input.chatId);
    logSendDebug("summary.generate.start", { chatId: input.chatId, providerProfileId, model, maxMessages });
    const assembled = await this.sessionRuntime.chatLifecycle.assembleSummaryPrompt({
      chatId,
      model,
      recentMessageLimit: maxMessages,
      contextBudget: effectiveProfile.contextBudget ?? null,
    });

    const prompt = await withSummaryAttachmentsAsText(withSummaryPromptAsFinalUserMessage(assembled.prompt), this.assetLoader);
    const messages = Array.isArray(prompt.finalPayload?.messages) ? prompt.finalPayload.messages : [];
    logSendDebug("summary.generate.prompt", {
      chatId: input.chatId,
      messageCount: messages.length,
      lastRole: (messages[messages.length - 1] as { role?: unknown } | undefined)?.role ?? null,
      layerIds: prompt.layers.map((layer) => layer.id),
    });

    const startedAt = Date.now();
    const result = await this.execute({
      profile: effectiveProfile,
      model,
      prompt,
      signal: input.signal,
      overrideMaxTokens: input.maxOutputTokens,
    });
    const summary = result.text.trim();
    if (!summary) {
      throw validation("Provider returned an empty summary.");
    }

    const snapshot = await this.sessionRuntime.chatLifecycle.updateChatSummary(chatId, summary);
    logSendDebug("summary.generate.done", {
      chatId: input.chatId,
      providerProfileId,
      model,
      maxMessages,
      latencyMs: Date.now() - startedAt,
      summaryLength: summary.length,
    });

    return { summary, snapshot };
  }

  async estimateChatSummaryBudget(input: EstimateChatSummaryBudgetInput & { chatId: string; signal?: AbortSignal }): Promise<ChatSummaryBudget> {
    input.signal?.throwIfAborted();
    const providerProfileId = input.providerProfileId.trim();
    if (!providerProfileId) throw validation("Provider profile is required for summarization.");
    // Only read the stored profile to resolve a missing model. Do not admit
    // activity, check credentials, discover models or open the run registry.
    const profile = await this.providerProfiles.getProviderProfile(providerProfileId);
    if (!profile) throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
    const { from, to } = resolveSummaryRange(input);
    return this.sessionRuntime.chatLifecycle.estimateRangedSummaryBudget({
      chatId: brandId<ChatId>(input.chatId),
      branchId: brandId<ChatBranchId>(input.branchId),
      model: resolveRangedSummaryModel(input.model, profile.defaultModel),
      summarizedFrom: from,
      summarizedTo: to,
      contextBudget: input.contextBudget,
      includePriorSummaries: input.includePriorSummaries,
      maxPriorSummaries: input.maxPriorSummaries,
      signal: input.signal,
    });
  }

  async generateChatSummary(input: GenerateChatSummaryInput): Promise<GenerateChatSummaryResult> {
    // Auto-summary owns its existing lifecycle in triggerAutoSummary; do not
    // duplicate its events or change their payloads when sharing the generator.
    if (input.source === "auto") {
      const result = await this.generateRangedSummary(input);
      return { ...result, attemptId: input.attemptId ?? "" };
    }
    const range = resolveSummaryRange(input);
    const attemptId = this.beginAttempt({
      chatId: input.chatId,
      source: "manual",
      from: range.from,
      to: range.to,
      label: range.label,
      attemptId: input.attemptId,
    });
    try {
      const result = await this.generateRangedSummary(input);
      this.finishAttempt(attemptId, {
        chatId: input.chatId,
        kind: "summary.generated",
        source: "manual",
        summaryId: result.chatSummary.id,
        label: result.chatSummary.label,
      });
      return { ...result, attemptId };
    } catch (error) {
      this.finishAttempt(
        attemptId,
        input.signal?.aborted
          ? { chatId: input.chatId, kind: "summary.cancelled", source: "manual" }
          : { chatId: input.chatId, kind: "summary.failed", source: "manual" },
      );
      throw error;
    }
  }

  private async generateRangedSummary(input: GenerateChatSummaryInput, planSelection?: AutoSummaryPlanSelection): Promise<Omit<GenerateChatSummaryResult, "attemptId">> {
    input.signal?.throwIfAborted();
    const providerProfileId = input.providerProfileId.trim();
    if (!providerProfileId) {
      throw validation("Provider profile is required for summarization.");
    }
    const profile = planSelection?.profile ?? (input.source === "auto"
      ? await this.providerProfiles.getProviderProfile(providerProfileId)
      : await this.providerProfiles.getProviderProfileForActivity(providerProfileId, "activity"));
    if (!profile) {
      throw notFound("ProviderProfile", `Provider profile '${providerProfileId}' was not found.`);
    }
    const model = resolveRangedSummaryModel(input.model, profile.defaultModel);
    const effectiveProfile = await resolveEffectiveSummaryProfile(profile, model, this.providerProfiles);

    const chatId = brandId<ChatId>(input.chatId);
    const { from, to, label } = resolveSummaryRange(input);
    logSendDebug("summary.range.generate.start", { chatId: input.chatId, providerProfileId, model, from, to });

    const assembled = await this.sessionRuntime.chatLifecycle.assembleRangedSummaryPrompt({
      chatId,
      model,
      summarizedFrom: from,
      summarizedTo: to,
      contextBudget: input.contextBudget ?? null,
      includePriorSummaries: input.includePriorSummaries,
      maxPriorSummaries: input.maxPriorSummaries,
    });
    const prompt = await withSummaryAttachmentsAsText(withSummaryPromptAsFinalUserMessage(assembled.prompt), this.assetLoader);
    if (planSelection) await this.recheckAutoSummaryPlanSelection(chatId, planSelection);
    const startedAt = Date.now();
    const result = await this.execute({
      profile: effectiveProfile,
      model,
      prompt,
      signal: input.signal,
      overrideMaxTokens: input.maxOutputTokens,
      overrideTemperature: input.temperature,
    });
    // A provider may finish just after the user stops it; never save that late
    // manual result or emit a successful completion for a cancelled request.
    input.signal?.throwIfAborted();
    const summary = result.text.trim();
    if (!summary) {
      throw validation("Provider returned an empty summary.");
    }

    const existing = input.targetSummaryId
      ? await this.stores.chatSummaries.getById(input.targetSummaryId)
      : null;
    // Cancellation may arrive during the target-row lookup as well as the model call.
    input.signal?.throwIfAborted();
    const chatSummary = existing
      ? await this.stores.chatSummaries.update(existing.id, {
          label,
          content: summary,
          summarizedFrom: from,
          summarizedTo: to,
          includeInContext: input.includeInContext ?? existing.includeInContext,
          excludeSummarized: input.excludeSummarized ?? existing.excludeSummarized,
        })
      : await this.stores.chatSummaries.create({
          chatId: input.chatId,
          branchId: assembled.branchId,
          label,
          content: summary,
          summarizedFrom: from,
          summarizedTo: to,
          includeInContext: input.includeInContext ?? true,
          excludeSummarized: input.excludeSummarized ?? true,
          source: input.source ?? 'manual',
        });
    const snapshot = await this.sessionRuntime.buildSummaryResponse(chatId);
    logSendDebug("summary.range.generate.done", {
      chatId: input.chatId,
      summaryId: chatSummary.id,
      providerProfileId,
      model,
      from,
      to,
      latencyMs: Date.now() - startedAt,
      summaryLength: summary.length,
    });
    return { summary, chatSummary, snapshot };
  }

  private async resolveAutoSummaryProfile(config: AutoSummaryConfig): Promise<StoredProviderProfileWithAuthorization | null> {
    if (config.useChatModel) return this.providerProfiles.resolveActiveProviderProfile();
    return config.providerProfileId
      ? this.providerProfiles.getProviderProfileForActivity(config.providerProfileId, "activity")
      : null;
  }

  private async recheckAutoSummaryPlanSelection(chatId: string, selection: AutoSummaryPlanSelection): Promise<void> {
    const config = (await this.stores.chats.getById(chatId))?.autoSummaryConfig;
    const current = config?.enabled && config.useChatModel === selection.useChatModel
      ? await this.resolveAutoSummaryProfile(config)
      : null;
    if (current?.id !== selection.profile.id) throw new OpenAiPlanBackgroundDeniedError(selection.binding);
    await this.providerProfiles.admitProfileActivity(current, { selectedPlanBinding: selection.binding });
  }

  async triggerAutoSummary(chatIdValue: string): Promise<void> {
    const chat = await this.stores.chats.getById(chatIdValue);
    if (!chat) return;
    const config = chat.autoSummaryConfig;
    if (!config.enabled) return;

    const lockKey = `${chat.id}:${chat.activeBranchId}`;
    await this.autoSummaryLocks.runExclusive(
      lockKey,
      async () => {
        const summaries = await this.stores.chatSummaries.listByChatBranch(chat.id, chat.activeBranchId);
        const lastCovered = summaries.reduce((max, summary) => Math.max(max, summary.summarizedTo), 0);
        const messages = await this.stores.messages.getMessages(chat.activeBranchId);
        const currentLast = Math.max(1, messages.reduce((max, message) => Math.max(max, message.position + 1), 0) - 1);
        if (currentLast - lastCovered < config.everyN) return;

        const profile = await this.resolveAutoSummaryProfile(config);
        const planSelection = profile?.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan
          ? { profile, binding: profile.authorization.planBinding, useChatModel: config.useChatModel }
          : undefined;
        // Skip unavailable plan routes before showing a spinner and recheck after prompt assembly.
        try {
          if (planSelection) await this.recheckAutoSummaryPlanSelection(chat.id, planSelection);
        } catch (error) {
          if (error instanceof OpenAiPlanBackgroundDeniedError) {
            logSendDebug("summary.auto.skip", {
              chatId: chat.id,
              reason: "plan_background_not_permitted",
              providerProfileId: config.providerProfileId ?? null,
              useChatModel: config.useChatModel,
            });
            return;
          }
          throw error;
        }
        if (!profile?.id) {
          logSendDebug("summary.auto.skip", { chatId: chat.id, reason: "no_provider" });
          return;
        }
        const model = config.model?.trim() || profile.defaultModel?.trim();
        if (!model) {
          logSendDebug("summary.auto.skip", { chatId: chat.id, reason: "no_model", providerProfileId: profile.id });
          return;
        }

        // W7: emit "started" so the badge can show a spinner for the duration of
        // the generation. Emitted only AFTER the enabled/provider/model/enough-
        // messages checks pass — skip paths above stay silent (nothing to see).
        const label = `T${lastCovered + 1}–T${currentLast}`;
        const attemptId = this.beginAttempt({
          chatId: chat.id,
          source: "auto",
          from: lastCovered + 1,
          to: currentLast,
          label,
        });
        try {
          const result = await this.generateRangedSummary({
            chatId: chat.id,
            providerProfileId: profile.id,
            model,
            summarizedFrom: lastCovered + 1,
            summarizedTo: currentLast,
            label,
            includeInContext: true,
            excludeSummarized: config.excludeSummarized,
            source: 'auto',
            includePriorSummaries: config.includePriorSummaries,
            maxPriorSummaries: config.maxPriorSummaries,
          }, planSelection);
          // W7: notify any open per-chat SSE channel that a background summary landed.
          // `chatSummary` is the just-created record; the null guard is for the type only.
          if (result.chatSummary) {
            this.finishAttempt(attemptId, {
              chatId: chat.id,
              kind: "summary.generated",
              source: "auto",
              summaryId: result.chatSummary.id,
              label,
            });
          } else {
            this.activeAttempts.delete(attemptId);
          }
        } catch (err) {
          // Surface the failure so the badge stops spinning and the user gets an
          // error toast; re-throw so runExclusive's error handler still logs it
          // (summary.auto.error) as before.
          this.finishAttempt(attemptId, { chatId: chat.id, kind: "summary.failed", source: "auto" });
          throw err;
        }
      },
      (err) => logSendDebug("summary.auto.error", {
        chatId: chat.id,
        branchId: chat.activeBranchId,
        message: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  async saveChatSummary(input: { chatId: string; summary: string }): Promise<SummarizeChatResult> {
    const chatId = brandId<ChatId>(input.chatId);
    const summary = input.summary.trim();
    const snapshot = await this.sessionRuntime.chatLifecycle.updateChatSummary(chatId, summary);
    return { summary, snapshot };
  }
}

function resolveRangedSummaryModel(requested?: string, defaultModel?: string | null): string {
  const model = requested?.trim() || defaultModel?.trim();
  if (!model) throw validation("Select a model for summarization.");
  return model;
}

/** The same normalized range/label describes the estimate, active job and saved row. */
function resolveSummaryRange(input: Pick<GenerateChatSummaryInput, "summarizedFrom" | "summarizedTo" | "label">) {
  const from = normalizeRangePoint(input.summarizedFrom, 1);
  const to = normalizeRangePoint(input.summarizedTo, from);
  return { from, to, label: input.label?.trim() || `T${from}–T${to}` };
}

function normalizeRangePoint(value: number, minimum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.max(minimum, Math.floor(value));
}

function normalizeMaxMessages(value: number): number {
  if (!Number.isFinite(value)) return 20;
  return Math.max(1, Math.floor(value));
}

/** Inline attachments before execution, then remove them so neither vision nor
 *  STT can run on a summary. Preserve all other payload/trace fields verbatim. */
export async function withSummaryAttachmentsAsText(
  prompt: AssemblePromptResponse,
  assetLoader?: AttachmentAssetLoader,
): Promise<AssemblePromptResponse> {
  const payload = prompt.finalPayload as { messages?: unknown } | undefined;
  if (!Array.isArray(payload?.messages)) return prompt;
  let changed = false;
  const messages: unknown[] = [];
  for (const record of payload.messages) {
    if (!record || typeof record !== "object") {
      messages.push(record);
      continue;
    }
    const message = record as { role?: unknown; content?: unknown; attachments?: Attachment[] };
    if (message.role !== "user" || typeof message.content !== "string" || !Array.isArray(message.attachments)) {
      messages.push(record);
      continue;
    }
    const { attachments, ...textMessage } = message;
    const blocks = await renderAttachmentsAsText(attachments, assetLoader);
    messages.push({ ...textMessage, content: blocks.length ? `${message.content}\n\n${blocks.join("\n\n")}` : message.content });
    changed = true;
  }
  return changed ? { ...prompt, finalPayload: { ...prompt.finalPayload, messages } } : prompt;
}

export function withSummaryPromptAsFinalUserMessage(prompt: AssemblePromptResponse): AssemblePromptResponse {
  const payload = prompt.finalPayload as { messages?: unknown } | undefined;
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const summaryLayer = prompt.layers.find((layer) => layer.id === "prompt_preset_summary");
  if (!summaryLayer?.text.trim()) {
    return prompt;
  }

  return {
    ...prompt,
    finalPayload: {
      ...(prompt.finalPayload ?? {}),
      messages: [
        ...messages.filter((message) => {
          if (!message || typeof message !== "object") return true;
          return (message as { layerId?: unknown }).layerId !== "prompt_preset_summary";
        }),
        {
          role: "user",
          content: summaryLayer.text,
          layerId: "prompt_preset_summary",
        },
      ],
    },
  };
}
