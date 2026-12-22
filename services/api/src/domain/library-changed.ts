/**
 * The library-changed signal (BR-13d — DATA_BACKUP_RESTORE_PLAN, the
 * "Follow-up: Merge without a restart" section, item 4).
 *
 * Why the signal exists: a REPLACE restore exits the process, so every
 * in-memory fact about the library dies with it and the next start re-reads
 * the replaced data. A LIVE MERGE does not exit: the process lives on, and
 * whatever the server keeps in memory about the library — the sidebar's
 * ordered chat ids, the character id → directory map, the content read
 * caches — now describes data the merge replaced. The apply says "the
 * library changed" (`notifyLibraryChanged`), and every holder drops what it
 * holds. Without it, a merge that lands chats the sidebar then hides would
 * fail the owner on exactly that (her words quoted in the plan, item 17).
 *
 * The merge (`domain/backup/live-merge-restore.ts`) is the only notifier
 * today. It notifies after its writes are complete and BEFORE the restore
 * hold is released, so the holders drop while every write is still refused
 * (`restore_merge_in_progress`) and no request reads a stale holder after
 * the release.
 *
 * The holders and their subscribing modules are declared in
 * `LIBRARY_CHANGED_HOLDERS`; the subscription that drops each holder lives
 * in that module (registered once, where its owner is built — the server's
 * `server/library-changed-wiring.ts`). The guard test
 * (`services/api/test/library-changed-guard.test.ts`) fails when a listed
 * holder's module does not subscribe or when a module outside the list
 * subscribes. The state a merge cannot make stale — in-flight generations,
 * agent runs, provider mirrors, learned endpoint facts — is deliberately
 * NOT on the list: an in-flight generation is refused before a merge begins
 * (BR-13b's busy answer), and its state is not merged content.
 *
 * This module imports nothing from the server: the merge (in
 * `domain/backup`) notifies, the runtimes above subscribe, and no
 * dependency points upward.
 */

/**
 * The holders of merged content — the `as const` list the holder
 * parameter's type derives from. Each entry's value is the repo-relative
 * module whose subscription drops that holder (the guard reads the file and
 * requires its `onLibraryChanged(` call there).
 */
export const LIBRARY_CHANGED_HOLDERS = {
	/** The sidebar's ordered chat ids (`ChatOrderService.cached`, seeded from
	 *  `chatStore.listAll()`) — a merge writes the `chats` table; the holder
	 *  re-seeds via `SessionRuntime.rebuildChatOrder()` on the signal. */
	chatOrder: "services/api/src/server/library-changed-wiring.ts",
	/** The character id → on-disk directory map
	 *  (`CharacterDirectoryRegistry.byId`, scanned from `data/characters/`)
	 *  — the merge's media operations move merged characters' folders aside
	 *  and place new ones; the holder re-scans on the signal. */
	characterDirectories: "services/api/src/server/library-changed-wiring.ts",
	/** The content read caches (`ContentStore.cache`/`textCache`) — the
	 *  merge's file operations replace folder content OUTSIDE this store's
	 *  writes (no eviction of theirs runs), and a stale entry under a reused
	 *  folder key would serve replaced content; the holder clears on the
	 *  signal. */
	contentReadCaches: "services/api/src/server/library-changed-wiring.ts",
} as const;

export type LibraryChangedHolder = keyof typeof LIBRARY_CHANGED_HOLDERS;

/** What changed the library. The live merge is the only source today. */
export const LIBRARY_CHANGED_SOURCES = ["merge"] as const;

export type LibraryChangedSource = (typeof LIBRARY_CHANGED_SOURCES)[number];

/** A holder's drop action. Awaited in notification order; a throw or a
 *  rejection is the holder's failure, never the signal's. */
export type LibraryChangedListener = (source: LibraryChangedSource) => Promise<void> | void;

interface LibraryChangedSubscription {
	readonly holder: LibraryChangedHolder;
	readonly listener: LibraryChangedListener;
}

/** Subscription order is the notification order (a flat array: one holder
 *  may subscribe more than once — each registration is its own subscriber,
 *  removed only by its own unsubscribe). */
const subscriptions: LibraryChangedSubscription[] = [];

/**
 * Subscribe one holder's drop action. Returns the unsubscribe. A
 * subscription is registered ONCE, where its owner is built — never per
 * request.
 */
export function onLibraryChanged(holder: LibraryChangedHolder, listener: LibraryChangedListener): () => void {
	const subscription: LibraryChangedSubscription = { holder, listener };
	subscriptions.push(subscription);
	return () => {
		const index = subscriptions.indexOf(subscription);
		if (index !== -1) subscriptions.splice(index, 1);
	};
}

/**
 * Fire the signal: await every subscriber in subscription order. A listener
 * that throws or rejects does not stop the others — its holder's name comes
 * back to the caller (the apply logs it by name, and the hold's release is
 * never left stuck on a failed holder).
 */
export async function notifyLibraryChanged(source: LibraryChangedSource): Promise<readonly LibraryChangedHolder[]> {
	const failed: LibraryChangedHolder[] = [];
	// The snapshot: an unsubscribe (or a subscription) made by a listener
	// affects the NEXT notification, never this one's remainder.
	for (const { holder, listener } of [...subscriptions]) {
		try {
			await listener(source);
		} catch {
			failed.push(holder);
		}
	}
	return failed;
}

/**
 * Test seam: drop every subscription. The list is process-global on purpose
 * (one install, one server per process), so a test file that subscribes
 * resets it between tests and in `afterAll` — the same discipline as the
 * restore hold's reset. The name stays outside the hygiene guard's
 * registry-reset pattern on purpose: the signal carries no registry
 * snapshots, the reset IS the restore.
 */
export function __resetLibraryChangedForTests(): void {
	subscriptions.length = 0;
}
