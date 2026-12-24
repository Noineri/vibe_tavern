/**
 * A refused co-author lore Apply's typed error (owner decision 2026-12-23):
 * the 422 `lore_draft_conflict` body answers `CoauthorLoreConflictError`
 * carrying its `conflicts` and `cardUpdated` — so the form's catch can name
 * the entry and the field in the user's language — while every other body
 * (another 422 code, the code without a well-formed conflicts list) keeps the
 * shared `errorFromBody` mapping with the server's message, and the success
 * path is unchanged. Exercised through the REAL wrapper (`applyCoauthorDraft`
 * over the mocked fetch boundary), not the mapper alone.
 * Harness: the chat-api-send-error.test.ts mockFetch pattern (fetch restored
 * after each case). There was no earlier test of `applyCoauthorDraft` to
 * extend — this file is its error-mapping suite, beside
 * `chat-api-send-error.test.ts`.
 */

import { afterEach, beforeAll, describe, expect, it, jest, mock } from "bun:test";
import type { ChatId } from "@vibe-tavern/domain";
import type { CoauthorApplyRequest, CoauthorCorrection } from "@vibe-tavern/api-contracts";
import { CoauthorCardConflictError, CoauthorLoreConflictError, type CoauthorLoreConflictItem } from "./coauthor-lore-conflict.js";
import { RpcError } from "./unwrap.js";

const { useDomEnv } = await import("../../test/dom-env.js");
useDomEnv();

let chatApi: typeof import("./chat-api.js");

beforeAll(async () => {
	chatApi = await import("./chat-api.js");
});

const originalFetch = globalThis.fetch;

type FetchImplementation = (
	input: Parameters<typeof fetch>[0],
	init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

function respondWith(status: number, body: unknown): void {
	globalThis.fetch = Object.assign(
		mock<FetchImplementation>(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })),
		{ preconnect: originalFetch.preconnect },
	);
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	jest.restoreAllMocks();
});

const APPLY_BODY: CoauthorApplyRequest = {};

async function applyFailure(): Promise<unknown> {
	return chatApi.applyCoauthorDraft("chat-1" as ChatId, APPLY_BODY).then(() => null, (err: unknown) => err);
}

const CONFLICTS: CoauthorLoreConflictItem[] = [
	{ kind: "entry", id: "e1", title: "Eldoria", field: "content" },
	{ kind: "lorebook", id: "lb1", title: "World Lore", field: "scanDepth" },
];

describe("applyCoauthorDraft — the refused lore draft", () => {
	it("a 422 lore_draft_conflict body → the typed error with its conflicts and cardUpdated: false", async () => {
		respondWith(422, {
			error: {
				message: "The lore draft was written against values that have changed since. Nothing was applied.",
				details: { code: "lore_draft_conflict", conflicts: CONFLICTS, cardUpdated: false },
			},
		});
		const error = await applyFailure();
		expect(error).toBeInstanceOf(CoauthorLoreConflictError);
		const refused = error as CoauthorLoreConflictError;
		expect(refused.cardUpdated).toBe(false);
		expect(refused.conflicts).toEqual(CONFLICTS);
	});

	it("the mid-apply shape (cardUpdated: true) → the typed error carrying it", async () => {
		respondWith(422, {
			error: {
				message: "The lore values changed while the draft was being applied. The card was updated; the lore was not.",
				details: { code: "lore_draft_conflict", conflicts: [CONFLICTS[0]], cardUpdated: true },
			},
		});
		const error = await applyFailure();
		expect(error).toBeInstanceOf(CoauthorLoreConflictError);
		expect((error as CoauthorLoreConflictError).cardUpdated).toBe(true);
		expect((error as CoauthorLoreConflictError).conflicts).toEqual([CONFLICTS[0]]);
	});

	it("a 422 with another code → the shared error with the server's message, not the typed refusal", async () => {
		respondWith(422, { error: { message: "Stale revision", details: { code: "stale_revision" } } });
		const error = await applyFailure();
		expect(error).toBeInstanceOf(RpcError);
		expect(error).not.toBeInstanceOf(CoauthorLoreConflictError);
		expect((error as Error).message).toBe("Stale revision");
	});

	it("a 422 card_draft_conflict body → the typed card error with its conflicts, the first message and an indexed alternate greeting included", async () => {
		// The card refusal's items are `{ field }` or `{ field, index }` (the
		// tools' 1-based alternate index; the first message is `{ field:
		// "firstMessage" }`) — a different shape from the lore's, so the reader
		// answers its OWN typed error.
		const cardConflicts = [
			{ field: "description" },
			{ field: "firstMessage" },
			{ field: "alternateGreetings", index: 2 },
		];
		respondWith(422, {
			error: {
				message: "The card proposal was written against values that have changed since. Nothing was applied.",
				details: { code: "card_draft_conflict", conflicts: cardConflicts },
			},
		});
		const error = await applyFailure();
		expect(error).toBeInstanceOf(CoauthorCardConflictError);
		expect(error).not.toBeInstanceOf(CoauthorLoreConflictError);
		const refused = error as CoauthorCardConflictError;
		expect(refused.conflicts).toEqual(cardConflicts);
		expect(refused.message).toBe("The card proposal was written against values that have changed since. Nothing was applied.");
	});

	it("a card_draft_conflict without a message still answers the typed error", async () => {
		respondWith(422, {
			error: { details: { code: "card_draft_conflict", conflicts: [{ field: "name" }] } },
		});
		const error = await applyFailure();
		expect(error).toBeInstanceOf(CoauthorCardConflictError);
		expect((error as CoauthorCardConflictError).conflicts).toEqual([{ field: "name" }]);
	});

	it("a card_draft_conflict with a malformed list → the shared error with the server's message", async () => {
		// All-or-nothing: an item without `field` (or a non-number index) never
		// reaches the typed refusal half-read.
		respondWith(422, {
			error: {
				message: "Broken card refusal",
				details: { code: "card_draft_conflict", conflicts: [{ field: "name" }, { index: 1 }] },
			},
		});
		const error = await applyFailure();
		expect(error).toBeInstanceOf(RpcError);
		expect(error).not.toBeInstanceOf(CoauthorCardConflictError);
		expect((error as Error).message).toBe("Broken card refusal");
	});

	it("an empty card_draft_conflict list → the shared error with the server's message", async () => {
		respondWith(422, {
			error: { message: "Empty refusal", details: { code: "card_draft_conflict", conflicts: [] } },
		});
		const error = await applyFailure();
		expect(error).toBeInstanceOf(RpcError);
		expect(error).not.toBeInstanceOf(CoauthorCardConflictError);
		expect((error as Error).message).toBe("Empty refusal");
	});

	it("the code without a well-formed conflicts list → the shared error with the server's message", async () => {
		respondWith(422, {
			error: { message: "Broken refusal", details: { code: "lore_draft_conflict", conflicts: [{ kind: "entry" }] } },
		});
		const error = await applyFailure();
		expect(error).toBeInstanceOf(RpcError);
		expect(error).not.toBeInstanceOf(CoauthorLoreConflictError);
		expect((error as Error).message).toBe("Broken refusal");
	});

	it("a success is unchanged: the snapshot body plus corrections", async () => {
		const corrections: CoauthorCorrection[] = [
			{ field: "name", action: "restored", reason: 'Model returned an empty name; restored "Kira".' },
		];
		respondWith(200, { character: { id: "char-1", name: "Kira" }, corrections });
		const result = await chatApi.applyCoauthorDraft("chat-1" as ChatId, APPLY_BODY);
		expect(result.snapshot.character?.id).toBe("char-1");
		expect(result.corrections).toEqual(corrections);
	});
});
