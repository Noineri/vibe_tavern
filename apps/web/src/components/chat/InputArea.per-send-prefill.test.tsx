/**
 * InputArea — per-send prefill chip + bubble (LS-8, owner design 2026-09-09).
 *
 * Pins the OWNER-SPECIFIED layout and behavior of the desktop input surface:
 *  - sandwich order inside the input frame: chat line → bubble → chip row
 *    (the bubble sits DIRECTLY above the chip button — corrected placement,
 *    the first build rendered it above the chat line);
 *  - the chip is icon + LABEL (per_send_prefill_chip_label), not a bare icon;
 *  - chip click opens the in-frame bubble, ✕ closes it; the armed dot stays
 *    while a one-shot prefill value is queued;
 *  - no chip and no bubble when the provider has no prefill channel.
 *
 * Doubles: only the `useInputArea` controller seam is faked (T1 — the real
 * hook drags the whole chat controller; its behavior is pinned in
 * use-chat-controller.test.ts). The per-send prefill zustand store is REAL
 * (T0) — tests drive it through the same actions the component uses.
 * Leaf chrome (Tooltip) is passthrough-mocked per the repo convention.
 *
 * Runner: bun:test + happy-dom (per-file process via scripts/test-web.ts).
 */
import { beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { ReactNode } from "react";
import type { Attachment } from "@vibe-tavern/domain";
import { estimateAttachmentOverflow } from "../../hooks/attachment-overflow.js";
import { useImageRouteWarning } from "../../hooks/use-image-route-warning.js";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";
import { wireProviderProfile } from "../../../test/wire-fixtures.js";
import type { ProviderOAuthStatus } from "@vibe-tavern/api-contracts";
import type { ProviderProfileRecord } from "../../api/types.js";

useDomEnv();

const realTokenizer = await import("../../utils/tokenizer.js");
const realTooltip = await import("../shared/Tooltip.js");
const realUseMobile = await import("../../hooks/use-mobile.js");
const realUseInputArea = await import("./use-input-area.js");
const en = (await import("../../i18n/locales/en.json")).default;

// House i18n test pattern via the shared co-load seam: raw keys render as-is;
// the overflow-warning pin reads the bundled EN template.
installI18nContextSeam({ interpolateKeys: ["attachments_overflow_warning"] });

// countTokens loads a real tiktoken encoding — heavy and irrelevant here.
mock.module("../../utils/tokenizer.js", () => ({ ...realTokenizer, countTokens: () => 0 }));

mock.module("../shared/Tooltip.js", () => ({
  ...realTooltip,
  CustomTooltip: ({ children }: { children: ReactNode }) => children,
}));

// Desktop layout is the test target (mobile has its own strip surface).
mock.module("../../hooks/use-mobile.js", () => ({ ...realUseMobile, useIsMobile: () => false }));

// The controller seam (T1): the real hook drags the whole chat controller +
// websocket wiring — its behavior is pinned in use-chat-controller.test.ts.
// The fake is a mutable module-level value so per-test tweaks (capability
// off) propagate into the component on render.
mock.module("./use-input-area.js", () => ({
  ...realUseInputArea,
  useInputArea: () => fakeData,
}));

/** Minimal fake of the useInputArea controller seam — only the fields the
 * desktop surface reads. All callbacks are inert spies. */
function makeFakeData(activeProviderProfile: ProviderProfileRecord | null = null) {
  return {
    t: (k: string) => k,
    chat: { handleSend: mock(), handleCancelGeneration: mock() },
    character: { handleSetChatPersona: mock() },
    provider: { activeProviderProfile, handleSelectFavoriteProviderModel: mock() },
    draft: "",
    setDraft: mock(),
    isSending: false,
    activeChatId: null as string | null,
    chatMeta: null,
    personas: [],
    activePersonaId: null as string | null,
    contextSize: 8192,
    maxTokens: 1024,
    favoriteModels: [] as { modelId: string; label?: string }[],
    activeModelId: null as string | null,
    handleSelectFavoriteModel: mock(),
    fileInputRef: { current: null as HTMLInputElement | null },
    draftAttachments: [] as Attachment[],
    remove: mock(),
    attachmentOverflow: estimateAttachmentOverflow({ totalUsed: 0, availableBudget: 7168, attachments: [] }),
    attachmentVisionWarning: false,
    onFileInputChange: () => {},
    handlePaste: () => {},
    canSend: false,
    // The label fact (owner ruling 2026-12-09): no target → "send_unavailable"
    // label on an ENABLED button; the connection probe never gates the label.
    hasSendTarget: false,
    buckets: { history: 0, system: 0, character: 0, persona: 0, lore: 0, memory: 0, tools: 0 },
    inputTokens: 0,
    showGenerateMore: false,
    handleGenerateMore: () => {},
    handleVoiceRecorded: mock(),
    permanent: false,
    perSendPrefillSupported: true,
  };
}

let fakeData: ReturnType<typeof makeFakeData>;
let usePerSendPrefillStore: typeof import("../../stores/per-send-prefill-store.js").usePerSendPrefillStore;
let InputArea: typeof import("./InputArea.js").InputArea;
let render: typeof import("@testing-library/react").render;
let within: typeof import("@testing-library/react").within;
let fireEvent: typeof import("@testing-library/react").fireEvent;

beforeAll(async () => {
  ({ usePerSendPrefillStore } = await import("../../stores/per-send-prefill-store.js"));
  ({ InputArea } = await import("./InputArea.js"));
  ({ render, within, fireEvent } = await import("@testing-library/react"));
});

describe("InputArea attachment overflow warning (CA-1e)", () => {
  for (const [tokens, warns] of [[100, false], [101, true]] as const) {
    it(`file tokens=${tokens}: warning=${warns} and Send stays enabled`, () => {
      fakeData.draft = "Hello";
      fakeData.canSend = true;
      fakeData.draftAttachments = [{ id: "file", assetId: "asset_file", type: "file", name: "notes.md", mimeType: "text/markdown", sizeBytes: 10, tokenCount: tokens }];
      fakeData.attachmentOverflow = estimateAttachmentOverflow({ totalUsed: 900, availableBudget: 1000, attachments: fakeData.draftAttachments });
      const view = render(<InputArea />);
      const warning = view.queryByRole("status");
      expect(Boolean(warning)).toBe(warns);
      if (warning) {
        expect(warning.textContent).toContain(tokens.toLocaleString());
        expect(warning.textContent).toContain((100).toLocaleString());
        expect(warning.nextElementSibling?.className).toContain("bg-input-bg");
        expect(warning.textContent).toBe(en.attachments_overflow_warning.replace("{attached}", tokens.toLocaleString()).replace("{free}", (100).toLocaleString()));
        expect(warning.querySelector(".truncate")).toBeNull();
      }
      const send = view.getByRole("button", { name: "send_unavailable" }) as HTMLButtonElement;
      expect(send.disabled).toBe(false);
      fireEvent.click(send);
      expect(fakeData.chat.handleSend).toHaveBeenCalledTimes(1);
    });
  }
});

// One-shot queue is global store state — reset between tests so the armed
// dot/bubble behavior of one test cannot leak into the next.
beforeEach(() => {
  fakeData = makeFakeData();
  usePerSendPrefillStore.getState().clear();
});

it("a plan-bound RP composer does not show a persistent status or Usage link", async () => {
  const { act } = await import("@testing-library/react");
  const { useProviderDataStore } = await import("../../stores/provider-data-store.js");
  const providerApi = await import("../../api/provider-api.js");
  const original = useProviderDataStore.getState();
  const status: ProviderOAuthStatus = {
    localAdmin: true, capabilities: { directSignIn: true, localHelper: true, headlessPairing: false }, links: [],
    accounts: [{ accountId: "rp_account", displayLabel: "RP account", email: null, readiness: "ready", backgroundConsent: false, welcomeAcknowledged: true }],
  };
  const reply = Promise.resolve(status);
  const read = spyOn(providerApi, "getProviderOAuthStatus").mockReturnValue(reply);
  const profile = wireProviderProfile({ id: "rp_plan", defaultModel: "rp-model", authorization: {
    authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: "rp_account" }, displayLabel: "RP account", email: null, readiness: "ready",
  } });
  useProviderDataStore.getState().setOAuthStatus(status);
  fakeData = makeFakeData(profile);
  fakeData.activeModelId = "rp-model";
  fakeData.draft = "Kept draft";
  const view = render(<InputArea />);
  try {
    await act(async () => { await reply; });
    expect(view.queryByText("provider_plan_using")).toBeNull();
    expect(view.queryByRole("link", { name: "provider_plan_manage_usage" })).toBeNull();
    expect(view.getByDisplayValue("Kept draft")).toBeDefined();
    expect(read).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    read.mockRestore();
    useProviderDataStore.setState(original, true);
  }
});

it("keeps the composer and its open prefill when its column changes width", () => {
  fakeData.draft = "A retained draft";
  const view = render(<div style={{ width: 700 }}><InputArea /></div>);
  const composer = view.getByDisplayValue("A retained draft");
  fireEvent.click(view.getByTestId("per-send-prefill-chip"));
  expect(view.getByTestId("per-send-prefill-chip").getAttribute("aria-expanded")).toBe("true");

  view.rerender(<div style={{ width: 320 }}><InputArea /></div>);

  expect(view.getByDisplayValue("A retained draft")).toBe(composer);
  expect(view.getByTestId("per-send-prefill-chip").getAttribute("aria-expanded")).toBe("true");
  expect(view.getByRole("button", { name: "send_unavailable" })).toBeDefined();
});

describe("InputArea — per-send prefill chip + bubble (LS-8)", () => {
  it("renders the labeled chip and keeps the sandwich order: chat line → bubble → chip row", () => {
    const view = render(<InputArea />);
    const q = within(view.baseElement);

    const chip = q.getByTestId("per-send-prefill-chip");
    // Chip is icon + LABEL, not a bare icon (owner correction 2026-09-09).
    expect(within(chip).getByText("per_send_prefill_chip_label")).toBeTruthy();

    const bubble = q.getByTestId("per-send-prefill-bubble");
    const chatLine = q.getAllByPlaceholderText("placeholder")[0] as HTMLElement;
    expect(chatLine).toBeTruthy();

    // DOM order pin: chat line precedes the bubble, the bubble precedes the
    // chip row — the bubble sits directly above the chip button.
    expect(chatLine.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bubble.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("opens the in-frame bubble on chip click, closes on ✕, keeps the armed dot once text is queued", async () => {
    const view = render(<InputArea />);
    const q = within(view.baseElement);

    const chip = q.getByTestId("per-send-prefill-chip");
    expect(chip.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(chip);
    expect(chip.getAttribute("aria-expanded")).toBe("true");

    // Typing into the bubble queues the one-shot prefill in the REAL store.
    const input = q.getByTestId("per-send-prefill-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Sure, " } });
    expect(usePerSendPrefillStore.getState().value).toBe("Sure, ");

    // Armed dot is rendered on the chip while a value is queued.
    expect(chip.querySelector(".bg-accent")).toBeTruthy();

    // ✕ closes the bubble WITHOUT clearing the queued value.
    fireEvent.click(q.getByLabelText("close"));
    expect(chip.getAttribute("aria-expanded")).toBe("false");
    expect(usePerSendPrefillStore.getState().value).toBe("Sure, ");
  });

  it("renders no chip and no bubble when the provider has no prefill channel", () => {
    fakeData.perSendPrefillSupported = false;
    const view = render(<InputArea />);
    const q = within(view.baseElement);
    expect(q.queryByTestId("per-send-prefill-chip")).toBeNull();
    expect(q.queryByTestId("per-send-prefill-bubble")).toBeNull();
  });
});

describe('desktop image warning (CA-1h2)', () => {
  it('route none renders before overflow with wrapping chrome and does not disable Send', async () => {
    fakeData.draft = 'Hello';
    fakeData.canSend = true;
    fakeData.draftAttachments = [
      { id: 'image', assetId: 'image', type: 'image', name: 'a.png', mimeType: 'image/png', sizeBytes: 4 },
      { id: 'file', assetId: 'file', type: 'file', name: 'a.md', mimeType: 'text/markdown', sizeBytes: 12, tokenCount: 101 },
    ];
    fakeData.attachmentOverflow = estimateAttachmentOverflow({ totalUsed: 900, availableBudget: 1000, attachments: fakeData.draftAttachments });
    const fetchRoute = mock(async () => 'none' as const);
    function Harness() {
      fakeData.attachmentVisionWarning = useImageRouteWarning(fakeData.draftAttachments, 'rp-key', fetchRoute);
      return <InputArea />;
    }
    const view = render(<Harness />);
    const { waitFor } = await import('@testing-library/react');
    await waitFor(() => expect(view.getAllByRole('status')).toHaveLength(2));
    const warnings = view.getAllByRole('status');
    expect(warnings[0]?.textContent).toBe('attachment_vision_warning');
    expect(warnings[0]?.className).toBe(warnings[1]?.className ?? 'missing overflow warning');
    expect(warnings[0]?.querySelector('.truncate')).toBeNull();
    expect(warnings[0]?.querySelector('.whitespace-normal')).not.toBeNull();
    const send = view.getByRole('button', { name: 'send_unavailable' }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expect(fakeData.chat.handleSend).toHaveBeenCalledTimes(1);
  });
});

/** ZH-22: the chat composer forwards its send/cancel keydown through
 *  AutoTextarea — a composing Enter is the IME's confirmation of the text
 *  being typed, not the user's send. It must reach nothing (no
 *  preventDefault, no handleSend), while the same key after the composition
 *  ends still sends. Pinned here through the composer itself, so the guard
 *  cannot drift out of the primitive without this going red. */
describe('InputArea — composing Enter (ZH-22)', () => {
  it('a composing Enter sends nothing; the same Enter after the composition sends', () => {
    // Only the composer surface: drop the prefill bubble so the chat line is
    // the one field under test.
    fakeData.perSendPrefillSupported = false;
    fakeData.draft = 'Still typing';
    fakeData.canSend = true;
    const view = render(<InputArea />);
    const composer = view.getByPlaceholderText('placeholder') as HTMLTextAreaElement;
    // Both composition shapes: the isComposing flag, and Safari's keyCode-229
    // placeholder for the real key.
    fireEvent.keyDown(composer, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(composer, { key: 'Enter', keyCode: 229 });
    expect(fakeData.chat.handleSend).not.toHaveBeenCalled();
    // The same key once the composition has ended.
    fireEvent.keyDown(composer, { key: 'Enter' });
    expect(fakeData.chat.handleSend).toHaveBeenCalledTimes(1);
  });
});
