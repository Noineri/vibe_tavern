/**
 * The merge engine (DATA_BACKUP_RESTORE_PLAN BR-8, wave 5 items 3–4).
 *
 * Applies ONE conflict choice to every conflict while merging a validated,
 * schema-upgraded backup snapshot into a destination the caller names: the
 * WORKING database itself through the explicit live destination
 * (`writeIntoLiveDatabase`, BR-13a) — the only restore caller today, the
 * live merge (BR-13, the plan's merge-without-a-restart follow-up) — or,
 * by default, a COPY of the current database made through
 * `vacuumIntoWithRetry` (the shared consistent-copy core, the same one the
 * backup create side uses): the engine's shape before BR-13 — the copy is
 * what the staged flow's marker offered the next start's swap, and no
 * restore path uses it now, only the tests.
 *
 * The rules, per the plan's merge text:
 * - conflicts are per ROOT ENTITY, never half an entity: an entity is its
 *   root row plus every family row its rule owns (attributed through the
 *   SAME cascade chains the BR-7 analysis flags through), and the one choice
 *   applies to all of them;
 * - «take from backup» overwrites the entity's rows by id — the entity's
 *   current family rows are deleted by a SCOPED delete (the entity's own
 *   rows only) and the backup's rows inserted; the ROOT row is UPDATEd,
 *   never DELETEd. A root-row delete would fire its ON DELETE CASCADE into
 *   OTHER families (deleting a character would cascade away the user's
 *   current chats with it) — that is exactly what this module never does.
 *   Since BR-12a a conflicting CHAT's delete is the narrowed one
 *   (merge-chat-branch-keep.ts): every branch only the current side has
 *   stays, with its messages, their variants and everything else hanging on
 *   it — only what the backup also has is replaced. The one case a keep
 *   cannot survive — a kept branch whose fork anchor the replacement would
 *   delete — refuses the merge before anything is written
 *   (`merge_branch_anchor_lost`, naming the branch). What a scoped delete
 *   still takes with it are the rows whose own FK actions point into the
 *   entity's family (traces of replaced messages, a copilot thread bound to
 *   a replaced branch) — the FK-true content of the entity being replaced,
 *   preserved by the restore point;
 * - «keep both» gives the backup entity a fresh id and inserts its family
 *   under it, re-id'ing colliding family-row ids too, and rewrites every
 *   ARRIVING row's references through the inventory's reference sites —
 *   foreign keys, FK-less soft pointers, polymorphic junctions, and the
 *   legacy flat-asset pointers (relocated per the probed file facts) — plus
 *   every declared JSON reference site (BR-8b, backup-json-columns.ts): the
 *   engine's post-insert pass rewrites an inserted row's JSON columns
 *   through the declared shapes with the SAME seeded id map, carries an
 *   unparseable document exactly as it came (counted in
 *   `skippedJsonDocuments`), and never touches rows of the CURRENT install
 *   (only the rows this merge inserted are addressed, by the identity
 *   RETURNING captured at insert time);
 *   rows in the CURRENT install are never rewritten (the current entity the
 *   user kept keeps every reference pointing at it);
 * - entities only in the backup are inserted under every policy; identical
 *   entities write nothing; the current install's singleton and install-
 *   local tables are never touched (every destination starts as the current
 *   database's state — the copy is one, the working database the other — so
 *   they survive by construction); the traces family
 *   follows its checkbox — a backup taken without traces carries no trace
 *   rows, so nothing arrives (a backup with traces merges per the policy).
 *
 * The write phase runs in ONE transaction with `PRAGMA defer_foreign_keys`:
 * arriving rows may reference entities inserted later in the same pass, and
 * a missed rewrite surfaces as a COMMIT failure — the merge refuses with
 * `merge_apply_failed`, never half-installed. The transaction opens with
 * `BEGIN IMMEDIATE` BEFORE the classification reads, not only the writes:
 * on the live destination a read that predates the write lock could be
 * overtaken by another connection's write and classify against a state the
 * write phase never sees; under the write lock the reads and the writes see
 * one state (on a copy it changes nothing). A failed run rolls back — a
 * failed copy is removed, and a failed live run leaves the working file and
 * its rows exactly as they were.
 *
 * The finally's packed-copy rituals are the COPY's, never the live file's:
 * `PRAGMA journal_mode = DELETE` would take the working database out of WAL,
 * and the failure removal would delete it. The live connection carries the
 * app connections' busy_timeout, so its `BEGIN IMMEDIATE` waits out a short
 * writer the way every other connection does.
 *
 * Identities and skips: a re-id is generated for the kept-both root entity
 * and for every arriving family row whose id collides with a current row of
 * the same table (both installs may share history). Two named exceptions
 * skip the arriving copy instead: content-addressed rows
 * (`prompt_trace_chunks` — the id IS the content hash, so a collision is the
 * identical chunk, and the arriving references simply keep pointing at the
 * current one), and entities whose key cannot be rewritten (a keyless root
 * whose key columns reference nothing that was re-id'd — e.g. a
 * `builtin_experience_dismissals` tombstone that already exists: keep-both
 * degrades to keep-current for that one entity). Unique NON-entity columns
 * (`scripts.creation_intent_id`, `experience_visuals.stable_key` —
 * idempotency/provenance keys per the inventory's own reasons) are nulled on
 * a colliding arriving value instead of blocking the insert.
 *
 * No silent skip: every skip is counted and reported. An arriving entity
 * whose family FOREIGN KEY points at a row that will not exist in the merged
 * database skips WHOLE (root row and family together — a review round bound
 * to a skipped thread skips with it): the row describes something the merged
 * install does not have (under keep-current a conflicting chat whose branch
 * plan brings nothing does not arrive, so a copilot thread bound to a branch
 * only the backup's version has would otherwise refuse the WHOLE merge at
 * COMMIT; a branch the planner DID plan arrives, and the hangers on it
 * resolve through the owners index), and losing it without a trace is not
 * acceptable. Arrivals that depend only on EACH OTHER
 * — a dependency cycle (two new chats whose experience configs name each
 * other as the RP-context source) — are not stuck undecided: they import
 * together (RV-7), and a genuine missing dependency still skips THROUGH a
 * cycle, counted. Every arrival carries a final verdict — written or
 * counted, never lost between the two. Both skip kinds — these entity skips
 * and the insert's own per-row identity skips — ride the result per table
 * (`skippedEntities`, `skippedRows`) for the stager's log line. The
 * overwritten root's own insert-refusal is not one of them: under «take
 * from backup» the root row arrived by its update, and counting its
 * expected refusal reported a skip where nothing was lost (RV-11, the
 * supervisor's live check S-5 of 2026-12-13).
 *
 * Dependent rows (RV-8, wave 9 item 8): classification precedes the
 * replacement, and an identical entity never arrives — so replacing a chat
 * cascade-deletes its identical traces, its chat-owned threads and the
 * review rounds bound to them, and under «keep both» those rows would stay
 * attached only to the original. Before identical rows are excluded, an
 * identical entity that hangs (through a family FOREIGN KEY) on a parent
 * arriving by replacement or by fresh identity is PROMOTED to arrive for the
 * apply only, transitively, and takes the normal path (same ids after a
 * replacement, fresh ids with mapped references under «keep both», the
 * existing skip verdicts when a reference cannot be resolved) — the passes
 * live in merge-apply-dependents.ts. With traces omitted, the replaced
 * chats' CURRENT traces whose owner rows survive are written back, and every
 * removed dependent row that neither arrived again nor was written back is
 * counted per table — a merge is a repair attempt: unresolved dependents are
 * counted, never a reason to refuse (the owner's rule of 2026-12-12). The
 * three counts ride the result (`promotedDependents`, `restoredTraceRows`,
 * `lostDependentRows`).
 *
 * Media plan: the engine knows which entities carry on-disk media
 * (`characters/` folders keyed by identity file, `personas/` folders keyed
 * by id) and returns a plan of arriving entities + relocated/copied flat
 * legacy assets for the CALLER (`live-merge-restore.ts`, BR-13c — the
 * merge staging it replaced), which owns the
 * filesystem: staged folder moves, the identity file rewritten to the NEW id
 * for a re-id'd character, collision-resolved directory names. Every other
 * data folder holds retired text since the storage change (SU-8 moved it
 * into the staged tree's own pre-unification folder during validation), so
 * the plan is media only by construction.
 *
 * File-only content (RV-9, wave 9 item 9): the plan also carries the user
 * themes and the file-backed skills the probed facts classify (`fileItems` —
 * merge-file-plan.ts holds the vocabulary and the per-policy planner). A
 * keep-both re-id of a skill seeds the id map, so every ARRIVING row's skill
 * reference (the declared file-reference sites) follows the fresh id, and a
 * reference that names a file neither side carries is counted and named
 * (`missingFileItems`) — never a refusal (the owner's rule of 2026-12-12).
 * The current install's rows are never rewritten. The file operations that
 * place the chosen files are RV-10's.
 */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { renameWithRetry } from "@vibe-tavern/db";
import { isDomainError, unprocessable } from "../../shared/errors.js";
import { vacuumIntoWithRetry } from "../update/update-db-snapshot.js";
import { NON_ENTITY_ID_COLUMNS, ROOT_ENTITIES, type RootEntityRule } from "./backup-inventory.js";
import type { JsonReferenceSite } from "./backup-json-columns.js";
import {
	BACKUP_SCHEMA,
	collectRootEntitySets,
	q,
	readSchemaFacts,
	type MergeSchemaFacts,
} from "./backup-merge-analysis.js";
import {
	buildSiteIndex,
	collectArrivingFileReferences,
	decodeKey,
	FAMILY_MEDIA_ROOTS,
	ID_MAP_TABLE,
	identityColumns,
	keyPredicate,
	ownedAttribution,
	restrictOwnedRows,
	readDisplayName,
	type ArrivingEntity,
	type MergeKeyValue,
	type RootWork,
} from "./merge-apply-statements.js";
import { buildRootArrivals } from "./merge-apply-arrivals.js";
import { insertEntityFamily } from "./merge-apply-insert.js";
import type { MergeApplyResult, MergeMediaAssetEntry, MergeMediaEntityEntry } from "./merge-apply-result.js";
import {
	missingFileItemsFromReferences,
	planMergeFileItems,
	type MergeConflictPolicy,
	type MergeFileItemFacts,
	type MergeFileCurrentIds,
} from "./merge-file-plan.js";
import { resolveArrivalDecisions } from "./merge-apply-skip-pass.js";
import { collectArrivingOwnersIndex, countLostDependentRows, planDependentRows, restoreReplacedTraces, type ClassifiedRootWork } from "./merge-apply-dependents.js";
import { buildJsonSiteIndex, rewriteInsertedJsonColumns, rewriteJsonForRootRow, type JsonIdLookup } from "./merge-json-rewrite.js";
import { applyCharacterVersions, planCharacterVersions } from "./merge-character-versions.js";
import type { MergePortraitFacts } from "./merge-portrait-facts.js";
import { planChatBranchImports } from "./merge-chat-branches.js";
import { planSwipeTraces } from "./merge-chat-swipes.js";
import { readChatAssetIds } from "./merge-chat-asset-refs.js";
import { applyTakeBackupDeletes } from "./merge-chat-branch-keep.js";

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * The ONE conflict choice the user made for all conflicts (the plan's
 * "ask on restore" rule — one choice, per root entity). Declared in
 * merge-file-plan.ts since RV-9 (the extracted file planner needs it without
 * importing the engine); re-exported here so every importer keeps its path.
 */
export { MERGE_CONFLICT_POLICIES } from "./merge-file-plan.js";
export type { MergeConflictPolicy } from "./merge-file-plan.js";

/** The probed file fact for one legacy flat-asset id (`data/assets/{id}.{ext}`),
 *  supplied by the stager which owns the filesystem. */
export type AssetFileFact = "missing-live" | "identical" | "differs";

export interface ApplyMergePoliciesInput {
	/** The live SQLite database file path — read through VACUUM INTO for the
	 *  copy destination; written through the engine's own connection when the
	 *  live destination is selected. */
	readonly currentDbPath: string;
	/** The schema-upgraded backup snapshot copy, ATTACHed as the backup side. */
	readonly backupDbCopyPath: string;
	readonly conflictPolicy: MergeConflictPolicy;
	/** Whether the backup claims to carry the secret columns; when false a
	 *  «take from backup» root update preserves the CURRENT secret values
	 *  (a keys-off backup does not claim to carry the key). */
	readonly secretsIncluded: boolean;
	/** Whether the backup claims to carry the trace family (the manifest's
	 *  flag; a legacy zip reports the may-contain direction, true). False →
	 *  the traces-omitted keep runs: the replaced chats' current traces whose
	 *  owner rows survive the replacement are written back (RV-8). */
	readonly tracesIncluded: boolean;
	/** Per flat-asset id, how the two sides' files compare. */
	readonly assetFileFacts: Readonly<Record<string, AssetFileFact>>;
	readonly incomingAssetDigests?: ReadonlyMap<string, string>;
	readonly portraitFacts?: MergePortraitFacts;
	/** RV-9: per file root, per backup-carried item id, how the two sides'
	 *  files compare (merge-file-inventory.ts's probe of the staged tree vs
	 *  the live data dir — the engine stays filesystem-free, the stager
	 *  probes, exactly like the flat-asset facts). */
	readonly fileItemFacts: MergeFileItemFacts;
	/** RV-9: per file root, the CURRENT install's item ids — the collision
	 *  set a keep-both fresh id resolves against and the resolvability side
	 *  of the missing-reference count. */
	readonly fileItemCurrentIds: MergeFileCurrentIds;
}

/** The copy destination (the default; no restore caller since BR-13 — the
 *  live merge names the live destination instead — only the tests use it):
 *  the engine makes a fresh `VACUUM INTO` copy at `destinationPath`, merges
 *  into it, and removes it again on a failure. */
export interface ApplyMergePoliciesCopyInput extends ApplyMergePoliciesInput {
	/** The merged copy to create (must not exist — VACUUM INTO refuses). */
	readonly destinationPath: string;
	/** The copy is the default; the literal on both variants keeps the union
	 *  discriminable (a run is one or the other, never both). */
	readonly writeIntoLiveDatabase?: false;
}

/** The live destination (BR-13a): the engine writes into the WORKING database
 *  itself — no copy is made, the packed-copy rituals of the finally stay off
 *  it, and a failure's ROLLBACK (not a removal) is the safety. The result's
 *  `destinationPath` is this file. */
export interface ApplyMergePoliciesLiveInput extends ApplyMergePoliciesInput {
	readonly writeIntoLiveDatabase: true;
}

// The RESULT types (MergeMediaEntityEntry, MergeMediaAssetEntry,
// MergeMediaPlan, MergeApplyResult) moved VERBATIM to merge-apply-result.ts
// with BR-13a — the live destination's input work pushed this file over its
// arch-gate cap, the same extraction remedy as every phase helper before.
// Re-exported so every importer keeps its path (the MERGE_CONFLICT_POLICIES
// precedent below).
export type {
	MergeApplyResult,
	MergeMediaAssetEntry,
	MergeMediaEntityEntry,
	MergeMediaPlan,
} from "./merge-apply-result.js";

// ─── Constants ───────────────────────────────────────────────────────────────

// FAMILY_MEDIA_ROOTS and MEDIA_DISPLAY_NAME_COLUMN (the media-bearing roots
// and the display-name read the media plan is built from) moved VERBATIM to
// merge-apply-statements.ts with the RV-9 file-reference work — the row-read
// helpers sit beside the attribution vocabulary they are built on, and the
// extraction keeps this file under its arch-gate cap.

/** Family tables whose id IS the content (see the module doc). */
const CONTENT_ADDRESSED_TABLES: ReadonlySet<string> = new Set(["prompt_trace_chunks"]);

// Which entities each policy arrives with, and the phase vocabulary the
// write phases walk (RootWork / ArrivingEntity) — moved VERBATIM to
// merge-apply-statements.ts with the RV-9 file-reference work (the same
// extraction remedy as every phase helper before).

// The statement builders this module's phases are written with — the key
// predicates, the family-row attribution, the per-column reference
// rewrites, and the «take from backup» write statements (the scoped family
// delete and the root update) — live in merge-apply-statements.ts
// (extracted when the skip pass pushed this file over the arch-gate cap;
// the write statements moved with the BR-8b JSON pass). The JSON rewrite
// lives in merge-json-rewrite.ts (the same remedy, BR-8b), and the skip
// decisions themselves — the fixpoint and the per-arrival verdict — live in
// merge-apply-skip-pass.ts (the same remedy again, RV-7's cycle fix).


// ─── The engine ──────────────────────────────────────────────────────────────

/**
 * Merge the upgraded backup copy into a fresh copy of the current database —
 * or, with the live destination, into the working database itself — under
 * the ONE conflict policy, and return the media plan the stager turns into
 * folder/file operations. Refuses with `merge_apply_failed` when any write
 * fails (a commit-time FK violation included), and with the named
 * `merge_branch_anchor_lost` before the first write when a kept branch's
 * fork anchor would be deleted (BR-12a) — a failed run's copy is removed
 * and a failed live run rolls back to the file exactly as it was; nothing
 * half-merged survives either way.
 */
export async function applyMergePolicies(
	input: ApplyMergePoliciesCopyInput | ApplyMergePoliciesLiveInput,
): Promise<MergeApplyResult> {
	// BR-13a: the live destination writes into the working database itself —
	// no copy is made, and the finally's packed-copy rituals stay off it.
	const liveDestination = input.writeIntoLiveDatabase === true;
	const destinationPath = liveDestination ? input.currentDbPath : input.destinationPath;
	if (!liveDestination) {
		// The consistent copy: a single self-contained file of the live database.
		await vacuumIntoWithRetry(input.currentDbPath, destinationPath);
	}
	const db = new Database(destinationPath);
	let succeeded = false;
	try {
		db.exec("PRAGMA foreign_keys = ON");
		if (liveDestination) {
			// The app connections' own contention rule (db-connection.ts): bun
			// defaults busy_timeout to 0 — the engine's BEGIN IMMEDIATE below
			// must WAIT for a short writer the way every other connection does,
			// instead of failing at once.
			db.exec("PRAGMA busy_timeout = 5000");
		}
		db.exec(`ATTACH DATABASE '${input.backupDbCopyPath.replaceAll("'", "''")}' AS ${BACKUP_SCHEMA}`);
		const facts = readSchemaFacts(db);
		const byTable = new Map(facts.map((f) => [f.table, f]));
		const assetsRule = ROOT_ENTITIES.find((r) => r.root === "assets");
		const sitesByTable = buildSiteIndex();
		const jsonSitesByTable = buildJsonSiteIndex();

		// ── The ONE transaction, opened BEFORE the classification: on the live
		// destination a read that predates the write lock could be overtaken
		// by another connection's write — under `BEGIN IMMEDIATE` the
		// classification classifies the exact state the write phase writes
		// (on a copy it changes nothing).
		db.exec("BEGIN IMMEDIATE");
		try {
			db.exec("PRAGMA defer_foreign_keys = ON");

			// ── Phase A (read-only): classify every root's backup entities. The
			// traces family participates through the same sets — a backup taken
			// without traces carries no trace rows, so nothing arrives. ALL THREE
			// classifications are kept here: the dependent plan (A2) must see the
			// identical entities before they are excluded, because some of them
			// have to arrive after all.
			const classifiedRoots: ClassifiedRootWork[] = [];
			let versionPlans: ReturnType<typeof planCharacterVersions> = new Map();
			for (const rule of ROOT_ENTITIES) {
				if (rule.class !== "content" && rule.class !== "traces") continue;
				if (rule.root === "assets") continue;
				const rootFacts = byTable.get(rule.root);
				if (rootFacts === undefined) continue;
				const sets = collectRootEntitySets(db, rule, byTable, input.secretsIncluded);
				const mediaConflicts = input.portraitFacts?.conflicts.get(rule.root);
				const isConflict = (key: string) => sets.flaggedIds.has(key) || mediaConflicts?.has(String(decodeKey(key)[0])) === true;
				if (rule.root === "characters" && input.conflictPolicy === "keep-both" && input.portraitFacts !== undefined) {
					versionPlans = planCharacterVersions(db, byTable, [...sets.backupIds].filter((key) => sets.currentIds.has(key) && isConflict(key)), input.portraitFacts.equalCharacterMedia);
				}
				const classified = [];
				for (const encodedKey of sets.backupIds) {
					const inCurrent = sets.currentIds.has(encodedKey);
					const classification = !inCurrent ? ("new" as const) : isConflict(encodedKey) && !(rule.root === "characters" && versionPlans.has(encodedKey)) ? ("conflict" as const) : ("identical" as const);
					classified.push({ classification, encodedKey });
				}
				classifiedRoots.push({ rule, keyColumns: [...sets.keyColumns], classified });
			}

			// ── Phase A2 (read-only, RV-8): the dependent plan — BEFORE identical
			// rows are excluded. An identical entity hanging (through a family
			// FOREIGN KEY) on a parent arriving by replacement («take from
			// backup») or fresh identity («keep both») is promoted to arrive FOR
			// THE APPLY ONLY, transitively; for «take from backup» the same
			// simulation captures the rows the replacement will cascade-remove
			// (the traces-omitted write-back's capture and the lost count).
			// The branch planner runs under EVERY policy since BR-12c: it IS
			// the classifier (one comparison, never a second one beside it —
			// the preview and this engine answer every chat identically), and
			// under «take from backup» an addition chat still receives its rows
			// through the plan (it has no divergence by definition), while a
			// conflict chat gets no plan — the replacement brings every row.
			// Under «keep both» and «keep current» the plans of BR-12b hold as
			// they are: under «keep current» no divergence copy, only the
			// branches only the backup has and the retained swipes.
			const branchAssessments = planChatBranchImports(db, byTable, classifiedRoots, input.assetFileFacts, input.incomingAssetDigests, input.conflictPolicy);
			// The chats root's classification is refined BY the planner's kinds
			// (BR-12c): a `no-op` chat is `identical` for everything the policy
			// does and an `addition` chat arrives through its plan labelled
			// new — never replaced, its own row never re-id'd or updated (B1
			// keys on the arrival's classification below). The refinement runs
			// AFTER the planner: it must still compare every flagged chat — an
			// addition included — to draw its plan; a planner that skipped by
			// the refined classification would plan nothing for additions.
			// A `conflict` chat stays exactly today's conflict.
			const classifiedForPolicy = classifiedRoots.map((work) => work.rule.root !== "chats" ? work : {
				...work,
				classified: work.classified.map((item) => {
					if (item.classification !== "conflict") return item;
					const kind = branchAssessments.get(item.encodedKey)?.kind;
					if (kind === undefined) return item;
					if (kind.kind === "identical" || kind.kind === "no-op") return { ...item, classification: "identical" as const };
					if (kind.kind === "addition") return { ...item, classification: "addition" as const };
					return item;
				}),
			});
			const swipeTraces = planSwipeTraces(db, new Map(input.tracesIncluded ? [...branchAssessments.values()].flatMap((assessment) => (assessment.plan?.seeds ?? [])
				.filter((seed) => seed.table === "message_variants" && seed.target.startsWith("merge-swipe-")).map((seed) => [seed.source, seed.target] as const)) : []));
			const dependentRoots = classifiedForPolicy.map((work) => work.rule.root !== "chats" ? work : {
				...work,
				classified: work.classified.flatMap((item) => {
					const plan = branchAssessments.get(item.encodedKey)?.plan;
					return plan?.alreadyImported ? [] : [plan ? { ...item, ownedRowIds: plan.ownedRowIds } : item];
				}),
			});
			const dependentPlan = planDependentRows({ db, byTable, policy: input.conflictPolicy, classifiedRoots: dependentRoots });
			const roots: RootWork[] = buildRootArrivals({ classifiedRoots: classifiedForPolicy, branchAssessments, swipeTraces, promotedByRoot: dependentPlan.promotedByRoot, policy: input.conflictPolicy });

			// ── Phase B (writes): deferred FKs — arriving rows may reference
			// entities inserted later in the pass, and any missed rewrite
			// surfaces as a commit failure instead of a silent dangling id.
			db.exec(
				`CREATE TEMP TABLE ${q(ID_MAP_TABLE)} (target_table TEXT NOT NULL, old_id TEXT NOT NULL, new_id TEXT NOT NULL, PRIMARY KEY (target_table, old_id))`,
			);
			const seededMap = new Map<string, Map<string, string>>();
			// Every seed lands in BOTH places: the JS map (the media plan reads
			// the re-id decisions) and the temp table (the statement rewrite
			// expressions read it at INSERT time).
			const seedMap = (targetTable: string, oldId: string, newId: string): void => {
				let perTable = seededMap.get(targetTable);
				if (perTable === undefined) {
					perTable = new Map();
					seededMap.set(targetTable, perTable);
				}
				if (!perTable.has(oldId)) {
					db.query(`INSERT INTO ${q(ID_MAP_TABLE)} (target_table, old_id, new_id) VALUES (?, ?, ?)`).run(targetTable, oldId, newId);
				}
				perTable.set(oldId, newId);
			};
			const applied = { inserted: 0, overwritten: 0, keptBoth: applyCharacterVersions(db, versionPlans) };
			for (const assessment of branchAssessments.values()) for (const { table, source, target } of assessment.plan?.seeds ?? []) seedMap(table, source, target);
			for (const [source, trace] of swipeTraces) seedMap("prompt_traces", source, trace.target);
			const mediaEntities: MergeMediaEntityEntry[] = [];
			const mediaAssets: MergeMediaAssetEntry[] = [];
			const planAsset = (value: string, attachment?: true): void => {
				if (mediaAssets.some((asset) => asset.fromAssetId === value)) return;
				const fact = input.assetFileFacts[value];
				if (fact !== "differs" && fact !== "missing-live") return;
				const toAssetId = fact === "differs" ? randomUUID() : value;
				if (toAssetId !== value) seedMap("assets", value, toAssetId);
				mediaAssets.push({ fromAssetId: value, toAssetId, ...(attachment ? { attachment } : {}) });
			};
			// The JSON rewrite's id map read (BR-8b): the map is fully seeded in
			// B2/B3 before the first insert, so every arriving row's JSON sees
			// the complete mapping — the COALESCE rule of the scalar rewrites.
			const jsonLookup: JsonIdLookup = (root, id) => seededMap.get(root)?.get(id) ?? id;
			const jsonSkips: Record<string, number> = {};
			// The flat arriving-entity list, in the roots' own order — every
			// write phase below walks THIS list, and the skip pass (B2c)
			// addresses each entity by its index in it.
			const branchImportFor = (entity: ArrivingEntity) => entity.work.rule.root === "chats" ? branchAssessments.get(entity.arrival.encodedKey)?.plan : undefined;
			const entities: ArrivingEntity[] = roots.flatMap((work) => work.arrivals.map((arrival) => {
				const plan = work.rule.root === "chats" ? branchAssessments.get(arrival.encodedKey)?.plan : undefined;
				return { work: plan ? { ...work, ownedRowIds: plan.ownedRowIds } : work, arrival };
			}));

			// ── B1. «take from backup»: scoped family deletions + the root row's
			// update — one call into merge-chat-branch-keep.ts since BR-12a: the
			// pre-write anchor refusal, then the chat's NARROWED delete (every
			// branch only the current side has stays, with everything hanging on
			// it) beside the plain scoped delete of every other root; the root
			// row is UPDATEd, never DELETEd — see the module doc.
			if (input.conflictPolicy === "take-backup") {
				applied.overwritten += applyTakeBackupDeletes(db, entities, byTable, input.secretsIncluded);
			}

			// ── B2. Collision maps (post-deletion state): every arriving family
			// row whose id collides with a current row of the same table gets a
			// fresh id. Content-addressed tables are skipped (see module doc).
			// The ROOT table joins the walk only where its id may actually be
			// re-id'd: a kept-both conflict (always), a new entity (cannot
			// collide — nothing to seed), a promoted identical dependent (RV-8 —
			// its cascade-deleted rows are absent from main, so nothing seeds
			// unless a row SURVIVED the replacement, in which case the fresh id
			// is the copy's); a «take from backup» conflict NEVER (its root id
			// is updated in place, and a seeded map would insert a duplicate
			// copy next to the updated row).
			for (const entity of entities) {
				const work = entity.work;
				const arrival = entity.arrival;
				const keyValues = decodeKey(arrival.encodedKey);
				const rootSeedsArrival = !(input.conflictPolicy === "take-backup" && arrival.classification === "conflict");
				const branchImport = branchImportFor(entity);
				const idKeyedRoot = byTable.get(work.rule.root)?.primaryKeys.length === 1;
				for (const table of [work.rule.root, ...work.rule.owns]) {
					if (CONTENT_ADDRESSED_TABLES.has(table)) continue;
					if (table === work.rule.root && (!(rootSeedsArrival && idKeyedRoot) || branchImport)) continue;
					const tableFacts = byTable.get(table);
					if (tableFacts === undefined) continue;
					const identity = identityColumns(tableFacts, work.rule, work.keyColumns);
					if (identity.length !== 1) continue; // junction pks are structurally collision-free (owner part is fresh)
					// A catalog id is the row's identity by definition (the
					// inventory's non-entity list): it is never re-id'd — its
					// collision skips at insert time (keep-current degradation).
					if (NON_ENTITY_ID_COLUMNS.some((entry) => entry.table === table && entry.column === identity[0])) continue;
					const filter = table === work.rule.root
						? { sql: keyPredicate(work.keyColumns, table), params: [...keyValues] }
						: restrictOwnedRows(ownedAttribution(BACKUP_SCHEMA, table, work.rule, byTable, work.keyColumns, keyValues, table), table, work.ownedRowIds?.get(table));
					// The COLLIDING arriving rows only: the id exists in main —
					// those are the ones a fresh id must replace.
					const rows = db
						.query(
							`SELECT ${identity.map((c) => `${q(table)}.${q(c)}`).join(", ")} FROM ${q(BACKUP_SCHEMA)}.${q(table)} WHERE ${filter.sql} AND EXISTS (SELECT 1 FROM main.${q(table)} AS meX WHERE meX.${q(identity[0])} = ${q(table)}.${q(identity[0])})`,
						)
						.all(...filter.params) as Record<string, unknown>[];
					for (const row of rows) {
						const id = String(row[identity[0]]);
						if (!seededMap.get(table)?.has(id)) seedMap(table, id, randomUUID());
					}
				}
				// A kept-both conflict's ROOT id is ALWAYS re-id'd — that is the
				// policy's whole point (the current row keeps the old id) — even
				// when the collision walk above found no family collision. The ONE
				// exception mirrors the walk's own rule: a catalog id is the
				// entity's identity by definition (the inventory's non-entity
				// list) and is never re-id'd — a re-id'd tombstone would point at
				// a built-in no code defines — so its collision degrades to
				// keep-current at insert time, like the keyless roots' does.
				const rootIdentity = idKeyedRoot ? identityColumns(byTable.get(work.rule.root)!, work.rule, work.keyColumns)[0] : undefined;
				if (
					input.conflictPolicy === "keep-both" && arrival.classification === "conflict" && idKeyedRoot && !branchImport
					&& !NON_ENTITY_ID_COLUMNS.some((entry) => entry.table === work.rule.root && entry.column === rootIdentity)
				) {
					const oldId = String(keyValues[0]);
					if (!seededMap.get(work.rule.root)?.has(oldId)) {
						seedMap(work.rule.root, oldId, randomUUID());
					}
				}
			}

			// ── B2b. The arriving-row owners index: for every arriving entity,
			// the raw backup identity ids of its family rows. A skip candidate's
			// FK value resolves through THIS index to the entity its target row
			// belongs to — the entity whose own decision then decides the value.
			// (Built by the ONE collector the dependent plan's promotion also
			// uses — merge-apply-dependents.ts; raw ids on purpose: the id map
			// only renames ARRIVING rows, so a mapped id is always an arriving
			// row's id and the raw value finds the same owner either way — while
			// a main-side row keeps its id untouched (only current content is
			// never rewritten).)
			const owners = collectArrivingOwnersIndex(
				db,
				entities.map((entity) => ({ rule: entity.work.rule, keyColumns: entity.work.keyColumns, encodedKey: entity.arrival.encodedKey, ownedRowIds: entity.work.ownedRowIds })),
				byTable,
			);

			// ── B2c. The skip decisions: an arriving entity whose family FOREIGN
			// KEY points at a row that will not exist in the merged database
			// skips WHOLE (root row and family together) — the row describes
			// something the merged install does not have, and letting it arrive
			// would refuse the whole merge at COMMIT (`merge_apply_failed`).
			// The pass (merge-apply-skip-pass.ts) cascades skips forward and —
			// RV-7 — resolves mutually dependent arrivals together instead of
			// leaving them pending: every arrival below carries a final verdict
			// (written or counted), and every skip is counted per root table.
			// «Take from backup» conflicts never skip: their family was deleted
			// and their root updated in B1 before this pass, and every FK value
			// of a backup row resolves to a backup row (the backup is
			// FK-consistent) whose entity arrives under this policy or sits
			// identical in main — so a half-applied overwrite is impossible by
			// construction, not by hope. They are pre-decided «insert» here.
			const initialDecisions = new Map<number, "insert" | "skip" | "pending">();
			entities.forEach((entity, index) => {
				initialDecisions.set(index, input.conflictPolicy === "take-backup" && entity.arrival.classification === "conflict" ? "insert" : "pending");
			});
			const { decisions, skippedEntities } = resolveArrivalDecisions({ db, entities, byTable, owners, initialDecisions, mapId: jsonLookup });

			// ── B3. Flat-asset pointers: the probed file facts decide relocate
			// (fresh id, pointer rewritten through the map) or copy (same id).
			// Skipped entities contribute nothing — their media must not move.
			for (const [index, entity] of entities.entries()) {
				if (decisions.get(index) !== "insert") continue;
				const work = entity.work;
				const pointerSites = (assetsRule?.sites ?? []).filter((s) => s.table === work.rule.root && s.kind === "pointer");
				if (pointerSites.length === 0) continue;
				const keyValues = decodeKey(entity.arrival.encodedKey);
				const columns = pointerSites.map((s) => s.column);
				const row = db
					.query(`SELECT ${columns.map((c) => `${q(work.rule.root)}.${q(c)}`).join(", ")} FROM ${q(BACKUP_SCHEMA)}.${q(work.rule.root)} WHERE ${keyPredicate(work.keyColumns, work.rule.root)}`)
					.get(...keyValues) as Record<string, unknown> | null;
				if (row === null) continue;
				for (const column of columns) {
					const value = row[column];
					if (typeof value !== "string" || value.length === 0) continue;
					planAsset(value);
				}
			}
			for (const [index, entity] of entities.entries()) {
				if (decisions.get(index) !== "insert" || !branchImportFor(entity)) continue;
				const [chatId] = decodeKey(entity.arrival.encodedKey);
				if (typeof chatId === "string") for (const assetId of readChatAssetIds(db, BACKUP_SCHEMA, chatId, entity.work.ownedRowIds)) planAsset(assetId, true);
			}

			// ── B3b (RV-9): the file-only content — user themes and the
			// file-backed skill libraries. The probed facts classify each item;
			// the ONE choice decides every conflict exactly as it decides a
			// database entity's (merge-file-plan.ts's planner: keep-current plans
			// nothing, take-backup overwrites the current name, keep-both re-ids
			// under a fresh, collision-free id). A re-id seeds the id map BEFORE
			// the inserts, so every arriving row's skill reference (the declared
			// file-reference sites) follows the fresh id; current rows are never
			// rewritten — the map only carries arriving content.
			const filePlan = planMergeFileItems(input.conflictPolicy, input.fileItemFacts, input.fileItemCurrentIds);
			for (const seed of filePlan.reidSeeds) {
				seedMap(seed.root, seed.backupId, seed.appliedId);
			}

			// ── B4. The inserts: one statement per arriving entity per family
			// table, every reference column rewritten through the id map, and a
			// post-rewrite NOT EXISTS so a row whose identity cannot be made
			// unique skips instead of failing the merge (see module doc). The
			// skip-decided entities (B2c) never reach this loop; the per-row
			// skips of the ones that do are counted per table — no silent skip.
			const skippedRows: Record<string, number> = {};
			const promotedDependents: Record<string, number> = {};
			for (const [index, entity] of entities.entries()) {
				if (decisions.get(index) !== "insert") continue;
				const work = entity.work;
				const arrival = entity.arrival;
				const keyValues = decodeKey(arrival.encodedKey);
				const branchImport = branchImportFor(entity);
				for (const [table, count] of insertEntityFamily(db, work, byTable, sitesByTable, jsonSitesByTable, jsonLookup, jsonSkips, keyValues, branchImport !== undefined, branchImport?.swipeIndices)) {
					// The overwritten root's own insert-refusal is expected (RV-11):
					// under «take from backup» the conflict's ROOT row was UPDATEd
					// in place in B1, so its insert is refused by its own identity
					// — the row ARRIVED by the update, and counting the refusal
					// reported a skip where nothing was lost (the supervisor's live
					// check S-5 of 2026-12-13). Exactly one row matches the
					// entity's key predicate, so the refusal IS the whole root
					// count here; genuine family-row skips keep counting.
					if (input.conflictPolicy === "take-backup" && arrival.classification === "conflict" && table === work.rule.root) continue;
					skippedRows[table] = (skippedRows[table] ?? 0) + count;
				}
				for (const fork of branchImport?.forks ?? []) db.query("UPDATE chat_branches SET parent_branch_id = ?, forked_from_message_id = ? WHERE id = ?")
					.run(fork.parent, fork.anchor, fork.target);
				// A «take from backup» conflict's ROOT row was UPDATEd in place
				// (B1) — it never passes the insert above, so its JSON fix-up
				// runs through its unchanged key (see rewriteJsonForRootRow).
				if (input.conflictPolicy === "take-backup" && arrival.classification === "conflict") {
					const rootSkips = rewriteJsonForRootRow(db, byTable.get(work.rule.root), work.keyColumns, keyValues, jsonSitesByTable.get(work.rule.root) ?? [], jsonLookup);
					for (const [key, count] of Object.entries(rootSkips.skipped)) {
						jsonSkips[key] = (jsonSkips[key] ?? 0) + count;
					}
				}
				if (arrival.classification === "promoted") promotedDependents[work.rule.root] = (promotedDependents[work.rule.root] ?? 0) + 1;
				else if (arrival.classification === "new") applied.inserted += 1;
				else if (input.conflictPolicy === "keep-both") applied.keptBoth += 1;
				// (a take-backup conflict was counted at its update, above)

					const mediaKind = FAMILY_MEDIA_ROOTS[work.rule.root];
					if (mediaKind !== undefined) {
						const backupId = String(keyValues[0]);
						const reidTo = seededMap.get(work.rule.root)?.get(backupId);
						mediaEntities.push({
							kind: mediaKind,
							backupId,
							appliedId: reidTo ?? backupId,
							// A promoted identical media entity is not an overwrite (its
							// parent is) — it arrives as its own insert/re-id copy.
							action: reidTo !== undefined ? "reid" : arrival.classification === "conflict" ? "overwrite" : "insert",
							displayName: readDisplayName(byTable.get(work.rule.root), db, work, keyValues),
						});
					}
				}

				// ── B4b (RV-9): the arriving rows' file references. A value at a
				// declared file-reference site that names a file neither side
				// carries is counted and named — never a refusal, never a silent
				// loss (the owner's rule); a reference either side can satisfy
				// resolves (a kept-both re-id already rewrote it above). Rows that
				// do not arrive contribute nothing; the current install's rows are
				// never read for this (their references were resolvable or not
				// before the merge — not its doing). Unparseable JSON documents
				// yield no ids here; the JSON fix-up pass counts them.
				const referencedByRoot: Record<string, Set<string>> = {};
				for (const [index, entity] of entities.entries()) {
					if (decisions.get(index) !== "insert") continue;
					for (const [root, ids] of Object.entries(
						collectArrivingFileReferences(db, entity.work.rule, byTable, entity.work.keyColumns, decodeKey(entity.arrival.encodedKey)),
					)) {
						let set = referencedByRoot[root];
						if (set === undefined) {
							set = new Set<string>();
							referencedByRoot[root] = set;
						}
						for (const id of ids) set.add(id);
					}
				}
				const missingFileItems = missingFileItemsFromReferences(referencedByRoot, input.fileItemFacts, input.fileItemCurrentIds);

			// ── B5 (RV-8, still inside the transaction): the dependent rows'
			// write-side companions. With traces omitted the replaced chats'
			// current traces whose owner rows exist are written back (the
			// capture rode the dependent plan); afterwards every removed
			// dependent row that neither arrived again nor was written back is
			// counted per table — the replacement's named cost, never a silent
			// loss, never a refusal.
			const restoredTraceRows = input.tracesIncluded || dependentPlan.removed.traceCaptureTable === null
				? {}
				: restoreReplacedTraces(db, dependentPlan.removed.traceCaptureTable, byTable.get("prompt_traces")!, byTable);
			const lostDependentRows = countLostDependentRows(db, dependentPlan.removed);

			db.exec("COMMIT");
			succeeded = true;
			return {
				mediaPlan: { entities: mediaEntities, assets: mediaAssets, fileItems: filePlan.entries },
				destinationPath,
				applied,
				skippedEntities,
				skippedRows,
				skippedJsonDocuments: jsonSkips,
				promotedDependents,
				restoredTraceRows,
				lostDependentRows,
				missingFileItems,
			};
		} catch (error) {
			try {
				db.exec("ROLLBACK");
			} catch (rollbackError) {
				console.warn(`[backup] merge engine: the failed transaction could not be rolled back cleanly (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`);
			}
			// A refusal the engine itself named (BR-12a's anchor refusal — the
			// supervisor's reading) keeps its own code: the client maps it to
			// the sentence that names the way out. The wrapper below is for
			// failures nobody named.
			if (isDomainError(error)) throw error;
			throw unprocessable("The merge could not be applied to the destination database.", {
				reason: "merge_apply_failed",
				detail: error instanceof Error ? error.message : String(error),
			});
		}
	} finally {
		try {
			db.exec(`DETACH DATABASE ${BACKUP_SCHEMA}`);
		} catch (error) {
			console.warn(`[backup] merge engine: detaching the backup copy failed (${error instanceof Error ? error.message : String(error)})`);
		}
		// The packed snapshot's own rule: a self-contained single file, no
		// `-wal`/`-shm` sidecar any consumer could ever look for. The COPY's
		// ritual only — never on the live file (it would take the working
		// database out of WAL).
		if (!liveDestination) {
			try {
				db.exec("PRAGMA journal_mode = DELETE");
			} catch (error) {
				console.warn(`[backup] merge engine: the merged copy could not be switched to the portable journal mode (${error instanceof Error ? error.message : String(error)})`);
			}
		}
		db.close();
		// The failure path removes ITS COPY — through the same measured
		// Windows handle-release window the analysis module covers; a
		// surviving `.tmp-` file is left for the staging sweep. The live file
		// is never removed: the ROLLBACK above already restored it exactly.
		if (!succeeded && !liveDestination) {
			try {
				await renameWithRetry(destinationPath, destinationPath, () => rm(destinationPath, { force: true }), 500);
			} catch (error) {
				console.warn(`[backup] merge engine: the failed merged copy could not be removed and is left for the staging sweep — ${destinationPath} (${error instanceof Error ? error.message : String(error)})`);
			}
		}
	}
}

// The insert pass (one statement per arriving entity per family table, the
// per-table skip counts and the BR-8b JSON fix-up) moved VERBATIM to
// merge-apply-insert.ts when the RV-11 accounting pushed this file over its
// arch-gate cap — the same extraction remedy as every phase helper before.
