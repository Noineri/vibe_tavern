import type { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { resolve } from 'node:path';

import * as schema from './db-schema.js';
import { characters, characterVersions, chatSummaries } from './db-schema.js';
import type { AppDb } from './db-connection.js';
import { ContentStore } from './content-store.js';
import { createFileStore, canonicalJsonString, STORAGE_FOLDERS } from './file-store.js';
import { CharacterFolder } from './stores/character-folder.js';
import { CharacterDirectoryRegistry } from './stores/character-directory-registry.js';
import {
  isDegenerateContent,
  mapCharacterRow,
  mergeVtfContent,
  toVtfContent,
  vtfContentMatchesRow,
} from './stores/character-projection.js';
import type { Character } from './stores/character-store.js';
import { parseCharacterFolder } from './vtf/index.js';

/**
 * One-time data migration: reconcile the file copies of character / named-version /
 * summary text into the database (STORAGE_UNIFICATION_PLAN Wave 2). After this pass
 * the DB alone can answer every text read; the later units only stop the file
 * reads/writes and move the retired files.
 *
 * This is a JS pass, not a drizzle SQL migration, because the reconcile rules need
 * the app's own folder readers (profile.md / instructions.json / extensions.json /
 * greetings manifest) and per-item decisions. It is meant to run from
 * `runBootDataPasses` at the end of `createDb` — AFTER the SU-2 columns exist —
 * and only after a complete restore point was taken OUTSIDE the db package (the
 * BR-6 startup hook in `services/api`; `packages/db` may not import it).
 *
 * Reconcile rules (the plan: «the copy the app currently SHOWS wins»; every read
 * goes through the app's own readers, never a second parser):
 *
 * 1. Characters — a folder that parses wins: its content is written over exactly
 *    the seventeen `VTF_CONTENT_OVERRIDE_FIELDS` of the row (nothing else — no
 *    timestamps, hashes, media or status). No folder (or no `profile.md`) — the
 *    row stays. A folder that exists but does not parse — the reader fails
 *    (`malformed`), or returns content whose name AND first message are empty
 *    (`degenerate`, the owner's class) — NEVER overwrites the database: the path
 *    is reported and the character counts as NOT reconciled (the SU-8 file move
 *    leaves its folder alone).
 * 2. ST originals — `data/characters/<folder>/original.json` (the lossless
 *    SillyTavern round-trip payload, read through the same `ContentStore.readEntity`
 *    call the export path uses) lands in `characters.st_original_json` where the
 *    file exists and parses; an unparseable one is reported; an absent one leaves
 *    the column null.
 * 3. Named versions — the active version's `content_json` comes from the
 *    reconciled CURRENT character content (the folder parse when it parses
 *    cleanly, otherwise the row); each inactive version's from its OWN
 *    `versions/<versionId>/` document set. A missing or unreadable inactive
 *    version is reported and is NEVER replaced with the active text. The document
 *    is exactly the versioned text set (profile fields, greetings and their
 *    order, instructions, extensions) — not shared lorebooks, not media. A
 *    degenerate inactive parse is still the folder's only copy, so it is written
 *    as-is and reported (`degenerateWritten`).
 * 4. Summaries — the `.md` file is the only text copy: its verbatim text goes to
 *    `chat_summaries.content`. A missing file leaves the content null (the
 *    application shows nothing for it today either); an unreadable one is
 *    reported.
 *
 * Safety properties:
 * - **Idempotent / crash-resumable.** Per-item progress rows
 *   (`storage_reconcile_progress`, created by this pass like the passes create
 *   `app_data_migrations`) commit in the SAME transaction as the item's write, so
 *   a crash mid-pass loses nothing and the next boot resumes: an item with a
 *   progress row is never examined again — an already-completed import is never
 *   re-imported over later DB edits. Unresolved items get no progress row and are
 *   re-attempted (and re-reported) on the retry. Versions/summaries additionally
 *   never overwrite a non-null content column — a value the pass did not write.
 *   The `app_data_migrations` completion marker lands only after every item was
 *   processed; with the marker present the pass does nothing.
 * - **DB-only writes.** The pass writes the database and NOTHING else: it never
 *   creates, renames, moves or deletes a file, and it never mutates the
 *   character-directory registry (folders resolve by `vt.storage_id`, so writing
 *   the display-name column cannot orphan one).
 * - **No guessed content.** Every unresolved file copy is reported as a
 *   data-dir-relative forward-slash path and a reason — counts and paths only,
 *   never a file's text or a column's value (the report reaches the plan and the
 *   owner).
 */

const MARKER_TABLE = 'app_data_migrations';
const MIGRATION_NAME = 'storage_reconcile_v1';
const PROGRESS_TABLE = 'storage_reconcile_progress';

export type ReconcileUnresolvedReason = 'malformed' | 'degenerate' | 'missing' | 'unreadable';

export interface ReconcileUnresolvedItem {
  /** Data-dir-relative forward-slash path of the file copy that could not be reconciled. */
  path: string;
  reason: ReconcileUnresolvedReason;
}

export interface StorageReconcileStats {
  characters: {
    /** `characters` rows examined for content. */
    total: number;
    /** Rows whose seventeen content fields were written from a parsing folder. */
    written: number;
    /** Parsing folders whose content already matched the row — nothing to write. */
    unchanged: number;
    /** Rows with no on-disk folder (or no `profile.md`) — the row stands as-is. */
    noFolder: number;
  };
  stOriginals: {
    /** `original.json` payloads written into `characters.st_original_json`. */
    written: number;
    /** Rows with no `original.json` — nothing to reconcile, the column stays null. */
    absent: number;
  };
  versions: {
    /** `character_versions` rows examined. */
    total: number;
    /** Active versions materialized from the reconciled current character content. */
    activeWritten: number;
    /** Inactive versions imported from their own `versions/<vid>/` document set. */
    inactiveWritten: number;
    /** Rows already settled (progress row or a non-null `content_json`) — never re-imported. */
    skipped: number;
    /** Paths imported from a degenerate parse (empty name AND first message) — written as-is, reported. */
    degenerateWritten: string[];
  };
  summaries: {
    /** `chat_summaries` rows examined. */
    total: number;
    /** Rows whose `content` was written from the `.md` file verbatim. */
    written: number;
    /** Rows with no `.md` file — the column stays null. */
    missing: number;
    /** Rows already settled (progress row or a non-null `content`) — never re-imported. */
    skipped: number;
  };
  /** Every file copy that exists but could not be reconciled — sorted, relative paths + reasons. */
  unresolved: ReconcileUnresolvedItem[];
}

export interface StorageReconcileInput {
  /** The raw SQLite handle (the one `runBootDataPasses` receives from `createDb`). */
  sqlite: Database;
  /** The install's data dir (its `characters/` and `summaries/` trees are read; nothing is written). */
  dataDir: string;
  /**
   * Test-only interruption seam: invoked synchronously after each item's
   * transaction has committed, with the item's progress key. A throw aborts the
   * pass immediately — before the completion marker, which is written only at
   * the very end — leaving exactly the state a real crash mid-pass leaves
   * (settled items committed, marker absent, the retry completes the rest).
   * Never supplied in production; exists so the marker-last guarantee has a pin
   * that can fail (the storage-reconcile test interrupts through it — deleting
   * the marker by hand would presuppose the very property being pinned).
   */
  crashAfterItemCommit?: (itemKey: string) => void;
}

function isStorageReconcileApplied(sqlite: Database): boolean {
  try {
    const row = sqlite.prepare(`SELECT name FROM ${MARKER_TABLE} WHERE name = ?`).get(MIGRATION_NAME);
    return row !== undefined && row !== null;
  } catch {
    // Marker table absent (a fresh or still-healing database) — not applied.
    return false;
  }
}

/** True when the three SU-2 columns this pass writes into all exist (a table or column missing → the DB predates the storage reconcile migration). */
function hasReconciledColumns(sqlite: Database): boolean {
  try {
    sqlite.prepare('SELECT st_original_json FROM characters LIMIT 1').get();
    sqlite.prepare('SELECT content_json FROM character_versions LIMIT 1').get();
    sqlite.prepare('SELECT content FROM chat_summaries LIMIT 1').get();
    return true;
  } catch {
    return false;
  }
}

/**
 * Reconcile the file copies into the database. Returns null when the pass already
 * completed (marker present) or the database predates the SU-2 columns (nothing
 * to reconcile against yet — a later boot after `migrate()` will find them).
 */
export async function reconcileStorageIntoDb(input: StorageReconcileInput): Promise<StorageReconcileStats | null> {
  const dataDir = resolve(input.dataDir);
  const sqlite = input.sqlite;

  sqlite.exec(`CREATE TABLE IF NOT EXISTS ${MARKER_TABLE} (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);
  if (isStorageReconcileApplied(sqlite)) return null;
  if (!hasReconciledColumns(sqlite)) return null;
  sqlite.exec(`CREATE TABLE IF NOT EXISTS ${PROGRESS_TABLE} (
    item_key TEXT PRIMARY KEY,
    done_at TEXT NOT NULL
  )`);

  // The pass builds its OWN collaborators — a cold ContentStore, so every read
  // hits the disk even if some other store in the process holds a warm cache
  // with different text (pinned by the storage-reconcile test).
  const fileStore = createFileStore(dataDir);
  const content = new ContentStore({ fileStore });
  const folder = new CharacterFolder(content);
  const registry = new CharacterDirectoryRegistry(content);
  await registry.init();

  const db: AppDb = drizzle(sqlite, { schema });

  const stats: StorageReconcileStats = {
    characters: { total: 0, written: 0, unchanged: 0, noFolder: 0 },
    stOriginals: { written: 0, absent: 0 },
    versions: { total: 0, activeWritten: 0, inactiveWritten: 0, skipped: 0, degenerateWritten: [] },
    summaries: { total: 0, written: 0, missing: 0, skipped: 0 },
    unresolved: [],
  };
  const unresolved: ReconcileUnresolvedItem[] = [];

  const now = () => new Date().toISOString();
  const crashAfterItemCommit = input.crashAfterItemCommit;
  const progressSelect = sqlite.prepare(`SELECT done_at FROM ${PROGRESS_TABLE} WHERE item_key = ?`);
  const progressInsert = sqlite.prepare(`INSERT OR REPLACE INTO ${PROGRESS_TABLE} (item_key, done_at) VALUES (?, ?)`);
  /** Settle an item; MUST run inside the same transaction as the item's write. */
  const settle = (itemKey: string) => progressInsert.run(itemKey, now());
  const isSettled = (itemKey: string): boolean => {
    const row = progressSelect.get(itemKey);
    return row !== undefined && row !== null;
  };
  /** Test-only interruption seam: fires after each committed item (see StorageReconcileInput). */
  const afterItem = (itemKey: string): void => crashAfterItemCommit?.(itemKey);

  const characterKey = (id: string) => `character:${id}`;
  const characterOriginalKey = (id: string) => `character_original:${id}`;
  const versionKey = (id: string) => `version:${id}`;
  const summaryKey = (id: string) => `summary:${id}`;

  const updateCharacterContent = sqlite.prepare(`UPDATE characters SET
      name = ?, description = ?, personality_summary = ?, default_scenario = ?,
      first_message = ?, mes_example = ?, mes_example_mode = ?, mes_example_depth = ?,
      alternate_greetings_json = ?, post_history_instructions = ?, creator_notes = ?,
      depth_prompt = ?, depth_prompt_depth = ?, depth_prompt_role = ?, system_prompt = ?,
      tags_json = ?, extensions_json = ?
    WHERE id = ?`);
  const updateStOriginal = sqlite.prepare('UPDATE characters SET st_original_json = ? WHERE id = ?');
  const updateVersionContent = sqlite.prepare('UPDATE character_versions SET content_json = ? WHERE id = ?');
  const updateSummaryContent = sqlite.prepare('UPDATE chat_summaries SET content = ? WHERE id = ?');

  /** Character id → on-disk directory name (null = no directory); cached per run. */
  const dirByCharacterId = new Map<string, string | null>();
  const dirFor = async (characterId: string): Promise<string | null> => {
    const cached = dirByCharacterId.get(characterId);
    if (cached !== undefined) return cached;
    const dirName = await registry.resolve(characterId);
    dirByCharacterId.set(characterId, dirName);
    return dirName;
  };

  // ─── 1. Characters: folder content → the seventeen row content fields ────────

  const characterRows = db.select().from(characters).orderBy(characters.id).all();
  stats.characters.total = characterRows.length;
  /** Character id → the reconciled CURRENT content (what the app shows today); feeds the active-version documents. */
  const reconciledById = new Map<string, Character>();

  for (const row of characterRows) {
    const base = mapCharacterRow(row);
    if (isSettled(characterKey(row.id))) {
      // An earlier (possibly interrupted) run already reconciled this row: the
      // row IS the reconciled content now. Never re-import it over later DB
      // edits — re-derive from the row alone, without touching the folder.
      reconciledById.set(row.id, base);
      continue;
    }
    const dirName = await dirFor(row.id);
    if (dirName === null) {
      // No folder: the row is the only copy — nothing to import (the store's
      // read falls back to the row today too). Re-examined on a retry.
      stats.characters.noFolder += 1;
      reconciledById.set(row.id, base);
      continue;
    }
    const profilePresent = await content.entityLeafExists(STORAGE_FOLDERS.characters, dirName, 'profile.md');
    if (!profilePresent) {
      stats.characters.noFolder += 1;
      reconciledById.set(row.id, base);
      continue;
    }
    const override = await folder.readVtfOverride(dirName);
    if (override === null) {
      // A present profile.md the app's own reader cannot read — never overwrites the DB.
      unresolved.push({ path: `characters/${dirName}`, reason: 'malformed' });
      reconciledById.set(row.id, base);
      continue;
    }
    if (isDegenerateContent(override)) {
      // The owner's class (Wave 1): a folder parsing to an empty name AND first
      // message. The plan's constraint decides: it never overwrites the database.
      unresolved.push({ path: `characters/${dirName}`, reason: 'degenerate' });
      reconciledById.set(row.id, base);
      continue;
    }
    const merged = mergeVtfContent(base, override);
    if (vtfContentMatchesRow(base, merged)) {
      sqlite.transaction(() => settle(characterKey(row.id)))();
      afterItem(characterKey(row.id));
      stats.characters.unchanged += 1;
    } else {
      sqlite.transaction(() => {
        updateCharacterContent.run(
          merged.name,
          merged.description,
          merged.personalitySummary,
          merged.defaultScenario,
          merged.firstMessage,
          merged.mesExample,
          merged.mesExampleMode,
          merged.mesExampleDepth,
          JSON.stringify(merged.alternateGreetings),
          merged.postHistoryInstructions,
          merged.creatorNotes,
          merged.depthPrompt,
          merged.depthPromptDepth,
          merged.depthPromptRole,
          merged.systemPrompt,
          JSON.stringify(merged.tags),
          JSON.stringify(merged.extensions),
          row.id,
        );
        settle(characterKey(row.id));
      })();
      afterItem(characterKey(row.id));
      stats.characters.written += 1;
    }
    reconciledById.set(row.id, merged);
  }

  // ─── 2. ST originals: original.json → characters.st_original_json ────────────

  for (const row of characterRows) {
    if (isSettled(characterOriginalKey(row.id))) continue;
    const dirName = await dirFor(row.id);
    if (dirName === null) {
      stats.stOriginals.absent += 1;
      continue;
    }
    // The exact flat-reader call the ST export path makes
    // (session-runtime-import-export.ts readEntity(characters, `<dir>/original`)).
    const original = await content.readEntity<Record<string, unknown>>(STORAGE_FOLDERS.characters, `${dirName}/original`);
    if (original === null) {
      const present = await fileStore.pathExists(
        fileStore.resolvePath(STORAGE_FOLDERS.characters, `${dirName}/original.json`),
      );
      if (present) unresolved.push({ path: `characters/${dirName}/original.json`, reason: 'malformed' });
      else stats.stOriginals.absent += 1;
      continue;
    }
    sqlite.transaction(() => {
      updateStOriginal.run(canonicalJsonString(original), row.id);
      settle(characterOriginalKey(row.id));
    })();
    afterItem(characterOriginalKey(row.id));
    stats.stOriginals.written += 1;
  }

  // ─── 3. Named versions: content_json per version ─────────────────────────────

  const versionRows = db
    .select()
    .from(characterVersions)
    .orderBy(characterVersions.characterId, characterVersions.id)
    .all();
  stats.versions.total = versionRows.length;

  for (const row of versionRows) {
    if (isSettled(versionKey(row.id))) {
      stats.versions.skipped += 1;
      continue;
    }
    if (row.contentJson !== null) {
      // A value this pass did not write — never overwritten; the item settles.
      sqlite.transaction(() => settle(versionKey(row.id)))();
      afterItem(versionKey(row.id));
      stats.versions.skipped += 1;
      continue;
    }
    if (row.isActive) {
      const reconciled = reconciledById.get(row.characterId);
      if (reconciled === undefined) {
        // Orphan version row (its character row is gone) — reported, not guessed.
        unresolved.push({ path: `characters/${row.characterId}/versions/${row.id}`, reason: 'missing' });
        continue;
      }
      const document = toVtfContent(reconciled);
      sqlite.transaction(() => {
        updateVersionContent.run(JSON.stringify(document), row.id);
        settle(versionKey(row.id));
      })();
      afterItem(versionKey(row.id));
      stats.versions.activeWritten += 1;
      continue;
    }
    const dirName = await dirFor(row.characterId);
    const relPath = `characters/${dirName ?? row.characterId}/versions/${row.id}`;
    if (dirName === null) {
      unresolved.push({ path: relPath, reason: 'missing' });
      continue;
    }
    const entries = await folder.readEntriesAt(dirName, `versions/${row.id}`);
    if (entries.length === 0) {
      const present = await fileStore.pathExists(
        fileStore.resolvePath(STORAGE_FOLDERS.characters, `${dirName}/versions/${row.id}`),
      );
      unresolved.push({ path: relPath, reason: present ? 'unreadable' : 'missing' });
      continue;
    }
    const document = parseCharacterFolder(entries);
    if (isDegenerateContent(document)) stats.versions.degenerateWritten.push(relPath);
    sqlite.transaction(() => {
      updateVersionContent.run(JSON.stringify(document), row.id);
      settle(versionKey(row.id));
    })();
    afterItem(versionKey(row.id));
    stats.versions.inactiveWritten += 1;
  }

  // ─── 4. Summaries: summaries/<id>.md → chat_summaries.content ────────────────

  const summaryRows = db
    .select({ id: chatSummaries.id, content: chatSummaries.content })
    .from(chatSummaries)
    .orderBy(chatSummaries.id)
    .all();
  stats.summaries.total = summaryRows.length;

  for (const row of summaryRows) {
    if (isSettled(summaryKey(row.id))) {
      stats.summaries.skipped += 1;
      continue;
    }
    if (row.content !== null) {
      sqlite.transaction(() => settle(summaryKey(row.id)))();
      afterItem(summaryKey(row.id));
      stats.summaries.skipped += 1;
      continue;
    }
    // The app's own read path (ChatSummaryStore.getContent).
    const text = await content.readText(STORAGE_FOLDERS.summaries, row.id);
    if (text === null) {
      const present = await fileStore.pathExists(fileStore.resolvePath(STORAGE_FOLDERS.summaries, `${row.id}.md`));
      if (present) unresolved.push({ path: `summaries/${row.id}.md`, reason: 'malformed' });
      else stats.summaries.missing += 1;
      continue;
    }
    sqlite.transaction(() => {
      updateSummaryContent.run(text, row.id);
      settle(summaryKey(row.id));
    })();
    afterItem(summaryKey(row.id));
    stats.summaries.written += 1;
  }

  unresolved.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  stats.unresolved = unresolved;

  // The completion marker lands only after every item was processed. Unresolved
  // items were reported above; they carry no progress row, so a retry (a crash
  // before this line) re-attempts them. With the marker present the pass is done.
  sqlite.prepare(`INSERT OR REPLACE INTO ${MARKER_TABLE} (name, applied_at) VALUES (?, ?)`).run(MIGRATION_NAME, now());

  return stats;
}

export { isStorageReconcileApplied };
