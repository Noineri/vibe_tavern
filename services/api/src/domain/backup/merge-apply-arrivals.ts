/**
 * The merge engine's arrivals phase (DATA_BACKUP_RESTORE_PLAN BR-8, BR-12b,
 * BR-12c). Extracted from backup-merge-apply.ts when BR-12b's branch-plan
 * arrivals pushed that file over its 800-line arch-gate cap — extraction
 * only, every comment carried along (the same recorded remedy as
 * merge-apply-statements.ts, merge-apply-insert.ts, merge-apply-skip-pass.ts
 * and merge-apply-dependents.ts before it).
 *
 * The ONE question the module answers: which classified backup entities
 * arrive under the run's policy and the branch assessments. `arrivalsFor`
 * names the classifications the policy itself arrives with; an addition chat
 * (BR-12c — the planner's own kind) arrives through its plan under EVERY
 * policy, labelled new; a conflict chat that carries a plan (BR-12b) arrives
 * through it under the policies that plan; an identical dependent the
 * promotion promoted arrives as "promoted"; and a `prompt_traces` arrival
 * rides the swipe-trace plan (a trace whose imported swipe row already sits
 * in the merged database is recognized, not re-arrived).
 */

import { decodeKey, arrivalsFor, type RootWork } from "./merge-apply-statements.js";
import type { ClassifiedRootWork } from "./merge-apply-dependents.js";
import type { ChatBranchAssessment } from "./merge-chat-branches.js";
import type { MergeConflictPolicy } from "./merge-file-plan.js";

/** The swipe-trace plan's per-trace verdict (planSwipeTraces' value shape). */
export interface SwipeTracePlanEntry {
	readonly target: string;
	readonly present: boolean;
}

/**
 * The flat per-root arrival list the write phases walk (RootWork): every
 * classified entity of every root, filtered to what arrives — identical
 * entities never arrive (nothing differs — a `no-op` chat is identical for
 * everything the policy does, BR-12c); keep-current arrives with new entities
 * only; the other two policies also apply their choice to every conflict; an
 * addition chat arrives through its plan under every policy; the promoted
 * dependents arrive last, with the "promoted" classification.
 */
export function buildRootArrivals(input: {
	readonly classifiedRoots: readonly ClassifiedRootWork[];
	readonly branchAssessments: ReadonlyMap<string, ChatBranchAssessment>;
	readonly swipeTraces: ReadonlyMap<string, SwipeTracePlanEntry>;
	readonly promotedByRoot: ReadonlyMap<string, readonly string[]>;
	readonly policy: MergeConflictPolicy;
}): RootWork[] {
	return input.classifiedRoots.map((work) => {
		const wanted = new Set<string>(arrivalsFor(input.policy));
		const arrivals: { readonly classification: "new" | "conflict" | "promoted"; readonly encodedKey: string }[] = [];
		for (const item of work.classified) {
			const assessment = work.rule.root === "chats" ? input.branchAssessments.get(item.encodedKey) : undefined;
			if (assessment?.plan?.alreadyImported) continue;
			// BR-12c: an addition chat arrives through its plan under EVERY
			// policy, labelled new (the user's "added: 1" — never «kept both»,
			// the word for a re-id'd whole-chat copy the user did not get: the
			// preview never flagged this chat, so no policy may replace it).
			if (item.classification === "addition") {
				arrivals.push({ classification: "new", encodedKey: item.encodedKey });
				continue;
			}
			// A conflict chat's branch plan (BR-12b) arrives through its plan,
			// not through the policy's conflict list (`arrivalsFor` stays as it
			// is — this arrival is the plan's, not a conflict's). The counter:
			// under «keep current» such a chat counts as ADDED («inserted»,
			// the user's "added: 1" for a branch that joined an existing chat)
			// — never as «kept both», which is the other policy's word and its
			// re-id'd whole-chat copy. (This reading is the supervisor's.)
			// Under «keep both» the plan's chat keeps its conflict
			// classification and its «kept both» count, as before. Under «take
			// from backup» the planner emitted no plan for a conflict — the
			// chat falls through to the policy's own replacement below.
			if (item.classification === "conflict" && assessment?.plan) {
				arrivals.push({ classification: input.policy === "keep-current" ? "new" : item.classification, encodedKey: item.encodedKey });
				continue;
			}
			const trace = work.rule.root === "prompt_traces" ? input.swipeTraces.get(String(decodeKey(item.encodedKey)[0])) : undefined;
			if (trace) {
				if (!trace.present) arrivals.push({ classification: item.classification === "conflict" ? "conflict" : "new", encodedKey: item.encodedKey });
				continue;
			}
			if (item.classification !== "identical" && wanted.has(item.classification)) {
				arrivals.push({ classification: item.classification, encodedKey: item.encodedKey });
			}
		}
		for (const encodedKey of input.promotedByRoot.get(work.rule.root) ?? []) {
			if (work.rule.root === "prompt_traces" && input.swipeTraces.has(String(decodeKey(encodedKey)[0]))) continue;
			arrivals.push({ classification: "promoted", encodedKey });
		}
		return { rule: work.rule, keyColumns: work.keyColumns, arrivals };
	});
}
