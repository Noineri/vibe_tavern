# Database Migration Strategy

## Status: ACTIVE — squashed baseline

The migration history was **squashed**: the 43 historical migration files were consolidated into a single `0000_baseline.sql` (the full current schema). New schema changes generate incremental migrations on top of that baseline via `bun run db:generate`.

The migration runtime lives in [`packages/db/src/db-connection.ts`](../packages/db/src/db-connection.ts) — `createDb()` is the single entry point. It uses drizzle-orm's `migrate()`, wrapped in a startup sequence that handles fresh installs, legacy pre-migration DBs, and upgrading users — plus a foreign-key defense against an upstream drizzle bug.

## Context

Vibe Tavern is a local-first desktop application. User data lives in
`%LOCALAPPDATA%\VibeTavern\vibe-tavern.db` (SQLite). Pre-release, schema
changes meant deleting the DB. Post-release, users update the exe and expect
their chats to survive — so migrations must apply on startup without data loss.

## Why SQLite (not JSON files)

- **Messages table**: 100k+ rows per chat, positional ordering, branches,
  variants. JSON would require loading/rewriting the entire file.
- **Drizzle ORM**: already invested — store modules, 17+ tables, and a large chat-store with branch/message/variant logic.
- **Transactions**: branch forking, message insertion with position shifts
  require atomic operations.
- Simple entities (characters, personas, providers, presets, UI settings)
  *could* be JSON, but SQLite keeps the code uniform and queries consistent.
  SillyTavern uses JSON because it has no branches/variants/positioning.

---

## Migration mechanism

### Startup flow (`createDb()`)

```
createDb(dbPath)
  │
  ├─ open SQLite, PRAGMA journal_mode=WAL, foreign_keys=ON
  ├─ PRAGMA foreign_keys = OFF          ← #5782 defense (see below)
  │
  ├─ baselineLegacyDb()                 ← legacy ensureSchema() DB? stamp existing tables
  ├─ rebaseToBaseline()                 ← upgrading user? re-stamp squashed baseline
  ├─ migrate(db, { migrationsFolder })  ← drizzle-orm migrator runs pending SQL
  │     └─ on partial-state failure: healPartialMigrations() then retry
  ├─ repairMissingTables() + ensureAlterColumns()   ← post-migration integrity pass
  ├─ runBootDataPasses()                ← one-shot JS data passes (see below)
  │
  └─ PRAGMA foreign_keys = ON           ← restored for normal app queries
```

### The `__drizzle_migrations` table

Drizzle's standard bookkeeping table (not a custom one):

```sql
CREATE TABLE IF NOT EXISTS __drizzle_migrations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  hash       TEXT NOT NULL,             -- sha256 of the migration SQL content
  created_at NUMERIC                    -- the journal entry's `when` (folderMillis)
);
```

**Resume is by `created_at` watermark, not by hash membership.** `migrate()` reads the single row with the greatest `created_at` and runs every journal entry whose `when` (folderMillis) is greater than it; it does not dedupe by hash. So a migration is effectively "applied" when its `when` is at or below the current high-water mark. This distinction matters when a migration is regenerated with identical SQL (identical hash) but a new `when` — e.g. a branch-merge reconciliation that renumbers or re-dates it: existing DBs keep the stamp at the OLD `created_at`, and since that orphan sits below the new `when`, `migrate()` re-runs the migration and fails on "table already exists".

Legacy Vibe Tavern DBs created by `baselineLegacyDb()` have `UNIQUE(hash)`, while drizzle-orm's own table does not. Recovery stamping must therefore work with both table shapes: if a hash already exists at an old `created_at`, it **updates that row to the current journal `when`**; it inserts only a genuinely missing hash. `rebaseToBaseline()` performs this correction before migration only after its conservative gate proves that every table created by the migration already exists; `healPartialMigrations()` uses the same helper for partial-state retries. Fresh DBs and ordinary upgrades with missing tables are unchanged and still run the real migration SQL.

### Migration files at runtime

`packages/db/drizzle/` contains `0000_baseline.sql` (the squashed full schema) + `meta/` (`_journal.json` listing migrations in order, plus snapshot files). The build copies this folder into the output directory:

| Build mode | Migrations location |
|------------|-------------------|
| Production bundle | `out/services/api/drizzle/` |
| Standalone exe | `out/standalone/drizzle/` (next to exe) |
| Dev | `packages/db/drizzle/` (source tree) |

`resolveMigrationsFolder()` in `db-connection.ts` resolves the correct path for the runtime environment. No SQL files are bundled into the compiled binary — they are copied alongside it.

### Three upgrade paths

| DB state on startup | Detection | Handling |
|---------------------|-----------|----------|
| **Brand-new** (no user tables) | zero non-`__drizzle` tables | `migrate()` runs `0000_baseline.sql` end-to-end, creating the full schema |
| **Legacy pre-migration** (created by the old `ensureSchema()` approach — has user tables but no `__drizzle_migrations`) | `baselineLegacyDb()` | stamps the baseline's migrations **only for tables that already exist**; migrations creating NEW tables (e.g. lorebooks added later) are left unstamped so `migrate()` runs them for real |
| **Upgrading user** (has `__drizzle_migrations` with old pre-squash hashes) | `rebaseToBaseline()` | the squashed `0000_baseline.sql` is re-hashed and re-stamped as applied **only when every table it creates already exists** — so the squashed baseline is marked done without re-running SQL that would fail on existing tables. Migrations for missing tables stay unstamped. |

Both stampers are conservative: they only pre-stamp a migration when *all* the tables it `CREATE`s are already present. A partial or ancient DB missing tables is left unstamped so the missing schema surfaces as a loud boot error (or gets created by `migrate()`), rather than being silently skipped.

### Post-migration integrity

After `migrate()`, two passes run:
- **`repairMissingTables()`** — recreates any table that should exist but doesn't.
- **`ensureAlterColumns()`** — a pre-flight that adds columns the schema expects but a migration didn't stamp cleanly. If this itself left partial state, the `migrate()` retry path calls `healPartialMigrations()`, which splits unstamped migrations into individual statements and tolerates "already exists" / "duplicate column" errors.

---

## Boot data passes (one-shot JS migrations)

Some changes cannot be a SQL migration: they need the app's own readers, per-item decisions, or file I/O.
These run as one-shot TypeScript passes at the end of `createDb()` (`runBootDataPasses`, [`packages/db/src/boot-data-passes.ts`](../packages/db/src/boot-data-passes.ts)), after every schema pass, so all tables and columns exist.
Each pass is idempotent and crash-resumable and carries its own completion marker in the `app_data_migrations` table; a crash mid-pass just re-runs it on the next boot.

Current passes:

- **Trace chunk dedup** (`trace-chunk-migration.ts`) — rewrites legacy `prompt_traces` payload rows into the shared compressed block store, then VACUUMs.
- **Trace variant backfill** (`trace-variant-backfill.ts`) — links legacy prompt traces to the swipe that produced them.
- **Storage reconcile** (`storage-reconcile.ts`, storage unification) — copies the file-side text into the database, which from then on is the only copy of all text: each character's folder content is written over the row's content fields (the folder is what the app showed, so a folder that parses wins), `original.json` lands in `characters.st_original_json`, each named version's own document set lands in `character_versions.content_json`, and each summary's `.md` text lands verbatim in `chat_summaries.content`.
  A file that exists but does not parse never overwrites the database — its path is logged and reported, and the item counts as not reconciled.
  Completion marker `storage_reconcile_v1`; per-item progress in `storage_reconcile_progress`.
- **Retired-file move** (`storage-file-move.ts`, after the reconcile) — peeks at the `storage_reconcile_v1` marker and does nothing when the reconcile has not finished, then moves the retired text files — the character text files, whole `versions/<id>/` folders, `summaries/<id>.md`, and the persona/lorebook/script/preset mirror JSON files — into `<dataDir>/backups/pre-unification-<date>/`.
  Every move is a rename on the same volume: structure kept, media untouched, nothing deleted.
  After the moves the pass removes the `versions/` directories it emptied (owner decision 2026-12-07) — an empty directory holds nothing, so nothing can be lost; a `versions/` directory that still contains anything stays.
  Before the first move the pass writes the identity file `.vt-storage-id` (the character's storage id as one line of plain text) into every character folder it can resolve, held-back folders included — `profile.md`, which carried the folder's identity until now, is one of the files that leave.
  A file whose content never verifiably reached the database is held back in place and reported.
  Completion marker `storage_file_move_v1`; the per-install destination date is fixed in `storage_file_move_state` so a resume cannot split the backup across two folders.

The two storage passes are **gated**: they run only when the caller passes the `storageReconcile` option to `createDb` — plain data carrying the pre-store restore-point gate's approval.
The gate ([`services/api/src/server/storage-reconcile-gate.ts`](../services/api/src/server/storage-reconcile-gate.ts)) runs on every start, before any database connection exists, and writes a complete restore point — `backups/pre-unification-restore-point.vtbackup` plus a `.validated.json` marker, a full backup archive built with the backup units' own code — BEFORE the reconcile pass may write its first byte: no restore point, no migration.
A denied start is refused before the store opens — no restore point, no start (owner decision 2026-12-07): nothing is opened or changed, and the reason is on the boot log and in the recovery state; every test and script store construction without the option never runs the passes.

### Storage unification schema

The text-in-the-DB move also landed two generated migrations: `0150` added the three text columns (`characters.st_original_json`, `chat_summaries.content`, `character_versions.content_json`), and `0151` dropped the file-tracking columns — `has_file_on_disk` from six tables and `content_hash` from seven — which tracked text files the stores no longer write.
With them gone the schema carries no per-entity file bookkeeping: entity rows and the three text columns are the whole text model, and the data dir holds media (avatars, galleries, assets, generated images, audio) plus the two file-canonical stores, co-author skills (`data/coauthor/skills/`) and user themes (`data/themes/<id>.css`), which never had a database copy.
Their numbers moved twice on 2026-12-10 by the owner's ruling: the migrations of the branch where she neither plays nor runs the server follow hers.
They were generated as 0146 and 0147 while the branch `feat/data-backup-restore` was taking 0146 to 0149 for its own, renumbered to 0149 and 0150, and generated again at the merge of the two branches, after that branch's four.
The content of both is unchanged through both moves.

### Backup classification (the inventory guard)

A backup carries every table automatically — the archive is a snapshot of the database plus the data dir — but a **restore that merges** needs to know what each table *is*, and nothing in the schema says so.
That knowledge is declared by hand in one place, `services/api/src/domain/backup/`, and a test keeps the declarations equal to the real schema: [`services/api/test/backup-inventory.test.ts`](../services/api/test/backup-inventory.test.ts) reads the facts of a freshly migrated database and runs `findBackupInventoryViolations` (`backup-inventory-guard.ts`) over them.
The first case of that file must stay at zero violations, so a migration that grows the schema turns the suite red until the classification is updated.
The fix is always a declaration, never a test change.

What a schema change must bring:

| The change | What goes red | What to add |
|---|---|---|
| A new table | `unclassified-table` | Its class in `BACKUP_TABLE_CLASSES` (`backup-inventory.ts`). |
| A new table of class `content` or `traces` | `content-table-without-root` | A rule in `ROOT_ENTITIES`, or an entry in exactly one root's `owns` list (`owned-table-ambiguous` when two roots own it). |
| A new column ending in `_id` with no declared foreign key | `id-column-unresolved` | Either a reference site on the root it points at, or an entry in `NON_ENTITY_ID_COLUMNS` with the reason it holds an external id. |
| A new key-like column without the `_id` suffix — `*_ref`, `*_key`, `*_uuid`, `*_guid`, `*_uid` — or a new column bearing a declared secret column's own name (`api_key`, `password`) | `key-like-column-unresolved` | A reference site on the root it points at, an entry in `NON_ENTITY_ID_COLUMNS` with the reason, or — for a credential — its entry in `SECRET_COLUMNS` (the accepted place for that name). |
| A new declared foreign key (its column ending in `_id`) from one root's family into a `content` or `traces` table of another | `cross-family-fk-without-site` | A reference site for it on the target root. |
| A new JSON-storing column named `*_json`, on a `content` or `traces` table | `json-column-unresolved` | A `JSON_REFERENCE_SITES` entry (`backup-json-columns.ts`) when its documents hold root-entity ids, or a `JSON_NON_ENTITY_COLUMNS` reason when they do not. |
| A new JSON-storing column named without the suffix | nothing — the guard cannot see it | An entry in `JSON_COLUMN_NAME_EXCEPTIONS`, and then a verdict as above. |
| A new column that stores a credential under a name the declared secrets do not share | nothing — the guard can only see the declared names | Its entry in `SECRET_COLUMNS` (which also arms that name everywhere through the key-like rule), or the API-keys checkbox stops covering it. |
| A new data-dir folder or file that must never travel in a backup | nothing on its own | Its entry in `DATA_DIR_EXCLUSIONS` — one relative name segment (`exclusion-entry-unsafe` only rejects a malformed entry). |

The four classes decide how a table behaves in a merge: `content` is merged per root entity, `singleton` is a table where the current install always wins, `local` is install-local state that never transfers, and `traces` is the trace family behind its checkbox.
A reference site names how a column points at a root's ids — `fk` (a declared foreign key; `fk-site-not-an-fk` fires when the schema has none), `pointer` (a soft id with no foreign key) or `polymorphic` (a junction's `target_type` + `target_id` pair).
Every declaration is existence-checked too (`site-table-missing`, `site-column-missing`, `non-entity-column-missing`, `secret-column-missing`, `json-site-column-missing`, …): a column that is renamed or dropped must take its declaration with it, or the same test stays red.
The same registries feed two more consumers — the storage usage report groups its tables through `ROOT_ENTITIES`, and the list of secret columns is what a backup with API keys off nulls — so the declarations are read in one direction only, by the guard and the consumers, and never derived a second time.

---

## The #5782 foreign-key defense

drizzle-kit emits `PRAGMA foreign_keys=OFF;` at the top of every table-rebuild migration (`CREATE __new_x → INSERT…SELECT → DROP x → RENAME`) to disarm `ON DELETE CASCADE` during the rebuild. But drizzle-orm's migrator wraps each migration in `BEGIN…COMMIT`, and **SQLite ignores `PRAGMA foreign_keys` inside a transaction**. Result: the protective pragma is neutralized, FK stays ON, `DROP TABLE parent` becomes an implicit `DELETE FROM parent` which CASCADES — silently wiping every child table.

This is exactly how `lore_entries` was emptied when migration 0037 rebuilt `lorebooks`. The workaround (upstream-recommended) is in `createDb()`: flip `PRAGMA foreign_keys = OFF` on the raw handle **before** `migrate()` opens its `BEGIN`, then restore `ON` in a `finally` block for normal app queries. The `OFF` window is scoped to the migration phase only.

A characterization test pins this behavior so a drizzle-orm upgrade that changes the wrapping can't silently reintroduce the data loss.

---

## Workflow for developers

1. Modify schema in [`packages/db/src/db-schema.ts`](../packages/db/src/db-schema.ts).
2. Run `bun run db:generate` → produces `packages/db/drizzle/NNNN_name.sql` + updates `meta/_journal.json` and the snapshot.
3. Commit the SQL file + journal + snapshot.
4. Rebuild: the build script copies migrations to `out/services/api/drizzle/`.
5. On the next startup, `createDb()` applies the new migration via `migrate()` (fresh installs get everything from the baseline + the new migration; existing installs get just the new migration).

### Current rule

For all future schema changes: modify `db-schema.ts`, run `bun run db:generate`, commit the generated SQL + snapshot + journal update. **Do not edit committed migration files** — add new ones only. The squashed `0000_baseline.sql` is itself a committed migration; treat it the same way (don't hand-edit it; if the baseline ever needs regenerating, that's a deliberate squash operation, not a casual edit).

---

## Squash history

The `0000_baseline.sql` file consolidates the 43 pre-squash migrations (`0000_past_juggernaut.sql` … `0042_*`) into one full-schema snapshot. Their individual effects (lorebook enabled flag, chat summaries, prompt-order JSON, logit-bias, author's-note position, model_id on messages, etc.) are all present in the baseline's `CREATE TABLE` statements. The historical per-migration log is retained in git history; the baseline supersedes it at runtime.

Upgrading users who applied those 43 migrations carry the old hashes in `__drizzle_migrations`; `rebaseToBaseline()` re-stamps the squashed baseline against their existing tables so `migrate()` treats it as already applied.
