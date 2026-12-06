import type { Database } from 'bun:sqlite';
import { mkdir, readdir, rmdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/bun-sqlite';

import * as schema from './db-schema.js';
import { characters, characterVersions, chatSummaries, lorebooks, personas, promptPresets, scripts } from './db-schema.js';
import type { AppDb } from './db-connection.js';
import { ContentStore } from './content-store.js';
import { createFileStore, renameWithRetry, STORAGE_FOLDERS, type FileStore, type StorageFolder } from './file-store.js';
import { CharacterDirectoryRegistry } from './stores/character-directory-registry.js';

/**
 * One-time data migration: move the retired text files into
 * `<dataDir>/backups/pre-unification-<date>/` (STORAGE_UNIFICATION_PLAN Wave 4,
 * after the reconcile pass). After Waves 2–3 the database alone answers every
 * text read, so the files below are read by nothing — but they are the user's
 * files, so NOTHING is deleted: each one MOVES by an atomic same-volume rename
 * into the dated backup folder, its relative structure kept. Media (avatars,
 * galleries, assets, generated images, audio) never moves — the pass only ever
 * names the text files enumerated below.
 *
 * What moves (STORAGE_UNIFICATION_PLAN: «the character text files and the
 * inactive version folders, the summary files, the four stores' mirror files»):
 * - Characters — `profile.md`, `instructions.json`, `extensions.json`,
 *   `greetings/` (the whole folder), the legacy `card.json`, and
 *   `original.json` (the ST round-trip payload), each by existence.
 * - Inactive version folders — `versions/<versionId>/` whole, for every
 *   version row the reconcile pass imported, plus the leftover folders of
 *   versions already deleted (`deleteVersion` leaves them on disk since SU-4v
 *   explicitly expecting this pass to move them).
 * - Summaries — `summaries/<id>.md`, plus leftover `.md` files of rows already
 *   deleted (SU-6/A's delete keeps them on disk explicitly expecting this pass).
 * - Mirrors — `personas/<id>/persona.json` (the persona folder also carries
 *   avatar media, which stays), `lorebooks/<id>.json`, `scripts/<id>.json`,
 *   `promptPresets/<id>.json`, each by existence: the DB row is authoritative
 *   for mirrors, nothing ever reconciled them, so nothing gates them.
 *
 * What is HELD BACK (kept in place, named in the report) — the plan requires
 * successful reconciliation of everything whose files are retired, so a file
 * moves only when its content verifiably reached the database:
 * - a character whose folder did not parse (`character:<id>` has no progress
 *   row in the reconcile pass's `storage_reconcile_progress` table): its whole
 *   text set stays; one held-back entry names the folder;
 * - an original.json whose own parse failed (`character_original:<id>` has no
 *   progress row) even though the character itself reconciled;
 * - an inactive version folder without a `version:<id>` progress row —
 *   reported as `not-reconciled` when the folder exists, `missing` when it
 *   does not (its text is in neither place; nothing may pretend otherwise);
 * - a summary file with neither a `summary:<id>` progress row nor a non-null
 *   `chat_summaries.content` (the store writes the column since SU-6, which
 *   settles rows the reconcile never saw);
 * - a destination already occupied — an earlier partial run's file at the same
 *   backup path. The pass NEVER overwrites anything in the backup.
 * A destination collision or an unreconciled file is a processed item, not a
 * pending one: like the reconcile pass's unresolved list, held-back items do
 * not block the completion marker. Nothing re-parses a folder after the
 * reconcile pass, so a held-back file would never become movable later.
 *
 * Safety properties:
 * - **Runs only after reconciliation completed.** The pass starts with a
 *   readonly peek at the reconcile pass's `storage_reconcile_v1` marker and
 *   does nothing when it is absent — a boot whose reconcile has not finished
 *   (or was denied) never moves a file. The start-up wiring runs it under the
 *   same gate-approved option as the reconcile pass, after it, so the restore
 *   point the gate took always predates the first move.
 * - **Idempotent / crash-resumable without a progress table.** The move's own
 *   effect is its record: a source that is gone was either already moved
 *   (a resumed run skips it) or never existed (nothing to do), so re-running
 *   the enumeration can never re-process an item destructively — the property
 *   that made the reconcile pass's per-item progress rows necessary (never
 *   re-import over later DB edits) does not exist for renames. The only
 *   durable state besides the completion marker is the destination folder
 *   name, fixed per install at the first run and kept across resumes
 *   (`storage_file_move_state`) so a calendar-day change mid-resume cannot
 *   split the backup across two folders. The `app_data_migrations` completion
 *   marker lands only after every enumerated item was processed; a crash
 *   before it leaves a resumable state the next boot completes.
 * - **Rename only.** Every move is a single `rename` on the same volume
 *   (backups/ lives inside the data dir) with the FileStore's bounded retry
 *   for the Windows transient sharing-violation class. No copy-then-delete,
 *   no delete, no overwrite; files the enumeration does not name (media,
 *   legacy flat files, anything a user dropped beside the text set) are never
 *   touched and never examined. One named exception (owner decision
 *   2026-12-07): after the moves, a character's `versions/` directory the pass
 *   EMPTIED is removed with `rmdir` — an empty directory holds nothing, so
 *   nothing can be lost, and `rmdir` itself refuses a non-empty directory, so
 *   a held-back version folder or a stray file keeps its directory in place.
 * - **One new file per resolvable character folder, before anything moves.**
 *   SU-10/B: `profile.md`, which carried a character folder's identity until
 *   now, is one of the files that leave — so the enumeration phase first
 *   writes the one-line `.vt-storage-id` identity file (the owner's storage
 *   id) into every character folder the registry can resolve, held-back
 *   folders included: one uniform rule. The pass still changes no database
 *   content and still moves by rename only; nothing else on disk is written.
 * - **No database content changes.** The pass writes its marker and the
 *   destination state row and nothing else — no entity table is touched.
 * - **Counts and relative paths only** in the report — data-dir-relative
 *   forward-slash paths, sorted, never a file's text or a column's value.
 */

const MARKER_TABLE = 'app_data_migrations';
const MIGRATION_NAME = 'storage_file_move_v1';
/** The reconcile pass's completion marker (storage-reconcile.ts) — the move never precedes it. */
const RECONCILE_COMPLETE_MARKER = 'storage_reconcile_v1';
/** The reconcile pass's per-item progress table (storage-reconcile.ts) — the move's reconciliation gates. */
const RECONCILE_PROGRESS_TABLE = 'storage_reconcile_progress';
/** Single-row state: the destination folder name, fixed at the first run. */
const STATE_TABLE = 'storage_file_move_state';

export type StorageFileMoveHeldReason =
  /** The reconcile pass never settled the item — its text is not verifiably in the DB. */
  | 'not-reconciled'
  /** The version's folder does not exist (the reconcile pass already reported it missing). */
  | 'missing'
  /** The backup already holds a file at the destination — never overwritten. */
  | 'destination-exists';

export interface StorageFileMoveHeldItem {
  /** Data-dir-relative forward-slash path of the item that stayed in place. */
  path: string;
  reason: StorageFileMoveHeldReason;
}

export interface StorageFileMoveStats {
  /** The destination folder NAME under `backups/` (fixed per install). */
  destination: string;
  /** Data-dir-relative forward-slash paths moved this run, sorted. */
  moved: string[];
  /** Items kept in place and why, sorted by path. */
  heldBack: StorageFileMoveHeldItem[];
  /**
   * Empty `versions/` directories removed after their contents moved — the one
   * owner-approved exception (2026-12-07) to "nothing is deleted": an empty
   * directory holds nothing, so nothing can be lost. A `versions/` directory
   * that still contains anything is never touched (`rmdir` itself refuses one).
   */
  emptyVersionDirsRemoved: number;
}

export interface StorageFileMoveInput {
  /** The raw SQLite handle (the one `runBootDataPasses` receives from `createDb`). */
  sqlite: Database;
  /** The install's data dir. Files move within it; nothing outside is touched. */
  dataDir: string;
  /** Clock, injectable for tests; defaults to the wall clock (dates the destination folder). */
  now?: () => Date;
  /**
   * Test-only interruption seam: invoked synchronously after each successful
   * move, with the item's data-relative path. A throw aborts the pass
   * immediately — before the completion marker — leaving exactly the state a
   * real crash mid-pass leaves (settled moves on disk, marker absent, the
   * retry completes the rest). Never supplied in production; exists so the
   * marker-last guarantee has a pin that can fail (the storage-file-move test
   * interrupts through it).
   */
  crashAfterItem?: (itemPath: string) => void;
}

function isMarkerPresent(sqlite: Database, name: string): boolean {
  try {
    const row = sqlite.prepare(`SELECT name FROM ${MARKER_TABLE} WHERE name = ?`).get(name);
    return row !== undefined && row !== null;
  } catch (error) {
    // The marker table itself is absent — create it (the reconcile pass's
    // pattern) and report the marker as missing. A non-table failure
    // (corruption) is rethrown: a broken database must be loud.
    if (error instanceof Error && error.message.includes('no such table')) {
      sqlite.exec(`CREATE TABLE IF NOT EXISTS ${MARKER_TABLE} (
        name TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      )`);
      return false;
    }
    throw error;
  }
}

/** The pass's own collaborators: a cold FileStore for the FS moves and the directory registry for id→folder resolution. */
function makeCollaborators(dataDir: string): { fileStore: FileStore; registry: CharacterDirectoryRegistry } {
  const fileStore = createFileStore(dataDir);
  const registry = new CharacterDirectoryRegistry(new ContentStore({ fileStore }));
  return { fileStore, registry };
}

function storageFolderByName(name: string): StorageFolder {
  const folder = Object.values(STORAGE_FOLDERS).find((value) => value === name);
  if (folder === undefined) throw new Error(`Not a storage folder: '${name}'`);
  return folder;
}

/** Every path segment the pass ever moves comes from a folder constant, a registry scan, a row id, or a fixed name — none may be empty or traverse. */
function assertSafeSegments(relPath: string): void {
  for (const segment of relPath.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`Unsafe path segment in '${relPath}'`);
    }
  }
}

/** Subdirectory names of a directory, [] when it does not exist (no leftover folders to find). */
async function listSubdirNames(absPath: string): Promise<string[]> {
  try {
    const entries = await readdir(absPath, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** `.md` file names of a directory, [] when it does not exist. */
async function listMdNames(absPath: string): Promise<string[]> {
  try {
    const entries = await readdir(absPath, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && entry.name.endsWith('.md')).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** True only when the directory exists and holds zero entries — no files, no subdirectories, nothing. */
async function isEmptyDir(absPath: string): Promise<boolean> {
  try {
    return (await readdir(absPath, { withFileTypes: true })).length === 0;
  } catch {
    return false; // absent or unreadable — never a removal candidate
  }
}

/**
 * `rmdir` with the FileStore's bounded retry (the same transient Windows
 * sharing-violation class the moves absorb). `rmdir` itself refuses a
 * non-empty directory — the safety belt that keeps a directory holding
 * anything untouched; a permanent failure after the retries propagates to the
 * caller, which reports it and leaves the directory in place.
 */
function rmdirWithRetry(absPath: string): Promise<void> {
  return renameWithRetry(absPath, absPath, () => rmdir(absPath));
}

function byPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Move the retired text files into the dated pre-unification backup folder.
 * Returns null when the pass already completed (its marker is present) or the
 * reconcile pass has not completed yet (nothing may move before it).
 */
export async function moveRetiredStorageFiles(input: StorageFileMoveInput): Promise<StorageFileMoveStats | null> {
  const dataDir = resolve(input.dataDir);
  const sqlite = input.sqlite;
  const now = input.now ?? (() => new Date());

  if (isMarkerPresent(sqlite, MIGRATION_NAME)) return null;
  if (!isMarkerPresent(sqlite, RECONCILE_COMPLETE_MARKER)) return null;

  // The destination is fixed per install at the first run and kept across
  // resumes — a calendar-day change mid-resume must not split the backup.
  sqlite.exec(`CREATE TABLE IF NOT EXISTS ${STATE_TABLE} (destination TEXT NOT NULL)`);
  // bun:sqlite's .get() answers null (not undefined) for an empty table —
  // both must count as "no row" (the reconcile pass's marker check does).
  const existingDestination = sqlite.prepare(`SELECT destination FROM ${STATE_TABLE} LIMIT 1`).get() as
    | { destination: string }
    | null
    | undefined;
  const destination = existingDestination?.destination ?? `pre-unification-${now().toISOString().slice(0, 10)}`;
  if (existingDestination === undefined || existingDestination === null) {
    sqlite.prepare(`INSERT INTO ${STATE_TABLE} (destination) VALUES (?)`).run(destination);
  }
  const backupDir = join(dataDir, 'backups', destination);

  const { fileStore, registry } = makeCollaborators(dataDir);
  await registry.init();
  const db: AppDb = drizzle(sqlite, { schema });

  /** The reconcile pass's per-item settlement — the move's reconciliation gates. */
  const reconcileSettled = (itemKey: string): boolean => {
    const row = sqlite.prepare(`SELECT done_at FROM ${RECONCILE_PROGRESS_TABLE} WHERE item_key = ?`).get(itemKey);
    return row !== undefined && row !== null;
  };

  interface MoveItem {
    /** Data-dir-relative forward-slash path (a file or a whole directory). */
    relPath: string;
  }
  const items: MoveItem[] = [];
  const heldBack: StorageFileMoveHeldItem[] = [];

  const absFor = (relPath: string): string => {
    assertSafeSegments(relPath);
    const [folder, ...rest] = relPath.split('/');
    return fileStore.resolvePath(storageFolderByName(folder), rest.join('/'));
  };
  const backupAbsFor = (relPath: string): string => {
    assertSafeSegments(relPath);
    return join(backupDir, ...relPath.split('/'));
  };

  // ─── 1. Characters: the retired text set of folders that reconciled ─────────

  const characterRows = db.select({ id: characters.id }).from(characters).orderBy(characters.id).all();
  /** Character id → on-disk directory name (null = unresolvable); cached per run. */
  const dirByCharacterId = new Map<string, string | null>();
  /** Directory names the pass resolved — walked after the moves for emptied `versions/` directories. */
  const resolvedCharacterDirs: string[] = [];
  const dirFor = async (characterId: string): Promise<string | null> => {
    const cached = dirByCharacterId.get(characterId);
    if (cached !== undefined) return cached;
    const dirName = await registry.resolve(characterId);
    dirByCharacterId.set(characterId, dirName);
    return dirName;
  };

  for (const row of characterRows) {
    const dirName = await dirFor(row.id);
    if (dirName === null) continue; // an unresolvable folder is unreachable — left alone, never named
    resolvedCharacterDirs.push(dirName);
    // SU-10/B: stamp the identity file in the enumeration phase — before the
    // first move — because profile.md, which carried the folder's identity,
    // is one of the files that leave. Held-back folders get it too: one
    // uniform rule for every character folder the pass can resolve.
    await registry.ensureIdentityMarker(dirName);
    const folderRel = `${STORAGE_FOLDERS.characters}/${dirName}`;
    const leafRel = (leaf: string) => `${folderRel}/${leaf}`;
    if (reconcileSettled(`character:${row.id}`)) {
      items.push(
        { relPath: leafRel('profile.md') },
        { relPath: leafRel('instructions.json') },
        { relPath: leafRel('extensions.json') },
        { relPath: leafRel('card.json') },
        { relPath: leafRel('greetings') },
      );
      if (reconcileSettled(`character_original:${row.id}`)) {
        items.push({ relPath: leafRel('original.json') });
      } else if (await fileStore.pathExists(absFor(leafRel('original.json')))) {
        heldBack.push({ path: leafRel('original.json'), reason: 'not-reconciled' });
      }
    } else if (await fileStore.pathExists(absFor(folderRel))) {
      // The folder did not parse (the reconcile pass reported it) — its whole
      // text set stays; one entry names the folder.
      heldBack.push({ path: folderRel, reason: 'not-reconciled' });
    }
  }

  // ─── 2. Named versions: folders the reconcile pass imported; leftovers of deleted ones ──

  const versionRows = db
    .select({ id: characterVersions.id, characterId: characterVersions.characterId })
    .from(characterVersions)
    .orderBy(characterVersions.id)
    .all();
  const versionIdsByCharacter = new Map<string, Set<string>>();
  for (const row of versionRows) {
    const ids = versionIdsByCharacter.get(row.characterId) ?? new Set<string>();
    ids.add(row.id);
    versionIdsByCharacter.set(row.characterId, ids);
  }

  for (const row of versionRows) {
    const dirName = await dirFor(row.characterId);
    if (dirName === null) continue;
    const folderRel = `${STORAGE_FOLDERS.characters}/${dirName}/versions/${row.id}`;
    if (reconcileSettled(`version:${row.id}`)) {
      // Imported — the folder (if it still exists) is retired text.
      items.push({ relPath: folderRel });
    } else if (await fileStore.pathExists(absFor(folderRel))) {
      heldBack.push({ path: folderRel, reason: 'not-reconciled' });
    } else {
      heldBack.push({ path: folderRel, reason: 'missing' });
    }
  }

  // Leftover folders of versions whose row is already gone (deleteVersion
  // leaves them on disk; SU-4v expects this pass to move them).
  for (const row of characterRows) {
    const dirName = dirByCharacterId.get(row.id);
    if (dirName === undefined || dirName === null) continue;
    const versionsRel = `${STORAGE_FOLDERS.characters}/${dirName}/versions`;
    const known = versionIdsByCharacter.get(row.id) ?? new Set<string>();
    for (const name of await listSubdirNames(absFor(versionsRel))) {
      if (!known.has(name)) items.push({ relPath: `${versionsRel}/${name}` });
    }
  }

  // ─── 3. Summaries: settled rows' files, plus leftovers of deleted rows ──────

  const summaryRows = db
    .select({ id: chatSummaries.id, content: chatSummaries.content })
    .from(chatSummaries)
    .orderBy(chatSummaries.id)
    .all();
  const summaryIds = new Set(summaryRows.map((row) => row.id));
  for (const row of summaryRows) {
    const fileRel = `${STORAGE_FOLDERS.summaries}/${row.id}.md`;
    const settled = reconcileSettled(`summary:${row.id}`) || row.content !== null;
    if (settled) {
      items.push({ relPath: fileRel });
    } else if (await fileStore.pathExists(absFor(fileRel))) {
      heldBack.push({ path: fileRel, reason: 'not-reconciled' });
    }
    // A missing file beside a null column is the reconcile pass's normal
    // `missing` class (the app showed nothing for it either) — not held back.
  }
  for (const name of await listMdNames(join(fileStore.dataRoot, STORAGE_FOLDERS.summaries))) {
    if (!summaryIds.has(name.slice(0, -'.md'.length))) {
      items.push({ relPath: `${STORAGE_FOLDERS.summaries}/${name}` });
    }
  }

  // ─── 4. The four mirror stores: the DB row is authoritative, nothing gates ──

  const personaRows = db.select({ id: personas.id }).from(personas).orderBy(personas.id).all();
  for (const row of personaRows) {
    // The persona folder also carries avatar media, which never moves — only
    // the mirror leaf is named.
    items.push({ relPath: `${STORAGE_FOLDERS.personas}/${row.id}/persona.json` });
  }
  const lorebookRows = db.select({ id: lorebooks.id }).from(lorebooks).orderBy(lorebooks.id).all();
  for (const row of lorebookRows) {
    items.push({ relPath: `${STORAGE_FOLDERS.lorebooks}/${row.id}.json` });
  }
  const scriptRows = db.select({ id: scripts.id }).from(scripts).orderBy(scripts.id).all();
  for (const row of scriptRows) {
    items.push({ relPath: `${STORAGE_FOLDERS.scripts}/${row.id}.json` });
  }
  const presetRows = db.select({ id: promptPresets.id }).from(promptPresets).orderBy(promptPresets.id).all();
  for (const row of presetRows) {
    items.push({ relPath: `${STORAGE_FOLDERS.promptPresets}/${row.id}.json` });
  }

  // ─── The moves: sorted, rename-only, never overwriting the backup ───────────

  const unique = [...new Map(items.map((item) => [item.relPath, item])).values()];
  unique.sort((a, b) => byPath(a.relPath, b.relPath));
  const moved: string[] = [];
  for (const item of unique) {
    const srcAbs = absFor(item.relPath);
    const destAbs = backupAbsFor(item.relPath);
    if (!(await fileStore.pathExists(srcAbs))) continue; // already moved (a resumed run) or never existed
    if (await fileStore.pathExists(destAbs)) {
      heldBack.push({ path: item.relPath, reason: 'destination-exists' });
      continue;
    }
    await mkdir(dirname(destAbs), { recursive: true });
    // Atomic same-volume rename; the FileStore's bounded retry absorbs the
    // transient Windows sharing-violation class. No copy-then-delete, no delete.
    await fileStore.rename(srcAbs, destAbs);
    moved.push(item.relPath);
    input.crashAfterItem?.(item.relPath);
  }

  moved.sort(byPath);
  heldBack.sort((a, b) => byPath(a.path, b.path));

  // ─── Empty versions/ directories: the one owner-approved removal ────────────
  // Owner decision 2026-12-07: once every subfolder of a character's
  // versions/ directory has moved, the empty directory itself is removed — an
  // empty directory holds nothing, so nothing can be lost. The walk covers
  // every character folder the pass resolved; `rmdir` itself refuses a
  // non-empty directory, so a held-back version folder or a file a user
  // dropped there keeps its directory in place.
  let emptyVersionDirsRemoved = 0;
  for (const dirName of resolvedCharacterDirs) {
    const versionsAbs = absFor(`${STORAGE_FOLDERS.characters}/${dirName}/versions`);
    if (!(await isEmptyDir(versionsAbs))) continue;
    try {
      await rmdirWithRetry(versionsAbs);
      emptyVersionDirsRemoved++;
    } catch (error) {
      // A failure that survives the retries (e.g. a handle still held on
      // Windows) is reported, never swallowed — and never blocks the
      // completion marker: the directory stays in place and the line below
      // names it. ENOENT means the directory vanished between the emptiness
      // check and the rmdir — already gone either way, not counted.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      console.warn(
        `[db] Storage file move: an emptied versions/ directory could not be removed and stays — ${STORAGE_FOLDERS.characters}/${dirName}/versions (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
  }

  // The completion marker lands only after every item was processed. Held-back
  // items are processed (kept in place, named) — like the reconcile pass's
  // unresolved list, they never block the marker, because nothing re-parses a
  // folder after the reconcile pass, so a held-back file would never become
  // movable later.
  sqlite.prepare(`INSERT OR REPLACE INTO ${MARKER_TABLE} (name, applied_at) VALUES (?, ?)`).run(MIGRATION_NAME, now().toISOString());

  return { destination, moved, heldBack, emptyVersionDirsRemoved };
}
