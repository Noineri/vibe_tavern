import type { Database, SQLQueryBindings } from "bun:sqlite";
import { createHash } from "node:crypto";
import { canonicalJsonString } from "@vibe-tavern/db";
import { BACKUP_SCHEMA, cascadeChains, q, type MergeSchemaFacts } from "./backup-merge-analysis.js";
import { decodeKey, ownedAttribution } from "./merge-apply-statements.js";
import type { ClassifiedRootWork } from "./merge-apply-dependents.js";
import type { AssetFileFact } from "./backup-merge-apply.js";
import { attachmentIds } from "./merge-chat-asset-refs.js";
import type { RootEntityRule } from "./backup-inventory.js";
import type { MergeConflictPolicy } from "./merge-file-plan.js";
import { compareSwipes, type Swipe } from "./merge-chat-swipes.js";

type Row = Record<string, unknown>;
type Branch = { id: string; parent_branch_id: string | null; forked_from_message_id: string | null };
export type ChatBranchImport = {
	/** Copies the engine re-points AFTER the insert (the arriving row's own
	 *  pointer values still name the backup's ids): a divergence copy's
	 *  `parent` is the branch itself; a «keep current» import re-anchored at
	 *  the parent's last common message (BR-12b) carries the original parent.
	 *  Only the pointer moves, never a message. */
	readonly forks: readonly { source: string; target: string; anchor: string; parent: string }[];
	readonly seeds: readonly { table: string; source: string; target: string }[];
	readonly alreadyImported: boolean;
	readonly ownedRowIds: ReadonlyMap<string, readonly string[]>;
	readonly swipeIndices?: ReadonlyMap<string, number>;
};

/**
 * The ONE per-chat answer of the planner's own comparison (BR-12c, the plan's
 * "apply the scenario rules before counting conflicts"): the analysis counts
 * by it and the engine classifies by it — never a second comparison beside
 * the planner's, so the preview can never promise what the apply breaks.
 * - `identical` — nothing differs (the planner is not consulted);
 * - `no-op` — rows differ and the plan has no rows to bring: every branch the
 *   backup has is identical or merely older, it has no branch the current
 *   side lacks and no reroll to add, or its copies are already imported;
 * - `addition` — the plan has rows and no divergence: a branch only the
 *   backup has (wherever it forks), unused rerolls — and the chat's own row,
 *   its chat-wide rows and its bindings are equal;
 * - `conflict` — with scope `branchConflict` when the difference lies in a
 *   branch (a divergence, an earlier message edited on one side, a branch
 *   with no common message, a link the planner cannot prove, an equal
 *   history whose OTHER owned rows differ, a liveTarget that disagrees, a
 *   retained swipe whose target exists) and scope `chatWideConflict` when the
 *   chat's own row, an unscoped table or a chat-level binding differs, an
 *   outside row references the chat, or the tree itself cannot be read. A
 *   chat may carry both scopes.
 */
export type ChatMergeKind =
	| { readonly kind: "conflict"; readonly branchConflict: boolean; readonly chatWideConflict: boolean }
	| { readonly kind: "addition" }
	| { readonly kind: "no-op" }
	| { readonly kind: "identical" };

/** One chat's full assessment: its kind, and — when the run's policy's walk
 *  plans rows for it — the plan. A conflict chat carries no plan under «take
 *  from backup» (the replacement brings every row and consults no plan);
 *  every other emitted plan rides the entry that produced it. */
export interface ChatBranchAssessment {
	readonly kind: ChatMergeKind;
	readonly plan?: ChatBranchImport;
}

const canonicalRows = (rows: readonly Row[]): string => canonicalJsonString(rows.map((row) => canonicalJsonString(row)).sort());

type RowSeed = ChatBranchImport["seeds"][number];

/** Old imports used whole-chat digests and random row IDs. Recognize an
 * unchanged simple fork even if another branch made that digest obsolete.
 * Never infer a mapping from ambiguous rows or unverified attachment IDs. */
function legacySeeds(source: string, target: string, incoming: Map<string, Row[]>, live: Map<string, Row[]>, matchesAttachments: (row: Row, table: string) => boolean): RowSeed[] | null {
	const scalars = new Set(["chat_branches", "messages", "message_variants", "chat_summaries"]);
	const seeds: RowSeed[] = [];
	const messages = new Map<string, string>();
	for (const table of scalars) {
		const rows = incoming.get(table) ?? [];
		const candidates = [...(live.get(table) ?? [])];
		if (rows.length !== candidates.length) return null;
		for (const row of rows) {
			if (typeof row.id !== "string") return null;
			const { id, ...values } = row;
			if (table === "chat_branches") {
				delete values.parent_branch_id;
				delete values.forked_from_message_id;
			}
			if (values.branch_id === source) values.branch_id = target;
			if (table === "message_variants") {
				if (typeof values.message_id !== "string" || !messages.has(values.message_id)) return null;
				values.message_id = messages.get(values.message_id);
			}
			if (!matchesAttachments(row, table)) return null;
			const signature = canonicalJsonString(values);
			const matches = candidates.filter((candidate) => {
				const { id: candidateId, ...projection } = candidate;
				if (table === "chat_branches") {
					delete projection.parent_branch_id;
					delete projection.forked_from_message_id;
				}
				return typeof candidateId === "string" && signature === canonicalJsonString(projection);
			});
			if (matches.length !== 1 || typeof matches[0].id !== "string") return null;
			const applied = matches[0].id;
			candidates.splice(candidates.indexOf(matches[0]), 1);
			seeds.push({ table, source: id, target: applied });
			if (table === "messages") messages.set(id, applied);
		}
	}
	if ([...incoming, ...live].some(([table, rows]) => !scalars.has(table) && rows.length > 0)) return null;
	return seeds;
}

/** Use the schema's cascade ownership, not a second list of branch tables. */
function branchFamilies(db: Database, schema: string, chatId: string, rule: RootEntityRule, byTable: ReadonlyMap<string, MergeSchemaFacts>) {
	const family = new Set(rule.owns);
	const branchRule: RootEntityRule = { ...rule, root: "chat_branches" };
	const branches = db.query<Row & Branch, [string]>(`SELECT * FROM ${schema}.chat_branches WHERE chat_id = ? ORDER BY id`).all(chatId);
	const byBranch = new Map(branches.map((branch) => [branch.id, new Map<string, Row[]>([["chat_branches", [branch]]])]));
	const unscoped = new Map<string, Row[]>();
	const all = new Map<string, Row[]>();
	for (const table of rule.owns) {
		const read = (filter: ReturnType<typeof ownedAttribution>) => db.query<Row, SQLQueryBindings[]>(`SELECT b.* FROM ${schema}.${q(table)} b WHERE ${filter.sql}`).all(...filter.params);
		const rows = read(ownedAttribution(schema, table, rule, byTable, ["id"], [chatId], "b"));
		all.set(table, rows);
		if (table === "chat_branches") continue;
		if (cascadeChains(table, "chat_branches", family, byTable).length === 0) {
			unscoped.set(table, rows);
			continue;
		}
		if (byTable.get(table)?.primaryKeys.join() !== "id") return null;
		const remaining = new Set(rows.map((row) => row.id));
		for (const [id, branch] of byBranch) {
			const selected = read(ownedAttribution(schema, table, branchRule, byTable, ["id"], [id], "b"));
			if (selected.some((row) => typeof row.id !== "string" || !remaining.delete(row.id))) return null;
			branch.set(table, selected);
		}
		if (remaining.size !== 0) return null;
	}
	return { branches, byBranch, all, unscoped };
}

function validTree(side: NonNullable<ReturnType<typeof branchFamilies>>, root: string): boolean {
	const byId = new Map(side.branches.map((branch) => [branch.id, branch]));
	return side.branches.every((branch) => {
		const seen = new Set<string>();
		let cursor = branch;
		while (cursor.parent_branch_id !== null) {
			if (seen.has(cursor.id)) return false;
			seen.add(cursor.id);
			const parent = byId.get(cursor.parent_branch_id);
			if (!parent || !side.byBranch.get(parent.id)?.get("messages")?.some((row) => row.id === cursor.forked_from_message_id)) return false;
			cursor = parent;
		}
		return cursor.id === root && cursor.forked_from_message_id === null;
	});
}

/** ChatStore branches materialize their entire history, including a private prefix.
 *
 * One planner for «keep both» AND «keep current» (BR-12b — never a second
 * planner and never a filter over the «keep both» answer). The policy changes
 * only the walk: under «keep current» a shared branch that diverged gets no
 * copy (the user kept their branch — a copy of it would be the other policy's
 * result arriving unasked), while a branch only the backup has still arrives
 * WHEREVER it forks — anchored where the backup has it when the anchor will
 * exist in the merged chat, and re-anchored at the parent's last common
 * message when the anchor lies in a divergent tail that does not arrive
 * (the plan's own "Missing branch" scenario: a self-contained history can
 * stand as a separate branch of the same chat without a dangling fork
 * anchor). Under «keep both» the walk reads exactly as it always has.
 *
 * Since BR-12c the planner is also THE classifier: every chat it walks gets
 * its kind ({@link ChatMergeKind}) from this one comparison — the analysis
 * counts by it and the engine classifies by it, so the preview and the apply
 * can never disagree. Under «take from backup» the planner runs too (the
 * engine needs the kinds, and an addition chat receives its rows through the
 * plan — it has no divergence by definition), but a conflict chat gets no
 * plan: the replacement brings every row and consults none. The chat-level
 * declines record the chat-wide scope and the comparison continues, so a chat
 * can carry both scopes (a renamed chat with a diverging tail). */
export function planChatBranchImports(db: Database, byTable: ReadonlyMap<string, MergeSchemaFacts>, roots: readonly ClassifiedRootWork[], assetFacts: Readonly<Record<string, AssetFileFact>>, assetDigests?: ReadonlyMap<string, string>, policy: MergeConflictPolicy = "keep-both"): Map<string, ChatBranchAssessment> {
	const keepCurrent = policy === "keep-current";
	const takeBackup = policy === "take-backup";
	const plans = new Map<string, ChatBranchAssessment>();
	const work = roots.find(({ rule }) => rule.root === "chats");
	if (work === undefined) return plans;
	for (const { classification, encodedKey } of work.classified) {
		if (classification === "new") continue;
		const [id] = decodeKey(encodedKey);
		if (typeof id !== "string") continue;
		const readChat = (schema: string) => db.query<Row, [string]>(`SELECT * FROM ${schema}.chats WHERE id = ?`).get(id);
		const currentChat = readChat("main");
		const backupChat = readChat(BACKUP_SCHEMA);
		if (!currentChat || !backupChat) continue;
		const selectionFields = new Set(["prompt_preset_id", "persona_id", "auto_summary_config_json"]);
		const bindingConflict = (column: string, table: string) => {
			const value = backupChat[column];
			return value !== null && roots.some(({ rule, classified }) => rule.root === table && classified.some((item) => item.classification === "conflict" && decodeKey(item.encodedKey)[0] === value));
		};
		const bindings = byTable.get("chats")?.foreignKeys ?? [];
		// BR-12c: identical — nothing differs, the planner is not consulted.
		if (classification === "identical" && !bindings.some((fk) => selectionFields.has(fk.column) && bindingConflict(fk.column, fk.targetTable))) {
			plans.set(encodedKey, { kind: { kind: "identical" } });
			continue;
		}
		const common = (row: Row) => Object.fromEntries(Object.entries(row).filter(([column]) => !selectionFields.has(column) && !["updated_at", "active_branch_id", "insights_current_scene_json"].includes(column)));
		// The chat-level checks (BR-12c): each records the chat-wide scope and
		// FALLS THROUGH — the branch comparison still runs, so a chat can carry
		// both scopes (a renamed chat with a diverging tail). A top-level
		// binding never makes the chat a conflict here: a binding pointing at
		// a CONFLICTING entity (the same id on both sides) is decided at that
		// entity's own root — the chat's binding stays valid either way, and
		// the planner compares the chat's branches as they stand (an arriving
		// row's references follow the engine's id map); a binding whose VALUE
		// differs is one of the selection fields the row comparison above
		// deliberately tolerates — the current selection wins without a
		// whole-chat decision, as the merge has always kept it.
		let chatWide = false;
		if (canonicalJsonString(common(currentChat)) !== canonicalJsonString(common(backupChat))) chatWide = true;
		const current = branchFamilies(db, "main", id, work.rule, byTable);
		const backup = branchFamilies(db, BACKUP_SCHEMA, id, work.rule, byTable);
		const root = backup?.branches.find((branch) => branch.parent_branch_id === null)?.id;
		// The tree itself cannot be read — the branches cannot be compared, so
		// the chat-wide scope stands alone.
		if (!current || !backup || !root || !validTree(current, root) || !validTree(backup, root)) {
			plans.set(encodedKey, { kind: { kind: "conflict", branchConflict: false, chatWideConflict: true } });
			continue;
		}
		const matchesAttachments = (row: Row, table: string) => {
			const ids = attachmentIds(row.attachments_json, table);
			return ids !== null && [...ids].every((id) => assetFacts[id] === "identical");
		};
		// Keep the full-snapshot fingerprint so a repeat is recognized even
		// after an incoming-only descendant has been reparented to its copy.
		const hash = createHash("sha256").update(canonicalJsonString(backupChat));
		if ([...backup.unscoped].some(([table, rows]) => canonicalRows(rows) !== canonicalRows(current.unscoped.get(table) ?? []))) chatWide = true;
		for (const [table, rows] of backup.all) if (!backup.unscoped.has(table)) hash.update(canonicalJsonString([table, canonicalRows(rows)]));
		// Ownership of these rows follows the ordinary merge's FK/JSON rewriting;
		// shared chat-level bindings with external owners must not be copied here.
		if (work.rule.sites.some((site) => site.scope === "external" && site.column === "chat_id" && site.table !== "prompt_traces" && site.table !== "openrouter_requests" &&
			db.query(`SELECT 1 FROM ${BACKUP_SCHEMA}.${q(site.table)} WHERE ${q(site.column)} = ? LIMIT 1`).get(id) !== null)) chatWide = true;
		const target = `brnch-merge-${hash.digest("hex")}`;
		const existing = db.query<{ chat_id: string; parent_branch_id: string; forked_from_message_id: string }, [string]>("SELECT chat_id, parent_branch_id, forked_from_message_id FROM chat_branches WHERE id = ?").get(target);
		const shared = (branchId: string) => {
			const live = current.byBranch.get(branchId);
			const incoming = backup.byBranch.get(branchId);
			if (!live || !incoming) return null;
			const messages = (rows: Map<string, Row[]>) => [...(rows.get("messages") ?? [])].sort((a, b) => Number(a.position) - Number(b.position));
			const a = messages(live), b = messages(incoming);
			const byMessage = (rows: Map<string, Row[]>) => Map.groupBy(rows.get("message_variants") ?? [], (row) => row.message_id);
			const av = byMessage(live), bv = byMessage(incoming);
			const prefix = new Set<string>();
			const swipes: Swipe[] = [];
			let firstSwitchedResponse: number | undefined;
			for (let index = 0; index < Math.min(a.length, b.length); index++) {
				const message = b[index];
				const variants = bv.get(message.id) ?? [];
				const local = av.get(message.id) ?? [];
				if (typeof message.id !== "string") break;
				if (canonicalJsonString(a[index]) !== canonicalJsonString(message) || !matchesAttachments(message, "messages") ||
					variants.some((row) => !matchesAttachments(row, "message_variants")) || canonicalRows(variants) !== canonicalRows(local)) {
					const difference = compareSwipes(a[index], message, local, variants, matchesAttachments, assetDigests);
					if (!difference) break;
					swipes.push(...difference.swipes);
					if (!difference.sameResponse) firstSwitchedResponse ??= index;
				}
				prefix.add(message.id);
			}
			const historyEqual = prefix.size === a.length && prefix.size === b.length;
			// BR-12b: a backup branch that stops early is an EQUAL history when
			// every one of ITS messages matched — its history is a strict prefix
			// of the current one's. Nothing of the current side is ever
			// truncated and nothing of the backup's is lost (every backup
			// message already stands on the current side); the caller treats it
			// by the same rules as historyEqual.
			const backupPrefix = prefix.size === b.length;
			// A later divergent turn can depend on the response visible at the
			// first changed selection. The fork gets the whole archive history.
			const anchors = !historyEqual && firstSwitchedResponse !== undefined ? new Set([...prefix].slice(0, Math.max(1, firstSwitchedResponse))) : prefix;
			return { prefix: anchors, historyEqual, backupPrefix, live, incoming, swipes };
		};
		if (existing) {
			// BR-12c: a clean recognition of this chat's own prior import is a
			// no-op (rows may still differ — the imported copy's ids do — but
			// the plan has nothing to bring); anything else the fingerprint
			// turns up (another chat owns the target, or the chat already
			// carries a chat-wide difference) declines the chat — the policy
			// decides it as before.
			if (!chatWide && existing.chat_id === id && shared(existing.parent_branch_id)?.prefix.has(existing.forked_from_message_id)) {
				plans.set(encodedKey, { kind: { kind: "no-op" }, plan: { forks: [], seeds: [], alreadyImported: true, ownedRowIds: new Map() } });
			} else {
				plans.set(encodedKey, { kind: { kind: "conflict", branchConflict: false, chatWideConflict: true } });
			}
			continue;
		}
		const divergences = new Map<string, { anchor: string; prefix: ReadonlySet<string> }>();
		const retainedSwipes: Swipe[] = [];
		let compatible = true;
		for (const branch of backup.branches) {
			const liveBranch = current.branches.find((item) => item.id === branch.id);
			const comparison = shared(branch.id);
			if (!liveBranch || !comparison) continue;
			if (liveBranch.parent_branch_id !== branch.parent_branch_id || liveBranch.forked_from_message_id !== branch.forked_from_message_id) { compatible = false; break; }
			const { prefix, historyEqual, backupPrefix, live, incoming, swipes } = comparison;
			// BR-12b: a shorter backup branch is an equal history. Its new
			// unused rerolls are retained swipes on their message, and it is a
			// divergence only when its OTHER owned rows differ — by the same
			// condition an equal history has today (the whole chat then falls
			// to the policy's whole-chat decision). The copy that carries
			// nothing new is not made: a summary or a variant state that exists
			// only in the backup is data the current side lacks, and there
			// today's copy stays.
			if ((historyEqual || backupPrefix) && [...incoming].every(([table, rows]) => table === "messages" || table === "message_variants" || canonicalRows(rows) === canonicalRows(live.get(table) ?? []))) {
				retainedSwipes.push(...swipes);
				continue;
			}
			const anchor = [...prefix].at(-1);
			if (!anchor || historyEqual) { compatible = false; break; }
			divergences.set(branch.id, { anchor, prefix });
		}
		// BR-12c: a decline inside the branches' comparison is the branch
		// scope of the conflict.
		if (!compatible) {
			plans.set(encodedKey, { kind: { kind: "conflict", branchConflict: true, chatWideConflict: chatWide } });
			continue;
		}
		// Every shared child (including a diverged one) is anchored on its
		// original branch. The link to its original parent must be proven too.
		if (backup.branches.some((branch) => {
			const parent = branch.parent_branch_id === null ? undefined : divergences.get(branch.parent_branch_id);
			return current.byBranch.has(branch.id) && parent !== undefined &&
				(branch.forked_from_message_id === null || !parent.prefix.has(branch.forked_from_message_id));
		})) {
			plans.set(encodedKey, { kind: { kind: "conflict", branchConflict: true, chatWideConflict: chatWide } });
			continue;
		}
		const ownedRowIds = new Map<string, string[]>(work.rule.owns.map((table) => [table, []]));
		const forks: { source: string; target: string; anchor: string; parent: string }[] = [];
		const seeds: { table: string; source: string; target: string }[] = [];
		const swipeIndices = new Map<string, number>();
		for (const { source, target, index } of retainedSwipes) {
			if (source !== target) seeds.push({ table: "message_variants", source, target });
			if (index !== null) {
				if (db.query("SELECT 1 FROM message_variants WHERE id = ?").get(target) !== null) { compatible = false; break; }
				swipeIndices.set(source, index);
				ownedRowIds.get("message_variants")?.push(source);
			}
		}
		if (!compatible) {
			plans.set(encodedKey, { kind: { kind: "conflict", branchConflict: true, chatWideConflict: chatWide } });
			continue;
		}
		const targets = new Map<string, string>();
		// Topological walk: an incoming-only child follows the selected archive
		// copy of its parent, whereas a diverged shared child forks from itself
		// («keep both»). Under «keep current» (BR-12b) the diverged shared
		// child gets no COPY — the user kept their branch — and only the
		// branches only the backup has are imported. BR-12c: whether a diverged
		// branch still BRINGS rows decides the kind, and the copy's target is
		// DETERMINISTIC (the chat id, the branch id, the parent, the family
		// rows, the files) — so its presence in the current database, looked up
		// whatever walk runs, decides; never whether THIS walk built it. A
		// divergence whose copy stands already is a no-op, never a conflict the
		// policy must decide twice.
		let divergencesBringRows = false;
		const children = Map.groupBy(backup.branches, (branch) => branch.parent_branch_id);
		const queue = [...(children.get(null) ?? [])];
		for (let index = 0; index < queue.length; index++) {
			const branch = queue[index];
			queue.push(...(children.get(branch.id) ?? []));
			const divergence = divergences.get(branch.id);
			if (!divergence && current.byBranch.has(branch.id)) continue;
			const family = backup.byBranch.get(branch.id)!;
			const parent = divergence ? branch.id : branch.parent_branch_id === null ? null : targets.get(branch.parent_branch_id) ?? branch.parent_branch_id;
			const assets = new Set<string>();
			for (const table of ["messages", "message_variants"]) for (const row of family.get(table) ?? []) {
				for (const asset of attachmentIds(row.attachments_json, table) ?? []) assets.add(asset);
			}
			const files = [...assets].sort().map((asset) => [asset, assetDigests?.get(asset) ?? null]);
			const digest = createHash("sha256").update(canonicalJsonString([id, branch.id, parent, [...family].map(([table, rows]) => [table, canonicalRows(rows)]), files])).digest("hex");
			const target = `brnch-merge-v2-${digest}`;
			// «keep current» makes no divergence copy (BR-12b): no fork, no rows
			// of it, no seeds — but the KIND is the comparison's answer under
			// every policy: the copy's target looked up in the current database
			// decides whether the divergence still brings rows (not yet
			// imported → a branch conflict under every policy; already
			// imported → a no-op). Branches only the backup has still arrive
			// below — wherever they fork.
			if (keepCurrent && divergence) {
				if (db.query("SELECT 1 FROM chat_branches WHERE id = ?").get(target) === null) divergencesBringRows = true;
				continue;
			}
			if (divergence) {
				const matchingLegacy = current.branches.flatMap((candidate) => {
					if (!/^brnch-merge-[0-9a-f]{64}$/.test(candidate.id) || candidate.parent_branch_id !== branch.id ||
						candidate.forked_from_message_id === null || !divergence.prefix.has(candidate.forked_from_message_id)) return [];
					const mapping = legacySeeds(branch.id, candidate.id, family, current.byBranch.get(candidate.id)!, matchesAttachments);
					return mapping === null ? [] : [{ id: candidate.id, mapping }];
				});
				if (matchingLegacy.length === 1) {
					targets.set(branch.id, matchingLegacy[0].id);
					seeds.push(...matchingLegacy[0].mapping);
					continue;
				}
			}
			const liveTarget = db.query<Branch & { chat_id: string }, [string]>("SELECT * FROM chat_branches WHERE id = ?").get(target);
			const sourceAnchor = divergence?.anchor ?? branch.forked_from_message_id;
			let anchor = divergence || sourceAnchor === null ? sourceAnchor : seeds.find((seed) => seed.table === "messages" && seed.source === sourceAnchor)?.target ?? sourceAnchor;
			// «keep current» (BR-12b): an incoming-only branch whose fork anchor
			// lies in a parent's divergent tail — a message the merged chat
			// will not have under this policy — STILL arrives, re-anchored at
			// the parent's last common message (the divergence's prefix): a
			// branch materializes its whole history, so the imported copy
			// carries the backup's tail and its own messages inside it and
			// nothing of the current side changes; only the pointer moves,
			// never a message, and never a dangling anchor. Its parent stays
			// the original branch (the current one, or the imported copy —
			// `parent` above), never a divergence copy; its children follow the
			// imported copy (their anchors map through the seeds). Without a
			// common message to anchor on the chat is declined.
			let reanchorTo: { parent: string; anchor: string } | undefined;
			if (keepCurrent && !divergence && sourceAnchor !== null && branch.parent_branch_id !== null) {
				const parentId = branch.parent_branch_id;
				const parentImported = targets.has(parentId);
				const anchorWillExist = parentImported
					? seeds.some((seed) => seed.table === "messages" && seed.source === sourceAnchor)
					: current.byBranch.get(parentId)?.get("messages")?.some((row) => row.id === sourceAnchor) === true;
				if (!anchorWillExist) {
					const fallback = divergences.get(parentId)?.anchor;
					if (fallback === undefined) { compatible = false; break; }
					anchor = fallback;
					reanchorTo = { parent: parentId, anchor: fallback };
				}
			}
			if (liveTarget && (liveTarget.chat_id !== id || liveTarget.parent_branch_id !== parent ||
				(divergence ? liveTarget.forked_from_message_id === null || !divergence.prefix.has(liveTarget.forked_from_message_id) : liveTarget.forked_from_message_id !== anchor))) { compatible = false; break; }
			if (divergence && !liveTarget) divergencesBringRows = true;
			targets.set(branch.id, target);
			for (const [table, rows] of family) for (const row of rows) {
				if (typeof row.id !== "string") { compatible = false; break; }
				const applied = table === "chat_branches" ? target : `merge-row-${createHash("sha256").update(canonicalJsonString([target, table, row.id])).digest("hex")}`;
				const present = db.query(`SELECT 1 FROM main.${q(table)} WHERE id = ?`).get(applied) !== null;
				if (present !== (liveTarget !== null) || (liveTarget && !current.byBranch.get(target)?.get(table)?.some((item) => item.id === applied))) { compatible = false; break; }
				seeds.push({ table, source: row.id, target: applied });
				if (!liveTarget) ownedRowIds.get(table)?.push(row.id);
			}
			if (!compatible) break;
			// The pointer fix-ups the engine runs after the insert (the arriving
			// row's own values still name the backup's ids): a divergence copy
			// is parented on the branch itself; a «keep current» import whose
			// anchor lay in a divergent tail is re-anchored at the parent's last
			// common message (BR-12b).
			if (!liveTarget && divergence) forks.push({ source: branch.id, target, anchor: divergence.anchor, parent: branch.id });
			else if (!liveTarget && reanchorTo !== undefined) forks.push({ source: branch.id, target, anchor: reanchorTo.anchor, parent: reanchorTo.parent });
		}
		if (!compatible) {
			plans.set(encodedKey, { kind: { kind: "conflict", branchConflict: true, chatWideConflict: chatWide } });
			continue;
		}
		// ── BR-12c: the chat's kind, the planner's own answer — the SAME
		// answer under every policy (the rework): a divergence that still
		// BRINGS rows — its deterministic copy target is not in the current
		// database, whatever walk runs — is a branch changed on both sides, a
		// conflict the policy decides; a divergence whose copies are all
		// already imported brings nothing and is a NO-OP, never a conflict
		// asked twice. Only the PLAN depends on the policy: a diverging chat
		// keeps its plan under «keep both» and «keep current» (under «keep
		// current» the reduced plan of BR-12b — the branches only the backup
		// has — and arrives through the conflict-with-plan rule, labelled new,
		// counted as added) and gets none under «take from backup», whose
		// replacement consults no plan. A chat-wide difference is decided
		// WHOLE: under «keep both» the ordinary whole-chat copy and under
		// «take from backup» the narrowed replacement carry everything, so no
		// plan for them; under «keep current» the user kept the chat's own
		// row, and what the backup ADDS to the chat still arrives through the
		// plan — the branches' new rows, never the chat's own row (the plan's
		// rule: chat-wide metadata remains a SEPARATE conflict under the
		// existing chat-level policy, and the mode's own description promises
		// new things are added). Without any conflict, the plan answers for
		// the chat: rows to bring → addition; nothing to bring → no-op.
		const hasRows = [...ownedRowIds.values()].some((ids) => ids.length > 0);
		if (chatWide) {
			plans.set(encodedKey, keepCurrent && hasRows
				? {
					kind: { kind: "conflict", branchConflict: divergencesBringRows, chatWideConflict: true },
					plan: { forks, seeds, alreadyImported: false, ownedRowIds, swipeIndices },
				}
				: { kind: { kind: "conflict", branchConflict: divergencesBringRows, chatWideConflict: true } });
			continue;
		}
		if (divergences.size > 0 && divergencesBringRows) {
			plans.set(encodedKey, takeBackup
				? { kind: { kind: "conflict", branchConflict: true, chatWideConflict: false } }
				: {
					kind: { kind: "conflict", branchConflict: true, chatWideConflict: false },
					plan: { forks, seeds, alreadyImported: !hasRows, ownedRowIds, swipeIndices },
				});
			continue;
		}
		plans.set(encodedKey, hasRows
			? { kind: { kind: "addition" }, plan: { forks, seeds, alreadyImported: false, ownedRowIds, swipeIndices } }
			: { kind: { kind: "no-op" }, plan: { forks: [], seeds, alreadyImported: true, ownedRowIds, swipeIndices } });
	}
	return plans;
}
