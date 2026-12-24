/**
 * CoauthorCharacterForm — the refused CARD proposal (field-baseline Apply,
 * owner decision 2026-12-23). A NEW file beside `CoauthorCharacterForm.test.tsx`
 * (past the 800-line cap, never grown): the harness clones that file's seams
 * (dom-env, the shared i18n-context seam in interpolateKeys mode, the
 * controller/chat-store/API stubs) so the pins read the REAL English sentence
 * and the REAL field words the catch renders.
 *
 * Pins, in order:
 *  - a 422 `card_draft_conflict` Apply refusal toasts `coauthor.review.apply_card_conflict`
 *    with the conflicting card fields named in the user's language (the first
 *    message and an indexed alternate greeting included);
 *  - the wire carries the turn's `cardBaseline` — the store → aggregate →
 *    form → `chat-api.ts` path hands the digests back to the server;
 *  - a non-conflict Apply failure keeps the shared mapping's message (the
 *    card branch never swallows the catch's else).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, jest, mock, type Mock } from "bun:test";
import { wireCharacter, wireChat, wireUiSettings } from "../../../test/wire-fixtures.js";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";

useDomEnv();
const { fireEvent, render: renderReact, waitFor } = await import("@testing-library/react");
import type { AppCharacter } from "../../api/types.js";
import type { CoauthorToolActivity } from "../../stores/coauthor-turn-store.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { useBootstrapStore } from "../../stores/api-actions/bootstrap-actions.js";
import { useCoauthorTurnStore } from "../../stores/coauthor-turn-store.js";
import { brandId, type ChatId } from "@vibe-tavern/domain";
import { toast } from "sonner";

// The REAL sentence + the REAL field words: the seam reads the bundled EN
// templates for exactly these keys (single-brace params interpolated) and
// echoes every other key verbatim.
installI18nContextSeam({
  interpolateKeys: [
    "coauthor.review.apply_card_conflict",
    "coauthor.review.field_personality",
    "coauthor.review.field_creator",
    "coauthor.review.field_character_version",
    "coauthor.review.field_examples_mode",
    "coauthor.review.field_examples_depth",
    "char_name_label",
    "scenario",
    "char_mes_example_label",
    "first_message_label",
    "coauthor_tool_op_greeting_alt",
    "char_tags_label",
    "creator_notes_label",
    "coauthor_tool_tracker_template",
  ],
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

// Same seams as CoauthorCharacterForm.test.tsx (spread-real first): the form
// renders without the network and without the real save path.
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
mock.module("../../hooks/use-character-tracker-template.js", () => ({
	...realCharacterTrackerTemplate,
	useCharacterTrackerTemplate: () => ({
		template: null,
		loading: false,
		error: null,
		save: mock(),
		clear: mock(),
		refetch: mock(async () => undefined),
	}),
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

let __isSending = false;
mock.module("../../stores/chat-store.js", () => ({
	...realChatStore,
	useIsSending: () => __isSending,
}));

let CoauthorCharacterForm: typeof import("./CoauthorCharacterForm.js").CoauthorCharacterForm;
beforeAll(async () => {
	({ CoauthorCharacterForm } = await import("./CoauthorCharacterForm.js"));
});

/** Render under the real app tooltip provider (CA-13 — the review surface
 *  mounts tooltips). */
function render(ui: React.ReactNode): ReturnType<typeof renderReact> {
	return renderReact(ui, { wrapper: realTooltip.TooltipProvider });
}

const TEST_CHAT = "chat_card_conflict";

function makeCharacter(over: Partial<AppCharacter> = {}): AppCharacter {
	return {
		...wireCharacter(),
		id: "char_test",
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

const CARD_BASELINE = {
	profile: { name: "digest-name", description: "digest-description", tags: "digest-tags" },
	greetings: ["digest-first", "digest-alt-1"],
	trackerTemplate: null,
};

/** A done profile proposal carrying the turn's card baseline. */
function makeProfileActivity(toolCallId: string, personality: string): CoauthorToolActivity {
	const proposed = [
		"---",
		"name: Kira",
		"tags: []",
		"---",
		"",
		"# PERSONALITY",
		personality,
		"",
		"# SCENARIO",
		"A forest cave.",
		"",
		"# EXAMPLES",
		"{{char}}: *tilts head*",
		"",
	].join("\n");
	return {
		toolCallId,
		toolName: "write_profile",
		status: "done",
		target: "profile",
		proposed,
		summary: "Made personality assertive.",
		cardBaseline: CARD_BASELINE,
	};
}

/** The refusal body the server answers on a card field changed on both sides. */
function cardConflictBody() {
	return {
		error: {
			message: "The card proposal was written against values that have changed since. Nothing was applied.",
			details: {
				code: "card_draft_conflict",
				conflicts: [{ field: "description" }, { field: "firstMessage" }, { field: "alternateGreetings", index: 2 }],
			},
		},
	};
}

describe("CoauthorCharacterForm — the refused card proposal", () => {
	const realFetch = globalThis.fetch;
	const realToastError = toast.error;
	const originalSnapshotState = useSnapshotStore.getState();
	const originalBootstrapState = useBootstrapStore.getState();
	const originalTurnState = useCoauthorTurnStore.getState();

	type FetchImplementation = (
		input: Parameters<typeof fetch>[0],
		init?: Parameters<typeof fetch>[1],
	) => ReturnType<typeof fetch>;
	function installFetchMock(fn: FetchImplementation): Mock<FetchImplementation> {
		const fetchMock = mock<FetchImplementation>(fn);
		globalThis.fetch = Object.assign(fetchMock, { preconnect: realFetch.preconnect });
		return fetchMock;
	}

	afterEach(() => {
		__isSending = false;
		globalThis.fetch = realFetch;
		toast.error = realToastError;
		useSnapshotStore.getState().clear();
		useBootstrapStore.setState({ data: null });
		useCoauthorTurnStore.setState({ turnsByChat: {} });
	});
	afterAll(() => {
		useSnapshotStore.setState(originalSnapshotState, true);
		useBootstrapStore.setState(originalBootstrapState, true);
		useCoauthorTurnStore.setState(originalTurnState, true);
	});

	function seedReviewing(): void {
		useSnapshotStore.setState({
			character: makeCharacter(),
			activeChat: wireChat({ id: brandId<ChatId>(TEST_CHAT), mode: "coauthor" }),
		});
		useCoauthorTurnStore.getState().upsertActivity(TEST_CHAT, makeProfileActivity("t1", "Bold and direct."));
	}

	it("a card_draft_conflict refusal toasts the sentence with the conflicting fields in the user's language", async () => {
		__isSending = false;
		seedReviewing();
		const errorSpy = mock<typeof toast.error>(() => 0);
		toast.error = errorSpy;
		installFetchMock(async () =>
			Response.json(cardConflictBody(), { status: 422, headers: { "Content-Type": "application/json" } }),
		);

		const { getByText } = render(<CoauthorCharacterForm />);
		fireEvent.click(getByText("coauthor.review.apply"));

		await waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1));
		const message = String(errorSpy.mock.calls[0]?.[0]);
		// The sentence, verbatim, with the list in {list}.
		expect(message).toBe(
			"The card proposal was written against values that have changed since. Nothing was applied. "
			+ "Ask the co-author to redo these edits on the current values, or deselect them here and apply the rest. "
			+ "Changed: Personality; First Message; Alternate greeting 2",
		);
		// The refusal keeps the review open (nothing applied — the user can
		// deselect and retry), so the turn store keeps the proposal.
		expect(useCoauthorTurnStore.getState().getActivities(TEST_CHAT)).toHaveLength(1);
	});

	it("the Apply wire carries the turn's cardBaseline", async () => {
		__isSending = false;
		seedReviewing();
		const fetchMock = installFetchMock(async () =>
			// The refusal body still proves the wire: the request reached the
			// server before it was refused.
			Response.json(cardConflictBody(), { status: 422, headers: { "Content-Type": "application/json" } }),
		);

		const { getByText } = render(<CoauthorCharacterForm />);
		fireEvent.click(getByText("coauthor.review.apply"));

		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { cardBaseline?: unknown };
		expect(body.cardBaseline).toEqual(CARD_BASELINE);
	});

	it("a non-conflict Apply failure keeps the shared mapping's message", async () => {
		__isSending = false;
		seedReviewing();
		const errorSpy = mock<typeof toast.error>(() => 0);
		toast.error = errorSpy;
		installFetchMock(async () =>
			Response.json(
				{ error: { message: "Stale revision", details: { code: "stale_revision" } } },
				{ status: 422, headers: { "Content-Type": "application/json" } },
			),
		);

		const { getByText } = render(<CoauthorCharacterForm />);
		fireEvent.click(getByText("coauthor.review.apply"));

		await waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1));
		expect(String(errorSpy.mock.calls[0]?.[0])).toBe("Stale revision");
	});
});
