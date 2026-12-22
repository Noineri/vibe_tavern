/**
 * The server's ONE busy answer (BR-13b): a single predicate that answers
 * `true` while ANY registry of in-flight writes has work, so the backup
 * adapter can refuse a merge on it (BR-13c wires the refusal into the merge
 * route; this unit ships the answer and the adapter's named refusal
 * `merge_while_busy`, producer before consumer). The owner's decisions
 * quoted in DATA_BACKUP_RESTORE_PLAN item 17 drive it: a merge applies
 * without a restart, and a write landing beside the apply would be lost —
 * so a merge must wait until every job that writes into the database or
 * the library's files has settled.
 *
 * The registries it reads, each through one reader in the runtime wiring
 * (runtime-api-adapter.ts composes the real answer; every registry named
 * here is the reader's owner):
 *
 * - `agentTurnsActive` — the ONE shared agent-run registry of the running
 *   install (`ExperienceCopilotRunAdapter.agentRuns`,
 *   api/adapters/experience-copilot-run-adapter.ts:21, read through its
 *   `active()`, domain/agent/agent-run-registry.ts:107). It carries every
 *   app-visible agent turn of every kind AND every chat generation — the
 *   chat adapter runs its generations on the same instance
 *   (api/adapters/runtime-api-adapter.ts hands it over; the queue-executed,
 *   native and swipe generations start on it too).
 * - `chatQueueLanesActive` — the chat generation queue's pump lanes
 *   (`ChatGenerationQueue.lanes`, domain/chat/chat-generation-queue.ts:21,
 *   via `hasActiveLanes()`): the windows where the queue flips job status
 *   rows around a registry-run generation.
 * - `manualSummariesActive` — `ChatSummaryService.hasInFlightWork()`
 *   (domain/chat/chat-summary-service.ts): the manual summary runs
 *   (`manualRuns`, another AgentRunRegistry instance — the summary write)
 *   and the automatic summary tasks (the trailing lock set).
 * - `objectiveBackgroundJobsActive` — `ObjectiveService.hasInFlightWork()`
 *   (domain/insights/objective-service.ts): auto-check tasks (the trailing
 *   lock set), forward-state jobs, and both keyed coordinator lanes (LLM
 *   work and state commits; the coordinator is
 *   domain/insights/objective-keyed-coordinator.ts).
 * - `sceneBackgroundJobsActive` — `SceneTrackerService.hasInFlightWork()`
 *   (domain/insights/tracker-service.ts): per-target generate jobs, the
 *   durable history-backfill runs (`activeBackfills`), and both keyed
 *   coordinator lanes (LLM work and record commits;
 *   domain/insights/tracker-keyed-coordinator.ts).
 * - `storyPlanFollowBacksActive` — `StoryPlanSync.hasInFlightWork()`
 *   (domain/director/story-plan-sync.ts): the follow-back tail chain that
 *   writes committed tracker state into a branch's plan.
 *
 * Candidates deliberately NOT read (each would lie in one direction or the
 * other):
 * - `ExperienceTimerScheduler.inFlight` (domain/interactive/
 *   experience-timer-scheduler.ts) spans an effect's whole claim → sleep →
 *   tick life — the sleep waits for a timer's due time and can run for
 *   hours before any write happens, so reading it would refuse merges all
 *   day for a write that is not in flight. The tick's write itself is not
 *   a separately tracked registry.
 * - The auto-backup's module flag (domain/backup/auto-backup-service.ts)
 *   tracks a job that READS the database and writes only `backups/`
 *   archives — not a write into the database or the library, and not "a
 *   generation or a run" for the refusal's sentence. Its interplay with a
 *   merge is the merge gate's (BR-13c's) to settle.
 * - The OpenRouter cache-warm service's own episode state writes provider
 *   metering/telemetry rows, not library data, and the service is bound to
 *   the chat adapter after this wiring runs (server-runtime.ts
 *   `bindOpenRouterWarm`) — reaching it would thread through a layer that
 *   does not own it. The foreground runs it rides are covered by the
 *   shared agent-run registry above.
 * - Model-catalog/mirror refreshes, token-count cache warming and the
 *   TTS/STT mirror downloads write caches and model binaries outside the
 *   library database.
 * - Import/export has no registry at all (it runs inside one request); the
 *   hold middleware's write refusal covers it while `applying` is set.
 *
 * Every reader is OPTIONAL: a source the wiring does not hand over answers
 * not busy — a test builds the answer from the registries it exercises,
 * and the composition here stays the ONE place that knows the set.
 */

/** One reader per registry family above; each answers whether that family
 *  currently has in-flight write work. Absent = that family contributes
 *  "not busy". */
export interface ServerBusyReaders {
	/** The shared agent-run registry's `active()` is non-empty. */
	readonly agentTurnsActive?: () => boolean;
	/** The chat generation queue has live pump lanes. */
	readonly chatQueueLanesActive?: () => boolean;
	/** A manual summary run or an automatic summary task is running. */
	readonly manualSummariesActive?: () => boolean;
	/** An Objective auto-check / forward-state / coordinator task is running. */
	readonly objectiveBackgroundJobsActive?: () => boolean;
	/** A Scene generate / backfill / coordinator task is running. */
	readonly sceneBackgroundJobsActive?: () => boolean;
	/** A story-plan follow-back write is in flight. */
	readonly storyPlanFollowBacksActive?: () => boolean;
}

/** Compose the ONE busy answer: `true` while any handed-over reader sees
 *  in-flight write work. Built once at the wiring; called per merge. */
export function createServerBusyAnswer(readers: ServerBusyReaders): () => boolean {
	return () =>
		(readers.agentTurnsActive?.() ?? false)
		|| (readers.chatQueueLanesActive?.() ?? false)
		|| (readers.manualSummariesActive?.() ?? false)
		|| (readers.objectiveBackgroundJobsActive?.() ?? false)
		|| (readers.sceneBackgroundJobsActive?.() ?? false)
		|| (readers.storyPlanFollowBacksActive?.() ?? false);
}
