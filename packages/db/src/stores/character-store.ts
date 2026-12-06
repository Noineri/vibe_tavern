import { eq, and, sql } from 'drizzle-orm';
import { characters, characterVersions } from '../db-schema.js';
import type { AppDb } from '../db-connection.js';
import { resolveStoreRuntime, type StoreClock, type StoreIdGenerator } from '../persistence.js';
import type { CharacterFolder } from './character-folder.js';
import type { CharacterDirectoryRegistry } from './character-directory-registry.js';
import { mapCharacterRow, toVtfContent } from './character-projection.js';
import { profileFromCharacter, serializeProfileMd } from '../vtf/index.js';

// ─── Input types ──────────────────────────────────────────────────────────────

export interface CreateCharacterData {
  name: string;
  description?: string;
  personalitySummary?: string | null;
  defaultScenario?: string | null;
  firstMessage?: string | null;
  mesExample?: string | null;
  mesExampleMode?: string;
  mesExampleDepth?: number;
  alternateGreetings?: string[];
  postHistoryInstructions?: string | null;
  creatorNotes?: string | null;
  characterBook?: Record<string, unknown> | null;
  depthPrompt?: string | null;
  depthPromptDepth?: number | null;
  depthPromptRole?: string | null;
  extensions?: Record<string, unknown>;
  systemPrompt?: string | null;
  tags?: string[];
  avatarAssetId?: string | null;
  avatarFullAssetId?: string | null;
  avatarCropJson?: string | null;
  avatarExt?: string | null;
  avatarFullExt?: string | null;
  avatarSourceAssetId?: string | null;
  includeGalleryInPrompt?: boolean;
  includeAvatarInPrompt?: boolean;
  avatarDescription?: string | null;
}

export type UpdateCharacterData = Partial<CreateCharacterData>;

/**
 * Store-level Character — domain Character projected from a DB row.
 * Uses plain `string` IDs (brands are applied at the API boundary).
 * Includes DB-specific fields like `slug` and `status`.
 */
export interface Character {
  id: string;
  slug: string;
  name: string;
  description: string;
  personalitySummary: string | null;
  defaultScenario: string | null;
  firstMessage: string | null;
  mesExample: string | null;
  mesExampleMode: string;
  mesExampleDepth: number;
  alternateGreetings: string[];
  postHistoryInstructions: string | null;
  creatorNotes: string | null;
  characterBook: Record<string, unknown> | null;
  depthPrompt: string | null;
  depthPromptDepth: number | null;
  depthPromptRole: string | null;
  extensions: Record<string, unknown>;
  systemPrompt: string | null;
  tags: string[];
  avatarAssetId: string | null;
  avatarFullAssetId: string | null;
  avatarCropJson: string | null;
  /** Extension of the folder-resident thumbnail (crop) avatar at {id}/avatar.{avatarExt}. Null = no folder avatar (legacy flat avatar via avatarAssetId, or none). */
  avatarExt: string | null;
  /** Extension of the folder-resident FULL (uncropped) avatar at {id}/avatar-full.{avatarFullExt}. Null = no separate full image (the thumbnail avatar is itself uncropped, or none). */
  avatarFullExt: string | null;
  /** Gallery row id the avatar was last set from (setAvatarFromGallery). Null = avatar came from a direct upload or was never set from a gallery image. */
  avatarSourceAssetId: string | null;
  // Media gallery / avatar-appearance prompt injection (MEDIA_GALLERY_BACKEND_PLAN).
  includeGalleryInPrompt: boolean;
  includeAvatarInPrompt: boolean;
  avatarDescription: string | null;
  status: 'active' | 'draft' | 'archived';
  createdAt: string;
  updatedAt: string;
}

// ─── Store ────────────────────────────────────────────────────────────────────

export class CharacterStore {
  private readonly db: AppDb;
  private readonly clock: StoreClock;
  private readonly idGen: StoreIdGenerator;
  private readonly folder: CharacterFolder | null;
  private readonly registry: CharacterDirectoryRegistry | null;

  constructor(db: AppDb, options?: { clock?: StoreClock; idGenerator?: StoreIdGenerator; folder?: CharacterFolder | null; registry?: CharacterDirectoryRegistry | null }) {
    this.db = db;
    const runtime = resolveStoreRuntime(options);
    this.clock = runtime.clock;
    this.idGen = runtime.idGenerator;
    this.folder = options?.folder ?? null;
    this.registry = options?.registry ?? null;
  }

  // ─── Read operations ───────────────────────────────────────────────────────

  async getById(id: string): Promise<Character | null> {
    const row = await this.db.select().from(characters).where(eq(characters.id, id)).get();
    if (!row) return null;
    // SU-10/B: re-establish a first-write reservation a restart forgot, so a
    // character whose folder does not exist yet keeps its display-derived
    // directory name for the first media write (and every later read). A
    // no-op when a mapping or reservation already acts as the name.
    if (this.registry) await this.registry.ensureReservation(id, row.name);
    const char = this.mapRow(row);
    const folderName = await this.resolveDirectory(id);

    // SU-4/C (STORAGE_UNIFICATION_PLAN Wave 3): the lazy CARD migration is
    // gone — character text is no longer written to the folder, and nothing
    // stamps the retired folder bookkeeping. A pre-folder-layout row's legacy
    // flat file stays an untouched orphan (copy-forward ended; nothing is
    // deleted); the row is the content, reconciled by SU-3.

    // Avatar lazy migration (B4): legacy flat avatar (avatarAssetId set,
    // avatarExt null) → copy into {id}/avatar.{ext} and persist the ext.
    // Copy-forward: the flat asset under data/assets/ is NOT deleted. If the
    // flat asset is gone, leave avatarAssetId as-is (avatar 404s, same as
    // today). Idempotent: a successful run stamps avatarExt so the next read
    // skips this block; a mid-flight crash retries safely. Independent of the
    // retired card block — runs whenever avatarExt is null and avatarAssetId set.
    if (this.folder && !row.avatarExt && row.avatarAssetId) {
      const ext = await this.folder.migrateAvatar(folderName, row.avatarAssetId);
      if (ext) {
        await this.db
          .update(characters)
          .set({ avatarExt: ext, avatarAssetId: null })
          .where(eq(characters.id, id))
          .run();
        char.avatarExt = ext;
        char.avatarAssetId = null;
      }
    }

    // Full-avatar lazy migration (AVATAR_FULL_PLAN): legacy uncropped flat
    // avatar (avatarFullAssetId set, avatarFullExt null) → copy into
    // {id}/avatar-full.{ext} and persist the ext. Same lazy/copy-forward/
    // idempotent shape as the thumbnail block above. Restores the original for
    // the large display slots (top-bar preview, editor) when only the crop was
    // migrated into avatar.{ext}. Runs independently of the thumbnail block.
    if (this.folder && !row.avatarFullExt && row.avatarFullAssetId) {
      const fullExt = await this.folder.migrateAvatarFull(folderName, row.avatarFullAssetId);
      if (fullExt) {
        await this.db
          .update(characters)
          .set({ avatarFullExt: fullExt, avatarFullAssetId: null })
          .where(eq(characters.id, id))
          .run();
        char.avatarFullExt = fullExt;
        char.avatarFullAssetId = null;
      }
    }

    return char;
  }

  // SU-4/A (STORAGE_UNIFICATION_PLAN Wave 3): the row IS the content — the VTF
  // read overlay (`applyVtfContentOverride`) is gone. SU-3's reconcile pass
  // copied every parsing folder's text into the row at the install's first
  // start, so the row holds what the overlay used to show; a folder that
  // drifts after the pass (or never parsed) is invisible here. `listAll` and
  // `search` already read the row alone and are unchanged.

  /**
   * Return the canonical `profile.md` text for a character (frontmatter + the
   * three prose H1 sections). This is the Co-Author edit target and the
   * round-trip source for Apply (CA-7): `serializeProfileMd(profileFromCharacter(char))`,
   * so the AI always sees and edits the same canonical document the Form emits.
   * Throws if the character does not exist.
   */
  async getProfileMdText(id: string): Promise<string> {
    const char = await this.getById(id);
    if (!char) throw new Error(`Character '${id}' was not found.`);
    return serializeProfileMd({ profile: profileFromCharacter(toVtfContent(char)) });
  }

  async listAll(): Promise<Character[]> {
    const rows = await this.db
      .select()
      .from(characters)
      .where(eq(characters.status, 'active'))
      .all();
    return rows.map((row) => this.mapRow(row));
  }

  /** LC-2 (LONG_CHAT_PERFORMANCE_REPORT D2): bulk light read for the sidebar
   *  chat list — id → name in ONE query, without loading full character
   *  records (the per-chat resolver.getCharacter reads were the D2 cost; the
   *  sidebar needs only the name — subtitle is constant "" on that path).
   *  Deliberately NOT filtered by status: getById (the path this replaces)
   *  resolves archived characters too, so an archived character's chats keep
   *  showing her real name. A since-deleted row simply misses → the caller's
   *  "Unknown" placeholder. */
  async listIdNameMap(): Promise<Map<string, string>> {
    const rows = await this.db
      .select({ id: characters.id, name: characters.name })
      .from(characters)
      .all();
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  async search(query: string): Promise<Character[]> {
    const rows = await this.db
      .select()
      .from(characters)
      .where(
        sql`lower(${characters.name}) LIKE lower(${'%' + query + '%'})`,
      )
      .all();
    return rows.map((row) => this.mapRow(row));
  }

  // ─── Write operations ──────────────────────────────────────────────────────

  async create(data: CreateCharacterData): Promise<Character> {
    const id = this.idGen.next('char');
    const now = this.clock.now();

    const [row] = this.db
      .transaction((tx) => {
        const inserted = tx
          .insert(characters)
          .values({
            id,
            name: data.name,
            description: data.description ?? '',
            personalitySummary: data.personalitySummary ?? null,
            defaultScenario: data.defaultScenario ?? null,
            firstMessage: data.firstMessage ?? null,
            mesExample: data.mesExample ?? null,
            mesExampleMode: data.mesExampleMode ?? 'always',
            mesExampleDepth: data.mesExampleDepth ?? 4,
            alternateGreetingsJson: JSON.stringify(data.alternateGreetings ?? []),
            postHistoryInstructions: data.postHistoryInstructions ?? null,
            creatorNotes: data.creatorNotes ?? null,
            characterBookJson: data.characterBook ? JSON.stringify(data.characterBook) : null,
            depthPrompt: data.depthPrompt ?? null,
            depthPromptDepth: data.depthPromptDepth ?? null,
            depthPromptRole: data.depthPromptRole ?? null,
            extensionsJson: JSON.stringify(data.extensions ?? {}),
            systemPrompt: data.systemPrompt ?? null,
            tagsJson: JSON.stringify(data.tags ?? []),
            avatarAssetId: data.avatarAssetId ?? null,
            avatarFullAssetId: data.avatarFullAssetId ?? null,
            avatarCropJson: data.avatarCropJson ?? null,
            avatarExt: data.avatarExt ?? null,
            avatarFullExt: data.avatarFullExt ?? null,
            avatarSourceAssetId: data.avatarSourceAssetId ?? null,
            includeGalleryInPrompt: data.includeGalleryInPrompt ?? false,
            includeAvatarInPrompt: data.includeAvatarInPrompt ?? false,
            avatarDescription: data.avatarDescription ?? null,
            status: 'active',
            createdAt: now,
            updatedAt: now,
          })
          .returning()
          .all();

        // SU-4/C invariant: the active version's content_json follows the row
        // in the SAME synchronous transaction. For a brand-new id no version
        // row can exist yet, so this updates zero rows — it runs on every
        // content write for the invariant's uniformity.
        this.syncActiveVersionContent(tx, id, this.mapRow(inserted[0]!));
        return inserted;
      });

    const char = this.mapRow(row!);

    // HRF-4: reserve a collision-safe human-readable directory name derived
    // from the display name. SU-4/C no longer writes the folder itself — the
    // reservation is what keeps media (avatars, galleries) landing at the
    // display-derived name; the first media write materializes the directory
    // there. (Async — outside the row transaction above.)
    if (this.registry) {
      await this.registry.ensureDirectory(id, data.name);
    }

    return char;
  }

  async update(id: string, data: UpdateCharacterData): Promise<Character> {
    const now = this.clock.now();

    const values: Partial<typeof characters.$inferInsert> = { updatedAt: now };

    if (data.name !== undefined) values.name = data.name;
    if (data.description !== undefined) values.description = data.description;
    if (data.personalitySummary !== undefined) values.personalitySummary = data.personalitySummary;
    if (data.defaultScenario !== undefined) values.defaultScenario = data.defaultScenario;
    if (data.firstMessage !== undefined) values.firstMessage = data.firstMessage;
    if (data.mesExample !== undefined) values.mesExample = data.mesExample;
    if (data.mesExampleMode !== undefined) values.mesExampleMode = data.mesExampleMode;
    if (data.mesExampleDepth !== undefined) values.mesExampleDepth = data.mesExampleDepth;
    if (data.alternateGreetings !== undefined) values.alternateGreetingsJson = JSON.stringify(data.alternateGreetings);
    if (data.postHistoryInstructions !== undefined) values.postHistoryInstructions = data.postHistoryInstructions;
    if (data.creatorNotes !== undefined) values.creatorNotes = data.creatorNotes;
    if (data.characterBook !== undefined) values.characterBookJson = data.characterBook ? JSON.stringify(data.characterBook) : null;
    if (data.depthPrompt !== undefined) values.depthPrompt = data.depthPrompt;
    if (data.depthPromptDepth !== undefined) values.depthPromptDepth = data.depthPromptDepth;
    if (data.depthPromptRole !== undefined) values.depthPromptRole = data.depthPromptRole;
    if (data.extensions !== undefined) values.extensionsJson = JSON.stringify(data.extensions);
    if (data.systemPrompt !== undefined) values.systemPrompt = data.systemPrompt;
    if (data.tags !== undefined) values.tagsJson = JSON.stringify(data.tags);
    if (data.avatarAssetId !== undefined) values.avatarAssetId = data.avatarAssetId;
    if (data.avatarFullAssetId !== undefined) values.avatarFullAssetId = data.avatarFullAssetId;
    if (data.avatarCropJson !== undefined) values.avatarCropJson = data.avatarCropJson;
    if (data.avatarExt !== undefined) values.avatarExt = data.avatarExt;
    if (data.avatarFullExt !== undefined) values.avatarFullExt = data.avatarFullExt;
    // Media gallery / avatar-appearance prompt-injection fields. Mirrored on
    // setMediaFields; mapped here too so the PATCH path can set them (the
    // describe endpoints write avatarDescription via setMediaFields, but the
    // toggles and manual description edits go through the PATCH path).
    if (data.includeGalleryInPrompt !== undefined) values.includeGalleryInPrompt = data.includeGalleryInPrompt;
    if (data.includeAvatarInPrompt !== undefined) values.includeAvatarInPrompt = data.includeAvatarInPrompt;
    if (data.avatarDescription !== undefined) values.avatarDescription = data.avatarDescription;

    // SU-4/C invariant: the row write and the active version's content_json
    // land in ONE synchronous transaction — a failed write (the not-found
    // throw below included) leaves both unchanged. This is the state SU-4v's
    // content_json materialization builds on.
    const [row] = this.db
      .transaction((tx) => {
        const updated = tx
          .update(characters)
          .set(values)
          .where(eq(characters.id, id))
          .returning()
          .all();
        if (updated.length === 0) {
          throw new Error(`Character '${id}' not found after update`);
        }
        this.syncActiveVersionContent(tx, id, this.mapRow(updated[0]));
        return updated;
      });

    if (!row) {
      throw new Error(`Character '${id}' not found after update`);
    }
    const updated = this.mapRow(row);

    // HRF-4: a real name change renames the directory to match the new display
    // name (no-op when the derived name matches the current directory; a
    // directory-less character only re-targets its reservation). Gated on
    // data.name so a description-only update skips the filesystem check. The
    // SU-4/C write-before-rename ordering is gone with the folder write: a
    // failed cosmetic rename leaves the old directory in place under its old
    // name and the row carries the new one — reads stay correct, and the next
    // name-change update retries.
    if (data.name !== undefined && this.registry) {
      await this.registry.renameForDisplayName(id, data.name);
    }

    return updated;
  }

  async delete(id: string): Promise<void> {
    // Resolve the directory via the registry (filesystem-backed) before the DB
    // row is removed — the registry does not read the DB, so resolving first
    // keeps the folder path available for removeAll. removeAll is a harmless
    // no-op when the directory is already gone (resolveDirectory falls back to
    // the opaque id). Legacy flat files ({id}.json / {id}.{slug}.json) are
    // intentionally left in place — copy-forward policy; harmless orphans.
    const dirName = await this.resolveDirectory(id);
    await this.db.delete(characters).where(eq(characters.id, id)).run();
    if (this.folder) {
      await this.folder.removeAll(dirName);
    }
    // SU-4/C (STORAGE_UNIFICATION_PLAN): drop the registry's mapping and any
    // first-write reservation, so a deleted character cannot ghost its
    // directory name — a fresh character with the same display name reclaims
    // it instead of being collision-suffixed away from it.
    if (this.registry) {
      this.registry.forget(id);
    }
  }

  async duplicate(id: string): Promise<Character> {
    const original = await this.db.select().from(characters).where(eq(characters.id, id)).get();
    if (!original) {
      throw new Error(`Character '${id}' not found`);
    }

    const newId = this.idGen.next('char');
    const now = this.clock.now();

    const [row] = this.db
      .transaction((tx) => {
        const inserted = tx
          .insert(characters)
          .values({
            id: newId,
            name: `${original.name} (copy)`,
            description: original.description,
            personalitySummary: original.personalitySummary,
            defaultScenario: original.defaultScenario,
            firstMessage: original.firstMessage,
            mesExample: original.mesExample,
            mesExampleMode: original.mesExampleMode,
            mesExampleDepth: original.mesExampleDepth,
            alternateGreetingsJson: original.alternateGreetingsJson,
            postHistoryInstructions: original.postHistoryInstructions,
            creatorNotes: original.creatorNotes,
            characterBookJson: original.characterBookJson,
            depthPrompt: original.depthPrompt,
            depthPromptDepth: original.depthPromptDepth,
            depthPromptRole: original.depthPromptRole,
            extensionsJson: original.extensionsJson,
            systemPrompt: original.systemPrompt,
            tagsJson: original.tagsJson,
            avatarAssetId: original.avatarAssetId,
            avatarFullAssetId: original.avatarFullAssetId,
            avatarCropJson: original.avatarCropJson,
            avatarExt: original.avatarExt,
            avatarFullExt: original.avatarFullExt,
            avatarSourceAssetId: original.avatarSourceAssetId,
            includeGalleryInPrompt: original.includeGalleryInPrompt,
            includeAvatarInPrompt: original.includeAvatarInPrompt,
            avatarDescription: original.avatarDescription,
            status: 'active',
            createdAt: now,
            updatedAt: now,
          })
          .returning()
          .all();

        // SU-4/C invariant: zero version rows exist for a brand-new id — the
        // sync runs for the invariant's uniformity (see create).
        this.syncActiveVersionContent(tx, newId, this.mapRow(inserted[0]!));
        return inserted;
      });

    const copy = this.mapRow(row!);

    // HRF-4: reserve a collision-safe human-readable directory for the copy
    // (copy.name is "<original> (copy)"). SU-4/C no longer writes the folder —
    // the reservation keeps media landing at the display-derived name.
    const dirName = this.registry ? await this.registry.ensureDirectory(newId, copy.name) : newId;

    // Copy the folder-resident avatar (if any) into the duplicate's own
    // folder — a separate file, not a shared reference. The flat
    // avatarAssetId (shared above) is the legacy fallback and is left shared
    // per the plan (avatarFullAssetId also stays shared). This write
    // materializes the copy's directory at the reserved name.
    if (this.folder && original.avatarExt) {
      await this.folder.copyAvatarFile(await this.resolveDirectory(original.id), dirName, original.avatarExt);
    }
    // Copy the folder-resident full uncropped avatar (if any), mirroring the
    // thumbnail block above. Without this, duplicating a migrated character
    // (avatarFullExt set, avatarFullAssetId already nulled by migration)
    // would silently lose the full avatar — the read-time lazy-migration
    // guard (!avatarFullExt && avatarFullAssetId) cannot self-heal it.
    if (this.folder && original.avatarFullExt) {
      await this.folder.copyAvatarFullFile(await this.resolveDirectory(original.id), dirName, original.avatarFullExt);
    }

    return copy;
  }

  /**
   * Retired with the VTF writes (SU-4/C): character text is no longer written
   * to the folder, so there is nothing left to migrate. The method stays for
   * the HRF-5 readable-folders script (its step 1 calls it) and now answers
   * with a skip — always null, no write, no stamp. A character's existing
   * profile.md and every other text file are legacy copies: reconciled into
   * the DB by SU-3, moved to backups by SU-8.
   */
  async migrateToVtf(_id: string, _opts?: { force?: boolean }): Promise<string | null> {
    return null;
  }

  /**
   * SU-4/C invariant: the active version's `content_json` follows the active
   * character row. Runs inside the SAME synchronous database transaction as
   * the row write (create / update / duplicate), so a failed write leaves row
   * and version document unchanged — the state SU-4v's content_json
   * materialization builds on. The document is the versioned content set
   * exactly (compact JSON of the VtfCharacterContent projection — the SU-3
   * reconcile format). Media/status point-updates (setFolderAvatar,
   * setMediaFields, archive) change no versioned field and do not route here.
   */
  private syncActiveVersionContent(
    tx: Parameters<Parameters<AppDb['transaction']>[0]>[0],
    characterId: string,
    char: Character,
  ): void {
    tx.update(characterVersions)
      .set({ contentJson: JSON.stringify(toVtfContent(char)) })
      .where(and(eq(characterVersions.characterId, characterId), eq(characterVersions.isActive, true)))
      .run();
  }

  // ─── Avatar ────────────────────────────────────────────────────────────────

  /**
   * Point update of the folder-resident avatar: sets `avatarExt` and clears
   * the legacy `avatarAssetId` in a single UPDATE. Does NOT rewrite
   * {id}/card.json (avatar upload must not touch the card — see C1 plan).
   * Use after writing {id}/avatar.{ext} bytes out-of-band (AssetService).
   */
  async setFolderAvatar(id: string, ext: string): Promise<void> {
    await this.db
      .update(characters)
      .set({ avatarExt: ext, avatarAssetId: null, updatedAt: this.clock.now() })
      .where(eq(characters.id, id))
      .run();
  }

  /**
   * Point update of the folder-resident FULL avatar: sets `avatarFullExt` and
   * clears the legacy `avatarFullAssetId` in a single UPDATE. Symmetric with
   * setFolderAvatar. Does NOT rewrite {id}/card.json.
   */
  async setFolderAvatarFull(id: string, ext: string): Promise<void> {
    await this.db
      .update(characters)
      .set({ avatarFullExt: ext, avatarFullAssetId: null, updatedAt: this.clock.now() })
      .where(eq(characters.id, id))
      .run();
  }

  /** D8: store the avatar crop geometry (percentages JSON from react-easy-crop).
   *  Bumps updatedAt so cache-busted avatar URLs refresh. Used by the
   *  set-avatar-from-gallery flow; null clears the remembered crop. */
  async setAvatarCropJson(id: string, json: string | null): Promise<void> {
    await this.db
      .update(characters)
      .set({ avatarCropJson: json, updatedAt: this.clock.now() })
      .where(eq(characters.id, id))
      .run();
  }

  /** D8/Bug #3: record which gallery row the current avatar was set from.
   *  Set to the source row id by setAvatarFromGallery; cleared to null by
   *  uploadCharacterAvatar. Drives salvage gating: when non-null, the current
   *  avatar's bytes already live in the gallery under this id, so the NEXT
   *  setAvatarFromGallery skips salvage (prevents gallery duplication — Bug #3).
   *  When null, the avatar is a direct upload whose bytes are NOT in the
   *  gallery, so the next gallery swap salvages it. Bumps updatedAt. */
  async setAvatarSourceAssetId(id: string, assetId: string | null): Promise<void> {
    await this.db
      .update(characters)
      .set({ avatarSourceAssetId: assetId, updatedAt: this.clock.now() })
      .where(eq(characters.id, id))
      .run();
  }

  /**
   * Point-update for media prompt-injection fields (avatar description + the
   * gallery/avatar include toggles). Does NOT rewrite {id}/card.json (unlike
   * `update`) — these are display/prompt columns, not card content. Used by
   * the vision describe endpoints (A6) and the media settings UI.
   */
  async setMediaFields(
    id: string,
    patch: {
      avatarDescription?: string | null;
      includeGalleryInPrompt?: boolean;
      includeAvatarInPrompt?: boolean;
    },
  ): Promise<void> {
    const values: Record<string, unknown> = { updatedAt: this.clock.now() };
    if (patch.avatarDescription !== undefined) values.avatarDescription = patch.avatarDescription;
    if (patch.includeGalleryInPrompt !== undefined) values.includeGalleryInPrompt = patch.includeGalleryInPrompt;
    if (patch.includeAvatarInPrompt !== undefined) values.includeAvatarInPrompt = patch.includeAvatarInPrompt;
    await this.db.update(characters).set(values).where(eq(characters.id, id)).run();
  }

  // ─── Status operations ─────────────────────────────────────────────────────

  async archive(id: string): Promise<Character> {
    const now = this.clock.now();
    const [row] = await this.db
      .update(characters)
      .set({ status: 'archived', updatedAt: now })
      .where(eq(characters.id, id))
      .returning();

    if (!row) {
      throw new Error(`Character '${id}' not found after archive`);
    }
    return this.mapRow(row);
  }

  async unarchive(id: string): Promise<Character> {
    const now = this.clock.now();
    const [row] = await this.db
      .update(characters)
      .set({ status: 'active', updatedAt: now })
      .where(eq(characters.id, id))
      .returning();

    if (!row) {
      throw new Error(`Character '${id}' not found after unarchive`);
    }
    return this.mapRow(row);
  }

  // ─── ST original card (STORAGE_UNIFICATION_PLAN SU-6/B) ───────────────────
  // The lossless ST round-trip channel: the WHOLE parsed card an import saw,
  // unknown fields included. `exportCharacter` merges it under the current row
  // (known fields win, the original carries everything it alone has). Deliberately
  // NOT part of the `Character` projection: it is import provenance, not content
  // the application shows — keeping it off mapRow keeps listAll/getById payloads
  // lean and keeps it out of the SU-4/C active-version content sync (the version
  // document carries what the user edits, not the card's original blob).

  /**
   * The parsed original card JSON, or null. Null = not an ST JSON import (VTF
   * monolith / native create) or the stored payload does not parse — the
   * lenient-reader idiom (the export then carries known fields only, exactly
   * as when the file-era original.json was absent). Populated by
   * {@link saveStOriginal} at import and, for pre-SU-6 installs, by the SU-3
   * reconcile pass from data/characters/<dir>/original.json.
   */
  async getStOriginal(id: string): Promise<Record<string, unknown> | null> {
    const row = await this.db
      .select({ stOriginalJson: characters.stOriginalJson })
      .from(characters)
      .where(eq(characters.id, id))
      .get();
    if (!row?.stOriginalJson) return null;
    try {
      return JSON.parse(row.stOriginalJson) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  /**
   * Persist the parsed original card JSON for the lossless ST round-trip.
   * Overwrites any previous payload (a re-import supersedes the stored
   * original — the file-era write behaved the same). Deliberately does NOT
   * bump updatedAt: the file-era write never touched the row, and the import
   * flow's own characters.update already carried the content edit. Throws
   * when the character does not exist.
   */
  async saveStOriginal(id: string, original: Record<string, unknown>): Promise<void> {
    const updated = await this.db
      .update(characters)
      .set({ stOriginalJson: JSON.stringify(original) })
      .where(eq(characters.id, id))
      .returning({ id: characters.id })
      .all();
    if (updated.length === 0) {
      throw new Error(`Character '${id}' not found`);
    }
  }

  // ─── System character ──────────────────────────────────────────────────────

  // ─── Directory resolution ────────────────────────────────────────────────

  /**
   * Resolve the on-disk directory name for a character via the filesystem
   * registry (HUMAN_READABLE_FOLDERS). The opaque-id fallback now serves two
   * shapes: the no-registry unit-test mode, and a character nothing has
   * reserved — a raw row no store ever created through the registry (getById
   * re-reserves every real character's name before this resolve runs). Every
   * internal `this.folder.*` call awaits this, so it is the single place that
   * turns a characterId into an on-disk directory name; `CharacterFolder` /
   * `ContentStore` stay path-ignorant and receive the resolved name as their
   * `id` arg.
   */
  private async resolveDirectory(id: string): Promise<string> {
    if (!this.registry) return id;
    return (await this.registry.resolve(id)) ?? id;
  }

  /**
   * Public async directory resolver for API-layer collaborators (asset-service,
   * character-runtime, import, scanner) that do NOT have the Character row in
   * scope (HUMAN_READABLE_FOLDERS). Delegates to the filesystem registry — the
   * async, registry-backed twin of the internal resolveDirectory. Every
   * character-folder I/O site outside the store routes through here so
   * avatars/gallery/imports follow the content into the renamed directory.
   */
  async resolveFolderName(characterId: string): Promise<string> {
    return this.resolveDirectory(characterId);
  }

  // ─── Row mapper ────────────────────────────────────────────────────────────

  private mapRow(row: typeof characters.$inferSelect): Character {
    return mapCharacterRow(row);
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// The pure Character projections (row mapper, VTF merge, the override field
// list) live in `character-projection.ts` — extracted verbatim so the file-size
// ratchet holds and the storage divergence audit can reuse the app's own
// comparison code. CharacterStore delegates to them below.
