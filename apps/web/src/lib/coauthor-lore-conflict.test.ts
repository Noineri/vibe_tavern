/**
 * The lore-conflict refusal's list builder (owner decision 2026-12-23) — one
 * case per shape: the titled entry, the untitled one (its id), the lorebook's
 * name in «quotes» (the house quoting for names — `lore_overflow_toast`), the
 * unnamed lorebook (the review's own fallback word), a setting the review
 * labels, the review's own `keys`/`secondaryKeys` words, the review's four
 * refusal-read words (an entry's `title`/`content`, a lorebook's
 * `name`/`description` — never the raw field name inside a Russian sentence),
 * a field the review words no label for (its raw name — the review's
 * `ChangedSettings` fallback), and the "; " join. Pure — no doubles, no DOM.
 */

import { describe, expect, it } from "bun:test";
import { coauthorLoreConflictList, type CoauthorLoreConflictLabels } from "./coauthor-lore-conflict.js";

const LABELS: CoauthorLoreConflictLabels = {
	keys: "Keys",
	secondaryKeys: "Alt",
	lorebook: "Lorebook",
	entryTitle: "Title",
	entryContent: "Content",
	lorebookName: "Name",
	lorebookDescription: "Description",
	lorebookSettingLabels: { enabled: "Enabled", scanDepth: "Scan depth" },
	entrySettingLabels: { position: "Position", depth: "Depth", enabled: "Enabled" },
};

describe("coauthorLoreConflictList", () => {
	it("a titled entry: its title, a colon, the field's word", () => {
		expect(coauthorLoreConflictList([{ kind: "entry", id: "e1", title: "Eldoria", field: "content" }], LABELS))
			.toBe("Eldoria: Content");
	});

	it("an untitled entry: its id stands in for the title", () => {
		expect(coauthorLoreConflictList([{ kind: "entry", id: "e9", title: "", field: "content" }], LABELS))
			.toBe("e9: Content");
	});

	it("a lorebook: its name in «quotes»", () => {
		expect(coauthorLoreConflictList([{ kind: "lorebook", id: "lb1", title: "World Lore", field: "enabled" }], LABELS))
			.toBe("«World Lore»: Enabled");
	});

	it("an unnamed lorebook: the review's own fallback word in «quotes»", () => {
		expect(coauthorLoreConflictList([{ kind: "lorebook", id: "lb2", title: "", field: "scanDepth" }], LABELS))
			.toBe("«Lorebook»: Scan depth");
	});

	it("a setting the review labels: the review's word", () => {
		expect(coauthorLoreConflictList([{ kind: "entry", id: "e1", title: "Eldoria", field: "position" }], LABELS))
			.toBe("Eldoria: Position");
	});

	it("the keys fields: the review's own words for them", () => {
		expect(coauthorLoreConflictList([{ kind: "entry", id: "e1", title: "Eldoria", field: "keys" }], LABELS))
			.toBe("Eldoria: Keys");
		expect(coauthorLoreConflictList([{ kind: "entry", id: "e1", title: "Eldoria", field: "secondaryKeys" }], LABELS))
			.toBe("Eldoria: Alt");
	});

	it("an entry's title and content: the review's words for them", () => {
		expect(coauthorLoreConflictList([{ kind: "entry", id: "e1", title: "Eldoria", field: "title" }], LABELS))
			.toBe("Eldoria: Title");
		expect(coauthorLoreConflictList([{ kind: "entry", id: "e1", title: "Eldoria", field: "content" }], LABELS))
			.toBe("Eldoria: Content");
	});

	it("a lorebook's name and description: the review's words for them", () => {
		expect(coauthorLoreConflictList([{ kind: "lorebook", id: "lb1", title: "World Lore", field: "name" }], LABELS))
			.toBe("«World Lore»: Name");
		expect(coauthorLoreConflictList([{ kind: "lorebook", id: "lb1", title: "World Lore", field: "description" }], LABELS))
			.toBe("«World Lore»: Description");
	});

	it("a field the review words no label for: by its name", () => {
		expect(coauthorLoreConflictList([{ kind: "entry", id: "e1", title: "Eldoria", field: "sortOrder" }], LABELS))
			.toBe("Eldoria: sortOrder");
	});

	it("several conflicts: joined by \"; \"", () => {
		expect(coauthorLoreConflictList([
			{ kind: "lorebook", id: "lb1", title: "World Lore", field: "enabled" },
			{ kind: "entry", id: "e1", title: "Eldoria", field: "content" },
		], LABELS)).toBe("«World Lore»: Enabled; Eldoria: Content");
	});
});
