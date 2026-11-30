/**
 * useChatController — non-streaming cancellation cleanup.
 *
 * Characterization tests for the message-level state machine around
 * `handleRegenerateMessage` when the active profile has `streamResponse=false`
 * (the non-streaming path). The regression under test: an early `return` in
 * the non-stream abort branch skipped `setMessageActionId(null)`, leaving the
 * regenerated message permanently busy (`MessageBlock.isBusy` /
 * `isBranching` both key off `messageActionId === messageId`).
 *
 * The test exercises the controller end-to-end (action layer → api/chat-api →
 * store cleanup) with `regenerateChatMessage` stubbed to settle on demand, so
 * the abort/error/success boundaries are observable without a server.
 */
import { describe, test, expect, beforeEach, mock } from "bun:test";

import { brandId, normalizeInsightsConfig, type ChatBranchId, type CharacterId, type ChatId, type PromptPresetId } from "@vibe-tavern/domain";
import type { CoauthorLoreBundle, RegenerateOverride } from "@vibe-tavern/api-contracts";
import type { DiceRollSnapshot, ExperienceQueuedAttachmentView } from "../api/types.js";
import type { ExperienceScopeState } from "../stores/experience-store.js";
import type { GenerationMetadata } from "../lib/generation-metadata.js";
import { useDomEnv } from "../../test/dom-env.js";
import { wireBranch, wireChat, wirePersona, wireProviderProfile, wirePromptPreset, wireUiSettings } from "../../test/wire-fixtures.js";

useDomEnv();

const { act, renderHook } = await import("@testing-library/react");
// The real modal store: the vision toast's action must open Settings on the Images section.
const { useModalStore } = await import("../stores/modal-store.js");

// --- chat-api stubs (the functions the non-stream path crosses) ---
const regenerateChatMessage = mock();
const regenerateChatMessageStream = mock();
const sendChatMessageStream = mock();
const fetchChat = mock();
const stopChatGeneration = mock();
const sendChatMessageAction = mock();
const generateReplyAction = mock();
// LS-4a: the non-stream continue entry handleContinueMessage calls.
const continueMessageAction = mock();

const realChatApi = await import("../api/chat-api.js");
const realChatActions = await import("../stores/api-actions/chat-actions.js");
const realLocaleHelpers = await import("../i18n/locale-helpers.js");
const { default: i18next } = await import("i18next");
const { default: en } = await import("../i18n/locales/en.json");
const overflowToastI18n = i18next.createInstance();
void overflowToastI18n.init({
	lng: "en",
	resources: { en: { translation: en } },
	keySeparator: false,
	nsSeparator: false,
	interpolation: { prefix: "{", suffix: "}", escapeValue: false },
	initAsync: false,
});
const realSonner = await import("sonner");
// P21 (overflowAlert): the overflow warning toast. A delegating wrapper —
// NOT Object.assign on the real toast singleton (that mutation would leak
// into every other file sharing this worker, R4): callable surface forwards
// to the real toast, only `warning` is swapped for the test mock.
const toastWarning = mock();
// The provider-cut path's error toast is pinned the same way.
const toastError = mock();
const toastMock = new Proxy(realSonner.toast, {
	get(target, prop) {
		if (prop === "warning") return toastWarning;
		if (prop === "error") return toastError;
		return Reflect.get(target, prop, target);
	},
	apply(target, _thisArg, args) {
		return Reflect.apply(target, target, args);
	},
}) as typeof realSonner.toast;
mock.module("sonner", () => ({
	...realSonner,
	toast: toastMock,
}));
mock.module("../api/chat-api.js", () => {
  return { ...realChatApi, regenerateChatMessage, regenerateChatMessageStream, sendChatMessageStream, fetchChat, stopChatGeneration };
});

// sendChatMessageAction (chat-actions) is the non-stream send entry handleSend
// calls; stubbed separately so the non-stream dice path can be exercised end
// to end while all unrelated exports remain real. continueMessageAction is
// stubbed for the same reason (LS-4a).
mock.module("../stores/api-actions/chat-actions.js", () => {
	return { ...realChatActions, sendChatMessageAction, generateReplyAction, continueMessageAction };
});

// Most controller assertions use stable i18n keys; the overflow path calls
// the real translation function to pin interpolation as rendered to users.
mock.module("../i18n/locale-helpers.js", () => ({
	...realLocaleHelpers,
	getT: () => (key: string, options?: Record<string, unknown>) => (
		key === "lore_overflow_toast"
			? String(overflowToastI18n.t("lore_overflow_toast", options))
			: key
	),
}));

// SC-21: handleFork is a thin delegate to forkBranchFlow (the gate + timer
// live there per the file-size ratchet) — stubbed so this file pins the
// wiring while branch-fork.test.ts pins the gate itself.
const forkBranchFlow = mock();
mock.module("./branch-fork.js", () => ({ forkBranchFlow }));

const { useChatController, diceSendBlockReason } = await import("./use-chat-controller.js");
const { ProviderStreamError, markUserMessageSaved } = await import("../api/provider-stream-error.js");
const { DiceApiError } = await import("../api/dice-api.js");
const { useDiceStore } = await import("../stores/dice-store.js");
const { useChatStore } = await import("../stores/chat-store.js");
const { usePerSendPrefillStore } = await import("../stores/per-send-prefill-store.js");
const { useProviderStore } = await import("../stores/provider-store.js");
const { useProviderDataStore } = await import("../stores/provider-data-store.js");
const { useSnapshotStore } = await import("../stores/snapshot-store.js");
const { useCoauthorTurnStore } = await import("../stores/coauthor-turn-store.js");
const { useBootstrapStore } = await import("../stores/api-actions/bootstrap-actions.js");
const { useExperienceStore } = await import("../stores/experience-store.js");
const { useGenerationQueueStore } = await import("../stores/generation-queue-store.js");

const CHAT = "chat-1" as ChatId;
const MSG = "msg-1";

function seedGenerationBatch(): void {
  useGenerationQueueStore.setState({
    batchesByChat: { [CHAT]: { messageId: MSG, variantIdsAtStart: ["variant-1"] } },
    recordsByChat: {
      [CHAT]: [
        {
          id: "failed-record",
          messageId: MSG,
          startVariantPosition: 1,
          origin: "regenerate",
          status: "failed",
          model: "failed-model",
          presetName: "Failed preset",
          presetId: "failed-preset",
          error: "kept failure",
        },
        {
          id: "running-record",
          messageId: MSG,
          startVariantPosition: 1,
          origin: "queue",
          status: "running",
          model: "running-model",
          presetName: "Running preset",
          presetId: "running-preset",
        },
        {
          id: "pending-record",
          messageId: MSG,
          startVariantPosition: 1,
          origin: "queue",
          status: "pending",
          model: "pending-model",
          presetName: "Pending preset",
          presetId: "pending-preset",
        },
      ],
    },
    jobsByChat: {
      [CHAT]: [{
        id: "running-job",
        chatId: CHAT,
        messageId: MSG,
        model: "running-model",
        promptPresetId: "running-preset",
        recordId: "running-record",
        status: "running",
        enqueuedAt: 1,
      }],
    },
  });
}

/** Stub that rejects with an AbortError-shaped error when the signal fires,
 *  mirroring how `fetch` rejects on `AbortController.abort()`. */
function rejectOnAbort(_chatId: ChatId, _messageId: string, opts?: { signal?: AbortSignal }): Promise<never> {
  return new Promise((_resolve, reject) => {
    opts?.signal?.addEventListener("abort", () => {
      const err = new Error("The user aborted a request");
      err.name = "AbortError";
      reject(err);
    });
  });
}

beforeEach(() => {
  regenerateChatMessage.mockReset();
  regenerateChatMessageStream.mockReset();
  sendChatMessageStream.mockReset();
  sendChatMessageAction.mockReset();
  generateReplyAction.mockReset();
  continueMessageAction.mockReset();
  fetchChat.mockReset();
  stopChatGeneration.mockReset();
  toastWarning.mockClear();
  toastError.mockClear();
  // ingestSnapshot preserves absent fields, so an empty snapshot is a safe
  // no-op refresh for the post-abort / post-error refetch.
  fetchChat.mockResolvedValue({});

  useChatStore.setState({
    activeChatId: CHAT,
    messageActionId: null,
    generations: {},
  });
  // Non-streaming mode — selects the `else` branch in handleRegenerateMessage.
  useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: false } }));
  // Active profile with a default model so `canSendViaActiveProfile` is true
  // (otherwise handleRegenerateMessage toasts + returns before touching state).
  useProviderDataStore.setState({
    profiles: [wireProviderProfile({ id: "p1", isActive: true, defaultModel: "gpt-x" })],
  });
  useBootstrapStore.setState({ data: null });
  useSnapshotStore.setState({ activeChat: null });
  useGenerationQueueStore.setState({ jobsByChat: {}, batchesByChat: {}, recordsByChat: {} });
});

describe("useChatController — handleRegenerateMessage (non-stream)", () => {

  test("plain regenerate keeps the provider-facing failure text on its record", async () => {
    const error = new ProviderStreamError("provider says no", "rate_limit");
    regenerateChatMessage.mockRejectedValue(error);
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleRegenerateMessage(MSG); });

    const records = useGenerationQueueStore.getState().recordsByChat[CHAT];
    expect(records).toHaveLength(1);
    expect(records).toMatchObject([{
      messageId: MSG, origin: "regenerate", status: "failed", error: "provider says no",
    }]);
    expect(toastError.mock.calls[0]![0]).toBe("provider says no");
    expect(records?.[0]?.error).toBe(toastError.mock.calls[0]![0]);
    expect(records?.[0]?.error).toBe(error.message);
  });

  test("stream metadata replaces the plain regenerate record's quick-switch guess", async () => {
    useProviderStore.setState((state) => ({ connection: { ...state.connection, streamResponse: true } }));
    let settle!: () => void;
    regenerateChatMessageStream.mockImplementation((_chatId: unknown, _messageId: unknown, opts: {
      onGenerationMetadata?: (metadata: GenerationMetadata) => void;
    }) => {
      opts.onGenerationMetadata?.({ modelId: "resolved-model", presetName: "Resolved preset" });
      return new Promise<void>((resolve) => { settle = resolve; });
    });
    const { result } = renderHook(() => useChatController());
    let pending!: Promise<void>;

    await act(async () => {
      pending = result.current.handleRegenerateMessage(MSG);
      await Promise.resolve();
    });
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toHaveLength(1);
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toMatchObject([{
      model: "resolved-model", presetName: "Resolved preset", status: "running",
    }]);

    await act(async () => { settle(); await pending; });
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toEqual([]);
  });

  test("continue leaves the batch, failed/running/pending records, and jobs untouched", async () => {
    seedGenerationBatch();
    continueMessageAction.mockResolvedValue({});
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleContinueMessage(MSG); });

    expect(continueMessageAction).toHaveBeenCalledWith(CHAT, MSG, expect.any(AbortSignal));
    expect(useGenerationQueueStore.getState().batchesByChat[CHAT]).toEqual({ messageId: MSG, variantIdsAtStart: ["variant-1"] });
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]?.map((record) => record.id))
      .toEqual(["failed-record", "running-record", "pending-record"]);
    expect(useGenerationQueueStore.getState().jobsByChat[CHAT]?.map((job) => job.id)).toEqual(["running-job"]);
  });

	test("non-stream send snapshots the visible quick-switch model and preset for its generation lifetime", async () => {
		let resolveSend!: () => void;
		sendChatMessageAction.mockImplementation(() => new Promise<void>((resolve) => { resolveSend = resolve; }));
		useChatStore.setState({ draft: "hello" });
		useSnapshotStore.setState({ activeChat: wireChat({ id: CHAT, mode: "rp", promptPresetId: brandId<PromptPresetId>("preset-1") }) });
		useBootstrapStore.setState({
			data: {
				initialChatId: null, snapshot: null, isFirstRun: false, allCharacters: [],
				promptPresets: [wirePromptPreset({ id: "preset-1", name: "Quick preset" })],
				uiSettings: wireUiSettings(),
				agentKindSettings: {},
				isArmServer: false,
			},
		});
		const { result } = renderHook(() => useChatController());

		let pending!: Promise<void>;
		await act(async () => {
			pending = result.current.handleSend();
			await Promise.resolve();
		});
		expect(useChatStore.getState().generations[CHAT]).toMatchObject({ modelId: "gpt-x", presetName: "Quick preset" });

		await act(async () => {
			resolveSend();
			await pending;
		});
		expect(useChatStore.getState().generations[CHAT]).toMatchObject({ modelId: null, presetName: null });
	});

	test("stream send exposes server generation metadata until the stream settles", async () => {
		let settleStream!: () => void;
		sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: {
			onGenerationMetadata?: (metadata: GenerationMetadata) => void;
		}) => {
			opts.onGenerationMetadata?.({ modelId: "resolved-model", presetName: "Resolved preset" });
			return new Promise<void>((resolve) => { settleStream = resolve; });
		});
		useProviderStore.setState((state) => ({ connection: { ...state.connection, streamResponse: true } }));
		useChatStore.setState({ draft: "hello" });
		const { result } = renderHook(() => useChatController());

		let pending!: Promise<void>;
		await act(async () => {
			pending = result.current.handleSend();
			await Promise.resolve();
		});
		expect(useChatStore.getState().generations[CHAT]).toMatchObject({
			isSending: true,
			modelId: "resolved-model",
			presetName: "Resolved preset",
		});

		await act(async () => {
			settleStream();
			await pending;
		});
		expect(useChatStore.getState().generations[CHAT]).toMatchObject({
			isSending: false,
			modelId: null,
			presetName: null,
		});
	});

  test("success clears messageActionId and isSending", async () => {
    regenerateChatMessage.mockResolvedValue({});
    const { result } = renderHook(() => useChatController());

    await act(async () => {
      await result.current.handleRegenerateMessage(MSG);
    });

    expect(useChatStore.getState().messageActionId).toBeNull();
    expect(useChatStore.getState().generations[CHAT]?.isSending).toBe(false);
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toEqual([]);
  });

  test("cancellation drops the plain regenerate record when the refreshed snapshot contains a partial variant", async () => {
    regenerateChatMessage.mockImplementation(rejectOnAbort);
    fetchChat.mockResolvedValueOnce({
      messages: [{ id: MSG, variants: [{ id: "partial-variant", isSelected: true }] }],
    });
    const { result } = renderHook(() => useChatController());
    let pending!: Promise<void>;

    await act(async () => {
      pending = result.current.handleRegenerateMessage(MSG);
      await Promise.resolve();
    });
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toHaveLength(1);

    await act(async () => {
      useChatStore.getState().abortGeneration(CHAT);
      await pending;
    });

    expect(fetchChat).toHaveBeenCalledWith(CHAT);
    expect(useSnapshotStore.getState().messagesById[MSG]?.variants).toHaveLength(1);
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toEqual([]);
  });

  test("cancel (abort) clears messageActionId and isSending — the regression under fix", async () => {
    regenerateChatMessage.mockImplementation(rejectOnAbort);
    const { result } = renderHook(() => useChatController());

    // Kick off the regeneration; flush the synchronous prefix
    // (setMessageActionId + startGeneration) before asserting the in-flight state.
    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.handleRegenerateMessage(MSG);
      await Promise.resolve();
    });

    expect(useChatStore.getState().messageActionId).toBe(MSG);
    expect(useChatStore.getState().generations[CHAT]?.isSending).toBe(true);
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toHaveLength(1);

    // User clicks Cancel — abortGeneration flips the abort flag synchronously,
    // the stubbed action rejects, the controller's catch must run cleanup.
    await act(async () => {
      useChatStore.getState().abortGeneration(CHAT);
      await pending;
    });

    expect(useChatStore.getState().messageActionId).toBeNull();
    expect(useChatStore.getState().generations[CHAT]?.isSending).toBe(false);
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toEqual([]);
  });

  test("provider error clears messageActionId and isSending", async () => {
    regenerateChatMessage.mockRejectedValue(new Error("provider boom"));
    const { result } = renderHook(() => useChatController());

    await act(async () => {
      await result.current.handleRegenerateMessage(MSG);
    });

    expect(useChatStore.getState().messageActionId).toBeNull();
    expect(useChatStore.getState().generations[CHAT]?.isSending).toBe(false);
  });
});

describe("useChatController — generation batch resets", () => {
  test("a valid Send clears the batch, records, and jobs before sending its unchanged body", async () => {
    seedGenerationBatch();
    useChatStore.setState({ draft: "hello", draftAttachments: [], generations: {}, messageActionId: null });
    seedRpSnapshot();
    let settle!: () => void;
    sendChatMessageAction.mockImplementation(() => new Promise<void>((resolve) => { settle = resolve; }));
    const { result } = renderHook(() => useChatController());

    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.handleSend();
      await Promise.resolve();
    });

    expect(sendChatMessageAction.mock.calls[0]?.slice(0, 4)).toEqual([CHAT, "hello", undefined, undefined]);
    expect(useGenerationQueueStore.getState().batchesByChat[CHAT]).toBeUndefined();
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toBeUndefined();
    expect(useGenerationQueueStore.getState().jobsByChat[CHAT]).toBeUndefined();
    await act(async () => { settle(); await pending; });
  });

  test("no-provider, empty-draft, and already-sending Sends leave queue state untouched", async () => {
    const activeProfiles = useProviderDataStore.getState().profiles;
    useProviderDataStore.setState({ profiles: [] });
    useChatStore.setState({ draft: "hello", draftAttachments: [], generations: {}, messageActionId: null });
    seedGenerationBatch();
    const noProvider = renderHook(() => useChatController());
    await act(async () => { await noProvider.result.current.handleSend(); });
    expect(useGenerationQueueStore.getState().batchesByChat[CHAT]?.messageId).toBe(MSG);
    noProvider.unmount();

    useProviderDataStore.setState({ profiles: activeProfiles });
    useChatStore.setState({ draft: "", draftAttachments: [], generations: {}, messageActionId: null });
    seedGenerationBatch();
    const emptyDraft = renderHook(() => useChatController());
    await act(async () => { await emptyDraft.result.current.handleSend(); });
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toHaveLength(3);
    emptyDraft.unmount();

    useChatStore.setState({ draft: "hello", draftAttachments: [], generations: {}, messageActionId: null });
    useChatStore.getState().startGeneration(CHAT);
    seedGenerationBatch();
    const alreadySending = renderHook(() => useChatController());
    await act(async () => { await alreadySending.result.current.handleSend(); });
    expect(useGenerationQueueStore.getState().jobsByChat[CHAT]).toHaveLength(1);
    expect(sendChatMessageAction).not.toHaveBeenCalled();
    alreadySending.unmount();
  });

  test("a valid Resend clears the batch, records, and jobs before its unchanged request", async () => {
    seedGenerationBatch();
    let settle!: () => void;
    generateReplyAction.mockImplementation(() => new Promise<void>((resolve) => { settle = resolve; }));
    const { result } = renderHook(() => useChatController());

    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.handleResend();
      await Promise.resolve();
    });

    expect(generateReplyAction).toHaveBeenCalledWith(CHAT, expect.any(AbortSignal));
    expect(useGenerationQueueStore.getState().batchesByChat[CHAT]).toBeUndefined();
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toBeUndefined();
    expect(useGenerationQueueStore.getState().jobsByChat[CHAT]).toBeUndefined();
    await act(async () => { settle(); await pending; });
  });

  test("a no-provider Resend leaves the batch, records, and jobs untouched", async () => {
    seedGenerationBatch();
    useProviderDataStore.setState({ profiles: [] });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleResend(); });

    expect(generateReplyAction).not.toHaveBeenCalled();
    expect(useGenerationQueueStore.getState().batchesByChat[CHAT]?.messageId).toBe(MSG);
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toHaveLength(3);
    expect(useGenerationQueueStore.getState().jobsByChat[CHAT]).toHaveLength(1);
  });
});

describe("useChatController — runRegenerateJob", () => {
  test("a provider failure settles only the linked running queue record with the shared toast text and preserves the override", async () => {
    const error = new ProviderStreamError("queue provider says no", "rate_limit");
    const override: RegenerateOverride = { model: "queued-model", promptPresetId: "queued-preset" };
    seedGenerationBatch();
    useProviderStore.setState((state) => ({ connection: { ...state.connection, streamResponse: true } }));
    regenerateChatMessageStream.mockRejectedValue(error);
    const { result } = renderHook(() => useChatController());

    let outcome: string | undefined;
    await act(async () => { outcome = await result.current.runRegenerateJob(CHAT, MSG, override); });

    const records = useGenerationQueueStore.getState().recordsByChat[CHAT];
    expect(outcome).toBe("failed");
    expect(regenerateChatMessageStream.mock.calls[0]?.[3]).toEqual(override);
    expect(records?.filter((record) => record.status === "failed")).toHaveLength(2);
    expect(records?.find((record) => record.id === "running-record")).toMatchObject({
      status: "failed", error: "queue provider says no",
    });
    expect(records?.find((record) => record.id === "running-record")?.error).toBe(toastError.mock.calls[0]?.[0]);
    expect(records?.find((record) => record.id === "running-record")?.error).not.toBe("generation_failed");
    expect(records?.find((record) => record.id === "running-record")?.error).not.toBe("regen_failed");
  });

  test("cancelling a queue regenerate does not turn its linked running record into a failure", async () => {
    seedGenerationBatch();
    useProviderStore.setState((state) => ({ connection: { ...state.connection, streamResponse: true } }));
    regenerateChatMessageStream.mockImplementation((_id: unknown, _messageId: unknown, opts: import("../api/stream.js").StreamOpts) => {
      opts.onGenerationContext?.({ runId: "run", chatId: CHAT, branchId: "branch", operation: "regenerate", messageId: MSG });
      return new Promise((resolve) => {
        stopChatGeneration.mockImplementation(async () => { resolve({ finishReason: "cancelled" }); return { stopped: true }; });
      });
    });
    const { result } = renderHook(() => useChatController());
    let pending!: Promise<string>;

    await act(async () => {
      pending = result.current.runRegenerateJob(CHAT, MSG);
      await Promise.resolve();
    });
    await act(async () => {
      useChatStore.getState().abortGeneration(CHAT);
      await pending;
    });

    const record = useGenerationQueueStore.getState().recordsByChat[CHAT]?.find((item) => item.id === "running-record");
    expect(record?.status).toBe("running");
    expect(record?.error).toBeUndefined();
  });

  test("the non-stream queue regenerate forwards the full override unchanged", async () => {
    const override: RegenerateOverride = { model: "queued-model", promptPresetId: "queued-preset" };
    useProviderStore.setState((state) => ({ connection: { ...state.connection, streamResponse: false } }));
    regenerateChatMessage.mockResolvedValue({});
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.runRegenerateJob(CHAT, MSG, override); });

    expect(regenerateChatMessage).toHaveBeenCalledWith(CHAT, MSG, {
      signal: expect.any(AbortSignal),
      override,
    });
  });
});

describe("useChatController — per-send prefill one-shot (LS-4b)", () => {
  beforeEach(() => {
    // The file-level beforeEach only resets the three mocks it owns; this
    // suite owns the send-action mock + the override store.
    sendChatMessageAction.mockClear();
    usePerSendPrefillStore.getState().clear();
  });

  test("non-stream: a send failure after the user message was stored ⇒ chat refetched, draft NOT restored", async () => {
    // Owner 2026-10-02 («я отключаю стриминг»): the non-stream twin of the
    // stream path's user-message-saved settle.
    useChatStore.setState({ activeChatId: CHAT, draft: "hello", generations: {}, messageActionId: null });
    sendChatMessageAction.mockRejectedValueOnce(markUserMessageSaved(new Error("Invalid API key")));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(fetchChat).toHaveBeenCalledWith(CHAT);
    expect(useChatStore.getState().draft).toBe("");
    expect(toastError.mock.calls[0]![0]).toBe("Invalid API key");
  });

  test("non-stream: a send failure with nothing stored ⇒ the draft is restored (unchanged)", async () => {
    useChatStore.setState({ activeChatId: CHAT, draft: "hello", generations: {}, messageActionId: null });
    sendChatMessageAction.mockRejectedValueOnce(new Error("Invalid API key"));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(useChatStore.getState().draft).toBe("hello");
  });

  test("handleSend threads the armed override into the send body and clears it", async () => {
    usePerSendPrefillStore.getState().setValue("Whisper softly:");
    useChatStore.setState({ activeChatId: CHAT, draft: "hello", generations: {}, messageActionId: null });
    sendChatMessageAction.mockResolvedValue({});
    const { result } = renderHook(() => useChatController());

    await act(async () => {
      await result.current.handleSend();
    });

    expect(sendChatMessageAction).toHaveBeenCalledTimes(1);
    // 7th positional arg: the one-shot prefill override rides the send params.
    expect(sendChatMessageAction.mock.calls[0]![6]).toBe("Whisper softly:");
    // One-shot: consumed by this send — nothing armed afterwards.
    expect(usePerSendPrefillStore.getState().value).toBeNull();
  });

  test("a blocked send never burns the override", async () => {
    usePerSendPrefillStore.getState().setValue("Whisper softly:");
    // No draft + no attachments → handleSend returns at the first guard.
    useChatStore.setState({ activeChatId: CHAT, draft: "", draftAttachments: [], generations: {}, messageActionId: null });
    const { result } = renderHook(() => useChatController());

    await act(async () => {
      await result.current.handleSend();
    });

    expect(sendChatMessageAction).not.toHaveBeenCalled();
    expect(usePerSendPrefillStore.getState().value).toBe("Whisper softly:");
  });

  test("no armed value ⇒ the send body carries no prefill field", async () => {
    useChatStore.setState({ activeChatId: CHAT, draft: "hello", generations: {}, messageActionId: null });
    sendChatMessageAction.mockResolvedValue({});
    const { result } = renderHook(() => useChatController());

    await act(async () => {
      await result.current.handleSend();
    });

    expect(sendChatMessageAction).toHaveBeenCalledTimes(1);
    expect(sendChatMessageAction.mock.calls[0]![6]).toBeUndefined();
  });
});

describe("useChatController — handleContinueMessage (LS-4a, non-stream)", () => {
  test("success calls the continue action and clears messageActionId + isSending", async () => {
    continueMessageAction.mockResolvedValue({});
    const { result } = renderHook(() => useChatController());

    await act(async () => {
      await result.current.handleContinueMessage(MSG);
    });

    expect(continueMessageAction).toHaveBeenCalledTimes(1);
    expect(continueMessageAction.mock.calls[0]![0]).toBe(CHAT);
    expect(continueMessageAction.mock.calls[0]![1]).toBe(MSG);
    expect(useChatStore.getState().messageActionId).toBeNull();
    expect(useChatStore.getState().generations[CHAT]?.isSending).toBe(false);
  });

  test("no active profile ⇒ toast + early return, continue action untouched", async () => {
    useProviderDataStore.setState({ profiles: [] });
    const { result } = renderHook(() => useChatController());

    await act(async () => {
      await result.current.handleContinueMessage(MSG);
    });

    expect(continueMessageAction).not.toHaveBeenCalled();
    expect(useChatStore.getState().messageActionId).toBeNull();
  });
});

/** Bootstrap data whose uiSettings pin only the Co-Author binding — the
 *  binding hook reads `data.uiSettings.coauthorProviderId` alone. */
function seedBootstrapUiSettings(coauthorProviderId: string | null): void {
  useBootstrapStore.setState({
    data: {
      initialChatId: null, snapshot: null, isFirstRun: false, allCharacters: [],
      promptPresets: [],
      uiSettings: { ...wireUiSettings(), coauthorProviderId },
      agentKindSettings: {},
      isArmServer: false,
    },
  });
}

describe("useChatController — Co-Author send gate", () => {
  beforeEach(() => {
    // Put the active chat into coauthor mode.
    useSnapshotStore.setState({ activeChat: wireChat({ mode: "coauthor" }) });
    // Stream mode so handleSend uses the stream path (sendChatMessageStream).
    useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: true } }));
  });

  test("passes the gate when an explicit Co-Author binding exists", async () => {
    useProviderDataStore.setState({
      profiles: [wireProviderProfile({ id: "p_co", name: "Co Prof", isActive: false, defaultModel: null })],
      // CG-2: the Co-Author model lives on the bound connection's row — same
      // effective model ("tool-m") the retired ui_settings global carried.
      coauthorSettingsByProfile: {
        p_co: { providerProfileId: "p_co", modelName: "tool-m", settings: {}, createdAt: "2026-01-01", updatedAt: "2026-01-01" },
      },
    });
    seedBootstrapUiSettings("p_co");
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });

    useChatStore.setState({ activeChatId: CHAT, draft: "hello", generations: {}, messageActionId: null });
    const { result } = renderHook(() => useChatController());
    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageStream).toHaveBeenCalledTimes(1);
  });

  test("CE-B1: recognizes an edit_lore_entry result as a live lore proposal by wire shape", async () => {
    useProviderDataStore.setState({
      profiles: [wireProviderProfile({ id: "p_co", name: "Co Prof", isActive: false, defaultModel: null })],
      coauthorSettingsByProfile: {
        p_co: { providerProfileId: "p_co", modelName: "tool-m", settings: {}, createdAt: "2026-01-01", updatedAt: "2026-01-01" },
      },
    });
    seedBootstrapUiSettings("p_co");
    const bundle: CoauthorLoreBundle = {
      revision: 7,
      lorebooks: [],
      entries: [{
        id: "entry-existing",
        lorebookId: "lorebook-existing",
        title: "Existing entry",
        content: "Updated content.",
        keys: ["updated"],
        secondaryKeys: [],
        constant: false,
        position: "before_char",
        depth: 4,
        enabled: true,
        mode: "edit",
        parentMode: "persisted",
      }],
    };
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: {
      onToolResult?: (info: { toolCallId: string; toolName: string; output: unknown; isError: boolean }) => void;
    }) => {
      opts.onToolResult?.({
        toolCallId: "edit-entry",
        toolName: "edit_lore_entry",
        output: { target: "lore_bundle", bundle, summary: "Updated entry." },
        isError: false,
      });
      return Promise.resolve({ finishReason: "stop" });
    });

    useChatStore.setState({ activeChatId: CHAT, draft: "update the existing lore", generations: {}, messageActionId: null });
    const { result } = renderHook(() => useChatController());
    await act(async () => { await result.current.handleSend(); });

    expect(useCoauthorTurnStore.getState().getActivities(CHAT)).toEqual([{
      toolCallId: "edit-entry",
      toolName: "edit_lore_entry",
      status: "done",
      summary: "Updated entry.",
      loreBundle: bundle,
    }]);
  });

  test("blocks when no explicit binding and no RP fallback profile", async () => {
    useProviderDataStore.setState({ profiles: [] });
    seedBootstrapUiSettings(null);

    useChatStore.setState({ activeChatId: CHAT, draft: "hello", generations: {}, messageActionId: null });
    const { result } = renderHook(() => useChatController());
    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageStream).not.toHaveBeenCalled();
  });
});

// ─── DICE-F3 send gate ─────────────────────────────────────────────────
//
// F3 wires Dice into the send path subtractively: when Dice is off, the lane
// is absent, or no roll is bindable, the send body + canSend are byte-identical
// to a no-Dice chat. Dice can only ever BLOCK a send (choose/actor gate) or
// ATTACH a commit intent (`{diceMode, pendingRevision}`) when a bindable roll
// exists. A server-side commit conflict (stale revision / unresolved choose)
// must resync the pending lane and KEEP the draft instead of erroring out.
//
// Two groups: (1) a pure gate `diceSendBlockReason` covering every null/block
// case without React; (2) `handleSend` end-to-end on the stream path (the
// stream mock + store pattern the existing Co-Author tests already use).

const DICE_PER = "per-1";
const DICE_CHAR = "char-1";

/** Minimal `DiceRollSnapshot` with every field the gate reads; fields the gate
 *  ignores (faces, resolution, timestamps) get placeholder values. */
function makeRoll(o: Partial<DiceRollSnapshot> = {}): DiceRollSnapshot {
  return {
    rollId: "r1",
    requestId: "req1",
    actor: { actorType: "persona", actorId: DICE_PER, actorLabel: "Persona" },
    scriptId: "s1",
    scriptLabel: "S",
    scriptRevision: 1,
    checkId: "c1",
    checkLabel: "C",
    notation: "1d20",
    faceShape: "d20",
    resolution: "strict",
    mode: "normal",
    included: true,
    finalAttemptId: null,
    attempts: [],
    createdAt: "1970-01-01T00:00:00.000Z",
    ...o,
  } as DiceRollSnapshot;
}

describe("diceSendBlockReason (DICE-F3 pure send gate)", () => {
  test("null/undefined lane ⇒ null (no-Dice send unaffected)", () => {
    expect(diceSendBlockReason(null, DICE_PER, DICE_CHAR)).toBeNull();
    expect(diceSendBlockReason(undefined, DICE_PER, DICE_CHAR)).toBeNull();
  });

  test("empty lane ⇒ null", () => {
    expect(diceSendBlockReason({ revision: 0, rolls: [] }, DICE_PER, DICE_CHAR)).toBeNull();
  });

  test("all-excluded rolls ⇒ null (excluded rolls neither block nor bind)", () => {
    const lane = { revision: 1, rolls: [makeRoll({ included: false, policy: "choose", finalAttemptId: null })] };
    expect(diceSendBlockReason(lane, DICE_PER, DICE_CHAR)).toBeNull();
  });

  test("included narrative roll (no choose policy) ⇒ null", () => {
    const lane = { revision: 1, rolls: [makeRoll({ policy: undefined })] };
    expect(diceSendBlockReason(lane, DICE_PER, DICE_CHAR)).toBeNull();
  });

  test("included choose roll, unresolved ⇒ 'choose'", () => {
    const lane = { revision: 1, rolls: [makeRoll({ policy: "choose", finalAttemptId: null })] };
    expect(diceSendBlockReason(lane, DICE_PER, DICE_CHAR)).toBe("choose");
  });

  test("included choose roll, resolved (finalAttemptId set) ⇒ null", () => {
    const lane = { revision: 1, rolls: [makeRoll({ policy: "choose", finalAttemptId: "a1" })] };
    expect(diceSendBlockReason(lane, DICE_PER, DICE_CHAR)).toBeNull();
  });

  test("included persona roll, actor mismatch ⇒ 'actor_mismatch'", () => {
    const lane = { revision: 1, rolls: [makeRoll({ actor: { actorType: "persona", actorId: "WRONG", actorLabel: "X" } })] };
    expect(diceSendBlockReason(lane, DICE_PER, DICE_CHAR)).toBe("actor_mismatch");
  });

  test("included persona roll, actor matches ⇒ null", () => {
    const lane = { revision: 1, rolls: [makeRoll({ actor: { actorType: "persona", actorId: DICE_PER, actorLabel: "P" } })] };
    expect(diceSendBlockReason(lane, DICE_PER, DICE_CHAR)).toBeNull();
  });

  test("included character roll, actor mismatch ⇒ 'actor_mismatch'", () => {
    const lane = { revision: 1, rolls: [makeRoll({ actor: { actorType: "character", actorId: "WRONG", actorLabel: "X" } })] };
    expect(diceSendBlockReason(lane, DICE_PER, DICE_CHAR)).toBe("actor_mismatch");
  });

  test("included character roll, actor matches ⇒ null", () => {
    const lane = { revision: 1, rolls: [makeRoll({ actor: { actorType: "character", actorId: DICE_CHAR, actorLabel: "C" } })] };
    expect(diceSendBlockReason(lane, DICE_PER, DICE_CHAR)).toBeNull();
  });

  test("excluded persona-mismatch roll ⇒ null (excluded rolls don't block)", () => {
    const lane = { revision: 1, rolls: [makeRoll({ included: false, actor: { actorType: "persona", actorId: "WRONG", actorLabel: "X" } })] };
    expect(diceSendBlockReason(lane, DICE_PER, DICE_CHAR)).toBeNull();
  });

  test("choose takes precedence over actor_mismatch (choose checked first)", () => {
    const lane = {
      revision: 1,
      rolls: [makeRoll({ policy: "choose", finalAttemptId: null, actor: { actorType: "persona", actorId: "WRONG", actorLabel: "X" } })],
    };
    expect(diceSendBlockReason(lane, DICE_PER, DICE_CHAR)).toBe("choose");
  });
});

/** Seed a minimal RP snapshot (chat/branch/persona + insights config) —
 *  shared by the dice-send and P21 suites so the snapshot completion lives
 *  here ONCE, through the shared wire builders. */
function seedRpSnapshot(over: { characterId?: string; personaId?: string; diceEnabled?: boolean } = {}) {
  useSnapshotStore.setState({
    activeChat: wireChat({
      id: CHAT,
      characterId: brandId<CharacterId>(over.characterId ?? "char-1"),
      mode: "rp",
      insightsConfig: normalizeInsightsConfig({
        objectiveEnabled: true,
        trackerEnabled: true,
        diceEnabled: over.diceEnabled ?? false,
        diceMode: "normal",
      }),
    }),
    activeBranch: wireBranch({ id: brandId<ChatBranchId>("br-1") }),
    persona: wirePersona({ id: over.personaId ?? "per-1" }),
  });
}

describe("useChatController — handleSend dice send (DICE-F3, stream path)", () => {
  // Stubbed once per file so conflict tests can assert it fired; cleared in
  // beforeEach. `tryHandleDiceSendConflict` calls it fire-and-forget.
  const refreshPending = mock<(chatId: string, branchId: string) => Promise<void>>();
  // IR-73D: refreshAttachment is stubbed alongside refreshPending so
  // conflict / settlement tests can assert the experience attachment refresh.
  const refreshAttachment = mock((_chatId: string, _branchId: string): Promise<void> => Promise.resolve());
  const BRANCH = "br-1";

  beforeEach(() => {
    sendChatMessageStream.mockReset();
    sendChatMessageAction.mockReset();
    refreshPending.mockClear();
    refreshAttachment.mockClear();
    useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: true } }));
    useProviderDataStore.setState({ profiles: [wireProviderProfile({ id: "p1", isActive: true, defaultModel: "m" })] });
    // `readDiceSendState` reads chatId / branchId / insights / persona /
    // characterId straight from the snapshot, so seed them all here.
    seedRpSnapshot({ characterId: DICE_CHAR, personaId: DICE_PER, diceEnabled: true });
    useChatStore.setState({ activeChatId: CHAT, draft: "hi", generations: {}, messageActionId: null });
    useDiceStore.setState({ byScope: {}, refreshPending });
    // IR-73D: clear experience scope and override refreshAttachment with the
    // test mock so settlement/conflict tests can assert it fired.
    useExperienceStore.setState({ byScope: {}, activeScope: null, refreshAttachment });
  });

  /** Put a normal-mode pending lane into the active scope. */
  function setNormalLane(rolls: DiceRollSnapshot[], revision = 7): void {
    useDiceStore.setState({
      byScope: {
        [`${CHAT}|${BRANCH}`]: {
          definitions: null,
          lanes: { normal: { revision, rolls }, immersive: { revision, rolls: [] } },
          rollingRequestIds: {},
          lastError: null,
        },
      },
    });
  }

  /** Experience queued attachment for the active scope (IR-73D). */
  function makeExpAttachment(overrides: Partial<ExperienceQueuedAttachmentView> = {}): ExperienceQueuedAttachmentView {
    return {
      id: "att-1",
      chatId: CHAT,
      branchId: BRANCH,
      sessionId: "exp-sess-1",
      sessionRevision: 3,
      queueRevision: 2,
      kind: "report",
      publicReport: { title: "Game", events: [] },
      rulesSourceHash: "hash-rules",
      visualSourceHash: "hash-visual",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      ...overrides,
    };
  }

  /** Put a queued attachment (or null) into the active experience scope. */
  function setExpAttachment(attachment: ExperienceQueuedAttachmentView | null): void {
    const scope: ExperienceScopeState = {
      config: null,
      session: null,
      effects: [],
      queuedAttachment: attachment,
      reportStatus: null,
      contextStatus: null,
      actionRequestIds: {},
      loading: false,
      lastError: null,
      lastApiError: null,
      modalOpen: false,
      detached: false,
    };
    useExperienceStore.setState({
      byScope: { [JSON.stringify([CHAT, BRANCH])]: scope },
    });
  }

  test("bindable lane ⇒ intent {diceMode, pendingRevision} threaded into the stream body", async () => {
    setNormalLane([makeRoll({ included: true })]);
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageStream).toHaveBeenCalledTimes(1);
    expect(sendChatMessageStream.mock.calls[0][1]).toEqual(
      expect.objectContaining({ content: "hi", diceMode: "normal", pendingRevision: 7 }),
    );
  });

  test("lane present but NO bindable roll ⇒ byte-identical send body (no dice fields)", async () => {
    setNormalLane([makeRoll({ included: false })]);
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageStream).toHaveBeenCalledTimes(1);
    const body = sendChatMessageStream.mock.calls[0][1] as Record<string, unknown>;
    expect(body.diceMode).toBeUndefined();
    expect(body.pendingRevision).toBeUndefined();
    expect(body).toEqual(expect.objectContaining({ content: "hi" }));
  });

  test("Dice OFF ⇒ byte-identical send body (no dice fields)", async () => {
    seedRpSnapshot({ characterId: DICE_CHAR, personaId: DICE_PER, diceEnabled: false });
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageStream).toHaveBeenCalledTimes(1);
    const body = sendChatMessageStream.mock.calls[0][1] as Record<string, unknown>;
    expect(body.diceMode).toBeUndefined();
    expect(body.pendingRevision).toBeUndefined();
  });

  test("unresolved choose roll ⇒ send blocked (no stream call)", async () => {
    setNormalLane([makeRoll({ included: true, policy: "choose", finalAttemptId: null })]);
    seedGenerationBatch();
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageStream).not.toHaveBeenCalled();
    expect(useGenerationQueueStore.getState().batchesByChat[CHAT]?.messageId).toBe(MSG);
    expect(useGenerationQueueStore.getState().recordsByChat[CHAT]).toHaveLength(3);
    expect(useGenerationQueueStore.getState().jobsByChat[CHAT]).toHaveLength(1);
  });

  test("persona actor mismatch ⇒ send blocked (no stream call)", async () => {
    setNormalLane([makeRoll({ included: true, actor: { actorType: "persona", actorId: "WRONG", actorLabel: "X" } })]);
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageStream).not.toHaveBeenCalled();
  });

  test("provider cut with partialSaved ⇒ chat refetched, draft NOT restored, toast says the partial reply was kept", async () => {
    // The server already stored the user message (prepareLiveTurn) AND the
    // text streamed before the cut — restoring the draft would invite a
    // duplicate resend; the chat refetch shows the kept partial reply.
    sendChatMessageStream.mockRejectedValueOnce(
      new ProviderStreamError("upstream connection reset", "network", undefined, { partialSaved: true, userMessageSaved: true }),
    );
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(fetchChat).toHaveBeenCalledWith(CHAT);
    expect(useChatStore.getState().draft).toBe("");
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0]![0]).toBe("upstream connection reset");
    expect(toastError.mock.calls[0]![1]).toEqual({ description: "provider_error_partial_saved_desc" });
  });

  test("provider error after the user message was stored ⇒ chat refetched, draft NOT restored (no invisible duplicate)", async () => {
    // Owner 2026-10-02: the text came back into the input while the message
    // was already stored (invisible until a reload) — a resend duplicated it.
    sendChatMessageStream.mockRejectedValueOnce(
      new ProviderStreamError("Invalid API key", "authentication", undefined, { userMessageSaved: true }),
    );
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(fetchChat).toHaveBeenCalledWith(CHAT);
    expect(useChatStore.getState().draft).toBe("");
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0]![0]).toBe("Invalid API key");
  });

  test("vision gate after the user message was stored ⇒ its own toast pointing at Settings → Images, chat refetched, draft NOT restored", async () => {
    // The vision gate runs in startStream — after prepareLiveTurn stored the
    // user message — so it is the same invisible-duplicate case.
    // The per-profile vision editor left the provider modal (NI-42), so the
    // toast's remedy is the Images section, not the provider settings.
    useModalStore.setState({ isSettingsOpen: false, settingsSection: null });
    sendChatMessageStream.mockRejectedValueOnce(
      new ProviderStreamError("no vision", "unknown", "vision_not_supported", { userMessageSaved: true }),
    );
    const { result } = renderHook(() => useChatController());

    try {
      await act(async () => { await result.current.handleSend(); });

      expect(fetchChat).toHaveBeenCalledWith(CHAT);
      expect(useChatStore.getState().draft).toBe("");
      expect(toastError).toHaveBeenCalledTimes(1);
      expect(toastError.mock.calls[0]![0]).toBe("vision_not_supported");
      expect(toastError.mock.calls[0]![1].description).toBe("vision_not_supported_desc");
      const action = toastError.mock.calls[0]![1].action;
      expect(action.label).toBe("open_images_settings");
      action.onClick();
      expect(useModalStore.getState().isSettingsOpen).toBe(true);
      expect(useModalStore.getState().settingsSection).toBe("images");
    } finally {
      useModalStore.setState({ isSettingsOpen: false, settingsSection: null });
    }
  });

  test("provider error before the user message was stored ⇒ the draft is restored (unchanged behavior)", async () => {
    sendChatMessageStream.mockRejectedValueOnce(new ProviderStreamError("boom", "unknown"));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(useChatStore.getState().draft).toBe("hi");
    expect(toastError).toHaveBeenCalledTimes(1);
  });

  test("stream conflict (stale_revision) ⇒ refreshPending + draft KEPT", async () => {
    setNormalLane([makeRoll({ included: true })]);
    sendChatMessageStream.mockRejectedValueOnce(new ProviderStreamError("stale", "server_error", "stale_revision"));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageStream).toHaveBeenCalledTimes(1);
    expect(refreshPending).toHaveBeenCalledWith(CHAT, BRANCH);
    // executeStreamAction clears the draft up front; the dice-conflict path
    // must restore it so the user can re-review and resend.
    expect(useChatStore.getState().draft).toBe("hi");
  });

  test("stream conflict (unresolved_choose) ⇒ refreshPending fires too", async () => {
    setNormalLane([makeRoll({ included: true })]);
    sendChatMessageStream.mockRejectedValueOnce(new ProviderStreamError("choose", "server_error", "unresolved_choose"));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(refreshPending).toHaveBeenCalledWith(CHAT, BRANCH);
    expect(useChatStore.getState().draft).toBe("hi");
  });

  test("non-conflict provider error ⇒ NOT treated as dice (refreshPending not called)", async () => {
    setNormalLane([makeRoll({ included: true })]);
    // A plain provider failure with NO structured conflict code must fall through
    // to the generic provider-error path, never the dice resync.
    sendChatMessageStream.mockRejectedValueOnce(new ProviderStreamError("boom", "server_error"));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(refreshPending).not.toHaveBeenCalled();
  });

  // ── Non-stream path (streamResponse=false) ── handleSend routes through
  // sendChatMessageAction; a 409 DiceApiError reaches the onError callback,
  // which must run the SAME dice-conflict recovery (refresh + keep draft).

  test("non-stream: bindable lane ⇒ intent threaded as the diceCommit arg", async () => {
    useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: false } }));
    setNormalLane([makeRoll({ included: true })]);
    sendChatMessageAction.mockResolvedValue({});
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageAction).toHaveBeenCalledTimes(1);
    // (chatId, content, attachments, diceCommit, signal)
    expect(sendChatMessageAction.mock.calls[0][0]).toBe(CHAT);
    expect(sendChatMessageAction.mock.calls[0][1]).toBe("hi");
    expect(sendChatMessageAction.mock.calls[0][3]).toEqual({ diceMode: "normal", pendingRevision: 7 });
  });

  test("non-stream: Dice OFF ⇒ no diceCommit arg (undefined, byte-identical)", async () => {
    useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: false } }));
    seedRpSnapshot({ characterId: DICE_CHAR, personaId: DICE_PER, diceEnabled: false });
    sendChatMessageAction.mockResolvedValue({});
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageAction).toHaveBeenCalledTimes(1);
    expect(sendChatMessageAction.mock.calls[0][3]).toBeUndefined();
  });

  test("non-stream conflict (stale_revision) ⇒ refreshPending + draft KEPT", async () => {
    useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: false } }));
    setNormalLane([makeRoll({ included: true })]);
    sendChatMessageAction.mockRejectedValueOnce(new DiceApiError(409, "stale", "stale_revision"));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageAction).toHaveBeenCalledTimes(1);
    expect(refreshPending).toHaveBeenCalledWith(CHAT, BRANCH);
    // handleSend's non-stream arm clears the draft up front (csStore.setDraft(""));
    // the dice-conflict path must restore it so the user can re-review and resend.
    expect(useChatStore.getState().draft).toBe("hi");
  });

  test("non-stream conflict (unresolved_choose) ⇒ refreshPending fires too", async () => {
    useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: false } }));
    setNormalLane([makeRoll({ included: true })]);
    sendChatMessageAction.mockRejectedValueOnce(new DiceApiError(409, "choose", "unresolved_choose"));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(refreshPending).toHaveBeenCalledWith(CHAT, BRANCH);
    expect(useChatStore.getState().draft).toBe("hi");
  });

  // ── IR-73D experience send integration ─────────────────────────────

  for (const streaming of [true, false]) {
    test(`ERX-9: ${streaming ? "stream" : "non-stream"} captures the exact frozen report, survives queue replacement, and clears on settlement`, async () => {
      useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: streaming } }));
      const events = Array.from({ length: 105 }, (_, n) => ({ type: "move", participantId: "p1", detail: `played ${n}` }));
      setExpAttachment(makeExpAttachment({ publicReport: { title: "Frozen Cards", events, participants: [{ id: "p1", label: "Player" }] } }));
      let finish!: (value: { finishReason: string }) => void;
      const parked = new Promise<{ finishReason: string }>((resolve) => { finish = resolve; });
      sendChatMessageStream.mockImplementation(() => parked);
      sendChatMessageAction.mockImplementation(() => parked);
      const { result } = renderHook(() => useChatController());
      let pending!: Promise<void>;
      await act(async () => { pending = result.current.handleSend(); });
      const captured = useChatStore.getState().generations[CHAT]?.pendingExperienceReport;
      expect(captured).toEqual({ title: "Frozen Cards", eventCount: 105, events: events.slice(-100), participants: [{ id: "p1", label: "Player" }] });
      setExpAttachment(makeExpAttachment({ publicReport: { title: "Replacement", events: [] } }));
      expect(useChatStore.getState().generations[CHAT]?.pendingExperienceReport).toBe(captured);
      const wireIntent = streaming ? sendChatMessageStream.mock.calls[0]?.[1] : sendChatMessageAction.mock.calls[0]?.[5];
      expect(wireIntent).toMatchObject({ experienceAttachmentId: "att-1", experienceQueueRevision: 2, experienceSessionRevision: 3 });
      expect(JSON.stringify(wireIntent)).not.toContain("Frozen Cards");
      await act(async () => { finish({ finishReason: "stop" }); await pending; });
      expect(useChatStore.getState().generations[CHAT]?.pendingExperienceReport).toBeNull();
    });

    test(`ERX-9: ${streaming ? "stream" : "non-stream"} a mismatched report never enters the pending capture`, async () => {
      useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: streaming } }));
      let fail!: (reason: Error) => void;
      const parked = new Promise<never>((_resolve, reject) => { fail = reject; });
      sendChatMessageStream.mockImplementation(() => parked);
      sendChatMessageAction.mockImplementation(() => parked);
      setExpAttachment(makeExpAttachment({ chatId: "foreign" }));
      const { result } = renderHook(() => useChatController());
      let pending!: Promise<void>;
      await act(async () => { pending = result.current.handleSend(); });
      expect(useChatStore.getState().generations[CHAT]?.pendingExperienceReport).toBeNull();
      await act(async () => { fail(new ProviderStreamError("stale", "server_error", "stale_queue")); await pending; });
      expect(useChatStore.getState().generations[CHAT]?.pendingExperienceReport).toBeNull();
    });

    test(`ERX-9: ${streaming ? "stream" : "non-stream"} a bind conflict clears the captured public report`, async () => {
      useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: streaming } }));
      setExpAttachment(makeExpAttachment());
      let fail!: (reason: Error) => void;
      const parked = new Promise<never>((_resolve, reject) => { fail = reject; });
      sendChatMessageStream.mockImplementation(() => parked);
      sendChatMessageAction.mockImplementation(() => parked);
      const { result } = renderHook(() => useChatController());
      let pending!: Promise<void>;
      await act(async () => { pending = result.current.handleSend(); });
      expect(useChatStore.getState().generations[CHAT]?.pendingExperienceReport?.title).toBe("Game");
      await act(async () => { fail(new ProviderStreamError("stale", "server_error", "stale_queue")); await pending; });
      expect(useChatStore.getState().generations[CHAT]?.pendingExperienceReport).toBeNull();
      expect(useChatStore.getState().draft).toBe("hi");
    });
  }

  test("ERX-9: generation capture is explicit, supports attachment-only drafts, and resets on abort or a non-send generation", () => {
    const report = { title: "Cards", eventCount: 1, events: [{ type: "move", detail: "played" }] };
    const store = useChatStore.getState();
    store.startGeneration(CHAT, "", [], null, report);
    expect(useChatStore.getState().generations[CHAT]?.pendingExperienceReport).toEqual(report);
    store.abortGeneration(CHAT);
    expect(useChatStore.getState().generations[CHAT]?.pendingExperienceReport).toBeNull();
    store.startGeneration(CHAT, null, [], MSG, report);
    expect(useChatStore.getState().generations[CHAT]?.pendingExperienceReport).toBeNull();
    store.startGeneration(CHAT, "hi");
    expect(useChatStore.getState().generations[CHAT]?.pendingExperienceReport).toBeNull();
  });
  //
  // The experience path mirrors the Dice subtractive pattern: when no
  // attachment is queued (or the scope IDs mismatch), the send body is
  // byte-identical to a no-experience send and no experience refresh fires.
  // When a valid attachment exists, exactly three identifiers/revisions are
  // derived and spread into the body; a server-side bind conflict (IR-70H)
  // restores the draft and triggers the authoritative attachment refresh
  // instead of the provider-error toast path. Combined Dice + Experience
  // carries both intents atomically.

  test("IR-73D: no queued attachment ⇒ stream body has NO experience fields, no refresh", async () => {
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageStream).toHaveBeenCalledTimes(1);
    const body = sendChatMessageStream.mock.calls[0][1] as Record<string, unknown>;
    expect(body.experienceAttachmentId).toBeUndefined();
    expect(body.experienceQueueRevision).toBeUndefined();
    expect(body.experienceSessionRevision).toBeUndefined();
    expect(refreshAttachment).not.toHaveBeenCalled();
  });

  test("IR-73D: valid queued attachment ⇒ exact three experience fields on stream body", async () => {
    setExpAttachment(makeExpAttachment());
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    const body = sendChatMessageStream.mock.calls[0][1] as Record<string, unknown>;
    expect(body.experienceAttachmentId).toBe("att-1");
    expect(body.experienceQueueRevision).toBe(2);
    expect(body.experienceSessionRevision).toBe(3);
  });

  test("IR-73D: exact experience final arg on non-stream action", async () => {
    useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: false } }));
    setExpAttachment(makeExpAttachment());
    sendChatMessageAction.mockResolvedValue({});
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageAction).toHaveBeenCalledTimes(1);
    // (chatId, content, attachments, diceCommit, signal, experienceCommit)
    expect(sendChatMessageAction.mock.calls[0][5]).toEqual({
      experienceAttachmentId: "att-1",
      experienceQueueRevision: 2,
      experienceSessionRevision: 3,
    });
  });

  test("IR-73D: combined Dice + Experience ⇒ both complete intents in stream body", async () => {
    setNormalLane([makeRoll({ included: true })]);
    setExpAttachment(makeExpAttachment());
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    const body = sendChatMessageStream.mock.calls[0][1] as Record<string, unknown>;
    // Dice intent complete
    expect(body.diceMode).toBe("normal");
    expect(body.pendingRevision).toBe(7);
    // Experience intent complete
    expect(body.experienceAttachmentId).toBe("att-1");
    expect(body.experienceQueueRevision).toBe(2);
    expect(body.experienceSessionRevision).toBe(3);
  });

  test("IR-73D: stream conflict (stale_queue) ⇒ draft kept, attachment refreshed, no dice refresh", async () => {
    setExpAttachment(makeExpAttachment());
    sendChatMessageStream.mockRejectedValueOnce(new ProviderStreamError("stale", "server_error", "stale_queue"));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(refreshAttachment).toHaveBeenCalledWith(CHAT, BRANCH);
    expect(refreshPending).not.toHaveBeenCalled();
    expect(useChatStore.getState().draft).toBe("hi");
  });

  test("IR-73D: stream conflict (not_found) ⇒ draft kept, attachment refreshed", async () => {
    setExpAttachment(makeExpAttachment());
    sendChatMessageStream.mockRejectedValueOnce(new ProviderStreamError("gone", "server_error", "not_found"));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(refreshAttachment).toHaveBeenCalledWith(CHAT, BRANCH);
    expect(useChatStore.getState().draft).toBe("hi");
  });

  test("IR-73D: non-stream conflict (already_bound) ⇒ draft kept, attachment refreshed", async () => {
    useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: false } }));
    setExpAttachment(makeExpAttachment());
    sendChatMessageAction.mockRejectedValueOnce(new DiceApiError(409, "bound", "already_bound"));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageAction).toHaveBeenCalledTimes(1);
    expect(refreshAttachment).toHaveBeenCalledWith(CHAT, BRANCH);
    expect(refreshPending).not.toHaveBeenCalled();
    expect(useChatStore.getState().draft).toBe("hi");
  });

  test("IR-73D: non-stream conflict (stale_session) ⇒ draft kept, attachment refreshed", async () => {
    useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: false } }));
    setExpAttachment(makeExpAttachment());
    sendChatMessageAction.mockRejectedValueOnce(new DiceApiError(409, "stale", "stale_session"));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(refreshAttachment).toHaveBeenCalledWith(CHAT, BRANCH);
    expect(useChatStore.getState().draft).toBe("hi");
  });

  test("IR-73D: generic stream failure with captured intent ⇒ attachment refreshed", async () => {
    setExpAttachment(makeExpAttachment());
    sendChatMessageStream.mockRejectedValueOnce(new ProviderStreamError("boom", "server_error"));
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(refreshAttachment).toHaveBeenCalledWith(CHAT, BRANCH);
  });

  test("IR-73D: cancellation with captured intent ⇒ attachment refreshed", async () => {
    setExpAttachment(makeExpAttachment());
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: import("../api/stream.js").StreamOpts) => {
      opts.onGenerationContext?.({ runId: "run", chatId: CHAT, branchId: BRANCH, operation: "send", messageId: null });
      return new Promise((resolve) => {
        stopChatGeneration.mockImplementation(async () => {
          resolve({ finishReason: "cancelled" });
          return { stopped: true };
        });
      });
    });
    const { result } = renderHook(() => useChatController());

    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.handleSend();
      await Promise.resolve();
    });

    await act(async () => {
      useChatStore.getState().abortGeneration(CHAT);
      await pending;
    });

    expect(refreshAttachment).toHaveBeenCalledWith(CHAT, BRANCH);
  });

  test("IR-73D: success with captured intent ⇒ attachment refreshed authoritatively", async () => {
    setExpAttachment(makeExpAttachment());
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(refreshAttachment).toHaveBeenCalledWith(CHAT, BRANCH);
  });

  test("IR-73D: scope mismatch (wrong chatId) ⇒ no experience intent, no refresh", async () => {
    setExpAttachment(makeExpAttachment({ chatId: "WRONG-CHAT" }));
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    const body = sendChatMessageStream.mock.calls[0][1] as Record<string, unknown>;
    expect(body.experienceAttachmentId).toBeUndefined();
    expect(body.experienceQueueRevision).toBeUndefined();
    expect(body.experienceSessionRevision).toBeUndefined();
    expect(refreshAttachment).not.toHaveBeenCalled();
  });

  test("IR-73D: no private report/source fields leak into send body", async () => {
    setExpAttachment(makeExpAttachment());
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    const body = sendChatMessageStream.mock.calls[0][1] as Record<string, unknown>;
    expect(body.publicReport).toBeUndefined();
    expect(body.rulesSourceHash).toBeUndefined();
    expect(body.visualSourceHash).toBeUndefined();
    expect(body.kind).toBeUndefined();
    expect(body.sessionId).toBeUndefined();
    expect(body.sessionRevision).toBeUndefined();
    expect(body.queueRevision).toBeUndefined();
    expect(body.chatId).toBeUndefined();
    expect(body.branchId).toBeUndefined();
  });

  test("IR-73D: captured intent keeps handleSend pending until refresh settles (success path)", async () => {
    setExpAttachment(makeExpAttachment());
    let resolveRefresh!: () => void;
    refreshAttachment.mockReturnValueOnce(new Promise<void>((r) => { resolveRefresh = r; }));
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });
    const { result } = renderHook(() => useChatController());

    let settled = false;
    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.handleSend();
      pending.then(() => { settled = true; });
      // Flush microtasks until the stream settles and the post-settlement
      // block reaches refreshAttachment.
      for (let i = 0; i < 20 && refreshAttachment.mock.calls.length === 0; i++) {
        await Promise.resolve();
      }
    });

    // The stream settled (refreshAttachment was reached), but the deferred
    // refresh has not — handleSend must still be pending.
    expect(refreshAttachment).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    await act(async () => {
      resolveRefresh();
      await pending;
    });
    expect(settled).toBe(true);
  });

  test("IR-73D: no captured intent ⇒ handleSend resolves without calling refresh", async () => {
    // No attachment set — no intent captured. handleSend must resolve fully
    // without ever calling refreshAttachment (boundary parity with the
    // captured-intent case above).
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageStream).toHaveBeenCalledTimes(1);
    expect(refreshAttachment).not.toHaveBeenCalled();
  });

  test("IR-73D: snapshot activeChat ≠ send target ⇒ fail closed (no intent, no refresh)", async () => {
    // ChatStore send target is CHAT; Snapshot claims a DIFFERENT chat is active,
    // one with its own valid queued attachment. A transient mismatch must NOT
    // bind the other chat's attachment into the CHAT send.
    const currentSnapshot = useSnapshotStore.getState();
    if (!currentSnapshot.activeChat) throw new Error("Expected seeded active chat");
    useSnapshotStore.setState({
      activeChat: { ...currentSnapshot.activeChat, id: brandId<ChatId>("OTHER-CHAT") },
    });
    useExperienceStore.setState({
      byScope: {
        [JSON.stringify(["OTHER-CHAT", BRANCH])]: {
          config: null,
          session: null,
          effects: [],
          queuedAttachment: makeExpAttachment({ chatId: "OTHER-CHAT", id: "other-att" }),
          reportStatus: null,
          contextStatus: null,
          actionRequestIds: {},
          loading: false,
          lastError: null,
          lastApiError: null,
          modalOpen: false,
          detached: false,
        },
      },
    });
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve();
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(sendChatMessageStream).toHaveBeenCalledTimes(1);
    const body = sendChatMessageStream.mock.calls[0][1] as Record<string, unknown>;
    expect(body.experienceAttachmentId).toBeUndefined();
    expect(body.experienceQueueRevision).toBeUndefined();
    expect(body.experienceSessionRevision).toBeUndefined();
    expect(refreshAttachment).not.toHaveBeenCalled();
  });
});

describe("useChatController — lorebook overflow toast (P21, stream done path)", () => {
  beforeEach(() => {
    sendChatMessageStream.mockReset();
    useProviderStore.setState((s) => ({ connection: { ...s.connection, streamResponse: true } }));
    useProviderDataStore.setState({ profiles: [wireProviderProfile({ id: "p1", isActive: true, defaultModel: "m" })] });
    seedRpSnapshot();
    useChatStore.setState({ activeChatId: CHAT, draft: "hi", generations: {}, messageActionId: null });
  });

  test("overflows on the finish payload ⇒ one toast.warning per book", async () => {
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve({
        finishReason: "stop",
        lorebookOverflows: [{ name: "Dragon World", dropped: 2 }, { name: "City", dropped: 1 }],
      });
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(toastWarning).toHaveBeenCalledTimes(2);
    expect(toastWarning.mock.calls[0][0]).toBe("Lorebook «Dragon World»: budget exhausted, 2 entries did not make it into the prompt");
    expect(toastWarning.mock.calls[1][0]).toBe("Lorebook «City»: budget exhausted, 1 entries did not make it into the prompt");
  });

  test("no overflows on the finish payload ⇒ no warning", async () => {
    sendChatMessageStream.mockImplementation((_id: unknown, _body: unknown, opts: { onDone?: () => void }) => {
      opts?.onDone?.();
      return Promise.resolve({ finishReason: "stop" });
    });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleSend(); });

    expect(toastWarning).not.toHaveBeenCalled();
  });
});

describe("useChatController — handleFork delegation (SC-21)", () => {
  test("passes the active chat id and message id through to forkBranchFlow", async () => {
    forkBranchFlow.mockReset();
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleFork(MSG); });

    expect(forkBranchFlow).toHaveBeenCalledTimes(1);
    expect(forkBranchFlow).toHaveBeenCalledWith(CHAT, MSG);
  });

  test("no active chat ⇒ returns early without touching forkBranchFlow", async () => {
    forkBranchFlow.mockReset();
    useChatStore.setState({ activeChatId: null });
    const { result } = renderHook(() => useChatController());

    await act(async () => { await result.current.handleFork(MSG); });

    expect(forkBranchFlow).not.toHaveBeenCalled();
  });
});
