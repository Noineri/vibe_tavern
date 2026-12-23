/**
 * The refused lore draft is named in the user's language (owner decision
 * 2026-12-23): a 422 `lore_draft_conflict` Apply answer renders the refusal
 * sentence through the form's failed-Apply toast — with the conflict list
 * built from THE review's labels object — and applies nothing (the turn stays
 * pending, the card is untouched); the mid-apply shape (`cardUpdated: true`)
 * renders the other sentence; a plain failure keeps the shared mapping's
 * message, exactly as before.
 *
 * NEW file: the parent `CoauthorCharacterForm.test.tsx` is past the 800-line
 * cap (the size gate is a ratchet — new cases go beside it, never into it).
 * Harness cloned from that file: dom-env, the i18n context seam (the two
 * refusal keys interpolate from the bundled EN table; every other key echoes
 * raw), the fetch seam (Apply intercepted at the HTTP boundary, never via a
 * chat-api mock.module), the toast spied by mutation (no sonner mock.module).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, type Mock } from "bun:test";
import { wireCharacter, wireChat } from "../../../test/wire-fixtures.js";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";
import {
	clearCoauthorEditorSnapshotStateForTests,
	restoreCoauthorEditorSnapshotStateForTests,
	snapshotCoauthorEditorSnapshotStateForTests,
} from "../../lib/coauthor-editor-snapshot.js";

useDomEnv();
const { fireEvent, render: renderReact, waitFor } = await import("@testing-library/react");
import type { AppCharacter } from "../../api/types.js";
import type { CoauthorToolActivity } from "../../stores/coauthor-turn-store.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { useCoauthorTurnStore } from "../../stores/coauthor-turn-store.js";
import { buildCoauthorReviewEnvelope } from "@vibe-tavern/api-contracts";
import { brandId, type ChatId } from "@vibe-tavern/domain";
import { toast } from "sonner";

// The two refusal sentences interpolate from the bundled EN table (the list
// must be visible in the toast); every other key echoes raw — the house
// copy-edit-proof pattern.
installI18nContextSeam({
	interpolateKeys: ["coauthor.review.apply_conflict", "coauthor.review.apply_conflict_card"],
});

const handleSaveCharacter = mock(async () => undefined);
const realCharacterController = await import("../../hooks/use-character-controller.js");
const realTooltip = await import("../shared/Tooltip.js");
const realLorebookApi = await import("../../api/lorebook-api.js");
const realPersonaApi = await import("../../api/persona-api.js");
const realScriptApi = await import("../../api/script-api.js");
const realCharacterApi = await import("../../api/character-api.js");
const realRegexApi = await import("../../api/regex-api.js");
const realChatStore = await import("../../stores/chat-store.js");
const realCharacterTrackerTemplate = await import("../../hooks/use-character-tracker-template.js");
const refetchTrackerTemplateMock = mock(async () => undefined);

// Same stub set as the parent file: the form renders without hitting the
// network; reals are spread first so every other export stays intact.
mock.module("../../hooks/use-character-controller.js", () => ({
	...realCharacterController,
	useCharacterController: () => ({ handleSaveCharacter, isSavingCharacter: false }),
}));
mock.module("../../api/lorebook-api.js", () => ({
	...realLorebookApi,
	listAllLorebooks: () => Promise.resolve([]),
	getLorebookLinks: () => Promise.resolve([]),
	setLorebookLinks: () => Promise.resolve([]),
}));
mock.module("../../api/character-api.js", () => ({
	...realCharacterApi,
	listCharacterLorebooks: () => Promise.resolve([]),
	listCharacterScripts: () => Promise.resolve([]),
}));
mock.module("../../api/persona-api.js", () => ({
	...realPersonaApi,
	listPersonas: () => Promise.resolve([]),
	listPersonaLorebooks: () => Promise.resolve([]),
	listPersonaScripts: () => Promise.resolve([]),
}));
mock.module("../../api/script-api.js", () => ({
	...realScriptApi,
	listAllScripts: () => Promise.resolve([]),
	getScriptLinks: () => Promise.resolve([]),
	setScriptLinks: () => Promise.resolve([]),
}));
mock.module("../../api/regex-api.js", () => ({
	...realRegexApi,
	listAllRegexPresets: () => Promise.resolve([]),
	getRegexLinks: () => Promise.resolve([]),
	setRegexLinks: () => Promise.resolve([]),
}));
mock.module("../../hooks/use-character-tracker-template.js", () => ({
	...realCharacterTrackerTemplate,
	useCharacterTrackerTemplate: () => ({
		template: null,
		loading: false,
		error: null,
		save: mock(),
		clear: mock(),
		refetch: refetchTrackerTemplateMock,
	}),
}));

let __isSending = false;
mock.module("../../stores/chat-store.js", () => ({
	...realChatStore,
	useIsSending: () => __isSending,
}));

let CoauthorCharacterForm: typeof import("./CoauthorCharacterForm.js").CoauthorCharacterForm;
beforeAll(async () => {
	({ CoauthorCharacterForm } = await import("./CoauthorCharacterForm.js"));
});

const TEST_CHAT = "chat_conflict";

/** Keep each case's original Apply/send HTTP boundary intact while supplying
 *  the review protocol (the parent file's render wrapper). */
function render(ui: React.ReactNode, options?: Parameters<typeof renderReact>[1]) {
	const transport = globalThis.fetch;
	globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input), method = init?.method ?? "GET";
		if (url.endsWith("/api/agent-runs")) return Response.json([]);
		if (url.includes("/coauthor/review")) {
			if (method === "DELETE") return Response.json({ ok: true });
			const chatId = url.match(/\/chats\/([^/]+)\/coauthor\/review/)?.[1] ?? "";
			return Response.json(buildCoauthorReviewEnvelope(useCoauthorTurnStore.getState().getActivities(chatId)));
		}
		return transport(input, init);
	}, { preconnect: transport.preconnect });
	return renderReact(ui, { wrapper: realTooltip.TooltipProvider, ...options });
}

function makeCharacter(over: Partial<AppCharacter> = {}): AppCharacter {
	return {
		...wireCharacter(),
		id: "char_conflict",
		name: "Kira",
		description: "A reserved arachnid weaver.",
		scenario: "A forest cave.",
		systemPrompt: "",
		subtitle: "",
		firstMessage: "Welcome to my web, little fly.",
		mesExample: "{{char}}: *tilts head*",
		mesExampleMode: "always",
		mesExampleDepth: 4,
		alternateGreetings: [],
		postHistoryInstructions: null,
		creatorNotes: null,
		depthPrompt: null,
		depthPromptDepth: null,
		depthPromptRole: null,
		tags: [],
		avatarAssetId: null,
		avatarFullAssetId: null,
		avatarCropJson: null,
		avatarExt: null,
		avatarFullExt: null,
		personalitySummary: null,
		includeGalleryInPrompt: false,
		includeAvatarInPrompt: false,
		avatarDescription: null,
		updatedAt: "2026-06-30T00:00:00Z",
		...over,
	};
}

/** Seed the snapshot with a character + an active co-author chat (for chatId). */
function seedReviewing(): AppCharacter {
	const character = makeCharacter();
	useSnapshotStore.setState({ character, activeChat: wireChat({ id: brandId<ChatId>(TEST_CHAT), mode: "coauthor" }) });
	return character;
}

function makeLoreActivity(): CoauthorToolActivity {
	return {
		toolCallId: "l1",
		toolName: "create_lore_entry",
		status: "done",
		summary: "Drafted lore.",
		loreBundle: {
			lorebooks: [
				{ id: "lb1", name: "World Lore", description: "", scopeType: "global", enabled: true },
			],
			entries: [
				{ id: "e1", lorebookId: "lb1", title: "Eldoria", content: "c", keys: ["k"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
			],
		},
	};
}

describe("CoauthorCharacterForm — the refused lore draft (owner 2026-12-23)", () => {
	const realFetch = globalThis.fetch;
	const realToastError = toast.error;
	const originalSnapshotState = snapshotCoauthorEditorSnapshotStateForTests();
	const originalAppSnapshotState = useSnapshotStore.getState();
	const originalTurnState = useCoauthorTurnStore.getState();

	type FetchImplementation = (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => ReturnType<typeof fetch>;

	/** Install a typed fetch mock over the HTTP boundary (restored in afterEach). */
	function installFetchMock(fn: FetchImplementation): Mock<FetchImplementation> {
		const fetchMock = mock<FetchImplementation>(fn);
		globalThis.fetch = Object.assign(fetchMock, { preconnect: realFetch.preconnect });
		return fetchMock;
	}

	/** The typed refusal the field-by-field Apply answers with. */
	function conflictBody(cardUpdated: boolean): unknown {
		return {
			error: {
				message: "The lore draft was written against values that have changed since. Nothing was applied.",
				details: {
					code: "lore_draft_conflict",
					conflicts: [
						{ kind: "entry", id: "e1", title: "Eldoria", field: "content" },
						{ kind: "lorebook", id: "lb1", title: "World Lore", field: "scanDepth" },
					],
					cardUpdated,
				},
			},
		};
	}

	beforeEach(() => {
		clearCoauthorEditorSnapshotStateForTests();
		globalThis.fetch = realFetch;
		toast.error = realToastError;
	});

	afterEach(() => {
		clearCoauthorEditorSnapshotStateForTests();
		__isSending = false;
		globalThis.fetch = realFetch;
		toast.error = realToastError;
		useSnapshotStore.getState().clear();
		useCoauthorTurnStore.setState({ turnsByChat: {} });
	});

	afterAll(() => {
		restoreCoauthorEditorSnapshotStateForTests(originalSnapshotState);
		useSnapshotStore.setState(originalAppSnapshotState, true);
		useCoauthorTurnStore.setState(originalTurnState, true);
		globalThis.fetch = realFetch;
		toast.error = realToastError;
	});

	it("a refused apply shows the conflict sentence with the list, and nothing is applied after it", async () => {
		__isSending = false;
		const character = seedReviewing();
		useCoauthorTurnStore.getState().upsertActivity(TEST_CHAT, makeLoreActivity());

		const errorSpy = mock<typeof toast.error>(() => 0);
		toast.error = errorSpy;
		const applyCalls: string[] = [];
		installFetchMock(async (_input, init) => {
			applyCalls.push(String(init?.body ?? ""));
			return new Response(JSON.stringify(conflictBody(false)), { status: 422, headers: { "Content-Type": "application/json" } });
		});

		const { getByText, queryByText } = render(<CoauthorCharacterForm />);
		expect(getByText("coauthor.review.apply")).toBeTruthy();

		fireEvent.click(getByText("coauthor.review.apply"));

		await waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1));
		const message = String((errorSpy.mock.calls[0] ?? [])[0] ?? "");
		// The refusal sentence, in the user's language, with the way forward.
		expect(message).toContain("The lore draft was written against values that have changed since");
		expect(message).toContain("Nothing was applied");
		expect(message).toContain("deselect them here and apply the rest");
		expect(message).toContain("Changed:");
		// The list reads THE review's labels object: the lorebook's setting
		// shows the labels' value under the seam's raw-key echo
		// ("lore_scan_depth" — the raw field name would read "scanDepth"), and
		// the entry names its content field with the review's word
		// ("lore_entry_content" — the raw field name would read "content").
		expect(message).toContain("Eldoria: lore_entry_content");
		expect(message).toContain("«World Lore»: lore_scan_depth");
		// Nothing applied: the Apply RPC fired exactly once (no retry), the
		// turn's proposal is still pending, the review is still up, the card
		// is untouched.
		expect(applyCalls).toHaveLength(1);
		expect(useCoauthorTurnStore.getState().getActivities(TEST_CHAT)).toHaveLength(1);
		expect(queryByText("coauthor.review.apply")).not.toBeNull();
		expect(useSnapshotStore.getState().character?.description).toBe(character.description);
	});

	it("cardUpdated: true shows the mid-apply sentence", async () => {
		__isSending = false;
		seedReviewing();
		useCoauthorTurnStore.getState().upsertActivity(TEST_CHAT, makeLoreActivity());

		const errorSpy = mock<typeof toast.error>(() => 0);
		toast.error = errorSpy;
		installFetchMock(async () => new Response(JSON.stringify(conflictBody(true)), { status: 422, headers: { "Content-Type": "application/json" } }));

		const { getByText } = render(<CoauthorCharacterForm />);
		fireEvent.click(getByText("coauthor.review.apply"));

		await waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1));
		const message = String((errorSpy.mock.calls[0] ?? [])[0] ?? "");
		expect(message).toContain("The card was updated, the lore was not");
		expect(message).toContain("Changed:");
		expect(message).toContain("Eldoria: lore_entry_content");
	});

	it("a plain failure shows what it showed before (the shared mapping's message)", async () => {
		__isSending = false;
		seedReviewing();
		useCoauthorTurnStore.getState().upsertActivity(TEST_CHAT, makeLoreActivity());

		const errorSpy = mock<typeof toast.error>(() => 0);
		toast.error = errorSpy;
		installFetchMock(async () => new Response(JSON.stringify({ error: "Boom" }), { status: 500, headers: { "Content-Type": "application/json" } }));

		const { getByText } = render(<CoauthorCharacterForm />);
		fireEvent.click(getByText("coauthor.review.apply"));

		await waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1));
		expect(String((errorSpy.mock.calls[0] ?? [])[0] ?? "")).toBe("Boom");
		// And the review is still up (the failure did not consume it).
		expect(useCoauthorTurnStore.getState().getActivities(TEST_CHAT)).toHaveLength(1);
	});
});
