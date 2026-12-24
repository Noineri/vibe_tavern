/**
 * CA-11 — Co-Author turn aggregation (pure).
 *
 * Aggregates a co-author turn's tool activities (from the ephemeral turn store,
 * CA-9.2) into the two shapes CA-11 needs:
 *   1. `proposedDraft` — a `BuildCharacterDraft` whose `draftToBody` emission is
 *      the PROPOSED document, used to build the reviewing diff
 *      (canonical body → proposed body).
 *   2. `applyRequest` — a `CoauthorApplyRequest` sent to the CA-7 Apply RPC.
 *
 * WHY THE DIFF IS IN BODY SPACE (not profile.md). A profile-targeting tool's
 * `proposed` is a full canonical `profile.md` (frontmatter + the three prose
 * H1s). But the canonical `profile.md` of the CURRENT card cannot be rebuilt
 * faithfully on the frontend: `creator` / `character_version` live in
 * `extensions`, which the snapshot `AppCharacter` does not carry (they are only
 * recoverable from the V3 export JSON). So a profile.md-vs-profile.md diff
 * would show SPURIOUS frontmatter deltas for those fields. Diffing in BODY
 * space avoids this: the body carries only PERSONALITY/SCENARIO/EXAMPLES/
 * GREETINGS — exactly what the live editor shows, and exactly what the user can
 * review. Frontmatter-only deltas (e.g. a rename) are still applied via the
 * full `profileMd` on Apply; they are surfaced to the user through the tool
 * `summary`(s) rather than the body diff. This is a documented V1 limitation.
 *
 * Pure: no I/O, no React, no store reads. Takes the activities + the current
 * draft as inputs. Tested in isolation (the Apply REQUEST shape is the
 * load-bearing contract with the CA-7 backend).
 */
import { parseProfileMd, serializeProfileMd } from "@vibe-tavern/db/codecs";
import type { BuildCharacterDraft, CoauthorApplyRequest, CoauthorCardBaseline, CoauthorLoreBundle, CoauthorTrackerTemplateOutput } from "@vibe-tavern/api-contracts";
import type { CoauthorToolActivity } from "../stores/coauthor-turn-store.js";
import { pinBodyFields, pinGreetingsFields } from "../components/build/editors/vibe-md-sync.js";

/** A finalized, proposed-producing activity (streaming/error ones are excluded). */
interface ProposedActivity {
	toolCallId: string;
	target: "profile" | "greeting" | "lore_bundle" | "tracker_template";
	proposed: string;
	summary?: string;
	greetingIndex?: number;
	isAdd?: boolean;
	/** Present iff `target === "lore_bundle"` (the complete cumulative draft). */
	loreBundle?: CoauthorLoreBundle;
	/** Present iff `target === "tracker_template"`. */
	trackerTemplate?: CoauthorTrackerTemplateOutput["trackerTemplate"];
	/** Field-baseline Apply (owner decision 2026-12-23): the card digests the
	 *  turn started from, attached server-side to every proposal-carrying
	 *  result. A lore activity carries none (the lore bundle has its own
	 *  baselines inside its nodes). */
	cardBaseline?: CoauthorCardBaseline;
}

/** The result of aggregating a turn's activities. */
export interface CoauthorProposal {
	/** True iff at least one activity produced a proposal (else nothing to review). */
	hasProposal: boolean;
	/** Draft whose `draftToBody` is the proposed document (for the diff). */
	proposedDraft: BuildCharacterDraft;
	/** Apply request — only fields that were actually proposed (partial applies ok). */
	applyRequest: CoauthorApplyRequest;
	/** The model's per-tool summaries (shown above Apply, in call order). */
	summaries: string[];
	/** CTX-L3: the newest complete cumulative lore draft, selected by its
	 *  request-local revision (or last call order for historical revision-less
	 *  results), for the structured lore review surface. */
	loreBundle?: CoauthorLoreBundle;
	/** CT-7b: the last tracker-template proposal in the turn. */
	trackerTemplate?: CoauthorTrackerTemplateOutput["trackerTemplate"];
	/** CT-7b: the summary paired with the selected tracker-template proposal. */
	trackerTemplateSummary?: string;
	/** Field-baseline Apply (owner decision 2026-12-23): the card digests the
	 *  turn started from — the FIRST proposal-carrying finalized activity's
	 *  baseline in call order (within one turn every such activity carries the
	 *  same object). Absent on a review saved before the decision: the Apply
	 *  request carries none, exactly as before. */
	cardBaseline?: CoauthorCardBaseline;
}

/**
 * Reduce the raw activities to the finalized, proposed-producing ones. A
 * `streaming` placeholder (no `proposed` yet) or an `error` is excluded — only
 * `done` activities with a `target` and non-empty `proposed` count. Deduped by
 * `toolCallId` (later wins, mirroring the store's upsert-merge semantics).
 */
function finalizedActivities(activities: CoauthorToolActivity[]): ProposedActivity[] {
	const byId = new Map<string, ProposedActivity>();
	for (const a of activities) {
		if (a.status !== "done") continue;
		// CTX-L3: a lore_bundle activity carries `loreBundle` (no `target`/`proposed`).
		if (a.loreBundle) {
			byId.set(a.toolCallId, {
				toolCallId: a.toolCallId,
				target: "lore_bundle",
				proposed: "",
				summary: a.summary,
				loreBundle: a.loreBundle,
			});
			continue;
		}
		if (a.trackerTemplate) {
			byId.set(a.toolCallId, {
				toolCallId: a.toolCallId,
				target: "tracker_template",
				proposed: "",
				summary: a.summary,
				trackerTemplate: a.trackerTemplate,
				...(a.cardBaseline ? { cardBaseline: a.cardBaseline } : {}),
			});
			continue;
		}
		if (!a.target || !a.proposed) continue;
		byId.set(a.toolCallId, {
			toolCallId: a.toolCallId,
			target: a.target,
			proposed: a.proposed,
			summary: a.summary,
			greetingIndex: a.greetingIndex,
			isAdd: a.isAdd,
			...(a.cardBaseline ? { cardBaseline: a.cardBaseline } : {}),
		});
	}
	// Preserve call order (Map iteration is insertion order, which matches the
	// store's append-then-merge-in-place → stable chronological order).
	return [...byId.values()];
}

/**
 * Aggregate a turn's activities into a proposal. `currentDraft` is the document
 * the editor currently shows (the diff canonical and the greeting base).
 *
 * Profile: the LAST profile-targeting tool wins (write_profile / edit_* /
 * write_* all emit target:"profile"; the model may revise mid-turn, so later
 * revisions are more coherent). Its `proposed` becomes `applyRequest.profileMd`
 * verbatim (the backend already canonicalized it) and is parsed for the prose
 * fields of `proposedDraft`.
 *
 * Greetings: applied in call order on top of the current greeting array
 * (`[firstMessage, ...alternateGreetings]`). `edit_greeting` replaces slot
 * `greetingIndex` (0 = primary); `add_alt_greeting` appends. After all tools,
 * slot 0 → `firstMessage`, rest → `alternateGreetings`. If ANY greeting tool
 * fired, both `firstMessage` and `alternateGreetings` are included in the
 * request (the backend takes a full replacement array).
 */
export function aggregateCoauthorProposal(
	activities: CoauthorToolActivity[],
	currentDraft: BuildCharacterDraft,
): CoauthorProposal {
	const finalized = finalizedActivities(activities);
	const summaries = finalized.map((a) => a.summary).filter((s): s is string => typeof s === "string" && s.length > 0);

	if (finalized.length === 0) {
		return { hasProposal: false, proposedDraft: currentDraft, applyRequest: {}, summaries: [] };
	}

	// Start the proposed draft from the current one; override only what's proposed.
	let proposedDraft: BuildCharacterDraft = { ...currentDraft };
	const applyRequest: CoauthorApplyRequest = {};

	// ── Field-baseline Apply (owner decision 2026-12-23) ───────────────────────
	// The FIRST proposal-carrying finalized activity in call order carries the
	// card's digests (the same object rides every proposal-carrying result of
	// one turn). Present → the request hands it back and Apply decides field by
	// field; absent (a review saved before the decision) → the request carries
	// none, exactly as before.
	const turnCardBaseline = finalized.find((a) => a.cardBaseline !== undefined)?.cardBaseline;
	if (turnCardBaseline) {
		applyRequest.cardBaseline = turnCardBaseline;
	}

	// ── Profile (last profile-targeting tool wins) ─────────────────────────────
	let lastProfile: ProposedActivity | undefined;
	for (const a of finalized) {
		if (a.target === "profile") lastProfile = a;
	}
	if (lastProfile) {
		applyRequest.profileMd = lastProfile.proposed;
		// Parse the proposed profile.md for the prose fields the editor body shows.
		// parseProfileMd is total (never throws); the backend already canonicalized
		// the proposed text, so this round-trip is stable.
		const parsed = parseProfileMd(lastProfile.proposed);
		proposedDraft = {
			...proposedDraft,
			description: parsed.profile.description,
			scenario: parsed.profile.scenario ?? "",
			mesExample: parsed.profile.mesExample ?? "",
		};
	}

	// ── Greetings (applied in call order) ─────────────────────────────────────
	const greetingTools = finalized.filter((a) => a.target === "greeting");
	if (greetingTools.length > 0) {
		const greetings: string[] = [
			currentDraft.firstMessage ?? "",
			...(currentDraft.alternateGreetings ?? []),
		];
		for (const a of greetingTools) {
			if (a.isAdd) {
				greetings.push(a.proposed);
			} else if (typeof a.greetingIndex === "number") {
				const idx = a.greetingIndex;
				if (idx >= 0 && idx < greetings.length) {
					greetings[idx] = a.proposed;
				} else if (idx >= greetings.length) {
					// Defensive: an out-of-range edit index (shouldn't happen — the tool
					// gates on existing slots) appends rather than silently dropping.
					greetings.push(a.proposed);
				}
			}
		}
		proposedDraft = {
			...proposedDraft,
			firstMessage: greetings[0] ?? "",
			alternateGreetings: greetings.slice(1),
		};
		applyRequest.firstMessage = proposedDraft.firstMessage;
		applyRequest.alternateGreetings = proposedDraft.alternateGreetings;
	}

	// ── Lore (CTX-L3/CE-B3): every result carries a complete cumulative graph,
	//    but parallel delegates may finish out of tool-call order. Prefer the
	//    greatest request-local revision rather than the stable activity slot;
	//    historical rows without revisions retain the original last-call fallback.
	let newestLore: ProposedActivity | undefined;
	let highestLoreRevision: number | undefined;
	for (const a of finalized) {
		if (a.target !== "lore_bundle" || !a.loreBundle) continue;
		const revision = a.loreBundle.revision;
		if (revision === undefined) {
			if (highestLoreRevision === undefined) newestLore = a;
			continue;
		}
		if (highestLoreRevision === undefined || revision >= highestLoreRevision) {
			highestLoreRevision = revision;
			newestLore = a;
		}
	}
	if (newestLore?.loreBundle) {
		// The wholesale (all-selected) bundle ships in applyRequest; the review UI
		// narrows it via selectLoreBundle before the actual Apply fires.
		applyRequest.loreBundle = newestLore.loreBundle;
	}

	// ── Tracker template (CT-7b): the last structured proposal wins. ───────────
	let lastTrackerTemplate: ProposedActivity | undefined;
	for (const a of finalized) {
		if (a.target === "tracker_template") lastTrackerTemplate = a;
	}
	if (lastTrackerTemplate?.trackerTemplate) {
		applyRequest.trackerTemplate = lastTrackerTemplate.trackerTemplate;
	}

	return {
		hasProposal: true,
		proposedDraft,
		applyRequest,
		summaries,
		loreBundle: newestLore?.loreBundle,
		...(turnCardBaseline ? { cardBaseline: turnCardBaseline } : {}),
		...(lastTrackerTemplate?.trackerTemplate
			? {
				trackerTemplate: lastTrackerTemplate.trackerTemplate,
				trackerTemplateSummary: lastTrackerTemplate.summary ?? "",
			}
			: {}),
	};
}

/**
 * CA-12 — Rebuild the Apply request for a HUNK-LEVEL (partial) selection.
 *
 * The user toggles individual hunks in the reviewing diff (see
 * `coauthor-hunk-merge.ts`); `mergedBody` is the hybrid body reflecting their
 * selection (selected hunks take the proposed lines, rejected hunks keep the
 * original). This turns that merged body back into a {@link CoauthorApplyRequest}
 * the CA-7 backend accepts.
 *
 * Semantics, consistent with CA-11's body-space decision:
 *  - **Profile prose** (PERSONALITY/SCENARIO/EXAMPLES): if the turn proposed a
 *    profile edit, the request's `profileMd` is REBUILT — the model's proposed
 *    FRONTMATTER (name rename, tags, creatorNotes, vt config, unknown keys) is
 *    preserved verbatim, but the three prose H1 bodies are overridden with the
 *    merged values from the selected hunks. Frontmatter is not in the body diff
 *    (it can't be faithfully rebuilt on the frontend — `creator`/
 *    `character_version` live in `extensions`), so a rename applies wholesale
 *    regardless of hunk selection; only the prose bodies are granular. The
 *    backend's Apply parses this rebuilt profile.md and overwrites the prose +
 *    meta fields (unchanged sections are identical to current → no-op).
 *  - **Greetings**: if the turn proposed greeting edits, `firstMessage` +
 *    `alternateGreetings` come from the merged body's `# GREETINGS` section
 *    (selected greeting hunks applied, rejected ones reverted). If no greeting
 *    tool fired, greetings are omitted (the backend leaves them untouched).
 *
 * `base` is the wholesale proposal from {@link aggregateCoauthorProposal}; it
 * tells us WHICH fields were proposed (so we don't send fields the model never
 * touched) and carries the proposed frontmatter for the profile rebuild.
 *
 * Pure: no I/O, no React, no store reads.
 */
export function buildPartialApplyRequest(
	mergedBody: string,
	base: CoauthorProposal,
): CoauthorApplyRequest {
	const req: CoauthorApplyRequest = {};

	// ── Profile: rebuild the proposed profile.md with merged prose bodies. ──────
	if (base.applyRequest.profileMd !== undefined) {
		const parsed = parseProfileMd(base.applyRequest.profileMd);
		const mergedProse = pinBodyFields(mergedBody);
		req.profileMd = serializeProfileMd({
			profile: {
				...parsed.profile,
				description: mergedProse.description,
				// The editor body codec uses empty-string for an absent optional section;
				// the profile-md codec uses null. Translate so the in-memory profile
				// stays canonical (absent = null). The serialized skeleton is stable
				// either way: null and empty-string both emit a bare `# SCENARIO` /
				// `# EXAMPLES` heading (see serializeProfileMd).
				scenario: mergedProse.scenario.trim() ? mergedProse.scenario : null,
				mesExample: mergedProse.mesExample.trim() ? mergedProse.mesExample : null,
			},
			unknownFrontmatter: parsed.unknownFrontmatter,
			unknownVt: parsed.unknownVt,
			unknownSections: parsed.unknownSections,
		});
	}

	// ── Greetings: merged greetings, only if the turn proposed any. ────────────
	if (base.applyRequest.firstMessage !== undefined) {
		const mergedGreetings = pinGreetingsFields(mergedBody);
		req.firstMessage = mergedGreetings.firstMessage;
		req.alternateGreetings = mergedGreetings.alternateGreetings;
	}

	// ── Field-baseline Apply (owner decision 2026-12-23): the rebuilt request
	//    keeps the card digests, exactly like the wholesale one — Apply decides
	//    per field over whatever selection this request carries. ───────────────
	if (base.applyRequest.cardBaseline !== undefined) {
		req.cardBaseline = base.applyRequest.cardBaseline;
	}

	return req;
}
