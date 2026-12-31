# Architectural Decisions

> **Why things are done the way they are.** Not what the code does, but why this approach was chosen over alternatives.

---

## AD-001: Bottom-Pinning over Delta-Anchoring for Variant Switches

**Status:** partially superseded — the rAF bottom-pin is gone, the portal overlay stays. See the update at the end of this entry.

**Context:** When switching message variants (swipes) on desktop, the message height changes. This causes Virtuoso to recalculate scroll position, making the variant control arrows drift away from the cursor.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|---------|
| **Delta-anchoring** | Calculate height delta, adjust `scrollTop` by that delta | Fragile — Virtuoso's internal measurement cycle can happen after our adjustment, undoing it. Spring animation settling time varies. |
| **Layout animation** | `motion.div layout` on the message wrapper | Conflicts with Virtuoso's own height measurement. Causes flicker and incorrect scroll positions. |
| **Bottom-pinning** | Force `scrollTop = scrollHeight` for 900ms via rAF loop | Works regardless of spring timing, Virtuoso quirks, or message length. |

**Decision:** Bottom-pinning via `requestAnimationFrame` loop + portal overlay for controls.

**Rationale:**
- The 900ms window covers Virtuoso's measurement cycle + Framer Motion's spring settling
- The portal overlay (`createPortal`) keeps the actual clickable arrows at fixed screen coordinates
- Together they guarantee the cursor stays over the arrows during the entire transition
- If the message is at the bottom of the chat (most common case for variant switching), bottom-pinning is exactly the right behavior — the user expects to stay at the bottom

**Trade-off:** Brief visual "stickiness" at the bottom during the pin window. Acceptable because the user is actively interacting with variant controls and not scrolling.

**Update (hybrid scroll refactor):** the rAF bottom-pin was removed; the portal overlay for the variant controls remains.

Chat scrolling is now governed by one rule (`apps/web/src/lib/stick-to-bottom.ts` + `apps/web/src/components/chat/use-stick-to-bottom.ts`): `pinned` means the viewport is at the bottom, and a size change in the stable recent tail writes the exact native bottom offset. Older history remains virtualized and its delayed height notifications only reconcile estimates. Switching a visible variant changes the stable tail's height, so it needs no variant-specific pin.

A pinned view detaches only after wheel, touch, scrollbar, or keyboard scroll intent. This prevents Firefox's delayed nested-scroll restoration after reload, and Virtuoso's own position corrections, from being misclassified as reader navigation.

This removed the global DOM query and 900ms write loop. The scroll container ref and its stable tail observer are owned by `MessageScroller`.

The portal overlay is untouched. It solves the other half of the original problem — keeping the clickable arrows at fixed screen coordinates while the message resizes — and that problem has not gone away.

One behavior changed deliberately: when the user has scrolled up, switching a variant no longer yanks the view down.
The 900ms pin did that unconditionally, overriding the position the user had chosen.

Why the original decision missed this: the options table weighs three ways to fight Virtuoso's measurement cycle but does not separate the frequently resizing pinned surface from older virtualized history. Once those regions have different ownership, both can use their natural mechanism without racing.

**Mobile reading-navigation update (2026-10-28):** a mobile variant landing is explicit reading intent, not passive content growth.
`MessageScroller` supplies a scoped navigation callback through `MessageScrollContext`; the carousel requests it before committing the landing, and `useStickToBottom` remains the only owner of vertical scroll writes.
The controller detaches bottom follow, reveals the variant start only if it is above the viewport, and preserves that reading position throughout the native height transition.
After the carousel's native CSS animations settle (including cancellation), the controller recomputes the real bottom pin; a short landing can re-pin normally without a timer-based override.
Wheel/touch/keyboard navigation, explicit bottom navigation and a chat/branch reset cancel the reading transaction; an older completion cannot override them.
Desktop variant switching retains its portal overlay and ordinary bottom-follow rule.

---

## AD-002: True Carousel over Gesture-to-Slide for Mobile Variants

**Context:** Mobile users need to swipe between message variants. Two approaches for horizontal drag interaction.

**Options considered:**

| Approach | Description | Feel |
|----------|-------------|------|
| **Gesture-to-slide** | Current panel slides out after drag threshold, next slides in | "Cheap" — content isn't visible during the gesture. Feels like a page turn. |
| **True carousel** | Previous/current/next panels rendered side-by-side, content follows finger | "Premium" — content is visible during drag. Feels like a native carousel. |

**Decision:** True 3-panel carousel.

**Rationale:**
- RP users swipe frequently between variants to compare responses — seeing the content during drag is valuable
- `items-start` on the flex track prevents height-stretch (each panel is its natural height)
- `dragDirectionLock` + `touchAction: pan-y` prevents horizontal drag from blocking vertical scroll
- Height is locked to the current panel and smoothly adjusted after the slide commits — avoids layout jumps during drag

**Trade-off:** Three panels rendered simultaneously. Acceptable because only markdown text is rendered (no images or heavy components), and only the current panel's content is actively measured.

**Engine update (2026-10-28, mobile swipe gestures report step 2):** the true carousel remains, but native horizontal overflow plus CSS scroll snap replaces Framer Motion's JavaScript drag engine.
The old engine could commit the horizontal component of a cancelled vertical gesture, suppress text selection, and leave the track locked if a new touch interrupted its animation promise.
The browser now owns axis arbitration, momentum, snapping and interruption; there is no drag-end velocity threshold or animation promise in `MobileVariantCarousel`.

- Every variant has an equal full-width snap slot; the 12px spacing is a track gap, never padding that changes text width on landing.
- Only current ±1 mount content, keyed by stable variant identity, so an adjacent landing preserves the overlapping Markdown panels.
- Native `scrollend` commits the landed index; feature-detected older engines use a quiet-scroll fallback that requires snap alignment and no active touches.
- The current slot alone drives the viewport height through `ResizeObserver`; a height-only resize does not reset horizontal scroll.
- Busy text swipes use hidden horizontal overflow and reject queued landings; image slots retain `VariantControls`' `swipeWhileBusy` exception.
- Non-current slots are `aria-hidden`, inert, non-interactive and excluded from translation; the current text remains natively selectable.

**Feel trade-off:** a slow native drag crosses roughly half a slot to change pages (rather than the old ~22% threshold); native momentum still allows a flick to land early.
This update covers the pager engine only; display-regex parity, smooth external chevrons and mobile scroll-to-start are separate report steps.

**Chevron-arrival follow-up:** an explicit adjacent control request may commit when its named snap position is physically reached within the existing 1px rounding tolerance, without waiting for a later native `scrollend` notification.
The former scrollend-only gate could leave the old height after the new panel was already visible.
This fast path never infers intent from a touch gesture: new pointer/touch/wheel/keyboard input, resize, busy activation and external selection clear the request; ordinary swipes retain settle-only commits.
Height measurement and the list-owned reading-navigation transaction still begin at the actual landing, not when the arrow is pressed; no timer or velocity threshold is added.

---

## AD-003: Portal Overlay for Desktop Variant Controls

**Context:** The variant switch arrows (◀ ▶) must stay under the cursor during the height transition.

**Decision:** `createPortal(controls, document.body)` with fixed positioning during the 450ms transition window.

**Rationale:**
- `position: fixed` is immune to scroll position changes, layout shifts, and Virtuoso recalculations
- The portal renders at the exact screen coordinates of the original controls
- After the transition window, the portal is removed and the original (now correctly positioned) controls take over
- Simpler than trying to synchronize React state with Virtuoso's measurement cycle

**Trade-off:** Brief visual discontinuity if the user scrolls during the overlay window. Extremely unlikely — the user is clicking variant arrows, not scrolling.

---

## AD-004: Ghost Message Filtering in MessageList

**Context:** After sending a message, the optimistic UI shows a pending user message. When the backend confirms, the snapshot includes the persisted message. Without filtering, the same message appears twice.

**Decision:** Filter the last persisted user message from the rendered list if its content matches `pendingUserMessageContent`.

**Rationale:**
- Content-based matching is reliable because the pending content is set from the same string that gets persisted
- The filter is reactive — it activates only during streaming and deactivates when the snapshot arrives
- Synthetic pending ids are appended to the stable footer tail, so there is always exactly one visible copy
- Simpler than tracking message IDs (the pending message doesn't have a server ID yet)

**Trade-off:** If two identical user messages are sent in sequence, the second could be filtered. Prevented by the UI — the send button is disabled during streaming.

---

## AD-005: Synchronous Script Execution

**Context:** User-written scripts modify character data and chat state before prompt assembly.

**Decision:** Synchronous execution in `node:vm` with 5-second timeout, ordered by `sort_order`.

**Rationale:**
- **Deterministic ordering** — each script sees the mutations of all previous scripts. Async execution would require complex dependency resolution.
- **No race conditions** — no `Promise.all()` surprises, no interleaving.
- **Security** — superseded: `node:vm` is retained for its synchronous execution contract (timeout, exception propagation, mutation transfer), NOT as a security boundary — guest code can reach host capabilities via constructor chains; see AD-024 and [Scripts — Confinement posture](./scripts.md#confinement-posture).
- **Janitor AI compatibility** — Janitor executes scripts synchronously. Matching this behavior ensures compatibility.

**Trade-off:** Scripts can't do async I/O (no `fetch`, no `setTimeout`). Acceptable because scripts are meant for prompt manipulation, not network calls.

---

## AD-006: Monorepo with Strict Package Boundaries

**Context:** Code is split across 5 workspace packages plus 2 apps/services with one-directional dependencies.

**Decision:** `domain` → `db` / `api-contracts` / `prompt-pipeline` / `import-export` → `api` → `web`.

**Rationale:**
- **Boundary enforcement** — `arch-gate` checks dependency direction before typechecking. `prompt-pipeline` cannot import from `db`.
- **Shared types** — `domain` is the single source of truth for all type definitions. Both frontend and backend import from it.
- **Atomic changes** — adding a DB column touches domain → db → api-contracts → api → web in one PR. No versioning ceremony between packages.
- **Testable in isolation** — `prompt-pipeline` is pure (no I/O, no DB). Unit tests don't need a database.

**Trade-off:** More files to touch for cross-cutting changes. Acceptable because the monorepo tooling (Bun workspaces, TypeScript path aliases) makes navigation seamless.

**Build and type checking:** Bun builds the workspaces. TypeScript checks source through path aliases with shared `noEmit`; there are no composite projects, declaration builds, or duplicate typecheck-only configs.

---

## AD-007: Zustand over Redux for State Management

**Context:** Frontend needs a state management solution for the backend snapshot + UI state.

**Decision:** Zustand with Immer for immutable updates. Derived data is memoized with `useMemo` and Zustand's `useShallow` where needed.

**Rationale:**
- **No boilerplate** — no actions, reducers, dispatchers, providers, or middleware. `create((set, get) => ({ ... }))` is the entire API.
- **No context** — Zustand stores are plain JS modules. No `<Provider>` wrapping. Store updates don't trigger React re-renders unless the subscribed slice actually changes.
- **External store compatibility** — `useSyncExternalStore` integration means React treats Zustand like any other external data source.
- **Focused selectors** — components subscribe to narrow slices; derived arrays/objects use `useShallow`/`useMemo` to avoid unnecessary renders.
- **Snapshot pattern** — the backend sends a monolithic snapshot. Zustand's `set()` replaces the entire state atomically. Redux would need a "hydrate" action that touches multiple reducers.

**Trade-off:** Less structured than Redux. No time-travel debugging without extra setup. Acceptable for a local-first app where the backend is the source of truth.

---

## AD-008: SQLite over PostgreSQL

**Context:** Local-first single-user app needs a database.

**Decision:** SQLite with WAL mode, accessed via Drizzle ORM + `bun:sqlite`.

**Rationale:**
- **Zero-config** — no server process, no connection string, no authentication.
- **Single file** — the entire database is `data/vibe_tavern.db`. Backups = copy the file.
- **Bun-native** — `bun:sqlite` is built into Bun. No native bindings to install.
- **WAL mode** — concurrent reads with single writer. Perfect for single-user load profile.
- **Portable** — the DB file works on any OS. No platform-specific setup.

**Trade-off:** No concurrent writes (single writer). Acceptable — only one user at a time. No built-in replication — but the single-file approach makes manual backup trivial.

---

## AD-009: Hono RPC Client for Type-Safe API Calls

**Context:** Frontend needs to call backend API with compile-time safety.

**Decision:** Shared Hono router definition used by both server and the `apps/web/src/api/client.ts` RPC client; `unwrapRpc` infers every response body from the route, so web modules carry no hand-written response types.

**Rationale:**
- **Zero code generation** — the Hono client infers types from the router definition at compile time.
- **No OpenAPI/Swagger** — the router IS the contract. No separate spec file to maintain.
- **Change once, catch everywhere** — if a route parameter type changes, TypeScript errors appear in both frontend and backend.

**Trade-off:** Frontend and backend must share the router type definitions (via workspace packages). Currently achieved by both importing from `@vibe-tavern/api`.

---

## AD-010: react-virtuoso over react-window for Message List

**Context:** Chat branches can exceed 1,000 variable-height Markdown messages. The pinned viewport must also follow in-place height changes (streaming, disclosures, images) before paint. Making Virtuoso's row ResizeObserver synchronous removed the delay but caused observer feedback loops when scrolling changed the rendered row set.

**Decision:** react-virtuoso.

**Rationale:**
- **Dynamic height** — Virtuoso measures each item automatically. react-window requires `estimateSize` which is inaccurate for variable-length markdown content.
- **Stable footer boundary** — the newest five 20-message pages render in the footer, outside the virtualized row set. A native ResizeObserver can keep that bounded tail pinned without re-entering row measurement.
- **Bounded long-chat cost** — branches with 1,000+ messages keep their older prefix virtualized while only 81–100 recent messages stay mounted.
- **Chat-optimized** — Virtuoso was designed for chat UIs. react-window is general-purpose.

**Trade-off:** The footer keeps up to 100 recent message components mounted even when the reader scrolls deep into older history. This fixed cost is intentional: it isolates the pinned surface from virtualizer measurement while keeping total DOM work bounded.

---

## AD-011: Single-Process Architecture

**Context:** Backend needs to serve API + static files + handle AI streaming.

**Decision:** One Bun process does everything.

**Rationale:**
- **Local-first** — no horizontal scaling needed. One user, one machine.
- **Zero network hops** — API and DB are in the same process. SQLite queries take microseconds, not milliseconds.
- **Simple deployment** — `bun run dev` or a single `.exe`. No docker-compose for local use (Docker is optional).
- **Cold start** — port reachable in milliseconds, fully operational in 2–7s (loading placeholder bridges the gap; see AD-018). No container orchestration, no health checks.

**Trade-off:** No horizontal scaling. Acceptable — the app is explicitly single-user by design.

**Update (restart after a restore, 2026-12-21 — the owner's decisions of 2026-12-12 and 2026-12-16; the readings are the supervisor's, offered for her veto):** one Bun process still does everything, and it still never starts a successor itself.
Where something outside it can start it again, the server asks: a staged restore exits with one dedicated code, `RESTART_REQUESTED_EXIT_CODE` (75) in `services/api/src/domain/update/update-orchestrator.ts`, and the update's exit keeps 0.
The Android launcher reads that one code — no file, no log line, no timer — and starts the server again once on the same thread; a stop the person pressed is never overridden, and a second request with no readiness in between ends the service with a notification that says why.
A container with the shipped `restart: unless-stopped` policy comes back on any exit.
The desktop keeps the one process and no launcher until the move to Electron, which the owner decided; Electron's main process takes the supervisor's role then.
Her words are quoted verbatim in `RESTART_AFTER_RESTORE_PLAN.md` of the plan repository.

---

## AD-012: Branded IDs

**Context:** All entity IDs are strings with prefixes (`char_...`, `chat_...`, `msg_...`).

**Decision:** TypeScript branded types (`Brand<"ChatId">`) make ID swaps compile-time errors.

**Rationale:**
- A function expecting `ChatId` won't accept `MessageId` even though both are strings
- Catches the most common bug in CRUD-heavy apps — passing the wrong ID to a function
- Zero runtime cost — brands are erased during compilation

**Trade-off:** Slightly more verbose type signatures. Acceptable for the safety benefit.

---

## AD-013: Visual Position as Source of Truth for Prompt Canvas

**Context:** The Advanced Prompt Manager canvas shows prompt blocks in a sortable layout. Users need to rearrange prompts across zones (before chat, in-chat at various depths, after chat) and have those positions persist reliably.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|----------|
| **Separate inputs** | Position/depth number inputs on each card | Disconnects visual order from stored data. Users see one thing but the numbers say another. |
| **Flat order array** | Single `order` number per entry, derive zone from thresholds | Ambiguous boundaries. Changing a threshold shifts all entries. No explicit zone. |
| **PromptSlot on entries** | Each entry stores `{ zone, depth, order }` directly | Explicit, unambiguous, maps 1:1 to canvas position. |

**Decision:** `PromptSlot` (`zone` + `depth` + `order`) stored on both `PromptOrderEntry` (for built-in slots) and `CustomInjection.slot` (for custom injections). Visual position on the canvas is the absolute authority — no separate position inputs.

**Rationale:**
- **WYSIWYG** — what you see on the canvas is exactly what the pipeline assembles. No hidden state.
- **Zone-explicit** — `before_chat`, `in_chat`, `after_chat` are stored as data, not derived from order thresholds.
- **Backward-compatible** — `migrateInjection()` converts legacy ST fields on first access. `slotToStFields()` reverse-maps for export.
- **Zod-safe** — `zone` and `depth` are included in the Zod validation schema so they survive the server round-trip.

**Trade-off:** More fields per entry (`zone`, `depth`, `order` instead of just `order`). Acceptable because it eliminates an entire class of position desync bugs.

---

## AD-014: Junction Table for Lorebook Links

**Context:** A lorebook can be shared across multiple characters and personas. SillyTavern models this as `charLore: [{ name, extraBooks }] }` in user settings — a flat array mapping character files to world info names.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|----------|
| **FK columns** | `characterId`/`personaId` on `lorebooks` (current) | Only one owner per lorebook. Sharing requires full copies. |
| **Junction table** | `lorebook_links(lorebookId, targetType, targetId)` | Clean many-to-many. Requires migration from FKs. |
| **JSON array** | `linkedTargetIds` JSON column on `lorebooks` | No referential integrity, no indexed joins. |
| **Copy-on-link** | Create a full copy when "linking" | Diverges from original. Wasteful for large lorebooks. |

**Decision:** Junction table `lorebook_links`.

**Rationale:**
- **Referential integrity** — `ON DELETE CASCADE` cleans up links automatically when a lorebook is deleted
- **Indexed lookups** — `listAllActiveForChat` uses `JOIN` through `lorebook_links` for O(log n) lookup instead of scanning JSON arrays
- **Bidirectional queries** — "which lorebooks does this character have?" and "which characters is this lorebook linked to?" are both indexed
- **Migration path** — Existing FK columns (`characterId`, `personaId`) are retained as the "primary owner" for scope-based UI tabs and import/duplicate flows. The migration populates `lorebook_links` from existing FK values.

**Key design choices:**
- **No `chat` target type** — Chat lorebooks are inherently tied to a specific conversation. Linking them to other chats is semantically meaningless. They remain 1:1 via the `chatId` FK.
- **Composite PK** — `(lorebookId, targetType, targetId)` is the natural key. No synthetic `id` column needed.
- **Legacy FK retention** — `lorebooks.characterId`/`personaId` are NOT removed. They serve as the "primary owner" used by the scope column UI and by import/duplicate flows that need to know "where does this lorebook live?"

**Trade-off:** Two sources of truth (FK + links table) for character/persona associations. Mitigated by: (1) the migration seeds links from FKs, (2) `createLorebook` populates both, (3) the pipeline (`listAllActiveForChat`) reads exclusively from links.

> **Amendment (2026-10, LORE_SCRIPT_OWNERS_AS_LINKS):** the "Legacy FK retention" choice above is superseded. Migration 0107 copied every entity-scoped home owner into its link table and DROPPED `lorebooks.characterId`/`personaId` (and the `scripts` twins); links are now the ONLY owner source — there is no hidden or primary owner anywhere (create/import take an explicit owner list, owner deletion removes just the link rows). The FK-era bullets above describe the original 2026 decision, not the current schema.

---

## AD-015: Flex Centering over CSS Transform for Modal Positioning

**Context:** The Setup Wizard uses a Radix `Dialog` as its container. Child components (model dropdown, avatar crop modal) use `position: fixed` and portal into `#modal-portal` inside the Dialog content.

**Problem:** `Dialog.Content` used `transform: translate(-50%, -50%)` for centering, which creates a new containing block for `position: fixed` descendants. This caused fixed-position portaled elements to be offset by thousands of pixels relative to the viewport.

**Decision:** Replace CSS transform centering with `fixed inset-0 flex items-center justify-center` on the overlay.

**Rationale:**
- `flex` centering does NOT create a new containing block — `position: fixed` children still reference the viewport
- Portaled elements (dropdown, crop modal) render at correct screen coordinates
- No change to visual appearance — dialog is still centered
- Simpler CSS — no negative margins or calc expressions

**Trade-off:** None. Flex centering is strictly superior for this use case.

---

## AD-016: Endpoint-Scoped Responses over Monolithic Snapshots

**Status:** Proposed. The frontend prerequisite landed in Phase 3.4.1 (2026-06-13): `AppSnapshot` fields are now optional and `ingestSnapshot()` uses presence guards (the `normalizeSnapshot()` layer was later deleted — server-inferred RPC types made it an identity function) (see `reports/tech-debt.md` TD-004, RESOLVED). The backend half — actually returning partial responses from mutating endpoints — is still pending; every mutating endpoint still returns a full `SessionSnapshot`. The original driving plan (`CODE_REVIEW_REFACTOR_PLAN.md`) has been archived in the planning repo.

**Context:** The current architecture returns a full `SessionSnapshot` from every chat mutation. `getSnapshot(chatId)` recomputes *all* fields — chats list, all characters, messages, branches, summaries, prompt traces, context preview, character, persona — regardless of which field changed. Renaming a chat re-runs `assemblePrompt()` for the context preview and re-reads every character in the database.

**Problem:**
1. **Wasted work** — a rename that only needs `{ chatId, title }` triggers tokenization, prompt assembly, and a full DB sweep.
2. **Coupling** — `contextPreview` is nulled whenever a prompt trace exists, conflating "live preview" with "last generation".
3. **Blocks features** — Novel Mode, Sidechat, and Co-Author Mode each need a different subset of data; forcing them through one snapshot shape is awkward.

**Decision:** Replace monolithic snapshots with **endpoint-scoped response types**. Each endpoint returns only the fields its consumer needs:

| Endpoint | Response |
|----------|----------|
| `POST /messages/stream` | `{ messages, contextPreview, summaries }` |
| `PATCH /variant` | `{ messages, activeBranch, contextPreview }` |
| `PATCH /branch` | `{ messages, activeBranch, branches, summaries, contextPreview }` |
| `PATCH /characters/:id` | `{ character, contextPreview }` |
| `GET /bootstrap` | Full state (character, persona, contextPreview included for instant Build Mode switch) |

There are no "modes" on the server — each endpoint is independently typed. The first examples of this pattern already exist in the codebase: `renameChat` returns `{ chatId, title }`, `archiveCharacter` returns `{ characterId, status }`.

**Frontend impact (TD-004):** Absence is **not** preserved today, despite `ingestSnapshot()`'s guards looking like they protect absent fields. The real pipeline is `backend → normalizeSnapshot() → ingestSnapshot()`, and `normalizeSnapshot()` (`api/normalize.ts`) coerces absent arrays → `[]` and absent scalars → `null`/`{}` *before* the store sees the snapshot. Result: 11 of 12 fields are overwritten with emptiness when absent (not just `messages`), and the `else if` messages-wipe branch is unreachable. This is **latent** today — every backend path returns a full `SessionSnapshot`, so the wipe never fires. Becoming endpoint-scoped makes it active data-loss on the first response that omits a field (e.g. `PATCH /characters/:id → { character, contextPreview }` would wipe the active chat's messages). Fix must be end-to-end before this ADR ships: make omittable fields optional in `AppSnapshot`/`SessionSnapshot`, make `normalizeSnapshot` preserve absence, rewrite `ingestSnapshot` guards to test `"field" in snapshot`, and wire `switchChatAction` to call `clearMessages()` explicitly. See TD-004 for the full Serena-verified data-flow analysis.

**Rationale:**
- Each consumer gets exactly what it needs — no over-fetching, no wasted tokenization
- `contextPreview` is included only in endpoints that change text content (token counts must update in the UI token bar)
- Build Mode data (`character`, `persona`, `contextPreview`) is loaded once at bootstrap, enabling instant Chat ↔ Build switching with no extra requests
- Trace (immutable record of a *past* generation) and Preview (live computation of the *next* prompt) become cleanly separated: traces load lazily via `GET /api/chats/:id/traces`

**Trade-off:** More response types to maintain (one per endpoint family) instead of a single `SessionSnapshot`. Acceptable — the types are small and the backend derives them from the same DB reads, just selects fewer fields. Net reduction in wasted computation.

---

## AD-017: `vision_describe` as a Non-User-Facing AI Assistant Mode

**Status:** Implemented (commit `eb51215`).

**Context:** The attachment-description pipeline (vision fallback — describing images as text when the primary model lacks vision) needs a system prompt. Before this ADR, `vision-gate.ts` carried its own duplicate prompt-loading machinery: a hard-coded candidate-path list and a separate cache, distinct from the `ai-assistant-prompts.ts` loader used by the five user-facing assistant modes (`script`, `lore_entry`, `lore_keys`, `chat_impersonate`, `md_import`). Two `.md`-loading code paths for prompts that should behave identically.

At the same time, the Settings prompt editor already surfaced a `vision_describe` key in the preset's `aiAssistantPrompts` JSON — but that key resolved to nothing, because `vision_describe` was not a real mode in `MODE_CONFIGS`. It was a phantom: editable in the UI, ignored by the backend.

**Decision:** Register `vision_describe` as a real `AiAssistantMode` in `MODE_CONFIGS` (`ai-assistant-modes.ts`), pointing its `defaultPromptFile` at `services/api/assets/vision-describe-ai-prompt.md`. Delete the bespoke candidate-path + cache in `vision-gate.ts`; `resolveVisionDescribePrompt` now delegates to the shared `resolveSystemPrompt("vision_describe")`. The preset override → default `.md` fallback chain now applies uniformly to all six modes.

Crucially, `vision_describe` is **not added to the AI Assistant modal's mode picker** — it remains a backend-only mode. It exists in the mode registry purely to (a) share the prompt-loading machinery and (b) back the Settings prompt-editor key with a real config.

**Rationale:**
- **One prompt-loading truth.** All prompt `.md` files load through the same cache and the same fallback order. No second code path to keep in sync.
- **No phantom keys.** The Settings prompt editor's `vision_describe` entry is now backed by a real mode config and a real default `.md`, instead of being silently ignored.
- **Users can still override the describe prompt** via their prompt preset, the same way they override `script` or `lore_entry` — no special UI for vision prompt editing.
- **Non-destructive to the modal.** The assistant modal's mode list is a separate concern (driven by what the modal offers), so adding a backend mode does not clutter the user-facing picker.

**Trade-off:** A `AiAssistantMode` value that isn't reachable from the assistant modal — mildly counterintuitive for a reader of the mode union. Mitigated by a comment in `MODE_CONFIGS` stating explicitly that it is backend-only. Considered alternatives (a separate `PromptResolvableMode` type for backend modes; a flag on the config) and rejected as over-engineering for a single case.

**Related:** This ADR covers prompt-resolution unification only. The three-path vision gate (native vision / describe-fallback / `VisionNotSupportedError`) and the skip-if-described caching rule are documented in [Vision and Attachment Pipeline](./backend.md#vision-and-attachment-pipeline), not part of this decision. `vision_describe` is a Case A (stateless) feature in the taxonomy of [Adding a feature](../guides/adding-a-feature.md) — the result is returned to the caller, not persisted and not injected into future prompts.

---

## AD-018: Bind-First Loading Placeholder for Server Startup

**Context:** All initialization (DB open, 32 migrations, 56MB tokenizer warmup, service wiring) ran BEFORE `Bun.serve()`, leaving port 8787 unreachable for 2–7 seconds after launch. Users saw "connection refused" in their browser during this window.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|---------|
| **Status quo** | Init everything, then `Bun.serve()` last | 2–7s of "connection refused" on every launch |
| **`server.reload()`** | Bind with placeholder, swap via Bun's built-in `reload()` API | Reported bugs in `reload()` (see effect-start's `BunServer.ts`); designed for `routes` + `fetch` together, overkill for a handler-only swap |
| **Mutable closure** | `let fetchHandler = placeholder; /* init */ fetchHandler = app.fetch` | Pure JS, no API surface, atomic swap |

**Decision:** Mutable closure pattern. `Bun.serve()` is called immediately with a loading placeholder handler from `loading-placeholder.ts`. After all init completes, the `fetchHandler` variable is reassigned to `app.fetch`. The next request sees the real Hono app.

**Rationale:**
- **Port reachable in milliseconds** — the user's browser gets a branded "Vibe Tavern is loading…" page instead of "connection refused" during the entire init window
- **Auto-refresh** — the loading page polls `/health` every 1s (503 → 200) and reloads into the real SPA when the server is ready
- **API clients get structured feedback** — `/health` and `/api/*` return 503 with `Retry-After: 2` during startup, so programmatic clients can retry with backoff instead of guessing
- **Graceful failure** — if init fails, the handler is swapped to a static 500 error page. The process stays alive so the user can read the error; Ctrl+C still exits cleanly
- **Zero API surface** — the mutable closure is plain JavaScript. No dependency on `server.reload()`, no risk of Bun type-parameter issues, no framework coupling
- **Single-file change** — the entire pattern lives in `server-runtime.ts` + `loading-placeholder.ts`. No changes to the Hono app, routes, adapters, or any other module

**Trade-off:** During the init window (2–7s), all requests are served by the placeholder handler — no API functionality. This is acceptable because the user's browser is showing a loading page and API clients receive structured 503s with retry guidance.

**Update (recovery mode, AD-033, 2026-12-07):** the graceful-failure behavior above is superseded — a refused or failed start swaps the handler to recovery mode and serves the reason with a way out (AD-033); the static 500 error page remains only as the fallback for when the recovery app itself fails to build (`recovery-mode.ts`).

**Implementation:** See [Backend Architecture — Entry Points](./backend.md#entry-points) for the full two-phase bootstrap sequence.

**Related:** AD-011 (Single-Process Architecture) — this ADR refines the cold-start characteristic by splitting "port available" (milliseconds) from "fully operational" (2–7s).

---

## AD-019: Protocol Registry over Switch-Ladders for Provider Knowledge

**Context:** Per-protocol knowledge was scattered across four sites that had to be edited in lock-step by hand:

1. `mapProfileToSdkModel` — a 7-arm `switch (providerType)` returning the AI SDK model
2. `PROVIDER_CAPABILITIES` — a separate capability-flag map keyed by type
3. `provider-gateway` — `switch` ladders for probe / test-chat / list-models
4. `SAMPLER_SETS` — a separate per-protocol sampler-surface lookup

Adding a native provider (e.g. Vertex AI) meant touching all four sites and keeping their `ProviderType` cases consistent. Capability/protocol mismatches were easy to introduce silently, and the duplication made the provider layer the single biggest obstacle to Novel Mode's text-completion axis.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|--------|
| **Status quo** | Keep the four switch sites, add a fifth for `textCompletion` | Lock-step edits; silent drift; every new protocol multiplies the surface |
| **Strategy/enum per axis** | Separate registry per concern (capabilities, model, ops, samplers) | Four registries to keep in sync — same problem, relocated |
| **One `ProtocolAdapter` per type** | A single object per `ProviderType` carrying capabilities + model resolution + limitations + probe/test/list | One edit site; the adapter is the protocol's complete description |

**Decision:** One complete `ProtocolAdapter` object per `ProviderType`, defined in its protocol's own `domain/providers/*-adapter.ts` module and registered by `domain/providers/protocol-registry.ts` in an exhaustive `Record<ProviderType, ProtocolAdapter>`. `resolveProtocol(type)` is the single lookup. The gateway is a thin delegator. The legacy `mapProfileToSdkModel` / `PROVIDER_CAPABILITIES` compat shims that initially bridged callers during the registry rollout have since been deleted (T3, 2026-06); all callers now go through `resolveProtocol()` directly.

**Rationale:**
- **One-site implementation** — adding a native protocol is one complete protocol module + one `protocols` record line, not a four-site lock-step edit
- **Compile-time exhaustiveness** — the `Record<ProviderType, ProtocolAdapter>` is exhaustive over the union; a new `PROVIDER_TYPE` without an adapter is a type error, not a silent fallthrough
- **Colocation** — a protocol's capabilities, model resolution, limitations, and HTTP ops sit together in its own module; nothing about one protocol is spread across files
- **Gateway stays thin** — `provider-gateway.ts` only normalizes the preset and dispatches; per-protocol HTTP shapes live in protocol modules, not in a switch
- **Forward-looking axis** — the `textCompletion` capability flag is present on every adapter (default `false`) and is the sole switch needed to opt a protocol into Novel Mode's flat-prompt assembler (plan §5.3.3)

**Trade-off:** One intentional switch remains: per-protocol sampler *wire serialization* in `buildSamplerConfig` (`infrastructure/ai/sampler-mapper.ts`). Native parameter names genuinely differ per protocol (`repeat_penalty` vs `repetition_penalty`, `typical` vs `typical_p`, etc.), so this is legitimate per-protocol logic, not a registry candidate. Capability *gating* is registry-driven (`SAMPLER_SETS`); only the wire *names* are switched.

**Implementation:** See [Adding a new AI provider](../guides/adding-a-provider.md) and [Backend Architecture — AI Execution Layer](./backend.md#ai-execution-layer).

**Related:** AD-020 (Feature-Sliced Layout) — the registry lives in `domain/providers/`, with the generation pipeline in `infrastructure/ai/` depending on it one-way.

---

## AD-020: Feature-Sliced Layout for the Backend Source Tree

**Context:** `services/api/src/` had accumulated ~20 folders and loose files at the root — `ai/`, `routes/`, `adapters/`, `session/`, `chat/`, `prompt/`, `providers/`, `ai-assistant/`, `lorebook/`, `scripts-engine/`, `errors/`, plus loose `asset-service.ts`, `mobile-access-*.ts`, `runtime-api-adapter.ts`. Placement was ad-hoc: some folders were technical layers (`routes/`, `adapters/`), some were features (`chat/`, `lorebook/`), some were mixed. There was no reliable answer to "where do I look / where does this go?", so agent navigation required memorizing incidental history.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|--------|
| **Status quo** | Flat root with mixed technical/feature folders | No navigation heuristic; agents grep instead of navigate |
| **Technical layering (MVC)** | `controllers/`, `services/`, `models/`, `views/` | Forces cross-cutting features into separate folders; a single feature touches 3+ dirs |
| **Feature-sliced by agent question** | Folders answer "what am I doing?" — adding a feature → `domain/`; wiring endpoints → `api/`; transport → `infrastructure/` | One more migration; but each slice has a single clear responsibility |

**Decision:** Six slices, each answering a distinct question:

| Slice | Question it answers | Contents |
|-------|---------------------|----------|
| `domain/` | "I'm adding/changing a feature" | `chat/`, `prompt/`, `providers/`, `character/`, `persona/`, `lorebook/`, `scripts-engine/`, `ai-assistant/`, `asset/`, `mobile-access/` |
| `infrastructure/` | "How does it talk to the outside world?" | `ai/` (generation pipeline: executors, sampler wiring, tokenizer, vision) |
| `api/` | "How is it exposed over HTTP?" | `routes/`, `adapters/`, `contract/` (the `RuntimeApi` interface + session types) |
| `runtime/` | "How is it all wired together at boot?" | `session/` (the composition root: `SessionRuntime` + sub-runtimes) |
| `server/` | "How does it start?" | `server-runtime.ts`, entry points |
| `shared/` | "What's cross-cutting?" | `errors/`, logging, shared utilities |

Dependencies flow strictly downward: `api/` → `runtime/` → `domain/` → `infrastructure/` → `shared/`, and `domain/providers/` ← `infrastructure/ai/` (never reversed). The central API contract (`RuntimeApi` + session types) is colocated with the routes under `api/contract/`.

**Rationale:**
- **Navigation-first** — an agent (or human) can pick the slice from the task: a feature goes in `domain/`, an endpoint in `api/`, transport details in `infrastructure/`
- **Single responsibility per slice** — no folder is simultaneously a technical layer and a feature bucket
- **Isolated composition root** — the only place that wires everything together is `runtime/session/`, so bootstrap dependencies are auditable in one place
- **Contract colocated with consumers** — `api/contract/` sits beside the routes that implement it and the adapters that consume it
- **Mirrors AD-006 at a finer grain** — the same strict-downward-dependency principle that governs the monorepo packages now governs the backend folders

**Trade-off:** Import paths are longer and a one-time migration churn touched every backend file. A handful of compat shims (TD-006) carry old names so call sites migrate incrementally. The navigation payoff outweighs the path verbosity: the folder name now predicts the file's role.

**Implementation:** See [Backend Architecture](./backend.md) for the per-slice contents. (The original folder-move migration map lived in `CODE_REVIEW_REFACTOR_PLAN.md` §5.2, now archived in the planning repo.)

**Related:** AD-006 (Monorepo with Strict Package Boundaries) — same strict-dependency principle, applied at the folder level within `services/api`. AD-019 (Protocol Registry) — the registry/generation split between `domain/providers/` and `infrastructure/ai/` is a direct instance of this layout.

---

## AD-021: Locale Registry over Scattered Type Literals for i18n

**Context:** The `Locale` type was a hardcoded `"en" | "ru"` literal union defined in `i18n/context.tsx` and re-stated — as the same literal, as an inline `as 'en' | 'ru'` cast, or as an inline options array — across seven consumer files: the type definition, the module-level helpers, `detectLocale()` in `main.tsx`, the `setLocale` cast in `AppShell.tsx`, both language selectors (`TweaksPanel`, `MobileSettings`), and the `lang` default in `local-storage.ts`. Adding a language meant finding and editing all seven by hand, and the duplication made it easy to forget a site (a selector that doesn't list the new language, a cast that rejects its value, a detection branch that never selects it). This was the exact problem the theme system had before `themes/registry.ts` consolidated it.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|--------|
| **Status quo** | Keep the scattered `"en" \| "ru"` literals; edit 7 files per language | Lock-step edits; silent drift; a forgotten site ships a half-working language |
| **Enum / config object per concern** | Separate config for selectors, detection, defaults | Three configs to keep in sync — same problem, relocated |
| **One `LOCALES` registry array** | A single array of `{ id, label, match? }` entries; `Locale` type derived from it; detection + normalization + selectors all read from it | One edit site; everything else derives automatically |

**Decision:** Create `apps/web/src/i18n/registry.ts` as the single source of truth, mirroring `themes/registry.ts`. It exports a `LOCALES: readonly LocaleDef[]` array and derives `Locale`, `DEFAULT_LOCALE`, `isLocale()`, `normalizeLocale()`, and `detectBrowserLocale()` from it. `LocaleProvider` loads the matching JSON dynamically (`import(`./locales/${locale}.json`)`), so it needs no change — the registry is purely a compile-time + UI concern, the strings are still loaded on demand at runtime. All seven consumer sites now import from the registry instead of restating the literal.

**Rationale:**
- **One-site edits** — adding a language is one JSON file + one `LOCALES` entry, parallel to how themes work; no consumer file needs editing because selectors iterate `LOCALES`, detection uses `detectBrowserLocale`, and casts go through `normalizeLocale`
- **Type derived, not declared** — `Locale = (typeof LOCALES)[number]["id"]`, so the union tracks the array; a language in the array without a JSON file is a runtime load error, not a silent type gap
- **Breaks an import cycle** — `locale-helpers.ts` previously imported `Locale` from `context.tsx` (a React module); it now imports from the plain `registry.ts`, removing a type-only dependency on a Fast Refresh boundary
- **Mirrors a proven pattern** — the theme registry solved the identical shape of problem and has held up across four themes; reusing it keeps the codebase's "how do I add a thing" answer uniform

**Trade-off:** Pre-React and pre-SPA surfaces (the server boot placeholder in `loading-placeholder.ts`, the first-paint splash in `index.html`) cannot read the registry — they run before the bundle parses, and the i18n JSON is loaded by React at runtime, not available as a static string. This means any user-visible text on those surfaces would need to be duplicated inline and hand-synced per language. The chosen resolution is to ship **no text** on those surfaces (logo only) so there is nothing to sync — see the loading placeholder's doc comment. This is the one place where adding a language does not "just work" automatically, and it is documented as such in the adding-a-language guide rather than papered over.

**Implementation:** See [Adding a new language](../guides/adding-a-language.md). The registry lives at `apps/web/src/i18n/registry.ts`; translations at `apps/web/src/i18n/locales/<id>.json`.

**Note of 2026-12-29:** three statements of this decision describe the layer it replaced.
Since the move to i18next, the locale JSON is not loaded dynamically — every locale's resource is bundled in `apps/web/src/i18n/i18n.ts` (`RESOURCES`) and initialized synchronously, so `getT()` serves store actions before React mounts; `LocaleProvider` still needs no change.
The registry holds three locales, `zh-cn` added with a lower-case region suffix: i18next canonicalizes it to `zh-CN` and rejects it against `supportedLngs`, so `i18nInitOptions(lng)` carries `lowerCaseLng: true`, pinned by `i18n.test.ts`.
And a parity test, `apps/web/src/i18n/locales.test.ts`, holds every registered locale against English — "one JSON file + one registry entry" is true only for a file that is complete on arrival.
The third locale's own guide is [The Simplified Chinese locale](../guides/zh-cn-locale.md).

**Related:** AD-021's theme counterpart is implicit — there is no ADR for the theme registry (it predates the decisions log), but `themes/registry.ts` is the direct template. AD-022 (Flexible Layouts over Fixed Widths) covers the layout half of i18n.

---

## AD-022: Flexible Layouts over Fixed Widths for Translated Text

**Context:** The UI ships in English and Russian, with Russian text running roughly 20–30% longer than English for the same meaning — compound words, longer affixes, and unabbreviable grammatical forms (e.g. "настройки" vs "settings", "продолжить историю" vs "continue the story"). Any container sized to the English string — a fixed `w-[110px]` dropdown, a `min-w` button, a two-word-per-line segment control — clips, wraps ugly, or overflows in Russian. This is not a translation problem; it is a layout problem that every language addition will surface in a different shape (German compounds, French articles, etc.). Before this decision it was addressed ad hoc, container by container, which meant each new string was a latent layout bug waiting for a non-English locale.

**Note of 2026-12-29:** a third locale changes the premise in one way.
Simplified Chinese is shorter than English, so a label that fits in Russian fits in it; but Chinese breaks between any two characters, so a sentence in a narrow column wraps where English and Russian do not.
The verification below is made in `zh-cn` too where a change touches a sentence, not a label.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|--------|
| **Fixed widths sized to the longest locale** | Measure Russian, hardcode that width | Brittle; re-breaks on the next language; widths balloon for short strings |
| **Truncation / ellipsis everywhere** | `truncate` on all text containers | Hides meaning; unacceptable for labels, buttons, settings |
| **Flexible, content-driven sizing** | Let text define the width; reserve space with `min-w` only where a control needs a hit target, not to fit copy | Containers grow with content; works for any language without per-locale tuning |

**Decision:** Layout must be **content-driven, not copy-driven**. The rules, enforced by review (there is no linter for this):
- No fixed pixel/`ch` widths on elements whose text comes from i18n keys — let `w-auto` / `flex` / `inline-flex` size to content.
- `min-w` is allowed only to guarantee a click/tap target (e.g. a 40px button height/width), never to fit a specific string.
- `max-w` with `truncate` is allowed only for genuinely unbounded content (user input, message bodies, entity names), never for fixed UI labels.
- Flex/grid gaps and `justify-between` must not assume a label's rendered width — pair a label with a control via `flex` + `gap`, not by pixel-padding the label.

**Rationale:**
- **Scales to N languages, not just the current two** — a flexible layout that survives Russian (the longest current locale) also survives German compounds or French expanded forms without re-measuring every container
- **Catches at write time, not translate time** — if a layout depends on a fixed width, the bug only appears when a translator fills in a longer string, often after the feature ships; content-driven sizing makes the layout locale-agnostic from the first commit
- **Consistent with the theme strategy** — themes declare tokens and let consumers consume them without hardcoding values; i18n declares strings and lets layouts consume them without hardcoding widths; same principle (AD-021, AD-019)

**Trade-off:** Content-driven sizing can produce minor visual jitter when switching languages (a button that's 110px in English becomes 140px in Russian). This is accepted and preferable to clipping. Where visual stability matters (e.g. a row of equal-width segment controls), size all siblings to the widest via `flex-1` so they grow together, rather than pinning one to a fixed width.

**Verification requirement:** Any change touching UI text containers must be checked at mobile width in `en` and `ru` before merge — Russian's 20–30% length delta surfaces most reliably in the narrow viewport — and in `zh-cn` too where the change touches a sentence in a narrow column. Use the Playwright MCP server (`browser_resize` to mobile, then `browser_snapshot`) for this, or `bun run dev:web` with the viewport toggled.

**Implementation:** See [Adding a new language — Layout & text length](../guides/adding-a-language.md#layout--text-length). The concrete do/don't examples live there.

**Related:** AD-021 (Locale Registry) — the architecture half of i18n; this is the layout half. Together they are the full "add a language" story.

---

## AD-023: Shared Wire-DTO Contracts in `api-contracts`

**Status:** Implemented (commit `686ccd06`, 2026-06).

**Context:** The wire-format DTOs that cross the HTTP boundary — what the backend serializes and what the frontend deserializes — were re-declared on each side. `services/api/src/runtime/session/session-runtime-dto.ts`, `domain/persona/persona-runtime.ts`, and `api/contract/session-types.ts` defined the backend shapes; `apps/web/src/api/types.ts` re-stated them independently. Two declarations for one wire format is a silent-drift trap: a field added on one side (or, as actually happened, a field present in the domain model, DB column, Zod schema, and backend logic but omitted from the wire interface and its mapper) never reaches the other side, and nothing compiles to warn you. The `bindPerModel` round-trip bug — the "Bind per model" toggle silently resetting to off on every modal open — was exactly this failure mode.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|--------|
| **Status quo (re-declare on each side)** | Backend and frontend each define their own interface for the same wire shape | Silent drift; a field present in the DB/logic but absent from the wire interface ships undetected (the `bindPerModel` bug) |
| **Generate from Zod** | Derive wire types from the Zod request/response schemas | The wire DTOs are security projections (e.g. `apiKey` → `hasStoredApiKey`), not 1:1 with any single Zod schema; generation would need a projection layer |
| **Shared interfaces in `api-contracts`** | One interface per wire shape, imported by both sides; backend re-exports from its existing modules so importer paths don't change | Drift becomes a compile error; no codegen; re-export keeps the blast radius to zero |

**Decision:** The wire-DTO interfaces live once in `packages/api-contracts/src/wire-types.ts`. The backend modules that previously defined them (`session-runtime-dto.ts`, `persona-runtime.ts`, `session-types.ts`) now `import type` + `export type` re-export from `api-contracts`, so existing backend importers need no path change. The frontend `apps/web/src/api/types.ts` does the same, keeping two local aliases (`ProviderProfileRecord = ClientProviderProfileRecord`, `CachedModelsRecord = CachedProviderModelsRecord`) to avoid churn at the many call sites that use the short names.

The **mapper functions stay backend-side.** They depend on `@vibe-tavern/db` (and `bun:sqlite` transitively); moving them into `api-contracts` would drag the database driver into the frontend's dependency graph and regress the browser-safety split (AD for the codecs split). The interface is shared; the code that builds it is not.

**Rationale:**
- **Drift is a compile error, not a runtime bug.** Adding a field to the shared interface forces both the backend mapper and the frontend consumer to acknowledge it in the same PR.
- **No code generation.** The interfaces are hand-written because they are security projections (what the client is allowed to see), not mechanical projections of a DB row or a Zod schema.
- **Zero blast radius on the backend.** Re-exporting from the existing module paths means the move touched three definition sites + the mapper, not every importer.
- **Extends AD-006 and AD-009.** AD-006 (monorepo boundaries) already makes `api-contracts` the shared contract package; AD-009 (Hono RPC client) gives type-safe routing. This ADR closes the gap for response *body* shapes that the Hono client doesn't infer (streaming endpoints, security-projected records).

**Trade-off:** `api-contracts` now depends on `@vibe-tavern/domain` (for branded IDs like `CharacterId` in `ChatListItem`). This is fine — `domain` is the zero-dep leaf, so the dependency edge points strictly downward and stays browser-safe. The frontend also gains a direct dep on `api-contracts` (it previously reached the package only transitively); this is the intended sharing surface.

**Scope:** Six interfaces moved: `ClientProviderProfileRecord`, `CachedProviderModelsRecord`, `FavoriteProviderModelRecord`, `ProviderModelSettingsRecord`, `PersonaRecord`, `ChatListItem`. The mapper functions (`toClientProviderProfile`, `mapMessageDto`, etc.) are intentionally NOT in `api-contracts`.

**Related:** AD-006 (Monorepo with Strict Package Boundaries) — the package this lives in. AD-009 (Hono RPC Client) — type-safe routing for the paths this doesn't cover. The `bindPerModel` bug this prevents is pinned by a regression test in `services/api/test/session-runtime-dto.test.ts`.

---

## AD-024: Retain `node:vm` for Compatible Script Execution

**Context:** The Bun-native migration required deciding whether to retain `node:vm` or replace it with a Bun-native or stronger-isolation architecture for synchronous user-authored scripts.

Wave 4.1 characterized `runInNewContext` on Bun and confirmed functional compatibility: the 5-second synchronous timeout fires, exceptions propagate to the engine's error path, mutations transfer to the result and following scripts, console output is captured, and dynamic imports reject when no callback is configured.

The decision applies to both `services/api/src/domain/scripts-engine/script-sandbox.ts` and `services/api/src/domain/scripts-engine/dice-script-sandbox.ts:41`, which use the same `runInNewContext` API.

**Alternatives considered:**

| Approach | Result | Reason |
|----------|--------|--------|
| **Retain `node:vm`** | Selected | Preserves the synchronous execution contract, timeout, exception behavior, mutation transfer, and console capture already used by both sandboxes under Bun. |
| **`worker_threads`** | Rejected | Moving synchronous code to a worker does not by itself deny host capabilities or improve the confinement boundary, and it adds lifecycle, IPC, serialization, and failure-recovery complexity. |
| **`ShadowRealm`** | Rejected | It is not available in Bun and does not provide the required synchronous timeout or existing result-transfer semantics. |
| **Bun-native prototype** | Rejected | Bun provides no API that combines a synchronous timeout, mutation/result transfer, and a stronger confinement boundary. |

**Decision:** Retain `node:vm` under Bun as a runtime-isolation and compatibility tool, not as a security or confinement boundary.

**Rationale:** The existing API is functionally compatible under Bun, while none of the tested alternatives preserves the current synchronous contract and also supplies a stronger security boundary with less complexity.

**Risks:**
- Direct host globals are absent, but injected host-realm objects expose constructor chains such as `Object.constructor(...)` and `context.constructor.constructor(...)` that reach a host-realm `Function`, allowing scripts to access `process`, `Bun`, `fetch`, and `WebSocket`.
- The 5-second timeout bounds synchronous CPU execution only; Promise continuations can run after the sandbox call returns and outside the timeout window.
- Scripts are user-authored and currently trusted, so the UI and documentation must not advertise script execution as confined or safe for untrusted code.

**Trade-off:** Retaining `node:vm` preserves behavior without replacement complexity, but it accepts that script execution shares host capabilities when constructor chains are used.

**Related:** AD-005's synchronous-execution decision remains in force, but this ADR supersedes its claim that `node:vm` prevents filesystem, network, and process access. The complete operational posture is documented in [Scripts — Confinement posture](./scripts.md#confinement-posture).

---

## AD-025: Synchronous Warmed Tokenizers over Worker Offload

**Context:** The Bun-native migration required a decision on whether tokenizer work should move to a Worker thread to avoid blocking the event loop during prompt budgeting and lore activation.

**Decision:** Do not introduce a tokenizer Worker; retain the current synchronous warmed-tokenizer architecture because neither migration threshold was crossed.

The production caller path remains `warmupTokenizers()` at startup → `setTokenCountFn(countTokens)` → prompt-pipeline `estimateTokens()` / `estimateMessageArrayTokens()`, with `StaticPromptResolver.listActiveLoreEntries()` passing `countTokens` into lore activation and context-budget resolution.

**Evidence:** Wave 4.3 measured the real production tokenizer exports after startup warmup and discarded 50 direct calls per scenario before collecting 100 measured repetitions.

| Scenario | Representative work | p95 event-loop delay | Margin below 50 ms | Maximum CPU segment | Margin below 100 ms |
|----------|---------------------|---------------------:|-------------------:|--------------------:|--------------------:|
| `many-small-gpt4o` | 1,000 calls on a 205-token message | 2.357 ms | 47.643 ms | 1.573 ms | 98.427 ms |
| `large-chat-gpt4o` | 100 calls on an 8,863-token chat | 20.334 ms | 29.666 ms | 19.390 ms | 80.610 ms |
| `large-chat-claude` | 100 calls on a 10,123-token chat | 34.718 ms | 15.282 ms | 38.320 ms | 61.680 ms |

The decision rule was GO only if realistic production work produced a p95 event-loop delay above 50 ms or a single synchronous CPU segment above 100 ms.

**Rationale:** Tokenization is synchronous but cached after warmup, and the realistic worst-case 10,123-token Claude workload remained within both event-loop budgets with clear margins.

**Trade-off:** Tokenization continues to occupy the main thread for each synchronous call, but the measured cost does not justify Worker lifecycle, messaging, and architecture complexity.

**Revisit trigger:** Re-run the worker-need benchmark if supported model context windows grow substantially or a heavier tokenizer family is added.

---

## AD-026: Seccomp SIGSYS Shim Preloaded into the Android Server

**Context:** The native Android APK runs the server as a bun-compiled executable (`libvibetavern.so`) that inherits the app's seccomp-bpf filter. Android answers syscalls outside its app allowlist with `SECCOMP_RET_TRAP`: the call is skipped and SIGSYS kills the process before any errno is returned. Bun 1.4.x calls `close_range(2)` first thing in `bun_initialize_process()`, and the Android 10–12 allowlist lacks it (it appears in Android 13). The server therefore died at startup with exit 159 and an empty server.log on Android 10–12 (GitHub issue #47); the tombstone reads `seccomp prevented call to disallowed arm64 system call 436`. Separately, the `Bun.serve` `{ dir }` routes for `/assets/*` and `/fonts/*` (`resolveStaticDirRoutes`, BUN14-25) open files through `openat2(2)` (Bun's `DirectoryRoute`), which no Android release up to 16 allows — without a fix the server dies on the first asset request on every Android version.

**Options considered:**

| Approach | Problem |
|----------|---------|
| Declare Android 13+ only | Drops a supported range the docs promise; the cause is one syscall with an existing fallback in Bun. |
| Pin Bun 1.3.14 for the Android build | 1.3.14 has no startup `close_range`, but the codebase was migrated to 1.4.x behavior; BUN14-3 (`d80f542d`) removed a workaround for a 1.3.14 socks-bridge hang, so the pin reintroduces a known defect. |
| Build Bun from source with Termux-style patches | A Bun fork with a JavaScriptCore/NDK build per version; Termux's patched package is tied to Termux's prefix and cannot be reused. |
| Patch the `svc` instructions in the compiled binary | Misses calls routed through bionic's `syscall()` (which is how `close_range` is called). |
| **Preload a SIGSYS handler** | Chosen. |

**Decision:** `mobile/android/app/src/main/cpp/seccomp_shim.c`, built by Gradle through CMake, is loaded into the server via `LD_PRELOAD` (`ServerService.launchServer()`). Its constructor installs a `SA_SIGINFO` SIGSYS handler; for `si_code == SYS_SECCOMP` it writes `-ENOSYS` into the return register and resumes, so Bun's ENOSYS fallback runs. Each distinct trapped syscall number is logged once to server.log. The launcher preloads it on every Android version: `openat2` traps on all of them. This is the same mechanism as the upstream Bun PR `oven-sh/bun#39775`.

**Evidence:** On a real Android 12 device (SDK 31), v1.3.0 died with SIGSYS on syscall 436; with the shim the server reached `Application ready`, only 436 was trapped, and chat, image upload and stop/start worked. A build of the next release with the shim traps 436 then 437 (`openat2`, once — Bun caches its unavailability and falls back to `openat`) on Android 12, and 437 alone on Android 14; both serve the UI normally. Android 10 and 11 were not device-tested; their policy additionally traps `statx`/`pidfd_open` (10) and `pidfd_send_signal` (10–11), all of which have ENOSYS fallbacks in Bun.

**Constraints:** The shim stays C against bionic's headers — bionic pads `uc_sigmask` to 128 bytes before `uc_mcontext`, and hand-rolled `ucontext_t` layouts write to the wrong offset. The handler only calls async-signal-safe functions. A SIGSYS sent with `kill(2)` keeps its default meaning. Bun replaces the handler if JS registers `process.on("SIGSYS")`, and spawned children lose it before their own `close_range`; the server registers no SIGSYS listener and spawns nothing on Android in normal operation.

**Revisit trigger:** Delete the shim, its CMake/Gradle wiring and the `LD_PRELOAD` line once a stable Bun ships the SIGSYS→ENOSYS handler (`oven-sh/bun#39775`) and the repo bumps to it.

---

## AD-027: v3 Signing-Key Lineage for the Android Release APK

**Context:** Play Protect blocked every official APK as a "harmful app" (v1.3.0 and v1.4.0) because of the release certificate's reputation, not the code: debug-signed builds and the exact v1.4.0 content re-signed with the debug key get only the mild "never scanned this app" prompt, and the re-released content (VirusTotal 0/66) was flagged again. Google's developer appeal produces no reply by design and developer verification is unavailable. The certificate therefore had to change without breaking in-place updates over existing installs.

**Options considered:**

| Approach | Problem |
|----------|---------|
| Google appeal / developer verification | Dead end: no reply by design; verification unavailable. |
| New key without a lineage | Android sees an unrelated signer — no in-place update; users must uninstall and lose data. |
| **v3 key-rotation lineage to a new key** | Chosen. |

**Decision:** After `assembleRelease`, the release workflow (`release.yml`, job `build-android`, step "Rotate APK signing key") re-signs the Gradle-signed APK with the new key through an APK Signature Scheme v3 lineage proven by the old key: `apksigner rotate` builds the lineage, then `apksigner sign --next-signer --lineage --rotation-min-sdk-version 28` applies it. minSdk is 29, so the rotated APK is v3-only — `apksigner verify` reporting v1/v2 false is expected. The following "Verify APK signature" step fails the release unless v3 verifies and the lineage lists exactly two signers (old key as proof, new key as current signer).

**Evidence:** The exact v1.4.0 APK re-signed through such a lineage in CI (run 37057657344, 2026-10-02) installed on the owner's Android 14 phone over the released v1.4.0 with data intact, and Play Protect showed the mild "never scanned this developer" prompt instead of the "harmful app" verdict: the bad reputation does not travel along the lineage, while Android accepts the new key as the same app's successor.

**Constraints:**
- The lineage's proof is signed by the old key, so the old keystore and the `ANDROID_KEYSTORE_*` secrets must never be removed — every future release re-runs the rotation from both keys.
- The lineage is rebuilt on every release run; no lineage artifact is stored anywhere.
- The old keystore's password exists only in the GitHub Actions secrets (the owner holds the `.jks` file but not the password), so any operation that needs the old key runs in CI.

**Revisit trigger:** If the app is ever distributed through Google Play, key management moves to Play App Signing and this rotation step is retired. If the new key ever attracts the same verdict, rotate again through the same mechanism — the lineage scheme supports successive rotations.

---

## AD-028: One Agent-Kind Registry for Every In-Product Assistant

**Context:** Three surfaces need the same assistant machinery: the mini-app editor (the former Experience Copilot shell), the script editor (which until then had a weaker one-shot AI-assistant modal — whole-file answers, no review loop, names-only context), and the RP-chat sidechat modes planned next (`SIDECHAT_PLAN`). Building each as its own copilot would mean three turn loops, three tool loops, three review UIs, three session/profile/skill stacks that drift apart the moment one copy gets a fix; the one-shot modal was already the demonstrable failure mode of that road. The owner directed the extraction (2026-10-03: modernize the copilot shell for reuse in three places — with three uses comes unification) and ruled the registry the plugin system for new modes, with kinds internal for now (2026-10-03). The open architecture questions were: where kinds multiply (one registry vs per-surface copies), whether a kind is data a user can define, and whether a thread stores its kind.

**Options considered:**

| Approach | Problem |
|----------|---------|
| Copy the copilot per surface | Three copies of the turn/review/session/profile/skill machinery; fixes and honesty work (full context, honest tool cards) land in one copy and silently miss the others — the retired script modal was this road's result. |
| User-defined kinds (data-driven) | A kind is code, not data: its tools, context renderer and compaction seams are functions with types; user-authored kind definitions would need a plugin sandbox and a compatibility story the product does not have. Owner ruled kinds internal (2026-10-03). |
| A stored `kind` column on threads | A rename-free schema change that freezes the kind at thread creation; a script whose `script_kind` changes serving would strand old threads on the wrong kind, and every write path gains a denormalized value to keep consistent. |
| **One backend kind registry + one web host registry, kind derived per request** | Chosen. The second consumer registers beside the first without touching the core; the kind follows the owning script, so it can never disagree with it. |

**Decision:** Every in-product assistant is an **agent kind** registered into one backend registry, `services/api/src/domain/agent/agent-kind-registry.ts` (`registerAgentKind` returning an unsubscribe, `getAgentKind` / `getAgentKindOf`, `resolveKindForScript`). A kind is a species-level descriptor (`services/api/src/domain/agent/agent-kind.ts`: `id`, `servesScriptKinds`, `basePromptServiceKey`, `skillRootId`, `toolSetSchema` + `defaultToolSet`, `recencyAnchorText`, `renderContextPackage`) — not a per-user profile. The generic core beside the registry (`agent-prompt.ts`, `agent-stream.ts`, `agent-compaction.ts`, `agent-context.ts`, `agent-buffer-tools.ts`, `agent-review-outcome-lines.ts`) serves any kind without kind-switches; `experience` (`kinds/experience-kind.ts`) and `script` (`kinds/script-kind.ts`) are plain registrations reached through side-effect imports from the composition root (`services/api/src/server/server-runtime.ts`). On the web, one **host registry** mirrors it: `apps/web/src/lib/agent-host-registry.ts` holds per-kind host descriptors (i18n keys, `bufferSpecs`, the `transport` seam, the optional `renderEditorPane`, `buildSendOptions`, record-proposal renderers) and the shared shell `apps/web/src/components/shared/agent-shell/` renders any host; the mini-app host (`components/build/editors/copilot/experience-agent-host.tsx`) and the script host (`components/build/editors/script-agent-host.tsx`) register like any future sidechat host will.

Kinds are **internal**: registered in code at module init, never user-defined data — the owner's ruling, and consistent with a kind being functions and schemas rather than rows. Per-kind resources stay separate but ride the same routes: profiles behind `?kind=` (`services/api/src/api/routes/copilot-profile.ts`, default `experience`, unknown kind → 400 `UNKNOWN_AGENT_KIND`), skill libraries behind `?kind=` with disjoint roots (`services/api/src/api/routes/copilot-skill.ts`; built-in `services/api/assets/experience-copilot/skills` vs `services/api/assets/agent-script/skills`, each with its own data-directory root), and tool sets validated against the kind's own `.strict()` `toolSetSchema` — a cross-kind tool set or profile assignment is rejected (422 `copilot_profile_kind_mismatch`, `services/api/src/api/adapters/script-adapter.ts`).

Threads stay **script-owned with no kind column**: `experience_copilot_threads` keeps `script_id` (`packages/db/src/db-schema.ts`) and the kind is resolved per request by `resolveThreadKind` in `services/api/src/api/adapters/experience-copilot-adapter.ts` (thread row → script row → `resolveKindForScript`; draft and dangling threads resolve to `experience`). Resolution failures are typed errors with machine-readable codes — `UNKNOWN_AGENT_KIND`, `NO_AGENT_KIND_FOR_SCRIPT_KIND`, and `AGENT_KIND_NOT_WIRED` (a kind registered but missing its `streamKinds` / `compactionKinds` adapter entry, naming the missing table) — all mapped to the same 400 `{ error, code }` shape on both the stream and compact routes (`services/api/src/api/routes/experience-copilot.ts`), so a wiring bug is a client-readable 400, never a 500.

> **Amendment (2026-10-22, SIDECHAT_PLAN):** the revisit trigger's second half fired — chat-owned threads (a non-script owner) now exist and outlive any script's ownership.
> The decision stands for script-owned kinds: their threads keep no kind column and the kind stays derived per request exactly as decided above.
> Chat-owned threads are amended in: the shared `experience_copilot_threads` table gained the owner triple `chat_id` + `branch_id` + `agent_kind` (hard FKs with cascade), a chat-owned row stores its kind because there is no script to derive it from, and `resolveThreadKind` resolves a stored `agent_kind` through the registry before falling to the script path.
> The kind descriptor declares the owner (`owner: "script" | "chat"`, `services/api/src/domain/agent/agent-kind.ts`), so the script and chat lifecycles can never mix; `sidechat-ooc` (the RP-chat sidechat) is the first chat-owned kind.
> Everything else holds: one registry, internal kinds, one host registry, and the generic core and shell still carry no kind knowledge.

**Tool execution:** The agent loop and both provider executors use AI SDK's `toolCallConcurrency: 1`. The SDK runs calls in emission order and continues after a failed call, replacing the tool builders' turn-local promise queues. Read-only calls within the same step are also sequential.

`LoreDraftState` mutations are synchronous and compose in call order without a promise queue. Their public API still returns Promises (including validation rejections); every attempted mutation advances the revision, so failures can leave gaps but never reuse a prior snapshot's revision.

**Evidence:** The second consumer landed through registration only: the `script` kind and host were added without edits to the generic core (the plan's cross-cutting goal — "what would the next consumer have to write, and does it edit anything shared?"). At HEAD the generic core's only non-comment kind spelling is the `skillRootId` label union in `agent-kind.ts`, and the shell's production files hold no kind literal (the one kind branch, `agentThreadKey`'s bare `threadId` for `experience`, lives in the registry with the localStorage-draft rationale). Pinned by `services/api/test/agent-kind-registry.test.ts` (registration, precedence, typed errors), `services/api/test/experience-copilot-kind-resolution.test.ts` (thread-to-kind resolution, per-kind dispatch, the unwired-kind 400s on both routes), `services/api/test/copilot-profile-kind.test.ts` (filtered lists, immutable kind, cross-kind rejection), `services/api/test/copilot-skill-routes.test.ts` (per-kind libraries and their isolation), the `script-agent-*` suites (assembly, tools incl. the fail-closed trust refusal, stream, compaction), and `apps/web/src/lib/agent-host-registry.test.ts` plus the shell suites, which kept their counts and assertions through the moves. The add-a-kind checklist derived from how `script` landed is `docs/architecture/agent-shell.md`; the kind pages are `docs/architecture/experience-copilot.md` and the script sections of the editor docs.

**Constraints:**
- Kinds stay internal (owner, 2026-10-03): no user-installable kinds, no loading kind definitions from files; the descriptor union stays open (`skillRootId`) only so a new kind registers without editing `agent-kind.ts`.
- The generic core and the shared shell carry no kind knowledge: a new kind adds files under `kinds/` / its own host module, adapter entries, roots and seeds — nothing shared is edited for it (the supervisor acceptance rule of the plan).
- `resolveKindForScript` is first-registered-wins over an insertion-ordered Map; built-ins register at import time, so a test fake cannot shadow a served script kind.
- The thread kind is derived, never stored: no `kind` column on `experience_copilot_threads`, and client-side store keys alone are kind-qualified (`agentThreadKey`; server keys stay bare).

**Revisit trigger:** A kind that needs user-defined behaviour (users authoring or installing kinds) reopens the internal-kinds ruling; a thread that must move between kinds (outliving its script's ownership, or a non-script owner like a sidechat chat thread) reopens the script-owned-thread model.

---

## AD-029: The Director as a Sidechat Profile Driving the Goal Tracker

**Context:** The narrator design (2026-09-22) needed a director that plans a story, keeps the roleplay on it, and checks progress. Two structural questions had no defaults: where the director lives (its own agent kind? a tab beside the sidechat?) and how the plan reaches the roleplay prompt (a new injection/check layer?). The owner ruled both at once (DIRECTOR_MODE_PLAN, rulings R1 and 3a, 2026-10): the director is a built-in profile of the existing sidechat kind, and the goal tracker — already injecting and checking goals per turn — executes the plan's current event instead of a second mechanism doing the same job.

**Options considered:**

| Approach | Problem |
|----------|---------|
| A dedicated director agent kind | A second chat-owned kind means a second host, a second session list, and mode tabs — all to duplicate the sidechat's turn/review/session machinery; a kind is a species, and the director differs from «Out of character» only by prompt and tool toggles, which profiles already are. |
| A separate injection/check layer for plan events | A second per-turn injection plus a second scheduled check would restate the goal tracker's existing task layer and completion check; two layers double the prompt cost and can disagree about what is current. |
| **A sidechat built-in profile + the goal tracker riding the branch plan** | Chosen. `builtin-director` is a seed of `sidechat-ooc` (its own base prompt and tool set); the branch plan projects onto the tracker's goals 1:1, the tracker injects and checks the current event, and a passed check advances the plan through follow-back — no new kind, no new check machinery. |

**Decision:** The director is a built-in profile (`builtin-director`, declared in `services/api/src/domain/agent/kinds/sidechat-ooc-kind.ts` beside the OOC seed since DR-1) of the one sidechat kind — not a second kind, not a tab. Ruling 3a is the tracker half: `services/api/src/domain/director/story-plan-sync.ts` projects the ACTIVE branch's plan onto the goal tracker's short-term goals (event id → goal id, premise never injected — the RP model sees only the current event), and a passed check follows back into the plan's statuses with no extra model call. The switch is gated by capability, not identity: the plan tool `propose_plan` decides it — a profile that carries it (the seed, or any user copy with the toggle on) IS the director for that chat, and `callDirector` switches the chat only when the active profile lacks the tool. The goals UI defers authoring to the plan (DR-13): while a plan has events, the tracker's config shows the muted note and hides manual goal authoring; nothing from the director reaches the plan or the tracker without the user's Accept.

**Consequences:**
- One sidechat kind serves both OOC discussion and the director through its built-in seeds — the profile chip, the assignment write, the model binding and the sessions are all shared; a per-chat choice picks which profile answers.
- The director's tools are ordinary profile toggles (`propose_plan`, `propose_tracker_template`, `ask_user` on; `propose_objective` off — its goals come from the plan), so a user copy of the director is just a profile, and the strict tool schema keeps kinds from smuggling each other's tools.
- While a plan drives a chat, that chat's goal tracker is occupied by the plan (accepted cost, ruling 3a): the goals section is the plan's projection, and an objective proposal becomes the next plan event instead of a tracker goal (R3).
- Branch ownership is preserved for free: the tracker re-projects from the ACTIVE branch's plan on every branch change (R2), because the plan — not the tracker — is the source of truth for events and statuses.

**Evidence:** The seeds and their tool sets are pinned by `services/api/test/sidechat-ooc-kind.test.ts` and `services/api/test/sidechat-director-tools.test.ts`; the projection/follow-back/reconcile by `services/api/test/story-plan-sync.test.ts` and `services/api/test/story-plan-wiring.test.ts`; the capability-gated switch by `apps/web/src/stores/sidechat-call-director-store.test.ts`; the plan-driven goals UI by `apps/web/src/components/build/editors/ObjectiveConfig.test.tsx`. The record-proposal registry that keeps Accept the only write path is `SIDECHAT_RECORD_PROPOSAL_REGISTRY` (`services/api/src/domain/sidechat/sidechat-objective-proposal.ts`, pinned by `services/api/test/agent-thread-proposals.test.ts`).

**Revisit trigger:** A director capability that the sidechat's profile shape cannot express (per-turn model routing, several drafts with a judge — the deferred design phases) reopens the profile-not-kind ruling; a second chat-owned kind would then be the honest shape, not a workaround.

---

## AD-030: Assistant Turns and Chat Generations Are Server-Owned

**Context:** Tying model execution to an HTTP reader made leaving an editor or closing a tab stop an assistant/RP turn, while browser-only proposal envelopes lost review recovery across devices.
An asynchronous completion could also ingest the generating chat's snapshot after navigation and replace another chat's messages/character.
The single-process architecture (AD-011) needs no external worker system, but the producer must outlive an individual subscriber.

**Decision:** One in-process `AgentRunRegistry` implementation owns execution, cancellation and numbered retained replay; one composition-root registry serves agent threads and chat generations, with an independent instance for manual summaries so summaries never occupy a reply slot.
Starting a second generation in the same owner key returns 409 `AGENT_RUN_ACTIVE`; other keys run concurrently.
Disconnect/unmount unsubscribes only, while explicit Stop cooperatively aborts the owned producer and preserves the chat's existing partial-output semantics.
Chat runs carry immutable starting-branch/operation/target context as the first event and isolate pending traces per run; native JSON calls reserve the same slot without manufacturing text deltas.
Clients replay from zero to reconstruct local projections, never re-send preparation/checkpoints as replay side effects.

**Persistence boundary:** Ordinary run logs live in memory until the next run or process restart, not in a new run table.
A restart interrupts ordinary turns; committed history and reviews survive, but interrupted work is not silently replayed against the provider.
`agent_review_rounds` is the sole canonical buffer-review table, with separate exactly-one thread/chat owners and shared versioned contracts.
The producer writes finalized proposals before terminal delivery, preserving existing reviews on no-proposal/read-only turns; users still Apply/Reject/save explicitly.
Clients persist review progress through ordered API lanes and migrate valid legacy localStorage envelopes once only when there is no server round; unsaved editor buffers keep their existing Save semantics.
Full-replacement review CRUD is ordered/predecessor-checked within a client, not cross-client compare-and-swap.

**Durable user intent:** Unlike ordinary run logs, generate-more jobs are persisted because pending requests must survive reloads, closed tabs and restarts.
The per-chat runner reuses the detached regenerate/profile path and registry, serializes jobs, advances after failure/Stop, and leaves the standalone first regenerate outside the queue.
Startup marks interrupted running jobs failed with a retry reason and resumes pending jobs only.
Queue mutations use the existing per-chat `queue.updated` notification; the global `agent.run` lifecycle is the existing channel for assistant/Co-Author/reply completion.
The web is a queue mirror, never another runner, and suppresses intermediate queue reply toasts.

**Visible-state invariant:** A generation finishing in a non-active chat never ingests that chat into the visible snapshot, even when navigation happens while a refresh is awaiting HTTP.
Returning fetches the intended chat; reattachment paints only its starting branch, and navigation alone does not auto-narrate unfinished output.

**Alternatives rejected:** Keeping request-owned execution still loses work on disconnect; separate per-host registries/review stores/channels duplicate lifecycle knowledge; persisting every run log introduces restart/retry semantics that are not part of this decision; a browser queue still cannot execute after the tab closes.

**Evidence:** `agent-run-registry.test.ts`, `chat-generation-background-routes.test.ts`, `chat-generation-queue.test.ts`, review producer/store suites, `chat-generation-reattach.test.ts`, queue HTTP/UI suites and `use-agent-run-events.test.ts` pin detached execution, persistence-before-settlement, branch/chat isolation, recovery and explicit navigation.
Architecture entry points and endpoint details are in [Backend](./backend.md#server-owned-generations), [Agent Shell](./agent-shell.md#server-owned-turns-replay-and-review) and [API Reference](./api-reference.md).

**Revisit trigger:** Multi-process execution, durable automatic run retries, cross-client review CAS, or a persistent notification inbox would require a new ownership/persistence decision; none is implied by background execution in one Bun process.

## AD-031: Windowed Agent-Feed Reads with an Invalidating History Epoch

**Context:** Sidechat threads became long-lived in long RPs, and the feed loaded the ENTIRE thread (messages + frozen `rp_sync` event payloads that grow with RP length) on open, switch and every settle, then rendered it as a flat unmounted list — typing, streaming and scrolling degraded over a session until a page reload relieved it (`AGENT_FEED_PERFORMANCE_PLAN`, release 1.5.1).
The fix had to keep every stored byte and the model context intact: no truncation of history, prompt assembly, compaction or replay, and no user-visible change beyond speed.

**Decision:** Four coordinated layers, each additive:
- a store-independent `MessageScrollerCore` extracted from the RP `MessageScroller` (one virtualizer, one position owner; the RP/co-author adapter keeps its rail and store reads; the agent adapter brings only thin-lane chrome);
- cursor-keyset feed reads (`GET /api/agent/threads/:threadId/feed` + event detail) over composite seek indexes — policy-bounded pages (initial 100 / older 40 / server max 200) in the canonical merged-timeline order, never OFFSET and never a full `listTimeline()` sliced in JS;
- a durable per-thread history epoch maintained by transactional SQLite triggers on every invalidating message/event write, so a sibling writer cannot forget invalidation; pure suffix appends keep the epoch and old cursors alive, while edits/deletes/non-tail inserts bump it and surface as a typed 409 the client answers by staling windows and revalidating the reading neighborhood — deleted rows never resurrect, failed reads never clear mounted history;
- client-side covered-range windows (`agent-feed-reconcile.ts` + `use-agent-feed.ts`) that bridge settle gaps with bounded pages, carry local edit/delete outcomes into the same invalidation path, and keep the mounted render set at the stable suffix + overscan regardless of thread length.
Frozen event bodies are immutable and lazily paged (50-item slices through one bounded shared cache, 32 entries / 2 MiB): a separator with thousands of RP messages crosses the wire only when opened, and only one slice at a time.
Legacy full-list APIs, custom transports without `feed`, and every model-context read stay untouched; older pages a user explicitly requests accumulate for the active session (no silent eviction); whole-thread search and quoting are deliberately NOT here — `SIDECHAT_SEARCH_QUOTES_PLAN` consumes the around-message seam this plan adds.

**Alternatives rejected:** Render-time slicing (`messages.slice(-100)`) hides history the user can still scroll to; OFFSET paging is unstable under inserts and cannot prove continuity; truncating storage or context was forbidden by the plan's constraints; eagerly loading frozen bodies recreates the payload-growth defect; evicting user-requested older pages is silent data loss (a conditional residual unit owns any proven growth instead).

**Evidence:** `agent-feed-performance.test.tsx` (10k-record threads served/mounted in bounded pages, no per-token history rebuilds, reference-retaining refreshes, 50-item detail slices under the cache budget), plus the reconcile/lifecycle/feedback/boundary/lazy-detail/epoch/store/route suites named in the plan's Execution log.

**Revisit trigger:** The owner's long-RP session check (release acceptance) — surviving degradation triggers the AFP-19 targeted profile and an owner-approved bounded fix, never an unprofiled rewrite; page eviction or multi-client feed sync would be a new memory/ownership decision.

## AD-032: Text in the Database, Media in Files

**Context:** Character, persona, lorebook, script, preset, and summary text was written twice — to the database AND to files under the data dir — and which copy won on a disagreement differed per entity: a character's folder overrode its row on read, summary text lived only in `.md` files, and the other stores wrote mirror files their reads ignored. The double write's cost was consistency, not space (~2.5 MB of text next to ~240 MB of media on the reference install).

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|---------|
| Files canonical, DB holds links only | The database stores just file associations | Loses transactional consistency across writers; per-entity "which copy wins" divergence stays; external file editing is not a goal |
| **DB canonical, files for media** | Every text has exactly one copy — a database column; the data dir keeps media only | One-shot data migration needed to reconcile the existing two copies before the file writes stop |

**Decision:** The database is the single source of truth for all text. Owner decision (2026-09-30, recorded in `STORAGE_UNIFICATION_PLAN.md` in the plan repo — her words are there verbatim: text in the DB plus the automatic backups, the single-file risk answered by backup automation): entity rows carry the text, with three dedicated columns for the pieces that had none (`characters.st_original_json` for the lossless SillyTavern round-trip payload, `chat_summaries.content` for summary text, `character_versions.content_json` for each named version's document). The data dir holds media only — avatars, galleries, assets, generated images, audio. Two stores stay files deliberately because they never had a database copy and therefore no double write to end: co-author skills (`data/coauthor/skills/`) and user themes (`data/themes/<id>.css`).

**Rationale:**
- One copy per text ends the divergence: every write is transactional and every reader sees the same bytes, including across the named-version switch (the active row and the version document update in one transaction).
- The automatic backups (`DATA_BACKUP_RESTORE_PLAN`) carry the database — API keys included, traces excluded — so DB-only text is not a single-point risk (corrected 2026-12-12 to the shipped behavior: an automatic backup is the database alone, and the data-dir files travel only in a full backup made from the Data section).
- The migration is honest about the old copies: a one-shot reconcile pass (with a complete restore point taken before its first write) copies in what the app actually showed — the folder for characters, the `.md` for summaries, nothing for personas/lorebooks/scripts/presets, whose database rows were already authoritative — and a file that exists but does not parse never overwrites the database.
- No user file is deleted: the retired text files move to `data/backups/pre-unification-<date>/`, structure kept.
- A character folder names its owner in `.vt-storage-id` — the storage id as plain text, the identity `profile.md` used to carry — written before a folder's first media file, by the file-move pass, and kept through renames; backups carry the file.

**Trade-off:** Text is no longer hand-editable as files on disk. Accepted: external file editing is explicitly not a goal (the built-in co-author covers in-place editing), and VTF, ST JSON, and PNG cards remain import/export formats, not storage.

**Evidence:** `STORAGE_UNIFICATION_PLAN.md` (plan repo); the boot passes `packages/db/src/storage-reconcile.ts` and `packages/db/src/storage-file-move.ts` with their suites; the store suites at the same read boundaries after the file writes stopped; the restore-point gate `services/api/src/server/storage-reconcile-gate.ts`.

## AD-033: A Start the Storage Update Cannot Safeguard Is Refused, and Recovery Mode Carries the Reason and the Way Out

**Context:** The storage unification (AD-032) reconciles the data dir once, at boot, and writes to it.
Before the reconcile's first byte the start takes a complete restore-point archive into `backups/` (`services/api/src/server/storage-reconcile-gate.ts`).
That archive can fail to be written or validated — a full disk, a refused permission, a locked file, an antivirus.
Before this decision a denial was logged while the start went ahead regardless — the plan repo's rehearsal record of 2026-12-06 shows it: the gate denied every start while the application itself started (`STORAGE_UNIFICATION_PLAN.md` execution log) — and any other boot failure swapped the handler to a static "Vibe Tavern failed to start" page, the reason staying a stack trace in a console the packaged app's user never opens, with no way forward on screen (AD-018's graceful-failure bullet, which this decision supersedes).
The project has no support line — its owner runs it alone (her words are in the plan repo), and the user at a failed start is alone with a browser tab.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|---------|
| Start without the restore point | Log a warning and run the update anyway | The one write the gate exists to safeguard runs unprotected; a failure is discovered after the data changed |
| Exit with a message | Print the reason and end the process | The browser tab shows a dead page or nothing; the reason stays in a console the user never opened; there is no way forward on screen |
| **Refuse the start, serve recovery mode** | The process stays up on the same port: the app bundle plus a status endpoint and local-only actions | More moving parts at the most fragile moment of the process's life: every action must be safe with the database never opened |

**Decision:** A denied gate refuses the start before anything is opened; the process serves recovery mode instead of the real app — the same bundle, the reason on screen in plain words, a retry where a same-process restart is safe, and a restore from an archive already in `backups/`.
Owner decision (2026-12-07, recorded in `STORAGE_UNIFICATION_PLAN.md` in the plan repo — her words are there verbatim; the screen's design was agreed with her the same day).

**Rationale:**
- A refused start opens and changes nothing: the gate is awaited between the pending-restore swap and the store open (`services/api/src/server/server-runtime.ts`), and a denied outcome throws `StartupRefusedError` before `createRuntimeStore` runs — so "your data was not touched" is a true sentence on the screen.
- Recovery mode is a second Hono app on the same port, not a second process: the server swaps its mutable fetch handler to it — `createRecoveryApp` (`services/api/src/server/recovery-app.ts`) builds the app, and `startRecoveryMode` (`services/api/src/server/recovery-mode.ts`) describes the failure, logs the line and swaps the mutable fetch handler to that app — exactly as the bind-first bootstrap swaps to the real app.
- The reason is classified once, from the reason text, into one of five stable codes (`classifyStartupCause` in `services/api/src/server/startup-failure.ts`, precedence `disk_full` → `file_locked` → `database_damaged` → `access_denied` → `unknown`); the screen translates the code, and the technical text stays under a details disclosure and in a copied error description the user sends to the developer.
- The retry re-runs the start in the same process and is offered exactly while the failed attempt had not opened the store (`POST /api/recovery/retry` answers the named 409 otherwise): before the store opens, a start only creates directories, runs idempotent file checks, applies a pending restore if one is staged and runs the gate — each already written to run on every start — so running it again changes nothing but the outcome.
- The wiring puts the loading page back before the re-run starts (`runStartAttempt` swaps it in first), so the browser's reload lands on the loading page, which already knows how to poll `/health` and to reload into whatever the start puts in the handler's place — the real app, or recovery mode again.
- A restore in recovery mode stages an archive that already lies in `backups/` (`stageRecoveryRestore` in `services/api/src/domain/backup/restore-service.ts`), without a fresh restore-point archive — there is none to make, by definition; the pending-restore marker carries `origin: "recovery"` with a null restore point, and the startup swap's marker gate (`services/api/src/server/pending-restore-marker-gate.ts`) admits that shape only together with the origin.
- The actions are offered only to the machine the server runs on: ONE predicate (`isDirectLocalRequest` in `services/api/src/domain/mobile-access/direct-local.ts`) shared with its two existing callers (`services/api/src/api/routes/provider-oauth.ts`, `services/api/src/domain/mobile-access/mobile-auth.ts`), plus a per-process token handed out only in the local status answer.
- These routes never answer 401 — an unauthorized domain error answers 403 instead (`recoveryErrorResponse`): the web client's single fetch seam reads a 401 from this API as a dead mobile token and raises the "session revoked" screen, and a remote viewer of recovery mode must keep a valid token.
- A viewer on another device sees a notice and nothing else — there is no password to check, because the database is never opened.

**Trade-off:**
- A refused start blocks the app until the user acts; that is the decision's point.
- The classifier reads the error text, so a reworded platform message can fall to `unknown`; `services/api/test/startup-failure.test.ts` pins the real message shapes.
- `server-runtime.ts` sits at the architecture gate's 800-line cap; the signal-driven shutdown (`services/api/src/server/server-shutdown.ts`) and the start banner (`services/api/src/server/server-launch.ts`) live in their own modules for that reason.
- The web dev server has no loading page: after a retry there, the SPA shows its ordinary loading error until the API is ready, as on any dev start.

**Evidence:** `services/api/test/recovery-app.test.ts` (the recovery app: routes, the action gate, the `/health` shape, the never-401 mapping), `services/api/test/recovery-wiring.test.ts` (the wiring pinned by source: the actions in both wirings, the attempt's order), `services/api/test/startup-failure.test.ts` (the failure description and the classifier), `services/api/test/storage-reconcile-gate.test.ts` (the gate), `services/api/test/restore-stage.test.ts` (the recovery staging and the restorable list), `services/api/test/loading-placeholder.test.ts` (the poll's reload on a recovery body), `packages/api-contracts/test/recovery-schema.test.ts` (the restore request schema, the token header's name); the web suites `apps/web/src/api/recovery-api.test.ts`, `apps/web/src/components/layout/RecoveryScreen.test.tsx`, `apps/web/src/components/layout/RecoveryRestoreDialog.test.tsx`; and the plan repo's `STORAGE_UNIFICATION_PLAN.md` execution log with the live probes (a refused start whose status named the cause; a retry that brought the app up; a restore staged, its swap applied at the next start).

**Update (SU-12/A1, the owner's decisions of 2026-12-08):** the store's state is reported from the REAL open — `store-opened` fires from `createDb`'s `onOpened` callback the moment the database file is open in this process (`packages/db/src/db-connection.ts`), `store-ready` when the whole open completed, and the pending-restore hook's outcome travels in the failure as `restoreAtThisStart` (`services/api/src/server/startup-failure.ts`).
A failure inside the open — migrations, the storage update's passes — therefore no longer reads as "nothing opened", and the screen no longer says the data was untouched where the update wrote.
The owner confirmed the consequence: the retry route refuses for a failure that came after the database was opened — that is the intended behavior.
A restore may also be staged over an unreadable current database: the schema comparison falls back to the application's own migrations (the newest entry's `when` and the entry count of the migrations folder's journal, read through `readApplicationMigrationJournal` in `services/api/src/server/migration-journal-file.ts`), a copy newer than the application still refuses with `schema_newer`, and the refusal `running_journal_unreadable` remains only when the fallback fails too — so a damaged database file no longer dead-ends the restore the screen advises.
The classifier also names SQLite's own full-disk message (`database or disk is full`, `SQLITE_FULL`) as `disk_full`.

**Revisit trigger:** a second classification of a failure's cause anywhere; a fourth consumer of the machine-local predicate; a second place that must re-run a start.

## AD-034: Backup Actions Answer Every Authorized Device, and a Safety Copy Never Blocks a Restore

**Context:** A restore is prepared while the server runs and applied at the next start.
Before the backup plan's ninth wave the two archive actions of the Data section borrowed recovery mode's machine-local predicate (AD-033), a second staging overwrote the first one's marker, and a restore from the archives list wrote no restore point at all.
A phone with a valid token was refused after it had passed the token, and a disk too full for a safety copy could stop a repair before it began.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|---------|
| Keep the machine-local gate | Only the server's own device stages or deletes | The token already decides who is authorized; the second predicate refused a device that had passed it |
| Require the safety copy | No restore without a verified restore point | Protects the copy and loses the repair — the one moment the user needs it most |
| **Answer every authorized device; make the copy when it can be made** | One boundary — the token; the restore point is tried, never required | The restore is confirmed from a device that will not see it finish; an emergency staging has no rollback fallback |

**Decision:** The backup and storage routes carry no direct-local gate: every authorized device gets the same answers, and a restore confirmed from another device says on screen that Vibe Tavern must be started again on the device it runs on.
A restore point is made and verified whenever the current state can be archived — on the archives list's path too — and one that cannot be made never stops the restore.
A pending marker is never replaced: one staging runs at a time, and a second request waits for the exit.
Earlier installs are removed by hand only — nothing frees their space automatically.

Owner decisions (2026-12-12, recorded in `DATA_BACKUP_RESTORE_PLAN.md` in the plan repo — her words are there verbatim).

**Rationale:**
- The token is the boundary: `createMobileAuthMiddleware` (`services/api/src/domain/mobile-access/mobile-auth.ts`) already decides who is authorized, and `services/api/test/backup-storage-access.test.ts` pins each of the fifteen backup and storage routes for the app's own device and for a token-bearing remote device.
- The restore point exists to lose nothing; refusing the restore when it cannot be written protected the copy and lost the repair.
  The swap's own rule holds without it — nothing is deleted, every current item moves into `backups/replaced-<timestamp>/`.
- One staging at a time under one hold (`services/api/src/domain/backup/restore-hold.ts`): an overtaken marker would swap in a result nobody had confirmed, so a second staging is a named `409` and data-changing requests are refused with a named `503` while a completed staging awaits the exit.
- Space comes back by hand: `services/api/src/domain/backup/prior-installs.ts` lists the earlier installs with their size and removes one on request, reading the facts again right before the removal.

**Trade-off:**
- A restore confirmed from another device is finished by a start the confirming device does not see; the outcome is shown in Data after the restart instead.
- An emergency staging without a restore point has no rollback fallback: a rename back that fails is recorded `recovery_incomplete`, and the next start resumes forward.
- Removing a prior install cannot be undone; the confirmation says so.

**Update (restart after a restore, 2026-12-21):** where a supervisor exists it makes that next start itself — the Android launcher reads the exit code 75 and starts the server again once, a container with the shipped restart policy comes back — and the open page waits for the server and reloads.
On a computer nothing restarts the executable, the next start is the person's, and the remote notice's sentence is its instruction there.

**Update (the ninth wave's `RV-3b` — the supervisor's reading of the owner's rule, offered to her for her veto, not an owner decision):** a pending marker the start cannot act on no longer keeps the user out of an install where the disk proves no swap began — the damaged file is set aside and the start is an ordinary one (`services/api/src/server/pending-restore-damaged-marker.ts`).

**Update (the ninth wave's `OF-6` — the owner's decision of 2026-12-13, with an explicit confirmation by the user):** where the disk cannot tell whether a swap began — a damaged marker over swap material no recorded outcome explains — the user is not kept out either: the recovery screen offers the choice, and its confirmed Start anyway sets the damaged file aside by a rename, leaves in the Data section a record saying the replacement may have reached the database, and runs the start again (`findDamagedMarkerChoice`, `startDamagedMarkerAnyway` in the same module; the route in `services/api/src/server/recovery-app.ts`).
Nothing else moves, and the choice is offered only while the live database file stands — the supervisor's reading, offered to her for her veto: a start without it would open an empty install and look like a total loss.

**Evidence:** the access table named above, the pending-restore suite `services/api/test/pending-restore.test.ts`, the start-anyway suite `services/api/test/recovery-start-anyway.test.ts`, the staging, hold and prior-install tests beside them, and the plan repo's `DATA_BACKUP_RESTORE_PLAN.md` execution log with the live probes on disposable installs.

**Revisit trigger:** a backup route that must answer differently per device; a second path that writes the pending marker; a sweep that may remove a prior install by itself.

## AD-035: The Learned Cache Window Grows Through the Bands That Hold Observations

**Context:** The implicit-cache report's step 4 (`IMPLICIT_CACHE_HIT_WINDOW_REPORT.md`) estimates, per pool, how long after a hit comparable prompts still get cache hits, from per-band pair observations (`services/api/src/domain/chat/openrouter-cache-window-estimator.ts`). The display of step 5 counts the window down from the branch's latest hit's completion, so the window must be a delay the pool has actually measured — a wrong estimate costs the user a full-price miss on a request she expected to be cheap. The report's own agent note records why this matters: a lifetime estimate built only on long gaps was rejected because a lower bound measured at fifteen minutes is not a lifetime.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|---------|
| Best contiguous run of supported bands, wherever it starts | A pool strong only at 5–30 minute gaps would promise a 30-minute window | The pool never measured the first minutes after a hit — exactly the interval the countdown covers first; the promise would rest on gaps the traffic rarely produces |
| One flat hit rate over all bands | Simple, one number | Mixes timescales: a 100% rate under a minute would carry a 20% rate at two hours; the report forbids averaging bands |
| Unbroken run from the first (under-1m) band; the first unsupported band ends it | The shipped walk until the acceptance round of 2026-12-20 | A pool whose gaps rarely fall under a minute stays `collecting` forever — silent even with hundreds of late-band observations; reading a reply and writing the next turn minutes later is the owner's normal rhythm, so the learned window would never appear at all |
| **Grow through the bands that hold observations; the run ends at the first contradicting band** | Bands pool in rising order; an empty band is skipped; a band below the sample minimum rides along; a band at the minimum is decisive and extends the window when both the pooled Wilson lower bound up to it and the band's own hit rate clear the floor, and either falling below the floor ends the run | The window can span a band that holds no observations — the promise inside that stretch rests on the bands around it rather than the stretch's own rows; and a decisive band whose own rate dips below the floor ends the run even when the pooled bound still clears it, so the window can stop a band earlier than the pool's whole evidence alone would support; the display presents the figure as an estimate |

**Decision:** The window is the end of the last supported band, grown through the bands that hold observations — the supervisor's ruling of the acceptance round (2026-12-20), overruling the run-from-the-first-band reading this ADR carried before it, with the decisive band's own-rate arm added by the supervisor's rule of the same day's final fix round. The walk, as shipped:

- a band with no observations is skipped — it neither ends the run nor extends the window;
- a band with observations but fewer than the named minimum rides along: its rows pool in for the bands above it, and it can neither support nor contradict the promise (the agent's reading, named so the supervisor can overrule it — at the shipped floor and z even ten all-hit observations bound below the floor, so letting sub-minimum bands contradict would have re-created the collecting-forever state this decision removes, and the packet's own case — ten sub-minute observations plus twenty later hits promising a window — would be impossible);
- a band whose own count reaches the minimum is decisive, and it must clear the floor twice: on the pooled Wilson lower bound up to it and on its OWN hit rate (hits divided by eligible, no bound); both clearing extends the window to the band's end, and either falling below the floor contradicts the promise and ends the run there, no band after it looked at. The own-rate arm is the supervisor's rule (2026-12-20): judged by the pooled bound alone, a large strong band carried a later decisive band that hit only half the time — 100 all-hit sub-minute pairs, then 20 observations with 10 hits, pooled 110/120 bounded above the floor — although this rationale already claimed a min-sized bad band ends the run; the pooled bound only happened to fall.

Corollaries kept where the new walk does not touch them:

- The open-ended top band (over-3h) never extends a window: a countdown needs a finite end, and nothing observed says where that band stops. Its observations count toward the pool's totals but the window ends at the last finite edge (180 minutes).
- A pool with observations but no supported band reports `collecting`, with the pool's whole in-horizon count — including bands the walk never found decisive, because that count is what the tooltip shows as "learning … so far".
- The estimator re-applies the learner's ageing horizon at read time (`now − horizon`): the store prunes a pool only when the pool is written, so an idle pool still holds rows the write-side policy already calls expired; filtering here keeps what the estimator counts identical to what the learner retains.

**Rationale:**
- The run starts where the pool's traffic starts: the owner's rhythm puts the mass of pairs in the minutes-after-a-reply bands, and the window must be able to begin there instead of waiting for sub-minute pairs a route may never produce.
- The minimum is checked on the band's own sample, the floor on the band's own rate and again on the pooled running total, so one lucky band cannot carry a window and one min-sized band that misses on its own rate ends the run even when the pooled bound still happens to fall above the floor — the pinned tests name the removal each assertion would fail.
- The seeded validation (`scripts/validate-cache-window-estimator.ts`), re-run on the new walk with a curve whose gaps never fall under a minute, promised on 87.5% of the n=200 runs the old walk silenced forever, at the same violated share as the old walk's curves (12.5–15.0% in every n=200 cell) — at least as conservative with an earlier first estimate, which is the bar the packet sets for keeping the thresholds; the runs are named in the constants' comments of the estimator module. Re-run again with the own-rate arm in the walk, the shipped candidate's every cell came out unchanged — at these thresholds the pooled bound and the own rate fail on the same synthetic bands, so the thresholds stand.

**Trade-off:** A window can span a band that holds no observations — the promise inside that stretch rests on the bands around it, not on the stretch's own rows. Ending the window at the hole instead would re-create the collecting-forever state for pools whose traffic skips a band, which the acceptance explicitly rejected. A decisive band whose own rate sits below the floor ends the run even when the pooled bound up to it still clears it — the window can stop a band earlier than the pool's whole evidence alone would support; that is the arm's point (the supervisor's rule): a promise must not ride over a band that itself misses a fifth of its own requests. Sparse bands cannot veto a window on their own — ten all-hit observations bound below the shipped floor — but their misses still bite through the pooled total, which drags later bands' bounds down. The display presents the figure as an estimate ("An estimate, not a provider expiry"), never as provider-reported truth.

**Evidence:** `services/api/test/openrouter-cache-window-estimator.test.ts` (each rule pinned with the removal that would fail it — the empty-band, ride-along and contradiction tests), `scripts/validate-cache-window-estimator.ts` and its test (the held-out validation, including the rarely-under-a-minute curve), `services/api/test/openrouter-cache-observation-learner.test.ts` (the bands and the pool key the walk reads).

**Revisit trigger:** real observations gathered (re-threshold via the validation command's database path); the learner's band edges changed; a real pool shown to promise across a hole its data does not cover (the trade-off's case, named so the owner can overrule the agent's reading); step 5's display needing a window shape the walk cannot express.

## AD-036: A Merge Applies While the Server Runs; Only a Replace Restarts

**Context:** Until BR-13 both restore modes ended the same way: a marker under `backups/`, an exit with the restart request code, and the swap at the next start. The owner's order of 2026-12-16: a merge must apply without a restart, above all for chats synchronized from another device. A merge adds rows and files beside what the installation already holds — it never replaces the live database file — so the restart bought one safety only: that no write could overtake the prepared copy.

**Options considered:**

| Approach | Description | Problem |
|----------|-------------|---------|
| Keep the exit for both modes | One path for every restore: stage, exit, swap at the next start | Merging a chat's history costs a restart — on a phone the launcher restarting the server and the page coming back from scratch |
| Swap the merged database file under the running server | Write the merged copy, then rename it over the live file | Open connections keep the old file, the WAL sidecars belong to it, and every holder of the old data in memory goes on reading what was replaced |
| **Write the merge into the live database and apply the files right after, with the interface blocked while it runs** | One transaction with `BEGIN IMMEDIATE` before the classification reads; the restore hold's `applying` state answers every write with a named `503`; the busy answer refuses the merge with a named `409` before any long work and again right before the write; a library-changed signal drops what the server keeps in memory | A file operation that fails after the commit cannot unwind the database — it is recorded by name on the outcome, and the restore point stays where a replace can use it |

**Decision:** A merge applies to the working installation while the server runs (`applyLiveMergeRestore`, `services/api/src/domain/backup/live-merge-restore.ts`); a replace keeps its staging and its restart, because it swaps the whole installation and a live database file cannot be replaced under a running server.
- The engine writes its one transaction into the live database itself (`writeIntoLiveDatabase`, BR-13a); a refused merge rolls the file back to exactly what it was, and the journal mode stays WAL.
- The hold's fourth state, `applying`, refuses every data-changing request with `503` `restore_merge_in_progress` for the length of the apply; reads and the backup routes still answer.
- The busy answer (`services/api/src/server/server-busy.ts`) reads six registries of in-flight writes: a generation or a run that started during the validation refuses the merge with `409` `merge_while_busy` before anything is written.
- The start-up hook's file appliers apply the media and file operations at once, without a marker; live content an operation overwrites moves aside into `backups/replaced-by-merge-<timestamp>/`, never deleted — a name of its own kind, so the Data section's list tells those files from a replace's prior install (the owner's decision of 2026-12-23).
- The server drops what it keeps in memory about the library when the merge lands (`services/api/src/domain/library-changed.ts`); a guard test fails when a listed holder does not subscribe.
- The page is blocked while the merge runs and comes back by itself with the outcome; the route answers `{ restartRequired: false }`.

**Rationale:**
- The owner's convenience: a merge is the ordinary way to bring a chat's history over from another device, and a restart is the most expensive thing a self-hosted app can ask of a phone.
- The replace's freshness pass — the second pass it runs when a write overtook its copy — has no counterpart here: with no copy, no write can overtake the merge, and the transaction's write lock serializes whatever arrives.
- The staging gate the merge borrows completes its run as `applied`, so a landed merge never passes through `staged` and arms no lift timer.

**Trade-off:** A file operation that fails after the commit leaves the database merged with a file not in place; the outcome names the file, and the overwritten content is in the merge's aside folder and the restore point. A replace still restarts — a whole-installation swap has no live form. The engine keeps its copy destination — a `VACUUM INTO` copy of the current database — though no restore path has used it since the live merge; it is the supervisor's step that kept it, offered to the owner for her veto.

**Evidence:** `services/api/test/backup-merge-apply-live.test.ts` and `backup-merge-apply.test.ts` (the live destination), `restore-hold.test.ts` and `restore-hold-middleware.test.ts` (the `503`), `server-busy.test.ts` (the `409`), `live-merge-restore.test.ts`, `live-merge-ops.test.ts` and `merge-file-swap.test.ts` (the staged merge's guarantees kept in the live form), `restore-stage-completion.test.ts`, `library-changed.test.ts` and `library-changed-guard.test.ts`, and the Data section's `data-settings-section-live-merge.test.tsx` and `restore-return-mark.test.tsx` (the blocked state, the reload with the outcome).

**Revisit trigger:** a restore mode that must replace the live database file itself; an in-flight writer the busy answer cannot see; a holder of merged content found after a merge.

## AD-037: A Lore Draft Applies Field by Field

**Context:** A co-author's lore draft can edit lore that is already saved: the draft imports the saved lorebook or entry, the co-author changes some fields, and Apply writes the node back.
Until the owner's decision of 2026-12-23 Apply overwrote every defined field of the node with the draft's values, the fields the co-author never touched included — so whatever changed that row after the import, a backup merge (AD-036) or an edit in the lorebook editor, was silently reverted.

| Approach | Description | Problem |
|----------|-------------|---------|
| Refuse on any change | Compare each edited node with the state the draft was built on; any difference refuses the whole Apply | A change in a field the draft never touched refuses the Apply for nothing, and the user redoes work that would have landed cleanly |
| Keep the whole write and warn after | Overwrite as before, then list what was reverted | The user learns of the loss after it happened, from a message, with no way back |
| **Write only the fields the draft changed; refuse only a field changed on both sides** | The draft's snapshot carries, per imported node, the old values of the changed fields; Apply compares the draft's value, the baseline and the saved row for each field | A field changed on both sides still needs the user's decision — so the refusal names the entry and the field |

**Decision:** Apply writes a draft field by field (`packages/db/src/stores/coauthor-lore-apply.ts`), from `fieldBaselines` on every imported draft node — the fields the co-author changed, each with the value it had at import (`services/api/src/domain/coauthor/lore/lore-draft-state.ts`).
- A draft field is written when the saved value still equals the baseline; nothing is written when the saved value already equals the draft's; neither — one and the same field changed on both sides — refuses the whole Apply.
- A field the draft did not change is never written: the saved row keeps its current value, and a merge's changes survive by themselves.
- The refusal is read twice: before the character update, so that nothing is applied (`422` `lore_draft_conflict`, `cardUpdated: false`), and again inside the transaction before its first write, for a value that slipped in between (`cardUpdated: true` — the card was updated, the lore was not).
- A node without `fieldBaselines` — one the co-author created, or an edit proposed by a build before this decision — is written whole, as before; so is a node whose row was deleted behind the draft's back.
- The character card's fields in the same Apply follow the same rule by their own decision — AD-038.

**Rationale:**
- The end user's convenience: a merge's result must not be undone by an Apply made in good faith, and an Apply must not be refused over a field it never touched.
- The refusal names the entry and the field and tells what to do next — ask the co-author to redo the edits on the current values, or deselect them and apply the rest — in the interface's language.

**Trade-off:** the bundle on the wire grows by the baseline of each edited node, and a draft proposed before this decision has none of the protection.
Apply's equality is by value — arrays in order, object keys unordered — so a reordered list is a change.

**Evidence:** `packages/db/test/coauthor-lore-apply.test.ts` (the decision per field), `services/api/test/lore-draft-state.test.ts` (the baseline's derivation), `services/api/test/coauthor-apply.test.ts` (the refusal before the character update), `apps/web/src/api/coauthor-lore-conflict.test.ts`, `apps/web/src/lib/coauthor-lore-conflict.test.ts` and `apps/web/src/components/coauthor/CoauthorCharacterForm.lore-conflict.test.tsx` (the typed refusal and its sentence).

**Revisit trigger:** a need to keep both values of a conflicting field instead of refusing.

## AD-038: A Card Proposal Applies Field by Field

**Context:** A co-author's proposal can edit a character card that is already saved: the co-author rewrites a section, a greeting or the tracker template, and Apply writes the card back (`services/api/src/runtime/session/session-runtime-coauthor-apply.ts`).
Until the owner's decision of 2026-12-23 Apply wrote everything the request carried — the whole profile, the greetings, the template — so the sections the co-author never touched were reverted to what the co-author had seen.
A merge that lands while a proposal waits (AD-036: the page reloads and the review comes back from its envelope) is silently undone by the next Apply.

| Approach | Description | Problem |
|----------|-------------|-------------|
| Rebase the selected hunks onto the live card, line by line | A three-way merge of the live text, the proposal's base and the chosen hunks | The project has no three-way merge (jsdiff as installed compares two texts); the conflict is a line range, which the refusal cannot name in a sentence the user can act on |
| Send the baseline's values with the proposal | The whole card as the proposal was written against it, in every tool result | Every persisted tool result grows by a second copy of the card |
| **Digests of the card at the start of the turn, decided per field** | The server digests each card field once per turn, attaches the digests to every proposal-carrying tool result, and Apply compares the draft, the baseline and the saved card per field | A section changed on both sides is refused whole — the user deselects it and asks again; no line-level merge |

**Decision:** Apply writes a card proposal field by field (`services/api/src/domain/coauthor/card-baseline.ts`), from `cardBaseline` on the request — the same four readings as AD-037.
- The baseline is the card the proposal was written against, taken once at the start of the turn (`services/api/src/domain/chat/coauthor-prompt.ts`).
- Its source follows the editor's buffer: a clean buffer, or no editor state at all, gives the working document (`buildCoauthorWorkingDocument` — the editor's fields over the saved profile, the one document every profile tool composes on), because a clean buffer that differs from the saved card means another window saved a change the proposal was written against stale; a dirty buffer gives the saved card, because the user's unsaved edits are part of what Apply is asked to write, never a change behind its back.
- Each field is a SHA-256 digest of a canonical JSON form (keys sorted at every depth, arrays in order) — small enough to ride every result; the form is frozen, because baselines are persisted and compared later.
- Every profile tool's, greeting tool's and `set_tracker_template`'s result carries the baseline (`packages/api-contracts/src/schemas/chat-schema.ts`, `coauthorCardBaselineSchema`), so it survives the persisted tool row and the review envelope (`coauthor-review.ts`); the client hands it back with the Apply request (`apps/web/src/lib/coauthor-apply-aggregate.ts`).
- The card fields are the ones `mapCoauthorProfileToCharacterFields` writes plus `name` — derived from that mapping, never a second list; the profile-authored extension keys carry their extension names, `creator` and `character_version`.
- The saved card is projected through the same codec its profile text comes from, and the editor body carries a section's text verbatim (`draftToBody`), so an unchanged card digests identically to its baseline.
- A field the proposal left alone is never written: the saved card keeps its current value, and a merge's changes survive by themselves.
- A field changed on both sides refuses the whole Apply before anything is written (`422` `card_draft_conflict`, `details.conflicts`, one `{ field }` per conflict, an alternate greeting with its 1-based `index`).
- The card's refusal is read before the lore's: a request whose card and lore both conflict answers the card's first.
- Greetings are decided per slot; a slot beyond the baseline is an addition — the live side's additions keep their places and the draft's follow them.
- The tracker template is one field.
- One reading is enough where the lore has two: while a live merge writes, every data-changing request is answered `503` `restore_merge_in_progress`, so an Apply and a merge never interleave.
- What the single reading does not guard is a write inside the Apply's own few milliseconds between its reading and `character.update`.
- A request without `cardBaseline` — a proposal saved by a build before this decision — is written as before.

**Rationale:**
- The end user's convenience: a merge's result must not be undone by an Apply made in good faith, the sections the co-author did not touch must not be refused or rewritten, and a request may be made while the card is not yet saved — those unsaved edits land with the proposal, as they did before.
- The refusal names each field and tells what to do next — ask the co-author to redo the edits on the current values, or deselect them and apply the rest — in the interface's language (`apps/web/src/lib/coauthor-card-conflict.ts`; the sentence `coauthor.review.apply_card_conflict`).

**Trade-off:** a section changed on both sides is refused whole, where a line-level merge could have kept both; the millisecond window inside the Apply stays open, because the character update is not a transaction.

**Evidence:** `services/api/test/coauthor-card-baseline.test.ts` (the decision per field, per slot and for the template), `services/api/test/coauthor-tools-card-baseline.test.ts` (the baseline built once per turn; the clean, the dirty and the stale buffer through the real prompt builder), `services/api/test/coauthor-apply.test.ts` (the refusal before any write; a clean Apply leaving a change in place), `apps/web/src/components/build/editors/vibe-md-sync.test.ts` (the editor's wording of a section through the real codec), `apps/web/src/lib/coauthor-apply-aggregate.test.ts`, `apps/web/src/api/coauthor-lore-conflict.test.ts`, `apps/web/src/lib/coauthor-card-conflict.test.ts` and `apps/web/src/components/coauthor/CoauthorCharacterForm.card-conflict.test.tsx` (the baseline on its way back, the typed refusal, its list and its sentence).

**Revisit trigger:** a line-level rebase of the selected hunks onto the live card; a need to keep both values of a conflicting field instead of refusing; a transactional character update that would close the window inside the Apply.

## AD-039: A Chat Merges by Its Branches

**Context:** The base merge (BR-7, BR-8) treats an entity as one row set — any differing family row is a conflict, and the one policy decides the whole entity.
For a chat that loses branches both ways: under `take-backup` the whole family was deleted, so a branch only the current side has vanished; under `keep-current` nothing arrived, so a branch only the backup has never came.
The owner's observation of 2026-12-11 — chats have branches — and her order to record this in the backup plan as a follow-up unit after all the others.
A branch materializes its whole history, so each one stands alone.

| Approach | Description | Problem |
|----------|-------------|---------|
| Keep the whole-chat rule | One row set per chat; the one policy decides it all | A local-only branch is lost under `take-backup`; a branch only the backup has never arrives under `keep-current`; the preview asks for a policy where there is nothing to decide |
| A classifier beside the planner | The analysis derives a chat's kind on its own | Two comparisons of the same histories one day disagree: the preview promises what the apply breaks, and a chat the preview does not flag is replaced under `take-backup` when another conflict made the user choose that policy |
| **The planner's comparison is the classification, read by the analysis and the engine** | One comparison answers every chat's kind; only the plan depends on the policy | Every flagged chat's branches are read once more during the preview |

**Decision:** A chat present on both sides gets one of four kinds from the branch planner (`services/api/src/domain/backup/merge-chat-branches.ts`) — `identical`, `no-op`, `addition`, or `conflict` in a branch, in the chat itself, or both; the analysis counts by it (`backup-merge-analysis.ts`) and the engine classifies by it (`backup-merge-apply.ts`).
- A chat that is not a conflict is never replaced: an `addition` receives its rows under every policy and counts as added.
- A branch only the backup has arrives wherever it forks — re-anchored at the parent's last common message when its own anchor lies in a tail that does not arrive under the chosen policy; unused rerolls arrive on their message with the local selection kept.
- A branch only the current side has stays under `take-backup`, with everything hanging on it; the one case that cannot be kept whole — its fork anchor is a message the backup's version of its parent does not carry — refuses the merge before anything is written (`merge_branch_anchor_lost`, `merge-chat-branch-keep.ts`).
- A backup branch that is merely older is an equal history: no copy under `keep-both`, and no truncation of the longer local history under any policy.
- A difference in the chat itself is decided whole by the policy, separate from its branches: under `keep-current` the chat's own row stays and what the backup adds to it still arrives.
- The preview tells the two scopes apart (`branchConflicts`, `chatWideConflicts`) and shows what the backup adds (`added`), and still asks for one policy.

**Rationale:**
- The end user's convenience: an incoming-only branch joins its chat without a conflict, a local-only branch stays — absence from an archive is not a deletion request — and the merge keeps its own description to the user, that new things are added.
- One derivation: the plan's rule that the preview distinguish branch conflicts from chat-wide ones is honest only when the apply reads the same answer.

**Trade-off:** A merge no longer rolls one chat back to an older state under `take-backup` — a chat whose backup is merely older is not a conflict; the replace mode remains the way.
A longer tail in the backup stays a conflict: the data keeps no record of a deleted message, so nothing can verify a tail as a continuation.
The preview has no asset-file facts and may ask for a chat whose only difference lies in attachment files — the safe direction: the apply then adds without a conflict and nothing is lost.

**Evidence:** `services/api/test/branch-merge-matrix-*.test.ts` (every scenario under every policy, cell by cell), `branch-merge-chat-kinds.test.ts` (the kinds; the preview's agreement with the apply — a chat whose backup is merely older keeps its local tail under `take-backup` beside a replaced character), `branch-merge-keep-branches.test.ts` (the keep and the refusal), `branch-merge-incoming-branches.test.ts` (the arrivals, the re-anchoring), and the client's `restore-backup-block-merge-chips.test.tsx`.

**Revisit trigger:** a provenance record for deleted messages — a tail could then be verified as a continuation; a second root branch per chat.

## AD-040: The Library's Folder Is a Recorded Choice; a Copy Switches at Restart

**Context:** The library lived at one fixed per-user path. The owner wanted it movable — to another disk, to a removable drive, and as a self-contained portable copy — without a user ever losing a library or booting an empty one by surprise (`DATA_DIRECTORY_SWITCH_PLAN`, 2026-12).

| Approach | Description | Problem |
|----------|-------------|---------|
| Move the folder in place | Rename the directory while the app runs | A half-done rename leaves two damaged halves; across volumes a move is a copy anyway |
| Ask for the path at every start | Resolve the library from a setting alone | A missing drive boots an empty library the user never chose |
| **A recorded choice, copied first, switched at restart** | Inspect the target, copy beside it, publish, record the pending choice; the next boot resolves it | Needs a record per channel, an identity stamp and a recovery screen — all built in this plan |

**Decision:** The location is resolved in a fixed order — the `VIBE_TAVERN_DATA_DIR` override, the selection record's active location, the channel default (the installed channels take the per-user location, the ZIP `<programDir>/data`). Every change goes through one preview and a confirmation that carries only the preview's id; the copy writes beside the target and publishes at the end; a move or a connect applies at the next start, the source folder is retained, and the record keeps it as the previous location. The library carries a stamp — a token and the app version that last wrote it — and a return checks that token. A boot that cannot resolve the record refuses into the recovery app instead of creating an empty library. A portable copy is a self-contained package — program, payload manifest, record and a copy of the library — independent of its source from the moment it boots.

**Trade-off:** The switch waits for a restart; a copy costs the library's size in disk space until the retained source is removed by hand.

**Evidence:** `scripts/smoke-windows-zip.ts` and `scripts/smoke-windows-zip-matrix.ts` on the built archive; a run on a real USB flash drive and an upgrade of a real v1.5.1 installation (the plan's execution log, 2026-12-28).

**Revisit trigger:** a second user on one machine sharing one library; a library larger than any single volume.

## AD-041: A Bulk Action's Refusal Answers 200 with a Typed Body

**Context:** The bulk content actions (`BULK_CONTENT_ACTIONS_PLAN`, release 1.5.2) can refuse a whole request before any write: the selection names an entry of another book, the body's book disagrees with the route's, and in later waves a generation run holds the chat or a selection would remove a character's last RP chat.
Every other refusal in the API answers 4xx with an `{ error }` body.
The web client's `unwrapRpc` throws on any non-OK response, and the batch runner treats a rejected request as an ambiguous outcome whose fate must be reread.
The owner kept this decision on 2027-01-01 and asked that it stay recorded as revisitable.

| Approach | Description | Problem |
|----------|-------------|---------|
| 4xx with the typed body | A refusal is an HTTP error | `unwrapRpc` turns it into a thrown error; every host must read and parse the body before reacting to the status, and one that forgets shows a generic "Request failed" instead of the explanation |
| 4xx with `{ error }` like the other routes | Match the house shape | The refusal is not a string: it carries a conflict code and the IDs that stayed unsubmitted, and a string loses what the UI needs |
| **200 with the typed body** | A refusal is an outcome of the action, a sibling of the per-item `failed` rows | The bulk endpoints are an exception to the API's status convention; tools and logs read a refusal as a success |

**Decision:** Both bulk endpoints answer a well-formed request with HTTP 200 and the discriminated body of `bulkContentResponseSchema`: the `done` arm carries one outcome per input ID; the `conflict` arm states that the request performed zero writes and names its code (`scope` or `busy`).
Malformed input stays a 400 from the validator.
The conflict's `detail` is a diagnostic sentence for logs, English and possibly with raw IDs: clients never display it and render the code through locale keys in every shipped locale (EN, RU, zh-CN).
The batch runner's rule follows: only a transport failure or a body outside the schema is ambiguous; a typed conflict stops the run and keeps the unsubmitted IDs for an explicit retry.

**Trade-off:** DevTools, access logs and status-based metrics count a refused bulk request as a success until the body is read.
A status-based generic error handler never fires for it, which is also the guarantee that the explanation reaches the user.

**Evidence:** `services/api/test/lorebook-bulk-actions.test.ts` (the typed scope conflict with zero writes through the real router), `apps/web/src/lib/bulk-content-mutation.test.ts` (a conflict stops the run and reports the unsubmitted chunks; a rejected send is the ambiguous outcome), `apps/web/src/api/unwrap.ts` (any non-OK response throws).

**Revisit trigger:** refusals must be counted or alerted by status-based means; an external API client or published API documentation needs conventional statuses; a shared typed-error helper arrives for other endpoints and makes aligning cheap.

**Cost to switch:** Change the status in each bulk route, add one helper beside `unwrapRpc` that reads and parses a typed body before treating a non-OK response as a failure, use it in every bulk host, and update the status assertions and the runner's header (a non-typed rejection is the ambiguous outcome).
About one small unit while the hosts are few.
