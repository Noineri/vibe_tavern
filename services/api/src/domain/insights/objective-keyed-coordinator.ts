import type { ChatId } from "@vibe-tavern/domain";

/**
 * The ObjectiveService's per-chat FIFO coordinator, moved here verbatim from
 * objective-service.ts (BR-13b: the move funds the service's `hasInFlightWork`
 * busy answer below the file-size ratchet — the class is one cohesive
 * concern; no behavior changed).
 *
 * Small FIFO keyed coordinator used for independent LLM and commit lanes. forks: 2 — the per-proposal lock in domain/sidechat/sidechat-objective-proposal.ts (SC-11); the follow-back tail chain in domain/director/story-plan-sync.ts (DR-3a).
 */
export class ObjectiveKeyedCoordinator {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(chatId: ChatId, task: () => Promise<T>): Promise<T> {
    const key = chatId as string;
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const slot = new Promise<void>((resolve) => { release = resolve; });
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

  /** BR-13b: whether any chat has a queued-or-running task on this lane —
   *  the server's busy answer reads it (server-busy.ts). A tail entry lives
   *  from the synchronous enqueue until the task's finally releases it, so
   *  this spans the write's whole window, queued time included. */
  hasWork(): boolean {
    return this.tails.size > 0;
  }
}
