/**
 * The library-changed subscriptions (BR-13d): the server-side wiring that
 * drops every holder of merged content when a live merge lands.
 *
 * `registerLibraryChangedSubscriptions` is called ONCE at boot
 * (server-runtime.ts, after the store container and the session runtime
 * exist) and returns the cleanup that unsubscribes everything — the boot
 * wires it into the runtime teardown, so a repeated boot in one process
 * cannot accumulate subscriptions. Each holder and why it holds merged
 * content is declared on the signal's `LIBRARY_CHANGED_HOLDERS` list
 * (`domain/library-changed.ts`); the guard test reads each listed module's
 * source for its `onLibraryChanged(` call, so this file is that list's one
 * subscriber module.
 */
import type { CharacterDirectoryRegistry, ContentStore } from "@vibe-tavern/db";
import type { SessionRuntime } from "../runtime/session/session-runtime.js";
import { onLibraryChanged } from "../domain/library-changed.js";

/** The members the subscriptions need — the structural picks a test stubs
 *  and the real server objects satisfy as they are. */
export interface LibraryChangedWiringDeps {
	/** The session runtime: its `rebuildChatOrder()` re-seeds the sidebar's
	 *  chat order (ChatOrderService.refresh — `chatStore.listAll()`). */
	readonly sessionRuntime: Pick<SessionRuntime, "rebuildChatOrder">;
	readonly stores: {
		/** The character directory registry: `scan()` re-reads
		 *  `data/characters/` after the merge's media ops moved folders. */
		readonly characterDirectory: Pick<CharacterDirectoryRegistry, "scan">;
		/** The content store: `clearReadCaches()` drops the read caches the
		 *  merge's file operations bypassed. */
		readonly content: Pick<ContentStore, "clearReadCaches">;
	};
}

export function registerLibraryChangedSubscriptions(deps: LibraryChangedWiringDeps): () => void {
	const unsubscriptions = [
		// The sidebar's chat ids: re-seeded from the merged database — a chat
		// the merge brought joins the list, a chat it replaced leaves it.
		onLibraryChanged("chatOrder", () => deps.sessionRuntime.rebuildChatOrder()),
		// The character directories: re-scanned from disk — the merge's media
		// operations moved replaced characters' folders aside and placed the
		// arriving folders under their collision-resolved names.
		onLibraryChanged("characterDirectories", () => deps.stores.characterDirectory.scan()),
		// The content read caches: cleared — the merge's file operations
		// replace folder content outside this store's writes, and a stale
		// entry under a reused folder key would serve replaced content.
		onLibraryChanged("contentReadCaches", () => deps.stores.content.clearReadCaches()),
	];
	return () => {
		for (const off of unsubscriptions) off();
	};
}
