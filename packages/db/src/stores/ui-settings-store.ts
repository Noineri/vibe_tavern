import { eq } from 'drizzle-orm';
import { IMAGE_DESCRIPTION_MODE, MODEL_ORACLE_DEFAULTS } from '@vibe-tavern/domain';
import type {
  ImageDescriptionMode,
  ImageDescriptionSetting,
  ImageDescriptionTarget,
} from '@vibe-tavern/domain';
import { uiSettings } from '../db-schema.js';
import type { AppDb } from '../db-connection.js';
import { resolveStoreRuntime, type StoreClock, type StoreIdGenerator } from '../persistence.js';

// ─── Return type ──────────────────────────────────────────────────────────────

/**
 * Store-level UI settings — app preferences projected from a DB row.
 */
export interface UiSettings extends OracleSettings {
  id: string;
  theme: string;
  chatFontSize: number;
  uiFontSize: number;
  messageWidth: number;
  language: string;
  activePromptPresetId: string | null;
  aiAssistantProviderId: string | null;
  aiAssistantModelName: string | null;
  /** Whether chat impersonation improves a non-empty composer draft. */
  chatImpersonateEnhanceDraft: boolean;
  /** Summary-generation model binding (SUM-4/SUM-5) — the Memory tab's
   *  pinned model, persisted per context instead of ephemeral useState. */
  summaryProviderId: string | null;
  summaryModelName: string | null;
  /** Message AI editor model binding (SUM-5) — no longer shares the
   *  ai-assistant pair. */
  messageEditorProviderId: string | null;
  messageEditorModelName: string | null;
  coauthorProviderId: string | null;
  /** Null inherits the current Co-Author lore delegate. */
  coauthorLoreProviderId: string | null;
  coauthorLoreModelName: string | null;
  /** True once the user starred the repo or opted out — silences both prompts. */
  githubStarred: boolean;
  /** Monotonic count of user messages ever sent. Server-owned. */
  userMessageCount: number;
  /** Value of userMessageCount at which the star modal becomes due. */
  nextStarPromptAt: number;
  /** How many times "Later" was chosen — selects the backoff interval. */
  starPromptDeferrals: number;
  /** Experience-copilot binding (provider + model). Null/dangling → the shell
   *  falls back to the first available provider profile (the pre-fix default). */
  copilotProviderId: string | null;
  copilotModelName: string | null;
  activeServicePromptProfileId: string | null;
  /** Image prompt profiles (IF-1a) — same semantics as the service prompt
   *  pointer above, separate collection. Null/dangling → Default ("default"). */
  activeImagePromptProfileId: string | null;
  /** One-time global-variant → image-profile migration marker (IF-1a). */
  imagePromptVariantsMigrated: boolean;
  /** One-time preset→profile migration marker (SP-7) — see db-schema comment. */
  servicePromptPresetMigrated: boolean;
  /** One-time stock sampler-set seed marker (IF-7b) — see db-schema
   *  comment. */
  stockImageGenSamplerSetsSeeded: boolean;
  /** One-time fleet workflow sampler-set seed marker (IF-12a). */
  stockImageGenFleetSamplerSetsSeeded: boolean;
  /** One-time stock-row base-workflow backfill marker (IF-19b). */
  stockImageGenSetWorkflowFamiliesBackfilled: boolean;
  /** STT scenario pointers (STT_PLAN ST-1): dictation + voice-message
   *  transcription profile ids; may point at the same profile. Null → the
   *  isDefault fallback / no transcription. */
  activeDictationProfileId: string | null;
  activeVoiceMessageProfileId: string | null;
  /** Global image-description preference (NI-22): the whole atomic
   *  selection record, or null — the SQL NULL legacy sentinel. Null means
   *  old settings: the current profile's own legacy `visionModel`
   *  assignment stays in force until explicit adoption (a new install
   *  invents no model). A record with a target pair is adopted; a record
   *  with `target: null` is an explicit clear that never re-enables legacy
   *  assignments. */
  imageDescriptionSetting: ImageDescriptionSetting;
  /** Automatic start-up DB-only backups (BR-3b): the Data-section toggle
   *  (default on). The default is the plan's agent proposal — confirm at
   *  user verification. */
  autoBackupsEnabled: boolean;
  /** How many automatic backups retention keeps after each run (default 5). */
  autoBackupKeepCount: number;
  updatedAt: string;
}

// ─── Input type ───────────────────────────────────────────────────────────────

type OracleSettings = Pick<typeof uiSettings.$inferSelect, keyof typeof MODEL_ORACLE_DEFAULTS>;

export interface UiSettingsUpdate extends Partial<OracleSettings> {
  theme?: string;
  chatFontSize?: number;
  uiFontSize?: number;
  messageWidth?: number;
  language?: string;
  activePromptPresetId?: string | null;
  aiAssistantProviderId?: string | null;
  aiAssistantModelName?: string | null;
  chatImpersonateEnhanceDraft?: boolean;
  summaryProviderId?: string | null;
  summaryModelName?: string | null;
  messageEditorProviderId?: string | null;
  messageEditorModelName?: string | null;
  coauthorProviderId?: string | null;
  coauthorLoreProviderId?: string | null;
  coauthorLoreModelName?: string | null;
  githubStarred?: boolean;
  userMessageCount?: number;
  nextStarPromptAt?: number;
  starPromptDeferrals?: number;
  copilotProviderId?: string | null;
  copilotModelName?: string | null;
  activeServicePromptProfileId?: string | null;
  activeImagePromptProfileId?: string | null;
  imagePromptVariantsMigrated?: boolean;
  servicePromptPresetMigrated?: boolean;
  stockImageGenSamplerSetsSeeded?: boolean;
  stockImageGenFleetSamplerSetsSeeded?: boolean;
  stockImageGenSetWorkflowFamiliesBackfilled?: boolean;
  activeDictationProfileId?: string | null;
  activeVoiceMessageProfileId?: string | null;
  autoBackupsEnabled?: boolean;
  autoBackupKeepCount?: number;
  /** The whole atomic image-description value (NI-22). Omitted or null → the
   *  legacy NULL sentinel; a record adopts the mode and exact pair (or the
   *  explicit cleared target). */
  imageDescriptionSetting?: ImageDescriptionSetting;
}

// ─── Defaults ─────────────────────────────────────────────────────────────────

const UI_SETTINGS_DEFAULTS: Omit<UiSettings, 'updatedAt'> = {
  id: 'default',
  theme: 'dark',
  chatFontSize: 15,
  uiFontSize: 14,
  messageWidth: 700,
  language: 'en',
  activePromptPresetId: null,
  aiAssistantProviderId: null,
  aiAssistantModelName: null,
  chatImpersonateEnhanceDraft: false,
  summaryProviderId: null,
  summaryModelName: null,
  messageEditorProviderId: null,
  messageEditorModelName: null,
  coauthorProviderId: null,
  coauthorLoreProviderId: null,
  coauthorLoreModelName: null,
  githubStarred: false,
  userMessageCount: 0,
  nextStarPromptAt: 10,
  starPromptDeferrals: 0,
  copilotProviderId: null,
  copilotModelName: null,
  activeServicePromptProfileId: null,
  activeImagePromptProfileId: null,
  imagePromptVariantsMigrated: false,
  servicePromptPresetMigrated: false,
  stockImageGenSamplerSetsSeeded: false,
  stockImageGenFleetSamplerSetsSeeded: false,
  stockImageGenSetWorkflowFamiliesBackfilled: false,
  activeDictationProfileId: null,
  activeVoiceMessageProfileId: null,
  autoBackupsEnabled: true,
  autoBackupKeepCount: 5,
  // The legacy NULL sentinel: a fresh install invents no model (NI-22).
  imageDescriptionSetting: null,
  ...MODEL_ORACLE_DEFAULTS,
};

// ─── Image-description codec (NI-22) ─────────────────────────────────────────

const IMAGE_DESCRIPTION_MODE_VALUES: readonly string[] = Object.values(IMAGE_DESCRIPTION_MODE);

function isImageDescriptionMode(value: unknown): value is ImageDescriptionMode {
  return typeof value === 'string' && IMAGE_DESCRIPTION_MODE_VALUES.includes(value);
}

function isImageDescriptionTarget(value: unknown): value is ImageDescriptionTarget {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as { providerProfileId?: unknown; model?: unknown };
  return typeof record.providerProfileId === 'string' && typeof record.model === 'string';
}

/** Encode the atomic setting for its text column: SQL NULL is the legacy
 *  compatibility sentinel, a record serializes whole (never split pointers). */
function encodeImageDescriptionSetting(value: ImageDescriptionSetting): string | null {
  return value === null ? null : JSON.stringify(value);
}

/** Decode the stored column value. NI-23 validates every write upstream, so a
 *  non-NULL value that fails this shape check can only be external corruption:
 *  it degrades to the NULL legacy sentinel instead of throwing — the read path
 *  must never crash the settings load, and legacy semantics are the plan's
 *  conservative default for untrusted absence (Wave 2 rule 3). */
function decodeImageDescriptionSetting(stored: string | null): ImageDescriptionSetting {
  if (stored === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { mode, target } = parsed as { mode?: unknown; target?: unknown };
  if (!isImageDescriptionMode(mode)) return null;
  if (target === null) return { mode, target: null };
  if (!isImageDescriptionTarget(target)) return null;
  return { mode, target };
}

// ─── Automatic-backup fields (BR-3b) ─────────────────────────────────────────

/**
 * The two automatic-backup fields carry invariants their column types alone
 * cannot enforce: SQLite's type affinity would silently store a fractional
 * or non-numeric count, and drizzle's boolean mode maps ANY truthy value to
 * 1, so a wrong payload would silently corrupt both fields instead of
 * failing. Following the NI-23 rule for strict settings values: an invalid
 * value throws BEFORE anything is written, so a rejected save mutates no
 * state — not even the valid unrelated fields riding in the same partial.
 */
function assertAutoBackupFields(partial: UiSettingsUpdate): void {
  const { autoBackupsEnabled, autoBackupKeepCount } = partial;
  if (autoBackupsEnabled !== undefined && typeof autoBackupsEnabled !== 'boolean') {
    throw new Error('autoBackupsEnabled must be a boolean');
  }
  if (autoBackupKeepCount !== undefined && (!Number.isSafeInteger(autoBackupKeepCount) || autoBackupKeepCount < 1)) {
    throw new RangeError('autoBackupKeepCount must be an integer of 1 or more');
  }
}

// ─── Store ────────────────────────────────────────────────────────────────────

export class UiSettingsStore {
  private readonly db: AppDb;
  private readonly clock: StoreClock;
  private readonly idGen: StoreIdGenerator;
  private readonly listeners = new Set<(settings: UiSettings) => void>();

  /** Observe committed settings on this store instance; disposal must unsubscribe. */
  subscribe(listener: (settings: UiSettings) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private publish(settings: UiSettings): UiSettings {
    for (const listener of this.listeners) {
      try {
        listener(structuredClone(settings));
      } catch {
        // The row is already committed: an observer must never report a failed save.
        console.warn("[settings] A committed-settings observer failed.");
      }
    }
    return settings;
  }

  constructor(db: AppDb, options?: { clock?: StoreClock; idGenerator?: StoreIdGenerator }) {
    this.db = db;
    const runtime = resolveStoreRuntime(options);
    this.clock = runtime.clock;
    this.idGen = runtime.idGenerator;
  }

  // ─── Read operations ───────────────────────────────────────────────────────

  async get(): Promise<UiSettings> {
    const row = await this.db.select().from(uiSettings).where(eq(uiSettings.id, 'default')).get();
    if (!row) {
      return { ...UI_SETTINGS_DEFAULTS, updatedAt: '' };
    }
    return this.mapRow(row);
  }

  // ─── Write operations ──────────────────────────────────────────────────────

  async update(partial: UiSettingsUpdate): Promise<UiSettings> {
    assertAutoBackupFields(partial);
    const existing = await this.db.select().from(uiSettings).where(eq(uiSettings.id, 'default')).get();
    if (existing) {
      // The setting travels as its encoded whole; the plain-field spread must
      // not carry the record object into the SQL values.
      const { imageDescriptionSetting, ...plainFields } = partial;
      const values: Partial<typeof uiSettings.$inferInsert> = { ...plainFields, updatedAt: this.clock.now() };
      if (imageDescriptionSetting !== undefined) {
        values.imageDescriptionSetting = encodeImageDescriptionSetting(imageDescriptionSetting);
      }
      const [row] = await this.db.update(uiSettings).set(values).where(eq(uiSettings.id, 'default')).returning();
      return this.publish(this.mapRow(row!));
    }
    const [row] = await this.db.insert(uiSettings).values({
      id: 'default',
      theme: partial.theme ?? UI_SETTINGS_DEFAULTS.theme,
      chatFontSize: partial.chatFontSize ?? UI_SETTINGS_DEFAULTS.chatFontSize,
      uiFontSize: partial.uiFontSize ?? UI_SETTINGS_DEFAULTS.uiFontSize,
      messageWidth: partial.messageWidth ?? UI_SETTINGS_DEFAULTS.messageWidth,
      language: partial.language ?? UI_SETTINGS_DEFAULTS.language,
      activePromptPresetId: partial.activePromptPresetId ?? UI_SETTINGS_DEFAULTS.activePromptPresetId,
      aiAssistantProviderId: partial.aiAssistantProviderId ?? UI_SETTINGS_DEFAULTS.aiAssistantProviderId,
      aiAssistantModelName: partial.aiAssistantModelName ?? UI_SETTINGS_DEFAULTS.aiAssistantModelName,
      chatImpersonateEnhanceDraft: partial.chatImpersonateEnhanceDraft ?? UI_SETTINGS_DEFAULTS.chatImpersonateEnhanceDraft,
      summaryProviderId: partial.summaryProviderId ?? UI_SETTINGS_DEFAULTS.summaryProviderId,
      summaryModelName: partial.summaryModelName ?? UI_SETTINGS_DEFAULTS.summaryModelName,
      messageEditorProviderId: partial.messageEditorProviderId ?? UI_SETTINGS_DEFAULTS.messageEditorProviderId,
      messageEditorModelName: partial.messageEditorModelName ?? UI_SETTINGS_DEFAULTS.messageEditorModelName,
      coauthorProviderId: partial.coauthorProviderId ?? UI_SETTINGS_DEFAULTS.coauthorProviderId,
      coauthorLoreProviderId: partial.coauthorLoreProviderId ?? UI_SETTINGS_DEFAULTS.coauthorLoreProviderId,
      coauthorLoreModelName: partial.coauthorLoreModelName ?? UI_SETTINGS_DEFAULTS.coauthorLoreModelName,
      githubStarred: partial.githubStarred ?? UI_SETTINGS_DEFAULTS.githubStarred,
      userMessageCount: partial.userMessageCount ?? UI_SETTINGS_DEFAULTS.userMessageCount,
      nextStarPromptAt: partial.nextStarPromptAt ?? UI_SETTINGS_DEFAULTS.nextStarPromptAt,
      starPromptDeferrals: partial.starPromptDeferrals ?? UI_SETTINGS_DEFAULTS.starPromptDeferrals,
      copilotProviderId: partial.copilotProviderId ?? UI_SETTINGS_DEFAULTS.copilotProviderId,
      copilotModelName: partial.copilotModelName ?? UI_SETTINGS_DEFAULTS.copilotModelName,
      activeServicePromptProfileId: partial.activeServicePromptProfileId ?? UI_SETTINGS_DEFAULTS.activeServicePromptProfileId,
      activeImagePromptProfileId: partial.activeImagePromptProfileId ?? UI_SETTINGS_DEFAULTS.activeImagePromptProfileId,
      imagePromptVariantsMigrated: partial.imagePromptVariantsMigrated ?? UI_SETTINGS_DEFAULTS.imagePromptVariantsMigrated,
      servicePromptPresetMigrated: partial.servicePromptPresetMigrated ?? UI_SETTINGS_DEFAULTS.servicePromptPresetMigrated,
      stockImageGenSamplerSetsSeeded: partial.stockImageGenSamplerSetsSeeded ?? UI_SETTINGS_DEFAULTS.stockImageGenSamplerSetsSeeded,
      stockImageGenFleetSamplerSetsSeeded: partial.stockImageGenFleetSamplerSetsSeeded ?? UI_SETTINGS_DEFAULTS.stockImageGenFleetSamplerSetsSeeded,
      stockImageGenSetWorkflowFamiliesBackfilled: partial.stockImageGenSetWorkflowFamiliesBackfilled ?? UI_SETTINGS_DEFAULTS.stockImageGenSetWorkflowFamiliesBackfilled,
      activeDictationProfileId: partial.activeDictationProfileId ?? UI_SETTINGS_DEFAULTS.activeDictationProfileId,
      activeVoiceMessageProfileId: partial.activeVoiceMessageProfileId ?? UI_SETTINGS_DEFAULTS.activeVoiceMessageProfileId,
      autoBackupsEnabled: partial.autoBackupsEnabled ?? UI_SETTINGS_DEFAULTS.autoBackupsEnabled,
      autoBackupKeepCount: partial.autoBackupKeepCount ?? UI_SETTINGS_DEFAULTS.autoBackupKeepCount,
      imageDescriptionSetting: encodeImageDescriptionSetting(partial.imageDescriptionSetting ?? UI_SETTINGS_DEFAULTS.imageDescriptionSetting),
      modelCatalogAutoRefresh: partial.modelCatalogAutoRefresh ?? UI_SETTINGS_DEFAULTS.modelCatalogAutoRefresh,
      modelCatalogUseProxy: partial.modelCatalogUseProxy ?? UI_SETTINGS_DEFAULTS.modelCatalogUseProxy,
      reasoningEffortFallbackDirection: partial.reasoningEffortFallbackDirection ?? UI_SETTINGS_DEFAULTS.reasoningEffortFallbackDirection,
      updatedAt: this.clock.now(),
    }).returning();
    return this.publish(this.mapRow(row!));
  }

  async ensureDefaults(): Promise<UiSettings> {
    const existing = await this.db.select().from(uiSettings).where(eq(uiSettings.id, 'default')).get();
    if (existing) {
      return this.mapRow(existing);
    }

    const [row] = await this.db.insert(uiSettings).values({
      id: 'default',
      theme: UI_SETTINGS_DEFAULTS.theme,
      chatFontSize: UI_SETTINGS_DEFAULTS.chatFontSize,
      uiFontSize: UI_SETTINGS_DEFAULTS.uiFontSize,
      messageWidth: UI_SETTINGS_DEFAULTS.messageWidth,
      language: UI_SETTINGS_DEFAULTS.language,
      activePromptPresetId: UI_SETTINGS_DEFAULTS.activePromptPresetId,
      aiAssistantProviderId: UI_SETTINGS_DEFAULTS.aiAssistantProviderId,
      aiAssistantModelName: UI_SETTINGS_DEFAULTS.aiAssistantModelName,
      chatImpersonateEnhanceDraft: UI_SETTINGS_DEFAULTS.chatImpersonateEnhanceDraft,
      summaryProviderId: UI_SETTINGS_DEFAULTS.summaryProviderId,
      summaryModelName: UI_SETTINGS_DEFAULTS.summaryModelName,
      messageEditorProviderId: UI_SETTINGS_DEFAULTS.messageEditorProviderId,
      messageEditorModelName: UI_SETTINGS_DEFAULTS.messageEditorModelName,
      coauthorProviderId: UI_SETTINGS_DEFAULTS.coauthorProviderId,
      coauthorLoreProviderId: UI_SETTINGS_DEFAULTS.coauthorLoreProviderId,
      coauthorLoreModelName: UI_SETTINGS_DEFAULTS.coauthorLoreModelName,
      githubStarred: UI_SETTINGS_DEFAULTS.githubStarred,
      userMessageCount: UI_SETTINGS_DEFAULTS.userMessageCount,
      nextStarPromptAt: UI_SETTINGS_DEFAULTS.nextStarPromptAt,
      starPromptDeferrals: UI_SETTINGS_DEFAULTS.starPromptDeferrals,
      copilotProviderId: UI_SETTINGS_DEFAULTS.copilotProviderId,
      copilotModelName: UI_SETTINGS_DEFAULTS.copilotModelName,
      activeServicePromptProfileId: UI_SETTINGS_DEFAULTS.activeServicePromptProfileId,
      activeImagePromptProfileId: UI_SETTINGS_DEFAULTS.activeImagePromptProfileId,
      imagePromptVariantsMigrated: UI_SETTINGS_DEFAULTS.imagePromptVariantsMigrated,
      servicePromptPresetMigrated: UI_SETTINGS_DEFAULTS.servicePromptPresetMigrated,
      stockImageGenSamplerSetsSeeded: UI_SETTINGS_DEFAULTS.stockImageGenSamplerSetsSeeded,
      stockImageGenFleetSamplerSetsSeeded: UI_SETTINGS_DEFAULTS.stockImageGenFleetSamplerSetsSeeded,
      stockImageGenSetWorkflowFamiliesBackfilled: UI_SETTINGS_DEFAULTS.stockImageGenSetWorkflowFamiliesBackfilled,
      activeDictationProfileId: UI_SETTINGS_DEFAULTS.activeDictationProfileId,
      activeVoiceMessageProfileId: UI_SETTINGS_DEFAULTS.activeVoiceMessageProfileId,
      autoBackupsEnabled: UI_SETTINGS_DEFAULTS.autoBackupsEnabled,
      autoBackupKeepCount: UI_SETTINGS_DEFAULTS.autoBackupKeepCount,
      imageDescriptionSetting: encodeImageDescriptionSetting(UI_SETTINGS_DEFAULTS.imageDescriptionSetting),
      ...MODEL_ORACLE_DEFAULTS,
      updatedAt: this.clock.now(),
    }).returning();

    return this.mapRow(row!);
  }

  // ─── Row mapper ────────────────────────────────────────────────────────────

  private mapRow(row: typeof uiSettings.$inferSelect): UiSettings {
    return {
      id: row.id,
      theme: row.theme,
      chatFontSize: row.chatFontSize,
      uiFontSize: row.uiFontSize,
      messageWidth: row.messageWidth,
      language: row.language,
      activePromptPresetId: row.activePromptPresetId,
      aiAssistantProviderId: row.aiAssistantProviderId ?? null,
      aiAssistantModelName: row.aiAssistantModelName ?? null,
      chatImpersonateEnhanceDraft: row.chatImpersonateEnhanceDraft,
      summaryProviderId: row.summaryProviderId ?? null,
      summaryModelName: row.summaryModelName ?? null,
      messageEditorProviderId: row.messageEditorProviderId ?? null,
      messageEditorModelName: row.messageEditorModelName ?? null,
      coauthorProviderId: row.coauthorProviderId ?? null,
      coauthorLoreProviderId: row.coauthorLoreProviderId ?? null,
      coauthorLoreModelName: row.coauthorLoreModelName ?? null,
      githubStarred: row.githubStarred,
      userMessageCount: row.userMessageCount,
      nextStarPromptAt: row.nextStarPromptAt,
      starPromptDeferrals: row.starPromptDeferrals,
      copilotProviderId: row.copilotProviderId ?? null,
      copilotModelName: row.copilotModelName ?? null,
      activeServicePromptProfileId: row.activeServicePromptProfileId ?? null,
      activeImagePromptProfileId: row.activeImagePromptProfileId ?? null,
      imagePromptVariantsMigrated: row.imagePromptVariantsMigrated,
      servicePromptPresetMigrated: row.servicePromptPresetMigrated,
      stockImageGenSamplerSetsSeeded: row.stockImageGenSamplerSetsSeeded,
      stockImageGenFleetSamplerSetsSeeded: row.stockImageGenFleetSamplerSetsSeeded,
      stockImageGenSetWorkflowFamiliesBackfilled: row.stockImageGenSetWorkflowFamiliesBackfilled,
      activeDictationProfileId: row.activeDictationProfileId ?? null,
      activeVoiceMessageProfileId: row.activeVoiceMessageProfileId ?? null,
      autoBackupsEnabled: row.autoBackupsEnabled,
      autoBackupKeepCount: row.autoBackupKeepCount,
      imageDescriptionSetting: decodeImageDescriptionSetting(row.imageDescriptionSetting),
      modelCatalogAutoRefresh: row.modelCatalogAutoRefresh,
      modelCatalogUseProxy: row.modelCatalogUseProxy,
      reasoningEffortFallbackDirection: row.reasoningEffortFallbackDirection,
      updatedAt: row.updatedAt,
    };
  }
}
