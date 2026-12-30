/**
 * CS-22 — CoauthorInputArea render (smoke) test.
 *
 * Pins the surface's PRESENCE contract vs. the RP InputArea: the quick module
 * switch + tool-filtered favorites pill render, and the RP-only affordances
 * (persona switch, AI-impersonation pill, prompt-preset switcher) are ABSENT.
 * CA-3b adds the shared image/text attachment path.
 *
 * The two BEHAVIOURAL contracts — "selecting a module calls the action" and
 * "only tool-capable favorites are offered" — live in use-coauthor-input-area.test.ts,
 * pinned at the hook level (useModuleSwitch.handleSelect + decorated favorites).
 * They were formerly driven here through the Select UI, but Radix Select.Content
 * does not mount under happy-dom (no layout → Presence/Portal never appears; the
 * same limitation for which shared/DropdownSelect.test is `.skip`'d). The Select
 * is plumbing; the contracts belong to the data hook, so that is where they are
 * pinned now. See overlay-primitive-audit.md execution log.
 *
 * Mocking follows CoauthorTopBar.test / CoauthorModuleModal.test: capture real
 * modules first, spread `...real` in every factory (mock.module is
 * process-global — AGENTS.md gotcha). The data stores (chat-store,
 * provider-store, snapshot-store) are left REAL and seeded via `setState`
 * (same pattern CoauthorModuleModal.test uses) instead of being replaced —
 * replacing `useChatStore` breaks `useIsSending`, which reads nested state the
 * a mock would have to re-implement wholesale. `use-mobile` is NOT mocked
 * (collides with VibeMdView.test process-globally; happy-dom's desktop viewport
 * already yields useIsMobile()=false, exercising the desktop branch).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";
import { wireCharacter, wireChat, wireProviderProfile, wireUiSettings } from "../../../test/wire-fixtures.js";
import { brandId, type Attachment, type MessageId, type ChatId, type ChatBranchId, type CharacterId } from "@vibe-tavern/domain";
import type { AppMessage } from "../../api/types.js";
import type { DetachedWindowAPI } from "happy-dom";

useDomEnv();

let act: typeof import("@testing-library/react").act;
let render: typeof import("@testing-library/react").render;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let waitFor: typeof import("@testing-library/react").waitFor;
let cleanup: typeof import("@testing-library/react").cleanup;
import type { CoauthorModule, ProviderOAuthStatus } from "@vibe-tavern/api-contracts";
import { useChatStore } from "../../stores/chat-store.js";
import { useProviderStore } from "../../stores/provider-store.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";
import { useBootstrapStore } from "../../stores/api-actions/bootstrap-actions.js";
const providerApi = await import("../../api/provider-api.js");
const assets = await import("../../api/asset-api.js");
const imageRoutes = await import("../../api/image-route-api.js");
const voiceMap = await import("../../lib/tts/voice-map-data.js");
const { toast } = await import("sonner");
const { default: userEvent } = await import("@testing-library/user-event");

// CA-3b T2: real composer/hook/upload validation/preview/store and sent-message
// chain. Upload is the external adapter seam. Restore all state and spies;
// no paths, sleeps, real i18n init, network or DB setup in the added cases.
const initial = { chat: useChatStore.getState(), provider: useProviderStore.getState(), snapshot: useSnapshotStore.getState(), data: useProviderDataStore.getState(), bootstrap: useBootstrapStore.getState() };
const spies: Array<{ mockRestore(): void }> = [];
const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const initialWidth = window.innerWidth;
function restore() {
  cleanup?.();
  for (const spy of spies.splice(0)) spy.mockRestore();
  browser.happyDOM.setWindowSize({ width: initialWidth });
  useChatStore.setState(initial.chat, true);
  useProviderStore.setState(initial.provider, true);
  useSnapshotStore.setState(initial.snapshot, true);
  useProviderDataStore.setState(initial.data, true);
  useBootstrapStore.setState(initial.bootstrap, true);
}
beforeEach(restore);
afterEach(restore);
afterAll(restore);

// Capture the real modules before registering the process-global mock.module
// factories.

const handleSelectFavoriteProviderModel = mock(async (_profileId: string, _modelId: string) => undefined);
const handleSend = mock(async () => undefined);
const handleCancelGeneration = mock();
const realProviderProfiles = await import("../../hooks/use-provider-profiles.js");
const realChatController = await import("../../hooks/use-chat-controller.js");
const realTooltip = await import("../shared/Tooltip.js");
const realChatActions = await import("../../stores/api-actions/chat-actions.js");

// House i18n pattern via the shared co-load seam: this suite pins raw keys
// (identity echo), so it registers an IDENTITY spec — without its own
// registration a hand-bundled run would inherit a sibling's interpolating
// spec (e.g. per-send-prefill's attachments_overflow_warning, which this
// suite's own pin echoes as the raw key).
installI18nContextSeam();

// Provider profiles: one active profile with two favorites — one tool-capable,
// one not. The tool-only filtering is what the test pins.
mock.module("../../hooks/use-provider-profiles.js", () => ({
		...realProviderProfiles,
		useProviderProfiles: () => ({
			activeProviderProfile: { id: "p1", name: "OpenAI Pro", defaultModel: "gpt-4o" },
			providerProfiles: [],
			favoriteModelsByProfile: {
				p1: [
					{ modelId: "gpt-4o", label: "GPT-4o", contextLength: 128000 },
					{ modelId: "gpt-3.5", label: "GPT-3.5 (no tools)", contextLength: 16000 },
				],
			},
			handleSelectFavoriteProviderModel,
		}),
}));

// useToolCapableModels is NOT mocked — it is exercised for real against a
// seeded provider-data-store cache (see seedStores). Mocking the hook leaks
// process-globally and clobbers useToolCapableModels.test.ts (AGENTS.md
// mock.module gotcha); driving it through its real cache path tests the
// component + hook integration AND keeps the suite leak-free.

// Send/cancel: the co-author box reuses the chat pipeline, but we don't want a
// real send here — stub the two methods the component calls.
mock.module("../../hooks/use-chat-controller.js", () => ({
		...realChatController,
		useChatController: () => ({
			handleSend,
			handleCancelGeneration,
		}),
}));

// CustomTooltip (Radix) needs a TooltipProvider ancestor the isolated render
// lacks; passthrough keeps the box's children under test. Same pattern as
// CoauthorTopBar.test.
mock.module("../shared/Tooltip.js", () => ({
		...realTooltip,
		CustomTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

// Chat-actions: only the two the module switch calls are needed. List returns
// two seed modules so the switch dropdown has rows to render + select.
const MODULES: CoauthorModule[] = [
	{ id: "default", name: "Default Co-Author", description: "", basePrompt: "p", openingMessage: "", skillIds: [], toolSet: {}, maxSteps: 5, isBuiltIn: true },
	{ id: "profile-editor", name: "Profile Editor", description: "", basePrompt: "p", openingMessage: "", skillIds: [], toolSet: {}, maxSteps: 3, isBuiltIn: true },
];
// Keep the bindings above the later mock.module registration. MODULES is
// declared above so TS sees it before this destructure.
const listCoauthorModulesAction = mock(() => Promise.resolve(MODULES));
const setCoauthorModuleAction = mock(async (_chatId: string, _moduleId: string | null) => undefined);
mock.module("../../stores/api-actions/chat-actions.js", () => ({
	...realChatActions,
	listCoauthorModulesAction,
	setCoauthorModuleAction,
}));

let CoauthorInputArea: typeof import("./CoauthorInputArea.js").CoauthorInputArea;
beforeAll(async () => {
	({ act, render, fireEvent, waitFor, cleanup } = await import("@testing-library/react"));
	({ CoauthorInputArea } = await import("./CoauthorInputArea.js"));
});

/** Seed the real stores so the box sees a connected provider + an active chat.
 * The provider-data-store cache carries the two test models (gpt-4o tool-capable,
 * gpt-3.5 not) so the REAL useToolCapableModels hook filters without a fetch. */
function seedStores() {
	useChatStore.setState({ activeChatId: brandId<ChatId>("chat1"), draft: "" });
	useProviderStore.setState({
		connection: { ...useProviderStore.getState().connection, status: "connected", model: "gpt-4o" },
	});
	useSnapshotStore.setState({
		activeChat: wireChat({ id: brandId<ChatId>("chat1"), characterId: brandId<CharacterId>("char1"), mode: "coauthor" }),
	});
	// Cache two models on profile p1: gpt-4o advertises tools, gpt-3.5 does not.
	// The hook reads profile.cachedModels.models and keeps only tool-capable ones.
	useProviderDataStore.setState({
		profiles: [
			wireProviderProfile({
				id: "p1",
				cachedModels: {
					models: [
						{ id: "gpt-4o", label: "GPT-4o", contextLength: 128000, capabilities: { tools: true } },
						{ id: "gpt-3.5", label: "GPT-3.5 (no tools)", contextLength: 16000, capabilities: { tools: false } },
					],
					cachedAt: "2026-01-01",
				},
			}),
		],
	});
}

describe("CoauthorInputArea", () => {

	beforeEach(() => {
		listCoauthorModulesAction.mockReturnValue(Promise.resolve(MODULES));
		setCoauthorModuleAction.mockClear();
		seedStores();
	});

	it("renders the quick module switch + favorites pill, not the RP affordances", async () => {
		const { getByTestId, queryByText, getByRole } = render(<CoauthorInputArea />);
		// Module switch + favorites pill present.
		expect(getByTestId("coauthor-module-switch")).toBeDefined();
		expect(getByTestId("coauthor-favorites-pill")).toBeDefined();
		// RP-only affordances absent: persona switch, AI impersonation, preset.
		expect(queryByText("speak_as")).toBeNull();
		expect(queryByText("multi_persona_tooltip")).toBeNull();
		expect(queryByText("topbar_prompt_preset")).toBeNull();
		// Behavior change: no clip -> shared clip; owner 2026-09-30 Co-Author attachments.
		expect(getByRole("button", { name: "attach_image" })).toBeDefined();
		// useModuleSwitch fires an async module-list load on mount; drain its
		// trailing setModules/setLoading so they don't warn about a state update
		// outside act(). One macrotask flushes the whole .then/.finally chain.
		await act(async () => { await new Promise((r) => setTimeout(r)); });
	});

	it("fails closed with a choose-model prompt and disabled model picker when no Co-Author binding exists", async () => {
		const { getByTestId } = render(<CoauthorInputArea />);
		expect((getByTestId("coauthor-favorites-pill") as HTMLButtonElement).disabled).toBe(true);
		expect((getByTestId("coauthor-send-btn") as HTMLButtonElement).disabled).toBe(true);
		expect((getByTestId("coauthor-input-textarea") as HTMLTextAreaElement).placeholder).toBe("coauthor.input.choose_model");
		await act(async () => { await new Promise((resolve) => setTimeout(resolve)); });
	});
});

for (const width of [1280, 320]) {
  it(`keeps the Co-Author draft and model control without a plan status row at width ${width}`, async () => {
    seedReady();
    browser.happyDOM.setWindowSize({ width });
    const rp = wireProviderProfile({ id: "rp_plan", isActive: true, defaultModel: "rp-model", authorization: {
      authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: "rp_account" }, displayLabel: "RP account", email: null, readiness: "ready",
    } });
    const author = wireProviderProfile({ id: "p1", defaultModel: "author-model", authorization: {
      authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: "author_account" }, displayLabel: "Author account", email: null, readiness: "ready",
    } });
    const status: ProviderOAuthStatus = {
      localAdmin: true, capabilities: { directSignIn: true, localHelper: true, headlessPairing: false }, accounts: [
        { accountId: "rp_account", displayLabel: "RP account", email: null, readiness: "ready", backgroundConsent: false, welcomeAcknowledged: true },
        { accountId: "author_account", displayLabel: "Author account", email: null, readiness: "ready", backgroundConsent: false, welcomeAcknowledged: true },
      ], links: [],
    };
    useProviderDataStore.setState({ profiles: [rp, author], oauthStatus: status });
    const read = spyOn(providerApi, "getProviderOAuthStatus").mockResolvedValue(status);
    spies.push(read);
    const view = render(<CoauthorInputArea />);
    await view.findByText("Default Co-Author");
    expect(view.queryByText("provider_plan_using")).toBeNull();
    expect(view.queryByRole("link", { name: "provider_plan_manage_usage" })).toBeNull();
    fireEvent.change(view.getByTestId("coauthor-input-textarea"), { target: { value: "Kept draft" } });
    act(() => useProviderDataStore.getState().setOAuthStatus({
      ...status, accounts: status.accounts.map((account) => account.accountId === "author_account" ? { ...account, readiness: "needs_sign_in" } : account),
    }));
    expect(view.queryByText("provider_plan_needs_sign_in")).toBeNull();
    act(() => useProviderDataStore.getState().setProfiles([rp, {
      ...author, authorization: { authKind: "api_key" }, cachedModels: { cachedAt: "2026-01-01T00:00:00.000Z", models: [{ id: "author-model", label: "Author model" }] },
    }]));
    expect(view.queryByRole("link", { name: "provider_plan_manage_usage" })).toBeNull();
    expect(view.getByTestId("coauthor-favorites-pill").hasAttribute("disabled")).toBe(false);
    expect(view.getByDisplayValue("Kept draft")).toBeDefined();
    expect(handleSend).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
}

const textFile: Attachment = { id: "file", assetId: "asset-file", name: "notes.md", type: "file", mimeType: "text/markdown", sizeBytes: 12, tokenCount: 42 };
function seedReady() {
  seedStores();
  useBootstrapStore.setState({ data: {
    initialChatId: null, snapshot: null, isFirstRun: false, allCharacters: [], promptPresets: [], agentKindSettings: {}, isArmServer: false,
    uiSettings: { ...wireUiSettings(), coauthorProviderId: "p1" },
  } });
  useProviderDataStore.setState({
    profiles: [{ ...wireProviderProfile(), id: "p1", defaultModel: "gpt-4o", cachedModels: { cachedAt: "0", models: [{ id: "gpt-4o", label: "GPT-4o", contextLength: 128000, capabilities: { tools: true } }] } }],
    coauthorFavoritesByProfile: { p1: [] },
    coauthorSettingsByProfile: { p1: { providerProfileId: "p1", modelName: "gpt-4o", settings: { contextBudget: 6000, maxTokens: 1000 }, createdAt: "0", updatedAt: "0" } },
  });
  handleSend.mockClear();
}
function pasted(files: File[]) {
  return { clipboardData: { items: files.map((file) => ({ kind: "file", getAsFile: () => file })) } };
}
async function composer() {
  const view = render(<CoauthorInputArea />);
  await waitFor(() => expect(listCoauthorModulesAction).toHaveBeenCalled());
  return view;
}

describe("CoauthorInputArea attachments (CA-3b)", () => {
  beforeEach(seedReady);

  it("paperclip opens the multiple picker, accepts only images/text and uses RP chrome before the counter", async () => {
    const view = await composer();
    const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const click = spyOn(input, "click");
    spies.push(click);
    const clip = view.getByRole("button", { name: "attach_image" });
    fireEvent.click(clip);
    expect(click).toHaveBeenCalledTimes(1);
    expect(input.multiple).toBe(true);
    expect(input.accept).toContain(".md");
    expect(input.accept).toContain("image/png");
    expect(input.accept).not.toMatch(/audio|video/);
    expect(clip.className).toBe("flex h-[26px] w-[26px] items-center justify-center rounded-md text-t3 transition-colors hover:bg-s2 hover:text-t1 disabled:opacity-45");
    expect(clip.parentElement?.firstElementChild).toBe(clip);
  });

  it("pasted image and markdown upload through the shared hook and render removable previews", async () => {
    const upload = spyOn(assets, "uploadAsset").mockResolvedValueOnce({ assetId: "image", url: "image" }).mockResolvedValueOnce({ assetId: "file", url: "file", tokenCount: 42 });
    spies.push(upload);
    const view = await composer();
    fireEvent.paste(view.getByTestId("coauthor-input-textarea"), pasted([new File(["png"], "capture.png", { type: "image/png" }), new File(["notes"], "notes.md", { type: "" })]));
    await waitFor(() => expect(useChatStore.getState().draftAttachments).toHaveLength(2));
    expect(upload).toHaveBeenCalledTimes(2);
    expect(view.getByAltText("capture.png")).toBeDefined();
    expect(view.getByText("notes.md")).toBeDefined();
    expect(useChatStore.getState().draftAttachments[1]).toMatchObject({ type: "file", mimeType: "text/markdown", tokenCount: 42 });
    fireEvent.click(view.getByTestId("file-attachment-chip").querySelector("button")!);
    expect(useChatStore.getState().draftAttachments).toHaveLength(1);
  });

  it("desktop drag overlay and multi-file drop use the common handlers", async () => {
    const upload = spyOn(assets, "uploadAsset").mockResolvedValue({ assetId: "file", url: "file", tokenCount: 42 });
    spies.push(upload);
    const view = await composer();
    const container = view.container.firstElementChild!;
    fireEvent.dragOver(container, { dataTransfer: { types: ["Files"] } });
    expect(view.getByText("drop_image_here")).toBeDefined();
    fireEvent.drop(container, { dataTransfer: { files: [new File(["md"], "a.md"), new File(["json"], "b.json")] } });
    await waitFor(() => expect(useChatStore.getState().draftAttachments).toHaveLength(2));
    expect(view.queryByText("drop_image_here")).toBeNull();
    expect(view.getAllByTestId("file-attachment-chip")).toHaveLength(2);
  });

  it("audio and video picked or dropped are refused before upload", async () => {
    const upload = spyOn(assets, "uploadAsset");
    const error = spyOn(toast, "error").mockImplementation(() => "toast");
    spies.push(upload, error);
    const view = await composer();
    const input = view.container.querySelector('input[type="file"]')!;
    fireEvent.change(input, { target: { files: [new File(["voice"], "a.webm", { type: "audio/webm" })] } });
    fireEvent.drop(view.container.firstElementChild!, { dataTransfer: { files: [new File(["video"], "a.mp4", { type: "video/mp4" })] } });
    expect(error).toHaveBeenCalledWith("unsupported_attachment_format");
    expect(error).toHaveBeenCalledTimes(2);
    expect(upload).not.toHaveBeenCalled();
    expect(useChatStore.getState().draftAttachments).toEqual([]);
  });

  it("attachment-only draft enables send; the Co-Author budget warning never blocks it", async () => {
    const view = await composer();
    expect((view.getByTestId("coauthor-send-btn") as HTMLButtonElement).disabled).toBe(true);
    act(() => useChatStore.getState().addDraftAttachment({ ...textFile, tokenCount: 5001 }));
    expect(view.getByText("attachments_overflow_warning")).toBeDefined();
    expect((view.getByTestId("coauthor-send-btn") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(view.getByTestId("coauthor-send-btn"));
    expect(handleSend).toHaveBeenCalledTimes(1);
    act(() => useChatStore.getState().clearDraftAttachments());
    expect(view.queryByText("attachments_overflow_warning")).toBeNull();
  });

  it("picker attaches multiple files and the clip disables at the shared five-file limit", async () => {
    const upload = spyOn(assets, "uploadAsset").mockResolvedValue({ assetId: "file", url: "file", tokenCount: 42 });
    spies.push(upload);
    const view = await composer();
    fireEvent.change(view.container.querySelector('input[type="file"]')!, { target: { files: Array.from({ length: 5 }, (_, i) => new File(["md"], `${i}.md`)) } });
    await waitFor(() => expect(useChatStore.getState().draftAttachments).toHaveLength(5));
    expect((view.getByRole("button", { name: "attach_image" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("a sent Co-Author user file reaches the existing CA-2c chip and dropdown through CoauthorMessageBlock", async () => {
    spies.push(spyOn(voiceMap, "useVoiceMapData").mockReturnValue({ data: null, refresh: async () => {} }));
    const { CoauthorMessageBlock } = await import("./CoauthorMessageBlock.js");
    const message: AppMessage = {
      id: brandId<MessageId>("sent"), chatId: brandId<ChatId>("chat1"), branchId: brandId<ChatBranchId>("branch"),
      role: "user", authorType: "user", position: 0, content: "Read this", state: "complete", createdAt: "0", updatedAt: "0",
      tokenCount: 0, variants: [], selectedVariantIndex: null, modelId: null, sceneTracker: null, coauthorModuleId: null, coauthorSkillId: null, attachments: [textFile],
    };
    useSnapshotStore.setState({ character: wireCharacter(), messagesById: { sent: message } });
    const view = render(<CoauthorMessageBlock messageId="sent" index={0} isFirstAssistant={false} isLast prevRole={null} />);
    expect(view.getByTestId("file-attachment-chip")).toBeDefined();
    await userEvent.setup().click(view.getByRole("button", { name: "attachment_file_actions" }));
    await waitFor(() => expect(view.getByRole("menuitem", { name: "attachment_summarize" })).toBeDefined());
  });
});

describe('Co-Author desktop image warning (CA-1h3)', () => {
  beforeEach(seedReady);
  for (const route of ['none', 'describe'] as const) {
    it(`image route ${route}: shared warning=${route === 'none'}, attachment-only Send remains enabled`, async () => {
      const fetchRoute = spyOn(imageRoutes, 'fetchChatImageRoute').mockResolvedValue(route);
      spies.push(fetchRoute);
      const view = await composer();
      expect(fetchRoute).not.toHaveBeenCalled();
      await act(async () => useChatStore.getState().addDraftAttachment({ id: 'image', assetId: 'image', type: 'image', name: 'a.png', mimeType: 'image/png', sizeBytes: 4 }));
      expect(fetchRoute).toHaveBeenCalledWith('chat1');
      expect(Boolean(view.queryByText('attachment_vision_warning'))).toBe(route === 'none');
      expect((view.getByTestId('coauthor-send-btn') as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(view.getByTestId('coauthor-send-btn'));
      expect(handleSend).toHaveBeenCalledTimes(1);
    });
  }

  it('a Co-Author model switch refetches and clears the warning; vision precedes overflow', async () => {
    const fetchRoute = spyOn(imageRoutes, 'fetchChatImageRoute').mockResolvedValue('none');
    spies.push(fetchRoute);
    const view = await composer();
    await act(async () => {
      useChatStore.getState().addDraftAttachment({ id: 'image', assetId: 'image', type: 'image', name: 'a.png', mimeType: 'image/png', sizeBytes: 4 });
      useChatStore.getState().addDraftAttachment({ ...textFile, tokenCount: 5001 });
    });
    expect(view.getAllByRole('status').map((warning) => warning.textContent)).toEqual(['attachment_vision_warning', 'attachments_overflow_warning']);
    fetchRoute.mockResolvedValue('describe');
    await act(async () => useProviderDataStore.setState((state) => ({ coauthorSettingsByProfile: {
      ...state.coauthorSettingsByProfile,
      p1: { ...state.coauthorSettingsByProfile.p1!, modelName: 'another-model' },
    } })));
    expect(fetchRoute).toHaveBeenCalledTimes(2);
    expect(view.queryByText('attachment_vision_warning')).toBeNull();
  });
});

/** ZH-22: the Co-Author box forwards its send keydown through AutoTextarea —
 *  a composing Enter is the IME's confirmation of the text being typed, not
 *  the user's send. It must reach nothing (no preventDefault, no send), while
 *  the same key after the composition ends still sends. Pinned here through
 *  the composer itself, so the guard cannot drift out of the primitive
 *  without this going red. */
describe('CoauthorInputArea — composing Enter (ZH-22)', () => {
	beforeEach(seedReady);

	it('a composing Enter sends nothing; the same Enter after the composition sends', async () => {
		const view = await composer();
		const ta = view.getByTestId('coauthor-input-textarea') as HTMLTextAreaElement;
		// A non-empty draft makes canSend true (use-coauthor-input-area:62).
		fireEvent.change(ta, { target: { value: 'Still typing' } });
		// Both composition shapes: the isComposing flag, and Safari's
		// keyCode-229 placeholder for the real key.
		fireEvent.keyDown(ta, { key: 'Enter', isComposing: true });
		fireEvent.keyDown(ta, { key: 'Enter', keyCode: 229 });
		expect(handleSend).not.toHaveBeenCalled();
		// The same key once the composition has ended.
		fireEvent.keyDown(ta, { key: 'Enter' });
		expect(handleSend).toHaveBeenCalledTimes(1);
	});
});
