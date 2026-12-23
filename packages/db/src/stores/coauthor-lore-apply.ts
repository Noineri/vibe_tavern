/**
 * Co-Author lore draft Apply (CTX-L2, Wave 4; extracted from
 * `lorebook-store.ts` so that file stays under its arch-gate line budget —
 * COAUTHOR_LORE_FULL_SETTINGS step 3 needed it to grow, so the whole Apply
 * moved out instead). Persists a co-author lore draft bundle as entity-scoped
 * lorebooks + entries using the PREALLOCATED draft ids, IDEMPOTENTLY: this is
 * the sole persistence boundary for lore proposals — tool execution only
 * mutates the request-local draft state; nothing reaches SQLite until Apply.
 * Re-Apply (same ids) upserts the same rows rather than creating duplicates;
 * a first Apply inserts. Runs in ONE transaction so a partial failure rolls
 * back the whole graph.
 *
 * Step 3: the bundle carries EVERY settings field the lorebook API contracts
 * define; absent fields fall back to the SAME defaults the store's
 * `createLorebook` / entry insert defaults use, so a co-authored book lands
 * exactly like an API-created one.
 *
 * Field-baseline Apply (owner decision 2026-12-23): an IMPORTED node carries
 * `fieldBaselines` — the fields the co-author changed after the node was
 * imported, each with the value it had at import (derived by
 * `LoreDraftState.snapshot()`; the wire schemas declare it on
 * `CoauthorDraftLorebook`/`CoauthorDraftLoreEntry`). Apply writes ONLY those
 * fields — the other fields keep their current values, so a backup merge's or
 * a lorebook-editor's changes survive by themselves — and refuses (HTTP 422,
 * `lore_draft_conflict`) when ONE AND THE SAME field changed on both sides.
 * The refusal is read twice: `checkCoauthorLoreDraft` answers it before the
 * runtime writes anything (the character update included), and the
 * transaction re-runs the same comparison over its own reads right before its
 * first write. A node WITHOUT `fieldBaselines` — a created node, or a draft
 * from a build before this decision — is written whole, exactly as before.
 */
import { eq, inArray } from 'drizzle-orm';
import type { AppDb, DbTransaction } from '../db-connection.js';
import { lorebooks, loreEntries, lorebookLinks } from '../db-schema.js';
import { LOREBOOK_DEFAULTS, type CharacterFilterEntry } from '@vibe-tavern/domain';
import type { UpdateLoreEntryData } from './lorebook-store.js';
import {
  ENTRY_FIELD_SPEC,
  buildEntryInsert,
  buildEntryPatch,
  decodeEntryFields,
  mergeCaseFormsKeys,
} from './lore-entry-fields.js';

/**
 * The co-author lore draft bundle persisted by Apply. Structurally identical
 * to the api-contracts `CoauthorLoreBundle` — the store (packages/db) cannot
 * import api-contracts (dependency graph: db ← domain only), so the shape is
 * re-declared here and the caller passes the contract bundle verbatim (TS
 * structural typing accepts it without a forbidden import).
 *
 * `id`s are PREALLOCATED in the request-local draft engine and become the DB
 * primary keys. Since migration 0107 owners are links only: an 'entity'-scoped
 * draft book is bound to the authored character via a `lorebook_links` row
 * (CE-A1, inserted idempotently below) so the activation engine finds it.
 */
export interface CoauthorLoreDraftBundle {
  lorebooks: Array<{
    id: string;
    name: string;
    description: string;
    scopeType: 'global' | 'entity' | 'chat';
    enabled: boolean;
    /** CE-A1: activation overrides authored by the co-author. Apply falls back to `LOREBOOK_DEFAULTS` when absent. */
    scanDepth?: number;
    tokenBudget?: number;
    tokenBudgetPercent?: number | null;
    tokenBudgetCap?: number;
    recursiveScanning?: boolean;
    useGroupScoring?: boolean;
    caseSensitive?: boolean;
    matchWholeWords?: boolean;
    maxRecursionSteps?: number;
    includeNames?: boolean;
    minActivations?: number;
    minActivationsDepthMax?: number;
    overflowAlert?: boolean;
    characterStrategy?: number;
    /** CE-B1 review metadata; Apply already routes create/edit via PK upsert. */
    mode?: 'create' | 'edit';
    /** Step 4 review metadata; never persisted. */
    settingChanges?: Record<string, { oldValue: unknown; newValue: unknown }>;
    /**
     * Field-baseline Apply (owner decision 2026-12-23): for an imported (edit)
     * node — the fields the co-author changed after the import, each with the
     * value it had at import; an untouched import carries `{}`. Absent = a
     * node the co-author created: written whole, as before.
     */
    fieldBaselines?: Record<string, unknown>;
  }>;
  entries: Array<{
    id: string;
    lorebookId: string;
    title: string;
    content: string;
    keys: string[];
    secondaryKeys: string[];
    constant: boolean;
    position: string;
    depth: number;
    /** CE-A2: activation logic / match mode (LORE_LOGIC); falls back to 'and_any' when absent. */
    logic?: string;
    enabled: boolean;
    priority?: number;
    probability?: number;
    ignoreBudget?: boolean;
    role?: string;
    groupName?: string;
    groupWeight?: number;
    prioritizeInclusion?: boolean;
    useGroupScoring?: boolean | null;
    excludeRecursion?: boolean;
    preventRecursion?: boolean;
    delayUntilRecursion?: boolean;
    recursionLevel?: number;
    scanDepthOverride?: number | null;
    caseSensitive?: boolean | null;
    matchWholeWords?: boolean | null;
    caseFormsKeys?: string[];
    characterFilter?: CharacterFilterEntry[];
    characterFilterExclude?: boolean;
    matchSources?: string[];
    stickyWindow?: number;
    cooldownWindow?: number;
    minChatMessages?: number;
    /** CE-B1 review metadata; Apply already routes create/edit via PK upsert. */
    mode?: 'create' | 'edit';
    /** CE-B2: verified persisted parent absent from this proposal bundle. */
    parentMode?: 'persisted';
    /** Step 4 review metadata; never persisted. */
    settingChanges?: Record<string, { oldValue: unknown; newValue: unknown }>;
    /** See the lorebook node's `fieldBaselines` — the same field-baseline Apply contract. */
    fieldBaselines?: Record<string, unknown>;
  }>;
}

/** Strip the draft node's bookkeeping fields; the rest IS CreateLoreEntryData. */
function entryNodeToCreateData(
  e: CoauthorLoreDraftBundle['entries'][number],
): Parameters<typeof buildEntryInsert>[0] {
  const {
    id: _id,
    lorebookId: _lorebookId,
    mode: _mode,
    parentMode: _parentMode,
    settingChanges: _settingChanges,
    fieldBaselines: _fieldBaselines,
    ...data
  } = e;
  return data;
}

/** Insert values for one draft lorebook (defaults mirror `createLorebook`). */
function lorebookInsertValues(
  lb: CoauthorLoreDraftBundle['lorebooks'][number],
  now: string,
): typeof lorebooks.$inferInsert {
  return {
    id: lb.id,
    name: lb.name,
    description: lb.description,
    scopeType: lb.scopeType,
    scanDepth: lb.scanDepth ?? LOREBOOK_DEFAULTS.scanDepth,
    tokenBudget: lb.tokenBudget ?? LOREBOOK_DEFAULTS.tokenBudget,
    tokenBudgetPercent: lb.tokenBudgetPercent ?? null,
    tokenBudgetCap: lb.tokenBudgetCap ?? LOREBOOK_DEFAULTS.tokenBudgetCap,
    recursiveScanning: (lb.recursiveScanning ?? LOREBOOK_DEFAULTS.recursiveScanning) ? 1 : 0,
    useGroupScoring: (lb.useGroupScoring ?? false) ? 1 : 0,
    caseSensitive: (lb.caseSensitive ?? false) ? 1 : 0,
    matchWholeWords: (lb.matchWholeWords ?? false) ? 1 : 0,
    maxRecursionSteps: lb.maxRecursionSteps ?? 0,
    // ST's global default is on; native VT books inherit that default
    // (mirrors createLorebook — the pre-step-3 Apply hardcoded 0 here).
    includeNames: lb.includeNames === false ? 0 : 1,
    minActivations: lb.minActivations ?? 0,
    minActivationsDepthMax: lb.minActivationsDepthMax ?? 0,
    overflowAlert: lb.overflowAlert ? 1 : 0,
    characterStrategy: lb.characterStrategy ?? 1,
    sortOrder: 0,
    enabled: lb.enabled ? 1 : 0,
    chatId: null,
    extensionsJson: '{}',
    createdAt: now,
    updatedAt: now,
  };
}

/** Upsert-update set for one draft lorebook (mutable fields; preserves createdAt + id). */
function lorebookUpsertSet(
  lb: CoauthorLoreDraftBundle['lorebooks'][number],
  now: string,
): Partial<typeof lorebooks.$inferInsert> {
  const { id: _id, createdAt: _createdAt, sortOrder: _sortOrder, extensionsJson: _ext, chatId: _c, ...values } = lorebookInsertValues(lb, now);
  return { ...values, updatedAt: now };
}

/**
 * The probe node the field-set derivations below encode: the required fields
 * only, every optional field absent, so a probe value assigned onto it lands
 * in that one field alone. A derivation device, never a real node.
 */
const LOREBOOK_PROBE_NODE: CoauthorLoreDraftBundle['lorebooks'][number] = {
  id: 'probe', name: '', description: '', scopeType: 'entity', enabled: false,
};

/**
 * The lorebook fields Apply's upsert may write — DERIVED from
 * `lorebookUpsertSet` (the insert-values keys minus that function's strip
 * list, minus `updatedAt`), so the per-field decision set can never drift
 * from the whole-write set: a lorebook setting added to `lorebookInsertValues`
 * joins this set automatically. The insert-values literal writes every field
 * unconditionally, so the key set is deterministic for any probe node.
 */
const LOREBOOK_MUTABLE_FIELDS: readonly string[] = Object.keys(
  lorebookUpsertSet(LOREBOOK_PROBE_NODE, 'probe'),
).filter((field) => field !== 'updatedAt');

/**
 * The encoder's answer for one probe field set to `flag` — the value the
 * draft's `true`/`false` for that field encodes to. `Object.assign` is the
 * deliberate unchecked write here (the probe's own types cannot carry a
 * boolean in, say, `name`), so the encoder's per-field coercion alone
 * decides; no cast lies about the node's shape.
 */
function encodedBoolProbeField(field: string, flag: boolean): unknown {
  const node = { ...LOREBOOK_PROBE_NODE };
  Object.assign(node, { [field]: flag });
  return lorebookUpsertSet(node, 'probe')[field as keyof typeof lorebooks.$inferInsert];
}

/**
 * The lorebook fields the store's row mapper decodes as booleans (int 0/1) —
 * DERIVED from the encoder: a field is a boolean exactly when the encoder
 * answers 1 for its `true` and 0 for its `false` (the `? 1 : 0` coercions in
 * `lorebookInsertValues`). This replaces a hand-written list — the third
 * place that knew which lorebook columns are booleans beside the encoder and
 * `mapLorebookRow`; a lorebook setting added to the encoder joins THIS set
 * automatically, where a silently missed boolean made the comparison read the
 * stored `1` and argue with the draft's `true` — a false conflict for the
 * user. Guard-pinned in `test/coauthor-lore-apply.test.ts` (the
 * boolean-fields block).
 */
const LOREBOOK_BOOL_FIELDS: readonly string[] = LOREBOOK_MUTABLE_FIELDS.filter(
  (field) => encodedBoolProbeField(field, true) === 1 && encodedBoolProbeField(field, false) === 0,
);

/** The entry fields a draft node may carry — the spec's domains plus the two that ride outside it. */
const ENTRY_DRAFT_FIELDS: ReadonlySet<string> = new Set([
  ...Object.keys(ENTRY_FIELD_SPEC),
  // caseFormsKeys lives in the entry's metadata, lorebookId is the parent
  // reference — both are node own keys but not `CreateLoreEntryData` fields.
  'caseFormsKeys', 'lorebookId',
]);

/**
 * The ONE equality for baseline comparisons (owner decision 2026-12-23):
 * JSON equality — arrays in order, object keys unordered. A stored JSON cell
 * (`keysJson`, `characterFilterJson`, the metadata) parses into a fresh object
 * whose key order may differ from the draft's, so the comparison must not
 * depend on it; primitives compare by value.
 */
export function loreFieldValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => loreFieldValuesEqual(item, b[i]));
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  const bKeys = Object.keys(bObj);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => Object.hasOwn(bObj, key) && loreFieldValuesEqual(aObj[key], bObj[key]));
}

/** One field changed on BOTH sides — the draft's and the live row's. */
export interface CoauthorLoreConflict {
  kind: 'lorebook' | 'entry';
  id: string;
  /** The lorebook's name or the entry's title — what the refusal names. */
  title: string;
  field: string;
}

/**
 * The refusal when ONE AND THE SAME field changed on both sides (owner
 * decision 2026-12-23): nothing is applied then. Carries every conflicting
 * field; the runtime maps it to HTTP 422 with code `lore_draft_conflict`.
 */
export class CoauthorLoreConflictError extends Error {
  constructor(readonly conflicts: CoauthorLoreConflict[]) {
    super(`${conflicts.length} lore field(s) changed on both sides since the draft was written`);
    this.name = 'CoauthorLoreConflictError';
  }
}

/** One draft field's decision against the live row: write it, skip it, or refuse. */
interface FieldDecision {
  field: string;
  action: 'write' | 'skip' | 'conflict';
}

/** The per-node outcome of the baseline comparison against an EXISTING saved row. */
interface NodeFieldDecisions {
  decisions: FieldDecision[];
  /** The saved row's parsed metadata — the base for a decided `caseFormsKeys` write (entries only). */
  metadata?: Record<string, unknown> | null;
}

/** The read handle the comparison runs over — the open db or the transaction's own client. */
type LoreApplyDb = AppDb | DbTransaction;

/**
 * Read one entry's saved fields in the NODE's representation: the store's row
 * decode (`decodeEntryFields` — `decodeEntryField` over `ENTRY_FIELD_SPEC`,
 * `caseFormsKeys` from the parsed metadata, the position/filter read-side
 * post-processes). That is the exact representation the entity lookup handed
 * the draft engine at import, so a baseline and the live row compare
 * like-for-like.
 */
function readEntryLive(db: LoreApplyDb, id: string): Record<string, unknown> | null {
  const row = db.select().from(loreEntries).where(eq(loreEntries.id, id)).get();
  if (!row) return null;
  const out: Record<string, unknown> = {};
  // `lorebookId` is not a spec field (decodeEntryFields excludes it) but it IS
  // a node own key a baseline can name.
  out.lorebookId = row.lorebookId;
  for (const [key, value] of Object.entries(decodeEntryFields(row))) out[key] = value;
  return out;
}

/**
 * Read one lorebook's saved fields in the node's representation — from its row
 * with booleans decoded exactly as the store's `mapLorebookRow` does (`=== 1`).
 * Exported for the boolean-fields guard test
 * (`test/coauthor-lore-apply.test.ts`), which pins this read field by field.
 */
export function readLorebookLive(db: LoreApplyDb, id: string): Record<string, unknown> | null {
  const row = db.select().from(lorebooks).where(eq(lorebooks.id, id)).get();
  if (!row) return null;
  const out: Record<string, unknown> = {};
  for (const field of LOREBOOK_MUTABLE_FIELDS) {
    out[field] = row[field as keyof typeof lorebooks.$inferSelect];
  }
  for (const field of LOREBOOK_BOOL_FIELDS) out[field] = out[field] === 1;
  return out;
}

/**
 * Decide one node's draft fields against its live row: `live` equals `base`
 * → write the draft's value; `live` equals `draft` → write nothing (the row
 * already holds the proposal); otherwise the field is a CONFLICT. Keys outside
 * `allowedFields` (only a hand-crafted bundle can carry one; the engine emits
 * the node's own contract keys only) are ignored — never written, never a
 * conflict.
 */
function decideFieldWrites(
  fieldBaselines: Record<string, unknown>,
  node: Record<string, unknown>,
  live: Record<string, unknown>,
  allowedFields: ReadonlySet<string>,
): FieldDecision[] {
  const decisions: FieldDecision[] = [];
  for (const field of Object.keys(fieldBaselines)) {
    if (!allowedFields.has(field)) continue;
    const base = fieldBaselines[field];
    const draft = node[field];
    const liveValue = live[field];
    if (loreFieldValuesEqual(liveValue, base)) decisions.push({ field, action: 'write' });
    else if (loreFieldValuesEqual(liveValue, draft)) decisions.push({ field, action: 'skip' });
    else decisions.push({ field, action: 'conflict' });
  }
  return decisions;
}

/**
 * The baseline comparison over a db handle's own reads: every node CARRYING
 * `fieldBaselines` whose row still exists gets its field decisions (and any
 * conflicts); a node without `fieldBaselines`, and a node whose row is GONE,
 * get none — the former is written whole as before, the latter is inserted
 * whole with no conflict claimed over it.
 */
function collectLoreFieldDecisions(
  db: LoreApplyDb,
  bundle: CoauthorLoreDraftBundle,
): { conflicts: CoauthorLoreConflict[]; lorebookDecisions: Map<string, NodeFieldDecisions>; entryDecisions: Map<string, NodeFieldDecisions> } {
  const conflicts: CoauthorLoreConflict[] = [];
  const lorebookDecisions = new Map<string, NodeFieldDecisions>();
  const entryDecisions = new Map<string, NodeFieldDecisions>();
  for (const lb of bundle.lorebooks) {
    if (lb.fieldBaselines === undefined) continue;
    const live = readLorebookLive(db, lb.id);
    if (!live) continue;
    const decisions = decideFieldWrites(lb.fieldBaselines, { ...lb }, live, new Set(LOREBOOK_MUTABLE_FIELDS));
    lorebookDecisions.set(lb.id, { decisions });
    for (const d of decisions) {
      if (d.action === 'conflict') conflicts.push({ kind: 'lorebook', id: lb.id, title: lb.name, field: d.field });
    }
  }
  for (const e of bundle.entries) {
    if (e.fieldBaselines === undefined) continue;
    const live = readEntryLive(db, e.id);
    if (!live) continue;
    const decisions = decideFieldWrites(e.fieldBaselines, { ...e }, live, ENTRY_DRAFT_FIELDS);
    entryDecisions.set(e.id, { decisions, metadata: (live.metadata as Record<string, unknown> | null) ?? null });
    for (const d of decisions) {
      if (d.action === 'conflict') conflicts.push({ kind: 'entry', id: e.id, title: e.title, field: d.field });
    }
  }
  return { conflicts, lorebookDecisions, entryDecisions };
}

/**
 * The pre-apply refusal reading (owner decision 2026-12-23): read the saved
 * rows, write NOTHING, answer every field changed on both sides. The runtime
 * runs it BEFORE the character update so a refusal costs nothing at all; the
 * transaction re-runs the same comparison over its own reads right before its
 * first write (see {@link applyCoauthorLoreDraftTx}).
 */
export function checkCoauthorLoreDraft(
  db: LoreApplyDb,
  bundle: CoauthorLoreDraftBundle,
): CoauthorLoreConflict[] {
  return collectLoreFieldDecisions(db, bundle).conflicts;
}

/**
 * Validate parents, then persist the whole graph in ONE transaction.
 * CE-B2: an entry may reference a persisted parent lorebook NOT in the bundle
 * (edit_lore_entry on a persisted entry, or add_lore_entry to an existing
 * book). Accept a parent that exists in the DB in addition to one drafted in
 * this bundle; only reject a parent that is neither. Dependency validation
 * happens BEFORE the transaction so a bad bundle writes nothing.
 */
export async function applyCoauthorLoreDraftTx(
  db: AppDb,
  characterId: string,
  bundle: CoauthorLoreDraftBundle,
  now: string,
): Promise<{ lorebookIds: string[]; entryIds: string[] }> {
  const bookIds = new Set(bundle.lorebooks.map((lb) => lb.id));
  const externalParentIds = [...new Set(
    bundle.entries.map((e) => e.lorebookId).filter((id) => !bookIds.has(id)),
  )];
  const externalParentSet = externalParentIds.length
    ? new Set((await db.select({ id: lorebooks.id }).from(lorebooks).where(inArray(lorebooks.id, externalParentIds))).map((r) => r.id))
    : new Set<string>();
  for (const entry of bundle.entries) {
    if (!bookIds.has(entry.lorebookId) && !externalParentSet.has(entry.lorebookId)) {
      throw new Error(
        `applyCoauthorLoreDraft: entry '${entry.id}' references unknown parent lorebook '${entry.lorebookId}'`,
      );
    }
  }

  const lorebookIds: string[] = [];
  const entryIds: string[] = [];

  // Synchronous callback (ASYNC_TRANSACTION_AUDIT step 3): see reorderEntries
  // in lorebook-store.ts — only synchronous bun:sqlite work happens here; file
  // sync runs AFTER the transaction commits (the store method's syncFile loop).
  db.transaction((tx) => {
    // The transaction's OWN conflict reading, before its first write: the
    // runtime already refused on its pre-update reading, but a write can slip
    // in between the two readings — this one re-runs the comparison over the
    // transaction's reads so the whole transaction aborts with NOTHING
    // written, the bundle's other nodes included.
    const { conflicts, lorebookDecisions, entryDecisions } = collectLoreFieldDecisions(tx, bundle);
    if (conflicts.length > 0) throw new CoauthorLoreConflictError(conflicts);

    for (const lb of bundle.lorebooks) {
      const entityScoped = lb.scopeType === 'entity';
      const decided = lorebookDecisions.get(lb.id);
      if (decided === undefined) {
        // A node WITHOUT fieldBaselines (a created node, or a draft from a
        // build before the field-baseline decision), and an imported node whose
        // row is GONE (inserted whole — no conflict was claimed over it), are
        // written exactly as before: every mutable field.
        tx
          .insert(lorebooks)
          .values(lorebookInsertValues(lb, now))
          .onConflictDoUpdate({
            target: lorebooks.id,
            // Re-Apply updates mutable fields (incl. CE-A1 activation params) but preserves createdAt + id.
            set: lorebookUpsertSet(lb, now),
          })
          .run();
      } else {
        // Field-baseline Apply (owner decision 2026-12-23): only the decided
        // fields are written — the saved row keeps its current value for every
        // other field, so a merge's changes survive by themselves.
        const writes = decided.decisions.filter((d) => d.action === 'write');
        if (writes.length === 0) {
          // Every draft field already matches the live row: nothing is
          // written for the node — not even updatedAt.
        } else {
          const full = lorebookInsertValues(lb, now);
          const fullFields: Record<string, unknown> = { ...full };
          const set: Record<string, unknown> = { updatedAt: now };
          // Domain name == column name across the lorebook mutable set, so the
          // decided fields pick their encoded values straight out of the
          // insert values (same coercion, one encoder).
          for (const d of writes) set[d.field] = fullFields[d.field];
          tx
            .insert(lorebooks)
            .values(full)
            .onConflictDoUpdate({
              target: lorebooks.id,
              set: set as Partial<typeof lorebooks.$inferInsert>,
            })
            .run();
        }
      }
      // CE-A1: an entity-scoped lorebook is bound to its character via
      // lorebook_links (idempotent), so the co-author's book is discoverable
      // by the activation engine without the user binding it manually. Since
      // migration 0107 this link IS the owner binding (the home-FK columns are
      // gone). Non-entity scopes do not create a character link.
      if (entityScoped) {
        tx
          .insert(lorebookLinks)
          .values({ lorebookId: lb.id, targetType: 'character', targetId: characterId })
          .onConflictDoNothing()
          .run();
      }
      lorebookIds.push(lb.id);
    }
    for (const e of bundle.entries) {
      const decided = entryDecisions.get(e.id);
      if (decided === undefined) {
        // The whole-write path (a node without fieldBaselines, or whose row is
        // gone), verbatim: every DEFINED field of the node.
        const data = entryNodeToCreateData(e);
        // caseFormsKeys lives in entry metadata; the upsert-UPDATE branch must
        // merge it with the CURRENT stored metadata exactly like updateEntry
        // (buildEntryPatch alone never touches metadataJson).
        let currentMetadataJson: string | undefined;
        if (data.caseFormsKeys !== undefined) {
          const row = tx
            .select({ metadataJson: loreEntries.metadataJson })
            .from(loreEntries)
            .where(eq(loreEntries.id, e.id))
            .get();
          currentMetadataJson = row?.metadataJson;
        }
        const patch = buildEntryPatch(
          data.caseFormsKeys !== undefined
            ? {
                ...data,
                metadata: mergeCaseFormsKeys(
                  currentMetadataJson !== undefined ? JSON.parse(currentMetadataJson) as Record<string, unknown> : undefined,
                  data.caseFormsKeys,
                ),
              }
            : data,
        );
        tx
          .insert(loreEntries)
          .values({ id: e.id, lorebookId: e.lorebookId, createdAt: now, updatedAt: now, ...buildEntryInsert(data) })
          .onConflictDoUpdate({
            target: loreEntries.id,
            set: { lorebookId: e.lorebookId, updatedAt: now, ...patch },
          })
          .run();
        entryIds.push(e.id);
        continue;
      }
      const writes = decided.decisions.filter((d) => d.action === 'write');
      if (writes.length === 0) {
        // Every draft field already matches the live row: nothing is written —
        // the saved row keeps its values AND its updatedAt.
        entryIds.push(e.id);
        continue;
      }
      // Field-baseline Apply: the patch carries exactly the decided fields.
      const nodeFields: Record<string, unknown> = { ...e };
      const patchData: Record<string, unknown> = {};
      const set: Record<string, unknown> = {};
      for (const d of writes) {
        if (d.field === 'lorebookId') {
          // The parent reference is written only when it is itself a draft field.
          set.lorebookId = e.lorebookId;
          continue;
        }
        if (d.field === 'caseFormsKeys') {
          // A written caseFormsKeys goes through the existing metadata merge
          // (buildEntryPatch alone never touches metadataJson).
          patchData.metadata = mergeCaseFormsKeys(decided.metadata ?? undefined, e.caseFormsKeys);
          continue;
        }
        patchData[d.field] = nodeFields[d.field];
      }
      // Single concrete assertion at the DB boundary (the decided fields are
      // filtered through ENTRY_DRAFT_FIELDS, so every key is a spec domain or
      // the metadata carrier) — same pattern as buildEntryInsert's own cast.
      const patch = buildEntryPatch(patchData as UpdateLoreEntryData);
      tx
        .insert(loreEntries)
        .values({ id: e.id, lorebookId: e.lorebookId, createdAt: now, updatedAt: now, ...buildEntryInsert(entryNodeToCreateData(e)) })
        .onConflictDoUpdate({
          target: loreEntries.id,
          // updatedAt is stamped only because at least one field is written;
          // lorebookId only when it is itself a draft field (see above).
          set: { ...set, updatedAt: now, ...patch },
        })
        .run();
      entryIds.push(e.id);
    }
  });

  return { lorebookIds, entryIds };
}
