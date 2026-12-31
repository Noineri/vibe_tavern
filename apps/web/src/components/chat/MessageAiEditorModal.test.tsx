/**
 * MessageAiEditorModal — component-boundary characterization (MAE-51).
 *
 * Pins the contract for the message AI editor at the SAME boundary users
 * drive it: open-from-store, source construction from canonical snapshot +
 * editor star state, canonical request IDs (targetMessageId + sourceVariantIds
 * + instruction + chatId), edit word-diff preview, merge full-candidate
 * preview (NO diff), stop/error behavior, the non-destructive guarantees
 * (no action before Apply/Save; cancel/error/close/stale never mutate
 * canonical state), the 409 conflict path (modal stays open, no overwrite,
 * message untouched), and the two success paths (edit closes; merge
 * appends/selects, KEEPS stars, and closes).
 *
 * Tests render the FULL modal (not the runner hook) and drive it through
 * its real surface (instruction textarea, Generate, Apply, Save). All API
 * surfaces are mocked at the module boundary so the assertions describe
 * observable behavior, not implementation.
 */
import { beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { wireCharacter, wireChat, wirePersona, wireUiSettings } from "../../../test/wire-fixtures.js";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";

useDomEnv();
const { act, fireEvent, render, waitFor } = await import("@testing-library/react");
import { brandId, type ChatId, type MessageId, type MessageVariantId } from "@vibe-tavern/domain";
import type { AiAssistantChunk, AiAssistantRequestBody, AppMessage, ProviderProfileRecord, UiSettingsRecord } from "../../api/types.js";
import type { SnapshotStore } from "../../stores/snapshot-store.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";
import { useBootstrapStore } from "../../stores/api-actions/bootstrap-actions.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { useMessageAiEditorStore } from "../../stores/message-ai-editor-store.js";

// ─── Hoisted mock state (factories read this) ──────────────────────────
const mockState = {
  chunks: [] as AiAssistantChunk[],
  requests: [] as AiAssistantRequestBody[],
  previewRequests: [] as AiAssistantRequestBody[],
  shouldThrow: false as boolean,
  isMobile: false as boolean,
};

async function* streamAiAssistant(body: AiAssistantRequestBody): AsyncGenerator<AiAssistantChunk> {
  mockState.requests.push(body);
  if (mockState.shouldThrow) throw new Error("network-down");
  for (const chunk of mockState.chunks) yield chunk;
}

const updateUiSettings = async (input: Record<string, unknown>) => ({
  // The server answers with the full record: the patch lands on the live settings.
  ...(useBootstrapStore.getState().data?.uiSettings ?? baseSettings()),
  ...(input as Partial<UiSettingsRecord>),
}) as UiSettingsRecord;
const countAiAssistantTokens = async (body: AiAssistantRequestBody) => {
  mockState.previewRequests.push(body);
  return { tokens: 42, model: "model-a", layerCount: 3, messageCount: 4, activatedLoreCount: 2 };
};
const fetchProviderModelsAction = async () => ({ models: [{ id: "model-a", label: "Model A" }] });
const editMock = { fn: mock(async () => undefined) };
const createVariantMock = { fn: mock(async () => undefined) };
const setAnnotationMock = {
  fn: mock(async (_chatId: ChatId, _messageId: MessageId, _variantIndex: number, _text: string | null) => {}),
};
const realAiAssistantApi = await import("../../api/ai-assistant-api.js");
const realSettingsApi = await import("../../api/settings-api.js");
const realProviderActions = await import("../../stores/api-actions/provider-actions.js");
const realMobileHook = await import("../../hooks/use-mobile.js");
const realChatActions = await import("../../stores/api-actions/chat-actions.js");
const realTooltip = await import("../shared/Tooltip.js");

// Capture emitted request bodies + control the stream.
mock.module("../../api/ai-assistant-api.js", () => ({
	...realAiAssistantApi,
	streamAiAssistant,
	countAiAssistantTokens,
}));
mock.module("../../api/settings-api.js", () => ({
	...realSettingsApi,
	updateUiSettings,
}));

mock.module("../../stores/api-actions/provider-actions.js", () => ({
  ...realProviderActions,
  fetchProviderModelsAction,
}));

installI18nContextSeam();

mock.module("../../hooks/use-mobile.js", () => ({
  ...realMobileHook,
  useIsMobile: () => mockState.isMobile,
}));

// Mock the two actions the modal calls so we can assert call args + control
// resolution (success vs conflict vs error) without going to the wire.
mock.module("../../stores/api-actions/chat-actions.js", () => ({
    ...realChatActions,
    editMessageAction: editMock.fn,
    createMessageVariantAction: createVariantMock.fn,
    setVariantTtsAnnotationAction: setAnnotationMock.fn,
}));

// The instruction-template library behind the «Шаблоны ▾» button — the menu
// is only asserted for presence/absence here (the field-level contract lives
// in ai-instruction-field.test.tsx); the list resolves empty, hermetic.
const realInstructionTemplateApi = await import("../../api/ai-instruction-template-api.js");
// Stubs only — presence/absence is asserted here; they are never invoked
// (the popover is not opened), so the promises stay parked forever.
mock.module("../../api/ai-instruction-template-api.js", () => ({
    ...realInstructionTemplateApi,
    listAiInstructionTemplates: () => Promise.resolve([]),
    createAiInstructionTemplate: () => new Promise<never>(() => {}),
    updateAiInstructionTemplate: () => new Promise<never>(() => {}),
    deleteAiInstructionTemplate: () => Promise.resolve(),
}));

let MessageAiEditorModal: typeof import("./MessageAiEditorModal.js").MessageAiEditorModal;
let TooltipProvider: typeof import("../shared/Tooltip.js").TooltipProvider;
beforeAll(async () => {
  ({ MessageAiEditorModal } = await import("./MessageAiEditorModal.js"));
  ({ TooltipProvider } = await import("../shared/Tooltip.js"));
});

// ─── Fixtures ──────────────────────────────────────────────────────────

function baseSettings(over: Partial<UiSettingsRecord> = {}): UiSettingsRecord {
  return {
    ...wireUiSettings(),
    id: "default",
    theme: "dark",
    chatFontSize: 15,
    uiFontSize: 14,
    messageWidth: 700,
    language: "en",
    activePromptPresetId: null,
    aiAssistantProviderId: null,
    aiAssistantModelName: null,
    coauthorProviderId: null,
    updatedAt: "2026-01-01",
    ...over,
  };
}

function makeProfile(id: string, name: string, over: Partial<ProviderProfileRecord> = {}): ProviderProfileRecord {
  return {
    id, name,
    providerPreset: "openaiCompat",
    coauthorTransport: "chat_completions",
    generationMode: "chat",
    endpoint: "https://api.test/v1",
    defaultModel: null, visionModel: null,
    contextBudget: null, pinContextBudget: false, tokenPadding: 0, bindPerModel: false,
    modelFreeOnly: false, modelGroupByOwner: false,
    maxTokens: 4096, temperature: 0.7, topP: 1, topK: 0, minP: 0,
    topA: 0, typicalP: 1, tfsZ: 1, adaptiveTarget: -1, adaptiveDecay: 0.9, dynatempRange: 0, dynatempExponent: 1, topNSigma: 0, smoothingFactor: 0, repeatLastN: -1,
    mirostat: 0, mirostatTau: 5, mirostatEta: 0.1,
    dryMultiplier: 0, dryBase: 1.75, dryAllowedLength: 2, drySequenceBreakers: [], bannedStrings: [],
    dryPenaltyLastN: -1,
    xtcThreshold: 0.1, xtcProbability: 0,
    frequencyPenalty: 0, presencePenalty: 0, repetitionPenalty: 1,
    unifiedLinear: 1, unifiedQuad: 0, unifiedConf: 0, repetitionPenaltySlope: 0, phraseRepPen: "off", thinkingMode: "auto",
    stopSequences: [], logitBias: [], seed: null,
    reasoningEffort: "default", showReasoning: true, streamResponse: true,
    customSamplers: false, isActive: false,
    proxyMode: "inherit", proxyId: null,
    samplerSetId: null,
    generationFormat: null,
    createdAt: "2026-01-01", updatedAt: "2026-01-01",
    hasStoredApiKey: true,
    ...over,
  };
}

const CID = brandId<ChatId>("chat-1");
const MID = brandId<MessageId>("msg-1");
const VA = brandId<MessageVariantId>("var-a");
const VB = brandId<MessageVariantId>("var-b");
const VC = brandId<MessageVariantId>("var-c");

function makeMessage(over: Partial<AppMessage> = {}): AppMessage {
  return {
    id: MID,
    chatId: CID,
    branchId: brandId("branch-1"),
    role: "assistant",
    content: "",
    reasoning: null,
    reasoningDurationMs: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    attachments: [],
    modelId: null,
    isSelected: true,
    isPending: false,
    isStreaming: false,
    variants: [],
    selectedVariantIndex: 0,
    sceneTracker: null,
    coauthorModuleId: null,
    coauthorSkillId: null,
    ...over,
  } as AppMessage;
}

function seedMessage(variants: AppMessage["variants"], selectedVariantIndex = 0) {
  useSnapshotStore.setState((s) => ({
    messagesById: { ...s.messagesById, [MID]: makeMessage({ variants, selectedVariantIndex }) },
  }));
}

/** FS-4: make MID the greeting — the first assistant message in the order
 *  (the row derivation: MessageList firstAssistantMsgId + isFirstAssistant). */
function seedGreetingOrder() {
  useSnapshotStore.setState({ messageOrder: [MID] } as Partial<SnapshotStore> as SnapshotStore);
}

/** FS-4: the same MID is NOT a greeting when an earlier assistant message
 *  precedes it in the order. */
function seedPrecedingAssistantMessage() {
  const earlier = brandId<MessageId>("msg-0");
  useSnapshotStore.setState((s) => ({
    messagesById: { ...s.messagesById, [earlier]: makeMessage({ id: earlier, content: "earlier assistant message" }) },
    messageOrder: [earlier, MID],
  }));
}

function makeVariants(n: number): AppMessage["variants"] {
  return Array.from({ length: n }, (_, i) => ({
    id: brandId<MessageVariantId>(`var-${i}`),
    messageId: MID,
    variantIndex: i,
    content: `variant ${i}`,
    isSelected: i === 0,
  })) as AppMessage["variants"];
}

function seedBootstrap(providerId: string, modelName: string) {
  useBootstrapStore.setState({
    data: {
      initialChatId: null,
      snapshot: null,
      isFirstRun: false,
      allCharacters: [],
      promptPresets: [],
      uiSettings: baseSettings({ aiAssistantProviderId: providerId, aiAssistantModelName: modelName }),
      agentKindSettings: {},
      isArmServer: false,
    },
  });
}

function setChunks(chunks: AiAssistantChunk[]) {
  mockState.chunks = chunks;
}

function openEditorForEdit(selectedVariantId: MessageVariantId = VA) {
  useMessageAiEditorStore.getState().openEditor({
    requestedMode: "message_edit",
    targetChatId: CID,
    targetMessageId: MID,
    selectedVariantId,
  });
}

function openEditorForMerge() {
  useMessageAiEditorStore.getState().openEditor({
    requestedMode: "message_merge",
    targetChatId: CID,
    targetMessageId: MID,
  });
}

/** Type the instruction textarea (the only one in the modal body) and click
 *  the Generate button. The Modal portals to document.body; findByText is
 *  the caller's render-returned query (bound to baseElement = document.body,
 *  so it sees the portal). */
type ModalView = ReturnType<typeof renderModal>;

async function generateWithPrompt(findByText: ModalView["findByText"], prompt: string) {
  const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: prompt } });
  const generateBtn = await findByText("message_ai_editor_generate");
  await act(async () => { fireEvent.click(generateBtn); });
}

function renderModal() {
  return render(<TooltipProvider><MessageAiEditorModal /></TooltipProvider>);
}

// ─── Tests ─────────────────────────────────────────────────────────────

beforeEach(() => {
  editMock.fn.mockClear();
  createVariantMock.fn.mockClear();
  mockState.requests = [];
  mockState.previewRequests = [];
  mockState.chunks = [];
  mockState.shouldThrow = false;
  mockState.isMobile = false;
  editMock.fn.mockReset();
  editMock.fn.mockImplementation(async () => {});
  createVariantMock.fn.mockReset();
  createVariantMock.fn.mockImplementation(async () => {});
  setAnnotationMock.fn.mockClear();
  setAnnotationMock.fn.mockReset();
  setAnnotationMock.fn.mockImplementation(async () => {});

  useMessageAiEditorStore.setState({ target: null, starredVariantIdsByMessage: {} });
  useSnapshotStore.setState({
    messagesById: {},
    messageOrder: [],
    activeChat: null,
    character: null,
    persona: null,
  } as Partial<SnapshotStore> as SnapshotStore);
  useProviderDataStore.setState({ profiles: [], favoritesByProfile: {} });
  useBootstrapStore.setState({ data: null });
});

describe("MessageAiEditorModal — merge-option variant-count gate", () => {
  it("1 variant: merge option hidden — nothing to combine; edit+annotate stay", () => {
    seedMessage(makeVariants(1));
    seedBootstrap("prov", "model-a");
    openEditorForEdit(brandId<MessageVariantId>("var-0"));
    const { getByText, queryByText } = renderModal();
    // With a single variant there is nothing to merge — the option stays
    // hidden. Annotate needs only the selected variant, so it remains.
    expect(getByText("message_ai_editor_mode_edit")).toBeTruthy();
    expect(queryByText("message_ai_editor_mode_merge")).toBeNull();
    expect(getByText("message_ai_editor_mode_annotate")).toBeTruthy();
  });

  it("2 variants: merge offered (in-modal checklist — no jump browser needed)", () => {
    // MESSAGE_MERGE_FROM_TWO_VARIANTS: sources are CHECKED in the modal, so
    // two variants is the floor — the >6 jump-browser threshold no longer
    // gates merge.
    seedMessage(makeVariants(2));
    seedBootstrap("prov", "model-a");
    openEditorForEdit(brandId<MessageVariantId>("var-0"));
    const { getByText } = renderModal();
    expect(getByText("message_ai_editor_mode_edit")).toBeTruthy();
    expect(getByText("message_ai_editor_mode_merge")).toBeTruthy();
    expect(getByText("message_ai_editor_mode_annotate")).toBeTruthy();
  });

  it("shows the full edit+merge+annotate mode toggle with many variants", () => {
    seedMessage(makeVariants(7));
    seedBootstrap("prov", "model-a");
    openEditorForEdit(brandId<MessageVariantId>("var-0"));
    const { getByText } = renderModal();
    expect(getByText("message_ai_editor_mode_edit")).toBeTruthy();
    expect(getByText("message_ai_editor_mode_merge")).toBeTruthy();
    expect(getByText("message_ai_editor_mode_annotate")).toBeTruthy();
  });
});

describe("MessageAiEditorModal — generation params + token estimate", () => {
  it("renders temperature / max-tokens / recent-messages controls and the token+context estimate", async () => {
    seedMessage(makeVariants(3));
    seedBootstrap("prov-1", "model-a");
    useProviderDataStore.setState({ profiles: [makeProfile("prov-1", "Provider One")] });
    openEditorForEdit(brandId<MessageVariantId>("var-0"));
    const { getByText, findByText } = renderModal();
    // Generation params mirror the shared AiAssistantModal full path.
    expect(getByText("ai_param_temperature")).toBeTruthy();
    expect(getByText("ai_param_max_tokens")).toBeTruthy();
    expect(getByText("ai_quickpill_recent_messages")).toBeTruthy();
    // Token + assembled-context estimate resolves from the (mocked) count endpoint.
    expect(await findByText("message_ai_editor_context_lore: 2")).toBeTruthy();
    expect(getByText("message_ai_editor_context_layers: 3")).toBeTruthy();
  });
});

describe("MessageAiEditorModal — closed state", () => {
  it("renders nothing meaningful when the editor store has no target", () => {
    const { container } = renderModal();
    // No panel is rendered when the modal is closed.
    expect(container.textContent).not.toContain("message_ai_editor_title");
    expect(mockState.requests).toHaveLength(0);
  });
});

describe("MessageAiEditorModal — modal-body scroll wiring (CNR-8g)", () => {
  it("the modal-level body scrolls on the shell's thin ScrollArea lane; the footer stays docked outside", () => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedMessage(makeVariants(1));
    seedBootstrap("prov-1", "model-a");
    openEditorForEdit(brandId<MessageVariantId>("var-0"));
    const view = renderModal();
    // The modal-level body scroller is the AiAssistantShell body — the
    // shell's thin lane (3px rest / 5px hover, CNR-8f). Since CNR-8p the
    // inner sub-surfaces ride their OWN thin lanes too: the source list
    // (present in every mode) and, when shown, the plain-candidate preview
    // block (extracted to message-ai-editor-candidate-preview.tsx).
    const lanes = view.baseElement.querySelectorAll('[data-scroll-area="thin"]');
    expect(lanes.length).toBeGreaterThanOrEqual(1);
    const lane = lanes.item(0);
    const viewport = lane.querySelector("[data-scroll-viewport]");
    expect(viewport).toBeTruthy();
    // The instruction textarea rides INSIDE the shell lane's viewport (modal body).
    expect(viewport!.querySelector("textarea")).toBeTruthy();
    // The footer Cancel button stays docked OUTSIDE every scroller.
    expect(view.getByText("cancel_btn").closest("[data-scroll-area]")).toBeNull();
    // Edit mode renders exactly TWO non-editor lanes: the shell body plus the
    // source list (CNR-8p). No candidate lane here — the plain-candidate
    // preview only mounts when a diff bails or a candidate streams in.
    expect(view.baseElement.querySelectorAll('[data-scroll-area]:not([data-scroll-editor])')).toHaveLength(2);
  });
});

/** The merge checklist row for display index N (role=checkbox, whole row
 *  is the toggle hit area). Merge rows only — edit/annotate rows have no
 *  checkbox role. */
function mergeRow(q: { getByText: (text: string) => HTMLElement }, displayIndex: number): HTMLElement {
  const header = q.getByText(`#${displayIndex}`);
  const row = header.closest('[role="checkbox"]');
  if (!(row instanceof HTMLElement)) throw new Error(`merge row #${displayIndex} not found`);
  return row;
}

describe("MessageAiEditorModal — source construction", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  it("edit mode shows the single variant captured at open as the only source row", () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "first variant", isSelected: true, finishReason: "stop" },
      { id: VB, messageId: MID, variantIndex: 1, content: "second variant", isSelected: false, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    openEditorForEdit(VA);

    const { getByText, queryByText, queryByLabelText } = renderModal();

    // The selected source row shows the variant's display index.
    expect(getByText(/#1/)).toBeTruthy();
    // The OTHER variant must not appear as a source row.
    expect(queryByText(/#2/)).toBeNull();
    // Edit mode has no per-row unstar button (the single source is read-only).
    expect(queryByLabelText("message_ai_editor_unstar_source")).toBeNull();
  });

  it("merge mode lists EVERY variant as a checkable row; starred ones pre-checked with a glyph", () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "alpha", isSelected: true, finishReason: "stop" },
      { id: VB, messageId: MID, variantIndex: 1, content: "beta", isSelected: false, finishReason: "stop" },
      { id: VC, messageId: MID, variantIndex: 2, content: "gamma", isSelected: false, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    useMessageAiEditorStore.getState().toggleStar(MID, VA);
    useMessageAiEditorStore.getState().toggleStar(MID, VC);
    openEditorForMerge();

    const { getByText, queryByLabelText } = renderModal();

    // The full variant list renders — including the un-starred middle one.
    const q = { getByText };
    const r1 = mergeRow(q, 1);
    const r2 = mergeRow(q, 2);
    const r3 = mergeRow(q, 3);
    // Starred variants arrive pre-checked; the un-starred one does not.
    expect(r1.getAttribute("aria-checked")).toBe("true");
    expect(r2.getAttribute("aria-checked")).toBe("false");
    expect(r3.getAttribute("aria-checked")).toBe("true");
    // Orientation glyphs on starred rows only.
    expect(r1.querySelector('[data-testid="merge-source-star"]')).toBeTruthy();
    expect(r2.querySelector('[data-testid="merge-source-star"]')).toBeNull();
    expect(r3.querySelector('[data-testid="merge-source-star"]')).toBeTruthy();
    // The unstar button is gone — the checklist never writes stars.
    expect(queryByLabelText("message_ai_editor_unstar_source")).toBeNull();
  });

  it("unchecking a row is modal-local: it never unstars the variant", () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "alpha", isSelected: true, finishReason: "stop" },
      { id: VB, messageId: MID, variantIndex: 1, content: "beta", isSelected: false, finishReason: "stop" },
      { id: VC, messageId: MID, variantIndex: 2, content: "gamma", isSelected: false, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    useMessageAiEditorStore.getState().toggleStar(MID, VA);
    useMessageAiEditorStore.getState().toggleStar(MID, VC);
    openEditorForMerge();

    const { getByText } = renderModal();
    const r1 = mergeRow({ getByText }, 1);
    act(() => { fireEvent.click(r1); });

    // Row unchecked — but the star (and the glyph) stays exactly as it was.
    expect(r1.getAttribute("aria-checked")).toBe("false");
    expect(r1.querySelector('[data-testid="merge-source-star"]')).toBeTruthy();
    expect(useMessageAiEditorStore.getState().starredVariantIdsByMessage[MID]).toEqual([VA, VC]);
  });
});

describe("MessageAiEditorModal — merge minimum sources", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  it("no stars: nothing pre-checked — Merge blocked until two rows are checked", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "alpha", isSelected: true, finishReason: "stop" },
      { id: VB, messageId: MID, variantIndex: 1, content: "beta", isSelected: false, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    openEditorForMerge();

    const { getByText, queryByText, findByText } = renderModal();

    // Nothing checked: the below-minimum hint shows and Generate is blocked.
    expect(getByText("message_ai_editor_merge_min_sources")).toBeTruthy();
    const generateBtn = getByText("message_ai_editor_generate");
    expect((generateBtn as HTMLButtonElement).disabled).toBe(true);

    // One checked row is still below the minimum.
    const q = { getByText };
    act(() => { fireEvent.click(mergeRow(q, 1)); });
    expect(getByText("message_ai_editor_merge_min_sources")).toBeTruthy();
    expect((generateBtn as HTMLButtonElement).disabled).toBe(true);

    // Second row unlocks the merge; the run carries exactly the checked ids.
    act(() => { fireEvent.click(mergeRow(q, 2)); });
    expect(queryByText("message_ai_editor_merge_min_sources")).toBeNull();
    await generateWithPrompt(findByText, "weave both");

    await waitFor(() => expect(mockState.requests).toHaveLength(1));
    expect(mockState.requests[0]).toMatchObject({
      mode: "message_merge",
      targetMessageId: MID,
      sourceVariantIds: [VA, VB],
    });
  });

  it("merge mode with one star still surfaces the below-minimum hint", () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "alpha", isSelected: true, finishReason: "stop" },
      { id: VB, messageId: MID, variantIndex: 1, content: "beta", isSelected: false, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    useMessageAiEditorStore.getState().toggleStar(MID, VA);
    openEditorForMerge();

    const { getByText } = renderModal();

    expect(getByText("message_ai_editor_merge_min_sources")).toBeTruthy();
  });
});

describe("MessageAiEditorModal — canonical request IDs", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  it("edit: emits targetMessageId + the single selected sourceVariantIds + chatId + instruction", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "first", isSelected: true, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    openEditorForEdit(VA);

    const { findByText } = renderModal();
    await generateWithPrompt(findByText, "tighten the prose");

    await waitFor(() => expect(mockState.requests).toHaveLength(1));
    expect(mockState.requests[0]).toMatchObject({
      mode: "message_edit",
      instruction: "tighten the prose",
      chatId: CID,
      targetMessageId: MID,
      sourceVariantIds: [VA],
      providerProfileId: "prov-1",
      model: "model-a",
    });
  });

  it("merge: emits targetMessageId + every starred sourceVariantIds (≥2) + chatId + instruction", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "alpha", isSelected: true, finishReason: "stop" },
      { id: VB, messageId: MID, variantIndex: 1, content: "beta", isSelected: false, finishReason: "stop" },
      { id: VC, messageId: MID, variantIndex: 2, content: "gamma", isSelected: false, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    useMessageAiEditorStore.getState().toggleStar(MID, VA);
    useMessageAiEditorStore.getState().toggleStar(MID, VC);
    openEditorForMerge();

    const { findByText } = renderModal();
    await generateWithPrompt(findByText, "combine best beats");

    await waitFor(() => expect(mockState.requests).toHaveLength(1));
    expect(mockState.requests[0]).toMatchObject({
      mode: "message_merge",
      instruction: "combine best beats",
      chatId: CID,
      targetMessageId: MID,
      sourceVariantIds: [VA, VC],
      providerProfileId: "prov-1",
    });
  });

  it("merge: emits exactly the CHECKED ids — an unchecked starred source drops out", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "alpha", isSelected: true, finishReason: "stop" },
      { id: VB, messageId: MID, variantIndex: 1, content: "beta", isSelected: false, finishReason: "stop" },
      { id: VC, messageId: MID, variantIndex: 2, content: "gamma", isSelected: false, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    useMessageAiEditorStore.getState().toggleStar(MID, VA);
    useMessageAiEditorStore.getState().toggleStar(MID, VB);
    useMessageAiEditorStore.getState().toggleStar(MID, VC);
    openEditorForMerge();

    const { getByText, findByText } = renderModal();
    // All three pre-checked; uncheck #3 before running.
    act(() => { fireEvent.click(mergeRow({ getByText }, 3)); });
    await generateWithPrompt(findByText, "combine best beats");

    await waitFor(() => expect(mockState.requests).toHaveLength(1));
    expect(mockState.requests[0]).toMatchObject({
      mode: "message_merge",
      targetMessageId: MID,
      // Display order, exactly the checked set — #3 is out despite its star.
      sourceVariantIds: [VA, VB],
    });
  });

  it("a checked variant deleted mid-session drops out of the selection (run still guarded)", () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "alpha", isSelected: true, finishReason: "stop" },
      { id: VB, messageId: MID, variantIndex: 1, content: "beta", isSelected: false, finishReason: "stop" },
      { id: VC, messageId: MID, variantIndex: 2, content: "gamma", isSelected: false, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    useMessageAiEditorStore.getState().toggleStar(MID, VA);
    useMessageAiEditorStore.getState().toggleStar(MID, VB);
    openEditorForMerge();

    const { getByText, queryByText } = renderModal();
    // Two pre-checked sources: not below the minimum.
    expect(queryByText("message_ai_editor_merge_min_sources")).toBeNull();

    // Both checked variants vanish mid-session (snapshot compaction) — the
    // live filter drops them and the below-minimum guard re-arms.
    act(() => {
      seedMessage([
        { id: VC, messageId: MID, variantIndex: 0, content: "gamma", isSelected: true, finishReason: "stop" },
      ] as AppMessage["variants"], 0);
    });

    expect(getByText("message_ai_editor_merge_min_sources")).toBeTruthy();
    const generateBtn = getByText("message_ai_editor_generate");
    expect((generateBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it("requires a non-empty instruction: empty/whitespace prompt does not emit a request", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "first", isSelected: true, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    openEditorForEdit(VA);

    const { getByText } = renderModal();
    const generateBtn = getByText("message_ai_editor_generate");
    // Disabled with empty instruction.
    expect((generateBtn as HTMLButtonElement).disabled).toBe(true);

    // Type only whitespace — still disabled.
    const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "    " } });
    expect((generateBtn as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("MessageAiEditorModal — edit word-diff preview", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  it("edit mode: after generation, shows a word diff against the originally selected variant", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "the quick brown fox", isSelected: true, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    openEditorForEdit(VA);
    setChunks([
      { type: "text", text: "the slow brown fox" },
      { type: "done" },
    ]);

    const { getByText, findByText } = renderModal();
    await generateWithPrompt(findByText, "swap quick for slow");

    // The word-diff title is rendered.
    await waitFor(() => expect(getByText("message_ai_editor_changes")).toBeTruthy());
    // Added/removed badges are present (+1 -1).
    expect(getByText("+1")).toBeTruthy();
    expect(getByText("-1")).toBeTruthy();
  });
});

describe("MessageAiEditorModal — edit line-diff fallback (tooLarge)", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  it("edit mode: falls back to a line diff when the word diff is too large (no bare tooLarge wall)", async () => {
    // A wholesale rewrite past MAX_WORD_DIFF_TOKENS (~4000 combined) bails the
    // word diff. Before the fix the modal rendered ONLY the bare "diff too
    // large" notice, leaving the user to Apply blind. Now it must fall back to
    // a line diff (cheap, O(N) in lines) so the result stays visible.
    //
    // One long line per side: ~2500 word-tokens each → combined ~5000 > 4000
    // (word diff bails), but only 1+1 = 2 lines → well under the 1600-line line
    // budget, so the line diff renders.
    const bigSource = "alpha ".repeat(2500).trim();
    const bigCandidate = "beta ".repeat(2500).trim();
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: bigSource, isSelected: true, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    openEditorForEdit(VA);
    setChunks([
      { type: "text", text: bigCandidate },
      { type: "done" },
    ]);

    const { getByText, queryByText, findByText } = renderModal();
    await generateWithPrompt(findByText, "rewrite wholesale");

    // Line-diff fallback rendered: the changes title and the +1/-1 net-delta
    // badges are present (the tooLarge branch renders neither).
    await waitFor(() => expect(getByText("message_ai_editor_changes")).toBeTruthy());
    expect(getByText("+1")).toBeTruthy();
    expect(getByText("-1")).toBeTruthy();
    // The bare "diff too large" wall is NOT shown.
    expect(queryByText("message_ai_editor_diff_too_large")).toBeNull();
  });
});

describe("MessageAiEditorModal — merge full preview", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  it("merge mode: shows the full candidate with NO diff", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "alpha", isSelected: true, finishReason: "stop" },
      { id: VB, messageId: MID, variantIndex: 1, content: "beta", isSelected: false, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    useMessageAiEditorStore.getState().toggleStar(MID, VA);
    useMessageAiEditorStore.getState().toggleStar(MID, VB);
    openEditorForMerge();
    setChunks([
      { type: "text", text: "merged candidate text" },
      { type: "done" },
    ]);

    const { getByText, queryByText, findByText } = renderModal();
    await generateWithPrompt(findByText, "weave both");

    // Candidate label + full text present.
    await waitFor(() => expect(getByText("message_ai_editor_candidate_label")).toBeTruthy());
    expect(getByText(/merged candidate text/)).toBeTruthy();
    // The edit-mode diff title is NOT rendered in merge mode.
    expect(queryByText("message_ai_editor_changes")).toBeNull();
  });
});

describe("MessageAiEditorModal — stop / stream error", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  it("stop button cancels and returns to the generate state without persisting", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "first", isSelected: true, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    openEditorForEdit(VA);
    setChunks([{ type: "text", text: "partial" }]);

    const { getByText, findByText } = renderModal();
    await generateWithPrompt(findByText, "go");

    const stopBtn = await findByText("script_ai_stop");
    await act(async () => { fireEvent.click(stopBtn); });

    await waitFor(() => expect(getByText("message_ai_editor_generate")).toBeTruthy());
    expect(editMock.fn).not.toHaveBeenCalled();
    expect(createVariantMock.fn).not.toHaveBeenCalled();
  });

  it("stream error chunk surfaces an error and applies nothing", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "first", isSelected: true, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    openEditorForEdit(VA);
    setChunks([{ type: "error", error: "provider-500" }]);

    const { getByText, findByText } = renderModal();
    await generateWithPrompt(findByText, "go");

    await waitFor(() => expect(getByText("provider-500")).toBeTruthy());
    expect(editMock.fn).not.toHaveBeenCalled();
    expect(createVariantMock.fn).not.toHaveBeenCalled();
  });
});

describe("MessageAiEditorModal — edit Apply conflict (409) retention", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  it("409 conflict: modal stays open, conflict notice shown, no Apply overwrite, message untouched", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "first", isSelected: true, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    openEditorForEdit(VA);
    setChunks([
      { type: "text", text: "revised candidate" },
      { type: "done" },
    ]);
    // The guarded edit rejects with the server's stable conflict message.
    editMock.fn.mockRejectedValueOnce(new Error("The selected message variant changed before this edit could be applied."));

    const { getByText, findByText } = renderModal();
    await generateWithPrompt(findByText, "rewrite");

    await waitFor(() => expect(getByText("message_ai_editor_apply")).toBeTruthy());
    const applyBtn = getByText("message_ai_editor_apply");
    await act(async () => { fireEvent.click(applyBtn); });

    // Conflict notice renders and the editor target stays open.
    await waitFor(() => expect(getByText("message_ai_editor_conflict_title")).toBeTruthy());
    expect(useMessageAiEditorStore.getState().target).not.toBeNull();
    expect(editMock.fn).toHaveBeenCalledTimes(1);
    expect(editMock.fn).toHaveBeenCalledWith(CID, MID, "revised candidate", VA);
    // The canonical snapshot message content was NOT touched (no syncSnapshot
    // ran — the mock rejected before any state update).
    expect(useSnapshotStore.getState().messagesById[MID]?.variants[0]?.content).toBe("first");
  });
});

describe("MessageAiEditorModal — edit Apply success closes", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  it("edit Apply success: closes the editor and calls editMessageAction with expectedVariantId", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "first", isSelected: true, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    openEditorForEdit(VA);
    setChunks([
      { type: "text", text: "revised candidate" },
      { type: "done" },
    ]);

    const { getByText, findByText } = renderModal();
    await generateWithPrompt(findByText, "rewrite");

    await waitFor(() => expect(getByText("message_ai_editor_apply")).toBeTruthy());
    await act(async () => { fireEvent.click(getByText("message_ai_editor_apply")); });

    await waitFor(() => expect(useMessageAiEditorStore.getState().target).toBeNull());
    expect(editMock.fn).toHaveBeenCalledWith(CID, MID, "revised candidate", VA);
  });
});

describe("MessageAiEditorModal — merge Save success clears stars and closes", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  it("merge Save success: preserves stars + close; provenance captured from done metadata", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "alpha", isSelected: true, finishReason: "stop" },
      { id: VB, messageId: MID, variantIndex: 1, content: "beta", isSelected: false, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    useMessageAiEditorStore.getState().toggleStar(MID, VA);
    useMessageAiEditorStore.getState().toggleStar(MID, VB);
    openEditorForMerge();
    // Done metadata carries the editor generation provenance the merge must
    // record on the new variant.
    setChunks([
      { type: "text", text: "merged candidate text" },
      { type: "done", modelId: "model-a", promptPresetId: "preset-1", finishReason: "stop" },
    ]);

    const { getByText, findByText } = renderModal();
    await generateWithPrompt(findByText, "weave both");

    await waitFor(() => expect(getByText("message_ai_editor_save_new_variant")).toBeTruthy());
    await act(async () => { fireEvent.click(getByText("message_ai_editor_save_new_variant")); });

    await waitFor(() => expect(useMessageAiEditorStore.getState().target).toBeNull());
    // Stars are PRESERVED after merge-save so the user can reopen and
    // generate more variants from the same sources.
    expect(useMessageAiEditorStore.getState().starredVariantIdsByMessage[MID]).toEqual([VA, VB]);
    expect(createVariantMock.fn).toHaveBeenCalledTimes(1);
    expect(createVariantMock.fn).toHaveBeenCalledWith(CID, MID, {
      content: "merged candidate text",
      sourceVariantIds: [VA, VB],
      modelId: "model-a",
      promptPresetId: "preset-1",
      finishReason: "stop",
    });
  });
});

describe("MessageAiEditorModal — zero persistence before acceptance", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  it("generate alone triggers NO edit/variant action", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "first", isSelected: true, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    openEditorForEdit(VA);
    setChunks([
      { type: "text", text: "candidate" },
      { type: "done" },
    ]);

    const { getByText, findByText } = renderModal();
    await generateWithPrompt(findByText, "rewrite");

    await waitFor(() => expect(getByText("message_ai_editor_apply")).toBeTruthy());
    expect(editMock.fn).not.toHaveBeenCalled();
    expect(createVariantMock.fn).not.toHaveBeenCalled();
  });

  it("cancel button closes the editor with no action call", async () => {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "first", isSelected: true, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    openEditorForEdit(VA);
    setChunks([
      { type: "text", text: "candidate" },
      { type: "done" },
    ]);

    const { getByText, findByText } = renderModal();
    await generateWithPrompt(findByText, "rewrite");

    await waitFor(() => expect(getByText("message_ai_editor_apply")).toBeTruthy());
    await act(async () => { fireEvent.click(getByText("cancel_btn")); });

    await waitFor(() => expect(useMessageAiEditorStore.getState().target).toBeNull());
    expect(editMock.fn).not.toHaveBeenCalled();
    expect(createVariantMock.fn).not.toHaveBeenCalled();
  });

  it("stale target (message gone from snapshot) renders the stale notice and applies nothing on generate", async () => {
    // Open the editor against a message that is NOT in the snapshot.
    openEditorForEdit(VA);
    // No seedMessage — messagesById has no MID.

    const { getByText, queryByText } = renderModal();

    expect(getByText("message_ai_editor_stale_title")).toBeTruthy();
    // Generate button is absent because the body shows the stale-target
    // notice, not the generation surface.
    expect(queryByText("message_ai_editor_generate")).toBeNull();
    expect(editMock.fn).not.toHaveBeenCalled();
    expect(createVariantMock.fn).not.toHaveBeenCalled();
  });
});

// ── Instruction-template menu button presence (AI_EDITOR_INSTRUCTION_TEMPLATES) ─

describe("MessageAiEditorModal — instruction-template menu button", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  it("edit and merge modes show the Templates button; annotate hides it (no instruction field)", async () => {
    seedMessage(makeVariants(2));
    openEditorForEdit(brandId<MessageVariantId>("var-0"));
    const { queryByText } = renderModal();
    expect(queryByText("message_ai_editor_templates_button")).toBeTruthy();

    await act(async () => { fireEvent.click(queryByText("message_ai_editor_mode_merge")!); });
    expect(queryByText("message_ai_editor_templates_button")).toBeTruthy();

    await act(async () => { fireEvent.click(queryByText("message_ai_editor_mode_annotate")!); });
    expect(queryByText("message_ai_editor_templates_button")).toBeNull();
  });
});

// ─── TPE-2: annotate mode («prepare for narration») ─────────────────────

describe("MessageAiEditorModal — annotate mode (TPE-2)", () => {
  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [makeProfile("prov-1", "Provider One")],
      favoritesByProfile: {},
    });
    seedBootstrap("prov-1", "model-a");
  });

  function seedTwoVariantMessage() {
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "She laughed and said \"wait for me\".", isSelected: true, finishReason: "stop" },
      { id: VB, messageId: MID, variantIndex: 1, content: "alternate", isSelected: false, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
  }

  async function switchToAnnotate(findByText: ModalView["findByText"]) {
    const segment = await findByText("message_ai_editor_mode_annotate");
    await act(async () => { fireEvent.click(segment); });
  }

  /** TPE-14: annotate carries no instruction input — Generate is driven
   *  directly (it must be enabled with an empty instruction). */
  async function generateAnnotate(findByText: ModalView["findByText"]) {
    const generateBtn = await findByText("message_ai_editor_generate");
    expect((generateBtn as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { fireEvent.click(generateBtn); });
  }

  function openEditorForAnnotate() {
    useMessageAiEditorStore.getState().openEditor({
      requestedMode: "message_tts_annotate",
      targetChatId: CID,
      targetMessageId: MID,
    });
  }

  it("TPE-20: greeting annotate session (no captured variant) hides the Edit segment — no stale-source dead end", async () => {
    seedTwoVariantMessage();
    seedBootstrap("prov", "model-a");
    openEditorForAnnotate();
    const { getByText, queryByText } = renderModal();
    // Annotate-entry sessions carry no captured edit variant (TPE-14), so
    // Edit is structurally impossible — offering it produced the stale-source
    // banner («Source message no longer exists») with dead buttons.
    expect(queryByText("message_ai_editor_mode_edit")).toBeNull();
    expect(getByText("message_ai_editor_mode_annotate")).toBeTruthy();
    expect(queryByText("message_ai_editor_stale_source")).toBeNull();
  });

  it("edit-entry session keeps the Edit segment after switching to Annotate and back", async () => {
    seedTwoVariantMessage();
    seedBootstrap("prov", "model-a");
    openEditorForEdit(VA);
    const { getByText, findByText } = renderModal();
    expect(getByText("message_ai_editor_mode_edit")).toBeTruthy();
    await switchToAnnotate(findByText);
    expect(getByText("message_ai_editor_mode_annotate")).toBeTruthy();
    // The captured variant survives the round trip — Edit stays offered.
    expect(getByText("message_ai_editor_mode_edit")).toBeTruthy();
  });

  it("switching to annotate: the currently selected variant becomes the single source", async () => {
    seedTwoVariantMessage();
    openEditorForEdit(VA);
    const { getByText, queryByText, findByText } = renderModal();

    await switchToAnnotate(findByText);

    // The annotate hint replaces the generic instruction hint.
    expect(getByText("message_ai_editor_annotate_hint")).toBeTruthy();
    // Single read-only source row (variant #1), the other variant absent.
    expect(getByText(/#1/)).toBeTruthy();
    expect(queryByText(/#2/)).toBeNull();
  });

  it("opened via merge: annotate still resolves the currently selected variant as its source", async () => {
    seedMessage(makeVariants(8)); // >6 so merge entry is possible; var-0 selected
    openEditorForMerge();
    const { queryByText, queryAllByText, findByText } = renderModal();

    await switchToAnnotate(findByText);

    // No below-minimum gate in annotate: generation is not blocked by stars.
    expect(queryByText("message_ai_editor_merge_min_sources")).toBeNull();
    // Exactly one source row (the selected variant) — not the starred set.
    const rows = queryAllByText(/#1/);
    expect(rows).toHaveLength(1);
  });

  it("generate emits mode=message_tts_annotate with the selected variant as the single source", async () => {
    seedTwoVariantMessage();
    openEditorForEdit(VA);
    setChunks([
      { type: "text", text: 'She [laugh] said "wait for me".' },
      { type: "done" },
    ]);
    const { findByText } = renderModal();

    await switchToAnnotate(findByText);
    await generateAnnotate(findByText);

    expect(mockState.requests).toHaveLength(1);
    expect(mockState.requests[0].mode).toBe("message_tts_annotate");
    expect(mockState.requests[0].sourceVariantIds).toEqual([VA]);
    expect(mockState.requests[0].targetMessageId).toBe(MID);
    // TPE-14: no user instruction on the wire — the variant text rides as
    // existingContent, the static prompt asset is the instruction.
    expect(mockState.requests[0].instruction).toBe("");
    expect(mockState.requests[0].existingContent).toBe('She laughed and said "wait for me".');
  });

  it("annotate hides the instruction field; edit keeps it (TPE-14)", async () => {
    seedTwoVariantMessage();
    openEditorForEdit(VA);
    const { getByText, queryByText, findByText } = renderModal();

    // Edit entry: the instruction field is present and required.
    expect(document.querySelector("textarea")).not.toBeNull();
    expect(getByText("message_ai_editor_instruction_label")).toBeTruthy();

    await switchToAnnotate(findByText);

    // Annotate: no textarea, no instruction label — only the hint line.
    expect(document.querySelector("textarea")).toBeNull();
    expect(queryByText("message_ai_editor_instruction_label")).toBeNull();
    expect(getByText("message_ai_editor_annotate_hint")).toBeTruthy();
  });

  it("external annotate entry opens the modal directly in annotate mode (TPE-14)", async () => {
    seedTwoVariantMessage();
    openEditorForAnnotate();
    const { getByText, findByText } = renderModal();

    // Lands in annotate: hint line present, no instruction field, and the
    // live selected variant resolved as the single source row.
    expect(await findByText("message_ai_editor_annotate_hint")).toBeTruthy();
    expect(document.querySelector("textarea")).toBeNull();
    expect(getByText(/#1/)).toBeTruthy();

    await generateAnnotate(findByText);
    expect(mockState.requests).toHaveLength(1);
    expect(mockState.requests[0].mode).toBe("message_tts_annotate");
    expect(mockState.requests[0].instruction).toBe("");
    expect(mockState.requests[0].existingContent).toBe('She laughed and said "wait for me".');
  });

  it("annotate sends macro-RESOLVED text as existingContent (TPE-19)", async () => {
    // Greeting-row case: card-authored raw macros must reach the model as
    // real names (the model strips braces otherwise — owner live-test bug).
    useSnapshotStore.setState({
      character: wireCharacter({ name: "Noi" }),
      persona: wirePersona({ name: "Alya" }),
      activeChat: wireChat({ mode: "rp" }),
    });
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: '{{user}} laughed and said "wait for me", claimed {{char}}.', isSelected: true, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    setChunks([
      { type: "text", text: 'Alya [laugh] said "wait for me".' },
      { type: "done" },
    ]);
    openEditorForAnnotate();
    const { findByText } = renderModal();

    await generateAnnotate(findByText);
    expect(mockState.requests).toHaveLength(1);
    expect(mockState.requests[0].mode).toBe("message_tts_annotate");
    expect(mockState.requests[0].existingContent).toBe('Alya laughed and said "wait for me", claimed Noi.');
  });

  it("Save writes the annotation to the variant's side field and never touches content actions", async () => {
    seedTwoVariantMessage();
    openEditorForEdit(VA);
    setChunks([
      { type: "text", text: 'She [laugh] said "wait for me".' },
      { type: "done" },
    ]);
    const { findByText } = renderModal();

    await switchToAnnotate(findByText);
    await generateAnnotate(findByText);

    const saveBtn = await findByText("message_ai_editor_save_annotation");
    await act(async () => { fireEvent.click(saveBtn); });

    // Side-field write: chat id + message id + DISPLAY index of the source
    // variant + the trimmed candidate. Content stays pristine.
    await waitFor(() => expect(setAnnotationMock.fn).toHaveBeenCalledTimes(1));
    expect(setAnnotationMock.fn.mock.calls[0]).toEqual([CID, MID, 0, 'She [laugh] said "wait for me".']);
    expect(editMock.fn).not.toHaveBeenCalled();
    expect(createVariantMock.fn).not.toHaveBeenCalled();

    // Success closes the editor.
    await waitFor(() => expect(useMessageAiEditorStore.getState().target).toBeNull());
  });

  it("FS-4a: greeting target hides Merge even with >6 variants (annotate entry — the real greeting path)", () => {
    // The defect path: greetings open the modal via annotate entry, and the
    // in-modal switcher offered Merge whenever the jump browser existed.
    seedMessage(makeVariants(8));
    seedGreetingOrder();
    openEditorForAnnotate();
    const { getByText, queryByText } = renderModal();
    // Merge forbidden (owner: «конечно запретить»); Edit hidden by the
    // TPE-20 guard (annotate entries carry no captured variant); Annotate
    // keeps the modal alive — never an empty selector or a dead modal.
    expect(queryByText("message_ai_editor_mode_merge")).toBeNull();
    expect(queryByText("message_ai_editor_mode_edit")).toBeNull();
    expect(getByText("message_ai_editor_mode_annotate")).toBeTruthy();
    expect(getByText("message_ai_editor_annotate_hint")).toBeTruthy();
  });

  it("FS-4b: the same message is NOT a greeting when another assistant message precedes it — Merge stays", () => {
    // Same target, same variant count; only the order changes. Proves the
    // ban follows the row derivation (first assistant message), not the
    // message itself.
    seedMessage(makeVariants(8));
    seedPrecedingAssistantMessage();
    openEditorForEdit(brandId<MessageVariantId>("var-0"));
    const { getByText } = renderModal();
    expect(getByText("message_ai_editor_mode_edit")).toBeTruthy();
    expect(getByText("message_ai_editor_mode_merge")).toBeTruthy();
    expect(getByText("message_ai_editor_mode_annotate")).toBeTruthy();
  });

  it("FS-4c: TPE-20 guard intact on non-greeting annotate entries — Edit hidden, Merge + Annotate offered", () => {
    seedMessage(makeVariants(8));
    seedPrecedingAssistantMessage();
    openEditorForAnnotate();
    const { getByText, queryByText } = renderModal();
    expect(queryByText("message_ai_editor_mode_edit")).toBeNull();
    expect(getByText("message_ai_editor_mode_merge")).toBeTruthy();
    expect(getByText("message_ai_editor_mode_annotate")).toBeTruthy();
  });

  it("FS-4d: merge requested directly on a greeting degrades to Annotate (no stranded merge mode)", () => {
    // requestedMode=message_merge on a greeting is unreachable through the
    // UI, but the store accepts it — the clamp must land on Annotate.
    seedMessage(makeVariants(8));
    seedGreetingOrder();
    openEditorForMerge();
    const { getByText, queryByText } = renderModal();
    expect(queryByText("message_ai_editor_mode_merge")).toBeNull();
    expect(getByText("message_ai_editor_mode_annotate")).toBeTruthy();
    expect(getByText("message_ai_editor_annotate_hint")).toBeTruthy();
    expect(queryByText("message_ai_editor_merge_min_sources")).toBeNull();
  });

  it("annotate shows the word diff against the variant content (inserted tags are visible)", async () => {
    seedTwoVariantMessage();
    openEditorForEdit(VA);
    setChunks([
      { type: "text", text: 'She [laugh] and said "wait for me".' },
      { type: "done" },
    ]);
    const { getByText, findByText } = renderModal();

    await switchToAnnotate(findByText);
    await generateAnnotate(findByText);

    await waitFor(() => expect(getByText("message_ai_editor_changes")).toBeTruthy());
  });
});

describe("MessageAiEditorModal — editor pair seeding and persistence (SUM-5 split)", () => {
  function seedPairs(editor: [string | null, string | null], legacy: [string | null, string | null]) {
    useBootstrapStore.setState({
      data: {
        initialChatId: null,
        snapshot: null,
        isFirstRun: false,
        allCharacters: [],
        promptPresets: [],
        uiSettings: baseSettings({
          messageEditorProviderId: editor[0],
          messageEditorModelName: editor[1],
          aiAssistantProviderId: legacy[0],
          aiAssistantModelName: legacy[1],
        }),
        agentKindSettings: {},
        isArmServer: false,
      },
    });
  }

  function triggerTexts(): string[] {
    return Array.from(document.body.querySelectorAll("button")).map((b) => b.textContent?.trim() ?? "");
  }

  beforeEach(() => {
    useProviderDataStore.setState({
      profiles: [
        makeProfile("prov-1", "Provider One"),
        makeProfile("prov-2", "Provider Two", { defaultModel: "two-default" }),
      ],
      favoritesByProfile: {},
    });
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "first", isSelected: true, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
  });

  it("keeps editor model A for preview and generation while Sidechat changes and the source shows model C", async () => {
    seedPairs(["prov-1", "editor-a"], ["prov-2", "legacy-model"]);
    seedMessage([{ id: VA, messageId: MID, variantIndex: 0, content: "source text", modelId: "source-c", isSelected: true, finishReason: "stop" }] as AppMessage["variants"], 0);
    const sidechat = { agentKind: "sidechat-ooc", providerProfileId: "prov-1", modelName: "sidechat-b", defaultProfileId: null, updatedAt: "", servesChatModes: [], autoCompactDefault: true };
    const { patchAgentKindSettingsAction } = await import("../../stores/api-actions/bootstrap-actions.js");
    await act(async () => { await patchAgentKindSettingsAction("sidechat-ooc", { modelName: "sidechat-b" }, async () => sidechat); });
    openEditorForEdit(VA);
    const view = renderModal();
    await waitFor(() => expect(view.getByText(/source-c/)).toBeTruthy());
    await waitFor(() => expect(mockState.previewRequests.some((request) => request.providerProfileId === "prov-1" && request.model === "editor-a")).toBe(true));
    await act(async () => { await patchAgentKindSettingsAction("sidechat-ooc", { modelName: "sidechat-b2" }, async () => ({ ...sidechat, modelName: "sidechat-b2" })); });
    await generateWithPrompt(view.findByText, "revise the source");
    await waitFor(() => expect(mockState.requests).toHaveLength(1));
    expect(mockState.requests[0]).toMatchObject({ providerProfileId: "prov-1", model: "editor-a", sourceVariantIds: [VA] });
    expect(useBootstrapStore.getState().data?.agentKindSettings["sidechat-ooc"]?.modelName).toBe("sidechat-b2");
  });

  it("uses the editor pair for merge and speech preparation", async () => {
    seedPairs(["prov-1", "editor-a"], ["prov-2", "legacy-model"]);
    seedMessage([
      { id: VA, messageId: MID, variantIndex: 0, content: "first", isSelected: true, finishReason: "stop" },
      { id: VB, messageId: MID, variantIndex: 1, content: "second", isSelected: false, finishReason: "stop" },
    ] as AppMessage["variants"], 0);
    useMessageAiEditorStore.getState().toggleStar(MID, VA);
    useMessageAiEditorStore.getState().toggleStar(MID, VB);
    setChunks([{ type: "done" }]);
    openEditorForMerge();
    const view = renderModal();
    await generateWithPrompt(view.findByText, "merge the sources");
    await waitFor(() => expect(mockState.requests).toHaveLength(1));
    expect(mockState.requests[0]).toMatchObject({ mode: "message_merge", providerProfileId: "prov-1", model: "editor-a" });
    act(() => { useMessageAiEditorStore.getState().closeEditor(); });
    act(() => { useMessageAiEditorStore.getState().openEditor({ requestedMode: "message_tts_annotate", targetChatId: CID, targetMessageId: MID }); });
    const generate = await view.findByText("message_ai_editor_generate");
    await act(async () => { fireEvent.click(generate); });
    await waitFor(() => expect(mockState.requests).toHaveLength(2));
    expect(mockState.requests[1]).toMatchObject({ mode: "message_tts_annotate", providerProfileId: "prov-1", model: "editor-a" });
  });

  it("uses the editor pair in the mobile layout after reopening", async () => {
    mockState.isMobile = true;
    seedPairs(["prov-1", "editor-a"], ["prov-2", "legacy-model"]);
    openEditorForEdit(VA);
    const view = renderModal();
    await waitFor(() => expect(view.container.ownerDocument.querySelector(".rounded-none.w-full.h-full")).toBeTruthy());
    act(() => { useMessageAiEditorStore.getState().closeEditor(); });
    act(() => { openEditorForEdit(VA); });
    await generateWithPrompt(view.findByText, "revise on mobile");
    await waitFor(() => expect(mockState.requests).toHaveLength(1));
    expect(mockState.requests[0]).toMatchObject({ providerProfileId: "prov-1", model: "editor-a" });
  });

  it("an editor provider with no editor model seeds that provider with its default, not the legacy model", async () => {
    seedPairs(["prov-2", null], ["prov-1", "model-a"]);
    openEditorForEdit(VA);
    const { findByText } = renderModal();
    await generateWithPrompt(findByText, "tighten it");

    await waitFor(() => expect(mockState.requests).toHaveLength(1));
    expect(mockState.requests[0].providerProfileId).toBe("prov-2");
    expect(mockState.requests[0].model).toBeUndefined();
  });

  it("with no editor pair the legacy pair seeds whole (upgrade fallback)", async () => {
    seedPairs([null, null], ["prov-1", "model-a"]);
    openEditorForEdit(VA);
    const { findByText } = renderModal();
    await generateWithPrompt(findByText, "tighten it");

    await waitFor(() => expect(mockState.requests).toHaveLength(1));
    expect(mockState.requests[0].providerProfileId).toBe("prov-1");
    expect(mockState.requests[0].model).toBe("model-a");
  });

  it("a provider picked in the editor is what the next open shows, and the legacy pair stays untouched", async () => {
    seedPairs([null, null], ["prov-1", "model-a"]);
    openEditorForEdit(VA);
    renderModal();
    await waitFor(() => expect(triggerTexts()).toContain("Provider One"));

    const trigger = Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent?.trim() === "Provider One");
    if (!trigger) throw new Error("no provider trigger");
    await act(async () => { fireEvent.click(trigger); });
    const item = await waitFor(() => {
      const el = Array.from(document.body.querySelectorAll("[cmdk-item]")).find((i) => i.getAttribute("data-value") === "prov-2");
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    await act(async () => { fireEvent.click(item); });

    await waitFor(() => expect(useBootstrapStore.getState().data?.uiSettings.messageEditorProviderId).toBe("prov-2"));
    const saved = useBootstrapStore.getState().data?.uiSettings;
    expect(saved?.messageEditorModelName).toBeNull();
    expect(saved?.aiAssistantProviderId).toBe("prov-1");
    expect(saved?.aiAssistantModelName).toBe("model-a");

    act(() => { useMessageAiEditorStore.getState().closeEditor(); });
    act(() => { openEditorForEdit(VA); });
    await waitFor(() => expect(triggerTexts()).toContain("Provider Two"));
    expect(triggerTexts()).toContain("two-default");
    expect(triggerTexts()).not.toContain("Model A");
  });
});
