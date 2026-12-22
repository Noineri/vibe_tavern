/**
 * The SceneTrackerService's per-target FIFO coordinator, moved here verbatim
 * from tracker-service.ts (BR-13b: the move funds the service's
 * `hasInFlightWork` busy answer below the file-size ratchet — the class is
 * one cohesive concern; no behavior changed).
 *
 * Small FIFO keyed coordinator. Identical to `ObjectiveKeyedCoordinator` but the
 * key is the target (variant id) for Scene, not the chat — Scene work is
 * serialized per variant so two variants generate concurrently while one variant
 * never runs two LLM jobs (or a generate + its commit) at once.
 */
export class TrackerKeyedCoordinator {
	private readonly tails = new Map<string, Promise<void>>();

	async run<T>(key: string, task: () => Promise<T>): Promise<T> {
		const previous = this.tails.get(key) ?? Promise.resolve();
		let release: (() => void) | undefined;
		const slot = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.catch(() => undefined).then(() => slot);
		this.tails.set(key, tail);

		await previous.catch(() => undefined);
		try {
			return await task();
		} finally {
			release?.();
			if (this.tails.get(key) === tail) this.tails.delete(key);
		}
	}

	/** BR-13b: whether any target has a queued-or-running task on this lane —
	 *  the server's busy answer reads it (server-busy.ts). A tail entry lives
	 *  from the synchronous enqueue until the task's finally releases it, so
	 *  this spans the write's whole window, queued time included. */
	hasWork(): boolean {
		return this.tails.size > 0;
	}
}
