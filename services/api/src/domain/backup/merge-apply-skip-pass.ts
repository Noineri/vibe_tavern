/**
 * The merge engine's skip-decision pass (DATA_BACKUP_RESTORE_PLAN BR-8;
 * RV-7). Extracted from backup-merge-apply.ts when the cycle fix pushed that
 * file over its 800-line arch-gate cap — extraction only, every comment
 * carried along (the same recorded remedy as merge-apply-statements.ts and
 * merge-json-rewrite.ts before it).
 *
 * The question the pass answers, per arriving entity: does its whole family
 * (root row + owned rows) have a place in the merged database? Resolution of
 * one FK value: an arriving row (the owners index) follows its owning
 * entity's decision — the entity's own rows arrive with it; anything else
 * must already sit in main, whose state is post-deletion (B1 executed).
 * FK-less pointers are deliberately not resolved here: they are
 * dangling-tolerant by design and never refuse a COMMIT.
 *
 * Two fixpoint facts meet here:
 * - «skip» cascades forward: an arrival whose FK value dangles (a row that
 *   will not exist in the merged database) skips WHOLE — letting it arrive
 *   would refuse the whole merge at COMMIT (`merge_apply_failed`) — and
 *   every arrival depending on it skips with it (a review round bound to a
 *   skipped thread skips with it);
 * - mutual dependency must not hang the pass: two arrivals pointing at each
 *   other would otherwise stay «pending» forever (RV-7's defect — neither
 *   written nor counted, no verdict at all). At convergence a still-pending
 *   arrival has NO dangling value and NO skipped owner (either would have
 *   decided it, and every verdict re-propagates until a full round changes
 *   nothing), so all its unresolved edges point at other pending arrivals:
 *   they insert TOGETHER, the deferred FKs at COMMIT verify the union, and a
 *   genuinely broken case still refuses there.
 *
 * No silent skip: the returned `skippedEntities` counts every skip per ROOT
 * table, and every arrival leaves with a final verdict — written (insert)
 * or counted (skip), never undecided.
 */

import { Database } from "bun:sqlite";
import { BACKUP_SCHEMA, q, type MergeSchemaFacts } from "./backup-merge-analysis.js";
import { decodeKey, keyPredicate, ownedAttribution, restrictOwnedRows, type RootWork } from "./merge-apply-statements.js";

// ─── Types ───────────────────────────────────────────────────────────────────

/** The final verdict of one arriving entity: its family is written (insert)
 *  or it is counted under its root (skip). "pending" never survives the
 *  pass — see the module doc. */
export type ArrivalVerdict = "insert" | "skip";

/** The in-pass decision state: a final verdict, or not yet decidable while
 *  an FK target's owning entity is itself undecided. */
export type PendingVerdict = ArrivalVerdict | "pending";

/** One arriving entity the pass decides, structurally: the engine's flat
 *  write-phase entry (its root rule + key columns, its classification +
 *  encoded key). "promoted" (RV-8) marks an identical dependent entity the
 *  dependent plan turned into an arrival — it takes its skip verdict here
 *  like any other arrival. Declared by shape here so the import graph stays
 *  one-way (the engine imports this pass; this pass never imports the
 *  engine). */
export interface SkipPassEntity {
	readonly work: Pick<RootWork, "rule" | "keyColumns" | "ownedRowIds">;
	readonly arrival: { readonly classification: "new" | "conflict" | "promoted"; readonly encodedKey: string };
}

export interface ResolveArrivalDecisionsInput {
	/** The destination connection, inside the write transaction (B1's
	 *  deletions executed, the backup side ATTACHed). */
	readonly db: Database;
	/** The flat arriving-entity list, in the roots' own order — decisions are
	 *  indexed by the entity's index in it. */
	readonly entities: readonly SkipPassEntity[];
	readonly byTable: ReadonlyMap<string, MergeSchemaFacts>;
	/** The arriving-row owners index (the engine's B2b): backup identity id →
	 *  the index of the entity whose family row carries it. */
	readonly owners: ReadonlyMap<string, ReadonlyMap<string, number>>;
	/** The pre-seeded decisions: "pending" everywhere except the entities a
	 *  policy never lets skip — «take from backup» conflicts are pre-decided
	 *  "insert" by the engine (a half-applied overwrite is impossible by
	 *  construction there; see the engine's B2c comment). */
	readonly initialDecisions: ReadonlyMap<number, PendingVerdict>;
	readonly mapId?: (table: string, id: string) => string;
}

export interface ResolveArrivalDecisionsResult {
	/** The FINAL verdict per arrival index — every arrival carries one. */
	readonly decisions: ReadonlyMap<number, ArrivalVerdict>;
	/** Skips counted per ROOT table (the engine's `skippedEntities`). */
	readonly skippedEntities: Readonly<Record<string, number>>;
}

// ─── The pass ────────────────────────────────────────────────────────────────

/**
 * Decide every arriving entity (see the module doc): the fixpoint runs until
 * a full round changes nothing, then the mutually dependent remainder —
 * whose every unresolved edge points at another pending arrival — is
 * resolved to insert together. Every arrival carries a final verdict; every
 * skip is counted under its root.
 */
export function resolveArrivalDecisions(input: ResolveArrivalDecisionsInput): ResolveArrivalDecisionsResult {
	const { db, byTable } = input;
	const decisions = new Map<number, PendingVerdict>(input.initialDecisions);
	const mainRowExists = (table: string, id: string): boolean => {
		const pk = byTable.get(table)?.primaryKeys ?? [];
		if (pk.length !== 1) {
			throw new Error(`The merge engine cannot resolve an FK target of ${table}: expected a single-column primary key.`);
		}
		return db.query(`SELECT 1 FROM main.${q(table)} WHERE ${q(pk[0])} = ? LIMIT 1`).get(input.mapId?.(table, id) ?? id) !== null;
	};
	let progressed = true;
	while (progressed) {
		progressed = false;
		for (const [index, entity] of input.entities.entries()) {
			if (decisions.get(index) !== "pending") continue;
			const verdict = decideArrival(db, entity, byTable, input.owners, decisions, index, mainRowExists);
			if (verdict !== "defer") {
				decisions.set(index, verdict);
				progressed = true;
			}
		}
	}
	// RV-7 — convergence with pending arrivals left means MUTUAL DEPENDENCY:
	// a dangling value or a skipped owner would have decided this arrival
	// above (and every verdict re-propagates until a full round changes
	// nothing), so whatever is still pending depends only on other pending
	// arrivals. They insert together; the deferred FKs at COMMIT still refuse
	// a genuinely broken case. Every arrival leaves with a final verdict.
	const finalDecisions = new Map<number, ArrivalVerdict>();
	const skippedEntities: Record<string, number> = {};
	for (const [index, verdict] of decisions) {
		const resolved: ArrivalVerdict = verdict === "pending" ? "insert" : verdict;
		finalDecisions.set(index, resolved);
		if (resolved === "skip") {
			const root = input.entities[index]!.work.rule.root;
			skippedEntities[root] = (skippedEntities[root] ?? 0) + 1;
		}
	}
	return { decisions: finalDecisions, skippedEntities };
}

/**
 * One arriving entity's skip verdict (the fixpoint step): "insert" when
 * every family FK value resolves in the merged database, "skip" when one
 * dangles, "defer" while a target's owning entity is still undecided.
 * EVERY value is scanned before the verdict falls: a genuine missing
 * dependency wins over a defer (an entity both entangled with an undecided
 * cycle and dangling skips, whatever order the PRAGMA lists the FKs in —
 * RV-7), so the outcome no longer depends on the scan order.
 * Resolution of one value: an arriving row (the owners index) follows its
 * entity's decision — the entity's own rows arrive with it; anything else
 * must already sit in main, whose state is post-deletion (B1 executed).
 * FK-less pointers are deliberately not resolved here: they are
 * dangling-tolerant by design and never refuse a COMMIT.
 */
function decideArrival(
	db: Database,
	entity: SkipPassEntity,
	byTable: ReadonlyMap<string, MergeSchemaFacts>,
	owners: ReadonlyMap<string, ReadonlyMap<string, number>>,
	decisions: ReadonlyMap<number, PendingVerdict>,
	selfIndex: number,
	mainRowExists: (table: string, id: string) => boolean,
): ArrivalVerdict | "defer" {
	const keyValues = decodeKey(entity.arrival.encodedKey);
	let defers = false;
	for (const table of [entity.work.rule.root, ...entity.work.rule.owns]) {
		const tableFacts = byTable.get(table);
		if (tableFacts === undefined) continue;
		const fkTargets = new Map(tableFacts.foreignKeys.map((fk) => [fk.column, fk.targetTable]));
		if (fkTargets.size === 0) continue;
		const filter = table === entity.work.rule.root
			? { sql: keyPredicate(entity.work.keyColumns, "meS"), params: [...keyValues] }
			: restrictOwnedRows(ownedAttribution(BACKUP_SCHEMA, table, entity.work.rule, byTable, entity.work.keyColumns, keyValues, "meS"), "meS", entity.work.ownedRowIds?.get(table));
		const fkColumns = [...fkTargets.keys()];
		const rows = db
			.query(`SELECT ${fkColumns.map(q).join(", ")} FROM ${q(BACKUP_SCHEMA)}.${q(table)} AS meS WHERE ${filter.sql}`)
			.all(...filter.params) as Record<string, unknown>[];
		for (const row of rows) {
			for (const column of fkColumns) {
				const value = row[column];
				if (value === null || value === undefined) continue;
				const targetTable = fkTargets.get(column)!;
				const owner = owners.get(targetTable)?.get(String(value));
				if (owner !== undefined) {
					if (owner === selfIndex) continue; // the entity's own family arrives with it
					const ownerDecision = decisions.get(owner);
					if (ownerDecision === "insert") continue;
					if (ownerDecision === "skip") return "skip";
					// A pending owner: a defer — but keep scanning, a genuinely
					// missing value elsewhere in the family must still win (RV-7).
					defers = true;
					continue;
				}
				if (mainRowExists(targetTable, String(value))) continue;
				return "skip";
			}
		}
	}
	return defers ? "defer" : "insert";
}
