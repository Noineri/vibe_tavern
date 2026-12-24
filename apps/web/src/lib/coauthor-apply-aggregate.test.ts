/**
 * CA-11.1 — coauthor-apply-aggregate (pure).
 *
 * Pins the aggregation that turns a co-author turn's tool activities into
 * (a) the proposed editor body (for the reviewing diff) and (b) the Apply
 * request sent to the CA-7 backend. The Apply request shape is the
 * load-bearing contract: the backend never sees AI SDK tool shapes, only the
 * canonical character fields, so a wrong aggregation = a wrong Apply.
 *
 * Covers: profile-only (cumulative checkpoints — the last proposed profile
 * already contains every earlier op), greeting edit (primary +
 * alternate), add_alt_greeting (append), mixed profile+greetings, sequential
 * dependent greeting calls, no-proposal fallthrough, exclusion of
 * streaming/error placeholders, and args-neutrality (operation input is
 * display-only, never read by aggregation).
 */
import { describe, it, expect } from "bun:test";
import type { BuildCharacterDraft, CoauthorCardBaseline, CoauthorLoreBundle } from "@vibe-tavern/api-contracts";
import { normalizeTrackerTemplate, type TrackerTemplate } from "@vibe-tavern/domain";
import { parseProfileMd } from "@vibe-tavern/db/codecs";
import { aggregateCoauthorProposal, buildPartialApplyRequest } from "./coauthor-apply-aggregate.js";
import type { CoauthorToolActivity } from "../stores/coauthor-turn-store.js";
import { draftToBody } from "../components/build/editors/vibe-md-sync.js";
import { buildLineDiff } from "../components/shared/TextDiffPreview.js";
import { mergeSelectedBody, allHunkIds, groupHunks } from "./coauthor-hunk-merge.js";

function baseDraft(over: Partial<BuildCharacterDraft> = {}): BuildCharacterDraft {
	return {
		name: "Kira",
		description: "Calm weaver.",
		firstMessage: "Hello, fly.",
		mesExample: "{{char}}: *nods*",
		mesExampleMode: "always",
		mesExampleDepth: 4,
		scenario: "A cave.",
		personalitySummary: "",
		systemPrompt: "",
		alternateGreetings: ["Alt one."],
		postHistoryInstructions: "",
		creatorNotes: "",
		depthPrompt: "",
		depthPromptDepth: 4,
		depthPromptRole: "system",
		tags: ["oc"],
		...over,
	};
}

/** A canonical profile.md string (what write_profile's backend execute returns). */
function profileMd(personality: string, scenario: string, examples: string, name = "Kira"): string {
	return [
		"---",
		`name: ${name}`,
		"tags: [oc]",
		"---",
		"",
		"# PERSONALITY",
		personality,
		"",
		"# SCENARIO",
		scenario,
		"",
		"# EXAMPLES",
		examples,
		"",
	].join("\n");
}

function profileActivity(toolCallId: string, proposed: string, summary = "Made personality assertive."): CoauthorToolActivity {
	return { toolCallId, toolName: "write_profile", status: "done", target: "profile", proposed, summary };
}

function editGreetingActivity(toolCallId: string, index: number, content: string, summary = "Tweaked greeting."): CoauthorToolActivity {
	return { toolCallId, toolName: "edit_greeting", status: "done", target: "greeting", greetingIndex: index, proposed: content, summary };
}

function addGreetingActivity(toolCallId: string, content: string, summary = "Added an alt."): CoauthorToolActivity {
	return { toolCallId, toolName: "add_alt_greeting", status: "done", target: "greeting", isAdd: true, proposed: content, summary };
}

/** CTX-L3: a lore_bundle activity carrying the complete cumulative draft. */
function loreActivity(toolCallId: string, lbundle: CoauthorLoreBundle, summary = "Drafted lore."): CoauthorToolActivity {
	return { toolCallId, toolName: "create_lore_entry", status: "done", loreBundle: lbundle, summary };
}

function sampleLoreBundle(over: Partial<CoauthorLoreBundle> = {}): CoauthorLoreBundle {
	return {
		lorebooks: [{ id: "lb1", name: "World Lore", description: "", scopeType: "global", enabled: true }],
		entries: [{ id: "e1", lorebookId: "lb1", title: "A", content: "c", keys: ["k"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true }],
		...over,
	};
}

/** CTX-S6: a read_skill_file activity — `done` with a `readPath`, but NO
 *  target/proposed, so it must never enter proposal aggregation. */
function readActivity(toolCallId: string, path: string): CoauthorToolActivity {
	return { toolCallId, toolName: "read_skill_file", status: "done", readPath: path };
}

function trackerTemplate(sceneKey: string): TrackerTemplate {
	const template = normalizeTrackerTemplate({
		version: 1,
		scene: { enabled: true, config: { schema: { [sceneKey]: { $type: "string" } } } },
	});
	if (!template) throw new Error("Expected fixture tracker template to normalize");
	return template;
}

function trackerTemplateActivity(toolCallId: string, template: TrackerTemplate, summary = "Drafted a tracker template."): CoauthorToolActivity {
	return { toolCallId, toolName: "set_tracker_template", status: "done", trackerTemplate: template, summary };
}

// ── Field-baseline Apply (owner decision 2026-12-23): the card digests ride
//    every proposal-carrying result; the proposal keeps the FIRST one in call
//    order and hands it back through both request builders. ──────────────────
const baselineA: CoauthorCardBaseline = { profile: { name: "digest-a" }, greetings: [], trackerTemplate: null };
const baselineB: CoauthorCardBaseline = { profile: { name: "digest-b" }, greetings: ["digest-g"], trackerTemplate: null };

describe("aggregateCoauthorProposal — the card baseline (field-baseline Apply)", () => {
	it("the proposal and the applyRequest carry the baseline when an activity does", () => {
		const proposed = profileMd("Bold and direct.", "A cave.", "{{char}}: *nods*");
		const activity: CoauthorToolActivity = { ...profileActivity("t1", proposed), cardBaseline: baselineA };
		const result = aggregateCoauthorProposal([activity], baseDraft());
		expect(result.cardBaseline).toEqual(baselineA);
		expect(result.applyRequest.cardBaseline).toEqual(baselineA);
		expect(result.applyRequest.profileMd).toBe(proposed);
	});

	it("a tracker-template proposal's baseline reaches the request too", () => {
		const activity: CoauthorToolActivity = { ...trackerTemplateActivity("t1", trackerTemplate("mood")), cardBaseline: baselineA };
		const result = aggregateCoauthorProposal([activity], baseDraft());
		expect(result.cardBaseline).toEqual(baselineA);
		expect(result.applyRequest.cardBaseline).toEqual(baselineA);
	});

	it("neither the proposal nor the request carries one when no activity does (a pre-decision review)", () => {
		const proposed = profileMd("Bold and direct.", "A cave.", "{{char}}: *nods*");
		const result = aggregateCoauthorProposal([profileActivity("t1", proposed)], baseDraft());
		expect(result.cardBaseline).toBeUndefined();
		expect(result.applyRequest.cardBaseline).toBeUndefined();
	});

	it("the FIRST proposal-carrying activity in call order is the one read", () => {
		// Within one turn every proposal-carrying result carries the same
		// baseline object; the aggregate reads the first in call order — pinned
		// here with two DIFFERENT digests so a wrong pick (last, or a mid-turn
		// one) cannot pass.
		const afterProfile = profileMd("Bold and direct.", "A cave.", "{{char}}: *nods*");
		const result = aggregateCoauthorProposal(
			[
				{ ...profileActivity("t1", afterProfile), cardBaseline: baselineA },
				{ ...editGreetingActivity("t2", 0, "Welcome, morsel."), cardBaseline: baselineB },
			],
			baseDraft(),
		);
		expect(result.cardBaseline).toEqual(baselineA);
		expect(result.applyRequest.cardBaseline).toEqual(baselineA);
	});

	it("a lore activity carries no baseline and never displaces the proposal's own", () => {
		const proposed = profileMd("Fierce.", "A cave.", "{{char}}: *grins*");
		const result = aggregateCoauthorProposal(
			[
				loreActivity("t1", sampleLoreBundle()),
				{ ...profileActivity("t2", proposed), cardBaseline: baselineA },
			],
			baseDraft(),
		);
		expect(result.cardBaseline).toEqual(baselineA);
		expect(result.applyRequest.cardBaseline).toEqual(baselineA);
	});

	it("buildPartialApplyRequest copies the baseline onto the rebuilt request", () => {
		const draft = baseDraft();
		const proposed = profileMd("Fierce.", "A cave at dusk.", "{{char}}: *grins*");
		const base = aggregateCoauthorProposal(
			[{ ...profileActivity("t1", proposed), cardBaseline: baselineA }],
			draft,
		);
		const diff = buildLineDiff(draftToBody(draft), draftToBody(base.proposedDraft));
		const hunks = groupHunks(diff);
		// Even with hunks REJECTED the rebuilt request keeps the baseline — it
		// describes the card the turn started from, not the user's selection.
		const req = buildPartialApplyRequest(mergeSelectedBody(diff, new Set(hunks.slice(0, 1).map((h) => h.id))), base);
		expect(req.cardBaseline).toEqual(baselineA);
		const wholesale = buildPartialApplyRequest(mergeSelectedBody(diff, allHunkIds(hunks)), base);
		expect(wholesale.cardBaseline).toEqual(baselineA);
	});

	it("a partial request over a pre-decision proposal carries no baseline", () => {
		const draft = baseDraft();
		const proposed = profileMd("Fierce.", "A cave.", "{{char}}: *grins*");
		const base = aggregateCoauthorProposal([profileActivity("t1", proposed)], draft);
		const diff = buildLineDiff(draftToBody(draft), draftToBody(base.proposedDraft));
		const req = buildPartialApplyRequest(mergeSelectedBody(diff), base);
		expect(req.cardBaseline).toBeUndefined();
	});
});

describe("aggregateCoauthorProposal — read_skill_file isolation (CTX-S6)", () => {
	it("reads never count as a proposal on their own", () => {
		const result = aggregateCoauthorProposal([
			readActivity("r1", "general-writing/SKILL.md"),
			readActivity("r2", "general-writing/references/rules.md"),
		], baseDraft());
		expect(result.hasProposal).toBe(false);
		expect(result.applyRequest).toEqual({});
		expect(result.summaries).toEqual([]);
	});

	it("multi-skill reads followed by a profile proposal aggregate correctly (reads do not displace)", () => {
		const proposed = profileMd("Bold and direct.", "A torchlit cave.", "{{char}}: *grins*");
		const result = aggregateCoauthorProposal([
			readActivity("r1", "general-writing/SKILL.md"),
			readActivity("r2", "dialogue-generation/SKILL.md"),
			profileActivity("p1", proposed, "Rewrote personality per general-writing."),
		], baseDraft());
		expect(result.hasProposal).toBe(true);
		// ONLY the proposal's profileMd — reads carry no profileMd.
		expect(result.applyRequest.profileMd).toBe(proposed);
		// The proposal's summary is present; reads contribute NO summary.
		expect(result.summaries).toEqual(["Rewrote personality per general-writing."]);
		// proposedDraft prose comes from the proposal, not the reads.
		expect(result.proposedDraft.description).toBe("Bold and direct.");
	});

	it("hunk selection is unchanged when reads are present (buildPartialApplyRequest)", () => {
		const proposed = profileMd("Bold and direct.", "A torchlit cave.", "{{char}}: *grins*");
		const base = aggregateCoauthorProposal([
			readActivity("r1", "general-writing/SKILL.md"),
			profileActivity("p1", proposed),
		], baseDraft());
		// Build the merged body from the proposed draft (simulate all-hunks-selected);
		// the rebuilt request must equal the wholesale proposal's profileMd frontmatter
		// + the proposed prose — the read activity does not appear anywhere in the path.
		const mergedBody = draftToBody(base.proposedDraft);
		const withReads = buildPartialApplyRequest(mergedBody, base);
		// Compare against the same call WITHOUT reads in the base — must be identical.
		const baseNoReads = aggregateCoauthorProposal([profileActivity("p1", proposed)], baseDraft());
		const withoutReads = buildPartialApplyRequest(mergedBody, baseNoReads);
		expect(withReads).toEqual(withoutReads);
		expect(withReads.profileMd).toBeDefined();
	});
});

describe("aggregateCoauthorProposal — no proposal", () => {
	it("returns hasProposal=false and an empty request when there are no finalized activities", () => {
		const draft = baseDraft();
		const result = aggregateCoauthorProposal([], draft);
		expect(result.hasProposal).toBe(false);
		expect(result.applyRequest).toEqual({});
		expect(result.proposedDraft).toBe(draft); // unchanged reference
		expect(result.summaries).toEqual([]);
	});

	it("excludes streaming and error activities (only done+proposed count)", () => {
		const streaming: CoauthorToolActivity = { toolCallId: "t1", toolName: "write_profile", status: "streaming" };
		const errored: CoauthorToolActivity = { toolCallId: "t2", toolName: "write_profile", status: "error", target: "profile", proposed: "x" };
		const result = aggregateCoauthorProposal([streaming, errored], baseDraft());
		expect(result.hasProposal).toBe(false);
		expect(result.applyRequest).toEqual({});
	});
});

describe("aggregateCoauthorProposal — profile", () => {
	it("a single write_profile → profileMd verbatim + parsed prose in proposedDraft", () => {
		const proposed = profileMd("Bold and direct.", "A torchlit cave.", "{{char}}: *grins*");
		const result = aggregateCoauthorProposal([profileActivity("t1", proposed)], baseDraft());
		expect(result.hasProposal).toBe(true);
		expect(result.applyRequest.profileMd).toBe(proposed); // verbatim (backend-canonicalized)
		expect(result.applyRequest.firstMessage).toBeUndefined(); // greetings untouched
		expect(result.applyRequest.alternateGreetings).toBeUndefined();
		expect(result.proposedDraft.description).toBe("Bold and direct.");
		expect(result.proposedDraft.scenario).toBe("A torchlit cave.");
		expect(result.proposedDraft.mesExample).toBe("{{char}}: *grins*");
		expect(result.summaries).toEqual(["Made personality assertive."]);
	});

	it("cumulative checkpoints: the last proposed profile (which already contains every earlier op) ships, so no earlier mutation disappears", () => {
		// CED-2: composable tools each return a FULL cumulative canonical
		// profile.md of the turn-local working profile AFTER their mutation. So
		// t2's `proposed` already carries op A (personality) as well as op B.
		const afterA = profileMd("Bold and direct.", "A cave.", "{{char}}: *nods*"); // edit_personality
		const afterAB = profileMd("Bold and direct.", "A rooftop in the rain.", "{{char}}: *nods*"); // + write_scenario
		const result = aggregateCoauthorProposal(
			[
				{ toolCallId: "t1", toolName: "edit_personality", status: "done", target: "profile", proposed: afterA, summary: "sharpen personality" },
				{ toolCallId: "t2", toolName: "write_scenario", status: "done", target: "profile", proposed: afterAB, summary: "rewrite scenario" },
			],
			baseDraft(),
		);
		// The last cumulative checkpoint ships verbatim → contains BOTH ops.
		expect(result.applyRequest.profileMd).toBe(afterAB);
		expect(result.applyRequest.profileMd).toContain("Bold and direct."); // op A preserved (not dropped)
		expect(result.applyRequest.profileMd).toContain("A rooftop in the rain."); // op B
		expect(result.proposedDraft.description).toBe("Bold and direct.");
		expect(result.proposedDraft.scenario).toBe("A rooftop in the rain.");
		// Summaries remain chronological across different tool kinds.
		expect(result.summaries).toEqual(["sharpen personality", "rewrite scenario"]);
	});

	it("activity `args` (operation input) is display-only — it does not alter aggregation", () => {
		// CED-5/6: the operation INPUT (edits/content/profileMd args) is carried
		// for the card preview, not for aggregation. Two activities with identical
		// proposed/target/summary but different args (one carrying edit args, one
		// carrying none) must aggregate identically — aggregation reads
		// `proposed`, never `args`.
		const proposed = profileMd("Bold and direct.", "A cave.", "{{char}}: *nods*");
		const withArgs: CoauthorToolActivity = {
			toolCallId: "t1", toolName: "edit_personality", status: "done", target: "profile",
			proposed, summary: "sharpen",
			args: { edits: [{ search: "Calm weaver.", replace: "Bold and direct." }], summary: "sharpen" },
		};
		const withoutArgs: CoauthorToolActivity = {
			toolCallId: "t1", toolName: "write_profile", status: "done", target: "profile",
			proposed, summary: "sharpen",
		};
		const a = aggregateCoauthorProposal([withArgs], baseDraft());
		const b = aggregateCoauthorProposal([withoutArgs], baseDraft());
		expect(a.applyRequest).toEqual(b.applyRequest);
		expect(a.proposedDraft).toEqual(b.proposedDraft);
		expect(a.summaries).toEqual(b.summaries);
	});

	it("proposedDraft body differs from the canonical body on a real edit (diff is non-empty)", () => {
		const draft = baseDraft();
		const proposed = profileMd("Calm weaver.", "A cave.", "{{char}}: *nods*"); // identical prose
		const same = aggregateCoauthorProposal([profileActivity("t1", proposed)], draft);
		// Identical prose → identical bodies (no spurious diff).
		expect(draftToBody(same.proposedDraft)).toBe(draftToBody(draft));

		const changed = profileMd("Bold and direct.", "A cave.", "{{char}}: *nods*");
		const diff = aggregateCoauthorProposal([profileActivity("t2", changed)], draft);
		expect(draftToBody(diff.proposedDraft)).not.toBe(draftToBody(draft));
	});
});

describe("aggregateCoauthorProposal — greetings", () => {
	it("edit_greeting index 0 → firstMessage (applyRequest carries full greeting state)", () => {
		const result = aggregateCoauthorProposal(
			[editGreetingActivity("t1", 0, "Welcome, little morsel.")],
			baseDraft(),
		);
		expect(result.applyRequest.firstMessage).toBe("Welcome, little morsel.");
		expect(result.applyRequest.alternateGreetings).toEqual(["Alt one."]); // unchanged alt preserved
		expect(result.applyRequest.profileMd).toBeUndefined();
		expect(result.proposedDraft.firstMessage).toBe("Welcome, little morsel.");
	});

	it("edit_greeting index 1 → the first alternate greeting", () => {
		const result = aggregateCoauthorProposal(
			[editGreetingActivity("t1", 1, "A stormy night.")],
			baseDraft(),
		);
		expect(result.applyRequest.firstMessage).toBe("Hello, fly."); // primary unchanged
		expect(result.applyRequest.alternateGreetings).toEqual(["A stormy night."]);
	});

	it("add_alt_greeting → appends to the alternates", () => {
		const result = aggregateCoauthorProposal(
			[addGreetingActivity("t1", "A third opening.")],
			baseDraft(),
		);
		expect(result.applyRequest.alternateGreetings).toEqual(["Alt one.", "A third opening."]);
		expect(result.applyRequest.firstMessage).toBe("Hello, fly.");
	});

	it("sequential dependent greeting calls compose in order", () => {
		// Model renames primary, then edits the (now-shifted) alt it just added.
		const result = aggregateCoauthorProposal(
			[
				editGreetingActivity("t1", 0, "New primary."),
				addGreetingActivity("t2", "Fresh alt."),
				editGreetingActivity("t3", 2, "Revised fresh alt."), // index 2 = the just-appended slot
			],
			baseDraft(),
		);
		// greetings array after: ["New primary.", "Alt one.", "Fresh alt."] → t3 revises index 2
		expect(result.applyRequest.firstMessage).toBe("New primary.");
		expect(result.applyRequest.alternateGreetings).toEqual(["Alt one.", "Revised fresh alt."]);
	});
});

describe("aggregateCoauthorProposal — mixed profile + greetings", () => {
	it("profile + greeting in one turn → both fields present in the request", () => {
		const proposed = profileMd("Assertive.", "A cave.", "{{char}}: *grins*");
		const result = aggregateCoauthorProposal(
			[
				profileActivity("t1", proposed, "Rewrote personality."),
				editGreetingActivity("t2", 0, "Welcome, morsel.", "New greeting."),
			],
			baseDraft(),
		);
		expect(result.applyRequest.profileMd).toBe(proposed);
		expect(result.applyRequest.firstMessage).toBe("Welcome, morsel.");
		expect(result.applyRequest.alternateGreetings).toEqual(["Alt one."]); // unchanged
		expect(result.proposedDraft.description).toBe("Assertive.");
		expect(result.proposedDraft.firstMessage).toBe("Welcome, morsel.");
		expect(result.summaries).toEqual(["Rewrote personality.", "New greeting."]);
	});
});

/**
 * CA-12 — buildPartialApplyRequest: rebuild the Apply request from a hunk-level
 * (partial) selection. The merged body is what `mergeSelectedBody` produces
 * from the reviewing diff + the user's selected hunk ids. These tests pin that
 * the rebuilt request carries the model's proposed frontmatter but the MERGED
 * prose/greetings — and that fields the model never touched are omitted.
 */
describe("buildPartialApplyRequest — hunk-level (CA-12)", () => {
	it("ALL hunks selected → rebuilt profileMd is semantically equal to the wholesale proposal (CA-11 parity)", () => {
		const draft = baseDraft();
		const proposed = profileMd("Fierce.", "A cave at dusk.", "{{char}}: *grins*");
		const base = aggregateCoauthorProposal([profileActivity("t1", proposed)], draft);
		const diff = buildLineDiff(draftToBody(draft), draftToBody(base.proposedDraft));
		const merged = mergeSelectedBody(diff, allHunkIds(groupHunks(diff))); // all
		const req = buildPartialApplyRequest(merged, base);
		expect(req.profileMd).toBeDefined();
		// Production write_profile returns an ALREADY-canonical profileMd
		// (serialize(parse(input))), so rebuild is byte-stable there. The test
		// helper builds a non-canonical string (no vt: block), so compare the
		// PARSED semantics instead — the load-bearing parity: same prose fields.
		const rebuilt = parseProfileMd(req.profileMd!);
		const wholesale = parseProfileMd(base.applyRequest.profileMd!);
		expect(rebuilt.profile.description).toBe(wholesale.profile.description);
		expect(rebuilt.profile.scenario).toBe(wholesale.profile.scenario);
		expect(rebuilt.profile.mesExample).toBe(wholesale.profile.mesExample);
		expect(rebuilt.profile.name).toBe(wholesale.profile.name);
	});

	it("subset: rejecting the personality hunk keeps canonical personality in the rebuilt profileMd", () => {
		const draft = baseDraft(); // personality "Calm weaver."
		const proposed = profileMd("Fierce and bold.", "A cave at dusk.", "{{char}}: *nods*");
		const base = aggregateCoauthorProposal([profileActivity("t1", proposed)], draft);
		const diff = buildLineDiff(draftToBody(draft), draftToBody(base.proposedDraft));
		const hunks = groupHunks(diff);
		// Reject ONLY the personality hunk (hunk id 0); accept the rest.
		const selected = new Set(hunks.filter((h) => h.id !== 0).map((h) => h.id));
		const merged = mergeSelectedBody(diff, selected);
		const req = buildPartialApplyRequest(merged, base);
		expect(req.profileMd).toBeDefined();
		// Personality reverted to canonical ("Calm weaver."); scenario reflects the
		// accepted proposal. The rebuilt profileMd is the arbiter the backend parses.
		expect(req.profileMd).toContain("Calm weaver.");
		expect(req.profileMd).not.toContain("Fierce and bold.");
		expect(req.profileMd).toContain("A cave at dusk.");
	});

	it("preserves the model's proposed FRONTMATTER (rename) regardless of hunk selection", () => {
		const draft = baseDraft();
		// Model renames to "Mira" AND rewrites personality. Frontmatter (name) is
		// NOT in the body diff, so even rejecting every body hunk keeps the rename.
		const proposed = profileMd("Fierce.", "A cave.", "{{char}}: *nods*", "Mira");
		const base = aggregateCoauthorProposal([profileActivity("t1", proposed)], draft);
		const diff = buildLineDiff(draftToBody(draft), draftToBody(base.proposedDraft));
		const merged = mergeSelectedBody(diff, new Set()); // reject ALL body hunks
		const req = buildPartialApplyRequest(merged, base);
		expect(req.profileMd).toContain("name: Mira"); // rename honored wholesale
	});

	it("greetings: merged selection → merged firstMessage/alternateGreetings; omits when no greeting tool fired", () => {
		const draft = baseDraft(); // firstMessage "Hello, fly.", alts ["Alt one."]
		const base = aggregateCoauthorProposal(
			[editGreetingActivity("t1", 0, "Welcome, morsel.", "New primary.")],
			draft,
		);
		const diff = buildLineDiff(draftToBody(draft), draftToBody(base.proposedDraft));
		// Reject the greeting hunk → reverted to canonical greeting.
		const mergedRevert = mergeSelectedBody(diff, new Set());
		const reqRevert = buildPartialApplyRequest(mergedRevert, base);
		expect(reqRevert.firstMessage).toBe("Hello, fly."); // canonical primary
		expect(reqRevert.alternateGreetings).toEqual(["Alt one."]);
		// Accept it → proposed primary.
		const mergedAccept = mergeSelectedBody(diff, allHunkIds(groupHunks(diff)));
		const reqAccept = buildPartialApplyRequest(mergedAccept, base);
		expect(reqAccept.firstMessage).toBe("Welcome, morsel.");
	});

	it("profile-only turn omits greetings from the rebuilt request", () => {
		const draft = baseDraft();
		const proposed = profileMd("Fierce.", "A cave.", "{{char}}: *nods*");
		const base = aggregateCoauthorProposal([profileActivity("t1", proposed)], draft);
		const diff = buildLineDiff(draftToBody(draft), draftToBody(base.proposedDraft));
		const req = buildPartialApplyRequest(mergeSelectedBody(diff), base);
		expect(req.firstMessage).toBeUndefined();
		expect(req.alternateGreetings).toBeUndefined();
		expect(req.profileMd).toBeDefined();
	});

	it("greeting-only turn omits profileMd from the rebuilt request", () => {
		const draft = baseDraft();
		const base = aggregateCoauthorProposal(
			[addGreetingActivity("t1", "A new dawn.")],
			draft,
		);
		const diff = buildLineDiff(draftToBody(draft), draftToBody(base.proposedDraft));
		const req = buildPartialApplyRequest(mergeSelectedBody(diff), base);
		expect(req.profileMd).toBeUndefined();
		expect(req.alternateGreetings).toBeDefined();
	});
});

/**
 * CTX-L3 — lore_bundle aggregation: the LAST lore_bundle activity's cumulative
 * graph ships (every tool returns the complete graph, so the latest carries
 * every earlier op — same rationale as cumulative profile checkpoints). A lore
 * activity counts as a proposal on its own (lore-only turn), and composes with
 * profile/greeting in a mixed turn.
 */
describe("aggregateCoauthorProposal — tracker_template (CT-7b)", () => {
	it("two tracker-template activities in one turn use the last proposal", () => {
		const first = trackerTemplate("location");
		const second = trackerTemplate("mood");
		const result = aggregateCoauthorProposal([
			trackerTemplateActivity("t1", first, "First template."),
			trackerTemplateActivity("t2", second, "Second template."),
		], baseDraft());
		expect(result.applyRequest.trackerTemplate).toEqual(second);
		expect(result.trackerTemplate).toEqual(second);
		expect(result.trackerTemplateSummary).toBe("Second template.");
	});

	it("a turn without the tool leaves the Apply request byte-identical", () => {
		const proposed = profileMd("Bold and direct.", "A cave.", "{{char}}: *nods*");
		const withoutTracker = aggregateCoauthorProposal([profileActivity("p1", proposed)], baseDraft());
		const withUnrelatedRead = aggregateCoauthorProposal([
			readActivity("r1", "general-writing/SKILL.md"),
			profileActivity("p1", proposed),
		], baseDraft());
		expect(JSON.stringify(withUnrelatedRead.applyRequest)).toBe(JSON.stringify(withoutTracker.applyRequest));
		expect(withUnrelatedRead.applyRequest.trackerTemplate).toBeUndefined();
	});
});

describe("aggregateCoauthorProposal — lore_bundle (CTX-L3)", () => {
	it("a lore-only turn counts as a proposal and ships the bundle wholesale", () => {
		const lbundle = sampleLoreBundle();
		const result = aggregateCoauthorProposal([loreActivity("t1", lbundle, "Drafted a lorebook.")], baseDraft());
		expect(result.hasProposal).toBe(true);
		expect(result.loreBundle).toEqual(lbundle);
		expect(result.applyRequest.loreBundle).toEqual(lbundle);
		// Profile/greeting untouched.
		expect(result.applyRequest.profileMd).toBeUndefined();
		expect(result.applyRequest.firstMessage).toBeUndefined();
		// The proposed body is the unchanged canonical (lore is not a body edit).
		expect(draftToBody(result.proposedDraft)).toBe(draftToBody(baseDraft()));
		expect(result.summaries).toEqual(["Drafted a lorebook."]);
	});

	it("cumulative: the LAST lore_bundle (complete graph) wins, dropping no earlier entry", () => {
		// t1 proposes one book + one entry; t2 adds a second entry and returns the
		// full graph (both entries). Aggregation takes t2's bundle verbatim.
		const afterOne = sampleLoreBundle();
		const afterTwo = sampleLoreBundle({
			entries: [
				{ id: "e1", lorebookId: "lb1", title: "A", content: "c", keys: ["k"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
				{ id: "e2", lorebookId: "lb1", title: "B", content: "c2", keys: ["k2"], secondaryKeys: [], constant: true, position: "before_char", depth: 4, enabled: true },
			],
		});
		const result = aggregateCoauthorProposal(
			[loreActivity("t1", afterOne, "first"), loreActivity("t2", afterTwo, "second")],
			baseDraft(),
		);
		expect(result.loreBundle).toEqual(afterTwo);
		expect(result.applyRequest.loreBundle?.entries).toHaveLength(2);
		expect(result.summaries).toEqual(["first", "second"]);
	});

	it("CE-B3: reversed delegate completion picks the newest cumulative snapshot, not the last call slot", () => {
		// Calls A, B, C reserve their draft mutations only AFTER their delegates
		// complete. When delegates finish C → B → A, their cumulative snapshots
		// are C={C}, B={C,B}, A={C,B,A}; the activity list still stays A,B,C
		// because live and persisted rows retain tool-call order.
		const afterC = {
			...sampleLoreBundle({ entries: [{ id: "C", lorebookId: "lb1", title: "C", content: "c", keys: ["c"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true }] }),
			revision: 1,
		} as CoauthorLoreBundle;
		const afterCB = {
			...sampleLoreBundle({ entries: [
				{ id: "C", lorebookId: "lb1", title: "C", content: "c", keys: ["c"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
				{ id: "B", lorebookId: "lb1", title: "B", content: "b", keys: ["b"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
			] }),
			revision: 2,
		} as CoauthorLoreBundle;
		const afterCBA = {
			...sampleLoreBundle({ entries: [
				{ id: "C", lorebookId: "lb1", title: "C", content: "c", keys: ["c"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
				{ id: "B", lorebookId: "lb1", title: "B", content: "b", keys: ["b"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
				{ id: "A", lorebookId: "lb1", title: "A", content: "a", keys: ["a"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
			] }),
			revision: 3,
		} as CoauthorLoreBundle;

		const result = aggregateCoauthorProposal([
			loreActivity("A", afterCBA, "A completed last"),
			loreActivity("B", afterCB, "B completed second"),
			loreActivity("C", afterC, "C completed first"),
		], baseDraft());

		expect(result.loreBundle).toEqual(afterCBA);
		expect(result.applyRequest.loreBundle?.entries.map((entry) => entry.id)).toEqual(["C", "B", "A"]);
	});

	it("mixed: profile + lore in one turn → both arms in the request", () => {
		const proposed = profileMd("Fierce.", "A cave.", "{{char}}: *grins*");
		const lbundle = sampleLoreBundle();
		const result = aggregateCoauthorProposal(
			[
				profileActivity("t1", proposed, "Rewrote personality."),
				loreActivity("t2", lbundle, "Drafted lore."),
			],
			baseDraft(),
		);
		expect(result.applyRequest.profileMd).toBe(proposed);
		expect(result.applyRequest.loreBundle).toEqual(lbundle);
		expect(result.proposedDraft.description).toBe("Fierce.");
		expect(result.loreBundle).toEqual(lbundle);
	});

	it("a streaming/error lore activity is excluded", () => {
		const lbundle = sampleLoreBundle();
		const streaming: CoauthorToolActivity = { toolCallId: "t1", toolName: "create_lorebook", status: "streaming" };
		const errored: CoauthorToolActivity = { toolCallId: "t2", toolName: "create_lorebook", status: "error", loreBundle: lbundle };
		const result = aggregateCoauthorProposal([streaming, errored], baseDraft());
		expect(result.hasProposal).toBe(false);
		expect(result.applyRequest.loreBundle).toBeUndefined();
	});
});
