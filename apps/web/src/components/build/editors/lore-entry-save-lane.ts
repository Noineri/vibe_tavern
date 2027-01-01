import { updateLoreEntry } from "../../../api/lorebook-api.js";
import type { LoreEntryRecord } from "../../../api/types.js";

interface SaveDraft {
  entryId: string;
  patch: Partial<LoreEntryRecord>;
}
interface BookLane {
  tail: Promise<boolean>;
  failed: Map<string, Partial<LoreEntryRecord>>;
  reported: boolean;
}

/** Serializes outgoing autosaves per book and retains failed patches for explicit retry. */
export class LoreEntrySaveLane {
  private readonly books = new Map<string, BookLane>();

  private book(id: string): BookLane {
    let lane = this.books.get(id);
    if (!lane) {
      lane = { tail: Promise.resolve(true), failed: new Map(), reported: false };
      this.books.set(id, lane);
    }
    return lane;
  }

  save(bookId: string, draft: SaveDraft): Promise<boolean> {
    const lane = this.book(bookId);
    const previous = lane.tail;
    const run = previous.then(async () => {
      const patch = { ...lane.failed.get(draft.entryId), ...draft.patch };
      try {
        await updateLoreEntry(bookId, draft.entryId, patch);
        lane.failed.delete(draft.entryId);
        return true;
      } catch {
        lane.failed.set(draft.entryId, patch);
        lane.reported = false;
        return false;
      }
    });
    lane.tail = run;
    return run;
  }

  /** Single-entry, add, and reorder writes share the same book lane as bulk. */
  runSingle<T>(bookId: string, operation: () => Promise<T>): Promise<T> {
    const lane = this.book(bookId);
    const result = lane.tail.then(operation);
    lane.tail = result.then(() => true, () => true);
    return result;
  }

  /** Reserve the book while bulk runs; later autosaves queue behind its release. */
  async beginBulk(bookId: string): Promise<{ ok: boolean; release: () => void }> {
    const lane = this.book(bookId);
    const previous = lane.tail;
    let release!: () => void;
    const barrier = new Promise<boolean>((resolve) => { release = () => resolve(true); });
    lane.tail = previous.then(() => barrier);
    const ok = await previous;
    if (ok && lane.failed.size === 0) return { ok: true, release };
    if (!lane.reported) {
      lane.reported = true;
      release();
      return { ok: false, release };
    }
    for (const [entryId, patch] of lane.failed) {
      try {
        await updateLoreEntry(bookId, entryId, patch);
        lane.failed.delete(entryId);
      } catch {
        release();
        return { ok: false, release };
      }
    }
    lane.reported = false;
    return { ok: true, release };
  }
}
