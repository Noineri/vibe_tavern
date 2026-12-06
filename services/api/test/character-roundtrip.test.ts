/**
 * VTF-11 — full runtime round-trip characterization (VTF_NATIVE_ROUNDTRIP_PLAN).
 *
 * Pins lossless preservation of unknown fields across the COMPLETE runtime
 * cycle at the REAL store boundary — the gap the codec-level tests
 * (`monolith.test.ts`, `import-vtf-monolith.test.ts` with mocked deps) do not
 * cover. They exercise pack/unpack and the import tail in isolation; nothing
 * previously pinned `import → edit → export → fresh re-import → export` end to
 * end against a real SQLite store + the `st_original_json` merge.
 *
 * This is the boundary where a silent regression would drop unknown fields a
 * user's card carried (custom keys, nested extension metadata, embedded
 * lorebooks) — exactly what `DUAL_STORAGE_FINALIZATION_PLAN` blocks its
 * destructive SQLite content-column cleanup on (see its `DSF-1_roundtrip_gate`
 * + `depends_on: VTF_NATIVE_ROUNDTRIP_PLAN`).
 *
 * Two channels are exercised because they preserve "unknowns" through DIFFERENT
 * mechanisms, and a regression in either must fail loudly:
 *
 *   1. JSON card (ST V2/V3): lossless via `characters.st_original_json`
 *      (SU-6/B; the file-era channel was data/characters/<dir>/original.json)
 *      — the whole parsed card is persisted; `exportCharacter` merges
 *      `{...origData, ...current}` so unknown top-level + `data` keys survive
 *      while known edits win.
 *   2. VTF monolith: no stored original (the field set is already lossless);
 *      unknowns ride in `extensions` (a free-form record) and `character_book`
 *      (promoted out of the extensions fence on import). The export→re-import
 *      cycle converts a monolith into a V3 JSON card, so this also pins that
 *      the JSON channel then carries those `extensions`/`character_book`
 *      fields stably forward.
 *
 * Per AGENTS.md §1: a boundary-level characterization test — the real
 * `SessionRuntime` against a temp SQLite DB, not a narrower serializer
 * substitute.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { createRuntimeStore } from "../src/runtime/session/session-runtime-store.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { packMonolith, CharacterFolder, type VtfCharacterContent } from "@vibe-tavern/db";
import { importCharacterCardV3Json } from "@vibe-tavern/import-export";
import { setTokenCountFn } from "@vibe-tavern/prompt-pipeline";

/** A real SessionRuntime backed by a fresh temp SQLite DB + content store. */
async function createTestRuntime(label: string) {
	const tmpDir = resolve(tmpdir(), `vt-roundtrip-${label}-${crypto.randomUUID().slice(0, 8)}`);
	await mkdir(resolve(tmpDir, "data"), { recursive: true });
	const stores = await createRuntimeStore(resolve(tmpDir, "data"));
	await Promise.all([
		stores.personas.ensureDefault(),
		stores.presets.ensureDefault(),
		stores.uiSettings.ensureDefaults(),
	]);
	const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
	const cleanup = async () => {
		try {
			await rm(tmpDir, { recursive: true, force: true });
		}
		catch { /* best-effort temp teardown */ }
	};
	return { runtime, stores, cleanup };
}

// ───────────────────────────────────────────────────────────────────────────
// Channel 1 — ST V3 JSON card (lossless via st_original_json)
// ───────────────────────────────────────────────────────────────────────────

/** A V3 card carrying fields the importer does NOT model: an unknown top-level
 *  key, an unknown `data` key, a nested unknown extension key, plus the known
 *  creator/version and an embedded character_book. Every unmodeled field must
 *  survive the full import → edit → export → re-import → export cycle. */
const V3_CARD = {
	spec: "chara_card_v3",
	spec_version: "3.0",
	// Unknown TOP-LEVEL key (outside `data`) — must survive.
	source_url: "https://example.com/origins/silvius",
	data: {
		name: "Silvius",
		description: "A watchful guardian.",
		personality: "calm",
		scenario: "A tavern at the forest's edge.",
		first_mes: "The door creaks open.",
		mes_example: "<START>\n{{char}}: Welcome.",
		creator_notes: "Internal notes.",
		creator: "anonymous",
		character_version: "1.0",
		tags: ["modern", "werewolf"],
		// Unknown DATA key — must survive.
		custom_mood: "brooding",
		alternate_greetings: ["A second opener."],
		extensions: {
			// Nested unknown extension key — must survive.
			fav_colour: "teal",
			talkativeness: "0.5",
		},
		character_book: {
			entries: [{ keys: ["scar"], content: "a silver scar" }],
		},
	},
};

describe("VTF-11 — JSON card round-trip (lossless via st_original_json)", () => {
	beforeAll(() => setTokenCountFn((text: string) => text.length));
	afterAll(() => setTokenCountFn(() => 0));

	it("preserves unknown fields across import → edit → export → fresh re-import → export, with known edits winning", async () => {
		const envA = await createTestRuntime("json-a");
		try {
			// 1. Import the card into runtime A.
			const importA = await envA.runtime.importJson({
				fileName: "silvius.json",
				jsonText: JSON.stringify(V3_CARD),
			});
			expect(importA.characterId).toBeTruthy();
			const idA = importA.characterId!;

			// 2. Edit KNOWN fields through the real store (simulates a user edit).
			await envA.stores.characters.update(idA, {
				name: "Silvius Renamed",
				description: "An edited, watchful guardian.",
			});

			// 3. Export from A — the st_original_json merge must keep unknowns while the
			//    edit wins for known fields.
			const exportedA = await envA.runtime.exportCharacter(idA);
			const dataA = exportedA.data as Record<string, unknown>;
			expect(dataA.name).toBe("Silvius Renamed"); // edit won
			expect(dataA.description).toBe("An edited, watchful guardian."); // edit won
			expect(exportedA.source_url).toBe("https://example.com/origins/silvius"); // unknown top-level preserved
			expect(dataA.custom_mood).toBe("brooding"); // unknown data key preserved
			expect((dataA.extensions as Record<string, unknown>).fav_colour).toBe("teal"); // nested ext unknown preserved
			expect(dataA.creator).toBe("anonymous"); // creator/version preserved
			expect(dataA.character_version).toBe("1.0");
			expect((dataA.character_book as Record<string, unknown>).entries).toHaveLength(1); // embedded lorebook preserved
			// V2 flatten mirrors known fields to the top level from `data`.
			expect(exportedA.name).toBe("Silvius Renamed");

			// 4. Re-import the exported card into a FRESH runtime B — a different
			//    store, no shared state. This is the boundary the codec tests
			//    cannot reach.
			const envB = await createTestRuntime("json-b");
			try {
				const importB = await envB.runtime.importJson({
					fileName: "silvius-exported.json",
					jsonText: JSON.stringify(exportedA),
				});
				expect(importB.characterId).toBeTruthy();
				const idB = importB.characterId!;

				// 5. Export from B — the cycle must be STABLE: same unknowns, same
				//    edited known values. This proves the exported card is itself a
				//    faithful input (idempotent round-trip), not a one-shot copy.
				const exportedB = await envB.runtime.exportCharacter(idB);
				const dataB = exportedB.data as Record<string, unknown>;
				expect(exportedB.source_url).toBe("https://example.com/origins/silvius");
				expect(dataB.custom_mood).toBe("brooding");
				expect((dataB.extensions as Record<string, unknown>).fav_colour).toBe("teal");
				expect(dataB.name).toBe("Silvius Renamed"); // edit persisted across re-import
				expect(dataB.description).toBe("An edited, watchful guardian.");
				expect(dataB.creator).toBe("anonymous");
				expect(dataB.character_version).toBe("1.0");
				expect((dataB.character_book as Record<string, unknown>).entries).toHaveLength(1);
			}
			finally {
				await envB.cleanup();
			}
		}
		finally {
			await envA.cleanup();
		}
	});
});

// ───────────────────────────────────────────────────────────────────────────
// Channel 2 — VTF monolith (extensions + character_book survive export→re-import)
// ───────────────────────────────────────────────────────────────────────────

/** A VTF-native character carrying unknown extension metadata and a nested
 *  `character_book` that must be PROMOTED to its own field on import. There is
 *  no stored original on this path — the field set is lossless by construction,
 *  so unknowns only survive if they live in `extensions`. */
const VTF_CONTENT: VtfCharacterContent = {
	name: "Monolithia",
	description: "A character from the native VTF format.",
	personalitySummary: "serene",
	defaultScenario: "A quiet grove.",
	firstMessage: "Leaves rustle softly.",
	mesExample: "<START>\n{{char}}: Hail, traveler.",
	mesExampleMode: "depth",
	mesExampleDepth: 4,
	alternateGreetings: ["Another opener from the grove."],
	postHistoryInstructions: "Stay terse.",
	creatorNotes: "VTF native.",
	depthPrompt: "Remember the hidden grove.",
	depthPromptDepth: 4,
	depthPromptRole: "system",
	systemPrompt: "Respond in second person.",
	tags: ["forest", "spirit"],
	extensions: {
		creator: "vtf-author",
		character_version: "2.0",
		// Unknown extension key — must survive the cycle.
		fav_colour: "teal",
		// Nested lorebook — PROMOTED to characterBook on import, then carried by
		// the exported V3 JSON's character_book field through re-import.
		character_book: { entries: [{ keys: ["grove"], content: "a hidden grove" }] },
	},
};

describe("VTF-11 — VTF monolith round-trip (extensions + character_book survive)", () => {
	beforeAll(() => setTokenCountFn((text: string) => text.length));
	afterAll(() => setTokenCountFn(() => 0));

	it("preserves extension unknowns + promoted character_book across import → edit → export → fresh re-import → export", async () => {
		const envA = await createTestRuntime("vtf-a");
		try {
			// 1. Import the monolith into runtime A.
			const importA = await envA.runtime.importJson({
				fileName: "monolithia.md",
				monolithText: packMonolith(VTF_CONTENT),
			});
			expect(importA.characterId).toBeTruthy();
			const idA = importA.characterId!;

			// The embedded character_book must have been PROMOTED to its own field
			// (the import-vtf-monolith characterization pins this at the import
			// tail; here we confirm it lands in the REAL store).
			const stored = await envA.stores.characters.getById(idA);
			expect(stored).toBeTruthy();
			expect((stored!.characterBook as Record<string, unknown>).entries).toHaveLength(1);
			expect((stored!.extensions as Record<string, unknown>).fav_colour).toBe("teal");
			expect("character_book" in (stored!.extensions as Record<string, unknown>)).toBe(false);

			// 2. Edit a known field through the real store.
			await envA.stores.characters.update(idA, {
				name: "Monolithia Renamed",
			});

			// 3. Export from A as a V3 JSON card (the monolith path has NO
			//    stored original, so this is the conversion step).
			const exportedA = await envA.runtime.exportCharacter(idA);
			const dataA = exportedA.data as Record<string, unknown>;
			expect(dataA.name).toBe("Monolithia Renamed"); // edit won
			expect((dataA.extensions as Record<string, unknown>).fav_colour).toBe("teal"); // unknown extension survived
			expect((dataA.extensions as Record<string, unknown>).creator).toBe("vtf-author"); // creator stays in extensions (Character has no separate creator field)
			expect((dataA.character_book as Record<string, unknown>).entries).toHaveLength(1); // promoted book survived export

			// 4. Re-import the exported V3 JSON into a FRESH runtime B. The
			//    monolith has now become a JSON card; the JSON channel's
			//    st_original_json preservation must carry the extension/book forward.
			const envB = await createTestRuntime("vtf-b");
			try {
				const importB = await envB.runtime.importJson({
					fileName: "monolithia-exported.json",
					jsonText: JSON.stringify(exportedA),
				});
				expect(importB.characterId).toBeTruthy();
				const idB = importB.characterId!;

				// 5. Export from B — stable cycle.
				const exportedB = await envB.runtime.exportCharacter(idB);
				const dataB = exportedB.data as Record<string, unknown>;
				expect((dataB.extensions as Record<string, unknown>).fav_colour).toBe("teal");
				expect((dataB.character_book as Record<string, unknown>).entries).toHaveLength(1);
				expect(dataB.name).toBe("Monolithia Renamed"); // edit persisted across re-import
			}
			finally {
				await envB.cleanup();
			}
		}
		finally {
			await envA.cleanup();
		}
	});
});

// Storage Unification SU-4/B: the character export boundary is the database.
// exportCharacter builds the card's `data` from stores.characters.getById —
// the row since SU-4/A removed the VTF read overlay — so every consumer that
// serializes an export (the ST JSON download, and the client-side PNG card and
// VTF monolith built from it) is generated from the database. This pin proves
// it at the real runtime boundary: a folder drifted behind the store's back
// (post-reconcile drift; SU-8 has not moved files yet) does not leak into the
// export, and the unknown-fields channel — `characters.st_original_json`
// since SU-6/B (import persists it there, export merges it back; no folder
// file is read) — stays intact.
describe("SU-4/B — character exports are generated from the database row", () => {
	beforeAll(() => setTokenCountFn((text: string) => text.length));
	afterAll(() => setTokenCountFn(() => 0));

	it("the exported card's known fields come from the row: post-pass folder drift does not change the export", async () => {
		const envA = await createTestRuntime("su4b-export-row");
		try {
			// Import the V3 card (writes the row and the st_original_json payload;
			// the drifted folder below is planted by this test), then move a known
			// field through the real store.
			const importA = await envA.runtime.importJson({
				fileName: "silvius.json",
				jsonText: JSON.stringify(V3_CARD),
			});
			const idA = importA.characterId!;
			await envA.stores.characters.update(idA, { description: "row description" });

			// Drift the folder behind the store's back: rewrite it with a different
			// name and description (everything else mirrors the imported card, so
			// name and description are the only divergences the pin can catch).
			const dir = await envA.stores.characters.resolveFolderName(idA);
			const FOLDER_DRIFT: VtfCharacterContent = {
				name: "Folder Name",
				description: "folder description",
				personalitySummary: "calm",
				defaultScenario: "A tavern at the forest's edge.",
				firstMessage: "The door creaks open.",
				mesExample: "<START>\n{{char}}: Welcome.",
				mesExampleMode: "always",
				mesExampleDepth: 4,
				alternateGreetings: ["A second opener."],
				postHistoryInstructions: "",
				creatorNotes: "Internal notes.",
				depthPrompt: "",
				depthPromptDepth: 4,
				depthPromptRole: "system",
				systemPrompt: "",
				tags: ["modern", "werewolf"],
				extensions: { creator: "anonymous", character_version: "1.0" },
			};
			await new CharacterFolder(envA.stores.content).writeVtfFolder(dir, FOLDER_DRIFT, idA);

			// The export is the row: neither drifted value leaks into the card.
			const exported = await envA.runtime.exportCharacter(idA);
			const data = exported.data as Record<string, unknown>;
			expect(data.name).toBe("Silvius"); // row wins over the drifted "Folder Name"
			expect(data.description).toBe("row description"); // row wins over the folder
			// The row's extensions (holding the card's unknowns) pass through too.
			expect((data.extensions as Record<string, unknown>).fav_colour).toBe("teal");
			// ...and the export agrees with what the application shows (getById).
			const stored = await envA.stores.characters.getById(idA);
			expect(stored?.name).toBe("Silvius");
			expect(stored?.description).toBe("row description");

			// The st_original_json unknown-fields channel (SU-6/B): the
			// import-persisted payload still merges back into the export.
			expect(exported.source_url).toBe("https://example.com/origins/silvius");
		}
		finally {
			await envA.cleanup();
		}
	});
});

// Storage Unification SU-6/B: the ST unknown-fields channel is the DATABASE
// column `characters.st_original_json`. Import persists the parsed card there;
// export merges it back — exactly the payload discipline the file-era
// `original.json` channel had (whole parsed card; current data wins for known
// fields, the original wins for everything it alone carries). No import or
// export touches a text file: a legacy original.json left on disk (pre-SU-6
// installs, until SU-8 moves it) is neither written nor read. The round-trip
// pins above stay at the SAME boundary — same values, new storage.
describe("SU-6/B — the ST unknown-fields channel is characters.st_original_json", () => {
	beforeAll(() => setTokenCountFn((text: string) => text.length));
	afterAll(() => setTokenCountFn(() => 0));

	const legacyOriginalPath = (envA: { stores: Awaited<ReturnType<typeof createRuntimeStore>> }, folder: string): string =>
		join(envA.stores.content.fileStore.dataRoot, "characters", folder, "original.json");

	it("import persists the parsed original card into st_original_json and writes no original.json file", async () => {
		const envA = await createTestRuntime("su6b-import-column");
		try {
			const importA = await envA.runtime.importJson({
				fileName: "silvius.json",
				jsonText: JSON.stringify(V3_CARD),
			});
			const idA = importA.characterId!;

			// The column holds the WHOLE parsed card, unknown fields included —
			// the lossless payload the export merges back.
			const row = envA.stores.db.$client
				.prepare("SELECT st_original_json FROM characters WHERE id = ?")
				.get(idA) as { st_original_json: string | null } | null;
			const stored = JSON.parse(row?.st_original_json ?? "null") as Record<string, unknown> | null;
			expect(stored).not.toBeNull();
			expect(stored?.source_url).toBe("https://example.com/origins/silvius");
			expect((stored?.data as Record<string, unknown>).custom_mood).toBe("brooding");

			// The import writes no text file — the folder holds media only.
			const folder = await envA.stores.characters.resolveFolderName(idA);
			expect(await Bun.file(legacyOriginalPath(envA, folder)).exists()).toBe(false);
		}
		finally {
			await envA.cleanup();
		}
	});

	it("the export merges unknowns from st_original_json — a stale legacy original.json on disk is neither read nor needed", async () => {
		const envA = await createTestRuntime("su6b-export-column");
		try {
			const importA = await envA.runtime.importJson({
				fileName: "silvius.json",
				jsonText: JSON.stringify(V3_CARD),
			});
			const idA = importA.characterId!;
			await envA.stores.characters.update(idA, { name: "Silvius Renamed" });

			// Plant a STALE legacy file behind the store's back (the pre-SU-6
			// install shape: an original.json that predates the column switch).
			// If the export still read the file, the file's stale unknowns would
			// win — the pin catches exactly that.
			const folder = await envA.stores.characters.resolveFolderName(idA);
			const legacyDir = join(envA.stores.content.fileStore.dataRoot, "characters", folder);
			await mkdir(legacyDir, { recursive: true });
			await Bun.write(legacyOriginalPath(envA, folder), JSON.stringify({
				spec: "chara_card_v3",
				data: { name: "File Name", custom_mood: "from-the-file" },
			}));

			const exported = await envA.runtime.exportCharacter(idA);
			const data = exported.data as Record<string, unknown>;
			// The column's payload merges back, not the file's.
			expect(exported.source_url).toBe("https://example.com/origins/silvius");
			expect(data.custom_mood).toBe("brooding"); // the column's value, not "from-the-file"
			expect(data.name).toBe("Silvius Renamed"); // the row still wins for known fields
		}
		finally {
			await envA.cleanup();
		}
	});

	it("a re-import over an existing character refreshes st_original_json on both update paths", async () => {
		const envA = await createTestRuntime("su6b-reimport-column");
		try {
			// `importJson` looks `existing` up by the codec's DETERMINISTIC card id
			// (a content hash — chara-card-v3 makeDeterministicId), while rows
			// created through the store carry store-generated ids. So the update /
			// skipExisting branches run exactly when a row with the card's
			// deterministic id already exists; seed that row (the raw-SQL shape
			// the store tests use) to exercise each branch at its own contract.
			// The id comes from the codec itself — one derivation source.
			const cardId = importCharacterCardV3Json(V3_CARD).character.id;
			envA.stores.db.$client.prepare(
				"INSERT INTO characters (id, name, description, first_message, alternate_greetings_json, extensions_json, tags_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			).run(cardId, "Silvius", "", "The door creaks open.", "[]", "{}", "[]", "active", "2026-12-06T00:00:00.000Z", "2026-12-06T00:00:00.000Z");
			// The HRF-4 reservation `create` makes — the update path's rename
			// check requires the character to have a directory mapping.
			await envA.stores.characterDirectory.ensureDirectory(cardId, "Silvius");
			const countRows = (): number =>
				(envA.stores.db.$client.prepare("SELECT COUNT(*) AS n FROM characters").get() as { n: number }).n;
			const readColumn = (): Record<string, unknown> | null => {
				const row = envA.stores.db.$client
					.prepare("SELECT st_original_json FROM characters WHERE id = ?")
					.get(cardId) as { st_original_json: string | null } | null;
				return JSON.parse(row?.st_original_json ?? "null") as Record<string, unknown> | null;
			};
			const before = countRows();
			expect(readColumn()).toBeNull();

			// skipExisting branch: update + column save, then an early return.
			await envA.runtime.importJson({
				fileName: "silvius.json",
				jsonText: JSON.stringify(V3_CARD),
				skipExisting: true,
			});
			expect(countRows()).toBe(before); // no duplicate character was created
			expect(readColumn()).not.toBeNull();
			expect(readColumn()?.source_url).toBe("https://example.com/origins/silvius");

			// update branch (skipExisting false): same write, then the flow
			// continues (chat, regex bundle, opening seed).
			envA.stores.db.$client.prepare("UPDATE characters SET st_original_json = NULL WHERE id = ?").run(cardId);
			expect(readColumn()).toBeNull();
			await envA.runtime.importJson({
				fileName: "silvius.json",
				jsonText: JSON.stringify(V3_CARD),
			});
			expect(countRows()).toBe(before);
			expect(readColumn()).not.toBeNull();
			expect(readColumn()?.source_url).toBe("https://example.com/origins/silvius");
		}
		finally {
			await envA.cleanup();
		}
	});
});
