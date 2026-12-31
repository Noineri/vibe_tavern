# Backend Architecture

> **services/api** — Single Bun process serving HTTP API and static frontend, with in-process background runs and a SQLite-backed generate-more queue; no external workers or message broker.

## Architecture gates

`bun run typecheck` runs a ratchet that blocks new `domain/` imports from `api/` or `runtime/`.
Domain code must receive a narrow interface or shared package/domain dependency instead of reaching upward to `SessionRuntime`.

## Server-owned generations

`domain/agent/agent-run-registry.ts` owns execution, independent of HTTP subscriptions.
The composition root shares one registry across agent threads and chat generations: bare thread IDs for assistants, `chat:<chatId>` for RP and Co-Author.
`start` synchronously reserves a key, consumes its generator without subscriber backpressure, numbers the retained events, and releases the slot only after generator finalization/persistence.
A competing start returns HTTP 409 with top-level `code: "AGENT_RUN_ACTIVE"`; different keys run concurrently.
Disconnect/unmount only detaches a subscriber; explicit Stop aborts the run's own controller and waits cooperatively for producer cleanup, including saved partial chat output.
Native JSON chat requests reserve that same slot, so the first non-streaming regenerate cannot overlap a queued job; their original request-signal cancellation remains supported.

`api/adapters/chat-generation-run-adapter.ts` records `generation-context` first: run ID, chat, starting branch, operation and nullable existing-message target.
`ChatRuntime.withGenerationScope` pins every lazy iterator pull to that branch and isolates pending traces with AsyncLocalStorage; changing the visible branch cannot retarget a producer.
GET replay uses a run-local `after` cursor (default zero); the log survives completion until the key's next start, or process restart.
There is no persisted run log and no automatic restart/re-execution of an interrupted ordinary turn; committed history/reviews remain available.
App-level `GET /api/agent-runs` discovers active runs, while `domain/events/notification-stream-feature.ts` (wired via `server/notification-features-wiring.ts`) consolidates `provider.quota.*`, `agent.run`, `model.oracle`, and watched `chat.notification` events onto one versioned (`v: 1`) SSE stream (`GET /api/events`) with connection-scoped watch replacement (`PUT /api/events/watches`).
Legacy per-producer SSE endpoints remain mounted for already-open clients during this release with recovery-safe subscription ordering and legacy payload compatibility.
Owners distinguish agent-thread script/chat-branch identities from chat-generation `{ kind: "chat", chatId, mode }` identities; Co-Author is not a copilot host.

Manual ranged summaries reuse the registry implementation in an independent `ChatSummaryService` registry keyed `summary:<chatId>` so they do not block replies.
A single `ChatSummaryService` instance is shared with `createChatSummaryFeature` so manual and automatic summaries share one in-memory `activeAttempts` view, monotonic `seq` watermark, and `hasInFlightWork()` busy answer.
Their POST waits for the original JSON result (returning `attemptId`) while execution survives a closed connection; GET status (with optional `attemptId`) and POST Stop recover the modal's controls.
Manual and automatic `summary.started/generated/failed/cancelled` notifications ride the unified notification channel when the chat is watched (and the legacy per-chat channel with routing/attempt fields stripped); cancellation is quiet, and automatic summaries retain their own locks/lifecycle.

### Durable reviews and generate-more jobs

`agent_review_rounds` is the only buffer-review table: separate nullable unique cascade FKs to thread and chat, with an exactly-one-owner CHECK.
Shared contracts are `agent-review-round.ts` (v2 activities, base snapshots, hunk progress and dangling capture, including script code) and `coauthor-review.ts` (CA-15 v1 activities, including profile/greeting/lore/tracker-template proposals).
The producer stores finalized proposals before terminal delivery; read-only/no-proposal/failed-tool turns preserve an existing review rather than rewriting or deleting it.
Reviews never apply themselves: host Apply/Reject and existing save/binding endpoints remain explicit user actions.
GET/PUT/DELETE review endpoints restore across browsers/devices; ordered client lanes flush prior progress before a new producer starts, suppress partial browser writes/replay checkpoints, and upload legacy localStorage once only when the server has no review.
Full replacement provides same-client ordering/predecessor checks, not cross-device compare-and-swap.

`domain/chat/chat-generation-queue.ts` owns per-chat ordered execution over `ChatGenerationJobStore` and the same detached regenerate/profile path as the stream route.
`chat_generation_jobs` stores assistant-message ownership, model/preset keys, status, optional variant result/error and epoch-ms enqueue time; chat/message deletion cascades, and equal timestamps retain SQLite insertion order.
Model/preset keys are frozen at enqueue; generation settings resolve at pop, and a null preset uses the chat's then-current preset.
The target message determines the job's branch; no active-branch mutation is needed.
An idle chat claims one pending job; failure marks it failed and advances, pending cancellation marks cancelled, running Stop keeps any partial variant and advances, and Clear deletes only pending rows.
The standalone first regenerate stays outside the queue.
Queue status settles before terminal `agent.run` publication and each queue mutation emits `queue.updated` on the existing per-chat channel, allowing one completion toast after the last successful job.
Startup marks interrupted running rows failed with an actionable retry reason and resumes only pending rows; there is no silent rerun of interrupted work.
The web mirrors the queue through typed RPC and events; no browser pump remains.

---

## Entry Points

Two server entry points for different deployment scenarios:

| Entry Point | Use Case | Data Paths |
|-------------|----------|------------|
| `server/prod-server.ts` → `out/services/api/prod-server.js` | Dev, Docker, production bundle | `data/` relative to project root, `out/apps/web/` for frontend |
| `server/standalone-server.ts` → `out/standalone/vibe-tavern.exe` | Compiled `.exe` | OS-specific (`%LOCALAPPDATA%\VibeTavern`, `~/Library/Application Support/VibeTavern`, `~/.local/share/vibe-tavern`) |

Both entry points delegate to `server-runtime.ts:startServerRuntime()`, which uses a **two-phase bind-first bootstrap** so the port is reachable within milliseconds of launch:

**Phase 1 — Immediate port bind** (milliseconds):
1. Port availability check (if `checkPortBeforeListen`)
2. Pre-load Alegreya font for the loading placeholder (from `staticDir/fonts/` or `apps/web/public/fonts/`)
3. `Bun.serve()` binds the port with a **loading placeholder handler** (`loading-placeholder.ts`) — returns branded loading HTML for browser routes, 503 JSON for `/health` and `/api/*`
4. Browser opens, SIGINT/SIGTERM handlers registered

**Phase 2 — Background initialization** (~2–7s, port already bound):
5. Data directories are created (`dataDir`, `assetsDir`, every `extraDataDirs` entry, `logsDir`)
6. `runStartupFileChecks()` — verify runtime files exist (data/asset directories, DB or "will be created", migrations, tokenizers, prompt assets, web bundle or embedded files)
7. `swapPendingRestoreBeforeStore()` — a staged replace swaps the DB and the included data paths BEFORE any connection to the old database exists (BR-6, BR-8; [Backups, Restore and Merge](#backups-restore-and-merge)); a merge marker written by an older build swaps in the merged database and then applies its media operations — since BR-13 a merge applies while the server runs and writes no marker
8. The storage reconcile gate `ensureStorageReconcileRestorePoint()` (`storage-reconcile-gate.ts`) — before the reconcile pass could write its first byte, a complete restore-point archive is written and validated into `backups/` (or reused, or not needed on a fresh/already-reconciled install); a **denied** gate refuses the start: a typed `StartupRefusedError` is thrown and nothing is opened or changed (AD-033)
9. `createRuntimeStore()` → `createStoreContainer()` → `createDb()` (SQLite + migrations); on an approved gate the store open carries `{ storageReconcile: { dataDir } }` so the reconcile pass runs inside `createDb`'s boot passes
10. Seed data (default persona, default preset, UI settings defaults)
11. Tokenizer warmup + registration with prompt pipeline
12. Service construction (providers, presets, session runtime, orchestrators, mobile access)
13. Hono app creation with auth middleware (`createApp()`)
14. **Handler swap** — the mutable `fetchHandler` closure is reassigned from the loading placeholder to `app.fetch`; all subsequent requests hit the real Hono app

Steps 7–9 report progress through `config.onStartupProgress` — the collected events are how a failed start says truthfully how far it got.
The `pending-restore` event fires right after step 7, only when a marker existed, and carries the hook's outcome for THIS start (`applied` / `rolled-back` / `failed` with its reason).
The `storage-update` event carries step 8's state and restore-point path.
`store-opened` fires from inside `createDb` — through its `onOpened` callback (`packages/db/src/db-connection.ts`), the moment the database FILE is open and registered, BEFORE migrations and the reconcile pass run inside the same open.
`store-ready` fires when step 9's open completed (SU-12/A1), so a failure in between reads as opened but not ready.

**On refused or failed init — recovery mode (AD-033):** the handler swaps to the recovery app (`recovery-app.ts`) — a second Hono app on the same port, serving `/health` as a 503 with a minimal `recovery` object, `GET /api/recovery/status`, and the local-only actions (`GET /api/recovery/backups`, `POST /api/recovery/restore`, `POST /api/recovery/retry`, `POST /api/recovery/start-anyway`; routes, shapes and the action gate in the [API reference](./api-reference.md#recovery-mode-a-refused-or-failed-start)) — instead of hanging on the loading placeholder forever.
Each wiring does the hand-off in its own attempt function's catch:
- **Packaged (`startServerRuntime`):** the catch calls `startRecoveryMode` (`recovery-mode.ts`) — the failure is described from the start's own progress events (`describeStartupFailure` in `startup-failure.ts`: the stage, what became of the storage update, whether the store was opened, the restore point's path, the reason, the classified cause), one grep-able `[<mode>] Recovery mode:` line is logged, and the app is built with the recovery actions (`runtimeRecoveryActions` plus the retry) and serves the same bundle as the real app; if the recovery app itself fails to build, the branded static error page answers (the belt behind the belt).
- **Web dev server (`apps/web/dev-server.ts`):** its attempt function mirrors `runStartAttempt`, and its catch does the same work inline — `describeStartupFailure`, the `Recovery mode:` log line, then `createRecoveryApp` — hand-building the actions (the same seams except the stop: `stopRuntimeServer` has no hook registered in that process, so the dev server stops its own listener) and passing no static sources, so the recovery app there is API-only (the HMR frontend serves the SPA); if the recovery app itself fails to build, a plain-text 500 answers.

**The re-runnable start:** `runStartAttempt` in `startServerRuntime` is the ONE start attempt, runnable again by the recovery screen's retry (AD-033) and by its confirmed Start anyway over a damaged marker (OF-6) — both through the same seam, one rerun at a time.
It is safe to re-run exactly while the store never opened: before that, a start only creates directories, runs idempotent file checks, applies a pending restore if one is staged and runs the gate — each already written to run on every start.
The order inside is the point: the loading handler goes back FIRST (a browser reload after the retry's 202 must never land on the recovery app with the old failure), the collected events empty, then `createRuntimeApp` runs again; a second failure builds a NEW recovery app with the NEW failure and the SAME actions, so a second retry stays possible.

**The loading page's poll** (`loading-placeholder.ts`) is what carries a reload into the app or back into recovery mode: it polls `/health` every second, reloads on a 200 (the real app is up) and reloads on a non-ok body carrying a `recovery` object (recovery mode, 503 forever); only a retryable "still starting" 503 keeps it polling.

**Extractions:** the signal-driven graceful shutdown (`server-shutdown.ts`, idempotent, registered early so Ctrl+C works even during init and in recovery mode) and the start banner (`server-launch.ts`) live in their own modules — `server-runtime.ts` sits at the arch-gate's 800-line cap (extraction, never compression).

**Why bind-first:** the user's browser gets a branded loading page instead of "connection refused" during the init window. The loading page auto-polls `/health` and reloads into the real SPA when the server is ready — or into recovery mode when the answer carries a `recovery` object (AD-033).

**Why single process:** Local-first single-user app. No horizontal scaling needed. One process = zero deployment complexity, zero network hops between API and DB.

---

## Routing Layer

### Routes

12 domain route modules under `api/routes/`, composed via `Hono.app.route()`, plus shared `api/routes/types.ts` (contracts):

| File | Domain | Endpoints |
|------|--------|----------|
| `api/routes/chat.ts` | Chat CRUD, messages, branches, summaries, streaming, variants, fork | ~47 (largest) |
| `api/routes/lorebook.ts` | Lorebook CRUD, entry CRUD, test activation, import, links, duplicate, export | ~19 |
| `api/routes/provider.ts` | Provider CRUD, test, test-chat, model fetching, favorites | ~17 |
| `api/routes/persona.ts` | Persona CRUD, duplicate, lorebook toggle | ~10 |
| `api/routes/character.ts` | Character CRUD, archive, duplicate, export | ~9 |
| `api/routes/script.ts` | Script CRUD, test, import, AI assistant SSE | ~9 |
| `api/routes/settings.ts` | UI settings CRUD | ~6 |
| `api/routes/mobile-access.ts` | Mobile access: status, regenerate/revoke token | ~3 |
| `api/routes/preset.ts` | Prompt preset CRUD | ~5 |
| `api/routes/import.ts` | JSON import, ST directory scan + bulk import | ~3 |
| `api/routes/debug.ts` | Debug log, bootstrap, defaults | ~3 |
| `api/routes/asset.ts` | Asset upload/serve | 2 |
| `api/routes/types.ts` | `RuntimeApi` interface — contract between routes and adapters |

### RuntimeApi Interface

`api/routes/types.ts` defines `RuntimeApi` — the contract between routes and business logic. `RuntimeApiAdapter` (`api/adapters/runtime-api-adapter.ts`) implements it as a **pure composite with zero business logic**: it wires the sub-adapters in `api/adapters/` (one per domain) and delegates every method to the appropriate adapter. Each adapter (`ChatAdapter`, `CharacterAdapter`, `LorebookAdapter`, etc.) is focused on its own domain.

**Why an interface:** Routes are HTTP concern. Business logic lives in sub-runtimes and adapters. The adapter prevents routes from depending on runtime internals. Also enables testing routes with a mock adapter.

---

## Session Runtime Decomposition

`SessionRuntime` (`runtime/session/session-runtime.ts`) is the top-level coordinator. It creates and wires all sub-runtimes via constructor injection. The runtime is split across focused files in `runtime/session/`:

```
runtime/session/
├── session-runtime.ts            SessionRuntime (coordinator)
├── session-runtime-chat.ts       ChatRuntime (live chat: prepare turn, append reply, manage variants)
├── session-runtime-chat-lifecycle.ts  ChatLifecycleRuntime (create/delete/switch chats, seed openings)
├── session-runtime-chat-order.ts ChatOrderService (in-memory ordered list by lastAccessedAt)
├── session-runtime-store.ts      StoreContainer (all DB stores behind a facade)
├── session-runtime-presets.ts    preset/prompt wiring
├── session-runtime-import-export.ts  import/export
└── session-runtime-dto.ts        snapshot/DTO builders
```

The live-chat **service layer** lives in `domain/chat/`, split by responsibility:

```
domain/chat/
├── chat-application-service.ts   ChatApplicationService — pure CRUD/state mutations that
│                                             don't need an LLM: create chat, append user
│                                             message, edit/delete message, branch CRUD,
│                                             attachment description updates. The "database
│                                             writer" for chat state.
├── live-chat-orchestrator.ts     LiveChatOrchestrator — the generation paths (send /
│                                             generate-reply / regenerate). Composes
│                                             ChatRuntime.prepareLiveTurn → provider
│                                             executor → ChatRuntime.appendAssistantReply,
│                                             delegating mode-specific decisions to a
│                                             ChatModeStrategy (see Chat Modes).
├── chat-mode-strategy.ts         ChatModeStrategy interface + the registered strategies.
├── chat-summary-service.ts       ChatSummaryService — the actual summarization calls
│                                             (manual + auto), uses BackgroundTaskLocks.
└── chat-summary-feature.ts       FeatureModule wrapper registering the auto-summary
                                              EventBus subscriber (see Feature Modules).
```

The split matters: `ChatApplicationService` holds every chat mutation that is a plain DB write, so non-generation endpoints (edit, branch, delete, attachment updates) never pull in the provider executor or prompt pipeline. Anything that calls an LLM routes through `LiveChatOrchestrator` instead.

Domain sub-runtimes live with their own domain:

```
domain/character/character-runtime.ts   CharacterRuntime (CRUD characters, archive, duplicate, promote system char)
domain/persona/persona-runtime.ts       PersonaRuntime (CRUD personas, resolve defaults)
domain/prompt/prompt-assembly-service.ts  PromptAssemblyService (loads context from DB, calls assemblePrompt())
domain/prompt/prompt-resolver.ts        StaticPromptResolver (resolves character, persona, lore entries from DB)
```

SessionRuntime also exposes direct methods for prompt trace history, bootstrap, and `getSnapshot()`.

**Note:** Lorebook CRUD, scripts, provider profiles, presets, assets, AI assistant, and settings are **not** in SessionRuntime. They are handled by dedicated adapters that work directly with stores:
- `LorebookAdapter` → `StoreContainer.lorebooks`
- `ScriptAdapter` → `StoreContainer.scripts`
- `ProviderAdapter` → `ProviderProfileService`
- `PresetAdapter` → `PromptPresetService`
- `AssetAdapter` → `AssetService`
- `SettingsAdapter` → `StoreContainer.uiSettings`
- `MobileAccessAdapter` → `MobileAccessService`

**Why decomposition (not one god class):** Each sub-runtime owns a clear domain boundary. Dependencies flow one way — `ChatRuntime` uses `StoreContainer` but doesn't know about `PersonaRuntime`. The top-level `SessionRuntime` wires them together.

---

## Chat Modes (Strategy Pattern)

`domain/chat/chat-mode-strategy.ts` defines how a chat mode prepares and processes turns. `LiveChatOrchestrator` owns the execution loop (provider call, streaming, SSE, error handling) and delegates only the parts that actually differ between modes to a `ChatModeStrategy`:

```ts
interface ChatModeStrategy {
  readonly mode: ChatMode;
  resolveProvider(input): Promise<{ profile; model }>;  // which provider/model this turn
  onMessageAppended(input): Promise<void>;              // post-append background work
}
```

The `ChatMode` union is declared as `"rp" | "novel" | "group" | "coauthor"`. **Only `rp` is implemented today** — `RpModeStrategy` is a pass-through (uses the caller's provider/model; no post-append work beyond EventBus subscribers). The `novel`, `group`, and `coauthor` cases are type-level stubs: the union is the forward-looking contract for the multimode roadmap (Novel Mode's flat text-completion axis, Group Mode's per-character provider selection, Co-Author Mode), but `getChatModeStrategy("novel")` throws today. New chats default to `"rp"`, and every existing chat reads as `"rp"`. The strategy seam exists so those modes can land without touching the orchestrator's execution loop — they override `resolveProvider` / `onMessageAppended` and register in the `strategies` map.

The `textCompletion` capability flag on each `ProtocolAdapter` (see AI Execution Layer) is the provider-side counterpart: it's the single switch that opts a protocol into Novel Mode's flat-prompt assembler when that mode ships.

---

## Feature Modules & Lifecycle

The server has two composition surfaces. **`SessionRuntime`** is the composition root for the core (chat, character, persona, prompt, providers — always-on). **`FeatureRegistry`** (`shared/feature-registry.ts`) is the plugin surface for opt-in features that extend the app without touching the core wiring.

A `FeatureModule` (`shared/feature-module.ts`) is a self-contained unit that, during `activate()`, can: mount API routes on a Hono sub-router, subscribe to EventBus events, and register UI extensions (message slots, build panels). `FeatureDeps` gives it only `{ events, router }` — deliberately no direct handle on server internals, so features stay decoupled.

```ts
interface FeatureModule {
  readonly id: string;          // "chat-summary", "ai-assistant"
  activate(deps: FeatureDeps): void;   // register routes / events / UI extensions
  deactivate?(): void;          // optional cleanup (mainly for tests)
}
```

Lifecycle: `FeatureRegistry.register(feature)` before activation, then `activateAll({ events, router })` during server startup (after the core is wired). Two features are registered today: `chat-summary` (auto-summary EventBus subscriber) and `ai-assistant` (the AI assistant SSE routes). Both are currently always-on, but the registry is the seam for making features configurable and for adding new background-LLM features (objective, tracker, badge, dream) without modifying the server bootstrap — see [Adding a feature](../guides/adding-a-feature.md).

The EventBus (`@vibe-tavern/domain`) is what connects the two composition surfaces: core runtimes emit events (`message.appended`, etc.), and features subscribe. This is why `RpModeStrategy.onMessageAppended` can be empty — auto-summary is a separate feature listening on the bus, not hard-wired into the strategy.

---

## Core Data Flow: Sending a Message

The most important flow in the system. Every AI generation path (send, regenerate, continue, summarize) follows this shape:

```
POST /api/chats/:chatId/messages/stream
  │
  ▼ RuntimeApiAdapter.sendMessageStream()
  │ resolveActiveProfileOrThrow()
  │
  ▼ LiveChatOrchestrator.sendMessageStream()
  │
  ├─ ChatRuntime.prepareLiveTurn()
  │   ├─ appendUserMessage()           → DB INSERT
  │   └─ PromptAssemblyService.assembleForChat()
  │       ├─ StaticPromptResolver:
  │       │   ├─ Load character, persona, preset from DB
  │       │   ├─ Load lorebooks + entries (scope-filtered, enabled-only)
  │       │   ├─ Load ranged summaries + exclusion ranges
  │       │   ├─ resolveActivatedEntries()       → domain/prompt/lore-activation-engine
  │       │   ├─ executeScripts()                 → domain/scripts-engine/script-sandbox
  │       │   └─ Persist activation + script state (dryRun reads skip both writes — SC-4c)
  │       ├─ Macro resolution ({{user}}, {{char}}, {{scenario}}, etc.)
  │       └─ assemblePrompt()                    → @vibe-tavern/prompt-pipeline
  │           ├─ Build layers (preset, character, persona, lore, memory, history)
  │           ├─ Inject activated lore at configured positions/depths
  │           ├─ Compact history if context budget exceeded
  │           ├─ Sort by position → priority
  │           └─ Filter by AssemblyMode
  │
  ├─ streamProviderExecutor()   (infrastructure/ai/stream-provider-executor)
  │   ├─ resolveModel()               → resolveProtocol(type).resolveModel() — Vercel AI SDK model
  │   ├─ prepareSdkMessages()           → split system/conversation, inject prefill
  │   ├─ buildSamplerConfig()           → infrastructure/ai/sampler-mapper
  │   └─ streamText()                   → Vercel AI SDK → SSE
  │
  └─ ChatRuntime.appendAssistantReply()
      ├─ INSERT assistant message + variant
      ├─ INSERT prompt trace (request payload + provider response steps/body or raw chunks + diagnostic headers)
      ├─ triggerAutoSummary()           → fire-and-forget background
      └─ getSnapshot()                  → full state for frontend
```

> **Known issue:** `getSnapshot()` currently returns a monolithic `SessionSnapshot` on every call — it computes all fields including `contextPreview` (via `assemblePrompt`) and `promptTraceHistory` regardless of what triggered the call. When any prompt trace exists, `contextPreview` is set to `null` (the trace "shadows" the preview). The plan to replace this with per-endpoint response builders (ADR AD-016) is still open on the backend side: the frontend prerequisite shipped in Phase 3.4.1 (absence-aware snapshot pipeline, `reports/tech-debt.md` TD-004), but every mutating backend endpoint still returns a full snapshot.
>
> **Partial exception:** a handful of mutating endpoints already return scoped response types instead of a full snapshot — e.g. `renameChat` returns `ChatListResponse` (`{ chats }`, just the refreshed chat list). These are the early examples of the endpoint-scoped pattern AD-016 proposes to adopt broadly.

**Pipeline order (summary):**

```
Load entities → load summaries → exclude summarized ranges → resolve lorebooks →
activation engine → scripts execute → assemble prompt → LLM call
```

Scripts run BEFORE prompt assembly. They can modify `character.personality`, `character.scenario`, and inject messages via `chat.injectMessage()`. All mutations flow into the assembled prompt.

---

## Mode-Aware Provider Selection (ChatAdapter)

Every generation path (send, regenerate, continue, summarize) routes through `resolveEffectiveProfileOrThrow` in `ChatAdapter` (`api/adapters/chat-adapter.ts`). This is the single chokepoint where the provider profile + model is locked for the turn.

The resolver is **chat-mode-aware**: for `chat.mode === "coauthor"`, it resolves the persisted Co-Author binding (`ui_settings.coauthorProviderId` — the connection whose identity, i.e. endpoint, API key and `coauthor_transport`, the turn runs on) and takes EVERY generation field from that connection's `coauthor_connection_settings` row through `resolveCoauthorGenerationProfile` (domain): model, samplers, reasoning, max output, context budget. The Co-Author path never reads the RP per-model overlay — `bindPerModel` is forced off and `tokenPadding` forced to zero there. All other modes use the RP active profile (`provider_profiles.is_active`) and its `defaultModel`.

**Model precedence** (highest wins):
1. Explicit per-request override (e.g. a regenerate model passed from the frontend)
2. The bound connection's `coauthor_connection_settings.model_name` (Co-Author mode only)
3. Selected profile's `defaultModel`

After the final model is locked on the RP path, the per-model overlay is applied when the profile has `bindPerModel` enabled: the overlay's sampler/context/reasoning fields merge onto the effective profile, and `defaultModel` is re-pinned to the selected model so the overlay data reaches generation. The Co-Author path skips the overlay entirely — its connection row owns the values.

**Fail-closed semantics** — a null or dangling Co-Author binding (provider id absent, profile deleted, or no model resolvable) throws the typed `coauthor_model_required` error instead of falling back to the RP active profile; the frontend maps it to the "choose a model for the Co-Author" state. `ui_settings` is never implicitly written.

**ChatGPT-plan delivery** — `streamResponse` selects SSE deltas or one complete JSON reply from Vibe Tavern to the browser.
RP uses the active model's effective setting, and Co-Author uses its bound connection's independent generation set.
Both paths still call OpenAI Responses with `stream: true` and `store: false`; the JSON path waits for `response.completed` before treating the reply as complete.
Changing Co-Author settings requires an existing profile, not a usable provider credential; sending a turn still goes through activity admission and the exact binding's authorized transport.

---

## Insights Subsystem (Objective & Scene Tracker)

The Insights subsystem holds the two derived-state background-LLM features: **Objective** (chat-scoped, a route/checklist the model steers toward) and **Scene Tracker** (selected-variant-scoped structured scene state). Both reuse the chat-turn prompt pipeline (`getInsightsAssembler("objective" | "scene")` → full character/persona/lore/history/world context under the chat's preset toggles) but strip their own self-injection layer so a derived state never feeds itself back in (see [Prompt Pipeline → Insights assembler](./prompt-pipeline.md)). They are domain services (`domain/insights/`), wired into the runtime, not `FeatureModule`s — their routes mount on the insights sub-router and their auto-triggers subscribe to `message.appended` directly.

### Ownership is the immutable variant, never the index

Every Scene job, coordinator key, API target, stale check, persisted record, and UI action is keyed by `{ chatId, branchId, messageId, variantId }`. `MessageVariantId` is the ownership identity; `variantIndex` is mutable presentation order (delete compacts it) and must never be used as the identity. `Objective` is chat-scoped (one active route per chat); **Scene is target-scoped** — each assistant variant carries its own `SceneTrackerRecord` in `message_variants.scene_tracker_json`. The Scene service is therefore keyed by variant, not by chat.

### Config isolation

Each feature has its own per-chat config under `chat.insightsConfig`: `insightsObjectiveState`/`objectiveConfig` and `tracker`/`trackerEnabled` (`SceneTrackerConfig`). Scene config (the DSL schema, auto-mode, context/injection windows, generation/inject prompts, provider profile + model, schemaHash + revision) is fully isolated from Objective config — editing one never patches the other; the Build → Insights panel emits feature-scoped patches. The stored config revision + canonical schema hash are captured into every generated record for freshness checks.

### Generation freshness — source + config + ownership

Every Scene generation captures `{ variantId, sourceHash, schemaHash, configRevision }` from the live config + variant content **before** the LLM await. After the await, the commit lane re-reads ownership/content/config and **discards** (throws) on schema/config/source drift, wrong-owner, cancelled, or deleted-target output — so a stale result can never overwrite a newer reality. Malformed/parse-error/cancel/provider-failure never clears the prior record: an in-place Update overwrites only on success, preserving the previous-valid record. `isSceneRecordCurrent` (in `scene-cache.ts`) is the single shared freshness rule used by the cache, the prompt injection, and the auto-trigger.

### Derived cache authority

The Scene cache (`scene-cache.ts`) is a memoization of already-validated records — it is never authoritative. The DB column `message_variants.scene_tracker_json` is canonical; the cache is repopulated from it on miss. The frontend `scene-generation-store` is likewise a UX hint, not a correctness boundary: the server coordinator + freshness guards remain authoritative.

### Failure-contained forward-state wait + fallback

Before the next main-model response, the existing live-turn provider-resolution chokepoint makes a best-effort current-Scene attempt for the latest selected assistant variant (via `insights-feature.ts`). It joins an active target job or starts a missing/stale one, then waits cancellably before provider execution. Objective and Scene waits are composed through `composeForwardStateWait` — a `Promise.all` where **each wait is individually failure-contained**: a non-abort error is logged + swallowed, so one auxiliary failure never blocks the main-model response and never cancels the other wait. Scene failure falls back to the latest valid Scene record, or to no Scene when none exists. Aborting the send waiter cancels neither shared job (each `waitForForwardState` detaches on abort). This is why an auxiliary insight failure can never block chat.

### Completion transport (no second RPC)

There is a single completion-refresh endpoint: `POST /api/chats/:chatId/insights/completion-refresh`. Its `target` gained an optional `variantId` (present when Scene-aware). The adapter joins Objective and the exact Scene target job concurrently (same `Promise.all` + failure-containment), revalidates chat/branch/message/assistant/variant ownership **after** the wait, and returns only the matching `{ objectiveState?, message? }` scoped patch — never a whole `SessionSnapshot`. Absent `variantId`, it is the backward-compatible Objective-only refresh. There is **no** second completion endpoint and **no** SSE channel for this.

### Durable history backfill

A backfill regenerates Scene records across existing assistant messages (fill-missing or rebuild). It is backed by a durable server-authoritative run row (`scene_backfill_runs`: chat/branch ownership, mode, frozen manifest, cursor/status, per-item errors, cancel request, timestamps). The client drives start/status/cancel/retry over typed RPC and polls status; a frontend reload reattaches to the run via a persisted runId, and a server restart leaves it resumable (a stale `running` row resumes the unprocessed tail rather than pretending work is active). The loop is fire-and-forget — it reuses `generateForTarget` per item (a normal per-target job, sequential for rate-limit safety) and **never blocks ordinary chat**; only the latest selected target can independently participate in the normal send wait. Retry reprocesses only failed + unprocessed items (succeeded items are never regenerated). Completed canonical records are the durable result.

### Plan-driven goals (story-plan ↔ tracker sync)

The story plan (a chat branch's agent plan, DIRECTOR_MODE_PLAN) can drive the goal tracker instead of the user authoring goals by hand — one module, `services/api/src/domain/director/story-plan-sync.ts` (`StoryPlanSync`), one direction per write, never a cycle.

- **Projection** — `projectStoryPlanGoals(previous, next, objective)` maps a plan save onto goals-mode short-term goals 1:1 (event id → goal id, status carried by id): the premise never reaches the tracker (the long-term goal is always nulled — the RP model sees only the current event), a goal's text is the event title plus the body when non-blank, and a stale editor save never reverts a check (a task whose status did not change against `previous` keeps the tracker's current status for that id).
- **Follow-back** — `followGoalStatuses(plan, objective)` copies goal statuses of matching ids back into the plan and normalizes (two actives keep the tracker's active one): a passed check advances the plan with no model call. The state records the branch it was projected from, so follow-back always targets the right branch's plan.
- **State observer** — `ObjectiveService` takes an optional post-commit observer (`registerStateObserver`, `services/api/src/domain/insights/objective-service.ts`); `StoryPlanSync` registers it at wiring (`services/api/src/server/server-runtime.ts`) and saves the follow-back into the source branch's plan. The lane never awaits it; observer failures are logged and swallowed.
- **Branch reconcile** — every active-branch change (activate, create, delete, the load-time fallbacks) ends with `reconcileActiveBranch`, which re-projects from the ACTIVE branch's plan: switching branches swaps the tracker's goals (and back) without losing statuses; foreign goals (not plan-projected) are left alone. The hooks are late-bound — `ChatApplicationService.registerActiveBranchReconciler`, the one reconciler call site outside the service itself (construction order forbids constructor injection: the service is born before the sync exists).
- **The per-branch story deck & two-mode Wave 5 lifecycle** (DK-3, Wave 5 DK-20–DK-21) — the deck-storage twin of the branch plan, from the same DIRECTOR plan family: the `story_branch_decks` table (`packages/db/src/db-schema.ts` — one row per (chat, branch), both columns hard FKs with cascade, the deck JSON in `content_json`) and the `StoryDeckStore` (`packages/db/src/stores/story-deck-store.ts`, the agent-plan store's twin: full-rewrite save, a malformed row reads as null and the read paths answer the empty deck).
The routes (`services/api/src/api/routes/agent-branch-deck.ts`) are `GET`/`PUT /api/agent/chats/:chatId/branches/:branchId/deck` behind the plan routes' shared ownership check (`chat-branch-ownership.ts`); the PUT validates STRICTLY through `storyDeckSchema` — a bad shape is a wire 400.
Wave 5 extends `StoryDeck` backwards-compatibly with optional `activeMode` (`"events" | "tarot"`), `tarot` (`{ initialized, preset: "major22" | "full78", drawCount, cards }` backed by the Cyrillic-free 78-card catalog in `packages/domain/src/story-tarot-catalog.ts`), `staged` (mixed Event + Tarot cards armed for the next RP reply), and `stagedRevision` (monotonic optimistic-concurrency counter).
A dedicated `message_story_cards` table (migration `0139_kind_the_stranger.sql`, FK cascade on `messages.id`) persists the frozen `MessageStoryCardSnapshot[]` bound to a user message on send (`StoryDeckStore.bindStagedAndConsumeInTx` validates `stagedRevision`, binds snapshots, removes played Event cards from `deck.cards`, leaves Tarot cards untouched, and clears `staged` in one SQLite transaction; stale revisions throw `StoryCardBindError` → HTTP 409 / SSE `code`).
Assembly failure rolls back via `StoryDeckStore.rollbackRelease`; deleting a user message restores any bound Event cards back into the branch deck (`restoreEventCardsFromMessage`); creating a branch copies `message_story_cards` onto the forked user messages (`forkCopyMessageCardsInTx`), and sidechat fork (`branch-sidechat-fork.ts`) copies `cards`, `tarot`, and `activeMode` while stripping unsent `staged` / `stagedRevision`.
Prompt assembly (`packages/prompt-pipeline/src/story-cards-format.ts`, `layer-factory.ts`, `assemble.ts`) reads bound cards ONLY from the trailing user message (`RecentMessage.storyCards`) and emits an ephemeral `story_cards` layer (priority `185`, right beside Dice/Experience — never on earlier turns); Tarot cards serialize as names only (zero meanings/interpretations).
- **Promoting a card to Story Plan** (DK-4a / Wave 5 secondary action) — `StoryPlanSync.playCard(chatId, branchId, cardId, { replaceForeignGoals })` (route `POST …/deck/:cardId/play`, see [api-reference](./api-reference.md)): the card leaves the deck exactly once and enters the plan as a NEW event (a fresh id, the card's title/body, no `at` stamp) that `promoteStoryEvent` promotes to the CURRENT event — the interrupt rule (K3): the interrupted active event turns pending directly after it, so the RP model reads the played twist with its next reply through the ordinary projection.
A branch with no plan (or only an eventless one) gets a born one-event plan seeded from the empty plan's defaults (K6).
Before that first creation the foreign-goals guard runs: a planless branch whose tracker holds goals the plan machinery never drove (`isPlanDriven` false) refuses with the typed 409 `story_deck_foreign_goals` (plus `foreignGoalCount`) unless `replaceForeignGoals` is true.
The deck write and the plan write are ONE unit of work — a single synchronous transaction over the shared DB handle through the stores' `saveInTx` cores (nothing awaited inside, so a throw rolls both back) — while the tracker projection runs after it (it is async and cannot join; a projection failure leaves deck + plan consistent and the next plan write re-projects).
An unknown card id is a typed 404 before any write.
- **The story clock** (DK-2 + DK-4b) — in-story time lives in the Scene Tracker, in semantically marked schema fields (`clock?: "day" | "part" | "label"` — the marker, its validator rules and the canonical field set are documented with the tracker: [scene-tracker.md](scene-tracker.md)).
The ONE branch read is `readBranchStoryClock` (`services/api/src/domain/director/story-plan-sync.ts`): the chat's tracker schema over the branch's latest valid scene record (`MessageStore.getCurrentSceneTarget` — the same reader the scene cache rebuilds from) through the domain's `readStoryClock`; null without a marked schema, a readable record or a valid day, and never stored anywhere — every projection reads it fresh at the moment of the write.
- **The due rule and the observer that moves time** (DK-4b) — one rule in `packages/domain/src/story-clock.ts`, `isStoryEventDue`: an undated event is always due; a dated event is due when the clock exists and its time has arrived (`at <= clock`, the domain's `compareStoryTime` order); with a null clock a dated event is treated as undated, so an absent clock never hides events and every consumer reproduces the pre-clock behavior byte-identically.
The projection (`projectStoryPlanGoals`) leaves a not-yet-due pending event OUT of the projected goals — the tracker never advances into a future event.
Time moves through the tracker's existing per-reply writes, with no extra model call: `SceneTrackerService` fires ONE post-write record observer (`services/api/src/domain/insights/scene-record-observer.ts` — after every successful generate/edit/auto/backfill write, never a deletion or a preview, and with no await added to the Scene lanes), registered at wiring to `StoryPlanSync.advanceByClock` (`services/api/src/server/server-runtime.ts`).
`advanceByClock` guards active-branch-only and clock-non-null, then promotes the EARLIEST due dated event through `advancePlanToClock` (the remaining due events land directly after it in story-time order; `at` stamps are never touched) and lets the result flow through `applyPlan` — save, projection, and the strip learns it through the ordinary plan refresh.
The loop guard is structural: the observer's consumer writes the plan and the goal projection and never a scene record, so it cannot re-fire itself; a second call with the same clock recomputes the same no-op (idempotent).
- **Entry points** — `applyPlan(chatId, branchId, plan)` (normalize-or-422, save, and project when the branch is the chat's active one; an empty plan projects to empty goals and leaves the tracker's enabled flag as is) backs both the branch-plan `PUT` route (the adapter delegates to it) and the `story-plan` proposal's Accept; `insertNextEvent` lands an objective proposal as the next plan event while a plan drives the chat; `playCard` (above) is the deck's entry.
- **The `profile_changed` context event** (DR-12) — every (chat, kind) sidechat profile switch writes a frozen `profile_changed` event beside the messages (writer `services/api/src/domain/sidechat/sidechat-profile-change.ts`): into every active thread's feed when one exists, else parked on `chat_agent_settings.pending_profile_change_json` (migration 0129) and materialized at the next session creation. Uniform for every switch surface (chip, settings dropdown, hand-off row, call-director); user-feed provenance only — the context loader and the compaction service skip it, and it survives reloads through the events route.

---

## Prompt trace storage

`packages/db/src/stores/prompt-trace-store.ts` stores trace payloads losslessly; trace IDs, owners, dates, model/preset names and query fields stay plain.
The three payload skeleton columns (`assembled_layers_json`, `final_payload_json`, `provider_response_json`) and `prompt_trace_chunks.content` are BLOB columns, accepting legacy TEXT during conversion.
`trace-storage-codec.ts` detects Zstd by its magic bytes and uses Bun's built-in level-3 compression; no native dependency or wire-format change is involved.

Strings of at least 256 UTF-16 code units become ordered `{"$vtlist":["<plaintext-sha256>",...]}` references.
`trace-blocks.ts` pins the gear table and cut rule: target 4096 characters, minimum 512, maximum 16384; only the terminal tail may be shorter, and surrogate pairs are never split.
Content-defined boundaries let neighboring history windows reuse blocks despite inserted or removed prefixes.
Strings with unpaired UTF-16 surrogates stay escaped inside the compressed JSON skeleton instead of being normalized by UTF-8 block encoding.
Blocks deduplicate by plaintext hash, and `byte_size` records their compressed byte length.
Legacy `{"$vtchunk":"<id>"}` skeletons remain readable, including documents and chunks with mixed storage versions.
`saveTrace` commits blocks, refs and compressed skeletons in one transaction; reads decompress only requested rows and their referenced blocks.
Latest-trace reads remain SQL `LIMIT 1`; lazy history keeps its SQL limit rather than hydrating every trace.
Forks copy stored columns unchanged and harvest both marker forms to preserve independent ref ownership.

`trace-storage-converter.ts` runs after `Application ready` in the shared runtime wiring for dev, prod, standalone and Android.
It compresses legacy chunks under their old IDs, then atomically converts each trace and rebuilds its refs.
Historical forks can lack inverted refs, so no old chunk is reclaimed until every surviving skeleton has been processed.
The persistent `trace-storage-v2-running` marker suspends ordinary scoped reclamation and the boot sweep during conversion and across interruptions.
The final cleanup removes dead refs and unreferenced blocks in bounded units, then atomically sets `trace-storage-v2` and clears the running marker.
The pass yields after 15 ms of accumulated work between atomic units; a single compression/row transaction can exceed that interval.
A failed or cancelled pass leaves its marker incomplete and resumes next boot; it never drops a trace or silently skips corrupt data.
One summary line is logged on completion, and later boots skip conversion silently.

`trace-storage-vacuum.ts` runs once on the next boot, after stores open but before `Application ready`, while the bind-first placeholder still serves API traffic.
It requires the conversion-complete marker, no running pass and no `trace-storage-v2-vacuumed` marker; successful VACUUM and WAL truncation precede the vacuum marker.
An interrupted/failed VACUUM is retried rather than marked successful.
Later boots keep LC-8's best-effort global orphan sweep, while ordinary deletions use `listTraceIds` plus `reclaimChunksForTraces`, never a request-path global anti-join.
JSONL chat exports serialize message fields only and contain no traces; SQLite snapshots preserve BLOB bytes without a separate trace export.
Future retention/usage tools must report compressed table/index sizes and reclaim only a deletion's candidate chunks; deleting traces remains an explicit user action, not part of conversion.

---

## Lorebook Activation Engine

**File:** `domain/prompt/lore-activation-engine.ts` — **pure function**, no DB access, no side effects.

Takes: lorebooks with entries + recent messages + activation state
Returns: activated entries + updated state

**Why pure function:** Testable in isolation. No mocking needed. Deterministic — same input always produces the same output. The caller (`StaticPromptResolver`) handles persistence.

### Activation Criteria

Each entry is evaluated against:

| Criterion | Description |
|-----------|-------------|
| **Keys** | Primary + secondary keyword matching. Secondary-key logic: `and_any` (≥1 matches), `and_all` (all match), `not_any` (none match), `not_all` (not all match). |
| **Scan depth** | How many recent messages to scan (per-lorebook, per-entry override) |
| **Probability** | Random chance check after inclusion-group resolution, including constants; a live sticky entry auto-passes. |
| **Cooldown / sticky / minimum chat messages** | Cooldown prevents re-activation, sticky keeps an entry active, and `minChatMessages` is ST's absolute message-count gate. |
| **Group weights** | Entries in the same group compete by weight after the optional group-scoring filter. |
| **Character filters** | Activate only for specific characters, or exclude them. |
| **Match sources** | Empty sources scan chat messages; chips can additionally scan character/persona sources, Author's Note, and enabled summaries. |
| **Recursion** | Entries can activate other entries through recursion, including delay-until-recursion levels. |
| **Macro resolution** | Keys use the full macro engine before matching, and surviving content is macro-expanded before recursion and the World Info regex hook. |

Activation state (`LoreActivationState`) is stored as JSON on the selected `chat_branches` row, tracking per-entry activation turn numbers.
Context previews, summaries, and one-shots are dry runs, so they read but do not prune, commit, or persist that state.
See [Lorebooks](lorebooks.md) for scan construction, budget latching, insertion order, outlets, and import/export behavior.

---

## Script System

**File:** `domain/scripts-engine/script-sandbox.ts`

Scripts execute **synchronously** in `node:vm` with 5-second timeout.

### Why synchronous (not async):

1. **Deterministic ordering** — scripts run in `sort_order` sequence. Each script's mutations are visible to the next.
2. **No race conditions** — no `Promise.all()` surprises.
3. **Simple mental model** — scripts can't do async I/O (no `fetch`, no `setTimeout`).

### Script Context API

```js
context.chat.messages          // full message array
context.chat.lastMessage       // getter: last message content
context.chat.injectMessage(content, role?)  // inject system message before model response
context.character.name         // read-only
context.character.personality  // mutable (scripts can +=)
context.character.scenario     // mutable (scripts can +=)
context.lore.activeEntries     // read-only array of activated lore entries
context.state.get(key, default?) / set(key, value) / increment(key, amount)  // persistent state
context.random() / randomInt(min, max) / pick(arr) / weightedPick(entries)   // utilities
```

**Janitor AI compatibility:** Getter-based aliases via `Object.defineProperty` (`last_message` → `lastMessage`, `message_count` → `messageCount`).

**Error handling:** Per-script try/catch. Errors are collected but execution continues to the next script. Script state is persisted as JSON on the `chats` table, keyed by script ID.

### Top-level `return` is a `SyntaxError`

`vm.runInNewContext` parses script bodies as **Program**, not function bodies — bare `return;` throws `SyntaxError: Return statements are only valid inside functions`. Wrap any early-exit logic in an IIFE:

```js
(() => {
  if (context.chat.messageCount < 10) return;
  // ...rest of script
})();
```

Built-in templates that need early exit (`memory`, `dice`) already follow this pattern.

### Built-in Script Templates

**File:** `apps/web/src/components/build/editors/scriptTemplates.ts`

The ScriptEditor offers pre-built templates you can insert with one click:

| Key | Name | What it does |
|-----|------|--------------|
| `relationship` | Relationship Progression | Evolves `character.personality`/`scenario` based on `messageCount` |
| `events` | Scenario Events | Triggers scenario changes from keywords in the last message |
| `memory` | Conversation Memory | Detects hobbies/preferences mentioned in chat and adds them to personality |
| `lorebook` | Dynamic Lorebook | Keyword-triggered backstory injection |
| `advanced_lore` | Advanced Lorebook | Multi-pass activation with priorities, filters, recursive triggers |
| `hp` | HP Tracker | Persistent HP system with damage/heal keywords; uses `context.state` |
| `dice` | Dice Roller (`/roll`) | Parses `/roll dN[+/-M]` in the last user message, caches results in `context.state` for regen-stability. Supports `d%`, multiple dice, and `adv`/`dis` (D&D advantage/disadvantage) |
| `random` | Random Event | 5% chance per turn to inject an ambient flavor event |

#### Dice Roller (`/roll`) — pattern for stable randomness

```text
/roll d20           → 🎲 1d20 → 14   [14]
/roll 2d6+3         → 🎲 2d6+3 → 11   [4 + 4]
/roll 2d20 adv      → 🎲 2d20 → 17   [17] (advantage, dropped 4)
/roll d%            → 🎲 1d% → 78    [78]
```

The script caches results in `context.state` under a key derived from the last message's content+length — **the same input message always returns the same dice values on regeneration**. The cache is per-chat (`scriptState` on the `chats` table). Output is injected as a system message visible to the LLM in trace, not shown in the UI.

This pattern (cache keyed by input content in `context.state`) is the recommended way to implement any "honest" random outcome that must survive regen.

---

## AI Execution Layer

The AI layer is split across two slices: **provider knowledge** lives in `domain/providers/` (complete per-protocol adapter modules plus the exhaustive registry lookup), and the **generation pipeline** lives in `infrastructure/ai/` (executors, sampler wiring, tokenizer, vision).

### Protocol registry — `domain/providers/protocol-registry.ts`

The exhaustive registration and lookup boundary for per-protocol behaviour. Each canonical `ProviderType` (defined in `packages/domain/src/platform-constants.ts`) has one complete `ProtocolAdapter` object in its own protocol module (`openai-compat-adapter.ts`, `google-adapter.ts`, `ollama-adapter.ts`, and so on); `protocol-registry.ts` imports those constants into the exhaustive `Record<ProviderType, ProtocolAdapter>`. Each adapter carries **everything** previously scattered across four hand-synced switch-ladders:

- `capabilities` — capability flags (`streaming`, `nonStreamGeneration`, `abortSignal`, `prefill`, `logitBias`, `samplers`, `textCompletion`). The derived `PROTOCOL_CAPABILITIES` map is exported for compat callers.
- `resolveModel(profile, model)` — builds the Vercel AI SDK `LanguageModel` (chat model) for this protocol.
- `limitations` — human-readable constraints surfaced to the UI.
- `probe / testChat / listModels` — the HTTP shape of that protocol's connectivity probe, test chat, and model-list endpoints.

`resolveProtocol(type)` looks up the adapter. `normalizeProviderType(raw)` (in `packages/domain/src/provider-support.ts`) maps a raw preset id to a `ProviderType` via `PRESET_TO_PROVIDER_TYPE`, falling back to `openai_compat`.

The 7 protocols: `openai_compat`, `anthropic`, `google`, `ollama`, `llamacpp`, `koboldcpp`, `unsloth`. Every protocol has a dedicated `*-adapter.ts` module; native (non-SDK) protocols (`ollama`, `koboldcpp`) additionally keep their `LanguageModelV3` wrappers in those same modules for their native API shapes.

### Model resolution — `infrastructure/ai/provider-executor-utils.ts`

`resolveModel(profile, model)` is the single call site that turns a stored provider profile into a Vercel AI SDK `LanguageModel`. It delegates straight to the canonical registry: `resolveProtocol(normalizeProviderType(profile.providerPreset)).resolveModel(profile, model)`. Capability checks read `resolveProtocol(type).capabilities` directly (or the derived `PROTOCOL_CAPABILITIES` map in the registry). There are no legacy shim layers here — the indirection that used to sit between callers and the registry (the old `mapProfileToSdkModel` / `PROVIDER_CAPABILITIES` wrappers) was deleted once every caller migrated to `resolveProtocol()`.

### Gateway & orchestrator — `domain/providers/`

- `provider-gateway.ts` — public dispatch surface for probe / test-chat / model-list. `normalizeProviderType` → `resolveProtocol(type).<op>`. Plus the `requiresAuthForModels` guard. This is a thin delegator; the per-protocol HTTP shapes live in protocol modules, not here.
- `vendor-registry.ts` — aggregator-specific quirks for OpenAI-compat `/models` responses (OpenRouter, xAI, ElectronHub, Groq, etc.). `resolveVendor(baseUrl)` returns a `VendorAdapter` (match regex, optional `buildModelsUrl` / `extractRecords` / `filterRecords` / `extractCapabilities`). First match wins, else `genericVendor`. Adding a vendor that speaks standard OpenAI-compat = zero new code; a vendor with a non-standard model list = one `VendorAdapter` entry here.
- `provider-orchestrator.ts` → `ProviderOrchestrator.refreshProfileModels()` composes `listProviderModels` + `provider-profile-service` caching + a `defaultModel` fallback.
- `provider-transport.ts` — shared HTTP helpers (URL normalisation, header building, timeouts, `extractChoiceContent`, error wrapping) and the shared types (`ProviderConnectionInput`, `ProviderModelOption`, `ProviderProbeResult`, `TestChatResult`).

**Why a registry:** Adding a native provider is one complete protocol module plus one exhaustive-record entry in `protocol-registry.ts`, not a four-site lock-step edit. See [Adding a new AI provider](../guides/adding-a-provider.md).

### Sampler wiring — `infrastructure/ai/sampler-mapper.ts`

`buildSamplerConfig(profile)` converts stored provider-profile sampler fields into AI SDK arguments. Capability gating comes from `resolveSamplerCapabilities(preset, type)` → `SAMPLER_SETS` (`packages/domain/src/sampler-params.ts`), which defines per-set capability flags (e.g. `openai_local`, `anthropic`, `minimal_reasoning`, `koboldcpp_native`).

- `temperature`, `maxTokens`, and `stopSequences` are sent whenever set.
- `stopSequences` are provider-profile strings; the UI `ChipInput` supports literal `\n`, `\t`, and space shortcuts and stores the parsed characters.
- `seed` is still sent when set, even if custom samplers are disabled.
- Advanced sampler fields are only sent when `customSamplers` is enabled, then routed per protocol: native AI SDK fields, or `providerOptions.<providerName>` for OpenAI-compat locals (Ollama/llamacpp/unsloth), or `providerOptions.koboldcpp` for KoboldCPP's native body params. The per-protocol serialization switch in `buildSamplerConfig` is intentionally kept here — native param *names* genuinely differ per protocol, unlike capabilities which are registry-driven.

### Reasoning effort — domain policy, one serializer, learned fallback

Reasoning-effort control is split into three owned pieces: **policy** in the domain package, **wire serialization** in ONE SDK middleware, and **learning** inside the model oracle. `sampler-mapper.ts` carries no reasoning field — profile-owned reasoning wiring was relocated wholesale into the middleware, so there are never two active serializers.

- **Policy** — `packages/domain/src/reasoning-effort.ts` (`resolveReasoningEffort`). The VT scale is `auto | off | lowest | low | medium | high | max` (`REASONING_EFFORT`), deliberately independent of any vendor vocabulary, so every effort surface offers the same choices even for an unknown model. Outcomes: `auto` (no override sent), `resolved` (a native rung or disable token, with `match: exact | directed-fallback | extremum | disable-token | reasoning-unsupported`), `unknown` (absent/empty ladder, no disable token), or `incompatible` (typed refusal, below). Exact matches always win; intermediate rungs round in the configured direction; `lowest`/`max` select model-relative bottom/top rungs; strict `off` resolves only through reported disable tokens (`"none"`/`"off"`) or `reasoning: false` and never silently falls back to an enabled rung. A stored value the scale does not know (e.g. legacy `"xhigh"`) is surfaced as `incompatible`, never silently normalized to `auto`.
- **Fallback direction** — `reasoningEffortFallbackDirection` (a `ui_settings` column, default `higher`, set in the Network settings catalog block) decides which way an unavailable intermediate rung rounds; `MODEL_ORACLE_DEFAULTS` in `packages/domain/src/model-capabilities.ts` carries the owner-approved defaults.
- **Wire serialization** — `infrastructure/ai/reasoning-effort-model.ts` (`resolveReasoningWirePlan`) maps the resolved policy onto per-protocol wire shapes: the neutral AI SDK `reasoning` setting, `providerOptions.anthropic.effort` for either/or families (output_config.effort, temperature/topK preserved — owner tradeoff 2026-10-04), adaptive thinking for sampling-rejected Anthropic families, Google classic vs Interactions `thinkingLevel` routing, OpenAI Responses `reasoning.effort`, Z.ai `thinking.type`, and disable representations for strict Off. The direct native reasoning paths, including Z.AI Coding, do not use router-sourced effort restrictions as native wire authority. A wire value is not proof of native admission: [Z.AI documents that GLM-5.3 and GLM-5.3-Flash reject `thinking.type: disabled`](https://docs.z.ai/guides/capabilities/thinking).
- **One mount point** — `infrastructure/ai/provider-executor-utils.ts` `resolveModel()` wraps EVERY resolved SDK model with `wrapModelWithReasoningEffort` (`reasoning-effort-middleware.ts`, AI SDK v4 `wrapLanguageModel`). Every generation surface (RP stream/non-stream, Co-Author Chat Completions and Responses, agent/sidechat, stateless assistant, structured interactive calls) resolves models through this one call, so the policy applies once at acquisition with no per-executor branches.
- **Policy authority** — `ProviderExecutionInput.policySnapshot` (`ModelPolicySnapshot`, captured before generation from the effective profile, runtime metadata and global direction) is the frozen authority the middleware reads; when no snapshot was captured it falls back to a synchronous `enrichModelFacts` lookup through the oracle runtime.
- **Honest refusal** — `ReasoningEffortIncompatibleError` (a `ProviderExecutionError` with `invalid_request`) is raised BEFORE dispatch when a choice cannot be represented honestly: model without reasoning support, mandatory reasoning asked to disable, a disable-only ladder, no candidate in the chosen direction, or an unrecognized stored value.
- **Learned fallback** — `infrastructure/ai/reasoning-effort-fallback.ts` (`createEffortFallback`, mounted by the same middleware). On a PROVEN effort refusal — Chat Completions `reasoning_effort` / Responses `reasoning.effort`, HTTP 400/422, param+code evidence naming that exact field, and the refused wire value — ONE in-model retry changes only that wire field, stepping in the configured direction along the reported ladder. Only a successful, accepted completion learns (scope: profile/model/transport/configuration/requested/direction) into the oracle's effort cache and emits the first scoped `effort-fallback` notice; aborted, errored or ambiguous operations never learn. The retry budget is one per acquired model and closes at the first output or stream. Client-visible behavior: the requested choice stays selected, the toast reports requested→accepted, and the accepted mapping is reused on the next turn.

### Logit Bias

Logit bias is model-aware and fail-closed because token IDs are tokenizer/model-local.

- Support is decided by `resolveLogitBiasSupport()` in `packages/domain/src/provider-support.ts`, shared by web and API.
- Router/mixed presets (for example OpenRouter/NanoGPT/Chutes/ElectronHub/Fireworks/SiliconFlow/Together/Perplexity) are disabled because a single profile can target multiple tokenizer families.
- Providers that do not support logit bias at the API level (Anthropic, Google, Groq, xAI, Moonshot, AI21, Xiaomi MiMo, KoboldCpp) are disabled even if a tokenizer exists for counting.
- Unknown models/tokenizers are disabled rather than falling back to `cl100k_base` for bias IDs.
- Each saved logit-bias entry is stamped with the model it was tokenized for; generation only sends entries whose `entry.model` matches the current `defaultModel`.
- Supported direct/local cases require a known tokenizer hint: OpenAI (`o200k`/`cl100k`/`p50k`), Mistral/Nemo, DeepSeek, ZAI GLM, Llama 3, Qwen2, Command R/A, and local OpenAI-compatible servers.

### Streaming

`stream-provider-executor.ts` uses AI SDK 7's `streamText()`. `createMappedStream()` accepts the SDK's typed `TextStreamPart<ToolSet>` stream and exposes orchestrator-facing text, reasoning, progressive tool inputs and tool results. It also captures raw provider chunks and per-step response metadata; tool-call provider metadata survives replay (including Gemini thought signatures).

An `interrupted` finish raises a provider error rather than a successful stop. The orchestrator retains partial output and emits an SSE error. Obsolete stream-field aliases, reasoning boundary markers and the nonexistent `redacted-reasoning` part are not supported; `reasoning-done` carries timing only.

**Diagnostic ownership:** the SDK's default error callback writes the original error to the server console. VT separately writes request-context diagnostics to `send-debug.log` and emits the user-facing SSE error. These are distinct destinations, not duplicate console handlers; keep the SDK callback rather than replacing it with a no-op, especially because debug-file writes are best-effort.

The non-streaming path (`nonstreaming-provider-executor.ts`) uses `generateText()` and awaits the full reply instead.

The custom V3 adapters require their native completion signal: KoboldCPP `finish_reason`, NovelAI `final: true`, and Ollama `done: true`. Unexpected EOF emits an error while preserving partial text; caller cancellation never synthesizes a successful stop. NovelAI's intentional client-side stop matching remains successful. KoboldCPP and NovelAI use `eventsource-parser` for SSE framing; Ollama remains NDJSON.

### OpenAI-Compatible Reasoning

AI SDK 7 natively maps both `reasoning_content` and `reasoning` fields for streaming and non-streaming OpenAI-compatible responses. Provider response bodies pass through unchanged, and consumers read native reasoning parts rather than injecting or parsing a private marker protocol.

### Tokenizer Service

`infrastructure/ai/tokenizer-service.ts` — three-tier token counting:

1. **`js-tiktoken`** — BPE tokenization for OpenAI models (cl100k, o200k, p50k). Fast, accurate.
2. **`@agnai/web-tokenizers`** — WASM/JSON tokenizers for Claude, Llama 3, Mistral, Nemo, Qwen2, DeepSeek, Xiaomi MiMo, GLM-4.6/ZAI, and Cohere Command R/A. Slower but accurate for non-GPT models.
3. **Default/fallback** — prompt token counting falls back to `cl100k_base` and then a rough `length / 4` estimate if tokenization fails.

The fallback is acceptable for context-budget accounting, but **not** for logit bias. Logit bias must have a known tokenizer/provider match or it is disabled.

---

## Outbound Provider Proxy

Provider-bound HTTP traffic (AI SDK generation — streaming, non-streaming, Responses transport — plus adapter probes, model-list fetches, and test chats) routes through **one proxy-aware fetch factory**: `domain/providers/provider-fetch-factory.ts`. The precedence is implemented exactly once there; adapters and executors never re-implement it:

- `direct` → no proxy, plain fetch (existing behavior preserved);
- `proxy` → the provider's selected named proxy — **fail closed** if it is missing, malformed, or uses an unsupported scheme;
- `inherit` (default) → the current global default proxy, or `direct` when no global default is configured.

**Supported schemes:** `http://` and `https://` use Bun's native per-request `fetch(url, { proxy })`. `socks5://` uses a loopback HTTP bridge (`proxy-chain`, `domain/providers/socks-bridge.ts`) so Bun fetch stays the actual client — lazily created, cached by upstream configuration, closed on shutdown. Anything else fails closed.

**SOCKS5 is HTTPS-only and redirect-proof:** a SOCKS5-backed fetch applied to an `http://` target fails closed before any DNS or network access, and automatic redirects are disabled (`redirect: "manual"`) so a provider's `Location: http://...` cannot escape the HTTPS-only guard. The raw 3xx is surfaced to the caller as a failed provider response; local HTTP providers remain usable with `direct`.

**Secret handling:** proxy username/password live in separate DB columns, combined into the proxy URL only at request time, and never appear in errors or logs. Client DTOs expose `hasStoredPassword` only — the password is write-only.

**Intentionally NOT proxied:** GitHub update checks (`server/updater.ts`) and the local API itself. Proxying covers outbound provider traffic only.

**UI:** the Proxy Manager (Tweaks → Proxies, `MasterDetailModal` shell) manages named proxies (CRUD + write-only password + singleton global default); each provider profile carries a three-state selector (Use global default / Direct connection / named proxy) placed after the API key, and the global default selector lives in ProviderModal's stable footer.

**Boundary tests:** `services/api/test/provider-proxy-traversal.test.ts` (deterministic canned proxies: HTTP, HTTPS with a test-only CA, and a maintained SOCKS5 fixture — traversal for both the provider gateway and the AI SDK, streaming, aborts, wrong-credential failure, direct bypass, redirect blocking).

---

## Model Capability Oracle

The oracle is the single metadata authority for per-model capability facts (reasoning support, reasoning-effort ladders, vision, tools, context length). It exists so the universal reasoning scale and context budgets keep working for **unknown** models, without a per-provider capability editor or vendor-specific hardcoding in generation paths. Product stance: unknown is a fact to resolve lazily — it never disables the manual effort scale, and `false`/known context lengths are never lost when merging (see the Model Capability Oracle report for the owner rulings).

**One merge, three sources** — `domain/providers/model-enrichment-service.ts` (`enrichModelFacts` / `enrichModelRecords`) merges per-field with fixed precedence: **documented static map > vendor model-list response > cached catalog facts**; every field carries `sources` provenance (`static | vendor | catalog`).
- The static map (`model-capability-static-map.ts`) holds only facts verified against vendor docs (DeepSeek native thinking vocabulary/vision, Z.ai GLM vision variants) — it is deliberately tiny.
- Vendor facts arrive through the protocol adapters' model-list responses and `extractCapabilities` in `vendor-registry.ts`.
- Catalog facts enter only through the runtime seam below, as a read-only lookup — no discovery call ever starts a catalog fetch.
- Matching rules: prefer the exact qualified identity, then an unambiguous canonical slug within the verified owner, then a documented preset-local alias through the same lookup. A bare id needs a verified preset → owner mapping: `openai`, `anthropic`, `google`, `google_interactions` → `google`, `deepseek`, and both `zai` and `zai-coding` → `z-ai`. For example, `deepseek-flash` has a documented versioned alias; a miss never guesses an owner or renames the vendor's stored/wire id. The local presets excluded by `isCatalogModelPreset` never enter catalog enrichment. The merge preserves higher-priority facts and known `false`; a refreshed catalog may replace its own facts.

**Durable catalog mirror** — `domain/providers/model-catalog-mirror.ts` owns one parsed OpenRouter snapshot: a keyless public `GET /api/v1/models` (no Authorization header, no model-specific query), atomic staged-rename persistence of the raw payload, hydration that re-parses through the shared `parseModelCatalog` (a corrupt file is cold, not a failed refresh), single-flight coalescing, and a 30 s abort bound per attempt. Exactly four displayable failure reasons cross the boundary (`missing-default-proxy`, `fetch-failed`, `invalid-catalog`, `cache-write-failed`) — raw exceptions never do, and the last-good snapshot is always retained on failure.

**Learned effort cache** — `domain/providers/model-effort-cache.ts` persists accepted effort mappings separately from catalog truth: scope identity (profile/model/transport/configuration/requested/direction) + accepted native token + learnedAt; no keys, prompts or model-list rows. Direction is authority — the other direction's learning is never reused, and a model absent from provider listings needs no row. Writes are memory-first (a failed write rejects after the mapping is already learned) and serialized.

**Service and runtime** — `ModelOracleService` (`model-oracle-service.ts`) owns one dataDir-relative mirror and the learned cache: it hydrates without HTTP, publishes typed `status` / `cache-changed` / `effort-fallback` notices, coalesces the whole load-and-re-enrich operation, and re-enriches currently cached cloud rows without another vendor sweep or any profile/model selection change. `model-oracle-runtime.ts` is the process-wide seam (bind/replace/reset/get) mirroring the provider-fetch-factory startup pattern; the unbound default answers every catalog lookup with `undefined` (pure static/vendor enrichment — never a network call), and `bind` refuses to shadow a different bound runtime. `server-runtime.ts` binds the hydrated instance before consumers, registers teardown, and starts optional automation only after successful composition — catalog HTTP never delays readiness.

**Lifecycle — manual-first, opt-in automation:**
- Manual Load/refresh and enabled, due automation are the only operations that authorize catalog network I/O.
- Auto-refresh is **off by default** (`modelCatalogAutoRefresh`, a `ui_settings` column); an opted-in instance waits the remaining freshness interval (`MODEL_CATALOG_FRESHNESS_MS`, 24 h) and rechecks daily, cancelling immediately when disabled while admitted work may finish.
- Disabling automation never discards the retained snapshot — saved facts stay usable with updates off.
- Failures retain usable data and retry on the same interval without blocking an immediate manual retry.

**Proxy** — the catalog GET routes through the same outbound proxy factory as provider traffic (see [Outbound Provider Proxy](#outbound-provider-proxy)) when `modelCatalogUseProxy` is enabled, using the **global default proxy** — there is no per-catalog proxy and no per-request override. No default proxy configured (or unresolvable) fails closed with `missing-default-proxy`.

**Settings feature** — the owned service is exposed through a settings feature (`api/routes/model-oracle.ts`): `GET /api/settings/model-oracle/status`, `POST /api/settings/model-oracle/refresh`, and SSE `GET /api/settings/model-oracle/events` (heartbeat `MODEL_ORACLE_HEARTBEAT_MS`, 15 s). See [API reference — Settings](./api-reference.md#settings). The feature's SSE lifecycle is a counted fork of `agent-run-events-feature.ts` — both headers name it.

**Enrichment consumers** — three discovery projections route through the one service: `ProviderOrchestrator.refreshProfileModels()`, the adapter's saved-profile `fetchProviderModels`, and `model-cache-service`'s `resolveCachedModels`. The saved-profile refresh returns the same enriched facts it persists, with transient vendor display fields such as pricing and description retained in the response. The orchestrator's `defaultModel` fallback row stays deliberately un-enriched, so a transient failure does not pin a one-row capability cache.

**Applying the saved catalog** — both warm startup with a valid mirror and a successful manual or opted-in catalog refresh run the same changed-only projection over existing cached rows. Startup awaits that local projection before serving authoritative profile reads; neither path lists vendor models, and startup does not download the mirror. Cache updates preserve selections and settings, avoid overwriting a newer discovery/edit, and publish only committed changes.

---

## AI Assistant

A separate generation subsystem (`domain/ai-assistant/`) for the lightbulb-icon "assist" actions in the Build editor — generate a script, draft a lore entry, extract lore keys, impersonate a character, import a card from markdown. These are short, user-initiated, result-returning LLM calls distinct from the main chat generation path.

### Eleven modes, one config table

`MODE_CONFIGS` (`ai-assistant-modes.ts`) registers eleven modes. Most are user-facing; `vision_describe` is backend-only (it drives the attachment-description pipeline — see [Vision and Attachment Pipeline](#vision-and-attachment-pipeline)):

| Mode | Output | Reasoning | Purpose |
|------|--------|-----------|---------|
| `lore_entry` | text | kept | Draft a lorebook entry |
| `message_edit` | text | kept | Revise a chat message per the user's request |
| `message_merge` | text | kept | Synthesize one message from variants and preferences |
| `message_tts_annotate` | text | kept | Insert vocal sound tags for TTS narration |
| `lore_keys` | **JSON** | **stripped** | Extract `{ keys, secondaryKeys }` from text; only the parsed JSON is emitted |
| `chat_impersonate` | text | stripped | Write the next message in the user's voice |
| `md_import` | **JSON** | stripped | Parse a markdown card into a structured character JSON |
| `vision_describe` | text | stripped | Backend: caption an attachment (not in the modal) |
| `scene_schema` | **JSON** | stripped | Design a Scene Tracker schema (the tracked shape, not values) |
| `scene_rules` | text | stripped | Extract the author's per-chat Scene Tracker rules |
| `regex` | **JSON** | stripped | Draft one runnable regex rule (pattern, replacement, target, depth) |

The `outputFormat: "json"` modes (`lore_keys`, `md_import`, `scene_schema`, `regex`) buffer the whole response, strip reasoning, then parse the remainder as JSON against a per-mode schema hint before emitting. Text modes stream directly.

### Prompt fallback chain

Each mode resolves its system prompt through the same chain (`resolveSystemPrompt` in `ai-assistant-prompts.ts`):
1. **Active service-prompt profile override** — the profile's stored override for the mode's field (format-agnostic: one override wins over both the json and xml defaults of `scene_schema`).
2. **Default `.md`** — the mode's asset file (format-aware: an xml `scene_schema` request selects the xml variant), re-read from disk on every call, never cached.
The preset JSON (`aiAssistantPrompts`) and the legacy `scriptAiSystemPrompt` column now only feed the one-time preset→profile migration (`preset-to-profile-migration.ts`) — no read path consults them.
Registering `vision_describe` as a real mode (rather than a separate code path) is what unifies this chain across all eleven modes — see [AD-017](./decisions.md#ad-017-vision_describe-as-a-non-user-facing-ai-assistant-mode).

### Runtime

`ai-assistant-stream.ts` is the core runtime: resolve prompt → build pipeline context (`context-resolver.ts`) → `assemblePrompt()` → `streamText()`. It is exposed as the `ai-assistant` FeatureModule (routes: `POST /api/scripts/ai-assistant`, plus the lore/import generate endpoints), which is how the subsystem mounts without being hard-wired into the server bootstrap. Native SDK reasoning and inline `<think>` content reach the reasoning channel in reasoning-visible modes; buffered JSON modes exclude reasoning from the parsed answer. `reasoning-split.ts` handles inline `<think>` tags for the assistant and vision describe pipeline.

---

## Interactive Experiences

The mini-app engine (`domain/interactive/`, contracts in `packages/api-contracts/src/schemas/interactive-schema.ts`). A package is two sources authored in Build mode: **rules** (the `context.experience.register({...})` DSL — `create`/`project`/`actions`/`reduce`, executed in `node:vm` with a DOM-free context surface — not a security boundary, see [Scripts — Confinement posture](./scripts.md#confinement-posture)) and a **visual** (a self-contained HTML document rendered in a CSP-sandboxed iframe, driven through the `VibeExperience` bridge). Live sessions pin the rules source, visual source, and random seed at start; every turn advances through the kernel and journals transitions.

Two execution modes (REALTIME_EXPERIENCE_MODE_PLAN):

- **Turn (default)** — the classic host-driven reducer flow: revisions + CAS, durable `model`/`timer` effects, per-viewer projections pushed to the visual.
- **Realtime** (`mode: "realtime"` + `tickMs` 16..1000 in the manifest) — the round runs INSIDE the sandboxed frame as a fixed-timestep loop (the loop host is bundled into the generated frame runtime): `update(context, dt)` ticks, legality-checked human inputs, `choose`-driven script seats, and a model-seat channel all apply frame-side with ZERO server round-trips during play; everything is recorded in an ordered round log. The host launches the round via `GET /api/experience/sessions/:sessionId/round/config` (pinned rules + numeric seed + frozen state/settings + roster) and the visual finishes it via `finishRound`. `POST /api/experience/sessions/:sessionId/round/commit` then REPLAYS the log through the real kernel against the pinned seed and compares the state hash — mismatch ⇒ typed `422 round_verification_failed`, nothing applied; match ⇒ ONE terminal transition + one chat card. `POST /api/experience/round-model` (session-less, stateless) serves realtime model seats for both the Try-it panel and the live modal host.

The authoring DSL reference lives in `services/api/assets/interactive-rules.md` (loaded live into the copilot prompt); the visual bridge contract in `services/api/assets/interactive-visual.md`.

## Experience Copilot (authoring assistant)

Mounted as the `experience-copilot` FeatureModule; domain code in `domain/interactive/copilot/`. Full architecture: [Experience Copilot](./experience-copilot.md). Key mechanics:

- **Propose-only tool surface** — `write_buffer`/`edit_buffer`/`run_test`/`run_simulate`/`suggest_visual_binding` plus `plan`/`read_plan` (the script-owned agent plan — see [Agent plan mechanic](#agent-plan-mechanic)), `todo` (the session-scoped quick checklist restored in PM-7 — full-list-rewrite, persisted to the thread's `todo_json`; see [Todo mechanic](./experience-copilot.md#todo-mechanic-session-scoped-restored-pm-7)) and `ask_user` (clarifying questions). `read_skill_file` is always on. Rules proposals are sandbox-validated before surfacing; the tool set is per-profile gated (9 toggleable keys).
- **Unbounded tool loop** — `stopWhen: [isStepCount(1_000_000 formality), hasToolCall("ask_user")]`. No profile step cap exists (deliberately removed); the loop runs until the model stops or the user cancels.
- **Ask split-turn** — a question ends the turn (the `ask_user` marker tool-result); the answer arrives as a stream request in answer mode, rewrites the awaiting tool-result row in place (no user row), and resumes the logical turn. Dangling asks self-heal at assembly time with a sentinel string (stored rows never mutated).
- **Skills** — filesystem-scanned `SKILL.md` dirs under `assets/experience-copilot/skills/` (`experience-authoring`, `grill-me`); scanner/catalog reused from Co-Author with an isolated root.
- **Compaction + context meter** — digest-based history folding (never splitting tool-call/result pairs) and persisted context metrics driving the meter UI.

The engine the copilot authors against — kernel, sandbox, durable effects (`model`, `timer`), the visual bridge — is Interactive Experiences, documented in the copilot architecture doc's references and the shared asset references (`interactive-rules.md`, `interactive-visual.md`). The engine now has two authoring modes — the classic turn-based flow and realtime loop rounds (`mode: "realtime"`) — and mode-choice guidance lives in `base.md` plus the realtime sections of the shared assets.

## Agent plan mechanic

`EXPERIENCE_COPILOT_PLAN_MODE_PLAN` — a host-agnostic, script-owned plan the model maintains and the user can edit. It is the DURABLE half of the plan/todo pair (PM-7, owner ruling 2026-10-11: **todo = the thread's session quick checklist; plan = the script's durable document surviving sessions**). Domain shape in `packages/domain/src/agent-plan.ts` (`AgentPlan` = goal + constraints + tasks; at most one `active` task), storage in `packages/db/src/stores/agent-plan-store.ts` (one `agent_plans` row per owner, full-rewrite save, malformed JSON → null + log, never throw).

- **Owner kinds** — `AgentPlanOwner` is a discriminated union with two arms today: `{ kind: "script", scriptId }` and `{ kind: "chatBranch", chatId; branchId }` (the story plan a sidechat branch owns — see [Insights → Plan-driven goals](#plan-driven-goals-story-plan--tracker-sync)). The union remains the extension seam: another owner is one nullable owner column on the host's table + one union arm, with zero changes to the store, tools, or contracts.
- **Tools** — `createAgentPlanTools({ load, save })` (`services/api/src/domain/agent-plan/agent-plan-tools.ts`) builds the host-agnostic `plan` (whole-structure rewrite, object root, returns `{ok, activeTitle?, remaining?}`) and `read_plan` (returns the full plan or `{empty: true}`). The factory has zero copilot imports; the copilot injects `load`/`save` bound to the thread's `scriptId`.
- **Progressive injection** — each turn the assembler injects a `# Plan` system section (`agent-plan-prompt.ts`, pure): header, goal, constraints, every task as `[status] title`, then ONLY the active task's body plus the discipline lines. Bodies of other tasks are deliberately absent (they are readable on demand via `read_plan`) — bounded prompt cost for long plans. An absent/empty plan omits the section byte-identically, and the section survives history compaction (system-level).
- **HTTP** — `GET`/`PUT /api/scripts/:scriptId/agent-plan` run the same `normalizeAgentPlan` validation as the tool, so the user editor and the model write through one contract (two `active` tasks → typed `422`).
- **Locked during streams** — the frontend locks plan editing while a turn streams (see the frontend doc's section); the backend needs no extra guard because both writers go through the same normalize+upsert path.
- **Beside it, the todo mechanic** — `createCopilotTodoTool` (`services/api/src/domain/interactive/copilot/copilot-todo-tool.ts`) is the session-scoped twin: full-list rewrite onto the thread's `todo_json` via the ER-3 store's `updateTodo`. The todo-vs-plan choice guidance lives in the two tool descriptions (todo = the current session's small tasks; plan = durable multi-step work with a goal), so the assembled prompt bytes stay unchanged.

**Adding a new host** (a second AI surface that wants a plan): one owner arm in `AgentPlanOwner` + one nullable owner column on the host's table + pass `owner` (and the host's streaming `locked` flag) to the shared tools/UI. Nothing else changes.

---

## Vision and Attachment Pipeline

`domain/providers/image-description-target.ts` freezes the effective primary model's cached image capability (native, unsupported or unknown) and the saved description policy once per operation.
RP, Co-Author and shared agent hosts use `infrastructure/ai/attachment-media.ts` and `vision-gate.ts`; their image-route advisory projects the same policy without sending the attachment.

| Saved policy | When a separate description runs |
|---|---|
| Only when needed (`when_needed`) | An included attachment has no usable caption and the primary is confirmed not to accept images; unknown capability alone does not authorize a request. |
| Always (`always`) | An included attachment has no usable caption, even if the primary can receive the original image. |
| Manual only (`manual_only`) | Never automatically. Manual description still works with a valid target. |
| Legacy unset (SQL `NULL`) | The old per-profile `visionModel` and describe-if-configured behavior stay in effect until adoption; the migration neither copies nor changes those assignments. |

An adopted target is the exact pair from Settings → Images, resolved with that profile's own protocol, credentials and proxy; clearing it disables automatic and explicit description via that setting without restoring the legacy target.
Missing or ineligible targets are inert and no alternate provider is selected.
Existing or hand-written captions are never overwritten automatically. A native image stays an image (large PNGs may be compressed); a non-native input uses the usable caption as text.
An undeliverable current attachment fails explicitly; history placeholder and prompt-exclusion behavior remain independent, and image capability alone does not authorize native video.
`describeAttachments` uses the `vision_describe` prompt once per missing attachment and persists usable captions through each host's existing attachment-update callback.

### Prompt resolution (unified with the AI Assistant)

`vision_describe` is the backend-only mode in the AI Assistant's `MODE_CONFIGS` — it is **not user-facing** in the modal, but registering it as a real mode means the describe pipeline resolves its prompt through the *same* `resolveSystemPrompt` fallback chain as the other modes (so the Settings prompt editor's `vision_describe` key is backed by a real config, not a phantom). Full mode table and fallback chain in [AI Assistant](#ai-assistant); the rationale for this design is [AD-017](./decisions.md#ad-017-vision_describe-as-a-non-user-facing-ai-assistant-mode). The default `.md` (`services/api/assets/vision-describe-ai-prompt.md`) instructs the model to describe only what is visible, stay sensory/specific, quote in-image text verbatim, and emit **no** meta-commentary ("The image shows…").

### Manual regeneration

Because of the skip-if-described guard, a described attachment is never re-described automatically. Forced re-description is exposed as an explicit user action:

`ChatAdapter.regenerateAttachmentDescription(chatId, messageId, attachmentId)` (`api/adapters/chat-adapter.ts`) —
- Validates the attachment is `image`/`video` and resolves the same exact target as send, even in Manual only.
- Calls `describeAttachments([single])` with the `vision_describe` prompt, **ignoring** any existing description.
- Persists the new description via `updateSingleAttachmentDescription`.

The agent lightbox and explicit character gallery, character avatar and persona avatar actions share the target resolver; their original permission and persistence boundaries stay in place.

### Text files

Text files attach the same way as images but ride a different rail end-to-end:

- **Upload** — `AssetService.upload` checks `isTextMime`; a text file is UTF-8-decoded (BOM stripped) and costed once with the default tokenizer (`tokenCount` rides the response and later the attachment, so the composer chip can show `~N tok.` without re-reading bytes). `TEXT_MIME_TO_EXT` (`domain/attachment.ts`) is the single extension↔MIME table; `resolveAttachmentUploadMime` is the shared browser/server rule that a known text extension wins over the OS's guessed non-media MIME (a Windows `.csv` uploads as `application/vnd.ms-excel`).
- **Prompt injection** — `type: "file"` attachments render as `TextPart`s with the file's **full text** read from the asset store at send time (`vision-gate.ts`). For text files `description` carries the **summary**; when one exists the prompt prefers it over the full text (`summaryTokenCount` tracks its cost).
- **Visibility** — one filter, `filterPromptVisibleAttachments` (`domain/attachment.ts`): ordinary uploads are included when `includeInPrompt` is absent or `true`; explicit `false` excludes. `promptVisibleAttachmentsOf` is the shared stored-row projection (RP + Co-Author history) — no second hand-written derivation.

### File summaries — the attachment actions service

`domain/attachment/attachment-actions-service.ts` owns the three text-file actions — `summarize`, `clearSummary`, `setIncluded` — over a port, not a store:

```ts
interface AttachmentMessagePort {
  find(messageId, attachmentId): Promise<Attachment | null>;
  update(messageId, attachmentId, patch: AttachmentPatch): Promise<Attachment>;
}
```

Each surface supplies its own adapter that resolves message/ownership and persists only the patch: `api/adapters/chat-attachment-actions.ts` (RP chat — message/variant rows) and `api/adapters/experience-copilot-attachment-actions.ts` (agent messages — `attachments_json`). `summarize` loads the full text through the asset loader and calls the profile's model with the one-shot `assets/attachment-summarize.md` system prompt (profile resolution is per-surface: active profile for chat, thread's last pair ladder for agents); it writes `description` + `summaryTokenCount` atomically. Machine-readable errors: `attachment_not_text` (400), `attachment_asset_missing` (404), `attachment_summary_empty` (400). `clearSummary` restores the full text as the prompt representation; `setIncluded` flips the visibility flag.

### Text-only consumers

`renderAttachmentsAsText` (`infrastructure/ai/vision-gate.ts`) is the ONE renderer for consumers that see text only — summary memory (the auto-summary feature reads file text and image descriptions, never bytes) and the RP sidechat's frozen-text view. It never describes images or transcribes audio; old untranscribed voice notes are omitted rather than failing the summary.

### History budget

Files weigh in the history window and the meter: `countHistoryTokens` (`prompt-pipeline/src/history-token-count.ts`) adds `attachmentPromptTokens(message.attachments)` (summary cost when summarized, full `tokenCount` otherwise) on top of the formatted message text — the same number feeds compaction and the trace. The agent side mirrors this in `agent-prompt.ts`'s `estimateHistoryTokens` and the kind compaction subclasses (budget, meter, and digest all see files).

### Agent-side attachments

Agent turns (all three kinds) send attachments like the chat does: `prepareAttachmentMedia` (`infrastructure/ai/attachment-media.ts`) is the single describe/transcribe step ahead of every model call, and `domain/agent/agent-attachments.ts`'s `prepareAgentModelMessages` maps stored attachments to model parts inside the setup-error `try`. The sidechat additionally renders RP-message attachments as text blocks (`sidechat-rp-attachments.ts`, inside `<rp_message>` after the text).

### Type: `Attachment` (`packages/domain/src/attachment.ts`)

```ts
type AttachmentType = "image" | "file" | "video" | "audio";
interface Attachment {
  id: string;            // correlates vision descriptions back to the attachment
  assetId: string;       // stored asset in AssetService
  type: AttachmentType;  // image → ImagePart, file → TextPart (full text/summary), video → frame extraction, audio → voice transcript
  name: string;
  mimeType: string;
  sizeBytes: number;
  description?: string | null;  // vision model caption; audio STT transcript; text-file SUMMARY (written by the summarize action)
  purpose?: AudioPurpose;       // audio-only: "voice" (default) | "music" | "ambient" — only voice is transcribed/injected
  durationMs?: number;          // audio-only: clip length (voice bubble UI)
  includeInPrompt?: boolean;    // visibility — see filterPromptVisibleAttachments; one filter, no second rule
  tokenCount?: number;          // text files: full-text cost, computed once at upload
  summaryTokenCount?: number;   // text files: summary cost (set/cleared with the summary)
  imageGen?: ImageGenSlotProvenance; // image-gen slots only (IG)
}
```

The `type` rewrite `image → file` in path 2 is how a described image becomes a pure-text prompt injection downstream — `resolveMultimodalContent` only sends `image`/`video` typed attachments as actual images.

---

## Prompt Pipeline

**Package:** `@vibe-tavern/prompt-pipeline` — pure function, no I/O, no database.

### Layer System

Prompts are assembled from ordered layers. Each layer has:

| Field | Meaning |
|-------|---------|
| `position` | `before_prompt` → `in_prompt` → `in_chat` → `hidden_system` |
| `priority` | Higher = earlier within position (1000 = system prompt, 100 = history) |
| `injectionDepth` | For `in_chat`: insert N messages from end of history |
| `modes` | Which `AssemblyMode` this layer is active in |
| `sourceType` | `prompt_preset`, `character`, `persona`, `lore_entry`, `summary_memory`, `chat_history`, etc. |

### Default Priority Stack

```
1000  prompt_preset_system        — before all character data
 990  prompt_preset_jailbreak
 950  character_system_prompt     — character's own system prompt
 900  character_base              — name + description + scenario
 890  character_personality
 850  persona                     — user persona block
 500  summary_memory              — chat summaries
 400  retrieval_memory            — RAG hits
 350  prompt_preset_summary       — summary instructions
 300  tool_instructions
 170  prompt_preset_authors_note  — injected at depth in history
 160  post_history_instructions
 150  mes_example                 — mode: always | once | depth
 100  recent_history              — actual chat messages
  50  preflight_compaction        — metadata about compacted messages
```

### Context Compaction

When `contextBudget` is set and history exceeds budget:

1. Reserve `responseReserve` tokens (from provider's `maxTokens`)
2. Calculate `historyBudget = contextBudget - permanentTokens - responseReserve`
3. Walk messages from the end, keeping as many as fit
4. Always keep at least last 2 messages
5. `findSafeCompactionBoundary()` ensures assistant→tool pairs aren't split

### Assembly Modes

| Mode | Purpose |
|------|---------|
| `chat` | Normal user → assistant turn |
| `continue` | Generate next assistant message without user input |
| `regenerate` | Re-generate a specific assistant message |
| `summary` | Summarize chat history |
| `tool_call` | Tool-use generation |

---

## Memory System (Ranged Summaries)

Chat summaries are stored as **ranged records** — each covers a specific message range (e.g. T1–T40) within a chat branch.

**Storage:** the whole record lives in one `chat_summaries` row — range, toggles, source, timestamps, and the summary text itself in the `content` column.
The database is the single copy of summary text; the former `.md` files under `data/summaries/` were retired by the storage unification (moved untouched to `data/backups/pre-unification-<date>/` by the one-shot file-move pass) and nothing reads or writes them anymore.

### Exclusion Filtering

When a summary has `excludeSummarized=true`:
1. Build exclusion ranges from `summarizedFrom`/`summarizedTo`
2. Filter messages whose position falls within any range
3. **Always preserve the last user message** — prevents empty prompt on regenerate

### Auto-Summary

Fire-and-forget background task triggered after `appendAssistantReply()`:
- Config: `enabled`, `everyN` (default 20), `useChatModel`, `excludeSummarized`
- Guards: concurrent run lock per chat+branch, message count threshold
- Creates a new summary covering messages since the last summary's `summarizedTo`
- Range capped at `lastMessagePosition - 1` (excludes last user message)

The dedup-lock + error-boundary pattern used here is the `BackgroundTaskLocks` shared helper (`shared/background-task-locks.ts`). Any background LLM feature that subscribes to chat events and may fire on rapid successive triggers needs it: `runExclusive(key, task)` does an atomic check-and-acquire (no `await` between the `has` check and the `add`) so two concurrent triggers can't both start the same task. Each feature keeps its **own** `BackgroundTaskLocks` instance — an objective run and a summary run on the same chat+branch are independent keys and may proceed in parallel. This is the building block for every feature of this shape (summary, objective, tracker, badge, dream); the feature itself is then wrapped as a `FeatureModule` that subscribes on the EventBus (see [Feature Modules](#feature-modules--lifecycle) and [Adding a feature](../guides/adding-a-feature.md)).

---

## Request Origin Trust Boundary

`server/request-origin-guard.ts` — a fail-closed browser-origin boundary wired before mobile authentication in `app-factory.ts`. It replaces the old global `cors({ origin: "*" })`, which allowed any website to read API responses (including `/api/bootstrap` chat data).

**Default posture is same-origin:** the SPA and API share one origin, so no CORS grant is needed. The gate applies to `/api` and `/api/*`; static SPA HTML and assets are unrestricted.

**Rules, in order:**

1. **Host validation** (DNS-rebinding protection) — the Host/URL host must be loopback, a valid IP literal, or the configured external host; anything else is 403.
2. **Fetch Metadata defense-in-depth** — `Sec-Fetch-Site: cross-site` is 403 unless the Origin is explicitly allowlisted (split-origin deployments are correctly labeled cross-site by browsers).
3. **No `Origin` header** → non-browser client (curl, CLI, server-to-server); mobile-auth enforces the token boundary separately.
4. **Same-origin** request → passes, no CORS headers needed.
5. **Explicitly allowed** cross-origin (`VIBE_TAVERN_ALLOWED_ORIGINS`) → preflights answered directly (204 + allow headers); actual requests get CORS headers appended with `Vary: Origin`.
6. Every other browser `Origin` → 403 at the boundary — not merely stripped of response headers.

**Environment variables:**

| Variable | Meaning |
|---|---|
| `VIBE_TAVERN_ALLOWED_ORIGINS` | Comma-separated exact origins for intentional split frontend/API deployments. Wildcards, credentials, paths, queries, fragments are rejected (silently skipped — fail-closed). |
| `VIBE_TAVERN_EXTERNAL_HOST` | One external hostname admitted by Host validation (scheme/port stripped at parse). |

**Boundary tests:** `services/api/test/request-origin-guard.test.ts` — same-origin desktop and LAN/mobile access works, loopback with a foreign Origin fails, arbitrary DNS-rebinding Host values fail, explicit split origins work, token-protected LAN behavior unchanged.

---

## Mobile Access

Token-based authentication with optional TLS for LAN/Tailscale/mobile clients.

**Flow:**
1. User enables mobile access → backend generates a UUID token
2. Frontend renders QR/copy URLs as `http(s)://IP:PORT/#token=UUID`
3. Mobile browser opens URL → reads token from hash → stores it in `localStorage` (`vibe_mobile_token`) → removes the hash from the visible URL
4. API calls include `Authorization: Bearer <token>`; bootstrap also appends `?token=...` as a fallback for first-load/retry robustness

**Security:**
- Loopback (`127.0.0.1`/`::1`) always bypasses auth
- Remote `/api/*` requests are denied with 401 when no mobile token is configured, so LAN exposure is fail-closed
- Remote clients must provide the current token via `Authorization: Bearer <token>` or `?token=<token>`
- `GET`/`HEAD /api/assets/*` stay public for `<img>` rendering; asset upload/mutation routes require auth
- Token regeneration/revocation is dynamic and invalidates old tokens immediately without server restart
- TLS via self-signed certs is optional (user accepts warning once)

**API base URL:** `apps/web/src/gateway-client.ts` prefers `window.location.origin` when the web app is opened from a non-loopback host but `VIBE_TAVERN_WEB_API_URL` points at `localhost`/`127.0.0.1`. This prevents LAN/Tailscale clients from trying to call their own loopback address.

---

## Backups, Restore and Merge

A backup is one `.vtbackup` file — a zip whose root mirrors the data dir — created and restored by the app itself.
The settings modal's Data section (`apps/web/src/components/settings/backup-restore/`, registered as the `data` section in `apps/web/src/main.tsx`) is its user surface, through the web client `apps/web/src/api/backup-api.ts`.
The domain lives in `services/api/src/domain/backup/`, the swap at the next start in `services/api/src/server/` (`pending-restore*.ts`), and the routes are in the [API reference](./api-reference.md#backups-restore-and-storage-usage).
The recovery screen stages a restore the same way from archives already on disk when a start is refused (AD-033).

### The archive

The layout is a cross-unit contract (`backup-manifest.ts` — changing it is an escalation, not a choice): `manifest.json` at the root, the database as `vibe-tavern.db` at the root, every included data-dir file at its data-dir-relative path with forward slashes, and no directory entries.
The database travels as a consistent single-file snapshot — `VACUUM INTO` through `vacuumIntoWithRetry` (`services/api/src/domain/update/update-db-snapshot.ts`), the core the updater's pre-update snapshot uses — so the live database is only ever opened read-only.
`createVtBackup` (`backup-service.ts`) packs the archive with `Bun.Archive` (Bun 1.5) through the one `packBackupArchive` core the automatic backup shares: every entry is read from its disk file as it is packed, so memory stays bounded on a large install — a 243 MiB peak on a measured 2.97 GB library.
Bun decides per entry how it is stored — deflate for whatever shrinks, store for a small file that does not.
Bun 1.5 has no streaming-output form for an archive, so the zip is written to `<dataDir>/backups/.tmp-vtbackup-<stamp>-<random>.zip` first, inside the excluded `backups/` folder and under the excluded `.tmp-` prefix, then streamed to the download and removed on every exit path; a download therefore needs free space for the archive, and a full disk is refused as `insufficient_space`.
Its snapshot sits beside it at `.tmp-vtbackup-<stamp>-<random>.db` under the same prefix and is removed as soon as the zip carries its bytes.
Archives the earlier fflate writer produced still validate and restore (`services/api/test/backup-writer-parity.test.ts`).
A download is named `vibe-tavern-<timestamp>.vtbackup` by default.

The manifest is written last, because it carries every other entry's size and SHA-256: `formatVersion` (`BACKUP_FORMAT_VERSION = 1`), `kind`, `vtVersion`, `createdAt`, `sourcePlatform`, `secretsIncluded`, `tracesIncluded`, the snapshot's own migration fact (`lastMigrationCreatedAt`, `appliedMigrationCount`) and `skippedEntries`.
The manifest's `kind` says what the archive carries: `"full"` is the whole install the Create button downloads; `"db-only"` — the snapshot alone — is what the automatic startup backup wrote before OF-4.
New automatic startup copies declare `db-files-and-avatars`: the database, the file-only content roots (themes and skills), and the thumbnail and original avatar of each character and persona.
The manifest parser enforces each partial kind's scope: `db-only` carries the snapshot alone, `db-and-files` carries the snapshot and file-only roots, and only the new kind may carry portrait paths.
The validator checks portrait ownership against the archive's database, including references to legacy flat assets.

Everything under the data dir is included by default except `DATA_DIR_EXCLUSIONS` — the one list, in `backup-inventory.ts`; `isExcludedDataDirPath` is the single matcher and folds letter case where the filesystem does:
- `vibe-tavern.db` and its `-wal` / `-shm` sidecars — the snapshot replaces them.
- `backups/` — backup outputs and the updater's snapshots; a backup never re-enters a backup.
- `local-provider-auth/` — the SIWC OAuth vault; install-local credentials never cross installs.
- `mobile-access.json` — install-local mobile access tokens.
- `logs/`.
- `kokoro-model-cache/` and `whisper-model-cache/` — re-downloadable model caches.
- `manifest.json` at the data-dir root — the reserved archive name (a user file of that name is skipped and recorded; a file of that name deeper in the tree is ordinary content).
- any path segment starting with `.tmp-`, at any depth — files mid-write.

A symbolic link is never followed and never archived as a link; every skipped link is recorded in the manifest's `skippedEntries`, so a backup is never silently incomplete.

**The two checkboxes, both off by default.** Both are applied to the snapshot copy only (`scrubSnapshotCopy`), never to the live database:
- API keys off — the five `SECRET_COLUMNS` are nulled: `api_key` of `provider_profiles`, `tts_profiles`, `stt_profiles` and `image_gen_profiles`, and `password` of `proxy_profiles`.
- Traces off — every table of class `traces` is emptied in the copy.
- Either exclusion — after both, the copy is rebuilt once with VACUUM: nulling a column or emptying a table leaves the old cell bytes in the file's free space, and the rebuild is what physically removes them; a keys-off export carries no key bytes in either trace setting, matching its manifest's `secretsIncluded: false`.

The copy is forced to `journal_mode = DELETE`, so the packed snapshot is one self-contained file and no consumer looks for a `-wal` sidecar next to it.
An archive without a manifest is accepted on restore too: a `vibe-tavern.db` at the root or under exactly one top-level folder is a legacy data-dir zip from an install that predates the backup button; its version and date are unknown, and its two flags read as the may-contain direction.
A legacy database that arrives with a committed write-ahead log is reconciled on an isolated copy before anything is excluded or validated (`legacy-wal-reconcile.ts`), so preview, merge and replace all see what the log committed; a log that cannot be folded in never refuses the restore (RV-5a) — the database stands as the archive's own and the preview carries a warning that the last changes may be missing.
The log's own read never refuses the restore either (OF-1): it is bounded (`LEGACY_WAL_READ_BUDGET_BYTES`, 256 MiB), and a log that cannot be sized, opened or read, like one larger than the bound, keeps the archive's own database and answers the same warning — the last changes may be missing.

### Automatic backups

`runAutomaticBackup` (`auto-backup-service.ts`) runs by itself at every server start, after "Application ready", through `scheduleAutomaticStartupBackup` (`services/api/src/server/startup-maintenance.ts`) — fire-and-forget, and only after the trace-storage conversion has finished.
When the newest automatic backup is older than 24 hours it writes `<dataDir>/backups/auto-<timestamp>.vtbackup`, with API keys included and traces excluded.
The scoped walker carries themes and skills; portrait collection probes exact filenames and referenced legacy assets without walking galleries.
Archive portrait folders are keyed by stable owner ID rather than by a character's mutable display-folder name.
Restoring such a copy swaps the database and the roots' content, and a local file inside the roots the copy does not carry moves aside, never deleted; archives written before OF-4 carry the `db-only` kind and restore as they always did, the database alone.
Then count-based retention runs, oldest first, down to the keep count; the settings are `ui_settings.auto_backups_enabled` (default on) and `ui_settings.auto_backup_keep_count` (default 5).
Three rules hold because this code runs unattended against the user's real data: the live database is opened read-only at most; the archive is written under a `.tmp-auto-` name and renamed only when complete, and retention runs only after that — a failed write never costs a backup; and the only files retention ever deletes are files directly in `backups/` whose whole name matches this module's own `auto-…` pattern.
No failure is thrown: every outcome, a failure included, is logged.

### The inventory and its guard

A new table or folder is carried by a backup automatically; what does not carry automatically is the knowledge of what each table *is*.
`backup-inventory.ts` is the one classification:
- `BACKUP_TABLE_CLASSES` — how a table behaves in a merge: `content` (merged per root entity), `singleton` (the current install always wins), `local` (install-local state that never transfers) or `traces` (behind its checkbox).
- `ROOT_ENTITIES` — the whole-unit boundaries a merge works on: each root table, the tables cascade-owned by it, and the columns that reference its ids.
- Reference sites — every column that points at a root's ids: a foreign key, an FK-less soft pointer, or a polymorphic junction with its discriminator.
- `NON_ENTITY_ID_COLUMNS` — `*_id` columns that deliberately hold external ids, each with its reason.
- `SECRET_COLUMNS` and `DATA_DIR_EXCLUSIONS`.

`backup-json-columns.ts` is the verdict table for ids stored inside JSON: every JSON-storing column of every `content` or `traces` table either declares the shape of the references it carries (rewritten by a merge) or a named reason why it carries none.
The guard — `findBackupInventoryViolations` and `findDataDirExclusionViolations` in `backup-inventory-guard.ts`, run by `services/api/test/backup-inventory.test.ts` over the freshly migrated schema — turns unclassified schema growth into a red test.
The guard also fails on a new key-like column of an already-classified table — one ending in `_id`, `_ref`, `_key`, `_uuid`, `_guid` or `_uid`, or bearing a declared secret's own name such as `api_key` or `password` — until a reference site, a `NON_ENTITY_ID_COLUMNS` verdict or a `SECRET_COLUMNS` entry settles it, so a future secret cannot ride into a keys-off export unnoticed.
[The migration guide](../DATABASE_MIGRATIONS.md#backup-classification-the-inventory-guard) says what a new table, `*_id` column or JSON column must bring.

### Restore, step by step

**1. Upload.** An archive is too large for one request — Bun caps a request body at 128 MB and Vibe Tavern deliberately sets no override — so the web client slices it into 8 MiB chunks (`RESTORE_UPLOAD_CHUNK_BYTES`).
`upload-staging.ts` appends each chunk to `<dataDir>/backups/staging/<uploadId>/archive.vtbackup`:
- the server issues the upload id and validates its exact UUID shape before any path is built from it;
- a chunk's `offset` must equal the staged file's current size — a mismatch is a `409` carrying the current size, which is the client's resume point — and one chunk may be at most 16 MiB (`MAX_UPLOAD_CHUNK_BYTES`);
- `complete` verifies the declared size and the SHA-256 of the whole file, hashed in one streaming pass; a mismatch removes the staged upload.
- A lost answer is not a lost upload (RV-13): when the reply to a chunk never arrives, the client sends the chunk again from the server's own number — the `409` of a mismatched offset carries the staged file's current size — and never hashes the whole file a second time; a connection lost mid-upload and a file that cannot be read are two retryable states of the Data section, each with its own sentence.
- A storage failure is named as one (`storage-errors.ts`, RV-5b): a disk error during extraction, preparation or the write of the database's inspection copy (OF-1) is never reported as a malformed archive, and room is asked for before it runs out — a capacity refusal names the numbers and refuses only what would fail anyway; a restore point that does not fit is skipped, never a refusal.

Abandoned uploads never survive a restart: `sweepStagedUploads` removes every direct child of `backups/staging/` that no live pending-restore marker references and that the running process itself did not begin, once per boot (RV-3, OF-2) — a kept marker's staged extraction is the next start's swap material, and a boot that finds such a marker refuses before readiness, so the sweep only ever runs on a resolved install.
An upload this process started stays for the whole process (a process-lifetime set of ids beside the marker rule): it is being written, or already verified and waiting for the validator or the restore staging, so one begun between readiness and the sweep is not deleted under its client; one that was never consumed is the next boot's leftover.
After a start that set a damaged marker aside (step 6), the sweep also removes the abandoned staged extraction: the disk proved no swap began, so nothing references it — the set-aside file, the restore point and the archive it was staged from stay (RV-3b).
After a start made anyway over a damaged marker (the user's confirmed choice, OF-6) the sweep takes the staged extraction for abandoned too — the marker that referenced it is set aside; the archive it was extracted from always stays, and the start's record in the Data section says the replacement may have reached the database.
The restore extraction's own leftovers are swept by `sweepRestoreExtractionLeftovers` in the same module, scheduled once per start between the pending-restore hook and the store open (`scheduleRestoreLeftoverSweep` in `startup-maintenance.ts`): the `.tmp-restore-item-<id>` and `.tmp-reconcile-<id>` folders a process death left in the middle of a rollback fallback or a reconcile, and the marker's temporary `.tmp-pending-restore.json` — each an unpacked copy of the install that no list shows — are removed, and nothing else is.
No link is followed, and no `replaced-<timestamp>` folder, archive, set-aside file or staging child carries one of those names.

**2. Validation.** `validateStagedBackup` (`backup-validator.ts`) treats an uploaded archive as untrusted and checks it in full before anything else happens to it: a safe unzip through the one extractor; the shape (a manifest archive, or a legacy zip); the exclusion drop, every dropped entry reported with its reason; the checksums (every manifest entry's size and SHA-256, and every remaining file must be listed); the database; the schema version; the merge analysis.
The database is inspected on a byte-identical temp copy: opening the extracted file itself — even read-only — would make SQLite create `-wal`/`-shm` sidecars inside the extracted set.
A snapshot whose schema is newer than the running install's is refused (`schema_newer`); an older or equal one is accepted and upgraded at restore.
The live database is never opened for this — the running install's migration journal arrives through an adapter seam.
The result is the preview: version, date, entity counts per root, the two flags, the dropped entries and the merge analysis; a refusal removes the extraction.

**3. Merge analysis.** `analyseStagedBackupForMerge` (`backup-merge-analysis.ts`) brings the staged snapshot to the current shape on its own temp copy — the `createDb` migrations and the two storage passes, with the staged tree as their data dir — and compares it with the current database, opened read-only.
Each root entity of the backup is counted `new` (only in the backup), `identical` (on both sides, no differing row) or `conflict` (on both sides, at least one differing row) — per root entity, never half an entity.
Roots that are never merged — the traces family, the `assets` pseudo-root — carry zeros.
A chat present on both sides is read by its branches before it is counted (BR-12c, "The branch-aware chat merge" below): the branch planner's comparison gives it its kind, the `chats` entry carries three more counts for it — `added`, `branchConflicts`, `chatWideConflicts` — and its `identical` counts the chats whose backup is merely older too.
The engine classifies a chat from the same comparison, so the preview and the apply never disagree about a chat.
The analysis has no asset-file facts: a chat whose only difference lies in attachment files still counts as a conflict there, while the apply may call it an addition — the preview asks where nothing is lost, never the other way round.
User themes and file-backed skills take part in the same comparison (RV-9, `merge-file-plan.ts` and `merge-file-inventory.ts`): the `themes/` folder and the skill folders of the coauthor, the experience copilot, the agent script and the agent sidechat are compared file by file — new, identical or conflicting — and the single conflict choice decides them together with the entities.

**4. Staging.** `stageReplaceRestore` (`restore-service.ts`) writes nothing live while the server runs — only inside the excluded `backups/` tree:
1. The archive is validated in full again: a refused archive must never cost a restore point.
2. The restore point — `backups/pre-restore-<timestamp>.vtbackup`, the complete current state with secrets and traces included, because it exists to lose nothing — is written inside the staging tree, verified by the same validator in place, and only then renamed to its final name.
3. Retention keeps the newest `RESTORE_POINT_KEEP_COUNT` (3) restore points; the only files it deletes are files directly in `backups/` matching the restore-point pattern, and never the one a live pending-restore marker names (RV-3: that file is the swap's rollback fallback).
4. The marker `backups/pending-restore.json` is written last, under a `.tmp-` name and then renamed — a marker without a verified restore point would send the next start into a swap it could not roll back.

A merge does not stage: it applies to the working installation while the server runs (the next block).
One staging runs at a time under one hold (`restore-hold.ts`): a staging begun while another is in flight, or while a live merge applies, is a `409` `staging_in_progress`, and one begun while a completed staging still awaits the exit is a `409` `restore_already_staged` — a live marker is never replaced and its material is never overtaken (RV-6).
While a completed staging holds the exit grace, the restore-hold middleware refuses data-changing requests with a named `503` `restore_staged_awaiting_restart`, so no write can land after the snapshot the next start will swap in.

**The live merge.** A confirmed merge lands in the working installation while the server runs (`applyLiveMergeRestore`, `services/api/src/domain/backup/live-merge-restore.ts`, BR-13 — the owner's decision of 2026-12-16: a merge applies without a restart, and the interface is blocked while it runs).
No marker is written and nothing exits; a replace keeps its restart above.
The order:
1. The validation with the merge analysis runs under the hold's `preparing` state: the server serves normally.
   The schema-upgraded snapshot copy is kept for the engine (`keepMergeCopy`) — the analysis has already brought the staged tree to the current shape, and a second pass over it would fill nothing.
2. The hold passes to `applying` (`beginRestoreApply`): from here every data-changing request is refused with the named `503` `restore_merge_in_progress` (`services/api/src/server/restore-hold-middleware.ts`); reads, the health check and the backup routes still answer.
3. The server's busy answer is read again (`services/api/src/server/server-busy.ts`): a generation or a run that started during the validation refuses the merge with `409` `merge_while_busy`, before anything is written.
   The adapter reads the same answer first, before any long work: a run would go on writing from state older than the merge.
4. The restore point is written and verified through the one writer, and retention runs — before anything reaches the working database.
5. The engine writes into the working database itself (`writeIntoLiveDatabase`, below): one transaction covers the classification reads and the writes, and a refusal rolls the file back to exactly what it was (`merge_apply_failed`).
6. The media and file operations are derived against the staged tree and applied at once by the start-up hook's own appliers, reached without a marker (`services/api/src/server/live-merge-ops.ts`).
   Live content an operation overwrites moves aside into a `backups/replaced-by-merge-<timestamp>/` folder — a name of its own kind, so the Data section's list tells those files from a replace's prior install and the start-up swap's scan never meets them under the swap's name — never deleted.
   A failed operation is recorded by name on the outcome (`failedFiles`): the rows are already merged, and the database is never unwound for a file.
7. The library-changed signal fires ([What the server keeps in memory](#what-the-server-keeps-in-memory-about-the-library)): every holder of merged content drops what it holds while writes are still refused, so no request reads a stale holder after the release.
8. The accounting and the outcome are written through `writeResultBestEffort`, awaited before the route answers.
   The staging gate completes the run as `applied` — the hold never passes through `staged` — and the merge's `finally` releases it to `idle` whichever way the run ended; the progress record ends with it.

**5. The exit.** Only after a completed replace staging does the route end the process through the updater's path (`shutdownAfterUpdate`), after a 1.5 s grace (`RESTORE_EXIT_GRACE_MS`) so the answer reaches the client first.
A merge never exits: its route answers `{ restartRequired: false }` on a serving server, and the Data section reloads itself onto the recorded outcome.
The process exits with `RESTART_REQUESTED_EXIT_CODE` (75) — the restart request — and never starts itself again (AD-011): the Android launcher reads that code and starts the server once more on the same thread, a container with the shipped `restart: unless-stopped` policy comes back on any exit, and the standalone desktop build waits to be started by hand.
A refused staging never exits — the server keeps serving so another archive can be picked.

**6. The swap at the next start.** `applyPendingRestore` (`services/api/src/server/pending-restore.ts`) is step 7 of the boot (see [Entry Points](#entry-points)): awaited before any connection to the old database exists and before the staging sweep — which spares what a live marker names (RV-3) — runs after readiness.
With no marker it is a no-op.
- A marker the hook cannot act on — content that does not parse, a shape or path the gate refuses, or a file that exists but cannot be read — is decided by the disk, never by the damaged file's word (`services/api/src/server/pending-restore-damaged-marker.ts`, RV-3b): when the live database stands and every `replaced-<timestamp>/` folder in `backups/` is the one the recorded applied outcome names, no swap can have begun.
  Then the damaged file is renamed to `backups/pending-restore.json.set-aside-<timestamp>` (never deleted), the outcome is recorded `failed` with its reason and the set-aside file's name, and the start is an ordinary one — a user is not kept out of a whole install by a damaged instruction file.
  Anything else keeps the start refused exactly as before: a missing live database, a replaced folder no applied outcome names (a swap that began, or kept prior installs older than the recorded one), a listing that cannot be read, or a rename that fails.
  Over that refused start the recovery screen offers the user the choice (OF-6, the owner's decision of 2026-12-13 with an explicit confirmation): while the live database stands and the marker is still damaged over swap material the disk cannot explain, the confirmed Start anyway (`POST /api/recovery/start-anyway`) reads the disk again, sets the damaged file aside through the same rename, records `failed` with the reason `damaged_marker_start_anyway`, and runs the start again in the same process; nothing else moves, and the Data section shows the record as the sentence that says the replacement may have reached the database (`findDamagedMarkerChoice`, `startDamagedMarkerAnyway` in the same module).
  The choice is never offered while the live database file is missing, after the failed attempt opened the store, while an exit is pending, or for a start that was not refused over a damaged marker — the screen never offers what the route would refuse.
  While the damaged file still stands under its own name, every sweep, retention and the prior-install removal treat the restore as live and spare its material; under the set-aside name no lister, sweep or retention rule matches it, and it stays there for inspection.
- `gateMarker` (`services/api/src/server/pending-restore-marker-gate.ts`) checks every marker field that is about to become a path before anything moves — the file is server-written, but its consumers trust nothing.
- Every item is swapped by rename, never a copy: the current content moves aside into `<dataDir>/backups/replaced-<timestamp>/` first (`services/api/src/server/pending-restore-swap-item.ts`), then the staged item moves into place.
- A replace also moves aside local files within its declared scope that the archive does not carry, never deleting them.
  A `db-only` archive swaps only the database; a `db-and-files` copy adds the file-only roots; a `db-files-and-avatars` copy also applies journaled portrait-file moves, matched to the current folder by owner ID.
  Partial portrait moves never replace a whole character or persona directory and leave galleries and other media in place.
- A merge marker written by an older build swaps the merged database and applies its media operations (`services/api/src/server/pending-merge-media.ts`): the character folders, persona folders and flat `assets/` files of the entities that arrived, a re-identified character's folder landing under its new name with its identity file (`.vt-storage-id`) already rewritten in the staged tree.
  A merge never moves aside the files it did not bring — it touches only its own items.
  Since BR-13 a merge applies live and writes no marker; the hook keeps this path for the markers that already exist.
- The database's `-wal`/`-shm` sidecars travel with the database file, and a stale sidecar left by a crashed pass is moved aside before the new database lands.
- The journal in the marker records each completed move, but each item's state is derived from file existence, so a crash at any point leaves a state the next start brings to exactly one whole state — resumed forward, or rolled back.
- On a failure the journal is replayed in reverse; where a rename back fails, the item is restored from the restore point.
  A clean rollback removes the marker, the staged extraction and the emptied replaced folder and records `rolled-back`; a rollback that fails for an item leaves the marker in place so the next start resumes, and records `failed`.
- A start that finds the marker still live after the hook ran — the install stands between two whole states of a restore — refuses before the restore-point gate or any store opens and serves recovery mode with the reason and a retry (RV-3); the retry re-runs the start, the hook resumes under the journal reconciliation, and a start that reaches one whole state boots as usual.
  The refused start reports the hook's outcome as its `pending-restore` event before the throw, so the recovery screen says the restore of this start did not go through — never that the data was untouched.
- A staged set that cannot be read at all is refused with `staged_set_missing`, and one that no longer holds its database with `staged_db_missing`; both are refused before anything moves, and when no swap had started the outcome is recorded `failed`, the marker goes, and the install starts as it is.

The outcome is always written to `<dataDir>/backups/restore-result.json` (`services/api/src/server/restore-result.ts`) — `applied`, `rolled-back` or `failed`, with its reason — which `GET /api/backup/restore/status` and the recovery status serve; the hook never throws into the boot sequence.
After a successful swap the `replaced-<timestamp>/` folder stays where it is.
An applied merge outcome carries its accounting (`mergeAccounting`, `merge-accounting.ts`, RV-11): how many entities were inserted, overwritten or kept as a second copy, which files moved, what was skipped and why, and the dependents that arrived with a promoted parent — the numbers the Data section shows at once after a live merge, and after the restart for a marker the hook applied.
A replace staging whose copy was overtaken by a later write carries that fact on its record (`library_changed_after_copy`), so the outcome notice can say the result may differ from the preview — a stale result is never applied without a word.
A live merge has no copy to overtake and records neither that fact nor a drift reason.

### The merge

`applyMergePolicies` (`backup-merge-apply.ts`, with `merge-apply-result.ts`, `merge-apply-statements.ts`, `merge-apply-insert.ts`, `merge-apply-skip-pass.ts`, `merge-apply-arrivals.ts`, `merge-apply-dependents.ts`, `merge-chat-branches.ts`, `merge-chat-branch-keep.ts` and `merge-json-rewrite.ts`) merges the schema-upgraded backup snapshot into a destination it is told: the working database itself when the caller names the live destination (`writeIntoLiveDatabase`, BR-13a) — the only caller today, the live merge — or, by default, a `VACUUM INTO` copy of the current database, the engine's shape before BR-13, which no restore path uses now.
The user makes ONE conflict choice, and it applies to every conflict per root entity:

| Policy | Entities only in the backup | A conflicting entity |
|---|---|---|
| `keep-current` | arrive | stays as it is — nothing of it arrives; for a chat, what the backup merely adds still arrives (the branch-aware chat merge, below) |
| `take-backup` | arrive | its own family rows are replaced by the backup's; its root row is updated, never deleted; a chat keeps the branches only the current side has (below) |
| `keep-both` | arrive | the backup's copy is inserted beside the current one under a fresh id |

- A root row is never deleted: its `ON DELETE CASCADE` would reach other families — deleting a character would cascade away the user's current chats with it.
  What a scoped replace still takes with it are the rows whose own foreign keys point into the replaced family (the traces of replaced messages, the copilot thread bound to a replaced branch); they are preserved by the restore point and are not counted in the result.
- `keep-both` gives the arriving copy a fresh id, re-ids every colliding family-row id too, and rewrites every ARRIVING row's references through the inventory's reference sites — columns and JSON documents alike.
  Rows of the current install are never rewritten, so the entity the user kept keeps every reference pointing at it.
- Columns recorded as frozen history — a trace shows exactly what was sent — are declared non-entity on purpose and are not rewritten; the verdict table names each with its reason.
- Identical entities write nothing; singletons and install-local tables are never touched; traces follow the flag — a backup taken without traces leaves the current traces untouched.
- A backup made with API keys off does not claim to carry them: a `take-backup` update preserves the current secret values.
- An arriving entity whose family references a row that will not exist in the merged database skips whole — root row and family together — and is counted in the merge accounting the outcome record carries; nothing is skipped silently.
- Mutually dependent arrivals are decided together (RV-7, `merge-apply-skip-pass.ts`): a group whose members depend only on each other and on the backup arrives whole, and a group with a member that truly cannot arrive is skipped whole with every dependent counted.
- Dependents are accounted for before a parent is replaced or re-identified (RV-8, `merge-apply-dependents.ts`): identical traces and agent threads that already exist on the current side are promoted to follow the copy that stays, arriving dependents are reattached to their exact copies, and a dependent that cannot be resolved is counted as lost — never given a guessed substitute.
  The replaced chats' traces are captured into a temporary table and read back in batches of 500, so a large merge never holds them all at once.
- Every discriminator the inventory declares for a junction comes from its domain constant — the regex links carry `preset` and `character`, the TTS and image-generation links their own kinds — so a `keep-both` rewrite matches the value the rows really hold.
- User themes and file-backed skills follow the same three policies (RV-9, RV-10): their planned operations are applied with the merged database by the same move-aside-then-in primitive — at once by a live merge, and by the start-up hook for a marker an older build wrote; `keep-both` lands a differing file beside the current one under a fresh name (`-2`, `-3`), and a file the archive does not carry is never moved aside.
- The write phase is one transaction with deferred foreign keys, opened with `BEGIN IMMEDIATE` before the classification reads for both destinations: a reference nobody rewrote fails at commit and the merge refuses with `merge_apply_failed` — a copy destination is removed, the working database is rolled back to exactly what it was — never half-installed.
  The two rituals of a packed copy, the journal-mode switch and the removal of a failed copy, never touch the live file: they would take the working database out of WAL.

### The branch-aware chat merge

A chat is merged by its branches, not as one row set (BR-12): a branch materializes its whole history, so each one stands alone — only the fork anchor points into its parent.
The branch planner (`merge-chat-branches.ts`) draws the plan and, from the same comparison, gives every chat present on both sides its kind: `identical`; `no-op` — rows differ, but the backup brings nothing the current side lacks; `addition` — the backup adds to the chat and changes nothing the current side has; or `conflict` — in a branch (a tail beyond the common messages on either side, another selected reply followed by play, an earlier message edited on one side), in the chat itself (its own row, its chat-wide rows, a tree that cannot be read), or both.
The analysis counts by that kind and the engine classifies by it; only the plan depends on the policy.

| Policy, for a chat | A branch only the current side has | A branch only the backup has | A branch changed on both sides |
|---|---|---|---|
| `keep-current` | stays | arrives in the same chat — anchored where the backup has it, or, when it forks inside a tail that does not arrive, as a separate branch of its parent anchored at the parent's last common message, its history whole | does not arrive |
| `take-backup` | stays, with everything hanging on it | arrives through the replacement | the backup's version replaces the current one's |
| `keep-both` | stays | arrives in the same chat | becomes another branch of the same chat, anchored at the last common message |

- A chat that is not a conflict is never replaced: a `no-op` chat is left as it is, and an `addition` chat receives its rows under every policy and counts as added.
- Unused rerolls on a shared reply arrive on their message under every policy; the local selection is kept — an arriving variant is never selected.
- A backup branch that is merely older than the current one — every message of it already stands on the current side — is an equal history: it adds no copy under `keep-both`.
- A difference in the chat itself — its title, its chat-wide rows — is decided whole by the policy: `keep-both` copies the chat, `take-backup` replaces it, and `keep-current` keeps the chat's own row while what the backup adds to it still arrives.
- The one case `take-backup` refuses: a branch only the current side has whose fork anchor the replacement would delete — the refusal is `merge_branch_anchor_lost`, with the branch's label in `details.branch`, thrown before anything is written, and its sentence names the two ways out.
- `merge-chat-branch-keep.ts` holds `take-backup`'s narrowed delete and that refusal; `merge-apply-arrivals.ts` decides which entities arrive; the dependents of what arrives follow it under every policy (`merge-apply-dependents.ts`).
- The same archive a second time recognizes its own copies: the analysis counts what was brought as identical, and the merge writes nothing.
- The scenario matrix pins every scenario under every policy, cell by cell (`services/api/test/branch-merge-matrix-*.test.ts` over `services/api/test/fixtures/branch-merge-matrix-fixture.ts`); `branch-merge-chat-kinds.test.ts` carries the kinds and the preview's agreement with the apply, `branch-merge-keep-branches.test.ts` the keep and the refusal, `branch-merge-incoming-branches.test.ts` the arrivals.

### Restore from the archives list

`recovery-staging.ts` serves two stagings of an archive already on disk: `stageHealthyArchiveRestore` is the Data section's archive list on a healthy server, and `stageRecoveryRestore` is the recovery screen's emergency staging.
`listRestorableArchives` lists every `.vtbackup` file directly in `backups/`, newest first by the moment each was taken (`archivedAt` — the stamp in the file name when it carries one, else the file's modification time).
Since OF-7 every row also carries `manifestKind` — the copy's declared scope, read from the archive's central directory without extracting it and validated through the shared manifest parser.
The list distinguishes `db-files-and-avatars` from earlier `db-and-files` and `db-only` automatic archives.
A manifest that cannot be read or cannot be trusted (an absent one — a legacy or foreign archive —, a malformed archive, a manifest the parse refuses) answers `null`: the row stays listed, and the interface falls back to the sentence that says the content is checked when the copy is chosen.
`stageRecoveryRestore` hard-links the chosen one into the validator's layout, validates it in full, and writes the marker last with `origin: "recovery"` and `restorePoint: null`.
On a healthy server the same path makes a fresh, verified restore point first (RV-4): a restore from the list is an ordinary restore, only picked from a file already on disk, and its rollback has the same fallback.
Emergency recovery — the start was refused and the current state could not be archived — goes on without one, by the owner's rule that a restore point which cannot be made never stops a repair: the marker carries `restorePoint: null`, nothing is deleted, every current item moves into `backups/replaced-<timestamp>/`.
The rollback's restore-point fallback is absent there: a rename back that fails is recorded as `failed` with the reason `recovery_incomplete`, the marker stays, and the next start resumes forward to the restored install.

### The preparation's progress record

`restore-progress.ts` is the ONE record of what a restore preparation is doing right now, in memory only: the validator, the stagers and the live merge report into it, the two progress routes read it, and the recorded outcome (`backups/restore-result.json`) stays the truth after a restart (OF-13).
The caller that begins a preparation declares the ordered steps its operation and mode will run — the preview validation's four, a replace's six, a live merge's eight, the recovery staging's four — and every later report moves one running mark inside that declaration.
The states `done`, `running` and `waiting` are derived from the mark alone, so exactly one step runs at any moment and the list can neither gain nor lose a step: a report naming a step the declaration does not carry is dropped.
The validator's reports are heard only while the phase is `validating`: the restore point's write runs the same validator as its read-back proof while the phase is already `staging`, and those internal steps must not steal the staging's display.
Three loops count and feed the running step's share — the zip extraction's file entries (`server/archive-extract.ts`), the manifest checksums' entries (`backup-validator.ts`) and the restore point's packed entries (`BackupArchivePump` in `backup-service.ts`, reached from `restore-point-writer.ts`); a step without a counting loop carries none.
A step runs a second time in one case only: the replace's restore point is retaken when a write overtakes it (RV-6), and the running mark moves back to the restore-point step — the mark moving back is what the display shows, and no second-pass flag rides the wire.
A live merge has no copy a write could overtake, so none of its steps runs twice.
The record is observational: every mutator runs under a guard that swallows its own failures, and the counting loops guard the observer's call too, so a throwing reporter can neither stop nor reorder a step, nor change a staging's outcome or its files.
A begin while another preparation is tracked is refused: the running preparation keeps its record, and the refused caller never ends it.

### What the server keeps in memory about the library

A replace restarts the process, so every fact the server kept in memory dies with it.
A live merge does not: the process lives on, and whatever it cached about the library would describe data the merge replaced.
`services/api/src/domain/library-changed.ts` is the one signal: `notifyLibraryChanged("merge")` awaits every subscriber in subscription order, a listener that throws or rejects does not stop the others, and its holder's name comes back to the caller.
The merge is its only notifier today; it fires after its writes are complete and before the restore hold is released.
The holders are declared in `LIBRARY_CHANGED_HOLDERS` and each subscribes once, where its owner is built (`services/api/src/server/library-changed-wiring.ts`):

| Holder | What it holds | On the signal |
|---|---|---|
| `chatOrder` | the sidebar's ordered chat ids (`ChatOrderService`, seeded from `chats.listAll()`) | re-seeded through `SessionRuntime.rebuildChatOrder()` |
| `characterDirectories` | the character id → directory map (`CharacterDirectoryRegistry.byId`) | re-scanned from `data/characters/` |
| `contentReadCaches` | the content read caches (`ContentStore.cache`, `textCache`) | cleared; the next read repopulates from disk |

State a merge cannot make stale is not on the list and is not dropped: an in-flight generation or agent turn, a chat generation queue lane, a manual or automatic summary run, the objective and scene tracker jobs, a story-plan follow-back — the busy answer refuses a merge while any of them has work in flight.
`services/api/test/library-changed-guard.test.ts` fails when a listed holder's module does not subscribe, and when a module outside the list subscribes.
The coauthor's lore draft (`services/api/src/domain/coauthor/lore/lore-draft-state.ts`) holds, per draft, the values it captured when it imported its entities, and it is not subscribed.
It needs no drop: Apply writes a draft field by field (see [The co-author's lore draft applies by fields](#the-co-authors-lore-draft-applies-by-fields)), so a field the draft did not change keeps whatever the merge wrote, and a field changed on both sides refuses the Apply before anything is written.

### Prior installs

A completed replace leaves the whole previous install in `backups/replaced-<timestamp>/`; a live merge leaves only the live files its operations overwrote, in `backups/replaced-by-merge-<timestamp>/` — a name of its own kind (the owner's decision of 2026-12-23).
`prior-installs.ts` lists these folders for the Data section with their kind — `"install"` or `"merge"`, read off the name's own pattern — their date, their size in bytes and whether they may be removed, and removes one on request (RV-15): every entry whose whole name is one of the app's two patterns, `replaced-<timestamp>` and `replaced-by-merge-<timestamp>`, is removable, unless a pending restore is live — then every copy is spared — or the entry is a link or a plain file; the name is checked before any path is built.
Both patterns are parsed through one conversion, which refuses a stamp no writer could have encoded — one the calendar cannot hold; such a folder is neither listed nor removed here.
The facts are read again right before the removal, so a restore staged between the list and the request makes it refuse.
Refusals are named — an invalid name, a folder that is not there, an unsafe path, a copy a pending restore still needs — and a live or unreadable pending marker protects every copy.
Nothing is removed automatically: the user frees the space by hand.

### The co-author's lore draft applies by fields

A co-author's lore draft can edit lore that is already saved: the draft imports the saved lorebook or entry, the co-author changes some fields, and Apply writes the node back (`services/api/src/runtime/session/session-runtime-coauthor-apply.ts`, `packages/db/src/stores/coauthor-lore-apply.ts`).
Apply writes a draft field by field (the owner's decision of 2026-12-23, AD-037): the draft's snapshot carries, per imported node, `fieldBaselines` — the fields the co-author changed, each with the value it had at import.
For each of those fields Apply reads the saved row in the node's own representation — an entry through the field spec's decode (`decodeEntryFields`, `packages/db/src/stores/lore-entry-fields.ts`), a lorebook through its row with the booleans decoded, the set of them derived from the encoder — and decides: the saved value still equals the baseline — the draft's value is written; the saved value already equals the draft's — nothing is written, not even `updatedAt`; neither — one and the same field changed on both sides, and the whole Apply is refused.
A field the draft did not change is never written, so a merge's or an editor's change to it survives by itself.
The refusal is read twice: before the character update, so that nothing is applied (`422` `lore_draft_conflict`, `cardUpdated: false`), and again inside the transaction before its first write, for a value that slipped in between (`cardUpdated: true` — the card was updated, the lore was not).
A node without `fieldBaselines` — one the co-author created, or an edit proposed by a build before the decision — is written whole, every defined field, as before; so is a node whose row was deleted behind the draft's back.
The character card's fields in the same Apply follow the same rule by their own decision — see [The co-author's card proposal applies by fields](#the-co-authors-card-proposal-applies-by-fields).
The interface words the refusal in its own language and names each conflict — the entry's title or the lorebook's name, and the field (`apps/web/src/lib/coauthor-lore-conflict.ts`; the sentences `coauthor.review.apply_conflict` and `coauthor.review.apply_conflict_card`).

### The co-author's card proposal applies by fields

A co-author's proposal can edit a character card that is already saved: the co-author rewrites a section, a greeting or the tracker template, and Apply writes the card back (`services/api/src/runtime/session/session-runtime-coauthor-apply.ts`).
Apply writes a card proposal field by field (the owner's decision of 2026-12-23, AD-038), from `cardBaseline` on the request — digests of the card's fields at the start of the turn, the card the proposal was written against.
The source follows the editor's buffer: a clean buffer, or no editor state, gives the working document (`buildCoauthorWorkingDocument`) — a clean buffer that differs from the saved card is another window's change the proposal was written against stale; a dirty buffer gives the saved card — the user's unsaved edits are part of what Apply is asked to write.
`services/api/src/domain/chat/coauthor-prompt.ts` builds it once per turn (`buildCoauthorCardBaseline`, `services/api/src/domain/coauthor/card-baseline.ts`), every profile tool's, greeting tool's and `set_tracker_template`'s result carries it, and the review envelope keeps it, so the client sends it back with the Apply (`apps/web/src/lib/coauthor-apply-aggregate.ts`).
For each field Apply reads the saved card and decides with the lore's four readings: the proposal left the field as it was written against — not written; the saved value still equals the baseline — written; the saved value already equals the draft's — not written; neither — one and the same field changed on both sides, and the whole Apply is refused before anything is written (`422` `card_draft_conflict`, `details.conflicts`, one `{ field }` per conflict, an alternate greeting with its 1-based `index`).
The card's refusal is read before the lore's.
The card fields are the ones `mapCoauthorProfileToCharacterFields` writes plus `name`, derived from that mapping; the profile-authored extension keys carry their extension names.
The saved card is projected through the same codec its profile text comes from, and the editor body carries a section's text verbatim (`draftToBody`, `apps/web/src/components/build/editors/vibe-md-sync.ts`) — so on the clean-buffer path the editor's wording of the card digests identically to the saved one.
Greetings are decided per slot; an addition beyond the baseline keeps the live side's additions in place.
The tracker template is one field.
One reading is enough: while a live merge writes, every data-changing request is answered `503` `restore_merge_in_progress`.
A request without `cardBaseline` — a proposal saved by a build before the decision — is written as before.
The interface words the refusal in its own language and names each conflicting field — the field's own word, an alternate greeting's word with its index (`apps/web/src/lib/coauthor-card-conflict.ts`; the sentence `coauthor.review.apply_card_conflict`).

### Storage usage and trace cleanup

`services/api/src/domain/storage/` answers the Data section's storage bars and its trace cleanup.
The usage report (`computeStorageUsage`) reads actual bytes and writes nothing:
- the database, as `dbstat` page sums with each table's indexes attributed back (`readDbstatTableSizes`, `packages/db/src/storage-usage.ts`), grouped into `chats`, `traces` and `other` through the inventory's own `ROOT_ENTITIES` rules — a compressed trace payload is measured as the pages it occupies, and a family whose root table holds no rows (`tableHasRows`) reports 0 while its pages count under `other`, so the three groups always cover the whole image;
- `fileSizeBytes`, the size on disk of the database file with its `-wal` and `-shm` sidecars;
- the data dir's top-level folders, sized recursively, with `backups/` counted like any other folder.

The re-downloadable model caches are listed apart (`excludedCaches`, through `usageKind: "cache"` on the one exclusion list) so their size never drowns the content bars; the database files and other loose root files are not listed.
One top-level folder that cannot be read, or that vanishes while its tree is walked, no longer loses the report (OF-3): its name stands in `unreadableFolders` sorted, its unknown bytes enter no bar and no cache list, and the rest of the walk and the whole database section answer as before; the Data section shows a note naming the folders it could not read.
A cache folder that cannot be read is named the same way and appears in neither list.
A database that cannot be measured is the named Storage refusal (`storage_failure`, HTTP 507), never an unnamed error; a data dir whose own listing cannot be read still fails the report.
The trace cleanup (`trace-cleanup.ts`) is explicit and never automatic, and deletes traces only — never a chat, a message or a branch.
The preview is a dry run: `traceCount`, `estimatedFreeableBytes` (compressed bytes freed now) and `deferredChunkBytes` (chunk space held back while the trace-storage v2 pass repairs legacy references).
The real run captures the affected ids first, measures them with the same call the preview makes, deletes the trace rows, reclaims their chunks (`reclaimChunksForTraces`) and then runs an explicit `VACUUM` (`vacuumDatabase`, `packages/db/src/trace-storage-vacuum.ts`); an empty scope runs nothing at all.
The result's `estimatedFreeableBytes` is what the run really released (OF-2): the trace rows, the references only when their removal succeeded, and the bytes of the chunks the reclamation actually deleted — a reclamation that lost a part is not counted as freed, the result marks it with `chunkReclaimFailed`, and the rest is reclaimed after the next restart; while the trace-storage v2 conversion is in flight the result keeps the preview's numbers and raises no mark.
The confirmation is bound to the preview (RV-14): the preview answers a `previewToken` over the traced set it showed, the confirm carries it back, and a set that changed in between is refused with `409` `preview_stale` — a trace saved between the preview and the confirmation is never deleted unseen.
The outcome says separately whether the space was actually reclaimed — vacuumed, or still occupied because compaction failed — and never reports freed space that is still held.

---

## Data Directory

The library's folder is a recorded choice, not a constant: Vibe Tavern can move it to another disk or a removable drive, connect another library, and publish a self-contained portable copy (AD-040; plan `DATA_DIRECTORY_SWITCH_PLAN`).
The policy lives in `services/api/src/server/data-directory/` — `location-policy.ts` (the resolution order and the record's file per channel), `boot-resolution.ts` (the start attempt's resolution), `library-stamp.ts` (the library's identity), `windows-payload-inventory.ts` (the shipped program's inventory); the copy itself in `services/api/src/domain/data-directory/` — `copy-inventory.ts` (what travels and what it costs), `target-occupancy.ts` (a target refused before any byte), `windows-payload-manifest.ts`.
The routes are in `services/api/src/api/routes/data-directory.ts` over the adapters `data-directory-capability.ts`, `data-directory-inspect.ts` and `data-directory-operations.ts`; the wire shapes are declared once in `packages/api-contracts/src/schemas/data-directory-schema.ts` and `data-directory-recovery-schema.ts`; the [API reference](api-reference.md#data-directory) lists them.

### Where the library is resolved

1. The `VIBE_TAVERN_DATA_DIR` override — honored only when absolute; a relative value keeps the meaning it always had at the older resolvers.
2. The selection record's active location — honored only when absolute; a relative one is ignored, never resolved against the shell's working directory.
3. The channel default: the installed channels (`inno-setup`, `npm`) take the operating system's per-user location; the ZIP channel (`standalone`) takes `<programDir>/data`.
Unmanaged launch modes (Docker, the dev family, Android) keep their own resolution, and the interface shows no data controls for them.

### The record and the stamp

The record is one JSON file per channel, outside the movable tree: beside the executable for the ZIP (`.vibe-tavern-location.json`, in the updater's protected set), a per-user sibling of the library for the installed channels (`%LOCALAPPDATA%\VibeTavernLocation\<channel>.json` on Windows).
It carries the active location with the library's identity, the pending switch, the previous working location and the completed-initialization fact.
The library carries its own stamp, `.vibe-tavern-library-stamp.json`: a `libraryToken` minted with the library and the `appVersion` that last wrote it.
A return checks the token before it opens the retained source as the same library; data written by a newer version whose mark cannot be read is refused, never overwritten.

### The journeys

Every change goes through the one preview: `inspect` names an action (`move`, `connect`, `portable`) and a target, and answers the counts, the bytes, the free space and the backups that would stay behind — or a named refusal code; `confirm` carries only the preview's id.
The copy writes into staging beside the target and publishes at the end; the journal's phases feed the progress route.
A move or a connect takes effect at the next start (`restartRequired`): the record holds the pending switch until then, and the source folder is retained as the previous location.
A portable copy needs no restart and publishes a self-contained package — program, payload manifest, record and a copy of the library — that is independent of its source from its first boot.
Capacity: the inventory adds the library, the snapshot workspace, the optional program payload and a small margin, and asks the volume through the one probe, `statFreeBytes` in `services/api/src/domain/backup/storage-errors.ts` — node's `statfs` on the target or, when the target does not exist yet, on its nearest existing ancestor; a probe that cannot answer never refuses a copy blind.

### A start that cannot resolve the folder

A boot whose recorded folder is missing, changed or unwritable refuses into the recovery app (`services/api/src/server/recovery-app.ts`) instead of creating an empty library: the screen names the cause and the retained source and offers `retry`, `find_folder`, `return_previous` and `start_over`; the two-step actions demand a confirmation on the wire.
A fresh ZIP with no library shows the first-use choice instead — beside the program, copy a ready library, or a separate empty folder — with the copy's size.
A program folder the user cannot write keeps its record per user and shows the notice once at start.

---

## Error Handling

`DomainError` with kind → HTTP status mapping:

| Kind | HTTP Status |
|------|-------------|
| `NotFound` | 404 |
| `Validation` | 400 |
| `Conflict` | 409 |
| `Provider` | 502 |
| `Cancelled` | 499 |
| `Unauthorized` | 401 |
| `Internal` | 500 |

All route handlers catch `DomainError` and map to the appropriate HTTP response. Unknown errors become 500 with a generic message.
