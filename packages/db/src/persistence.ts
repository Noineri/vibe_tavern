import { createDb, type AppDb, type CreateDbRunOptions } from './db-connection.js';
import { AgentPlanStore } from './stores/agent-plan-store.js';
import { StoryDeckStore } from './stores/story-deck-store.js';
import { AgentReviewRoundStore } from './stores/agent-review-round-store.js';
import { ChatGenerationJobStore } from './stores/chat-generation-job-store.js';
import { AgentKindSettingsStore } from './stores/agent-kind-settings-store.js';
import { ChatAgentSettingsStore } from './stores/chat-agent-settings-store.js';
import { AgentProfileModelStore } from './stores/agent-profile-model-store.js';
import { ContentStore } from './content-store.js';
import { createFileStore } from './file-store.js';
import { OpenRouterCacheObservationStore } from './stores/openrouter-cache-store.js';
import { backfillStoryPlanEnabled } from './stores/story-plan-backfill.js';
import { CharacterStore, CharacterFolder, CharacterDirectoryRegistry, PersonaStore, ProviderStore, ProxyStore, SkillOrderStore, ChatStore, ChatSummaryStore, PresetStore, UiSettingsStore, LorebookStore, ScriptStore, RegexStore, CharacterAssetStore, MessageStore, PromptTraceStore, VersionStore, CoauthorModuleStore, CoauthorConnectionSettingsStore, CopilotProfileStore, SamplerSetStore, ImageGenSamplerSetStore, ImageGenPromptCapStore, ImageGenListingSnapshotStore, SttListingSnapshotStore, TtsListingSnapshotStore, ImagePromptVariantStore, ImagePromptProfileStore, FormatTemplateStore, AiInstructionTemplateStore, DiceRollStore, ExperienceStore, ExperienceResourceStore, ExperienceCopilotStore, QuotaStore, TtsStore, SttStore, ImageGenStore } from './stores/index.js';

export interface StoreContainer {
  db: AppDb;
  content: ContentStore;
  characterDirectory: CharacterDirectoryRegistry;
  characters: CharacterStore;
  versions: VersionStore;
  personas: PersonaStore;
  providers: ProviderStore;
  proxies: ProxyStore;
  /** Stored catalog order per skill library (ML-7) — skills live on disk, so
   *  their order is this dedicated table, not a column on entity rows. */
  skillOrders: SkillOrderStore;
  chats: ChatStore;
  messages: MessageStore;
  traces: PromptTraceStore;
  chatSummaries: ChatSummaryStore;
  presets: PresetStore;
  uiSettings: UiSettingsStore;
  agentKindSettings: AgentKindSettingsStore;
  chatAgentSettings: ChatAgentSettingsStore;
  /** Per-(kind, profile) own-model rows (DIRECTOR_MODE_PLAN DR-2/M1) — a row
   *  exists only while a profile's own model is set. */
  agentProfileModels: AgentProfileModelStore;
  lorebooks: LorebookStore;
  scripts: ScriptStore;
  regex: RegexStore;
  tts: TtsStore;
  stt: SttStore;
  imageGen: ImageGenStore;
  characterAssets: CharacterAssetStore;
  coauthorModules: CoauthorModuleStore;
  coauthorSettings: CoauthorConnectionSettingsStore;
  copilotProfiles: CopilotProfileStore;
  samplerSets: SamplerSetStore;
  imageGenSamplerSets: ImageGenSamplerSetStore;
  imageGenPromptCaps: ImageGenPromptCapStore;
  imageGenListingSnapshots: ImageGenListingSnapshotStore;
  sttListingSnapshots: SttListingSnapshotStore;
  ttsListingSnapshots: TtsListingSnapshotStore;
  imagePromptVariants: ImagePromptVariantStore;
  imagePromptProfiles: ImagePromptProfileStore;
  formatTemplates: FormatTemplateStore;
  aiInstructionTemplates: AiInstructionTemplateStore;
  diceRolls: DiceRollStore;
  experiences: ExperienceStore;
  experienceResources: ExperienceResourceStore;
  experienceCopilot: ExperienceCopilotStore;
  agentPlans: AgentPlanStore;
  /** The one story deck per (chat, branch) pair (DK-3). */
  storyDecks: StoryDeckStore;
  agentReviewRounds: AgentReviewRoundStore;
  chatGenerationJobs: ChatGenerationJobStore;
  quota: QuotaStore;
  /** The implicit-cache report's step-3 persistence: comparable-pair
   *  observations, the latest settled observation per branch, and the
   *  fingerprints' HMAC secret. */
  openRouterCache: OpenRouterCacheObservationStore;
}

export async function createStoreContainer(dbPath: string, dataDir?: string, options?: CreateDbRunOptions): Promise<StoreContainer> {
  // The options ride straight into createDb — the only one that matters here
  // is the storage-reconcile gate decision (see BootDataPassesOptions): the
  // caller has already taken the restore point before this container opens.
  const db = await createDb(dbPath, undefined, options);
  const fileStore = createFileStore(dataDir);
  const content = new ContentStore({ fileStore });
  const characterFolder = new CharacterFolder(content);
  // The registry scans data/characters/ once at startup, reading each
  // profile.md's vt.storage_id to build characterId → directory. It is the
  // sole directory locator: CharacterStore and VersionStore resolve every
  // character-folder I/O through it (HRF-3d); no DB column represents a
  // character directory name (the transitional folder_name column was removed
  // in HRF-6).
  const characterDirectory = new CharacterDirectoryRegistry(content);
  await characterDirectory.init();
  // reconcile() is retired (STORAGE_UNIFICATION_PLAN SU-4/C1): a directory is
  // found by its vt.storage_id, never by its basename, so a name left stale by
  // an interrupted rename is left alone rather than renamed back. The call
  // stays as the registry's boot-time boundary and answers an empty list.
  const directoryRepairs = await characterDirectory.reconcile();
  for (const repair of directoryRepairs) {
    if (repair.failed) {
      console.warn(
        `[character-directory] reconciliation failed for ${repair.characterId}: ` +
        `${repair.from} → ${repair.to}: ${repair.error ?? 'unknown filesystem error'}`,
      );
    }
  }
  const chats = new ChatStore(db);
  await chats.migrateGreetingVariants();
  await backfillStoryPlanEnabled(db);
  const characters = new CharacterStore(db, { folder: characterFolder, registry: characterDirectory });
  const uiSettings = new UiSettingsStore(db);

  return {
    db,
    content,
    characterDirectory,
    characters,
    // SU-4v: version text lives in character_versions.content_json — the
    // version store does no character-folder I/O (the registry remains for
    // the switch's cosmetic directory rename).
    versions: new VersionStore(db, { registry: characterDirectory }),
    personas: new PersonaStore(db, { content }),
    providers: new ProviderStore(db),
    proxies: new ProxyStore(db),
    skillOrders: new SkillOrderStore(db),
    chats,
    messages: new MessageStore(db),
    traces: new PromptTraceStore(db),
    chatSummaries: new ChatSummaryStore(db),
    presets: new PresetStore(db, { content }),
    uiSettings,
    agentKindSettings: new AgentKindSettingsStore(db, { uiSettings }),
    chatAgentSettings: new ChatAgentSettingsStore(db),
    agentProfileModels: new AgentProfileModelStore(db),
    lorebooks: new LorebookStore(db, { content }),
    scripts: new ScriptStore(db, { content }),
    regex: new RegexStore(db),
    tts: new TtsStore(db),
    stt: new SttStore(db),
    imageGen: new ImageGenStore(db),
    characterAssets: new CharacterAssetStore(db),
    coauthorModules: new CoauthorModuleStore(db),
    coauthorSettings: new CoauthorConnectionSettingsStore(db),
    copilotProfiles: new CopilotProfileStore(db),
    samplerSets: new SamplerSetStore(db),
    imageGenSamplerSets: new ImageGenSamplerSetStore(db),
    imageGenPromptCaps: new ImageGenPromptCapStore(db),
    imageGenListingSnapshots: new ImageGenListingSnapshotStore(db),
    sttListingSnapshots: new SttListingSnapshotStore(db),
    ttsListingSnapshots: new TtsListingSnapshotStore(db),
    imagePromptVariants: new ImagePromptVariantStore(db),
    imagePromptProfiles: new ImagePromptProfileStore(db),
    formatTemplates: new FormatTemplateStore(db),
    aiInstructionTemplates: new AiInstructionTemplateStore(db),
    diceRolls: new DiceRollStore(db),
    experiences: new ExperienceStore(db),
    experienceResources: new ExperienceResourceStore(db),
    experienceCopilot: new ExperienceCopilotStore(db),
    agentPlans: new AgentPlanStore(db),
    storyDecks: new StoryDeckStore(db),
    agentReviewRounds: new AgentReviewRoundStore(db),
    chatGenerationJobs: new ChatGenerationJobStore(db),
    quota: new QuotaStore(db),
    openRouterCache: new OpenRouterCacheObservationStore(db),
  };
}

export interface StoreClock {
  now(): string;
}

export interface StoreIdGenerator {
  next(prefix: string): string;
}

export interface StoreRuntimeOptions {
  clock?: StoreClock;
  idGenerator?: StoreIdGenerator;
}

export class SystemStoreClock implements StoreClock {
  now(): string {
    return new Date().toISOString();
  }
}

export class IncrementingStoreIdGenerator implements StoreIdGenerator {
  private readonly counters = new Map<string, number>();
  private readonly sessionSeed = crypto.randomUUID().replace(/-/g, "").slice(0, 12);

  next(prefix: string): string {
    const nextValue = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, nextValue);
    return `${prefix}_${this.sessionSeed}_${String(nextValue).padStart(4, "0")}`;
  }
}

export function resolveStoreRuntime(
  options: StoreRuntimeOptions = {},
): Required<StoreRuntimeOptions> {
  return {
    clock: options.clock ?? new SystemStoreClock(),
    idGenerator: options.idGenerator ?? new IncrementingStoreIdGenerator(),
  };
}
