/**
 * BC-22 wire tests (BULK_CONTENT_ACTIONS_PLAN.md, Wave 2.1): the two bulk
 * lorebook endpoints over the REAL stack — real SQLite (createRuntimeStore),
 * real router + LorebookAdapter, and the real `importSillyTavernDirectory`
 * seam that produces the GitHub #69 shape (one global book + character-bound
 * same-named copies + a shared standalone world).
 *
 * Design note (vibe-tavern-testing L1):
 *   - observable contract: one outcome per input ID ("applied"/"unchanged"/
 *     "already-absent"), factual cleanup warnings on applied book deletes,
 *     zero-write typed `scope` conflicts for foreign/wrong-scope requests,
 *     precise survival (deselected copy + same-named global + shared links).
 *   - boundary that runs for real: everything from HTTP body parsing down to
 *     the store rows; the only seam is the per-test temp data root. No mocks.
 *   - expected values come from the fixture's own construction (which
 *     entries/links a book carries), never from re-reading implementation
 *     state as the oracle.
 *   - every route awaits persistence before responding (requirement 3), so
 *     assertions read the settled state right after `app.request` resolves.
 *
 * Storage fact (SU-5/B, newer than the plan text): lorebooks have NO file
 * mirror — cleanup warnings are database-level only (BC-11); no test and no
 * wire path may assert or produce a file-sync warning.
 *
 * BLR-1 (the entry `setRole` action) extends the entries/bulk endpoint here:
 * one role of the three on selected entries of one book, the strict doors the
 * contract owns, a chunk-bounded 257-selection as two sequential requests,
 * and the very next prompt assembly on the SAME runtime reading the new role
 * (StaticPromptResolver over the same stores — the lore-insertion-order.test.ts
 * fixture shape; the env's provider profile resolver returns null and no
 * provider exists, so a provider or network call would fail loudly).
 */
import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { brandId, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import { createRuntimeStore } from "../src/runtime/session/session-runtime-store.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { setTokenCountFn } from "@vibe-tavern/prompt-pipeline";
import { StaticPromptResolver } from "../src/domain/prompt/prompt-resolver.js";
import { RegexHookService } from "../src/domain/regex/regex-hook-service.js";
import { createLorebookRoutes } from "../src/api/routes/lorebook.js";
import { LorebookAdapter } from "../src/api/adapters/lorebook-adapter.js";
import type { StoreContainer, LorebookRow, LoreEntryRow } from "@vibe-tavern/db";
import type { BulkContentResponse } from "@vibe-tavern/api-contracts";
import {
	isDomainError,
	httpStatusForDomainError,
	domainErrorToJson,
} from "../src/shared/errors.js";

// The import path token-counts every lore entry; the char-length counter is
// the cheap deterministic stand-in. Restored below so later files in the
// shared api test process do not inherit it.
beforeAll(() => setTokenCountFn((text: string) => text.length));
afterAll(() => {
	setTokenCountFn(() => 0);
});

interface BulkEnv {
	tmpDir: string;
	stores: StoreContainer;
	runtime: SessionRuntime;
	app: ReturnType<typeof createLorebookRoutes>;
	cleanup: () => Promise<void>;
}

async function createEnv(): Promise<BulkEnv> {
	const tmpDir = await mkdtemp(join(tmpdir(), "vt-lorebook-bulk-"));
	const stores = await createRuntimeStore(resolve(tmpDir, "data"));
	await Promise.all([
		stores.personas.ensureDefault(),
		stores.presets.ensureDefault(),
		stores.uiSettings.ensureDefaults(),
	]);
	const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
	const app = createLorebookRoutes(new LorebookAdapter(stores));
	app.onError((err, c) => {
		if (isDomainError(err)) {
			return c.json(domainErrorToJson(err), httpStatusForDomainError(err) as 400 | 404 | 409 | 422 | 500);
		}
		return c.json({ error: { kind: "Internal", message: err instanceof Error ? err.message : "error" } }, 500);
	});
	return {
		tmpDir,
		stores,
		runtime,
		app,
		cleanup: async () => {
			try {
				await rm(tmpDir, { recursive: true, force: true });
			} catch {
				/* best-effort teardown: the test has finished asserting; a locked or
				   already-removed tmp dir must not fail it */
			}
		},
	};
}

// ── The GitHub #69 fixture ───────────────────────────────────────────────────
//
// One global "Atlas" (globalSelect) + two cards each embedding an identical
// "Atlas" character_book (two separately-bound entity copies) + "Overworld",
// a standalone world referenced by BOTH cards (one book, two links). This is
// the shape the plan's Current state verified for #69, built through the REAL
// directory importer.

// fork of ownershipWorld (st-directory-scanner.test.ts) — the minimal ST world
// entry shape the real importer parses; test fixture, two known occurrences.
function atlasWorld(name: string): string {
	return JSON.stringify({
		name,
		entries: {
			"0": {
				uid: 0, key: [`key-${name}`], keysecondary: [],
				content: `Entry for ${name}.`, comment: "test",
				constant: false, vectorized: false, selective: true,
				selectiveLogic: 0, addMemo: false, order: 100, position: 0,
				disable: false, excludeRecursion: false, preventRecursion: false,
				delayUntilRecursion: false, probability: 100, useProbability: true,
				depth: 4, group: "", groupOverride: false, groupWeight: 100,
				scanDepth: null, caseSensitive: null, matchWholeWords: null,
				useGroupScoring: null, automationId: "", role: null, sticky: null,
				cooldown: null, delay: null, displayIndex: 0,
			},
		},
	});
}

/** A card that BOTH references the shared "Overworld" world AND embeds its own
 * "Atlas" character_book — the duplicated-lore shape #69 reports. */
function atlasCard(characterName: string): string {
	return JSON.stringify({
		spec: "chara_card_v3",
		spec_version: "3.0",
		data: {
			name: characterName,
			description: "bulk-actions fixture",
			first_mes: "Hello.",
			extensions: { world: "Overworld" },
			character_book: {
				name: "Atlas",
				entries: [{
					keys: ["atlas-lore"],
					content: `Shared Atlas lore for ${characterName}.`,
					insertion_order: 100,
					enabled: true,
					extensions: { position: 0 },
				}],
			},
		},
	});
}

async function buildAtlasDir(root: string): Promise<string> {
	await mkdir(join(root, "characters"), { recursive: true });
	await mkdir(join(root, "worlds"), { recursive: true });
	await Bun.write(join(root, "characters", "AtlasKeeperA.json"), atlasCard("Keeper A"));
	await Bun.write(join(root, "characters", "AtlasKeeperB.json"), atlasCard("Keeper B"));
	await Bun.write(join(root, "worlds", "Atlas.json"), atlasWorld("Atlas"));
	await Bun.write(join(root, "worlds", "Overworld.json"), atlasWorld("Overworld"));
	await Bun.write(
		join(root, "settings.json"),
		JSON.stringify({ world_info_settings: { globalSelect: ["Atlas"] } }),
	);
	return root;
}

// ── Assertions helpers ───────────────────────────────────────────────────────

const jsonHeaders = { "content-type": "application/json" };

type DoneBody = Extract<BulkContentResponse, { status: "done" }>;

function assertDone(body: BulkContentResponse, label: string): DoneBody {
	if (body.status !== "done") {
		throw new Error(`${label}: expected a "done" body, got ${JSON.stringify(body)}`);
	}
	return body;
}

type ConflictBody = Extract<BulkContentResponse, { status: "conflict" }>;

function assertConflict(body: BulkContentResponse, label: string): ConflictBody {
	if (body.status !== "conflict") {
		throw new Error(`${label}: expected a "conflict" body, got ${JSON.stringify(body)}`);
	}
	return body;
}

async function postBulkBooks(app: BulkEnv["app"], payload: unknown): Promise<{ status: number; body: BulkContentResponse }> {
	const res = await app.request("/api/lorebooks/bulk", {
		method: "POST",
		headers: jsonHeaders,
		body: JSON.stringify(payload),
	});
	return { status: res.status, body: (await res.json()) as BulkContentResponse };
}

async function postBulkEntries(
	app: BulkEnv["app"],
	pathBookId: string,
	payload: Record<string, unknown>,
): Promise<{ status: number; body: BulkContentResponse }> {
	const res = await app.request(`/api/lorebooks/${pathBookId}/entries/bulk`, {
		method: "POST",
		headers: jsonHeaders,
		body: JSON.stringify(payload),
	});
	return { status: res.status, body: (await res.json()) as BulkContentResponse };
}

/** Import the #69 fixture and return the imported books by role. */
async function importAtlasFixture(env: BulkEnv, label: string) {
	const stDir = await buildAtlasDir(join(env.tmpDir, label));
	const imported = await env.runtime.importSillyTavernDirectory(stDir);
	expect(imported.errors).toEqual([]);
	return imported;
}

describe("POST /api/lorebooks/bulk — delete (the GitHub #69 shape)", () => {
	it("deletes exactly the selected character-bound copy; same-named global, deselected copy and the shared book's links survive; ordinary CRUD still works", async () => {
		const env = await createEnv();
		try {
			await importAtlasFixture(env, "st-atlas");

			const books = await env.stores.lorebooks.listAllLorebooks();
			const atlasBooks = books.filter((b) => b.name === "Atlas");
			expect(atlasBooks.length).toBe(3);
			const globalAtlas = atlasBooks.find((b) => b.scopeType === "global");
			const copies = atlasBooks.filter((b) => b.scopeType === "entity");
			expect(globalAtlas).toBeTruthy();
			expect(copies.length).toBe(2);
			const selected = copies[0]!;
			const deselected = copies[1]!;
			// Each copy carries the embedded lore (1 entry) and its character link.
			expect((await env.stores.lorebooks.listEntries(selected.id)).length).toBe(1);
			expect((await env.stores.lorebooks.getLinks(selected.id)).length).toBe(1);
			const overworld = books.find((b) => b.name === "Overworld");
			expect(overworld).toBeTruthy();
			const sharedBefore = await env.stores.lorebooks.getLinks(overworld!.id);
			expect(sharedBefore.length).toBe(2);

			// The bulk delete selects ONE character-bound copy only — never the
			// same-named global, never the deselected copy, never the shared book.
			const { status, body } = await postBulkBooks(env.app, {
				action: "delete",
				lorebookIds: [selected.id],
			});
			expect(status).toBe(200);
			const done = assertDone(body, "bulk book delete");
			// Exactly one outcome per input ID, in input order; the applied delete
			// carries the factual DB-level cleanup warnings (entries cascaded, link
			// rows referencing the removed book dropped) — never a file-sync code.
			expect(done.result.results).toEqual([
				{ id: selected.id, outcome: "applied", warnings: ["cascaded-children", "dangling-refs-cleaned"] },
			]);
			expect(done.result.counts).toEqual({ applied: 1, unchanged: 0, alreadyAbsent: 0, failed: 0 });

			const after = await env.stores.lorebooks.listAllLorebooks();
			// The same-named global book survives.
			expect(after.some((b) => b.id === globalAtlas!.id)).toBe(true);
			// The deselected copy survives.
			expect(after.some((b) => b.id === deselected.id)).toBe(true);
			expect(after.some((b) => b.id === selected.id)).toBe(false);
			// The shared book survives with BOTH links — deleting a linked book is
			// not unlinking it from its owners.
			const sharedAfter = await env.stores.lorebooks.getLinks(overworld!.id);
			expect(sharedAfter.length).toBe(2);
			expect(new Set(sharedAfter.map((l) => l.targetId))).toEqual(new Set(sharedBefore.map((l) => l.targetId)));

			// Ordinary CRUD routes still work after the bulk action.
			const createdRes = await env.app.request("/api/lorebooks", {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({ name: "Post Bulk Book", scopeType: "global" }),
			});
			expect(createdRes.status).toBe(201);
			const created = (await createdRes.json()) as LorebookRow;
			const patchedRes = await env.app.request(`/api/lorebooks/${created.id}`, {
				method: "PATCH",
				headers: jsonHeaders,
				body: JSON.stringify({ description: "patched after bulk" }),
			});
			expect(patchedRes.status).toBe(200);
			const patched = (await patchedRes.json()) as LorebookRow;
			expect(patched.description).toBe("patched after bulk");
			const entryRes = await env.app.request(`/api/lorebooks/${created.id}/entries`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({ keys: ["crud"], content: "entry body" }),
			});
			expect(entryRes.status).toBe(200);
			const entry = (await entryRes.json()) as LoreEntryRow;
			const entryDeleteRes = await env.app.request(`/api/lorebooks/${created.id}/entries/${entry.id}`, {
				method: "DELETE",
			});
			expect(entryDeleteRes.status).toBe(200);
			const bookDeleteRes = await env.app.request(`/api/lorebooks/${created.id}`, { method: "DELETE" });
			expect(bookDeleteRes.status).toBe(200);
			const postDeleteBooks = await env.stores.lorebooks.listAllLorebooks();
			expect(postDeleteBooks.some((b) => b.id === created.id)).toBe(false);
			// The imported #69 shape is untouched by the CRUD round-trip.
			expect(postDeleteBooks.some((b) => b.id === globalAtlas!.id)).toBe(true);
		} finally {
			await env.cleanup();
		}
	});

	it("reports an absent book as already-absent and a re-delete of the same selection stays already-absent (explicit retry)", async () => {
		const env = await createEnv();
		try {
			await importAtlasFixture(env, "st-atlas-retry");
			const books = await env.stores.lorebooks.listAllLorebooks();
			const copy = books.find((b) => b.name === "Atlas" && b.scopeType === "entity");
			expect(copy).toBeTruthy();

			const first = await postBulkBooks(env.app, {
				action: "delete",
				lorebookIds: [copy!.id, "lb_absent_missing"],
			});
			expect(first.status).toBe(200);
			const firstDone = assertDone(first.body, "mixed delete");
			// One outcome per input ID, in input order: existing → applied, absent →
			// already-absent (a per-item outcome, never a request-level refusal).
			expect(firstDone.result.results).toEqual([
				{ id: copy!.id, outcome: "applied", warnings: ["cascaded-children", "dangling-refs-cleaned"] },
				{ id: "lb_absent_missing", outcome: "already-absent" },
			]);
			expect(firstDone.result.counts).toEqual({ applied: 1, unchanged: 0, alreadyAbsent: 1, failed: 0 });

			// Retrying the same frozen selection after the delete landed: the
			// already-deleted book is honestly already-absent, no failure invented.
			const retry = await postBulkBooks(env.app, {
				action: "delete",
				lorebookIds: [copy!.id],
			});
			expect(retry.status).toBe(200);
			const retryDone = assertDone(retry.body, "retry delete");
			expect(retryDone.result.results).toEqual([{ id: copy!.id, outcome: "already-absent" }]);
			expect(retryDone.result.counts).toEqual({ applied: 0, unchanged: 0, alreadyAbsent: 1, failed: 0 });
		} finally {
			await env.cleanup();
		}
	});
});

describe("POST /api/lorebooks/bulk — enable/disable", () => {
	it("moves only each selected book's enabled flag, one outcome per ID in input order, entries and links untouched", async () => {
		const env = await createEnv();
		try {
			const disabled = await env.stores.lorebooks.createLorebook({ name: "Flag Disabled", scopeType: "global", enabled: false });
			const enabledBook = await env.stores.lorebooks.createLorebook({ name: "Flag Enabled", scopeType: "global", enabled: true });
			const entry = await env.stores.lorebooks.createEntry(disabled.id, { keys: ["flag-key"], content: "flag lore", enabled: true });

			const { status, body } = await postBulkBooks(env.app, {
				action: "enable",
				lorebookIds: [disabled.id, enabledBook.id, "lb_absent_flag"],
				enabled: true,
			});
			expect(status).toBe(200);
			const done = assertDone(body, "bulk enable books");
			// Input order preserved: applied (false→true), unchanged (already true),
			// already-absent.
			expect(done.result.results).toEqual([
				{ id: disabled.id, outcome: "applied" },
				{ id: enabledBook.id, outcome: "unchanged" },
				{ id: "lb_absent_flag", outcome: "already-absent" },
			]);
			expect(done.result.counts).toEqual({ applied: 1, unchanged: 1, alreadyAbsent: 1, failed: 0 });

			const afterDisabled = await env.stores.lorebooks.getLorebook(disabled.id);
			const afterEnabled = await env.stores.lorebooks.getLorebook(enabledBook.id);
			expect(afterDisabled?.enabled).toBe(true);
			expect(afterEnabled?.enabled).toBe(true);
			// For books, entries are left alone (a disabled book still gates its
			// entries; enabling the book must not touch the entry's own flag).
			const entryAfter = await env.stores.lorebooks.getEntry(entry.id);
			expect(entryAfter?.enabled).toBe(true);

			// The disable round: the same book goes back, absent stays per-item.
			const down = await postBulkBooks(env.app, {
				action: "disable",
				lorebookIds: [disabled.id, enabledBook.id],
				enabled: false,
			});
			expect(down.status).toBe(200);
			const downDone = assertDone(down.body, "bulk disable books");
			expect(downDone.result.results).toEqual([
				{ id: disabled.id, outcome: "applied" },
				{ id: enabledBook.id, outcome: "applied" },
			]);
			expect((await env.stores.lorebooks.getLorebook(disabled.id))?.enabled).toBe(false);
			expect((await env.stores.lorebooks.getEntry(entry.id))?.enabled).toBe(true);
		} finally {
			await env.cleanup();
		}
	});

	it("rejects an action/enabled mismatch and an empty ID list at the door (400, zero writes)", async () => {
		const env = await createEnv();
		try {
			const book = await env.stores.lorebooks.createLorebook({ name: "Door Book", scopeType: "global", enabled: false });

			const noFlag = await postBulkBooks(env.app, { action: "enable", lorebookIds: [book.id] });
			expect(noFlag.status).toBe(400);
			const wrongFlag = await postBulkBooks(env.app, { action: "enable", lorebookIds: [book.id], enabled: false });
			expect(wrongFlag.status).toBe(400);
			const flagOnDelete = await postBulkBooks(env.app, { action: "delete", lorebookIds: [book.id], enabled: true });
			expect(flagOnDelete.status).toBe(400);
			const emptyList = await postBulkBooks(env.app, { action: "delete", lorebookIds: [] });
			expect(emptyList.status).toBe(400);
			const duplicates = await postBulkBooks(env.app, { action: "delete", lorebookIds: [book.id, book.id] });
			expect(duplicates.status).toBe(400);

			// Zero writes behind the door checks.
			expect((await env.stores.lorebooks.getLorebook(book.id))?.enabled).toBe(false);
		} finally {
			await env.cleanup();
		}
	});
});

describe("POST /api/lorebooks/:lorebookId/entries/bulk", () => {
	it("enables/disables selected entries only; the parent book's own flag is untouched; unchanged rows get no write", async () => {
		const env = await createEnv();
		try {
			const book = await env.stores.lorebooks.createLorebook({ name: "Entry Scope Book", scopeType: "global", enabled: false });
			const e1 = await env.stores.lorebooks.createEntry(book.id, { keys: ["a"], content: "alpha", enabled: false });
			// e2 starts ENABLED so the enable chunk reports it "unchanged" (already
			// at the requested flag — no write at all).
			const e2 = await env.stores.lorebooks.createEntry(book.id, { keys: ["b"], content: "beta", enabled: true });
			const e3 = await env.stores.lorebooks.createEntry(book.id, { keys: ["c"], content: "gamma", enabled: false });
			const e2Before = await env.stores.lorebooks.getEntry(e2.id);

			const { status, body } = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "enable",
				entryIds: [e1.id, e2.id],
				enabled: true,
			});
			expect(status).toBe(200);
			const done = assertDone(body, "bulk enable entries");
			expect(done.result.results).toEqual([
				{ id: e1.id, outcome: "applied" },
				{ id: e2.id, outcome: "unchanged" },
			]);
			expect(done.result.counts).toEqual({ applied: 1, unchanged: 1, alreadyAbsent: 0, failed: 0 });

			const e1After = await env.stores.lorebooks.getEntry(e1.id);
			const e2After = await env.stores.lorebooks.getEntry(e2.id);
			const e3After = await env.stores.lorebooks.getEntry(e3.id);
			expect(e1After?.enabled).toBe(true);
			expect(e2After?.enabled).toBe(true);
			expect(e3After?.enabled).toBe(false);
			// "unchanged" means no write at all — not even an updatedAt bump.
			expect(e2After?.updatedAt).toBe(e2Before?.updatedAt);
			// The parent book's own flag is untouched by entry-scoped actions.
			expect((await env.stores.lorebooks.getLorebook(book.id))?.enabled).toBe(false);

			// The disable round with an absent ID in the same chunk.
			const down = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "disable",
				entryIds: [e1.id, "entry_absent_ghost"],
				enabled: false,
			});
			expect(down.status).toBe(200);
			const downDone = assertDone(down.body, "bulk disable entries");
			expect(downDone.result.results).toEqual([
				{ id: e1.id, outcome: "applied" },
				{ id: "entry_absent_ghost", outcome: "already-absent" },
			]);
			expect(downDone.result.counts).toEqual({ applied: 1, unchanged: 0, alreadyAbsent: 1, failed: 0 });
			expect((await env.stores.lorebooks.getEntry(e1.id))?.enabled).toBe(false);
		} finally {
			await env.cleanup();
		}
	});

	it("deletes selected entries only; the parent book and unselected entries survive; absent is already-absent", async () => {
		const env = await createEnv();
		try {
			const book = await env.stores.lorebooks.createLorebook({ name: "Entry Delete Book", scopeType: "global" });
			const e1 = await env.stores.lorebooks.createEntry(book.id, { keys: ["a"], content: "alpha" });
			const e2 = await env.stores.lorebooks.createEntry(book.id, { keys: ["b"], content: "beta" });

			const { status, body } = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "delete",
				entryIds: [e1.id, "entry_absent_ghost"],
			});
			expect(status).toBe(200);
			const done = assertDone(body, "bulk delete entries");
			// An entry has no child rows and no mirror — no cleanup warnings here.
			expect(done.result.results).toEqual([
				{ id: e1.id, outcome: "applied" },
				{ id: "entry_absent_ghost", outcome: "already-absent" },
			]);
			expect(done.result.counts).toEqual({ applied: 1, unchanged: 0, alreadyAbsent: 1, failed: 0 });

			const remaining = await env.stores.lorebooks.listEntries(book.id);
			expect(remaining.map((e) => e.id)).toEqual([e2.id]);
			expect(await env.stores.lorebooks.getLorebook(book.id)).toBeTruthy();
		} finally {
			await env.cleanup();
		}
	});

	it("a foreign entry ID rejects the whole request with zero writes (typed scope conflict)", async () => {
		const env = await createEnv();
		try {
			const bookA = await env.stores.lorebooks.createLorebook({ name: "Foreign Home", scopeType: "global" });
			const bookB = await env.stores.lorebooks.createLorebook({ name: "Foreign Other", scopeType: "global" });
			const domestic = await env.stores.lorebooks.createEntry(bookA.id, { keys: ["d"], content: "domestic", enabled: false });
			const foreign = await env.stores.lorebooks.createEntry(bookB.id, { keys: ["f"], content: "foreign", enabled: false });

			// The domestic ID alone would be writable — the foreign one still stops
			// the whole request before ANY write (plan: a foreign ID rejects the
			// request without any mutation).
			const { status, body } = await postBulkEntries(env.app, bookA.id, {
				lorebookId: bookA.id,
				action: "enable",
				entryIds: [domestic.id, foreign.id],
				enabled: true,
			});
			expect(status).toBe(200);
			const conflict = assertConflict(body, "foreign entry");
			expect(conflict.conflict).toBe("scope");
			expect(conflict.detail).toContain(foreign.id);
			// No per-item results ride a request-level conflict.
			expect((body as { results?: unknown }).results).toBeUndefined();
			expect((body as { result?: unknown }).result).toBeUndefined();

			// Zero writes, both sides.
			expect((await env.stores.lorebooks.getEntry(domestic.id))?.enabled).toBe(false);
			expect((await env.stores.lorebooks.getEntry(foreign.id))?.enabled).toBe(false);
			expect((await env.stores.lorebooks.listEntries(bookA.id)).length).toBe(1);
			expect((await env.stores.lorebooks.listEntries(bookB.id)).length).toBe(1);
		} finally {
			await env.cleanup();
		}
	});

	it("a body book ID that disagrees with the path book is refused with zero writes before any admission", async () => {
		const env = await createEnv();
		try {
			const bookA = await env.stores.lorebooks.createLorebook({ name: "Path Book", scopeType: "global" });
			const bookB = await env.stores.lorebooks.createLorebook({ name: "Body Book", scopeType: "global" });
			const entryA = await env.stores.lorebooks.createEntry(bookA.id, { keys: ["a"], content: "a", enabled: false });
			const entryB = await env.stores.lorebooks.createEntry(bookB.id, { keys: ["b"], content: "b", enabled: false });

			// Explicit scope keys only (plan constraint): the path is the scope key.
			// The body naming another book is a client bug — refused with the typed
			// conflict arm, nothing inferred from any "active" editor.
			const { status, body } = await postBulkEntries(env.app, bookA.id, {
				lorebookId: bookB.id,
				action: "delete",
				entryIds: [entryA.id],
			});
			expect(status).toBe(200);
			const conflict = assertConflict(body, "wrong path book");
			expect(conflict.conflict).toBe("scope");
			expect(conflict.detail).toContain(bookA.id);
			// Zero writes: entryA still exists, entryB untouched.
			expect(await env.stores.lorebooks.getEntry(entryA.id)).toBeTruthy();
			expect(await env.stores.lorebooks.getEntry(entryB.id)).toBeTruthy();
		} finally {
			await env.cleanup();
		}
	});

	it("validation doors: duplicate entry IDs, an empty list, and an over-256 list are 400s with zero writes", async () => {
		const env = await createEnv();
		try {
			const book = await env.stores.lorebooks.createLorebook({ name: "Entry Doors Book", scopeType: "global" });
			const entry = await env.stores.lorebooks.createEntry(book.id, { keys: ["a"], content: "a" });

			const duplicates = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "delete",
				entryIds: [entry.id, entry.id],
			});
			expect(duplicates.status).toBe(400);

			const empty = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "delete",
				entryIds: [],
			});
			expect(empty.status).toBe(400);

			const oversized = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "delete",
				entryIds: Array.from({ length: 257 }, (_, i) => `entry_ghost_${i}`),
			});
			expect(oversized.status).toBe(400);

		const flagMismatch = await postBulkEntries(env.app, book.id, {
			lorebookId: book.id,
			action: "disable",
			entryIds: [entry.id],
			enabled: true,
		});
		expect(flagMismatch.status).toBe(400);

		// Zero writes behind the doors.
		expect((await env.stores.lorebooks.listEntries(book.id)).length).toBe(1);
	} finally {
		await env.cleanup();
	}
});

// ── BLR-1: the entry setRole action ──────────────────────────────────────────

describe("POST /api/lorebooks/:lorebookId/entries/bulk — setRole (BLR-1)", () => {
	it("sets one role on a mixed-role selection; disabled entries included; unchanged counted; unselected rows, the parent book and the loose per-entry PATCH untouched", async () => {
		const env = await createEnv();
		try {
			const book = await env.stores.lorebooks.createLorebook({ name: "Role Book", scopeType: "global", enabled: false });
			// Mixed roles: default (no role → 'system'), assistant, user (already
			// at the target) and an unselected row that must not move at all.
			const e1 = await env.stores.lorebooks.createEntry(book.id, { keys: ["a"], content: "alpha" });
			const e2 = await env.stores.lorebooks.createEntry(book.id, { keys: ["b"], content: "beta", role: "assistant", enabled: false });
			const e3 = await env.stores.lorebooks.createEntry(book.id, { keys: ["c"], content: "gamma", role: "user" });
			const untouched = await env.stores.lorebooks.createEntry(book.id, { keys: ["d"], content: "delta", role: "assistant" });
			const before = await env.stores.lorebooks.listEntries(book.id);

			const { status, body } = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "setRole",
				entryIds: [e1.id, e2.id, e3.id],
				role: "user",
			});
			expect(status).toBe(200);
			const done = assertDone(body, "bulk setRole");
			expect(done.result.results).toEqual([
				{ id: e1.id, outcome: "applied" },
				{ id: e2.id, outcome: "applied" },
				{ id: e3.id, outcome: "unchanged" },
			]);
			expect(done.result.counts).toEqual({ applied: 2, unchanged: 1, alreadyAbsent: 0, failed: 0 });

			// Only the role moved: the disabled entry took the role and stayed
			// disabled; the unselected entry kept its seeded role.
			const after = await env.stores.lorebooks.listEntries(book.id);
			expect(after.map((e) => [e.id, e.role, e.enabled])).toEqual([
				[e1.id, "user", true],
				[e2.id, "user", false],
				[e3.id, "user", true],
				[untouched.id, "assistant", true],
			]);
			// Every other field identical: compare the full stored rows minus the
			// role column (the applied/unchanged stamp contrast is the db suite's
			// mutable-clock pin — here the real clock cannot prove it race-free).
			const beforeById = new Map(before.map((e) => [e.id, e] as const));
			for (const row of after) {
				const seeded = beforeById.get(row.id);
				if (!seeded) throw new Error(`row ${row.id} was not seeded`);
				const { role: _role, updatedAt: _updatedAt, ...invariant } = row;
				const { role: _seedRole, updatedAt: _seedUpdatedAt, ...seedInvariant } = seeded;
				expect(invariant).toEqual(seedInvariant);
			}
			// The parent book's own flag is untouched by entry-scoped actions.
			expect((await env.stores.lorebooks.getLorebook(book.id))?.enabled).toBe(false);

			// The existing per-entry API keeps its LOOSE string role (BLR-1 must
			// not tighten it), and the two paths coexist on the same book.
			const patchRes = await env.app.request(`/api/lorebooks/${book.id}/entries/${untouched.id}`, {
				method: "PATCH",
				headers: jsonHeaders,
				body: JSON.stringify({ role: "user" }),
			});
			expect(patchRes.status).toBe(200);
			const patched = (await patchRes.json()) as LoreEntryRow;
			expect(patched.role).toBe("user");
		} finally {
			await env.cleanup();
		}
	});

	it("validation doors: an invalid role, setRole without a role, setRole with an enabled flag, a role on delete, an unknown field and a 257-ID list are 400s with zero writes", async () => {
		const env = await createEnv();
		try {
			const book = await env.stores.lorebooks.createLorebook({ name: "Role Doors Book", scopeType: "global" });
			const entry = await env.stores.lorebooks.createEntry(book.id, { keys: ["a"], content: "a", role: "system" });

			const invalidRole = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "setRole",
				entryIds: [entry.id],
				role: "supervisor",
			});
			expect(invalidRole.status).toBe(400);

			const noRole = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "setRole",
				entryIds: [entry.id],
			});
			expect(noRole.status).toBe(400);

			const withEnabled = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "setRole",
				entryIds: [entry.id],
				role: "user",
				enabled: true,
			});
			expect(withEnabled.status).toBe(400);

			const roleOnDelete = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "delete",
				entryIds: [entry.id],
				role: "user",
			});
			expect(roleOnDelete.status).toBe(400);

			const unknownField = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "setRole",
				entryIds: [entry.id],
				role: "user",
				extra: 1,
			});
			expect(unknownField.status).toBe(400);

			const oversized = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "setRole",
				entryIds: Array.from({ length: 257 }, (_, i) => `entry_role_ghost_${i}`),
				role: "user",
			});
			expect(oversized.status).toBe(400);

			// Zero writes behind every door.
			expect((await env.stores.lorebooks.getEntry(entry.id))?.role).toBe("system");
			expect((await env.stores.lorebooks.listEntries(book.id)).length).toBe(1);
		} finally {
			await env.cleanup();
		}
	});

	it("a foreign entry ID rejects the whole request with zero writes (typed scope conflict)", async () => {
		const env = await createEnv();
		try {
			const bookA = await env.stores.lorebooks.createLorebook({ name: "Role Foreign Home", scopeType: "global" });
			const bookB = await env.stores.lorebooks.createLorebook({ name: "Role Foreign Other", scopeType: "global" });
			const domestic = await env.stores.lorebooks.createEntry(bookA.id, { keys: ["d"], content: "domestic", role: "system" });
			const foreign = await env.stores.lorebooks.createEntry(bookB.id, { keys: ["f"], content: "foreign", role: "system" });

			// The domestic ID alone would be writable — the foreign one still stops
			// the whole request before ANY write.
			const { status, body } = await postBulkEntries(env.app, bookA.id, {
				lorebookId: bookA.id,
				action: "setRole",
				entryIds: [domestic.id, foreign.id],
				role: "user",
			});
			expect(status).toBe(200);
			const conflict = assertConflict(body, "foreign entry setRole");
			expect(conflict.conflict).toBe("scope");
			expect(conflict.detail).toContain(foreign.id);
			expect((body as { results?: unknown }).results).toBeUndefined();
			expect((body as { result?: unknown }).result).toBeUndefined();

			// Zero writes, both sides.
			expect((await env.stores.lorebooks.getEntry(domestic.id))?.role).toBe("system");
			expect((await env.stores.lorebooks.getEntry(foreign.id))?.role).toBe("system");
		} finally {
			await env.cleanup();
		}
	});

	it("a 257-entry selection lands as two sequential requests (256 plus 1) with correct totals", async () => {
		const env = await createEnv();
		try {
			const book = await env.stores.lorebooks.createLorebook({ name: "Chunked Role Book", scopeType: "global" });
			const ids: string[] = [];
			for (let i = 0; i < 257; i++) {
				// Explicit sortOrder: skips the max-sortOrder probe per create.
				const entry = await env.stores.lorebooks.createEntry(book.id, {
					keys: [`k${i}`],
					content: `c${i}`,
					sortOrder: i,
					role: "system",
				});
				ids.push(entry.id);
			}

			// One 257-ID request never reaches the store: the chunk cap is the door.
			const oversized = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "setRole",
				entryIds: ids,
				role: "assistant",
			});
			expect(oversized.status).toBe(400);

			// The runner's split: 256 then 1, strictly sequential.
			const first = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "setRole",
				entryIds: ids.slice(0, 256),
				role: "assistant",
			});
			expect(first.status).toBe(200);
			const firstDone = assertDone(first.body, "first 256-ID setRole chunk");
			expect(firstDone.result.counts).toEqual({ applied: 256, unchanged: 0, alreadyAbsent: 0, failed: 0 });

			const second = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "setRole",
				entryIds: ids.slice(256),
				role: "assistant",
			});
			expect(second.status).toBe(200);
			const secondDone = assertDone(second.body, "last 1-ID setRole chunk");
			expect(secondDone.result.counts).toEqual({ applied: 1, unchanged: 0, alreadyAbsent: 0, failed: 0 });

			// Every row of the 257-entry selection ended at the target role —
			// 256 + 1 applied across the two chunks.
			const entries = await env.stores.lorebooks.listEntries(book.id);
			expect(entries).toHaveLength(257);
			expect(entries.every((e) => e.role === "assistant")).toBe(true);
		} finally {
			await env.cleanup();
		}
	});

	it("the NEXT assembly on the same runtime reads the new role — no restart, no provider or network call", async () => {
		const env = await createEnv();
		try {
			// The lore-insertion-order.test.ts fixture shape: no provider is
			// registered and the env's provider profile resolver returns null,
			// so any provider or network call on this path would fail loudly —
			// completing with the roles read back proves the assembly read only
			// the stores.
			const persona = await env.stores.personas.getDefault();
			if (!persona) throw new Error("default persona was not created");
			const character = await env.stores.characters.create({ name: "Role Keeper", firstMessage: "Hello" });
			const chat = await env.stores.chats.createChat({
				characterId: character.id,
				personaId: persona.id,
				title: "Role assembly",
				promptPresetId: null,
				mode: "rp",
			});
			const book = await env.stores.lorebooks.createLorebook({ name: "Assembly Book", scopeType: "global" });
			// Constant entries activate without scanning; distinct priorities
			// give a deterministic assembly order to re-assert after the role
			// write (a role edit must not move an entry — build-lore-layers keeps
			// role and placement independent).
			const seeded = [
				{ title: "lore-high", priority: 900, role: "system" },
				{ title: "lore-mid", priority: 500, role: "user" },
				{ title: "lore-low", priority: 100, role: "assistant" },
			];
			const storedEntries: LoreEntryRow[] = [];
			for (const spec of seeded) {
				storedEntries.push(await env.stores.lorebooks.createEntry(book.id, {
					title: spec.title,
					content: spec.title,
					keys: [],
					constant: true,
					priority: spec.priority,
					role: spec.role,
				}));
			}

			const resolver = new StaticPromptResolver(env.stores, new RegexHookService(env.stores));
			const scan = {
				chatId: brandId<ChatId>(chat.id),
				branchId: brandId<ChatBranchId>(chat.activeBranchId),
				recentText: "",
				scanMessages: [],
			};
			const before = await resolver.listActiveLoreEntries(scan);
			expect(before.entries.map((e) => [e.title, e.role])).toEqual([
				["lore-high", "system"],
				["lore-mid", "user"],
				["lore-low", "assistant"],
			]);

			// The bulk endpoint writes the roles; the SAME stores object (same
			// runtime, nothing restarted) feeds the very next assembly.
			const { status, body } = await postBulkEntries(env.app, book.id, {
				lorebookId: book.id,
				action: "setRole",
				entryIds: storedEntries.map((e) => e.id),
				role: "user",
			});
			expect(status).toBe(200);
			const done = assertDone(body, "assembly setRole");
			expect(done.result.counts).toEqual({ applied: 2, unchanged: 1, alreadyAbsent: 0, failed: 0 });

			const after = await resolver.listActiveLoreEntries(scan);
			// The next assembly carries the new role on every selected entry…
			expect(after.entries.map((e) => [e.title, e.role])).toEqual([
				["lore-high", "user"],
				["lore-mid", "user"],
				["lore-low", "user"],
			]);
			// …and no entry moved: same set, same insertion order.
			expect(after.entries.map((e) => e.id)).toEqual(before.entries.map((e) => e.id));
		} finally {
			await env.cleanup();
		}
	});
});
});
