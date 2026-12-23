import { describe, expect, it } from "bun:test";
import {
	LoreDraftState,
	defaultLoreDraftIdGen,
	type LoreDraftIdGen,
} from "../src/domain/coauthor/lore/lore-draft-state.js";
import type { CoauthorLoreBundle } from "@vibe-tavern/api-contracts";
import { LOREBOOK_DEFAULTS } from "@vibe-tavern/domain";

/** Deterministic id generator for assertions: lorebook_1, lore_entry_1, ... */
function deterministicIdGen(): LoreDraftIdGen {
	const counters = new Map<string, number>();
	return (prefix) => {
		const n = (counters.get(prefix) ?? 0) + 1;
		counters.set(prefix, n);
		return `${prefix}_${n}`;
	};
}

function makeDraft() {
	return new LoreDraftState({ idGen: deterministicIdGen() });
}

describe("LoreDraftState — proposal-only draft engine (CTX-L1)", () => {
	it("starts empty (Cancel / abandoned turn leaves no rows)", () => {
		const draft = makeDraft();
		expect(draft.isEmpty()).toBe(true);
		expect(draft.snapshot()).toEqual({ revision: 0, lorebooks: [], entries: [] });
	});

	it("createLorebook rejects an empty name and leaves the draft empty", async () => {
		const draft = makeDraft();
		await expect(draft.createLorebook({ name: "   " })).rejects.toThrow(/name must not be empty/);
		expect(draft.isEmpty()).toBe(true);
	});

	it("applies lorebook defaults (scopeType=character, enabled, empty description)", async () => {
		const draft = makeDraft();
		const bundle = await draft.createLorebook({ name: "World Lore" });
		expect(bundle.lorebooks).toHaveLength(1);
		expect(bundle.lorebooks[0]).toEqual({
			id: "lorebook_1",
			name: "World Lore",
			description: "",
			scopeType: "entity",
			enabled: true,
			scanDepth: LOREBOOK_DEFAULTS.scanDepth,
			tokenBudget: LOREBOOK_DEFAULTS.tokenBudget,
			recursiveScanning: LOREBOOK_DEFAULTS.recursiveScanning,
		});
	});

	it("createLorebook honors explicitly-passed activation params (CE-A1)", async () => {
		const draft = makeDraft();
		const bundle = await draft.createLorebook({ name: "Tuned", scanDepth: 25, tokenBudget: 2048, recursiveScanning: true });
		expect(bundle.lorebooks[0]).toMatchObject({
			scanDepth: 25,
			tokenBudget: 2048,
			recursiveScanning: true,
		});
	});

	it("applies entry defaults (before_char / depth 4 / keys [] / constant false)", async () => {
		const draft = makeDraft();
		await draft.createLorebook({ name: "Book" });
		const bundle = await draft.createLoreEntry({ lorebookId: "lorebook_1" });
		expect(bundle.entries).toHaveLength(1);
		expect(bundle.entries[0]).toMatchObject({
			id: "lore_entry_1",
			lorebookId: "lorebook_1",
			title: "",
			content: "",
			keys: [],
			secondaryKeys: [],
			constant: false,
			position: "before_char",
			depth: 4,
			logic: "and_any",
			enabled: true,
		});
	});

	it("increments a monotonic revision with every cumulative mutation snapshot", async () => {
		const draft = makeDraft();
		const first = await draft.createLorebook({ name: "Book" });
		const second = await draft.createLoreEntry({ lorebookId: "lorebook_1" });
		expect(first.revision).toBe(1);
		expect(second.revision).toBe(2);
		expect(draft.snapshot().revision).toBe(2);
	});

	it("returns the COMPLETE cumulative bundle from every mutation", async () => {
		const draft = makeDraft();
		const b1 = await draft.createLorebook({ name: "Book A" });
		expect(b1.lorebooks).toHaveLength(1);
		expect(b1.entries).toHaveLength(0);

		const b2 = await draft.createLoreEntry({ lorebookId: "lorebook_1", title: "Entry 1" });
		// The entry bundle still carries the lorebook from the earlier call —
		// aggregation can never discard earlier entries or fields.
		expect(b2.lorebooks).toHaveLength(1);
		expect(b2.entries).toHaveLength(1);
		expect(b2.lorebooks[0].name).toBe("Book A");

		const b3 = await draft.createLorebook({ name: "Book B" });
		expect(b3.lorebooks).toHaveLength(2);
		expect(b3.entries).toHaveLength(1);
	});

	it("rejects create_lore_entry with a missing parent lorebook (missing-parent)", async () => {
		const draft = makeDraft();
		await expect(draft.createLoreEntry({ lorebookId: "nope", title: "X" })).rejects.toThrow(
			/parent lorebook 'nope' does not exist/,
		);
		expect(draft.snapshot().entries).toHaveLength(0);
	});

	it("dependent calls compose: entry resolves the lorebook drafted earlier in the turn", async () => {
		const draft = makeDraft();
		await draft.createLorebook({ name: "Book" });
		// lorebook_1 was allocated by the prior call; the entry depends on it.
		const bundle = await draft.createLoreEntry({ lorebookId: "lorebook_1" });
		expect(bundle.entries[0].lorebookId).toBe("lorebook_1");
	});

	it("a failed call rejects without corrupting prior state or reusing its revision", async () => {
		const draft = makeDraft();
		await draft.createLorebook({ name: "Book" });
		// A missing parent must not change the last good draft graph.
		await expect(draft.createLoreEntry({ lorebookId: "ghost" })).rejects.toThrow();
		// A subsequent valid call must still succeed against the last good state.
		const bundle = await draft.createLoreEntry({ lorebookId: "lorebook_1", title: "After fail" });
		expect(bundle.lorebooks).toHaveLength(1);
		expect(bundle.entries).toHaveLength(1);
		expect(bundle.entries[0].title).toBe("After fail");
		expect(bundle.revision).toBe(3);
	});

	it("same-step mutations compose in call order", async () => {
		const draft = makeDraft();
		// Issue both without awaiting; ids and snapshots must follow call order.
		const [b1, b2] = await Promise.all([
			draft.createLorebook({ name: "First" }),
			draft.createLorebook({ name: "Second" }),
		]);
		expect(b1.lorebooks).toHaveLength(1);
		// The second snapshot includes the first mutation's state.
		expect(b2.lorebooks).toHaveLength(2);
		// Final state has both books, in insertion order.
		const names = draft.snapshot().lorebooks.map((lb) => lb.name);
		expect(names).toEqual(["First", "Second"]);
	});

	it("setLoreActivation updates activation fields and rejects a missing entry", async () => {
		const draft = makeDraft();
		await draft.createLorebook({ name: "Book" });
		await draft.createLoreEntry({ lorebookId: "lorebook_1" });
		const bundle = await draft.setLoreActivation({ entryId: "lore_entry_1", constant: true });
		expect(bundle.entries[0].constant).toBe(true);
		await expect(draft.setLoreActivation({ entryId: "ghost" })).rejects.toThrow(
			/entry 'ghost' does not exist/,
		);
	});

	it("snapshots are stable: an earlier snapshot is unchanged after a later mutation (immutable replace)", async () => {
		const draft = makeDraft();
		await draft.createLorebook({ name: "Book" });
		await draft.createLoreEntry({ lorebookId: "lorebook_1" });
		const before: CoauthorLoreBundle = draft.snapshot();
		expect(before.entries[0].constant).toBe(false);
		// Mutate activation AFTER capturing the snapshot.
		await draft.setLoreActivation({ entryId: "lore_entry_1", constant: true });
		// The earlier snapshot must NOT have been retroactively mutated.
		expect(before.entries[0].constant).toBe(false);
		expect(draft.snapshot().entries[0].constant).toBe(true);
	});

	it("defaultLoreDraftIdGen produces prefix-tagged unique ids", () => {
		const gen = defaultLoreDraftIdGen();
		const lb = gen("lorebook");
		const le = gen("lore_entry");
		expect(lb).toMatch(/^lorebook_[0-9a-f]{12}$/);
		expect(le).toMatch(/^lore_entry_[0-9a-f]{12}$/);
		expect(lb).not.toBe(le);
	});
});

describe("LoreDraftState — AI-delegation updates (CTX-L2b)", () => {
	it("setLoreEntryContent replaces an entry's content (immutable replace)", async () => {
		const draft = makeDraft();
		await draft.createLorebook({ name: "LB" });
		await draft.createLoreEntry({ lorebookId: "lorebook_1", title: "T" });
		const snap1 = draft.snapshot();

		const snap2 = await draft.setLoreEntryContent({ entryId: "lore_entry_1", content: "AI-generated prose." });
		expect(snap2.entries[0]!.content).toBe("AI-generated prose.");
		// Immutable replace: the earlier snapshot is unaffected (skeleton started empty).
		expect(snap1.entries[0]!.content).toBe("");
	});

	it("setLoreEntryContent rejects a missing entry", async () => {
		const draft = makeDraft();
		await expect(draft.setLoreEntryContent({ entryId: "ghost", content: "x" })).rejects.toThrow(
			/entry 'ghost' does not exist/,
		);
	});

	it("setLoreEntryKeys replaces primary keys and optional secondary keys", async () => {
		const draft = makeDraft();
		await draft.createLorebook({ name: "LB" });
		await draft.createLoreEntry({ lorebookId: "lorebook_1" });

		const snap = await draft.setLoreEntryKeys({
			entryId: "lore_entry_1",
			keys: ["Vex", "commander"],
			secondaryKeys: ["fleet", "rank"],
		});
		expect(snap.entries[0]!.keys).toEqual(["Vex", "commander"]);
		expect(snap.entries[0]!.secondaryKeys).toEqual(["fleet", "rank"]);
	});

	it("setLoreEntryKeys without secondaryKeys leaves secondaryKeys untouched", async () => {
		const draft = makeDraft();
		await draft.createLorebook({ name: "LB" });
		await draft.createLoreEntry({ lorebookId: "lorebook_1" });
		// Seed existing secondary keys via setLoreEntryKeys itself (createLoreEntry is a skeleton now).
		await draft.setLoreEntryKeys({ entryId: "lore_entry_1", keys: [], secondaryKeys: ["keep"] });
		const snap = await draft.setLoreEntryKeys({ entryId: "lore_entry_1", keys: ["a"] });
		expect(snap.entries[0]!.keys).toEqual(["a"]);
		expect(snap.entries[0]!.secondaryKeys).toEqual(["keep"]);
	});

	it("setLoreEntryKeys rejects a missing entry", async () => {
		const draft = makeDraft();
		await expect(draft.setLoreEntryKeys({ entryId: "ghost", keys: [] })).rejects.toThrow(
			/entry 'ghost' does not exist/,
		);
	});
});

describe("LoreDraftState — edit + import (CE-B1)", () => {
	it("importLorebook / importEntry upsert a node badged mode:'edit'", async () => {
		const draft = makeDraft();
		const bundle = await draft.importLorebook({
			id: "lb_persisted", name: "Old", description: "d",
			scopeType: "entity", enabled: true, scanDepth: 5, tokenBudget: 500, recursiveScanning: true,
		});
		expect(bundle.lorebooks[0]).toMatchObject({ id: "lb_persisted", name: "Old", mode: "edit" });
		expect(draft.hasLorebook("lb_persisted")).toBe(true);

		const e = await draft.importEntry({
			id: "le_persisted", lorebookId: "lb_persisted", title: "T", content: "c",
			keys: ["k"], secondaryKeys: [], constant: true, position: "before_char",
			depth: 4, logic: "and_all", enabled: true,
		});
		expect(e.entries[0]).toMatchObject({ id: "le_persisted", logic: "and_all", mode: "edit", parentMode: "persisted" });
		expect(draft.hasEntry("le_persisted")).toBe(true);
	});

	it("derives review changes once from persisted baselines and creation defaults", async () => {
		const draft = makeDraft();
		const imported = await draft.importEntry({
			id: "le_persisted", lorebookId: "lb_persisted", title: "T", content: "c",
			keys: ["k"], secondaryKeys: [], constant: false, position: "before_char",
			depth: 4, logic: "and_any", enabled: true, priority: 10, stickyWindow: 0,
		});
		// Importing state alone is not an edit, so no unchanged persisted field is listed.
		expect(imported.entries[0]!.settingChanges).toBeUndefined();

		const edited = await draft.editLoreEntry({ id: "le_persisted", stickyWindow: 3 });
		expect(edited.entries[0]!.settingChanges).toEqual({
			stickyWindow: { oldValue: 0, newValue: 3 },
		});
		expect(edited.entries[0]!.settingChanges?.priority).toBeUndefined();

		await draft.createLorebook({ name: "New" });
		const newEntry = await draft.createLoreEntry({ lorebookId: "lorebook_1" });
		expect(newEntry.entries.find((entry) => entry.id === "lore_entry_1")!.settingChanges).toBeUndefined();
		const tuned = await draft.editLoreEntry({ id: "lore_entry_1", probability: 50 });
		expect(tuned.entries.find((entry) => entry.id === "lore_entry_1")!.settingChanges).toEqual({
			probability: { oldValue: 100, newValue: 50 },
		});
	});

	it("re-importing the same id replaces the node (idempotent)", async () => {
		const draft = makeDraft();
		await draft.importLorebook({ id: "lb_x", name: "A", description: "", scopeType: "entity", enabled: true, scanDepth: 10, tokenBudget: 1000, recursiveScanning: false });
		const bundle = await draft.importLorebook({ id: "lb_x", name: "B", description: "", scopeType: "entity", enabled: true, scanDepth: 10, tokenBudget: 1000, recursiveScanning: false });
		expect(bundle.lorebooks).toHaveLength(1);
		expect(bundle.lorebooks[0]!.name).toBe("B");
	});

	it("editLorebook patches only the supplied fields and preserves mode:'create'", async () => {
		const draft = makeDraft();
		await draft.createLorebook({ name: "Original" });
		const snap0 = draft.snapshot();
		const bundle = await draft.editLorebook({ id: "lorebook_1", name: "Renamed", scanDepth: 7 });
		expect(bundle.lorebooks[0]).toMatchObject({ id: "lorebook_1", name: "Renamed", scanDepth: 7 });
		// Untouched fields preserved.
		expect(bundle.lorebooks[0]!.tokenBudget).toBe(LOREBOOK_DEFAULTS.tokenBudget);
		// A created node has no mode (omitted = create).
		expect(bundle.lorebooks[0]!.mode).toBeUndefined();
		// Immutable replace: the pre-edit snapshot is unaffected.
		expect(snap0.lorebooks[0]!.name).toBe("Original");
	});

	it("editLorebook on an imported node preserves mode:'edit'", async () => {
		const draft = makeDraft();
		await draft.importLorebook({ id: "lb_p", name: "A", description: "", scopeType: "global", enabled: true, scanDepth: 10, tokenBudget: 1000, recursiveScanning: false });
		const bundle = await draft.editLorebook({ id: "lb_p", name: "B" });
		expect(bundle.lorebooks[0]).toMatchObject({ id: "lb_p", name: "B", mode: "edit" });
	});

	it("editLoreEntry patches title + activation + logic, preserves mode, leaves keys/content untouched", async () => {
		const draft = makeDraft();
		await draft.createLorebook({ name: "LB" });
		await draft.createLoreEntry({ lorebookId: "lorebook_1", title: "Old" });
		await draft.setLoreEntryContent({ entryId: "lore_entry_1", content: "prose" });
		await draft.setLoreEntryKeys({ entryId: "lore_entry_1", keys: ["keep"] });
		const bundle = await draft.editLoreEntry({ id: "lore_entry_1", title: "New", logic: "not_any", constant: true, depth: 9 });
		const e = bundle.entries[0]!;
		expect(e).toMatchObject({ id: "lore_entry_1", title: "New", logic: "not_any", constant: true, depth: 9 });
		// Keys/content are NOT touched by editLoreEntry (delegate-only).
		expect(e.content).toBe("prose");
		expect(e.keys).toEqual(["keep"]);
		expect(e.mode).toBeUndefined();
	});

	it("COAUTHOR_LORE_FULL_SETTINGS: createLorebook carries every book settings field; absent fields stay off the node", async () => {
		const draft = makeDraft();
		const bundle = await draft.createLorebook({
			name: "Full Book",
			description: "d",
			scopeType: "chat",
			enabled: false,
			scanDepth: 12,
			tokenBudget: 777,
			tokenBudgetPercent: 25,
			tokenBudgetCap: 3000,
			recursiveScanning: true,
			useGroupScoring: true,
			caseSensitive: true,
			matchWholeWords: true,
			maxRecursionSteps: 4,
			includeNames: false,
			minActivations: 2,
			minActivationsDepthMax: 30,
			overflowAlert: true,
			characterStrategy: 2,
		});
		expect(bundle.lorebooks[0]).toMatchObject({
			tokenBudgetPercent: 25, tokenBudgetCap: 3000, useGroupScoring: true,
			caseSensitive: true, matchWholeWords: true, maxRecursionSteps: 4,
			includeNames: false, minActivations: 2, minActivationsDepthMax: 30,
			overflowAlert: true, characterStrategy: 2, scopeType: "chat", enabled: false,
		});
		// Absent fields stay OFF the node (Apply fills the store create defaults).
		const minimal = await draft.createLorebook({ name: "Minimal" });
		expect(minimal.lorebooks[1]!.tokenBudgetPercent).toBeUndefined();
		expect(minimal.lorebooks[1]!.includeNames).toBeUndefined();
	});

	it("COAUTHOR_LORE_FULL_SETTINGS: createLoreEntry carries every entry settings field", async () => {
		const draft = makeDraft();
		await draft.createLorebook({ name: "Book" });
		const bundle = await draft.createLoreEntry({
			lorebookId: "lorebook_1",
			title: "T", constant: true, position: "at_depth", depth: 9, logic: "not_all", enabled: true,
			priority: 42, probability: 77, ignoreBudget: true, role: "assistant",
			groupName: "squad", groupWeight: 55, prioritizeInclusion: true,
			useGroupScoring: true, excludeRecursion: true, preventRecursion: true,
			delayUntilRecursion: true, recursionLevel: 4, scanDepthOverride: 9,
			caseSensitive: true, matchWholeWords: true, caseFormsKeys: ["дракон"],
			characterFilter: [{ id: null, name: "Alice" }], characterFilterExclude: true,
			matchSources: ["chat_messages", "scenario"],
			stickyWindow: 3, cooldownWindow: 5, minChatMessages: 2,
		});
		expect(bundle.entries[0]).toMatchObject({
			priority: 42, probability: 77, ignoreBudget: true, role: "assistant",
			groupName: "squad", groupWeight: 55, prioritizeInclusion: true,
			useGroupScoring: true, excludeRecursion: true, preventRecursion: true,
			delayUntilRecursion: true, recursionLevel: 4, scanDepthOverride: 9,
			caseSensitive: true, matchWholeWords: true, caseFormsKeys: ["дракон"],
			characterFilter: [{ id: null, name: "Alice" }], characterFilterExclude: true,
			matchSources: ["chat_messages", "scenario"],
			stickyWindow: 3, cooldownWindow: 5, minChatMessages: 2,
		});
	});

	it("COAUTHOR_LORE_FULL_SETTINGS: editLorebook / editLoreEntry patch the new fields (null kept, undefined skipped)", async () => {
		const draft = makeDraft();
		await draft.createLorebook({ name: "Book" });
		const book = await draft.editLorebook({ id: "lorebook_1", tokenBudgetPercent: 60, includeNames: true, characterStrategy: 0 });
		expect(book.lorebooks[0]).toMatchObject({ tokenBudgetPercent: 60, includeNames: true, characterStrategy: 0 });

		await draft.createLoreEntry({ lorebookId: "lorebook_1" });
		const entry = await draft.editLoreEntry({
			id: "lore_entry_1",
			probability: 30, stickyWindow: 4, useGroupScoring: null, scanDepthOverride: null,
			characterFilter: [{ id: null, name: "Alice" }], matchSources: ["persona_desc"],
		});
		const e = entry.entries[0]!;
		// Tri-state null IS a value — an explicit override, not "unset".
		expect(e.useGroupScoring).toBeNull();
		expect(e.scanDepthOverride).toBeNull();
		expect(e).toMatchObject({ probability: 30, stickyWindow: 4, matchSources: ["persona_desc"] });
		// Fields NOT supplied keep their prior value (undefined = skip).
		expect(e.cooldownWindow).toBeUndefined();
		expect(e.minChatMessages).toBeUndefined();
	});

	it("editLorebook / editLoreEntry reject a missing id", async () => {
		const draft = makeDraft();
		await expect(draft.editLorebook({ id: "ghost" })).rejects.toThrow(/lorebook 'ghost' does not exist/);
		await expect(draft.editLoreEntry({ id: "ghost" })).rejects.toThrow(/entry 'ghost' does not exist/);
	});

	it("addLoreEntry creates an entry under a lorebook NOT in the draft (no parent check)", async () => {
		const draft = makeDraft();
		// lorebook_persisted is NOT in the draft — addLoreEntry trusts the caller
		// (the tool layer validated it via the entity lookup).
		const bundle = await draft.addLoreEntry({ lorebookId: "lorebook_persisted", title: "New entry", logic: "and_all" });
		expect(bundle.entries).toHaveLength(1);
		expect(bundle.entries[0]).toMatchObject({ id: "lore_entry_1", lorebookId: "lorebook_persisted", title: "New entry", logic: "and_all" });
		expect(bundle.entries[0]!.mode).toBeUndefined();
		// A create-style entry starts as a skeleton (delegate-only content/keys).
		expect(bundle.entries[0]!.content).toBe("");
		expect(bundle.entries[0]!.keys).toEqual([]);
	});
});

describe("LoreDraftState — field-baseline derivation (owner decision 2026-12-23)", () => {
	/** A full imported-entry fixture with stickyWindow defined, so baselines compare defined keys. */
	function importedEntry(content: string) {
		return {
			id: "le_fb", lorebookId: "lb_p", title: "T", content,
			keys: ["k"], secondaryKeys: [], constant: false, position: "before_char",
			depth: 4, logic: "and_any", enabled: true, priority: 10, stickyWindow: 0,
		};
	}

	it("an imported entry whose content the co-author rewrote carries fieldBaselines with exactly content and the imported content", async () => {
		const draft = makeDraft();
		await draft.importEntry(importedEntry("imported prose"));
		const bundle = await draft.setLoreEntryContent({ entryId: "le_fb", content: "rewritten prose" });
		const e = bundle.entries[0]!;
		expect(e.fieldBaselines).toEqual({ content: "imported prose" });
		expect(e.content).toBe("rewritten prose");
	});

	it("an imported lorebook left as it was carries an EMPTY fieldBaselines map (Apply writes nothing for it)", async () => {
		const draft = makeDraft();
		const bundle = await draft.importLorebook({
			id: "lb_fb", name: "Old", description: "d",
			scopeType: "entity", enabled: true, scanDepth: 5, tokenBudget: 500, recursiveScanning: true,
		});
		expect(bundle.lorebooks[0]!.fieldBaselines).toEqual({});
	});

	it("a created node carries no fieldBaselines (Apply writes it whole, as before)", async () => {
		const draft = makeDraft();
		const bookBundle = await draft.createLorebook({ name: "New" });
		expect(bookBundle.lorebooks[0]!.fieldBaselines).toBeUndefined();
		await draft.createLoreEntry({ lorebookId: "lorebook_1" });
		const entryBundle = draft.snapshot();
		expect(entryBundle.entries[0]!.fieldBaselines).toBeUndefined();
	});

	it("a node imported twice baselines against the SECOND import's values", async () => {
		const draft = makeDraft();
		await draft.importEntry(importedEntry("first import"));
		await draft.importEntry(importedEntry("second import"));
		const bundle = await draft.setLoreEntryContent({ entryId: "le_fb", content: "rewritten" });
		expect(bundle.entries[0]!.fieldBaselines).toEqual({ content: "second import" });
	});

	it("an imported node's own settings edit carries BOTH derivations: settingChanges for the review, fieldBaselines for Apply", async () => {
		const draft = makeDraft();
		await draft.importEntry(importedEntry("prose"));
		const bundle = await draft.editLoreEntry({ id: "le_fb", stickyWindow: 3 });
		const e = bundle.entries[0]!;
		// settingChanges keeps its exact values (review UI semantics — defaults-resolved oldValue).
		expect(e.settingChanges).toEqual({ stickyWindow: { oldValue: 0, newValue: 3 } });
		// fieldBaselines carries the RAW import value (Apply semantics — the exact row value at import).
		expect(e.fieldBaselines).toEqual({ stickyWindow: 0 });
	});
});
