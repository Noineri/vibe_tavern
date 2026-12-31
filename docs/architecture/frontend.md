# Frontend Architecture

> **apps/web** — React 19 SPA. Communicates exclusively via HTTP API. No server state in the browser.

---

## Data Layer

### Store Architecture

The frontend uses **Zustand as single source of truth**. No React Query, no SWR, no Apollo. The backend sends snapshots; the frontend normalizes them into Zustand stores via `ingestSnapshot()`.

`ingestSnapshot()` uses Immer's structural sharing — it only replaces object references for fields that actually changed. Components subscribe to focused slices via selectors and only re-render when their specific data changes.

**Absence preservation (Phase 3.4.1, shipped):** the pipeline is `backend → unwrapRpc() → ingestSnapshot()`, with no client-side normalization layer (the RPC body type is inferred from the Hono route, so field shapes are guaranteed at compile time). `AppSnapshot`'s fields are all optional, and `ingestSnapshot()` uses presence guards (`"x" in snapshot` / `Array.isArray`) so an absent field leaves the store untouched rather than wiping it. This is what makes endpoint-scoped responses (AD-016) safe on the frontend: a `PATCH /characters/:id` that returns only `{ character, contextPreview }` updates just those two fields and leaves the active chat's messages intact. `switchChatAction` / `createChatAction` call `clearMessages()` explicitly before ingesting, because non-message mutations can legitimately omit `messages`. (Backend `SessionSnapshot` stays all-required — it always returns full. `AppSnapshot` is `Partial<>` of the serialized snapshot inferred from `GET /api/bootstrap`, and `AppMessage`/`AppCharacter` are its element types, so the web client holds no hand-written copy of these shapes.)

The stores split into three layers: **canonical backend-confirmed state**, **UI/runtime state**, and **per-feature caches**.

| Store | File | Responsibility |
|-------|------|----------------|
| `useSnapshotStore` | `stores/snapshot-store.ts` | **Canonical backend-confirmed state.** Chats by ID, messages by ID, message order, active chat/character/persona/branch, summaries, the latest prompt trace. This is the "database" of the frontend. |
| `useChatStore` | `stores/chat-store.ts` | Per-chat generation state, active chat ID, draft text + draft attachments, editing state, selected trace ID, action spinners (`messageActionId`). See [Streaming Architecture](#streaming-architecture). |
| `useGenerationQueueStore` | `stores/generation-queue-store.ts` | Per-chat sequential regeneration queue — the ordered list of enqueued "generate more" jobs and their per-job status. See [Generation Queue](#generation-queue). |
| `useTraceHistoryStore` | `stores/trace-history-store.ts` | Branch-scoped prompt-trace history cache, lazy-loaded via `GET /api/chats/:chatId/traces` and keyed by `${chatId}::${branchId}`. Replaces the `promptTraceHistory` field that used to ship in every snapshot. |
| `useGalleryStore` | `stores/gallery-store.ts` | Per-character media-gallery cache (UI/cache, not canonical — the server owns the gallery). See [Media Gallery](#media-gallery). |
| `useProviderDataStore` | `stores/provider-data-store.ts` | Provider profiles, favorite models per profile. |
| `useCharacterStore` | `stores/character-store.ts` | Build-mode UI state, rename/confirm-destroy dialogs. |
| `useNavigationStore` | `stores/navigation-store.ts` | Mode (play/build), sidebar/rail state and list sorting. (`coauthor` is a `ChatMode` on the chat, not a nav mode — see [Shell Dispatch & Chat Modes](#shell-dispatch--chat-modes).) |
| `useInterfaceSettingsStore` | `stores/interface-settings-store.ts` | Device-local theme, chat/UI font sizes, message width, locale, rail visibility and lava preference; Zustand `persist` over localStorage, not server settings. |
| `useProviderStore` | `stores/provider-store.ts` | Connection test UI state. |
| `useModalStore` | `stores/modal-store.ts` | Modal open/close state. |

Bootstrap reference data (prompt presets, personas, first-run/loading state) lives in the action module `stores/api-actions/bootstrap-actions.ts`, not a dedicated store.

**Key pattern:** `useSnapshotStore.ingestSnapshot(snapshot)` is the normal entry point for snapshot-shaped backend data. API actions (`stores/api-actions/*.ts`) call the backend, receive a snapshot or partial response, and write it through this method. The deliberate exception is `applyInsightsCompletionPatch()`: completion refreshes are not snapshots, so this action first verifies the echoed chat/branch/message target and then merges only `objectiveState` and/or the one target message. No individual component `setState` calls are used for server data.

### Device-local interface settings

`useInterfaceSettingsStore` synchronously hydrates `vibe-tavern.interface-settings` and migrates the old raw `vibe-tavern.theme` / JSON `vibe-tavern.tweaks` keys without deleting them.
Only preference data is persisted; invalid stored fields fall back independently, and unavailable storage retains working in-memory controls.
The store resolves saved locale before browser/default fallback, so `main.tsx` initializes i18next before the first render with the same value that the settings control shows.
`useVibeTavernApp` applies preference-driven CSS/theme effects; `AppShell` and the shared settings body read their own focused store slices instead of receiving a preference prop thread.

`InterfaceSettingsBody` owns both compact rows (desktop quick access and the app-settings Interface section) and the existing mobile quick-access controls.
Both layouts derive their option sets once; the mobile shell retains its live preview and scroll/chrome, while the section has no popover glass or fixed width.
The script-warning switch remains backed by `useScriptWarningsToggle` and the existing server-setting API, not by the device preference store.
`settings-section-registry.ts` is the single source of registered section descriptors and canonical id order; `SettingsModal` renders only registered bodies and uses `MasterDetailModal` for desktop/mobile navigation.

`NetworkSettingsSection` uses the ordered descriptors in `network-settings-registry.ts` as tabs inside the Network detail pane: Proxies by default, Model catalog, and desktop-only Mobile Access.
The same shared `SegmentedControl mobileScroll` pattern as Providers keeps full labels reachable on phones, where only the first two tabs are admitted and the mobile-access body is never mounted or fetched.
Only the selected body mounts; switching to a different tab uses the settings lifecycle host's existing leave guard, while phone Back still returns to the Settings section list.
`NetworkSettingsProvider` supplies AppShell's existing proxy collection/default id and operation callbacks, also used by provider selectors; there is no second proxy cache.
Proxy drafts stay local to the block, survive parent refreshes, and reset when leaving the section; the shared settings lifecycle host docks editor actions and guards discard on Back, section changes and closing.
Mobile access uses the existing API-fetch seam and only enables after an explicit action in its disabled row, not when navigating to Network.
The former proxy/mobile-access modal bodies are now `ProxySettingsSection` and `MobileAccessSection`; their standalone shells have been removed.
Quick-access rows use `openNetworkSettings()` → `openSettings("network")`, which closes quick access in the same store update; no proxy/mobile-access modal flags or opener callback props remain.

`ImageDescriptionSettingsSection` is the desktop and phone editor for the single server-owned `BootstrapData.uiSettings.imageDescriptionSetting` record.
The shared dropdowns pick an exact saved provider and cached vision model, the shared mode control selects when to describe, and only Save or Clear model patches the server.
Legacy, adopted, cleared, and unavailable saved targets are shown distinctly; the Provider modal no longer edits the legacy per-profile assignment.
The composers' `useImageRouteWarning` rechecks the advisory on changes to the active model or the saved Images setting, only for included, undescribed image or video attachments; send remains authoritative.

### Selectors

Components subscribe to **focused slices**, never the entire snapshot.

Canonical selectors live in `stores/snapshot-store.ts`: `useChatList()`, `useOrderedMessages()`, `useMessage(id)`, `useActiveCharacter()`, `useActivePersona()`, `useBranches()`, `useAllCharacters()`, `usePromptTrace()`.

Streaming-target selectors live in `stores/chat-selectors.ts`:
- **`useIsStreamingTarget(messageId)`** — `true` if `streamingMessageId === messageId` for the active chat's generation. This is how a `MessageBlock` decides whether to render live streaming text instead of its stored content (regeneration path).
- **`useStreamingRevealedFor(messageId)`** — the throttled-reveal view of the streaming text for that message (see [Streaming Architecture](#streaming-architecture)).
- `useMessageAuthor()`, `useActiveTrace(traceId)`.

`chat-selectors.ts` also carries a few **`@deprecated`** wrappers (`useDisplayMessage`, `useMessageOrder`, `useChatMeta`, `useMacroContext`) that delegate to the snapshot store; new code reads the snapshot-store selectors directly.

### Selector rules

1. Never return freshly allocated objects from selectors without memoization (`useShallow` or `useMemo`).
2. Effects that write to Zustand must use primitive dependencies and equality guards.
3. `AppShell` does NOT receive a large `snapshot` prop — it reads exact fields from stores.

---

## Model Capability Oracle

The oracle's frontend is three owned pieces over the settings-feature API: an operational store, one app-wide event hook, and the Network settings block. Generation-side policy is backend-only (see [Backend — Model Capability Oracle](./backend.md#model-capability-oracle)); the frontend never derives capability facts itself.

- **API** — `api/model-oracle-api.ts`: `getModelCatalogStatus` / `refreshModelCatalog` go through the shared `apiFetch` with the contract schemas and the existing RPC error decoder; `subscribeToModelOracle` is the authenticated SSE subscription (native EventSource with the existing token-query helper, `ready` / `model.oracle` events) that validates every notice against `modelOracleNoticeSchema` before delivery.
- **Store** — `stores/model-oracle-store.ts`: coalesces manual refresh, preserves the last successful status on request failure, and fences delayed reads by operation/notice ownership; it stores no per-model or proxy data. `connect(onFallback?)` is a reference-counted lease over ONE shared EventSource: leases share the connection, status is re-read after each ready/reconnect (closing the GET/SSE gap), `cache-changed` notices forward through the existing canonical provider-cache action (fetching only already-present affected profiles, patching only their `cachedModels`), and the connection closes at the last release. The typed `effort-fallback` observer port lets the app-wide hook and the settings block share one connection.
- **App hook** — `hooks/use-model-oracle-events.ts`, mounted once from `useVibeTavernApp`: leases the store's connection and shows one localized requested→accepted toast per `effort-fallback` notice (dedup by `eventId`, bounded seen-set); it never reconnects on locale changes and is disabled when the session is revoked.
- **Settings block** — `components/settings/model-catalog-settings-block.tsx`, registered at boot into `NETWORK_SETTINGS_ORDER.modelCatalog` (Network, between Proxies and Mobile access): manual Load/refresh action, auto-refresh and use-default-proxy toggles (both off by default), status/timestamp/model count with retained last-good facts on failure, and the lower/higher fallback-direction choice. Preferences save through the real `patchUiSettingsAction` (BootstrapData `uiSettings`); the default-proxy explanation reads AppShell's `NetworkSettingsContext` via `useNetworkDefaultProxy()` — there is no second proxy cache.
- **Provider views** — a saved profile opens with the authoritative cache, including facts applied from the mirror at startup. Refresh Models shows the enriched response immediately; subsequent catalog `cache-changed` notices update the open picker and capability panel without replacing its draft or selected model. Capability flags are display data, not a command to assign a description model.
- **Effort scale** — `components/settings/provider/reasoning-effort-control.tsx` renders the seven-choice scale (auto/off/lowest/low/medium/high/max) from the domain `REASONING_EFFORT` order; `ProviderSamplerPanel` mounts it on a full row with no capability or sampler-enable visibility gate, so all choices stay available for unknown models and Off never disappears. A stored value outside the scale is never normalized to Auto.

---

## Message List (`MessageList.tsx`)

### Hybrid virtualization with a stable recent tail

`MessageScroller` splits `displayIds` at a 20-message page boundary:

- Older messages remain ordinary `react-virtuoso` items with variable-height measurement and 4000px overscan.
- The five newest pages render in Virtuoso's footer as a stable tail. This bounds the always-mounted suffix to 81–100 messages, including synthetic pending messages.
- A `flow-root` wrapper contains each message's vertical margins in both regions.
- `useStickToBottom` observes only the stable tail and the viewport. While pinned, either size changing writes the exact native bottom offset before paint.
- Only wheel/touch/scrollbar/keyboard intent may detach a pinned reader. Firefox's delayed nested-scroll restoration and Virtuoso's own position corrections emit scroll events without user intent, so the controller rejects them and restores the bottom.
- Delayed `totalListHeightChanged` notifications only reconcile estimates from the older virtualized prefix.

The separation is load-bearing. Synchronously observing virtualized rows while also scrolling can change the rendered row set and re-enter measurement, producing `ResizeObserver` loop errors. The stable tail's height does not depend on which old rows are mounted, so disclosures, streaming Markdown, images, and font changes all use the same content-agnostic bottom-follow rule. When a new 20-message page starts, only the oldest tail page moves into virtualization; the four newest pages retain their DOM identity.

There is intentionally no `followOutput` or component-level follow callback. The centralized controller owns the pinned state, combines user scroll intent with native geometry, and owns the scroll position.

### Ghost Message Prevention

**Problem:** When the user sends a message, the optimistic UI appends a pending user message immediately. When the backend responds with the confirmed snapshot, it includes the persisted user message. Without deduplication, the same message appears twice.

**Solution:** `useDisplayMessageIds()` filters the message order before rendering:

```
If activeGen.pendingUserMessageContent exists:
  Find the last user message in the order
  If its content matches pendingUserMessageContent exactly:
    Remove it from the rendered list
```

Synthetic pending ids are appended to `displayIds` and therefore render in the stable tail. This ensures exactly one copy is visible at all times — the pending one during streaming, the confirmed one after the snapshot arrives.

---

## Message Block (`MessageBlock.tsx`)

The core chat message component. Wrapped in `React.memo` — re-renders only when `useDisplayMessage(messageId)` returns a different value.

### Component Structure

```
MessageBlock (memo)
├── Separator (between messages of same role)
├── VariantControlsOverlay (portal, desktop only)
├── Message layout
│   ├── Header (avatar, name, greeting counter)
│   ├── Content area
│   │   ├── Desktop: AnimatePresence variant slide
│   │   └── Mobile: MobileVariantCarousel (native scroll snap, current ±1 content)
│   ├── MessageReasoning (collapsible thinking block)
│   ├── MessageMetadata (token count, model, timestamp)
│   └── Actions
│       ├── Desktop: DesktopMessageActions (hover-reveal)
│       └── Mobile: MobileMessageActions (three-dot menu)
└── Editing mode (AutoTextarea replacement)
```

### Assistant context header insight scope

Objective zones are intentionally chat-global live views: every mounted assistant header reads the same current Objective route from `activeChat.insightsObjectiveState`, so a route edit or completion updates all Objective headers. Their primitive selectors still isolate them from unrelated `activeChat` changes. Scene zones are different by contract: Scene data is selected-variant scoped, and changing message A's tracker must not commit message B; INS-11 carries the required real-slot profiler test for that invariant.

#### Objective zone under a story plan (DR-13)

While the active branch's story plan has events, the goal tracker defers authoring to the plan: the objective zone (`message-slots/objective-zone.tsx`) is not resolved at all (assistant headers revert to identity/Scene), and the goals section in `ObjectiveConfig.tsx` (`components/build/editors/`) shows the muted note «The director's story plan drives these goals» with the manual add-goal and generate-goals controls hidden — status controls stay.
Without a plan, both render exactly as before; the plan fact comes through the same `useAgentPlan` chatBranch cache seam, never a second derivation.

#### Scene header zone — focused latest-header control

The Scene zone (`message-slots/scene-zone.tsx`, registered as an `assistant_header_zone` at order 2) renders **focused missing-state control only on the latest assistant message**: the latest assistant mounts `Generate Scene` when its selected variant has no current record and `Update Scene` when the record is stale (schema/config/source drift). An older assistant mounts only a read-only view of its current valid record — never a Generate/Update action. Tracker-off yields zero DOM. The visibility decision is a single primitive snapshot string (`${trackerEnabled}:${isLatest}:${messageId}:${variantId}:${fresh}`) so the zone re-renders only when one of those facts changes, not on every snapshot tick. After valid data exists the header permanently retains accessible `Update Scene` / `Edit Scene` / `Delete` controls (Delete is kept for consistency with the Objective header design; off does not erase history until a record is deliberately removed). `Edit Scene` opens a shared desktop `Modal` / mobile `BottomSheet` structured-value editor that validates schema paths, reserved segments, ranges, array bounds, and ownership/config revision before atomic persistence — it does not expand a recursive editor inside the compact header.

#### Message edit coordination

While the selected variant is known to be generating a Scene, `MessageBlock` / `MessageShell` disable that variant's edit action with an accessible `Scene is being updated` explanation; edit activation performs a target-status preflight so another tab cannot bypass the lock. Explicit `Cancel` re-enables editing; switching variants is unaffected. Deleting the generating variant coordinates/cancels its Scene job. A content edit after unlock invalidates only that variant's record (server stale guards remain the final backstop). This coordination is best-effort UX — the server-side source-hash/config-revision/ownership revalidation after the LLM await is the correctness backstop and is present unconditionally.

#### Scene History Backfill (client)

Build → Insights → Scene → History (`SceneHistoryBackfill.tsx`, mounted in `TrackerConfig`) drives the server-authoritative backfill run. The idle form shows a bounded call count (assistant messages in the active branch) + a conditional monetary estimate shown only when the resolved model carries `pricing.output` ($/Mtok × a conservative output-token budget). While running it polls typed status (progress/total + current target + Cancel); on a terminal transition it refreshes the snapshot (`fetchChatAction`) so the generated records land in the header zones. The active runId persists to `localStorage` keyed by chat, so a same-client reload reattaches to the run; a server restart is resume-safe via the status poll. The run never blocks ordinary chat — it is fire-and-forget server-side; the client only drives start/status/cancel/retry.

### Variant System

Messages support **multiple variants** (swipes). Each variant has its own `content` and optional `reasoning`.

- `selectedVariantIndex` — which variant is currently displayed (stored in snapshot store)
- `variants[]` — all variant contents with macros resolved
- The server sets `message.content = selected variant's content` at load time
- Client-side switching only changes `selectedVariantIndex` — no server round-trip

**Swipe direction** is tracked via a ref (`directionRef`) that updates when `selectedVariantIndex` or `greetingIndex` changes. This drives the slide animation direction.

### Desktop Variant Controls — Portal Overlay

**Problem:** When switching variants, the message height changes. If the message shrinks, the variant control arrows drift away from the cursor. If it grows, Virtuoso recalculates layout and the action row jumps.

**Solution — portal overlay plus the centralized scroll rule:**

1. **`VariantControlsOverlay` via `createPortal`** — when the user clicks a variant arrow:
   - Capture the arrow's bounding rect
   - Render a fixed-position clone of the controls at those exact coordinates via `createPortal(document.body)`
   - The original controls are hidden (`hiddenVariantControls` prop)
   - After 450ms (animation window), the portal overlay fades out and original controls reappear
   - This keeps the clickable arrows fixed under the cursor regardless of layout shifts

2. **Bottom positioning via `useStickToBottom`**:
   - Switching a visible variant changes the stable tail's measured height
   - If the viewport is pinned, the controller writes the exact native bottom offset before paint
   - If the user has detached, the controller preserves that reading position instead of forcing the view down
   - `MessageBlock` does not query the global DOM or write `scrollTop` directly

The portal overlay remains load-bearing and should still be tested in both directions (long→short and short→long) when its positioning or animation changes.

### Mobile Variant Carousel (`MobileVariantCarousel`)

A **true native scroll-snap carousel** for switching variants on mobile via horizontal touch scrolling.

**Why a carousel (not gesture-to-slide):** A true carousel renders previous/current/next panels side-by-side. The content follows the finger during drag. This feels premium and native. Gesture-to-slide (where the current panel slides out and the next slides in after a threshold) feels cheaper because the content isn't visible during the gesture.

**Architecture:**

```
div (viewport + flex track, overflow-x: auto, overflow-y: hidden, snap-x mandatory)
├── Full-width snap slots for all variant positions, separated by a track gap
├── Only current ±1 mount Markdown or image content, keyed by variant identity
└── Current slot ref drives the viewport height; other slots are inert/aria-hidden
```

**Key details:**

- **`items-start` on the track** — CRITICAL. Default flex stretch forces all panels to the tallest panel's height. `items-start` lets each panel be its natural height, which is needed for correct current-panel height measurement.
- **Height management:** The viewport height is locked to the current panel's measured height via `ResizeObserver`. After a swipe commits, the height smoothly transitions (`transition: height 180ms ease`) to the new panel's height.
- **Gesture ownership:** Native scrolling owns axis arbitration, momentum, snapping and interruptions; no JS drag handlers or selection suppression remain in the carousel.
- **Geometry:** Equal full-width slots use `snap-start` and `snap-always`; spacing belongs to the track gap, whose computed CSS value is included in index calculations.
- **Commit flow:** `variant-scroll-snap.ts` observes native `scrollend`, or a feature-detected quiet-scroll fallback on older browsers; the fallback requires an aligned snap point and all touches ending.
- **Busy lock:** Hidden horizontal overflow and a settle-time guard apply the same `isBusy && !swipeWhileBusy` rule as the arrows; pure image slots retain their busy exception.
- **Accessibility and translation:** Only the current slot is interactive and translated; neighbors are inert, `aria-hidden` and `translate="no"`.
- **Chevron requests:** A narrow ref handle starts native `scrollTo({ behavior: "smooth" })`, or `"auto"` under reduced motion, without changing the selected variant or height before arrival; reaching the explicitly requested snap position commits immediately instead of waiting for a delayed `scrollend`.
- **External selection:** Structural changes and jump-list choices outside the adjacent render window still align instantly.
- **Display text:** Static content and carousel panels share `deriveVariantDisplayText`; canonical variant text and metadata are not rewritten by display regex.

**Greeting carousel:** Greeting messages use the same message-variant array and carousel branch in `MessageBlock`; the existing `canSwitchVariant` gate still applies.

### Markdown Rendering

`apps/web/src/lib/markdown.tsx` renders chat content through `react-markdown`, `remark-gfm`, and a custom `rehypeQuotedText` pass.

Quoted dialogue highlighting deliberately works on the HAST tree instead of raw strings:

- The plugin starts at the `root` node so paragraphs and nested inline elements are scanned.
- It flattens text across inline children (`em`, `strong`, links, spans, etc.) and wraps only the exact matched character range in `<span class="quoted-text">`.
- It supports straight quotes (`"..."`) and curly quotes (`“...”`).
- Inline `code` and `pre` are barriers: quote marks inside code are left untouched, while quoted text before/after code can still highlight.
- Text nodes are sliced and inline elements are cloned as needed, so emphasis/bold inside quoted dialogue is preserved without over-highlighting entire paragraphs.

### Extracted Sub-Components

`MessageBlock` extracts several module-scope components to keep the main function manageable:

| Component | Purpose |
|-----------|---------|
| `GenerationDots` | Animated typing dots for streaming state |
| `MessageMetadata` | Token count, model ID, timestamp display |
| `DesktopMessageActions` | Hover-reveal action bar: copy, edit, branch, regenerate, delete, variant arrows |
| `MobileMessageActions` | Three-dot menu with action items: copy, edit, branch, resend, regenerate, variant counter |
| `MobileVariantCarousel` | Native scroll-snap carousel with current ±1 content (see above) |
| `VariantControls` | Arrow buttons for variant switching (used both inline and in the portal overlay) |
| `VariantJumpList` | Dropdown jump-list for hopping between many variants at once |
| `PendingUserMessage` / `PendingAssistantMessage` | Optimistic/streaming cells appended to the stable recent tail |

---

## Streaming Architecture

The streaming layer separates three concerns that used to be conflated: **which message is being streamed to** (`streamingMessageId`), **what action is pending on a message** (`messageActionId` — edit/delete/regenerate spinners), and **how fast to reveal streamed text** (`StreamingReveal`).

### Generation state is per-chat

`useChatStore` holds `generations: Record<chatId, ChatGenerationState>`, not a single global generation. This lets background generations in one chat keep streaming while the user works in another. `getOrCreateGen(chatId)` is the accessor; `useActiveGeneration()` returns the active chat's generation state (or null).

```ts
interface ChatGenerationState {
  context?: ChatGenerationContext | null;
  branchId?: string | null;
  requestStop?: (() => void) | null;    // server Stop, not reader cancellation
  isSending: boolean;
  streamingMessageId: string | null;   // which message the stream targets (see below)
  streamingRevealedText: string;        // throttled view fed to the UI
  streamingReasoningText: string;
  modelId: string | null;
  presetName: string | null;
  generationStatus: ChatGenerationStatus;
  pendingUserMessageContent: string | null;
  pendingUserMessageAttachments: Attachment[];
  abortController: AbortController | null;
}
```

`ChatGenerationStatus` is a small state machine: `idle → preparing → streaming → (waiting_full) → idle`, with `aborting → cancelled` and `→ failed` as terminal branches. It drives the UI status badge in the input area.

### `streamingMessageId` vs `messageActionId`

These are deliberately separate so sequential queue replay can hold long-lived streaming state without rendering as a transient action spinner:

| Field | Meaning | Read by |
|-------|---------|---------|
| `streamingMessageId` | The **existing** message the stream targets (regenerate path), or `null` for a fresh send that streams into the pending-assistant singleton | `useIsStreamingTarget(id)` → `MessageBlock` swaps in live streaming text |
| `messageActionId` | Which message has an **action spinner** pending (edit/delete/regenerate in flight) | action-row loading states |

### StreamingReveal — adaptive text reveal

Raw SSE `text-delta` chunks can arrive faster than the DOM can paint. `StreamingReveal` (`lib/streaming-reveal.ts`) is created per generation and throttles how much of `streamingText` is actually shown (`streamingRevealedText`):

- It schedules reveals on a ~16ms tick and tracks the backlog (target length − shown length).
- **Small backlog (<80 chars):** reveal immediately, char-by-char.
- **Medium (400–1200):** reveal in larger steps to catch up.
- **Large (>1200):** snap forward aggressively so the UI never lags far behind a fast stream.

When generation ends, `flush()` drains the remainder before the final snapshot is ingested, so the persisted message is never truncated to the revealed-so-far slice. `useStreamingRevealedFor(messageId)` is the selector a `MessageBlock` uses to read its revealed slice.

### Generation flow

```
User sends message
  → startGeneration() sets pendingUserMessageContent + isSending
  → Synthetic pending ids render in the stable tail (pending user message + streaming reply)
  → SSE stream yields text-delta / reasoning-delta chunks
  → StreamingReveal.pushDelta() → streamingRevealedText updates on each tick
  → MessageBlock for the streaming-target message renders the revealed text inline
  → Stream finishes → flush() → fetch committed snapshot → ingestSnapshot()
  → Fresh send/generate starts a fire-and-forget completion-refresh wait (including a cancelled stream that committed a new partial assistant message; regenerate and pre-content cancellation do not)
  → Matching scoped insight/message patch → applyInsightsCompletionPatch()
  → Ghost message filter prevents duplicate user message
  → Synthetic pending ids disappear (generation becomes idle)
```

### Regeneration

For regenerate, `startGeneration` is called with a `streamingMessageId` pointing at the existing assistant message. Only that one `MessageBlock` (the one where `useIsStreamingTarget(id)` is true) swaps its stored content for the live streaming text; every other message renders normally. Previously this was driven by overloading `messageActionId === messageId`, which made every assistant message show as loading during a regen — the split above is the fix.

### Detached execution and recovery

The server owns the producer; an HTTP reader only subscribes to its numbered log.
`generation-context` is the first event and supplies immutable run/chat/starting-branch/operation/target identity; `user-message-saved` reconciles committed sends with canonical history instead of recreating speculative rows.
One AppShell `useChatGenerationAttachment` discovers active runs and feeds GET replay into the same controller callbacks/reveal as live sends, starting from `after=0` to rebuild local state.
A local live reader can survive a chat switch; an attachment cleanup detaches only its GET and never stops the server.
Explicit Stop calls the server and leaves the reader attached until partial persistence and EOF.
Branch-aware selectors prevent a retained run from painting another branch.
Every asynchronous completion refresh checks active chat ownership after the await: a non-active chat never ingests its snapshot into the visible one; return uses the ordinary fresh fetch.
Detached unfinished output is not auto-narrated.
Manual-summary recovery in the memory modal follows the summary status/Stop API and the same retained per-chat notification channel, not the reply-generation slot.

---

## Agent Feed (sidechat / assistant shells)

Every in-product assistant feed (sidechat, experience copilot, script agent, mini-app hosts) renders through ONE `AgentShell` → `AgentChatPane` → `AgentMessageList` stack, virtualized on the store-free `MessageScrollerCore` exactly like the RP feed's hybrid model (virtualized older prefix + stable mounted tail, `chat/message-render-window.ts`'s 20/100 partition) — with no RP-store dependency and no story rail (component contract: [components doc](./components.md#agent-feed-scroller)).

**Paged history, not full-thread downloads.** Hosts whose transport carries `feed` (all three built-in kinds since AFP-12) never call the legacy full-list reads on open, switch or settle: `agent-shell/use-agent-feed.ts` loads one bounded newest page (policy 100 records; older pages 40) and reconciles it into covered-range windows (`agent-feed-reconcile.ts` — per-thread history epoch, cursor-keyset positions, typed-stale 409 adoption).
A settle/compaction/edit refresh walks the gap back to the retained head with bounded bridge pages (an overlapping newest page costs exactly one read); old-page edits re-read the edited row's neighborhood, deletions vanish through the server's `deletedMessageIds`.
Hosts without `transport.feed` keep the legacy full-list path byte-identically.
Nothing here touches stored history or model context — prompt assembly, compaction and replay read exactly what they read before.

**Lazy frozen details.** Context events (`rp_sync` etc.) arrive as text-free summaries; opening one separator fetches only its first detail slice (50 items) through ONE shared bounded cache (`agent-event-detail-cache.ts`, 32 entries / 2 MiB, request coalescing, unobserved eviction; observed oversized pages are released on their last observer's unmount). The frozen snapshot is immutable — source edits/deletions never rewrite it.

**Retained memory, stated honestly.** The mounted render set is bounded by the stable suffix + viewport overscan regardless of thread length; initial and settle reads are bounded pages.
Older feed pages a user explicitly requests accumulate for the active session and are released on a real session/owner change, without silent eviction; AFP-19 still owns any residual-growth fix after the owner's long-session check.
Browser find cannot search unmounted/unloaded rows; the sidechat additionally offers dedicated selected-session transcript search rather than intercepting native find.

**Selected-session search.** The sidechat opts into the host's optional `transport.search`; `use-sidechat-search.ts` owns query/request/snapshot intent and `SidechatSearch` renders the same bounded inline search on desktop and phone.
The dependency-leaf grammar is shared with the server, including short words and explicit continuation when a bounded scan is incomplete; the wire and exact semantics are in [API Reference](./api-reference.md#selected-sidechat-transcript-search).
Only explicitly requested result metadata/snippets accumulate until close, raw-query change or actual owner/session change, with no aggregate cap, hidden eviction, automatic continuation or separate full-body cache; result virtualization bounds mounted rows, not total retained memory.
Selecting a hit uses the existing bounded around-message feed operation and the core's one navigation owner, with current scope/epoch/body/mount checks and a brief soft highlight of the actual message, never a second fetch/scroll pipeline or a decorative stripe.

**Frozen selected-text quotes.** The shared native-selection action captures only the eligible rendered saved RP variant or loaded persisted sidechat body, freezes its literal selection and source label, then opens the existing sidechat without replacing its actual typed draft, attaching a whole variant, creating a session or sending.
The quote preview uses a desktop popover or mobile sheet with one literal inspector; pins, whole variants and files remain independent, and a missing-session shell keeps its explicit New-session action beside waiting previews.
Both actual composers consume only their own saved-user-row receipt, removing the captured quote IDs and automatically clearing only unchanged captured text plus captured file IDs while preserving later selections, edits and files; finish, Stop and missing acknowledgement do not prove persistence or retry safety.
Ask/permission answers bypass normal-message quote preparation, and ordinary sends without quotes or retained delivery keep their original defaults; protocol and lifecycle details are in [Agent Shell](./agent-shell.md#selected-session-search-and-quote-drafts).

**Feedback chrome.** Initial loading/error/retry, older-page load/error, refresh and neighborhood errors, stale-edge revalidation, missing-range continuation and the true loaded-history start are explicit compact actions (`AgentFeedFeedback`) — never a viewport-measurement fetch loop, so hidden mobile tabs and panel resizes cannot chase all history.
For loaded history, these controls are quiet inline content at the start of the scrolling transcript, not a fixed panel beneath the chat header.
Virtuoso measures the core's stable header slot; loading and retries keep using the existing prepend anchor and navigation controller without adding render rows or changing inverse indexes.


---

## Build Mode & Panel Registry

### Dynamic Tab Registration

Build Mode uses a registry pattern instead of hardcoded tabs:

```
registerBuildPanel(descriptor) → adds to registry
useBuildPanels() → React hook via useSyncExternalStore
```

**Panel descriptor:**

```ts
interface BuildPanelDescriptor {
  id: string;           // unique tab id
  icon: ReactNode;      // icon component
  labelKey: string;     // i18n key for sidebar label
  fullBleed?: boolean;  // no padding, no max-width (used by lorebook/scripts)
  render: (ctx: BuildPanelContext) => ReactNode;
}
```

`BuildMode.tsx` reads panels from the registry. `Sidebar.tsx` reads the same registry for navigation. New panels can be added by any module calling `registerBuildPanel()` — no modifications to BuildMode or Sidebar needed.

### Lorebook + Script Embedding

Scripts are **not** a separate build panel. The `useScriptPanel()` hook from `ScriptEditor.tsx` is embedded inside `LorebookEditor.tsx`:

```
LorebookEditor
├── Scope selector (character / persona / chat)
├── Tab bar: [Lorebooks] [Scripts]
├── "lorebooks" → accordion list → entry list → entry editor
└── "scripts" → useScriptPanel().scriptListContent / scriptEditorPanel
```

`ScriptEditor.tsx` exports a **hook** (`useScriptPanel`), not a component. The hook manages its own state and returns JSX fragments that `LorebookEditor` wires into its layout.

---

## Agent Plan Mechanic

`EXPERIENCE_COPILOT_PLAN_MODE_PLAN` — the web side of the script-owned agent plan (backend mechanics: [backend doc](./backend.md#agent-plan-mechanic)). One plan per script, shared by the copilot's `plan`/`read_plan` tools and the user-facing editor. PM-7 (owner ruling 2026-10-11) restored the todo mechanic BESIDE it: **todo = the thread's session quick checklist; plan = the script's durable document surviving sessions** — both render in the copilot column, todo ABOVE plan, each hiding itself when its data is empty.

- **One data source** — `useAgentPlan(owner)` (`hooks/use-agent-plan.ts`) is the ONLY web-side plan state: a module-level cache per owner (keyed by the owner — `kind: "script"` by scriptId, `kind: "chatBranch"` by chat + branch), one lazy GET on the first consumer's mount, honest `isLoading`/`error`/`retry()` states, `save` (PUT), and `applyToolResult(args, output)` — the live tool-event seam that replaces the cached plan only when the streamed args AND the success envelope both parse. The same module exports the NON-HOOK seam — `readAgentPlan(owner)` / `subscribeAgentPlan(owner, listener)` / `refreshAgentPlan(owner)` — for non-React consumers (the proposal cards and `useStoryDeck.play` use it; never a second fetch path). Every consumer (panel, editor modal, the copilot shell's controller) reads this one hook.
- **Shared UI, no copilot coupling** — `components/shared/agent-plan/AgentPlanPanel.tsx` and `AgentPlanEditorModal.tsx` (goal / constraints / task rows with status, reorder, remove, dirty-close `ConfirmCloseModal`, top-layer `Escape` isolation, and remote-refresh draft reconciliation; saves through PUT; shows the server's 422 for two active tasks). Both are prop-driven and import nothing from the copilot dirs. In `presentation="curtain"` mode (`chatBranch` owners), the panel renders a centered bounded `780px` `.glass-blur-under` overlay below a constant `h-11` anchor (no outside-click close; `Escape` scoped through `getTopmostOverlayPortal()`), a dual-role resize/toggle handle pill (`useStoryCurtainResize`), pinned `StoryCurtainTabs` above one `ScrollArea`, collapsible premise, event timeline with optional `cardSuit` badges, `onRevertTask`, and passed-check / clock-promotion flashes; script owners stay byte-identical inline panels.
- **Copilot mount** — `CopilotPlanSection` pins the panel directly below the todo section (never scrolling with the feed) and owns the modal's open state; the shell's controller routes `plan` tool results into the same cache via `applyPlanToolResult`, so the panel updates live during a turn.
- **Todo twin** — the restored session checklist rides the turn store (`todoByThread`, seeded from the thread wire by the controller, rewritten live by `todo` tool events) and renders through `CopilotTodoSection` → `CopilotTodoPanel` (read-only, objective-tracker glyphs, hidden until the first `todo` call). It never touches the plan cache; the plan cache never touches it.
- **Locked during streams** — the shell passes `locked={isSending}` down: the panel's editor button disables and the modal locks every field + save (with a visible reason line) while a turn streams, so the model's rewrite and the user's edit can never race. If the modal is open when a turn starts it locks in place.
- **Tool-activity cards** — a `plan` tool call renders through the ordinary card mechanism labelled by the "Plan updated" i18n key (`agent_plan_updated`); `read_plan` cards read "Plan" (`agent_plan_title`). Raw envelopes/plan JSON never reach a card title.

**Adding a new host**: one owner arm in `AgentPlanOwner` + one column mount (the panel/modal beside the host's surface) + pass `owner` and the host's `locked` flag. Nothing else changes — the chatBranch arm (the sidechat's story plan) landed exactly this way.

**The story curtain** (DIRECTOR_DECK_CALENDAR_PLAN, Waves 1–4) — a `chatBranch` owner's curtain is an opt-in RP chat add-on (`insightsConfig.storyPlanEnabled`, toggled in `InsightsPanel` and auto-enabled when accepting a `story-plan` or `story-deck` proposal; disabled hides without deleting data or changing tracker/goals execution):
`PlayMode` mounts `StoryPlanStrip` in an absolute top overlay within the message pane (forwarding measured collapsed clearance into `MessageList`'s `topInset` and `--story-curtain-available-height` for bounded expansion), while `AgentShell` suppresses its inline `AgentPlanSection` for mobile `chatBranch` owners so mobile sidechat never duplicates the chat-pane curtain.
`useStoryCurtainResize` (`hooks/use-story-curtain-resize.ts`) persists the user's clamped curtain height under `vt.story-curtain.height` with a 6px pointer drag threshold that suppresses trailing toggle clicks plus `ArrowUp`/`ArrowDown`/`Home`/`End` keyboard steps.
`AgentPlanSection` owns the pinned `StoryCurtainTabs` (`events` / `deck` / `calendar`, per-chat selection in `stores/story-curtain-tab-store.ts`) and lifts the unified `StoryCardDialog` above conditional tab bodies (closing stale requests on branch switches) so edits survive tab switches and curtain collapse.
The deck tab's data is `hooks/use-story-deck.ts`, the plan cache's twin (one GET per branch with honest `isLoading`/`error`/`retry()`, `save`/`play`/`playToPlan`, `setMode`, `setTarotPreset`, `setTarotDrawCount`, `stageCard`/`stageCards`/`unstageCard`/`clearStaged`, `drawTarot`, plus imperative `readCachedStoryDeck` and `refreshStoryDeckIfLoaded`); `useStoryDeck.play` immediately calls `refreshAgentPlan` so a card promoted into the Story Plan appears in Events without reloading, while `stores/story-card-style-store.ts` persists the `#2` Playing / `#3` Engraved card appearance in `localStorage` (`vibe-tavern.story-card-style`) independently of Event/Tarot mode.
Wave 5 (DK-22) adds the docked `StoryCardsPendingChip` in `PlayMode`'s shared launcher bar (desktop Radix Popover ↔ mobile `BottomSheet`, returns `null` when Story Plan is off or `staged` is empty), threads `storyCardCommit` through `hooks/chat-send-conflict-handlers.ts` and `use-chat-controller.ts` (handling `stale_revision`/`cards_not_found` by keeping the draft, refreshing the deck, and toasting `story_cards_pending_conflict`), captures `pendingStoryCards` on `chat-store.ts` for `PendingUserMessage`, and registers the frozen user-message `story-cards` meta chip (`message-meta/story-cards.tsx`, order `7`).
Its client `api/agent-branch-deck-api.ts` turns the play route's typed 409 `story_deck_foreign_goals` into `StoryDeckForeignGoalsError` through a read-once interception, `StoryCardDialog`'s calm replace-goals confirm retries with `{ replaceForeignGoals: true }`, and a successful play emits a confirmation toast, refreshes the active chat snapshot (`fetchChatAction`), switches the curtain to Events, and closes the dialog.
The story clock is `hooks/use-story-scene-clock.ts` — the web's ONE branch read (the latest assistant message's selected variant's record, valid against the live config's `schemaHash`; `clockOn` is the schema-marks-a-day-field gate the calendar's off state uses), mirroring the server's `readBranchStoryClock` composition.
It is read ONCE, in `AgentPlanSection` (unconditionally, per hook rules), and threaded EXPLICITLY down as a `storyClock` prop into the shared panel and the shared editor modal — they never read the hook themselves, because a script plan can render while the active branch has a readable clock and must stay byte-identical (a script owner passes null whatever the branch reads).
The dated-event chrome composes from one derivation, `components/shared/agent-plan/story-event-time.ts` (`PART_LABEL_KEYS`, `storyEventTimeLabel`, `storyEventTimeChipCls`): the events tab shows a muted time chip on dated rows and the "awaits its time" mark on pending not-yet-due rows — the wait decision is the domain's `isStoryEventDue`, never a hand-rolled comparison — the plan-proposal card reuses the same chip, and the editor's "When" row renders only for a `chatBranch` owner while the clock actually reads.
Component details: [components doc](./components.md#storydeckview) and [components doc](./components.md#storycalendarview).

---

## Generation Queue

A per-chat **server-owned sequential regeneration queue** lets the user enqueue several "generate more" jobs without waiting.
SQLite `chat_generation_jobs` is authoritative; `useGenerationQueueStore` mirrors its ordered jobs and projects the existing batch/timeline records.
`use-generation-queue.ts` only sends enqueue/cancel/clear intent and hydrates on chat/branch entry; it contains no browser pump or generation callback registration.
Typed RPC lives in `api/chat-generation-queue-api.ts`, with an ordered per-chat read/write lane in `lib/chat-generation-queue-client.ts` so a slow hydration cannot overwrite a later mutation.

**Invariants:**
- Exactly one generation per chat occupies the server registry, including the standalone first regenerate and native JSON calls; queue jobs wait for it rather than becoming another client execution path.
- Pending jobs survive reload/closed tabs and appear on another device; switching chats does not pause them.
- Failure retains its server error and advances; Stop keeps a partial variant and advances; Clear removes pending work only.
- `queue.updated` and reconnect `ready` notifications refresh canonical jobs through the existing authenticated per-chat channel; active queues retain that channel while another chat is visible.
- Server job IDs supply local record correlation, so restoring a queue requires no browser-only timeline ID; saved variants remain the finished rows and standalone records keep their existing lifecycle.
- Queue progress is separate from the streaming target: BR-4c replay writes `streamingMessageId` through `startGeneration`, while the mirror supplies status to the unchanged QueueManager pill, desktop popover and mobile sheet.
- The attachment owner wakes on a new running-job identity and after the prior local reader settles, so a next job starting before the previous reveal ends is not missed; it never re-POSTs generation.
- `use-agent-run-events.ts` shows one RP reply toast after the final successful job only when that chat is not on screen; canonical queue reads plus lifecycle revisions prevent late earlier-job checks from duplicating it.
- The same lifecycle channel feeds `chat-run-activity-store.ts` for the navigation writing badges (native RP/Co-Author only, not side agents); each `ready` reconciles `/api/agent-runs`, overlaying newer events so reload/reconnect and slow discovery cannot resurrect a completed run.
- `CharacterActivityBadge` overlays only character avatars (bottom-right, expanded/collapsed desktop and mobile navigation); chat rows deliberately have no indicators, while names and action buttons retain their geometry.
- The avatar circle uses theme `s3` with an animated accent pencil while writing, or solid `success` with a white check when ready; a surface-colored outer separator keeps it distinct from the image, status text lives in a shared tooltip/accessible label, and reduced motion disables the pencil animation.
- Successful background completion changes the overlay to a static check and `ready` until that exact chat is opened in play mode; RP waits for the canonical queue to drain, while errors/stops/asking never create a ready marker.
- Ready markers are browser-local UI state persisted across reloads, not server read receipts; writing takes priority without acknowledging older unread results, and opening a chat invalidates even in-flight completion checks.

---

## Media Gallery

Each character can have a media gallery (images) used as vision/attachment context and surfaced in the Build editor. The gallery is server-owned; `useGalleryStore` is purely a UI/cache layer.

**Non-negotiable invariants:**
- Optimistic create/delete/reorder roll back on error + toast.
- `describe` (vision caption) is **not** optimistic — it tracks a per-image `describing` set and reloads when it resolves, because vision describe is slow and can fail per-image.
- `load` is idempotent (no-op if already loaded); `reload` forces.

The gallery-only toggles (`includeGalleryInPrompt`, `includeAvatarInPrompt`, `avatarDescription`) are character/persona fields and flow through the snapshot store via `updateCharacter`/`updatePersona` — **not** through `useGalleryStore`.

`GalleryViewer`, `GalleryAccordion`, `GalleryGrid`, and `GalleryLightbox` (Build editor) all share the zoom/pan interaction via the `useImageZoomPan` hook (`hooks/use-image-zoom-pan.ts`), extracted from a duplicated implementation across `GalleryViewer` and `AvatarPanel`.

---

## Attachments (composer + message chips)

**One draft path for every composer.** `hooks/use-attachment-draft.ts` is the single picker/paste/drop path (`allowedKinds` gates kinds per surface: RP chat `image|audio|file`, Co-Author and the agent shell `image|file`); it reserves slots before awaiting and queues uploads in input order. Consumers: `chat/use-input-area.ts`, `coauthor/use-coauthor-input-area.ts`, and `agent-shell/use-agent-composer-attachments.ts` (the agent-shell wrapper on top of the shared hook). The upload seam is the external network boundary, not a second implementation.

**Chips and warnings** (all surfaces, desktop + mobile):
- `file-attachment-chip.tsx` — one chip component for pending and sent files (icon, name, `~N tok.` from the upload-computed `tokenCount`).
- `attachment-overflow-warning.tsx` + `hooks/attachment-overflow.ts` — the over-budget line above the composer; send stays enabled.
- `attachment-vision-warning.tsx` + `hooks/use-image-route-warning.ts` — attach-time warning when the active model lacks vision AND no fallback `visionModel` is configured (RP chat + Co-Author); text-only attachments never warn.

**Actions on sent files** ride one surface-independent seam: `sent-file-attachment.tsx` (the ⋯ menu / tap actions: summarize, show summary, restore full text, include/exclude, delete) with three mounts — `chat-file-attachment.tsx` (RP `MessageBlock`), `agent-file-attachment.tsx` (agent shell), and the Co-Author reusing the shared `MessageBlock` → `AttachmentGrid` path (proven by test, no own mount). Lightbox actions split the same way: `chat-lightbox-actions.tsx` / `agent-lightbox-actions.tsx` over the `AttachmentGrid` seam. `lib/send-attachments.ts`'s `toSendAttachment` is the one send-side mapper (typed against the schema-derived `WireAttachment`).

---

## Prompt Trace History

Prompt traces used to ship in every `SessionSnapshot` (`promptTraceHistory`). They are now **lazy-loaded and branch-scoped**: `useTraceHistoryStore` caches traces keyed by `${chatId}::${branchId}`, fetched on demand via `GET /api/chats/:chatId/traces`.

Keying by branch is what fixes two trace defects: switching branches changes the key, so the fetcher pulls the new branch's traces rather than showing the previous branch's stale set (no explicit invalidation hook needed for fork/activate/delete — they all change `activeBranchId`, which changes the key). The single **latest** trace still lives on the snapshot store (`promptTrace`) so the post-generation badge lights up immediately without a refetch.

Build Mode's prev/next trace navigation indexes the cached branch-scoped list. Each persisted trace exposes separate JSON downloads for the exact outbound request payload and the captured provider response; previews and legacy traces without response capture show only the request download.

---

## Shell Dispatch & Chat Modes

`AppShell` does not decide which central panel / left chrome / top bar to render with a tangle of ternaries. The decision is **registry-driven**: a pure manifest maps each `ChatMode` to a "package" of named surface parts, a catalog resolves those names to components, and a single hook joins `(chatMode × play/build × platform)` into ready-to-render elements.

```
chat-mode-registry.ts   CHAT_MODE_PACKAGES — pure descriptors (parts by NAME)
        │  getChatModePackage(chatMode) → ChatModePackage
        │  getShellRoutes() → flat route list (wouter hand-off)
        ▼
surface-parts.tsx       per-slot maps: name → component
        │  (SURFACES, LEFT_CHROME[desktop|mobile], TOP_BARS)
        ▼
use-shell-surface.tsx   useShellSurface({ showRail, onShowRail, update })
        │  joins chatMode (activeChat.mode) × navMode × platform
        │  clamps a stale `build` toggle to `play` when the mode has no build slot
        ▼  returns { surface, leftChrome, topBar } — ready elements
AppShell.tsx            renders shell.surface / shell.leftChrome / shell.topBar
```

Two orthogonal dimensions drive the shell:

- **`ChatMode`** (`"rp" | "coauthor" | "novel" | "group"` — defined in `@vibe-tavern/domain`, carried by the chat as `activeChat.mode`) decides *which package* renders — i.e. which central surface and its dedicated chrome. This is the rp/coauthor split (and where novel/group will live). It is the **single source of truth** for which shell renders; the shell reads it straight off the active chat.
- **`AppMode`** (`"play" | "build"` — defined in the registry, re-exported via `app-shell-types.ts`, carried by `useNavigationStore`) is the *editing axis* orthogonal to chat mode: `play` interacts with the chat, `build` edits the character/lore/script structure. Only modes whose package declares a `build` slot (today: `rp`) honor it; a `build` toggle on a build-less mode clamps to `play` at render time, so the toggle is preserved as user intent but never renders an impossible build screen.

**`coauthor` is a `ChatMode`, NOT an `AppMode`** — it never appears in `useNavigationStore`. Its package declares a `play`-only surface (`CoauthorMode` + `CoauthorSidebar`/`CoauthorRail` + `CoauthorTopBar`), no build slot. The shell renders the coauthor surface directly from `activeChat.mode === "coauthor"`; there is no nav-mode mirror to reconcile (an earlier `reconcileNavModeFromChat` was removed once the registry made it redundant).

Reserved-but-unimplemented modes (`novel`, `group`) have no package entry and fall back to the `rp` package via `getChatModePackage`, so the shell renders a sane default until a real surface is added. Adding a real chat mode is one registry entry + its catalog components — see [Adding a new chat mode](../guides/adding-a-chat-mode.md). The design and fix history are in `SURFACE_REGISTRY_REPORT.md` (planning repo).

---

## RP sidebar and character library

The desktop RP shell coordinates the left sidebar and Sidechat through `rp-sidebar-layout.tsx` and `desktop-sidebar-geometry.ts`.
Without a saved width, the desktop RP sidebar starts at the larger of 300 px and the theme width; resizing saves an explicit width, and reset returns to the implicit default.
The 300 px baseline budgets approximately 113 px for the compact Characters title after five 28 px controls, 20 px of toolbar insets, 26 px of title insets, and a 1 px border, rather than approximately 61 px at the coffee theme's 248 px width; actual text fit depends on the font and UI text size.
Explicit widths, including narrower ones, remain subject only to the existing geometry limits and available space.
When space is tight, Sidechat yields first toward its minimum, then the sidebar clamps or becomes the 54 px icon strip; stored preferences return as space permits.
Manual collapse keeps the icon strip and flyouts, while RP build retains its editor navigation at the selected width.
Co-Author keeps its separate sidebar and sizing.

In RP play, character and chat actions stay beside their section headings at compact and wide widths, with search and character tags directly below.
The character section is capped at half the available body, and the two list bodies scroll independently.
Wide width adds a List / Tiles choice and tile size and row density controls beneath the character list; chat section controls remain independent.
Compact rendering does not replace the preferred wide view.
The character library has its own search and filters, opens as a desktop dialog or a separate touch sheet, and selects a character only through an explicit pick.
The touch Rail retains its character-to-chat drill-in.

Chat excerpts are an opt-in device-local display preference, off by default, controlled by the preview icon next to Search in the wide desktop Chats header and by a labeled switch in touch character chat lists.
The client requests bounded batches only for eligible visible RP chats while that surface is open, drops stale responses on scope or preference changes, and keeps excerpts in memory rather than browser storage.
The projection and its omissions are described in [Sidebar chat previews](./api-reference.md#post-apichatssidebar-previews).

## Play Mode

`PlayMode.tsx` is the chat-focused layout (as opposed to Build Mode's editor layout). It composes `MessageList` + `QueueManager` + `InputArea`. PlayMode is selected by the shell dispatch when the active chat's package resolves its `play` surface (see [Shell Dispatch & Chat Modes](#shell-dispatch--chat-modes) above).

A deliberate remount detail: `MessageList` is keyed by `${chatId}|${branchId}` so message-local UI and Virtuoso's old-history cache reset at the branch boundary. `useStickToBottom` receives the same scope and establishes the native bottom position in a layout effect.

The story-plan strip (`components/chat/sidechat/StoryPlanStrip.tsx`, DR-11) mounts as the FIRST child of `PlayModeChatPane` — the shared chat pane behind both the desktop chat column and the mobile «Chat» tab — so both viewports show the same row: the active branch's story plan in curtain presentation, nothing while the plan is empty, the passed-check flash after a check, and the call-director / check-now actions (component details: [components doc](./components.md#storyplanstrip)).
Since DK-9 the strip carries the flash's second tone: when the server's clock advance (`advanceByClock` via the scene-record observer) promoted a due dated event, the refreshed plan's new current event flashes the promotion label (`story_cal_flash_promoted`) on the accent tint for ~6 s — the strip reads the branch clock through its own `useStorySceneClock` mount to gate the flash on the domain's due rule, and the two tones are mutually exclusive per change.

---

## Provider Modal Fork — RP vs Co-Author Binding

The app has **one shared pool** of provider connection profiles (endpoints, API keys, cached model lists, favorites) but **two independent binding + generation-settings surfaces**: the RP chat and the Co-Author. Both consume the same profile rows; neither duplicates connection data. The Co-Author shares ONLY the connection identity — every generation setting (model, samplers, reasoning, max output, context budget) lives on the per-connection `coauthor_connection_settings` row and is derived by `resolveCoauthorGenerationSettings` (domain), the ONE derivation.

| Surface | State | Modal | Persists |
|---|---|---|---|
| **RP** | `provider_profiles.is_active` + `default_model` | `ProviderModal` | Per-profile `defaultModel`, `isActive`, vision/sampler/per-model overlays |
| **Co-Author** | `ui_settings.coauthorProviderId` + the bound connection's `coauthor_connection_settings` row | `CoauthorProviderModal` (model selector is `CoauthorModelSelector`, a `ProviderModelSelector` fork) | The bound connection's own generation set (model + `ModelSettingsOverlay` fields) — never touches `defaultModel` or `isActive` |

**Resolution (`resolveCoauthorBinding`)** — a pure resolver in `lib/coauthor-provider-binding.ts`, shared by the hook layer, send gate, and modal: only an explicit, extant binding resolves (provider id present + profile found); the model is `coauthorSettings.modelName ?? profile.defaultModel`, the same row-first fallback as the backend boundary. A missing or deleted binding fails closed (`isReady: false` / `isDangling: true`) — never the RP active profile.

**Hook layer (`useCoauthorProviderBinding`)** — composes bootstrap settings + the shared provider-data store (profiles, the per-connection settings cache `coauthorSettingsByProfile`, tool-capability model cache) + favorites, and resolves the effective set through `resolveCoauthorGenerationSettings`. `saveBinding(profileId, modelName, settings?)` writes the connection's row first (read-modify-write `PUT /api/providers/:id/coauthor-settings`), then binds via `patchUiSettingsAction({ coauthorProviderId })`; `quickSwitchModel(modelName)` re-PUTs the bound connection's row only, auto-filling the context budget through the shared pin-aware helper (128 000 unknown-context fallback). The top bar pill, input-area token counter (desktop + mobile), and modal all read from here.

**Send gate** — `useChatController` computes `canSendViaActiveProfile` based on chat mode: RP requires the RP active profile + `defaultModel`; Co-Author uses `useCoauthorBindingState().isReady`, which succeeds only with an explicit binding whose model resolves — no binding disables sending with a "choose a model" prompt.

**`CoauthorProviderModal`** — a `MasterDetailModal` whose master list renders the shared `ProviderProfileList` in `selectionOnly` mode (bound/other profiles with an active marker, no drag/reorder/"+ New"); the detail pane edits the selected connection's own set — connection card, transport card, the `CoauthorModelSelector` fork, and the decoupled `ProviderSamplerPanel` (token padding hidden) — and the footer save action ("Use for Co-Author") persists the row and the binding. A "Manage connections" action hands off to the original `ProviderModal` for connection CRUD.

The original `ProviderModal` has no Co-Author mode flag (the temporary `providerModalMode` was removed). It is RP-only: activation, `defaultModel`, vision, samplers, per-model binding.

**Provider tabs — where things live** — the preset tables for the LLM, image-gen and STT tabs live in `apps/web/src/provider-presets.ts`; the family hooks (`use-image-profiles`, `use-stt-*`, `use-tts-*`, `use-whisper-model`, `use-kokoro-model`, `use-docker-status`) live in `apps/web/src/hooks/`; server-shared probe/discovery code (`packages/domain/src/tts-server-discovery.ts`) and the browser-safe capability tables (`imagegen-capabilities.ts`) stay in the domain leaf.

---

## Dev Tooling: ThemeTuner

`ThemeTuner` (`components/dev/ThemeTuner.tsx`) is a live, WYSIWYG theme-color workbench reachable only via the `#theme-tuner` URL hash (wired in `main.tsx`). It does **not** load the real app, so it needs no backend — it renders real markup-driven components plus faithful chrome replicas on the same Tailwind tokens, so what you see is exactly what a tuned theme produces. Intended for iterating on theme palettes, not for end users.

---

## i18n

Multi-language support is **registry-driven** via `i18n/registry.ts` (the `LOCALES` array) — `en`, `ru` and `zh-cn`.
The three resources are bundled in `i18n/i18n.ts` (`RESOURCES`, static imports) and initialized synchronously, so a switch is an in-memory swap with no flash of raw keys.
`i18nInitOptions(lng)` carries `lowerCaseLng: true`: without it i18next canonicalizes `zh-cn` to `zh-CN` and serves English for every key.
`LocaleProvider` (`i18n/context.tsx`) sets `document.documentElement.lang` to the active locale, and the `useT()` hook returns the translation function; `getT()`/`getLocale()` (`i18n/locale-helpers.ts`) expose the last-known locale to non-React code.

Adding a language is a four-step change — the JSON, one registry entry, the bundled resource and the `i18next-cli` locale list: [Adding a new language](../guides/adding-a-language.md).
The third locale's own guide — its glossary, fonts, typography and input method — is [The Simplified Chinese locale](../guides/zh-cn-locale.md).
`apps/web/src/i18n/locales.test.ts` holds every registered locale against English and turns red on a key added to `en.json` alone.
The architecture and the pre-React placeholder exception are in [AD-021](./decisions.md#ad-021-locale-registry-over-scattered-type-literals-for-i18n); the layout strategy for translated text is in [AD-022](./decisions.md#ad-022-flexible-layouts-over-fixed-widths-for-translated-text).

**Key consideration:** Russian text is 20–30% longer than English, and Chinese is shorter — but it breaks between any two characters, so a sentence in a narrow column wraps where English and Russian do not.
Do **not** fix-width i18n strings (no `w-[…px]`/`w-[…ch]` on translated text); let containers size to content and use `min-w` only for tap targets.
Prefer generous horizontal padding (`px-4` over `px-2`) and verify at mobile width. Full guidance in AD-022.

**Fonts:** `apps/web/public/fonts/zh-cn/` holds Noto Sans SC and LXGW WenKai as woff2 slices with `unicode-range`, declared in the generated `styles/zh-cn-fonts.css`; `styles.css` sets `--font-ui` and `--font-body` under `html:lang(zh)` alone, so English and Russian request nothing from that folder.
**Input:** `isTextComposing(event)` (`lib/is-text-composing.ts`) is the one predicate a text field reads before acting on a key while an input method composes; `lib/is-text-composing.test.ts` sweeps the tree for a field that does not.

---

## Prompt Manager Modal (`PromptManagerModal.tsx`)

The advanced prompt editing surface. Opened from the top-bar preset dropdown. Renders `PromptOrderCanvas` when `advancedMode` is true.

### Data flow

```
AppShell
  ├── bootstrapData.promptPresets → promptPresets prop
  ├── activeChat.promptPresetId  → activePresetId prop
  ├── snapshotStore.activeCharacter → characterFields prop
  │
  └── PromptManagerModal
        ├── activePreset → draft state (useEffect on preset ID change)
        ├── draft.promptOrder → PromptOrderCanvas
        ├── draft.customInjections → PromptOrderCanvas
        ├── characterFields → CharacterCanvasDraft → PromptOrderCanvas
        │
        ├── handleSave → updatePromptPresetAction → refreshPresetsInBootstrap
        └── onCharacterFieldUpdate → key mapping → saveCharacterAction (partial patch)
```

### Draft management

The modal maintains a local `DraftData` state initialized from `activePreset`. On save, the full draft is serialized (`aiAssistantPrompts` → JSON string) and sent via `updatePromptPresetAction`. The action refreshes the bootstrap store so the preset list stays current.

### Regex Rule and Profile workspace

The Regex tab presents standalone Rules and nested Profiles in one flat visual order.
A Rule has exclusive ownership: it is either Standalone or a member of exactly one Profile.
Its explicit assignment selector is the authoritative workflow; drag-and-drop remains an acceleration path, including the temporary **Move to Standalone** target shown only while a member is being dragged.

#### Manual Rule lifecycle

**Create Rule** and **Create Rule in Profile** open the same local-only draft with the intended `profileId | null`.
The draft contains no synthetic Rule content: find and replacement start empty, the name is either the user's list entry or empty for the in-Profile action, and Active starts off.
Opening or cancelling this draft makes no API call and creates no placeholder row.
Save remains blocked until the name is non-empty and the find expression parses, then performs exactly one `POST /api/regex/presets`; a child Rule is born directly in its Profile through `profileId` instead of being created and attached in two steps.

#### Profile membership and persistence

Each Profile exposes **Create Rule** and **Add existing** actions plus the same actions in its zero-member `EmptyState`.
**Add existing** uses `LinkBindingPopover` with `showPills={false}` because membership is already visible in the nested list.
The picker contains Standalone Rules plus current members only, and each toggle attaches or detaches immediately; Rules owned by another Profile are never offered.

Profile editing uses one autosave lifecycle.
Text changes coalesce behind a 1-second debounce, discrete controls save immediately, failures restore the last confirmed snapshot and show an error, and pending work flushes before selection changes or modal close.
Profile Export and both Delete modes live in `MasterDetailFooter`; the Save action is reserved for Rule drafts and existing Rules.
The Regex assistant uses `AiAssistantShell` structured actions, which remain compact on desktop and stack as full-width 44px controls with safe-area spacing on mobile.

#### Availability and nested-list behavior

`regex-availability.ts` is the only status derivation; list rows and editors consume its result rather than reconstructing reachability.
Profile precedence is **Disabled** → internal **Loading** for an unknown non-global link count → **Unbound** for confirmed zero links → **No enabled Rules** → **Active · N Rules**.
The internal Loading state renders no misleading status badge.
Standalone Rule precedence is **Disabled** → Loading/Unbound for its own links → **Active**.
A member Rule is disabled when either the Rule or its Profile is disabled; otherwise the Profile's global/link state controls reachability, while the member's own stored global flag and links remain dormant until detach.

Search evaluates the complete member collection before collapsed visibility.
A member match temporarily reveals its parent and the matching member; a Profile-name match reveals that Profile and all its members.
Clearing search restores the exact manual expansion set, and reordering remains disabled while filtering.

### Regex imports and prompt-preset portability

All three Regex-bearing import surfaces create exactly one Profile whenever at least one Rule is present, including single-Rule files:

1. A prompt-preset import creates a Profile linked to the newly imported prompt preset.
2. A character-card import creates a Profile linked to the imported character.
3. A standalone Regex file requires the user to choose the current prompt preset, current character, all chats, or unbound; unavailable current targets are disabled in the preview.

Every preview summarizes the source Rule states and exposes **Enable Profile after import**.
The toggle defaults off; turning it on creates the Profile active immediately, so every source-enabled Rule can run without individual activation while source-disabled Rules remain disabled.
The Profile, links, and member Rules are submitted as one atomic bundle, and every Rule is inserted with its Profile membership already set.

Prompt-preset export reads the saved preset and fetches authoritative current Rules and Profiles even when the Regex tab was never opened.
It includes directly preset-linked Standalone Rules and every member of directly preset-linked Profiles, including disabled members and directly linked entities that are also global.
It excludes global-only reachability, members of unlinked Profiles, and dormant links stored on Profile members; results are deduplicated by Rule ID and follow `buildFlatVisualOrder`.
Any Rule/Profile listing or link-resolution failure shows `promptManager.regex.exportFailed` and prevents the download instead of producing a partial file.

### Character field updates

Character edits bypass the preset entirely. The `onCharacterFieldUpdate` callback:
1. Maps canvas keys (`charSystemPrompt`, `charPostHistory`, `charDepthPrompt`, `charDepthPromptDepth`, `charDepthPromptRole`) to API field names (`systemPrompt`, `postHistoryInstructions`, `depthPrompt`, `depthPromptDepth`, `depthPromptRole`).
2. Calls `saveCharacterAction` with a partial patch.
3. The snapshot ingestion updates `activeCharacter` in the store, which flows back to the canvas reactively.

---

---

## Mobile Detection

`useIsMobile()` hook — returns `true` for viewports below the mobile breakpoint. Used throughout `MessageBlock` to branch between desktop and mobile UI:

- Desktop: hover-reveal actions, portal overlay for variant controls, AnimatePresence slide
- Mobile: three-dot menu, MobileVariantCarousel, full-bleed layout

The component calls `useIsMobile()` after all other hooks but before the early return, so it doesn't violate React's rules of hooks.

---

## Setup Wizard & First-Run Flow

### Overview

The **Setup Wizard** (`SetupWizard.tsx`) is a modal overlay that guides new users through initial configuration. It appears automatically on fresh database installs (when `bootstrapData.isFirstRun === true`) and can be dismissed or re-invoked from the placeholder page.

### Two Paths

| Path | Steps | Purpose |
|------|-------|----------|
| **A — Manual** | Provider → Persona → Character | Step-by-step setup for new users |
| **B — Migration** | ST Import → Provider | Bulk-import from SillyTavern folder |

A top-level **PathSelector** screen lets the user choose. A "Skip all" link dismisses the wizard entirely.

### Step Architecture

Each step is a self-contained function component with `onComplete` and `onSkip` callbacks. The wizard shell (`SetupWizard`) manages path/step state and renders the appropriate component:

```
SetupWizard
├── header (title + StepIndicator for Path A)
├── PathSelector (choose path)
├── ProviderStep (form + test + model select)
├── PersonaStep (name, description, pronouns, avatar crop)
├── CharacterStep (create or import card)
└── StMigrationStep (bulk ST folder import)
```

### Provider Step

Uses the shared `ProviderForm` component (same as settings modal). Key behaviors:

- **Existing profile detection:** On mount, checks `providerProfiles[0]`. If found, starts in **collapsed view** (profile card + test hi + model selector).
- **Collapsed view:** Shows a compact card with preset label, "✓ Provider active" badge, "Edit" link, and a "Test Hi" button. "Next" transitions immediately.
- **Edit mode:** Full `ProviderForm` with test connection + model fetching. "Save" collapses and calls `onComplete`.
- **Back from next step:** Returns to collapsed view, not the full form.
- Model dropdown uses `ProviderModelSelector` which portals into `#modal-portal` to stay inside the Radix focus trap.

### Persona Step

- Pre-fills from existing persona (`defaultForNewChats` or first persona in bootstrap store)
- **Pronoun selector:** Pill buttons for none/he/she/they/it/custom
- **Avatar upload:** File picker → `AvatarCropModal` (circular crop) → cropped file uploaded via `uploadAsset` on save
- Saves via `createPersona` or `updatePersona` (supports `avatarAssetId`)

### Character Step

Two modes:
1. **Manual creation:** Name + description + first message + avatar crop. Uses `handleCreateCharacter(..., avatarFile)` which accepts the cropped avatar.
2. **Card import:** "Upload Card" button parses `.png`/`.json` via `extractPngMetadata` → `parseCharacterMetadata`, shows preview (avatar, name, description, tags) before importing.

### Placeholder Page

When `hasActiveSnapshot === false` and wizard is not visible, `AppShell` renders a centered placeholder with:
- "Welcome" heading
- "Create Character" button
- "Import Character" button (file picker)
- "Setup Wizard" / "Setup Provider" utility links

### Ghost Chat Prevention

When the last character is deleted, `deleteCharacterAction` clears both `activeChatId` and the snapshot store to prevent showing a stale "ghost" chat. The sidebar persona fallback reads from `bootstrapPersonas` when snapshot is empty.

### Modal Centering & Portal Anchor

The wizard uses `Modal` (Radix Dialog). The overlay uses `flex items-center justify-center` instead of CSS transforms to avoid coordinate system corruption for `position: fixed` descendants (model dropdown, crop modal). `#modal-portal` inside `Dialog.Content` keeps portaled content within the Radix focus trap.

---

## Sidebar Persona Display

The sidebar reads persona name/avatar from `snapshot?.persona` with fallback to `bootstrapPersonas` (the personas list from the bootstrap store). This ensures the persona is always visible even when no active snapshot exists (e.g., after deleting the last character).

### Avatar Image Rendering

`styles.css` resets `overflow-clip-margin: unset` on `img.object-cover`, including sidebar and top-bar avatars. Chromium's default `content-box` clip margin causes aliased downscaling when `object-fit: cover` crops a non-square source into a square slot ([Chromium #572863043](https://issues.chromium.org/issues/572863043)). Parent `overflow-hidden` containers retain avatar clipping; source files, dimensions, and crop framing are unchanged.

---

## Dice System

The Dice System is an opt-in, server-authoritative tabletop-style dice engine. Enabling it (Build → Insights → third toggle) mounts a composer panel and routes rolls through server-side `scriptKind: "dice"` scripts whose `resolve()` is the only randomness channel — replacing the legacy prompt-time dice mechanisms (below). The engine is entirely additive: with Dice off, the wire body is byte-identical to a no-Dice send and the composer produces zero DOM, while historical user-message dice metadata stays visible.

**Data layer (server-authoritative by refetch):**
- `stores/dice-store.ts` is keyed by `${chatId}|${branchId}` (mirroring `generation-queue-store`). State: `definitions`, two lanes `{normal, immersive}` (each `{revision, rolls}`), `rollingRequestIds`, `lastError`. Because the dice mutation routes return `{ok:true}` (not a lane body), every mutation resyncs via `refreshPending()` after the API call — the server is the source of truth; `setIncluded`/`chooseAttempt` flip optimistically then confirm-or-rollback. `roll` mints a `requestId` reused across its own retries so rapid clicks cannot duplicate. Never caches bound message data (`boundMessageId != null`).
- `api/dice-api.ts` is the thin typed RPC client (mirrors `script-api.ts`) over the 7 backend dice endpoints. The roll request body carries only `{scriptId, checkId, actorType, actorId, mode, requestId}` — the client never submits faces/totals.

**Send threading (`use-chat-controller.ts`):** `handleSend` captures `{diceMode, pendingRevision}` via `readDiceSendState()` ONLY when the active pending lane has a bindable (included) roll; otherwise the commit intent is `undefined` and the send is byte-identical to today (both stream and non-stream). `diceSendBlockReason` (pure, exported) mirrors the backend bind gate — an unresolved `choose` among included rolls, or a persona/character actor mismatch (frontend-only check), blocks the send. Conflict recovery (`tryHandleDiceSendConflict` + `diceConflictCode`) detects the structured code from EITHER send mode (non-stream `DiceApiError` HTTP 409 body, or stream `ProviderStreamError.code` SSE event) and resyncs the pending lane while KEEPING the draft (`restoreDraftAfterSendError`).

**Pending-user continuity (`stores/chat-store.ts`):** `ChatGenerationState.pendingDiceRolls` captures the active lane's included rolls at `startGeneration` via `captureBindableDiceRolls(chatId)` — a one-time `getState()` snapshot of the snapshot+dice stores (no subscription; verified acyclic). The capture is active-chat-scoped and `pendingContent`-independent, so attachment-only sends (empty draft) bind exactly like prose. The bundle is frozen by construction (immer immutability means later lane refreshes create new roll objects; captured references stay settled). Reconciliation is by construction, not active dedup: the helper grabs the same included rolls the server binds, and `MessageScroller`'s `alreadyPersisted` check drops the `__pending-user` shell the moment the committed message enters `messageOrder` — no flicker, no duplication. `finishGeneration`/`abortGeneration` reset `pendingDiceRolls: []`.

**Composer UI:**
- `components/chat/DicePanel.tsx` is a centered sibling of `QueueManager` above the composer — compact Roll/rolling/ready/choose-required states; produces zero DOM when Dice is off.
- `components/chat/DiceTray.tsx` is the full tray: desktop opens as an upward Radix Popover (`side="top"`); mobile opens the same content through `BottomSheet`. Persona/character actor selection; script-grouped checks; Normal reroll/remove/clear; Immersive retry-policy labels, persisted include/undo, `choose` finalization, stale-actor grouping, and a polite `aria-live` result region. Multiple dice never displace the chat.

**Rendering (shared primitive):** `components/shared/dice-faces.tsx` is the 2D SVG face renderer (`DiceFace`/`DiceFaces` + `glyphFor`/`extremityTone`), consumed by the tray, the panel, and the message badge. Seven glyphs (d4/d6/d8/d10/d12/d20/d%) in a shared 1.5-stroke language; color semantics are deterministic from data only (max face → success tint, 1-face → danger tint; the aggregate outcome is never recolored from `final.outcome`). Settle animation fires **once per roll/attempt id** via a `useRef<Set>` seen-key gate (never on lane refresh or sibling updates), with both a CSS `@media (prefers-reduced-motion)` block and a JS `matchMedia` guard. Full a11y: `role=list/listitem`, an `aria-label` enumeration of every face, and a visually-hidden full enumeration so the `+N more` overflow never hides results from screen readers.

**Message metadata (`components/chat/message-meta/dice-rolls.tsx`):** one `roles:["user"]` descriptor renders the message-owned snapshots through the `MessageMetaRegistry` (registered at module load via a side-effect import in `message-meta/badges.tsx` — `MessageShell` itself is untouched). Compact: a single roll shows `Ic.dice` + mono total + check label + an inline `DiceFaces` row; multiple collapse to an `{n} checks` summary. Click opens a read-only detail (desktop Popover / mobile BottomSheet): actor, captured script/check labels + revision, notation, every attempt, strict outcome/degree/constraint, timestamp. **Historical truth is frozen by construction:** the badge reads ONLY `ctx.diceRolls` — never the dice-store, `diceEnabled`, or live script definitions — so it survives Dice being disabled and is untouched by script rename/edit/delete. **Message isolation** is architectural: one `metaCtx` per `MessageBlock`, and the `seenIds` ref lives per-badge, so updating message A's rolls never re-renders B's badge or replays its settle animation.

**Authoring (`components/build/editors/`):** `ScriptEditor` gains a Prompt/Dice `SegmentedControl` (with a `DestructiveConfirmModal` on type change — code is never transformed), a kind badge on list rows, and a dice-kind `DiceScriptTester` rendering discovery checks + deterministic sample rolls from the `ScriptTestResult` union. `script-api-reference.tsx` is kind-routed: the dice branch documents the real sandbox contract (`context.dice.register`/`roll`, frozen `context.actor`/`priorAttempts`, strict|narrative resolution) and warns against `injectMessage`/`/roll`/`Math.random`. `script-templates/fate-die.js` is a one-d20 strict check registered `scriptKind:"dice"`. `AiAssistantModal` selects the `dice_script` mode for dice scripts.

**Insights config (`InsightsPanel.tsx`):** a third `FeatureToggleRow` writes `{diceEnabled}` through the same optimistic pending-locked patch as Objective/Scene. When enabled: a compact `SegmentedControl` writes `{diceMode}` (Normal/Immersive with tooltips), an eligible-scripts status line, and — at zero eligible — an `EmptyState` offering 'Use Fate Die template' (primary) and 'Create custom Dice script' (secondary). The CTAs write a typed one-shot intent into `stores/build-navigation-store.ts` (`requestDiceCreate` mints the idempotency nonce; `consumeDiceCreateIntent` is atomic read-then-clear), consumed by `ScriptEditor.handleAdd` on mount — double-click/retry yields exactly one script (the server unique constraint on `creationIntentId` is the backstop).

**Legacy prompt-time mechanisms (functionally unchanged, labeled legacy):** two pre-engine dice mechanisms remain available but are superseded by the Dice engine and visibly labeled legacy:
- The `{{roll::NdS}}` macro, registered in `createFullMacroEngine` (`packages/prompt-pipeline/src/macro-registry.ts`), resolves inline at prompt-assembly time to a bare total — uncontrolled randomness with no UI, no per-roll record, and no authoritative outcome. It is intentionally not promoted in any new surface; the dice API reference warns against it.
- The `/roll` template (`components/build/editors/script-templates/dice.js`, `scriptKind:"prompt"`) parses `/roll NdS[±M][adv|dis]` from the latest user message, rolls via `context.randomInt`, and injects a system message through `context.chat.injectMessage`. It is visibly labeled legacy in the template picker (i18n key `script_template_dice` — "(legacy)" EN / RU equivalent).

The Dice engine (`scriptKind:"dice"`, the `fate_die` template, `context.dice.roll`) is the supported replacement: bounded notation, server-sourced randomness, persisted attempts, and authoritative strict outcomes.
