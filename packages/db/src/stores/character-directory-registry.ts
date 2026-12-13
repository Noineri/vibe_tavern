import type { ContentStore } from "../content-store.js";
import { STORAGE_FOLDERS } from "../file-store.js";
import { parseProfileMd } from "../vtf/profile-md.js";

/**
 * The character folder's identity file: `data/characters/<dirName>/.vt-storage-id`
 * holds the character's storage id as one line of plain text (SU-10/B).
 * Written by this registry — through the ContentStore folder-write listener,
 * on directory renames — and by the SU-8 file-move pass (profile.md, which
 * carried the folder's identity, is one of the files that leave), always
 * before a folder's first media file. A profile's `vt.storage_id` still wins
 * where both exist.
 */
export const CHARACTER_IDENTITY_FILE = ".vt-storage-id";

/**
 * Character directory registry (HUMAN_READABLE_FOLDERS).
 *
 * The filesystem-owned authority that maps an immutable `CharacterId` to its
 * CURRENT on-disk directory name under `data/characters/`. Identity lives
 * inside each directory: the canonical `profile.md`'s `vt.storage_id` where
 * the profile still exists, else the one-line identity file
 * {@link CHARACTER_IDENTITY_FILE} (SU-10/B) — stamped by the ContentStore
 * folder-write listener this registry registers (before a folder's first
 * media file), kept through renames, and written for every resolvable folder
 * by the SU-8 file move (`profile.md`, which carried the folder's identity,
 * is one of the files that leave). Identity is NOT in the DB and NOT in the
 * directory basename. The basename is presentation: it follows the character's
 * display name and may change on rename. This registry is what lets the store
 * find a character's files after a rename without storing a path in the DB.
 *
 * Scan model. {@link init} (or the first {@link resolve}) scans the IMMEDIATE
 * subdirectories of `data/characters/`, reads each directory's identity —
 * `profile.md`'s `vt.storage_id` first, the identity file as the fallback —
 * and builds `characterId → directoryName`. A directory carrying neither is
 * a legacy opaque-id folder (pre-migration): it is mapped by its own name
 * (`dirName → dirName`), preserving the pre-HRF behavior (a character with no
 * folder used its id as the folder name) until it is migrated by the HRF-5
 * script.
 *
 * Resilience. {@link resolve} verifies the mapped path still exists; if it has
 * disappeared (out-of-band rename/delete) it rescans once and rediscovers the
 * directory by its identity. A brand-new character written after `init` is
 * found the same way (rescan-on-miss). Duplicate identities across two
 * directories are a hard diagnostic ({@link DuplicateStorageIdError}) — the
 * registry never silently picks a winner. Orphan/unidentified directories are
 * never deleted; they are simply mapped by name and ignored if unused.
 *
 * Rename. {@link renameDirectory} is the cache-aware, collision-safe primitive
 * used by the HRF-4 directory lifecycle: it rejects an occupied destination,
 * delegates to `ContentStore.renameEntityFolder`, and updates the in-memory map
 * only after a successful rename.
 */
export class CharacterDirectoryRegistry {
  private readonly content: ContentStore;
  /** characterId → confirmed current ON-DISK directory name. */
  private readonly byId = new Map<string, string>();
  /** First-write names reserved by create/duplicate but not yet confirmed on disk. */
  private readonly reservations = new Map<string, string>();
  /** Non-poisoning single-process queue: every directory mutation runs sequentially. */
  private mutationTail: Promise<void> = Promise.resolve();
  private scanned = false;

  constructor(content: ContentStore) {
    this.content = content;
    // SU-10/B: every content store a registry is built on stamps a character
    // folder's identity BEFORE its first file — the listener is the one rule,
    // so persistence.ts and every other builder gets it without extra wiring.
    content.onEntityFolderWrite(async (folder, dirName) => {
      if (folder === STORAGE_FOLDERS.characters) await this.ensureIdentityMarker(dirName);
    });
  }

  /** Scan `data/characters/` and (re)build the characterId → directory map. */
  async init(): Promise<void> {
    await this.scan();
  }

  /**
   * Read a folder's identity file DIRECTLY through the file store — never
   * through readEntityTextFile, whose text cache could hold the identity of a
   * previous owner of the same folder name. Returns the trimmed storage id,
   * or null when the file is absent or blank (SU-10/B).
   */
  private async readIdentityMarker(dirName: string): Promise<string | null> {
    const path = this.content.fileStore.resolvePath(STORAGE_FOLDERS.characters, `${dirName}/${CHARACTER_IDENTITY_FILE}`);
    if (!(await this.content.fileStore.pathExists(path))) return null;
    const text = await this.content.fileStore.readText(path);
    const trimmed = text.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /**
   * Scan immediate subdirectories and build the identity map. Each folder's
   * identity is its `profile.md`'s `vt.storage_id` where the profile carries
   * one, else the `.vt-storage-id` identity file (SU-10/B). Throws
   * {@link DuplicateStorageIdError} on a duplicate identity (data corruption);
   * never throws on missing folders, missing `profile.md`, or absent
   * identity (legacy fallback).
   */
  async scan(): Promise<void> {
    // Filesystem readdir order is unspecified; stable basename ordering makes
    // duplicate diagnostics and reconciliation suffix ownership deterministic.
    const dirs = (await this.content.listSubdirs(STORAGE_FOLDERS.characters)).sort();
    const identified = new Map<string, string>(); // storage_id → dirName
    const legacyByName = new Map<string, string>(); // dirName → dirName (no storage_id)
    for (const dirName of dirs) {
      const profileText = await this.content.readEntityTextFile(STORAGE_FOLDERS.characters, dirName, "profile.md");
      // SU-10/B: the profile's vt.storage_id wins where both it and the
      // identity file exist; the identity file carries the folders whose
      // profile left (moved to backups by SU-8) or never existed.
      const storageId = (profileText ? parseProfileMd(profileText).storageId : null) ?? (await this.readIdentityMarker(dirName));
      if (storageId) {
        const existing = identified.get(storageId);
        if (existing !== undefined) {
          throw new DuplicateStorageIdError(storageId, [existing, dirName]);
        }
        identified.set(storageId, dirName);
      } else {
        // Legacy opaque-id folder (pre-migration): assume dir name == characterId.
        legacyByName.set(dirName, dirName);
      }
    }
    // Merge: identified (by storage_id) overrides legacy (by dir name) on a key
    // collision — the migrated directory is the character's current home, and a
    // stray old-name folder must not shadow it.
    this.byId.clear();
    for (const [name, dir] of legacyByName) this.byId.set(name, dir);
    for (const [id, dir] of identified) {
      this.byId.set(id, dir);
      // A successful first write materializes profile.md with storage_id; scan
      // confirms it and retires the pending reservation. Reservations for other
      // in-flight writes intentionally survive the rescan.
      this.reservations.delete(id);
    }
    this.scanned = true;
  }

  /**
   * Resolve an immutable `CharacterId` to its current on-disk directory name.
   * Returns `null` when the character has no directory on disk. Triggers ONE
   * rescan when the character was not yet mapped or its mapped path has
   * disappeared (out-of-band rename/delete), so a renamed directory is
   * rediscovered by its identity (profile `vt.storage_id` or the
   * `.vt-storage-id` file) without a server restart.
   *
   * SU-4/C: the store no longer writes profile.md, so a brand-new character's
   * mapping is its first-write reservation (create/duplicate reserve the
   * display-derived name) until the character's first media write
   * materializes the directory at that name. The reservation retires when a
   * scan identifies the folder — by the profile's `vt.storage_id` or by the
   * identity file (SU-10/B). A reservation that a restart forgot is
   * re-established by the read path ({@link ensureReservation}, called from
   * CharacterStore.getById), so a character's name keeps resolving for its
   * lifetime.
   */
  async resolve(characterId: string): Promise<string | null> {
    if (!this.scanned) await this.scan();
    const mapped = this.byId.get(characterId);
    if (mapped !== undefined) {
      // Verify the mapped path still exists (out-of-band rename/delete guard).
      if (await this.content.entityFolderExists(STORAGE_FOLDERS.characters, mapped)) return mapped;
      // Path disappeared — rescan once to rediscover by storage_id.
      await this.scan();
      return this.byId.get(characterId) ?? this.reservations.get(characterId) ?? null;
    }
    // Not mapped — rescan once (brand-new character written after init, or a
    // directory renamed out-of-band to a name this registry hasn't seen).
    await this.scan();
    const found = this.byId.get(characterId);
    if (found !== undefined) return found;
    return this.reservations.get(characterId) ?? null;
  }

  /**
   * Rename a character's directory, rejecting an occupied destination. Updates
   * the in-memory map only AFTER a successful rename. The caller (HRF-4
   * lifecycle) supplies the already-collision-resolved name; this method does
   * not derive or suffix display names. No-op when old == new.
   */
  async renameDirectory(characterId: string, newDirName: string): Promise<void> {
    await this.serializeMutation(() => this.renameDirectoryUnlocked(characterId, newDirName));
  }

  /** The mutation implementation; callers already inside the queue use this to avoid nested-queue deadlock. */
  private async renameDirectoryUnlocked(characterId: string, newDirName: string, knownOldDir?: string): Promise<void> {
    const oldDirName = knownOldDir ?? await this.resolve(characterId);
    if (oldDirName === null) {
      throw new Error(`CharacterDirectoryRegistry.renameDirectory: character '${characterId}' has no directory`);
    }
    if (oldDirName === newDirName) return; // no-op
    // SU-4/C: the store no longer writes profile.md, so a character whose
    // directory was never materialized exists only as a first-write
    // reservation — re-target the reservation (nothing on disk to rename) so
    // the future media directory follows the new display name.
    if (!(await this.content.entityFolderExists(STORAGE_FOLDERS.characters, oldDirName))) {
      this.byId.delete(characterId);
      this.reservations.set(characterId, newDirName);
      return;
    }
    // renameEntityFolder rejects an occupied destination and evicts old cache
    // entries atomically with the filesystem rename.
    await this.content.renameEntityFolder(STORAGE_FOLDERS.characters, oldDirName, newDirName);
    this.byId.set(characterId, newDirName);
    this.reservations.delete(characterId);
    // SU-10/B: the identity file rides the rename inside the folder; a folder
    // that reached this rename without one (a pre-SU-10 install shape) gets
    // it stamped under its new name.
    await this.ensureIdentityMarker(newDirName);
  }

  /**
   * Derive a collision-free directory name for a character from its display
   * name and commit it to the registry (HRF-4 directory lifecycle — used by
   * CharacterStore.create/duplicate before their first folder write).
   *
   * - Brand-new character (no directory yet): the name is reserved in-memory
   *   and returned; the caller MUST then create the folder (writeVtfFolder)
   *   under that name. A degenerate display name (no alphanumerics) falls back
   *   to the opaque characterId so no empty/invalid directory is ever created.
   * - Existing character whose derived name DIFFERS from its current directory:
   *   performs the cache-aware rename and updates the map.
   * - Derived name equals the current directory: no-op.
   *
   * The character's own current directory never counts as a collision, so a
   * rename to the same name (or a reclaim after a transient off-band change) is
   * safe. Collision suffixing is deterministic (`-2`, `-3`, …).
   */
  async ensureDirectory(characterId: string, displayName: string): Promise<string> {
    return this.serializeMutation(async () => {
      const base = sanitizeDirectoryName(displayName) || characterId;
      const resolved = await this.collisionResolve(base, characterId);
      const current = this.byId.get(characterId) ?? null;
      if (current !== null && this.sameDirectoryName(current, resolved)) return current; // existing-directory no-op
      if (current === null) {
        // Brand-new character: reserve separately from confirmed disk mappings.
        // A missing-id resolve() may rescan while the caller writes profile.md;
        // scan must not forget this in-flight collision claim.
        this.reservations.set(characterId, resolved);
        return resolved;
      }
      // Backward-compatible existing-character path; update() uses the explicit
      // write-before-rename method below so failed renames remain recoverable.
      await this.renameDirectoryUnlocked(characterId, resolved, current);
      return resolved;
    });
  }

  /**
   * Rename an EXISTING character directory for a new display name. Unlike
   * ensureDirectory's first-write reservation, this resolves the directory from
   * disk before deriving the target. SU-4/C: a directory-less character (a
   * first-write reservation only) re-targets its reservation instead — there
   * is nothing on disk to rename. For a materialized directory the rename is
   * best-effort cosmetics: a failure leaves the old directory under its old
   * name and the row carries the new one (reads stay correct; the next
   * name-change update retries).
   */
  async renameForDisplayName(characterId: string, displayName: string): Promise<string> {
    return this.serializeMutation(async () => {
      const current = await this.resolve(characterId);
      if (current === null) {
        // SU-10/B: no directory and no reservation (a restart forgot the
        // in-memory reservation of a character whose folder never
        // materialized) — reserve the collision-resolved display-derived name
        // and return it, so the character's next media write and every read
        // keep resolving instead of failing. The hard throw stays in
        // renameDirectory, whose contract is a REAL directory rename.
        const base = sanitizeDirectoryName(displayName) || characterId;
        const target = await this.collisionResolve(base, characterId);
        this.reservations.set(characterId, target);
        return target;
      }
      const base = sanitizeDirectoryName(displayName) || characterId;
      const target = await this.collisionResolve(base, characterId);
      if (this.sameDirectoryName(target, current)) return current;
      await this.renameDirectoryUnlocked(characterId, target, current);
      return target;
    });
  }

  /**
   * Reserve a display-derived directory name for a character that has
   * neither a confirmed mapping nor a reservation yet (SU-10/B). Runs inside
   * the mutation queue; a no-op when a mapping or reservation already acts as
   * the reserved name, so the caller can invoke it on every read. Purpose: a
   * character whose folder does not exist yet keeps a name for its first
   * media write even after a restart, which forgets the in-memory
   * reservations of never-materialized folders.
   */
  async ensureReservation(characterId: string, displayName: string): Promise<void> {
    if (!this.scanned) await this.scan();
    await this.serializeMutation(async () => {
      if (this.byId.has(characterId) || this.reservations.has(characterId)) return;
      const base = sanitizeDirectoryName(displayName) || characterId;
      const target = await this.collisionResolve(base, characterId);
      this.reservations.set(characterId, target);
    });
  }

  /**
   * The character id whose confirmed mapping or reservation names this
   * directory; null when none. Deliberately runs OUTSIDE the mutation queue:
   * the folder-write listener can fire while a queued mutation is in flight,
   * and a nested serializeMutation would wait on itself. Portable equality
   * (Windows folds basename case) so a differently-cased basename still finds
   * its owner.
   */
  private ownerOf(dirName: string): string | null {
    for (const [id, dir] of this.byId) {
      if (this.sameDirectoryName(dir, dirName)) return id;
    }
    for (const [id, dir] of this.reservations) {
      if (this.sameDirectoryName(dir, dirName)) return id;
    }
    return null;
  }

  /**
   * Stamp a character folder's identity file with its owner's storage id
   * (SU-10/B). Public and OUTSIDE the mutation queue — the folder-write
   * listener calls it while queued mutations may be in flight, and so does
   * the SU-8 file-move pass before its first move. Scans first when the
   * registry has not scanned yet. Writes the id plus a newline through the
   * file store DIRECTLY (atomic tmp→rename; the direct path also keeps the
   * write listener from re-entering). Returns true when the marker was
   * written; false when the file was already there or no owner is known.
   */
  async ensureIdentityMarker(dirName: string): Promise<boolean> {
    if (!this.scanned) await this.scan();
    const markerPath = this.content.fileStore.resolvePath(STORAGE_FOLDERS.characters, `${dirName}/${CHARACTER_IDENTITY_FILE}`);
    if (await this.content.fileStore.pathExists(markerPath)) return false;
    const ownerId = this.ownerOf(dirName);
    if (ownerId === null) return false;
    // The file store's atomic write creates the parent directory, so a
    // reserved-but-not-yet-materialized folder comes into existence owned,
    // before its first media file.
    await this.content.fileStore.writeText(markerPath, `${ownerId}\n`);
    return true;
  }

  /**
   * Drop every mapping for a character (SU-4/C): the store's delete calls this
   * after removing the row + folder, so a directory-less character cannot keep
   * resolving (or reserving) its name as a ghost. Harmless when the character
   * had no reservation and no directory.
   */
  forget(characterId: string): void {
    this.byId.delete(characterId);
    this.reservations.delete(characterId);
  }

  /**
   * Read-only preview of {@link renameForDisplayName}: compute the collision-
   * resolved target name for a display name WITHOUT mutating. Used by the HRF-5
   * one-shot migration's dry-run and report so it never duplicates the
   * collision-resolution internals. Returns the current directory, the target,
   * whether the display name is degenerate (falls back to the opaque id), and
   * whether a rename would actually occur.
   */
  async previewDirectoryTarget(characterId: string, displayName: string): Promise<DirectoryTargetPreview> {
    const current = await this.resolve(characterId);
    if (current === null) {
      return { characterId, current: null, target: "", degenerate: false, wouldRename: false };
    }
    const base = sanitizeDirectoryName(displayName);
    if (!base) {
      return { characterId, current, target: current, degenerate: true, wouldRename: false };
    }
    const target = await this.collisionResolve(base, characterId);
    return { characterId, current, target, degenerate: false, wouldRename: !this.sameDirectoryName(target, current) };
  }

  /**
   * Return a collision-free directory name for `base`, suffixing `-2`, `-3`, …
   * against actual on-disk directories AND in-memory reservations owned by
   * OTHER characters. The owner's own current directory never counts as a
   * collision. Does not mutate the map. (HRF-4.)
   *
   * forks: 1 — merge-file-plan.ts `collisionResolve` (services/api): the
   * merge's fresh-id rule over merge-time name sets; this method stays the
   * registry's own, over on-disk directories and reservations.
   */
  private async collisionResolve(base: string, ownerId: string): Promise<string> {
    // Windows paths are case-insensitive: an out-of-band `Andrea/` must occupy
    // the app candidate `andrea`. App-derived candidates are lowercase, but
    // actual disk entries may not be.
    const normalize = (name: string): string => name.toLowerCase();
    const taken = new Set<string>((await this.content.listSubdirs(STORAGE_FOLDERS.characters)).map(normalize));
    // The owner's own CONFIRMED directory never counts as a collision. A pending
    // reservation is not removed from actual disk occupancy: if an out-of-band
    // writer created that path after reservation, suffix rather than overwrite.
    const ownDir = this.byId.get(ownerId);
    if (ownDir !== undefined) taken.delete(normalize(ownDir));
    for (const [id, dir] of this.byId) {
      if (id !== ownerId) taken.add(normalize(dir));
    }
    for (const [id, dir] of this.reservations) {
      if (id !== ownerId) taken.add(normalize(dir));
    }
    if (!taken.has(normalize(base))) return base;
    let n = 2;
    while (taken.has(normalize(`${base}-${n}`))) n++;
    return `${base}-${n}`;
  }

  /** Serialize mutations without poisoning later work when one operation fails. */
  private serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.mutationTail.then(operation, operation);
    this.mutationTail = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Startup reconciliation (HRF-4) — RETIRED for renames by SU-4/C: the store
   * no longer writes profile.md, so a directory's profile goes stale at the
   * first post-retirement rename, and the profile-derived basename repair
   * would undo legitimate renames on every startup. Recovery for a rename
   * interrupted mid-flight is `resolve()`'s rescan-by-storage_id, which never
   * needs the basename. A pre-SU-4/C crash victim keeps a stale basename —
   * readable, and the next name-change update re-targets it. The method stays
   * for the boot caller's signature and always reports no repairs; the HRF-5
   * readable-folders migration keeps its own rename logic for profiles it has
   * verified or stamped itself.
   */
  async reconcile(): Promise<DirectoryRepair[]> {
    if (!this.scanned) await this.scan();
    return [];
  }

  /** Portable path equality: Windows is case-insensitive, so all platforms honor that stricter identity rule. */
  private sameDirectoryName(a: string, b: string): boolean {
    return a.toLowerCase() === b.toLowerCase();
  }
}

/**
 * Thrown by {@link CharacterDirectoryRegistry.scan} when two directories claim
 * the same `vt.storage_id`. This is data corruption (a manual directory copy,
 * or a half-applied migration), not a normal state: each character has exactly
 * one immutable id stamped in exactly one `profile.md`. The registry surfaces
 * the collision (both directory names) for repair rather than silently picking
 * a winner, which would silently orphan one character's files.
 */
export class DuplicateStorageIdError extends Error {
  constructor(
    readonly storageId: string,
    readonly directories: string[],
  ) {
    super(
      `Duplicate vt.storage_id '${storageId}' found in directories: ${directories.join(", ")}. ` +
        "Each character must own a unique storage id; rename or remove the duplicate directory.",
    );
    this.name = "DuplicateStorageIdError";
  }
}

/** One directory rename performed (or attempted) by {@link CharacterDirectoryRegistry.reconcile}. */
export interface DirectoryRepair {
  characterId: string;
  from: string;
  to: string;
  /** Set when the rename failed (occupied destination / filesystem error); the character stays readable and is retried next startup. */
  failed?: boolean;
  /** Diagnostic text for a failed repair. */
  error?: string;
}

/** Read-only preview of a display-name-driven rename (HRF-5 migration dry-run/report). */
export interface DirectoryTargetPreview {
  characterId: string;
  current: string | null;
  target: string;
  /** True when the display name has no alphanumerics and the directory stays as the opaque id. */
  degenerate: boolean;
  /** True if a rename would actually occur (target differs from current). */
  wouldRename: boolean;
}

/** Windows-reserved directory names that must never be used verbatim (case-insensitive, checked post-slug). */
const WINDOWS_RESERVED = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

/** Maximum directory component length — leaves headroom for a `-NN` collision suffix. */
const MAX_DIR_NAME = 60;

/**
 * Derive a filesystem-safe directory name from a character display name
 * (HUMAN_READABLE_FOLDERS). Lowercases, collapses non-alphanumeric runs to a
 * single hyphen, trims edge hyphens, caps length, and avoids Windows-reserved
 * names (CON/PRN/AUX/NUL/COMn/LPTn) by appending a hyphen. Returns "" for a
 * degenerate name (no alphanumerics); the caller (ensureDirectory) falls back
 * to the opaque characterId. This is the single derivation rule shared by the
 * create/duplicate/update lifecycle and startup reconciliation, so a tree
 * written by the lifecycle is always consistent with reconciliation.
 */
export function sanitizeDirectoryName(name: string): string {
  let s = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (s.length > MAX_DIR_NAME) s = s.slice(0, MAX_DIR_NAME).replace(/-+$/g, "");
  if (WINDOWS_RESERVED.has(s)) s += "-";
  return s;
}
