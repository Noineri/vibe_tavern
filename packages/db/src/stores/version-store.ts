import { asc, and, eq } from 'drizzle-orm';
import { characterVersions, characters } from '../db-schema.js';
import type { AppDb } from '../db-connection.js';
import { resolveStoreRuntime, type StoreClock, type StoreIdGenerator } from '../persistence.js';
import type { CharacterFolder } from './character-folder.js';
import type { CharacterDirectoryRegistry } from './character-directory-registry.js';
import { characterRowContentValues, mapCharacterRow, mergeVtfContent, toVtfContent } from './character-projection.js';
import type { VtfCharacterContent } from '../vtf/index.js';
import { brandId, type CharacterVersion, type CharacterVersionId, type CharacterId } from '@vibe-tavern/domain';

/**
 * Version Switcher store (STORAGE_UNIFICATION_PLAN SU-4v — DB-only version documents).
 *
 * Owns the `character_versions` DB rows + the single-active invariant. Every
 * version's textual document set (the seventeen versioned content fields, as
 * compact JSON of the `VtfCharacterContent` projection — the SU-3 reconcile
 * format) lives in `character_versions.content_json`; the ACTIVE version's
 * document is what a switch materializes onto the character row, which is
 * what the application shows (`CharacterStore.getById`). No operation reads
 * or writes the character folder: the legacy `versions/{vid}/` snapshot
 * folders on an install are inert until SU-8 moves them, and
 * `CharacterStore.syncActiveVersionContent` (SU-4/C) keeps the active
 * version's document current inside every row-content transaction.
 *
 * Branching model (decided; the UX is unchanged): a character always has
 * exactly one active version. `createVersion` preserves the outgoing active
 * version's document — snapshotted FROM the character row, the only text
 * source — and flips a new version active with an identical copy of that
 * document. `setActive` is ONE synchronous transaction: outgoing document
 * snapshot + active-character materialization + flag flip. Bootstrap
 * (`ensureBaseVersion`) materializes the implicit "Base" for characters that
 * predate the feature; the API layer calls it after create and when listing
 * versions. A Base row inserted by bootstrap carries a NULL document until
 * its first row-content sync or fork fills it — while it is the active
 * version a switch to it is a no-op, so the document-less window is
 * unreachable by materialization.
 *
 * Crash window: closed. Every write a version operation makes (documents,
 * row materialization, flags) is one synchronous drizzle transaction
 * (bun:sqlite commits at the callback's synchronous prefix —
 * ASYNC_TRANSACTION_AUDIT step 5), so a failure rolls the whole operation
 * back: no document, no row value, no flag moves.
 */
export class VersionStore {
  private readonly db: AppDb;
  private readonly clock: StoreClock;
  private readonly idGen: StoreIdGenerator;
  private readonly registry: CharacterDirectoryRegistry | null;

  constructor(
    db: AppDb,
    options: {
      clock?: StoreClock;
      idGenerator?: StoreIdGenerator;
      /**
       * Accepted for construction compatibility with pre-SU-4v fixtures; the
       * store performs no filesystem I/O and never touches the folder.
       */
      folder?: CharacterFolder | null;
      registry?: CharacterDirectoryRegistry | null;
    },
  ) {
    this.db = db;
    const runtime = resolveStoreRuntime(options);
    this.clock = runtime.clock;
    this.idGen = runtime.idGenerator;
    this.registry = options.registry ?? null;
  }

  private mapRow(row: typeof characterVersions.$inferSelect): CharacterVersion {
    return {
      id: brandId<CharacterVersionId>(row.id),
      characterId: brandId<CharacterId>(row.characterId),
      title: row.title,
      isActive: row.isActive,
      createdAt: row.createdAt,
    };
  }

  /** List all versions for a character in creation order (for ordinal labeling v1, v2…). */
  async listVersions(characterId: string): Promise<CharacterVersion[]> {
    const rows = await this.db
      .select()
      .from(characterVersions)
      .where(eq(characterVersions.characterId, characterId))
      .orderBy(asc(characterVersions.createdAt), asc(characterVersions.id))
      .all();
    return rows.map((row) => this.mapRow(row));
  }

  async getVersion(versionId: string): Promise<CharacterVersion | null> {
    const row = await this.db
      .select()
      .from(characterVersions)
      .where(eq(characterVersions.id, versionId))
      .get();
    return row ? this.mapRow(row) : null;
  }

  async getActiveVersion(characterId: string): Promise<CharacterVersion | null> {
    const row = await this.db
      .select()
      .from(characterVersions)
      .where(and(eq(characterVersions.characterId, characterId), eq(characterVersions.isActive, true)))
      .get();
    return row ? this.mapRow(row) : null;
  }

  /**
   * Materialize the implicit "Base" active version for a character that has
   * none. The character row IS the base content; the inserted row carries no
   * document yet (see the class doc for why that window is safe). Idempotent:
   * returns the existing active version if one already exists. If versions
   * exist but none is active (defensive — out-of-band flag corruption), the
   * current row content is adopted as the first version's document and that
   * version is activated: the display is unchanged and the active-document
   * invariant is restored.
   */
  async ensureBaseVersion(characterId: string, title = 'Base'): Promise<CharacterVersion> {
    const active = await this.getActiveVersion(characterId);
    if (active) return active;
    const rows = await this.listVersions(characterId);
    if (rows.length > 0) {
      const first = rows[0];
      const row = await this.db.select().from(characters).where(eq(characters.id, characterId)).get();
      const documentJson = row ? JSON.stringify(toVtfContent(mapCharacterRow(row))) : null;
      // Synchronous callback (ASYNC_TRANSACTION_AUDIT step 5): the document is
      // computed before the transaction, so the callback never awaits and a
      // failure rolls the adoption and both flag writes back whole.
      this.db.transaction((tx) => {
        if (documentJson !== null) {
          tx.update(characterVersions).set({ contentJson: documentJson }).where(eq(characterVersions.id, first.id)).run();
        }
        tx
          .update(characterVersions)
          .set({ isActive: false })
          .where(eq(characterVersions.characterId, characterId))
          .run();
        tx
          .update(characterVersions)
          .set({ isActive: true })
          .where(eq(characterVersions.id, first.id))
          .run();
      });
      return this.getVersion(first.id) as Promise<CharacterVersion>;
    }
    const id = this.idGen.next('charver');
    const now = this.clock.now();
    await this.db
      .insert(characterVersions)
      .values({ id, characterId, title, isActive: true, createdAt: now })
      .run();
    return {
      id: brandId<CharacterVersionId>(id),
      characterId: brandId<CharacterId>(characterId),
      title,
      isActive: true,
      createdAt: now,
    };
  }

  /**
   * Branch: fork the current content into a new active version. The outgoing
   * active version's document is preserved FROM THE CHARACTER ROW (the
   * database is the only text source; the SU-4/C invariant means it already
   * matches, and this explicit write also repairs the bootstrap NULL window),
   * and the new version becomes active with an identical copy of that
   * document — the row is unchanged at fork time, editable thereafter.
   * Bootstraps the implicit Base first if needed.
   */
  async createVersion(characterId: string, title: string): Promise<CharacterVersion> {
    const current = await this.ensureBaseVersion(characterId);
    const row = await this.db.select().from(characters).where(eq(characters.id, characterId)).get();
    if (!row) throw new Error(`Character '${characterId}' not found`);
    const documentJson = JSON.stringify(toVtfContent(mapCharacterRow(row)));
    const id = this.idGen.next('charver');
    const now = this.clock.now();
    // Synchronous callback (ASYNC_TRANSACTION_AUDIT step 5): the document and
    // id are computed before the transaction, so the callback never awaits and
    // a failure on the insert rolls the flag clear and the outgoing snapshot
    // back too — the prior active version and its document survive.
    this.db.transaction((tx) => {
      tx
        .update(characterVersions)
        .set({ isActive: false })
        .where(eq(characterVersions.characterId, characterId))
        .run();
      tx
        .update(characterVersions)
        .set({ contentJson: documentJson })
        .where(eq(characterVersions.id, current.id))
        .run();
      tx
        .insert(characterVersions)
        .values({ id, characterId, title, isActive: true, createdAt: now, contentJson: documentJson })
        .run();
    });
    return {
      id: brandId<CharacterVersionId>(id),
      characterId: brandId<CharacterId>(characterId),
      title,
      isActive: true,
      createdAt: now,
    };
  }

  /**
   * Switch the active version: ONE synchronous transaction writes the
   * outgoing active version's document (snapshotted from the character row),
   * the target version's document materialized onto the active character row
   * (the seventeen content fields the read overlay used to override — the
   * same fields `CharacterStore.syncActiveVersionContent` keeps aligned), and
   * the active-flag flip. No folder swap, no text-file read. No-op if target
   * is already active.
   *
   * A target whose document is NULL (a version the SU-3 reconcile pass could
   * not read — reported there, its files kept until SU-8) still activates,
   * and no text moves: the row keeps the outgoing content — exactly what the
   * folder-era switch showed for a missing snapshot. The same tolerance
   * applies when the character row is already gone (deleted mid-switch; the
   * version rows themselves are cascade-deleted, so the flag updates hit zero
   * rows). Neither tolerance substitutes the active text into the
   * document-less version.
   *
   * A document may carry a different character display name; after the
   * transaction, the registry applies that canonical name as a cosmetic
   * directory rename. Rename happens last so its failure never rolls back or
   * hides the successfully activated content.
   */
  async setActive(characterId: string, versionId: string): Promise<CharacterVersion> {
    const targetRow = await this.db
      .select()
      .from(characterVersions)
      .where(eq(characterVersions.id, versionId))
      .get();
    if (!targetRow) throw new Error(`Version '${versionId}' not found`);
    const target = this.mapRow(targetRow);
    if (target.characterId !== brandId<CharacterId>(characterId)) {
      throw new Error(`Version '${versionId}' does not belong to character '${characterId}'`);
    }
    const current = await this.getActiveVersion(characterId);
    if (current && current.id === target.id) return target;

    // Everything the transaction writes is computed before it (synchronous
    // callback — ASYNC_TRANSACTION_AUDIT step 5), so a failure rolls the
    // whole switch back: no document, no row value, no flag moves.
    const row = await this.db.select().from(characters).where(eq(characters.id, characterId)).get();
    const outgoingDocumentJson = row ? JSON.stringify(toVtfContent(mapCharacterRow(row))) : null;
    // A malformed document cannot happen through the store's own writes (all
    // writers JSON.stringify); a hand-corrupted one throws here — BEFORE any
    // write — rather than silently materializing garbage.
    const targetDocument: VtfCharacterContent | null =
      targetRow.contentJson === null ? null : JSON.parse(targetRow.contentJson);
    const materializedValues =
      row && targetDocument
        ? characterRowContentValues(mergeVtfContent(mapCharacterRow(row), targetDocument))
        : null;

    this.db.transaction((tx) => {
      if (current && outgoingDocumentJson !== null) {
        tx
          .update(characterVersions)
          .set({ contentJson: outgoingDocumentJson })
          .where(eq(characterVersions.id, current.id))
          .run();
      }
      if (materializedValues !== null) {
        tx.update(characters).set(materializedValues).where(eq(characters.id, characterId)).run();
      }
      tx
        .update(characterVersions)
        .set({ isActive: false })
        .where(eq(characterVersions.characterId, characterId))
        .run();
      tx
        .update(characterVersions)
        .set({ isActive: true })
        .where(eq(characterVersions.id, versionId))
        .run();
    });

    if (targetDocument && this.registry) {
      await this.registry.renameForDisplayName(characterId, targetDocument.name);
    }
    return target;
  }

  /** Rename a version's title. Content is untouched. Returns null if not found. */
  async renameVersion(versionId: string, title: string): Promise<CharacterVersion | null> {
    const existing = await this.getVersion(versionId);
    if (!existing) return null;
    await this.db
      .update(characterVersions)
      .set({ title })
      .where(eq(characterVersions.id, versionId))
      .run();
    return this.getVersion(versionId);
  }

  /**
   * Delete a non-active version: removes the DB row. Refuses (throws) if the
   * version is active. Idempotent for missing versions. The version's legacy
   * `versions/{vid}/` snapshot folder on disk is intentionally left in place
   * — nothing reads it anymore, no user file is deleted, and SU-8 moves the
   * retired text files.
   */
  async deleteVersion(_characterId: string, versionId: string): Promise<void> {
    const version = await this.getVersion(versionId);
    if (!version) return;
    if (version.isActive) {
      throw new Error('Cannot delete the active version');
    }
    await this.db.delete(characterVersions).where(eq(characterVersions.id, versionId)).run();
  }
}
