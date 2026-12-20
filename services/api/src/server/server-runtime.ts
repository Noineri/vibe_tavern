import { mkdir } from "node:fs/promises";
import { Hono } from "hono";
import { brandId, EventBus, type ChatId } from "@vibe-tavern/domain";
import { setTokenCountFn, setSeparatorSideFn } from "@vibe-tavern/prompt-pipeline";
import { OpenRouterRequestStore, ProviderOAuthStore, TokenCountStore } from "@vibe-tavern/db";
import {
	countTokens,
	warmupTokenizers,
	setPersistentTokenCountStore,
	resolveTokenizerId,
	separatorSide,
} from "../infrastructure/ai/tokenizer-service.js";
import { AssetService } from "../domain/asset/asset-service.js";
import { createChatSummaryFeature } from "../domain/chat/chat-summary-feature.js";
import { createChatEventsFeature } from "../domain/chat/chat-events-feature.js";
import { ChatSummaryService } from "../domain/chat/chat-summary-service.js";
import { ObjectiveService } from "../domain/insights/objective-service.js";
import { StoryPlanSync } from "../domain/director/story-plan-sync.js";
import { SceneTrackerService } from "../domain/insights/tracker-service.js";
import { createInsightsFeature, composeForwardStateWait } from "../domain/insights/insights-feature.js";
import { LiveChatOrchestrator } from "../domain/chat/live-chat-orchestrator.js";
import { OpenRouterCacheObservationCollector } from "../domain/chat/openrouter-cache-observation-collector.js";
import { OpenRouterCacheObservationLearner } from "../domain/chat/openrouter-cache-observation-learner.js";
import { OpenRouterMetering } from "../domain/chat/openrouter-metering.js";
import { createOpenRouterCacheWarmService } from "../domain/chat/openrouter-cache-warm-factory.js";
import { RegexHookService } from "../domain/regex/regex-hook-service.js";
import { FeatureRegistry } from "../shared/feature-registry.js";
import { MobileAccessService } from "../domain/mobile-access/mobile-access-service.js";
import { resolveTlsConfig } from "../domain/mobile-access/mobile-auth.js";
import { PromptPresetService } from "../domain/prompt/prompt-preset-service.js";
import { OpenRouterEndpointsMirror } from "../domain/providers/openrouter-endpoints-mirror.js";
import { withRequestLifetime } from "../infrastructure/ai/openrouter-flex-retry.js";
import { setOpenRouterEndpointsMirror } from "../domain/providers/openrouter-endpoints-lookup.js";
import { ProviderOrchestrator } from "../domain/providers/provider-orchestrator.js";
import { createProviderProfileService } from "../domain/providers/provider-profile-service.js";
import { ModelOracleService } from "../domain/providers/model-oracle-service.js";
import { replaceModelOracleRuntime } from "../domain/providers/model-oracle-runtime.js";
import {
	setProviderFetchFactory,
	createProviderFetchFactory,
} from "../domain/providers/provider-fetch-factory.js";
import { createProxyService } from "../domain/providers/proxy-service.js";
import { QuotaService } from "../domain/quota/quota-service.js";
import { createQuotaFeature } from "../domain/quota/quota-feature.js";
import { createAgentRunEventsFeature } from "../domain/agent/agent-run-events-feature.js";
import { RuntimeApiAdapter } from "../api/adapters/runtime-api-adapter.js";
import { createProviderOAuthAdapter } from "../api/adapters/provider-oauth-adapter.js";
import { readSiwcHeadlessPort, startSiwcHeadlessRuntime } from "../domain/providers/siwc/helper-headless-runtime.js";
import { ModelOracleAdapter } from "../api/adapters/model-oracle-adapter.js";
import { createModelOracleFeature } from "../api/routes/model-oracle.js";
import { SessionRuntime } from "../runtime/session/session-runtime.js";
import { createAiAssistantFeature } from "../domain/ai-assistant/ai-assistant-feature.js";
import { createRuntimeStore, resolveRuntimeStorePaths } from "../runtime/session/session-runtime-store.js";
// agent-kind registration (AS-2a): experience registers itself at startup;
// the script kind (AS-7) registers beside it — prompt/dice threads resolve;
// the sidechat kind (SC-4a) is the first chat-owned kind — sidechat threads
// resolve by the kind stored on their thread row.
import "../domain/agent/kinds/experience-kind.js";
import "../domain/agent/kinds/script-kind.js";
import "../domain/agent/kinds/sidechat-ooc-kind.js";
import { createAgentSkillLibraries } from "./agent-skill-libraries.js";
import { DiceService } from "../domain/dice/dice-service.js";
import { ExperienceResourceService } from "../domain/interactive/experience-resource-service.js";
import { ExperienceService } from "../domain/interactive/experience-service.js";
import { ExperienceChatterService } from "../domain/interactive/experience-chatter-service.js";
import { ExperienceReplayService } from "../domain/interactive/experience-replay-service.js";
import { ExperienceContextService } from "../domain/interactive/experience-context-service.js";
import { ExperienceModelEffectService } from "../domain/interactive/experience-model-effect-service.js";
import { ExperienceTimerEffectService } from "../domain/interactive/experience-timer-effect-service.js";
import { ExperienceTimerScheduler } from "../domain/interactive/experience-timer-scheduler.js";
import { generateStructuredActionChoice } from "../domain/interactive/experience-model-effect-structured.js";
import { scheduleAvatarThumbnailBackfill } from "../domain/asset/avatar-thumbnail-backfill.js";
import { scheduleTokenCountBackfill } from "../infrastructure/ai/token-count-backfill.js";
import type { RandomSource } from "@vibe-tavern/domain";
import { configureLogDir } from "../shared/send-debug-log.js";
import { createApp } from "./app-factory.js";
import { addRuntimeTeardown, runRuntimeTeardowns, setRuntimeShutdownHook } from "./runtime-shutdown.js";
import { createLoadingHandler, loadAlegreyaFont } from "./loading-placeholder.js";
import { logProdStartBanner, openBrowserOrPrintMessage } from "./server-launch.js";
import type { RecoveryActions } from "./recovery-app.js";
import { closeAllSocksBridges } from "../domain/providers/socks-bridge.js";
import { serveErrorResponse } from "./serve-error.js";
import { resolveFrontendSource, resolveStaticDirRoutes } from "./static-frontend.js";
import { compactTraceStorageOnce, startTraceStorageConversion } from "./trace-storage-maintenance.js";
// Boot-maintenance passes — extracted at BR-3b (see startup-maintenance.ts).
import { scheduleAutomaticStartupBackup, scheduleBootChunkSweep, scheduleRestoreLeftoverSweep, scheduleStagingSweep, swapPendingRestoreBeforeStore } from "./startup-maintenance.js";
import { ensureStorageReconcileRestorePoint } from "./storage-reconcile-gate.js";
import { StartupRefusedError, type StartupProgress, type StartupProgressEvent } from "./startup-failure.js";
import { runtimeRecoveryActions, startRecoveryMode } from "./recovery-mode.js";
import { applyPendingRestore } from "./pending-restore.js";
import { runAutomaticBackup } from "../domain/backup/auto-backup-service.js";
import { sweepRestoreExtractionLeftovers, sweepStagedUploads } from "../domain/backup/upload-staging.js";
import { readLiveRestoreMarker } from "../domain/backup/pending-restore-marker-live.js";
import { getCurrentVersion } from "./updater.js";
// Port pre-check cluster — extracted when TC-6's wiring pushed this file over
// the 800-line arch-gate cap (extraction, never compression — see server-port.ts).
import { ensurePortAvailable } from "./server-port.js";
// The signal-driven graceful shutdown — extracted at SU-11/B3 (the retry
// wiring pushed the file over the cap; same remedy, see server-shutdown.ts).
import { registerShutdownSignalHandlers } from "./server-shutdown.js";

export { apiNotReadyResponse } from "./loading-placeholder.js";
export { serveErrorResponse } from "./serve-error.js";
// Re-exported from recovery-app.ts / startup-failure.ts / recovery-mode.ts
// (SU-11/A): the web dev server builds the same recovery state in-process;
// importers keep their path (the BR-4 precedent above).
export { createRecoveryApp } from "./recovery-app.js";
export type { RecoveryActions } from "./recovery-app.js";
// The file-only migration-journal reader, the application-journal fallback
// reader (SU-12/A1) and the store-paths seam, for the dev server's recovery
// actions (SU-11/B2) — same readers, same derivation.
export { readApplicationMigrationJournal, readJournalFromFile } from "./migration-journal-file.js";
export { resolveRuntimeStorePaths } from "../runtime/session/session-runtime-store.js";
export { describeStartupFailure } from "./startup-failure.js";
export type { StartupProgress, StartupProgressEvent } from "./startup-failure.js";
export { formatRecoveryModeLine } from "./recovery-mode.js";
// The running version (SU-11/B3): the web dev server fills the recovery
// status's appVersion through the same function the backup manifest uses.
export { getCurrentVersion } from "./updater.js";
import { runStartupFileChecks } from "./startup-checks.js";
// The awaited one-time data migrations and seeds — extracted at SU-12/A1
// (see startup-data-migrations.ts).
import { runOneTimeDataMigrations } from "./startup-data-migrations.js";

/** Planned daily freshness; injected into the owned oracle, never a UI cadence. */
export const MODEL_CATALOG_FRESHNESS_MS = 24 * 60 * 60 * 1000;
/** Owner ruling 2026-12-18: a manual warm takes its route from the local catalogue within its validity
 * period — no catalogue request before every click; the term is the one the local model catalogue already has. */
export const OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS = 24 * 60 * 60 * 1000;
/** Same keepalive cadence as the source agent-run events transport. */
export const MODEL_ORACLE_HEARTBEAT_MS = 15_000;

/**
 * Everything needed to build the live Hono application: data dirs, startup
 * file checks, stores, seed, tokenizers, domain services, feature registry.
 * Shared by the network-facing servers (prod/standalone, which wrap it in
 * `startServerRuntime`'s bind-first bootstrap) and the web dev server, which
 * mounts the returned app in-process next to the HMR frontend.
 */
export interface RuntimeAppConfig {
	readonly mode: "prod" | "standalone" | "dev";
	readonly siwcHeadlessPort?: number;
	readonly rootDir?: string;
	readonly dataDir: string;
	readonly assetsDir: string;
	/** Built frontend directory to serve. Omit for API-only mode (dev server,
	 *  `prod-server --api-only`) — the web-bundle startup checks are skipped. */
	readonly staticDir?: string;
	readonly logsDir?: string;
	readonly extraDataDirs?: readonly string[];
	/** Frontend files baked into the standalone binary, keyed by the URL
	 *  pathname each answers. When non-empty, the SPA is served from the binary
	 *  itself; no on-disk web/ folder is required. Sourced from
	 *  embedded-web-assets.ts. */
	readonly embeddedWebFiles?: ReadonlyMap<string, Blob>;
	/** Progress reporter for a start that goes wrong: how far the attempt got
	 *  (storage update state, store opened). The catch in startServerRuntime
	 *  and the dev server turn the collected events into the recovery state. */
	readonly onStartupProgress?: StartupProgress;
}

export interface ServerRuntimeConfig {
	readonly mode: "prod" | "standalone";
	readonly rootDir?: string;
	readonly dataDir: string;
	readonly assetsDir: string;
	readonly staticDir: string;
	readonly staticEnabled: boolean;
	readonly host: string;
	readonly port: number;
	readonly logsDir?: string;
	readonly extraDataDirs?: readonly string[];
	readonly checkPortBeforeListen?: boolean;
	readonly shutdownSignals?: readonly NodeJS.Signals[];
	readonly missingFrontendMessage: string;
	readonly embeddedWebFiles?: ReadonlyMap<string, Blob>;
}

export async function createRuntimeApp(config: RuntimeAppConfig): Promise<Hono> {
	const tag = `[${config.mode}]`;

	await mkdir(config.dataDir, { recursive: true });
	await mkdir(config.assetsDir, { recursive: true });
	for (const dir of config.extraDataDirs ?? []) {
		await mkdir(dir, { recursive: true });
	}
	if (config.logsDir) {
		await mkdir(config.logsDir, { recursive: true });
		configureLogDir(config.logsDir);
	}

	await runStartupFileChecks({
		mode: config.mode,
		rootDir: config.rootDir,
		dataDir: config.dataDir,
		staticDir: config.staticDir,
		embeddedWebFiles: config.embeddedWebFiles,
	});

	// DATA_BACKUP_RESTORE_PLAN BR-6: a pending replace restore swaps the DB and
	// the included data paths BEFORE any connection to the old database exists
	// — and before the readiness-gated staging sweep, which spares what a live
	// marker names (RV-3), runs after readiness. Unlike the fire-and-forget
	// passes after readiness, this call
	// is AWAITED: the swap must complete (or roll back to the restore point)
	// before the store opens, or the boot could open the old database mid-swap.
	// The hook never throws into the boot sequence — every outcome is recorded
	// and logged inside it; the wrapper's belt catches whatever could remain, and an outcome leaving a LIVE marker refuses the start (RV-3, AD-033).
	// SU-12/A1: the WRAPPER reports the `pending-restore` progress event (the
	// `pending-restore` event reaches the recovery screen through the
	// collected events) — including on the refusal path, before the throw,
	// so a refusal after a failed swap never says the data was untouched.
	await swapPendingRestoreBeforeStore({
		dataDir: config.dataDir,
		dbPath: resolveRuntimeStorePaths(config.dataDir).dbPath,
		applyPendingRestore,
		readLiveRestoreMarker,
		reportProgress: (event) => config.onStartupProgress?.(event),
	});

	// DATA_BACKUP_RESTORE_PLAN CF-2: the restore extraction's leftovers — the
	// rollback fallback's and the old-marker reconcile's `.tmp-*` extraction
	// roots and the marker write's temp file a process death leaves directly
	// in `backups/`, each holding an unpacked copy of the install — never
	// survive past a start. Scheduled HERE, between the swap hook and the
	// store open: the hook above has resolved the install (a live marker's
	// boot refuses inside the wrapper, so everything a pending restore still
	// needs is never reached) and no request-handling app exists yet (it
	// binds only after createRuntimeApp returns), so every entry the sweep
	// sees was left by a dead process. Fire-and-forget with the
	// never-fail-boot contract; the deletion contract itself lives in the
	// staging module (sweepRestoreExtractionLeftovers) and is pinned in
	// restore-extraction-leftovers.test.ts.
	scheduleRestoreLeftoverSweep({
		dataDir: config.dataDir,
		sweepRestoreExtractionLeftovers,
	});

	// STORAGE_UNIFICATION_PLAN Wave 2, the "restore point first" constraint
	// (owner ruling 2026-12-04, approved): before the store opens — before the
	// reconcile pass could write its first byte — the gate decides, AWAITED and
	// never throwing into boot (BR-6's start-up pattern). Approved → the store
	// open carries `{ storageReconcile }` into createDb's boot passes. A denied
	// gate refuses the start before the store opens — no restore point, no
	// start (owner decision 2026-12-07): nothing is opened or changed, and the
	// reason is on the boot log and in the recovery state.
	const reconcileGate = await ensureStorageReconcileRestorePoint({
		dataDir: config.dataDir,
		dbPath: resolveRuntimeStorePaths(config.dataDir).dbPath,
		vtVersion: getCurrentVersion(),
		log: (message, error) => {
			if (error !== undefined) console.error(message, error);
			else console.log(message);
		},
	});
	if (reconcileGate.status === "denied") {
		config.onStartupProgress?.({ type: "storage-update", state: "refused", restorePointPath: null });
		throw new StartupRefusedError(reconcileGate.reason);
	}
	config.onStartupProgress?.({
		type: "storage-update",
		state: reconcileGate.mode === "already-reconciled" ? "not-needed" : "approved",
		restorePointPath: reconcileGate.restorePointPath,
	});

	// Stores — the gate's decision rides on the construction as plain data
	// (packages/db never imports services/api). SU-12/A1: `store-opened` is
	// reported from the REAL open — the `onOpened` callback fires inside
	// createDb the moment the database FILE is open, before migrations and
	// the storage update's passes run inside the same open — and `store-ready`
	// right after the open completed. A failure in between reads as opened
	// but not ready: truthful about what the failed attempt has written.
	const stores = await createRuntimeStore(config.dataDir, {
		...(reconcileGate.status === "approved" ? { storageReconcile: { dataDir: config.dataDir } } : {}),
		onOpened: () => config.onStartupProgress?.({ type: "store-opened" }),
	});
	config.onStartupProgress?.({ type: "store-ready" });
	// Conversion runs after readiness; physical compaction belongs to the next
	// boot while the bind-first loading placeholder still owns all API traffic.
	compactTraceStorageOnce(stores.db);

	// Seed
	await Promise.all([
		stores.personas.ensureDefault(),
		stores.presets.ensureDefault(),
		stores.uiSettings.ensureDefaults(),
	]);
	console.log(`${tag} Seed data ensured.`);

	// One-time data migrations and seeds (SP-7, IF-1a, IF-7b, BE-4) — moved
	// VERBATIM to startup-data-migrations.ts (SU-12/A1: the store's truthful
	// open/ready/restore reporting pushed this file over its 800-line cap;
	// the awaited one-time passes are one cohesive concern there).
	await runOneTimeDataMigrations(stores, tag);

	// Tokenizers
	await warmupTokenizers();
	setTokenCountFn(countTokens);
	// TOKEN_COUNT_ONCE_PLAN TC-3: the pipeline learns the ACTIVE tokenizer's
	// separator side through this injected answer — its only model→side path,
	// so the package stays pure. resolveTokenizerId stays the single id
	// derivation; tokenizers without a measured side answer null and the
	// pipeline keeps the joined count.
	setSeparatorSideFn((model) => separatorSide(resolveTokenizerId(model)));
	// TOKEN_COUNT_ONCE_PLAN TC-2: countTokens reads/writes persistent
	// per-(text, tokenizer) counts through this injected store — constructed
	// here at its only consumer (not added to the StoreContainer). Unit tests
	// and tools run without it: the cache layer is then skipped, memory-only.
	// TC-6 reuses the same instance for the startup backfill's existence
	// checks, so the pass and the counting layer share one view of the rows.
	const tokenCountStore = new TokenCountStore(stores.db);
	setPersistentTokenCountStore(tokenCountStore);
	console.log(`${tag} Tokenizers ready.`);

	// Provider proxy transport — bind the process-wide fetch factory so every
	// outbound provider request resolves the profile's proxy policy in one place.
	// Pre-bind direct/inherit callers preserve existing behavior; explicit proxy
	// intent fails closed until the live store-backed factory is available.
	setProviderFetchFactory(createProviderFetchFactory(stores.proxies));
	const endpointsMirror = new OpenRouterEndpointsMirror(config.dataDir);
	setOpenRouterEndpointsMirror(endpointsMirror);
	console.log(`${tag} Provider proxy transport bound.`);

	// Services
	// The bus is created first: the provider profile service announces profile
	// mutations on it, which the quota poller consumes without either module
	// importing the other.
	const events = new EventBus();
	const providerOAuthStore = new ProviderOAuthStore(stores.db);
	let openRouterWarm: ReturnType<typeof createOpenRouterCacheWarmService> | undefined;
	const providerProfileService = createProviderProfileService(stores.providers, stores.proxies, events, providerOAuthStore,
		(profileId, model) => openRouterWarm?.revoke(profileId, model));
	// Hydrate only local oracle files, then bind before model consumers exist.
	// Due opted-in work is detached; readiness never waits for catalog HTTP.
	const modelOracle = await ModelOracleService.create({
		stores, dataDir: config.dataDir, freshnessMs: MODEL_CATALOG_FRESHNESS_MS,
	});
	addRuntimeTeardown(() => modelOracle.dispose());
	replaceModelOracleRuntime(modelOracle);
	const proxyService = createProxyService(stores.proxies);
	const promptPresetService = new PromptPresetService(stores.presets, stores.chats);
	// Every agent kind's skill library, constructed in ONE place — the
	// quartet moved VERBATIM to agent-skill-libraries.ts (the CF-2 sweep
	// wiring pushed this file over its 800-line ratchet; the four libraries
	// are one cohesive concern there, BEFORE-SessionRuntime order included).
	const { skillLibraryService, copilotSkillService, scriptSkillService, sidechatSkillService } =
		await createAgentSkillLibraries(config.dataDir);
	const sessionRuntime = new SessionRuntime(stores, {
		getActiveProviderProfile: () => providerProfileService.resolveActiveProviderProfile(),
		dataDir: config.dataDir,
		getSkillCatalog: async () => (await skillLibraryService.listCatalog()).entries,
	});
	const providerOrchestrator = new ProviderOrchestrator(providerProfileService);
	const assetService = new AssetService(config.assetsDir, stores.content, (id) => stores.characters.resolveFolderName(id));
	const summaryAssetLoader = (assetId: string) => assetService.loadBuffer(assetId);
	const chatSummaryService = new ChatSummaryService(stores, sessionRuntime, providerProfileService, events, undefined, summaryAssetLoader);
	const objectiveService = new ObjectiveService(stores, sessionRuntime, providerProfileService);
	// DR-3a — story-plan ↔ goal-tracker sync: the ACTIVE branch's plan drives
	// the tracker (projection on applyPlan/reconcile), and committed tracker
	// statuses flow back into that branch's plan (follow-back observer).
	const storyPlanSync = new StoryPlanSync(stores, objectiveService);
	objectiveService.registerStateObserver((chatId, nextState) =>
		storyPlanSync.onObjectiveStateCommitted(chatId, nextState),
	);
	// DR-3b: every ACTIVE-branch change ends with the reconcile (R2 — the
	// tracker re-fills from the ACTIVE branch's plan). Late-bound hook, not a
	// constructor param: chatApp is born inside SessionRuntime's constructor,
	// before ObjectiveService (and thus StoryPlanSync) can exist.
	sessionRuntime.chatApp.registerActiveBranchReconciler((chatId) =>
		storyPlanSync.reconcileActiveBranch(chatId),
	);
	const trackerService = new SceneTrackerService(stores, sessionRuntime, providerProfileService);
	// DK-4b — the Scene clock drives the branch plan: every successful Scene
	// record write (generate / edit / auto / backfill) nudges the ACTIVE
	// branch's plan — a dated event whose story time has arrived becomes the
	// current event, no extra model call. Fire-and-forget from the Scene write
	// path (the tracker service never awaits it); the chain cannot loop
	// because advanceByClock writes the plan + goal projection and never a
	// scene record (pinned in tests).
	trackerService.registerRecordWrittenObserver((chatId, branchId) =>
		storyPlanSync.advanceByClock(chatId, branchId),
	);
	const openRouterRequests = new OpenRouterRequestStore(stores.db);
	// The observation learner (implicit-cache report step 3): owns the persisted observations —
	// the fingerprints' HMAC secret (loaded from the store, generated on first use, so
	// fingerprints stay comparable across restarts), the restore set of latest observations,
	// and the recording of each eligible pair the collector hands it.
	const openRouterCacheLearner = new OpenRouterCacheObservationLearner(stores.openRouterCache);
	// The observation collector (implicit-cache report step 1): constructed once per process,
	// keyed by the persisted fingerprint secret (step 3 — no longer a per-process key), and
	// injected into the metering, which feeds it from begin/settle in dispatch order.
	const openRouterCacheObservations = new OpenRouterCacheObservationCollector(openRouterCacheLearner.ensureFingerprintKey());
	// Restoring the persisted latest observations before any dispatch lets a pair span a
	// restart: the first request after the restart pairs with the last observation before it.
	for (const observation of openRouterCacheLearner.restoredObservations()) openRouterCacheObservations.restore(observation);
	// Each eligible pair is recorded outside the request's hot path: the collector's listener
	// isolation (like the settlement observers) makes a failed store write a logged skip.
	openRouterCacheObservations.onEligiblePair((pair) => openRouterCacheLearner.recordPair(pair));
	const openRouterMetering = new OpenRouterMetering(openRouterRequests, events, openRouterCacheObservations);
	// Construction only (ORR-62): creating the service starts no work — episodes begin only on
	// admitted leases from the visible HTTP producer (ORR-63 route, ORR-66 host renewal loop).
	openRouterWarm = createOpenRouterCacheWarmService(openRouterMetering, endpointsMirror, stores, providerProfileService.resolveActiveProviderProfile,
		{ chatRuntime: sessionRuntime.chatRuntime, manualCatalogueValidMs: OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS });
	addRuntimeTeardown(() => openRouterWarm?.dispose());
	const liveChatOrchestrator = new LiveChatOrchestrator(
		sessionRuntime.chatRuntime,
		sessionRuntime.chatApp,
		providerOrchestrator,
		events,
		// The orchestrator hands raw strings; the runtime's strategy resolver
		// takes the domain brand — the canon brandId() boundary conversion.
		(chatId: string) => sessionRuntime.resolveChatModeStrategy(brandId<ChatId>(chatId)),
		composeForwardStateWait(objectiveService, trackerService),
		new RegexHookService(stores).createHooks(),
		undefined,
		openRouterMetering,
	);

	// Feature registry — features subscribe to events and mount routes
	const features = new FeatureRegistry();
	features.register(createChatSummaryFeature({ stores, sessionRuntime, providerProfileService, events, assetLoader: summaryAssetLoader }));
	features.register(createChatEventsFeature({ chats: stores.chats, openRouterRequests, providers: stores.providers,
		warm: openRouterWarm, resolveActive: providerProfileService.resolveActiveProviderProfile }));
	features.register(createInsightsFeature({ objectiveService, trackerService }));

	const mobileAccessService = await MobileAccessService.create(config.dataDir);

	// RuntimeApi adapter
	// Production randomness source for dice rolls. Uses crypto.getRandomValues
	// for server-authoritative random numbers. Tests inject deterministic values.
	const cryptoRng: RandomSource = {
		intBelow(maxExclusive: number): number {
			const buf = new Uint32Array(1);
			crypto.getRandomValues(buf);
			return buf[0]! % maxExclusive;
		},
	};
	const diceService = new DiceService(stores, cryptoRng);
	const experienceResourceService = new ExperienceResourceService(stores);
	const experienceChatterService = new ExperienceChatterService({ providerProfiles: providerProfileService });
	const experienceService = new ExperienceService(stores, experienceResourceService, { chatter: experienceChatterService });
	const experienceReplayService = new ExperienceReplayService(stores, experienceResourceService);
	const experienceContextService = new ExperienceContextService({
		stores,
		providerProfiles: providerProfileService,
		chatLifecycle: sessionRuntime.chatLifecycle,
	});
	const experienceModelEffectService = new ExperienceModelEffectService({
		stores,
		experienceService,
		contextService: experienceContextService,
		providerProfiles: providerProfileService,
		executeStructured: generateStructuredActionChoice,
	});
	// Timer effects are host-driven (they must fire with the page closed): the
	// service owns the claim → sleep → tick lifecycle, the scheduler owns
	// discovery. afterMs counts from claim — restart restarts the countdown.
	const experienceTimerEffectService = new ExperienceTimerEffectService({
		stores,
		experienceService,
	});
	const experienceTimerScheduler = new ExperienceTimerScheduler({
		stores,
		timerEffects: experienceTimerEffectService,
		onError: (error) => console.error("[experience] timer scheduler:", error),
	});
	const headless = config.siwcHeadlessPort === undefined ? undefined : await startSiwcHeadlessRuntime({
		dataDir: config.dataDir, port: config.siwcHeadlessPort, oauth: providerOAuthStore,
	});
	const providerOAuthApi = createProviderOAuthAdapter({ stores, dataDir: config.dataDir, headless });
	addRuntimeTeardown(() => providerOAuthApi.dispose());
	const runtime = new RuntimeApiAdapter(
		stores,
		providerProfileService,
		proxyService,
		liveChatOrchestrator,
		chatSummaryService,
		sessionRuntime,
		promptPresetService,
		assetService,
		mobileAccessService,
		objectiveService,
		trackerService,
		skillLibraryService,
		diceService,
		experienceService,
		experienceResourceService,
		experienceReplayService,
		experienceModelEffectService,
		experienceContextService,
		copilotSkillService,
		scriptSkillService,
		sidechatSkillService,
		summaryAssetLoader,
		storyPlanSync,
		config.dataDir,
		providerOAuthApi,
		endpointsMirror,
	);

	runtime.chat.bindOpenRouterWarm(openRouterWarm);

	features.register(createAiAssistantFeature(runtime.aiAssistant));
	const agentRunEventsFeature = createAgentRunEventsFeature({ registry: runtime.experienceCopilot.agentRuns });
	features.register(agentRunEventsFeature);
	addRuntimeTeardown(() => agentRunEventsFeature.deactivate());
	const modelOracleFeature = createModelOracleFeature({
		api: new ModelOracleAdapter(modelOracle), heartbeatMs: MODEL_ORACLE_HEARTBEAT_MS,
	});
	features.register(modelOracleFeature);
	addRuntimeTeardown(() => modelOracleFeature.deactivate());

	// Provider quota poller — automatic, per-profile, no manual refresh surface.
	// Started after the feature registry so its events have subscribers.
	const quotaService = new QuotaService({
		quota: stores.quota,
		profiles: providerProfileService,
		events,
	});
	features.register(createQuotaFeature({
		quota: stores.quota,
		profiles: providerProfileService,
		quotaService,
		openRouterRequests,
	}));

	const app = await createApp({
		runtime,
		staticDir: config.staticDir,
		dataDir: config.dataDir,
		embeddedWebFiles: config.embeddedWebFiles,
		mobileAccessToken: () => mobileAccessService.getToken(),
		enforceMobileAuth: true,
		configureFeatures: (router) => features.activateAll({ events, router }),
	});
	// Reconcile before accepting requests; execution itself stays detached. The
	// existing lifecycle/events subscribers are already active at this point.
	await runtime.chat.generationQueue.activate(events);
	addRuntimeTeardown(() => runtime.chat.generationQueue.deactivate());

	addRuntimeTeardown(() => quotaService.stop());
	// Test instances (scripts/test-instance.ts) boot on a snapshot of the owner's
	// provider profiles; polling would hit real vendor quota endpoints with them.
	// A never-started service schedules nothing and ignores profile events.
	if (process.env.VIBE_TAVERN_QUOTA_POLLING === "0") {
		console.log(`${tag} Quota polling disabled (VIBE_TAVERN_QUOTA_POLLING=0).`);
	} else {
		await quotaService.start();
	}

	// Durable-effect reconciliation + the host timer loop. `reconcileUnknownEffects`
	// folds `running` rows left by the previous process (crash or shutdown — the
	// scheduler's stop() deliberately does NOT abort in-flight sleeps) into
	// `unknown`, the same recovery the model-effect path documents. The
	// scheduler then picks up every still-`pending` timer across all sessions.
	const reconciled = await stores.experiences.reconcileUnknownEffects();
	if (reconciled > 0) console.log(`${tag} Reconciled ${reconciled} interrupted experience effect(s) to unknown.`);
	addRuntimeTeardown(() => experienceTimerScheduler.stop());
	experienceTimerScheduler.start();

	console.log(`${tag} Application ready.`);
	const traceConversion = startTraceStorageConversion(stores.db);
	addRuntimeTeardown(traceConversion.stop);

	// LB-1C: normalize pre-existing avatar thumbnails in the background. Unlike
	// the awaited one-time migrations above, this is deliberately fire-and-
	// forget — the pass is idempotent (a second startup is a no-op) and must
	// never delay server readiness; per-entity failures are logged, not fatal.
	scheduleAvatarThumbnailBackfill(stores, assetService);

	// TOKEN_COUNT_ONCE_PLAN TC-6: pre-count every stored message/variant and
	// its history piece forms in ≤ 15 ms background slices, freshest chats
	// first, then mark the pass complete (app_data_migrations marker — later
	// boots skip the scan). Started here in createRuntimeApp, so standalone,
	// android and test-instance boots run it the same way; like the avatar
	// pass it never delays readiness and never throws into startup.
	scheduleTokenCountBackfill({
		chats: stores.chats,
		messages: stores.messages,
		tokenCounts: tokenCountStore,
		db: stores.db,
	});

	// LONG_CHAT_PERFORMANCE_REPORT step 8: the global orphan-chunk sweep moved
	// OFF the request path (it froze the whole server during message/branch/
	// chat deletes on multi-GB DBs; the deletes now run a scoped reclamation
	// instead). This is the maintenance pass: once at boot, best-effort — it
	// never delays readiness and never throws into startup.
	// Never sweep against incomplete historical fork refs. The conversion pass
	// repairs them and owns its own bounded cleanup; later boots keep LC-8's
	// ordinary best-effort maintenance.
	void traceConversion.completed.then((stats) => {
		if (stats?.skippedByMarker) scheduleBootChunkSweep(stores);
	});

	// DATA_BACKUP_RESTORE_PLAN BR-3b: the automatic DB-only backup — started
	// only AFTER the trace-storage conversion completed (never a half-converted
	// snapshot), fire-and-forget with the never-fail-boot contract; the DB path
	// comes from the same seam that opened the store (VIBE_TAVERN_DB_PATH).
	scheduleAutomaticStartupBackup({
		conversion: traceConversion.completed,
		dataDir: config.dataDir,
		dbPath: resolveRuntimeStorePaths(config.dataDir).dbPath,
		settings: stores.uiSettings,
		vtVersion: getCurrentVersion(),
		runAutomaticBackup,
	});

	// DATA_BACKUP_RESTORE_PLAN BR-4: abandoned restore uploads never survive
	// a restart — the staging sweep runs once, fire-and-forget, only AFTER
	// the trace-storage conversion completed (the same readiness contract as
	// the automatic backup above), and a rejection is caught and logged,
	// never thrown into startup.
	scheduleStagingSweep({
		conversion: traceConversion.completed,
		dataDir: config.dataDir,
		sweepStagedUploads,
	});

	// Start optional catalog automation only after successful composition;
	// the bound reader was already available to every consumer above.
	modelOracle.start();
	return app;
}

// Re-exported from startup-maintenance.ts (BR-3b): the fire-and-forget boot
// passes live there since the automatic-backup wiring; importers keep their
// path.
export { scheduleBootChunkSweep } from "./startup-maintenance.js";

// Re-exported from static-frontend.ts (BR-4): the static-frontend concern
// moved there when the staging-sweep wiring pushed this file against its
// 800-line cap; importers keep their path.
export { resolveFrontendSource, resolveStaticDirRoutes } from "./static-frontend.js";

export async function startServerRuntime(config: ServerRuntimeConfig): Promise<void> {
	const tag = `[${config.mode}]`;
	// When THIS process began its start (SU-11/B3), ISO UTC — the recovery
	// status carries it so the screen can tell whether a recorded restore
	// outcome (backups/restore-result.json) belongs to THIS start.
	const bootStartedAt = new Date().toISOString();
	const tlsConfig = resolveTlsConfig();
	const siwcHeadlessPort = readSiwcHeadlessPort(process.env.VIBE_TAVERN_SIWC_HELPER_PORT, config.port);

	const frontend = resolveFrontendSource(config);
	logProdStartBanner({
		mode: config.mode, rootDir: config.rootDir, dataDir: config.dataDir,
		staticLabel: frontend.label, host: config.host, port: config.port,
	});

	// ─── Early bind ───────────────────────────────────────────────────
	// Bind the port immediately with a loading placeholder so the user's
	// browser gets a branded "Vibe Tavern is loading..." page within
	// milliseconds of launch instead of "connection refused" for several
	// seconds while the DB / tokenizers / services initialize.
	if (config.checkPortBeforeListen) {
		await ensurePortAvailable({ host: config.host, port: config.port, tag });
	}

	const tlsOptions = tlsConfig ? { tls: tlsConfig } : {};

	// The Alegreya font exists solely to render the loading page — the loader
	// lives in loading-placeholder.ts (moved at SU-11/A for the arch-gate's
	// line cap).
	const alegreyaFont = await loadAlegreyaFont(config);

	// Mutable handler reference — swapped to the real Hono app once init
	// completes. Using a closure (rather than Bun's server.reload) keeps
	// the swap atomic and avoids the reported reload() bugs. The loading
	// handler is kept by reference: every start attempt (SU-11/B3) swaps it
	// BACK in before re-running the start.
	const loadingHandler = createLoadingHandler({ alegreyaFont });
	let fetchHandler: (
		req: Request,
		server: Bun.Server<undefined>,
	) => Response | Promise<Response> = loadingHandler;

	const server = Bun.serve({
		routes: resolveStaticDirRoutes(config),
		// Ambient original-request context avoids spreading an OR-specific capability through generic chat contracts.
		// With idleTimeout:1 a parked ordinary request closed at ~4s granularity; timeout(original, 0) kept its peer alive.
		fetch: (req, s) => withRequestLifetime(req, s, () => fetchHandler(req, s)),
		error: (err) => serveErrorResponse(tag, err),
		port: config.port,
		hostname: config.host,
		idleTimeout: 255,
		...tlsOptions,
	});

	const proto = tlsConfig ? "https" : "http";
	console.log(`${tag} Listening on ${proto}://${config.host}:${config.port} (initializing...)`);
	if (config.host === "0.0.0.0") {
		console.log(`${tag} Mobile access enabled — accepting connections from all interfaces.`);
	}
	if (tlsConfig) {
		console.log(`${tag} TLS enabled.`);
	}

	if (siwcHeadlessPort === undefined) openBrowserOrPrintMessage({ mode: config.mode, frontendAvailable: frontend.available, port: config.port, missingFrontendMessage: config.missingFrontendMessage });

	// Let the updater release the port without reaching into runtime internals.
	// The hook is async and awaited by `stopRuntimeServer` (and thus by
	// `shutdownAfterUpdate`), so the updater's exit path actually waits for the
	// loopback SOCKS5 bridges to close instead of racing a synchronous exit.
	setRuntimeShutdownHook(async () => {
		server.stop(true);
		await runRuntimeTeardowns();
		await closeAllSocksBridges();
	});

	// Register shutdown handlers early so Ctrl+C works even during init — the
	// guard makes signal-driven shutdown idempotent (server-shutdown.ts, the
	// SU-11/B3 extraction).
	registerShutdownSignalHandlers(server, tag, config.shutdownSignals);

	// ─── Background initialization ────────────────────────────────────
	// All heavy init runs AFTER the port is bound. The placeholder handler
	// serves loading HTML + 503 for API routes until this completes.
	// The collector records how far a failed attempt got — the catch cannot
	// know otherwise, and the recovery state must tell the user truthfully
	// whether their data was touched.
	const startupEvents: StartupProgressEvent[] = [];
	const collectStartupProgress: StartupProgress = (event) => {
		startupEvents.push(event);
	};
	// The recovery actions exist BEFORE the first attempt runs (SU-11/B3): the
	// recovery app built by the first failure already carries the retry that
	// calls runStartAttempt again — a function declaration and a const it
	// reads is the plain way. The base seams come from recovery-mode.ts (the
	// recovery concern's home, next to the app they serve).
	const recoveryActions: RecoveryActions = { ...runtimeRecoveryActions(config), retry: runStartAttempt };

	// The ONE start attempt, runnable again by the recovery screen's retry
	// button (SU-11/B3). Safe to re-run exactly while the store never opened:
	// before that, the start only creates directories, runs idempotent file
	// checks, applies a pending restore if one is staged and runs the gate —
	// each written to be run again (they run on every start); nothing has been
	// created that would be created twice. The order inside is the unit's
	// core: the loading handler goes BACK first (the browser's reload after
	// the retry's 202 must never land on the recovery app with the old
	// failure), the collected events empty (the new attempt reports its own),
	// then the same createRuntimeApp call as before.
	async function runStartAttempt(): Promise<void> {
		fetchHandler = loadingHandler;
		startupEvents.length = 0;
		try {
			const app = await createRuntimeApp({
				mode: config.mode,
				siwcHeadlessPort,
				rootDir: config.rootDir,
				dataDir: config.dataDir,
				assetsDir: config.assetsDir,
				staticDir: config.staticEnabled ? config.staticDir : undefined,
				logsDir: config.logsDir,
				extraDataDirs: config.extraDataDirs,
				embeddedWebFiles: config.embeddedWebFiles,
				onStartupProgress: collectStartupProgress,
			});

			// ─── Swap handler — real app is now serving all requests ───────
			fetchHandler = (req, s) => app.fetch(req, s);
		} catch (err) {
			// Keep the boot log's failure line: a refused start is a decision
			// (owner decision 2026-12-07), an accident is an error — both carry
			// their reason here before recovery mode answers for them in the
			// browser.
			if (err instanceof StartupRefusedError) {
				console.error(`${tag} Start refused:`, err);
			} else {
				console.error(`${tag} Initialization failed:`, err);
			}
			// Recovery mode: serve the app bundle plus the recovery state instead
			// of hanging on the loading placeholder forever or dead-ending on a
			// static page. The process stays alive; Ctrl+C still exits cleanly.
			// Nothing may throw out of this catch — startRecoveryMode falls back
			// to the static error page internally. A NEW recovery app with the
			// NEW failure and the SAME actions (a second retry is possible).
			fetchHandler = await startRecoveryMode({
				error: err,
				events: startupEvents,
				mode: config.mode,
				staticDir: config.staticEnabled ? config.staticDir : undefined,
				embeddedWebFiles: config.embeddedWebFiles,
				actions: recoveryActions,
				appVersion: getCurrentVersion(),
				bootStartedAt,
			});
		}
	}
	await runStartAttempt();
}

// STARTUP_ERROR_HTML moved to recovery-mode.ts (SU-11/A) — its only consumer
// is the recovery-mode fallback, and this file sits near its 800-line
// arch-gate cap, which is why the constant moved out instead of staying.
// openBrowserOrPrintMessage and the Alegreya font loader moved out the same
// way (server-launch.ts / loading-placeholder.ts) when the recovery wiring
// pushed the file over the cap; the signal-driven graceful shutdown joined
// them at SU-11/B3 (server-shutdown.ts) when the retry wiring did.
