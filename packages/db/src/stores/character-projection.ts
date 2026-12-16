/**
 * Character pure projections — the two functions behind the store's read path,
 * extracted verbatim from `character-store.ts` (the file-size ratchet required
 * a module split; the extraction is behavior-identical and the store tests
 * prove it at their existing baselines).
 *
 * Consumers:
 *   - `CharacterStore` (mapRow / applyVtfContentOverride / folder serialization
 *     delegate here);
 *   - the SU-1 storage divergence audit, which must compare «what the app
 *     shows» against «what the row holds» through the app's OWN code, never a
 *     second derivation;
 *   - the SU-3 reconcile pass, which reuses the same projections and the same
 *     content-equality semantics.
 *
 * This module is PURE: no I/O, no store instance, no clock. The `Character`
 * shape stays in `character-store.ts` (type-only import — erased at runtime,
 * so there is no real import cycle).
 */

import type { Character } from './character-store.js';
import { getTableColumns } from 'drizzle-orm';
import { characters } from '../db-schema.js';
import { canonicalJsonString } from '../file-store.js';
import type { VtfCharacterContent } from '../vtf/index.js';

/**
 * The content fields the VTF read overlay overrides on a {@link Character} —
 * exactly the keys of {@link VtfCharacterContent}. This is the comparison
 * domain of the storage divergence audit: on these fields `getById` shows the
 * folder's parse; on everything else the DB row stands.
 */
export const VTF_CONTENT_OVERRIDE_FIELDS = [
  'name',
  'description',
  'personalitySummary',
  'defaultScenario',
  'firstMessage',
  'mesExample',
  'mesExampleMode',
  'mesExampleDepth',
  'alternateGreetings',
  'postHistoryInstructions',
  'creatorNotes',
  'depthPrompt',
  'depthPromptDepth',
  'depthPromptRole',
  'systemPrompt',
  'tags',
  'extensions',
] as const;

export type VtfContentOverrideField = (typeof VTF_CONTENT_OVERRIDE_FIELDS)[number];

const characterColumns = getTableColumns(characters);
const jsonProperties = { alternateGreetings: 'alternateGreetingsJson', tags: 'tagsJson', extensions: 'extensionsJson' } as const;

/** SQLite column names for comparisons against raw snapshots. */
export const characterVersionSqlColumns = VTF_CONTENT_OVERRIDE_FIELDS.map((field) => {
  const property = field === 'alternateGreetings' || field === 'tags' || field === 'extensions' ? jsonProperties[field] : field;
  return characterColumns[property].name;
});

/** Use the store's document projection even when the row comes from an attached database. */
export function characterVersionDocumentFromSql(row: Readonly<Record<string, unknown>>): string {
  const raw = Object.fromEntries(Object.entries(characterColumns).map(([field, column]) => [field, row[column.name]]));
  return canonicalJsonString(toVtfContent(mapCharacterRow(raw as typeof characters.$inferSelect)));
}

/** Compile-time exactness: the field list must cover exactly the VtfCharacterContent keys — never more, never fewer. `true` when it does; `never` (a type error at every use) when it drifts. */
type FieldsMatchVtfKeys = [VtfContentOverrideField] extends [keyof VtfCharacterContent]
  ? [keyof VtfCharacterContent] extends [VtfContentOverrideField]
    ? true
    : never
  : never;
export type VtfContentOverrideFieldsExact = FieldsMatchVtfKeys;

/** Derive the URL-ish slug from a display name (`characters.slug` is computed, never stored). */
function deriveSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Project a `characters` DB row onto the store-level {@link Character} — the
 * row side of every read ({@link CharacterStore.getById}, listAll, search, …).
 */
export function mapCharacterRow(row: typeof characters.$inferSelect): Character {
  return {
    id: row.id,
    slug: deriveSlug(row.name),
    name: row.name,
    description: row.description,
    personalitySummary: row.personalitySummary,
    defaultScenario: row.defaultScenario,
    firstMessage: row.firstMessage,
    mesExample: row.mesExample,
    mesExampleMode: row.mesExampleMode,
    mesExampleDepth: row.mesExampleDepth,
    alternateGreetings: JSON.parse(row.alternateGreetingsJson),
    postHistoryInstructions: row.postHistoryInstructions,
    creatorNotes: row.creatorNotes,
    characterBook: row.characterBookJson ? JSON.parse(row.characterBookJson) : null,
    depthPrompt: row.depthPrompt,
    depthPromptDepth: row.depthPromptDepth,
    depthPromptRole: row.depthPromptRole,
    extensions: JSON.parse(row.extensionsJson),
    systemPrompt: row.systemPrompt,
    tags: JSON.parse(row.tagsJson),
    avatarAssetId: row.avatarAssetId,
    avatarFullAssetId: row.avatarFullAssetId,
    avatarCropJson: row.avatarCropJson ?? null,
    avatarExt: row.avatarExt ?? null,
    avatarFullExt: row.avatarFullExt ?? null,
    avatarSourceAssetId: row.avatarSourceAssetId ?? null,
    includeGalleryInPrompt: row.includeGalleryInPrompt,
    includeAvatarInPrompt: row.includeAvatarInPrompt,
    avatarDescription: row.avatarDescription ?? null,
    status: row.status as Character['status'],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Override the content fields of a DB-row character with VTF-parsed content (sourced from {@link CharacterFolder}.readVtfOverride). Media/avatar/status/timestamps are preserved. */
export function mergeVtfContent(base: Character, vtf: VtfCharacterContent): Character {
  return {
    ...base,
    name: vtf.name,
    description: vtf.description,
    personalitySummary: vtf.personalitySummary,
    defaultScenario: vtf.defaultScenario,
    firstMessage: vtf.firstMessage,
    mesExample: vtf.mesExample,
    mesExampleMode: vtf.mesExampleMode,
    mesExampleDepth: vtf.mesExampleDepth,
    alternateGreetings: vtf.alternateGreetings,
    postHistoryInstructions: vtf.postHistoryInstructions,
    creatorNotes: vtf.creatorNotes,
    depthPrompt: vtf.depthPrompt,
    depthPromptDepth: vtf.depthPromptDepth,
    depthPromptRole: vtf.depthPromptRole,
    systemPrompt: vtf.systemPrompt,
    tags: vtf.tags,
    extensions: vtf.extensions,
  };
}

/** Project a {@link Character} onto the VTF content subset for folder serialization. Moved verbatim from `CharacterStore.toVtfContent` (the SU-3 reconcile pass needs the same projection for version documents). */
export function toVtfContent(char: Character): VtfCharacterContent {
  return {
    name: char.name,
    description: char.description,
    personalitySummary: char.personalitySummary,
    defaultScenario: char.defaultScenario,
    firstMessage: char.firstMessage ?? '',
    mesExample: char.mesExample,
    mesExampleMode: char.mesExampleMode,
    mesExampleDepth: char.mesExampleDepth,
    alternateGreetings: char.alternateGreetings,
    postHistoryInstructions: char.postHistoryInstructions,
    creatorNotes: char.creatorNotes,
    depthPrompt: char.depthPrompt,
    depthPromptDepth: char.depthPromptDepth,
    depthPromptRole: char.depthPromptRole,
    systemPrompt: char.systemPrompt,
    tags: char.tags,
    extensions: char.extensions,
  };
}

/**
 * The row-column values for a CONTENT-field write over exactly the seventeen
 * `VTF_CONTENT_OVERRIDE_FIELDS` — the one projection for pushing a version
 * document (a {@link VtfCharacterContent} merged into the current row) into the
 * `characters` row. Consumers: the version switch's active-character
 * materialization (`VersionStore.setActive` — SU-4/A transitional: the document
 * comes from the restored root folder; SU-4v re-sources it from
 * `character_versions.content_json`) and the SU-3 reconcile pass, whose raw-SQL
 * `updateCharacterContent` statement writes the same seventeen columns (to be
 * converged on this helper). Media, status, timestamps and the folder hash/flag
 * stamps are deliberately absent — a content materialization is not a user edit
 * and does not churn `updatedAt` (the read overlay never touched the row either).
 */
export function characterRowContentValues(merged: Character): Partial<typeof characters.$inferInsert> {
  return {
    name: merged.name,
    description: merged.description,
    personalitySummary: merged.personalitySummary,
    defaultScenario: merged.defaultScenario,
    firstMessage: merged.firstMessage,
    mesExample: merged.mesExample,
    mesExampleMode: merged.mesExampleMode,
    mesExampleDepth: merged.mesExampleDepth,
    alternateGreetingsJson: JSON.stringify(merged.alternateGreetings),
    postHistoryInstructions: merged.postHistoryInstructions,
    creatorNotes: merged.creatorNotes,
    depthPrompt: merged.depthPrompt,
    depthPromptDepth: merged.depthPromptDepth,
    depthPromptRole: merged.depthPromptRole,
    systemPrompt: merged.systemPrompt,
    tagsJson: JSON.stringify(merged.tags),
    extensionsJson: JSON.stringify(merged.extensions),
  };
}

/**
 * `equal` on a field means the same content. The app's own write paths leave '' in a
 * row for an unused text field, while the VTF reader answers null for an absent
 * section or key — both are «nothing here», not a divergence (on the owner's data,
 * 2026-12-04, 30 of 71 characters differed on that alone). Nothing else is
 * normalized: an empty side against text on the other stays a divergence.
 * Moved verbatim from the SU-1 audit — the reconcile pass needs the same rule.
 */
export function sameFieldContent(rowValue: unknown, shownValue: unknown): boolean {
  const empty = (value: unknown) => value === null || value === undefined || value === '';
  return (empty(rowValue) && empty(shownValue)) || canonicalJsonString(rowValue) === canonicalJsonString(shownValue);
}

/** True when the app shows the same values the row holds, over exactly the fields the VTF overlay overrides. Consumed by the SU-1 audit and the SU-3 reconcile pass (its «nothing to write» decision). */
export function vtfContentMatchesRow(base: Character, shown: Character): boolean {
  for (const field of VTF_CONTENT_OVERRIDE_FIELDS) {
    if (!sameFieldContent(base[field], shown[field])) return false;
  }
  return true;
}

/** `degenerate` per the plan: the reader returned content whose name AND first message are both empty after trim. Moved verbatim from the SU-1 audit — the reconcile pass reports the same class. */
export function isDegenerateContent(content: Pick<VtfCharacterContent, 'name' | 'firstMessage'>): boolean {
  return content.name.trim() === '' && content.firstMessage.trim() === '';
}
