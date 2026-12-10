# Scripts

> **`services/api/src/domain/scripts-engine/script-sandbox.ts`** — the `node:vm` sandbox that runs user-authored JavaScript. **`services/api/src/domain/prompt/prompt-resolver.ts:executeScripts`** — the caller that loads, runs, and persists script state. **`apps/web/src/components/build/editors/script-templates/*.js`** — the shipped template bodies.

---

## Overview

A **script** is a snippet of user-authored JavaScript that runs **once per generated turn**, after lore activation and before prompt assembly. It can mutate the character's `personality` / `scenario` fields, inject extra messages into the prompt, and keep persistent per-chat state. Scripts are the bespoke, code-first counterpart to lorebooks: where a lorebook is a declarative table of keyword→text rules evaluated by an engine, a script is arbitrary code evaluated server-side in `node:vm` with a controlled context surface (see [Confinement posture](#confinement-posture) — not a security boundary).

VT scripts are modeled on **Janitor AI's** scripting API, not SillyTavern's. The lineage is visible in the conventions: snake_case aliases (`last_message`, `message_count`, `inject_message`) mirroring JAI's surface, the `{ code, script }` JSON import shape that `parseScriptImport` accepts, per-character binding, and the `context.chat` / `context.character` shape. SillyTavern has no comparable freeform per-turn JS feature (its closest surfaces — Quick Reply scripts and the slash-command system — are a different model), so there is no ST parity to speak of here. See [Lineage: Janitor AI, not SillyTavern](#lineage-janitor-ai-not-sillytavern).

Scripts sit **between lore activation and prompt assembly** in the layer pipeline:

```
System preset layer        ← always present
Character description      ← always present
Lorebook entries           ← activated this turn, positioned by entry.position
                           ← ── scripts run HERE ──
                           ←   • read context.lore.activeEntries
                           ←   • mutate character.personality / scenario
                           ←   • push context.chat.injectMessage(...) outputs
Chat history               ← script-injection layers land at depth 0 (right before last message)
```

The script step is the only pipeline stage that runs **arbitrary user code**. Everything else (preset, character, lore, persona) is data assembly.

---

## Data Model

### Script (`packages/domain/src/entities.ts`)

| Field | Purpose |
|-------|---------|
| `scopeType` | `global` / `entity` / `chat` — the script's scope. `global` fires everywhere; `entity` means the owners are its `script_links` rows (empty list = bound to nobody, fires nowhere); `chat` is 1:1 via the `chatId` FK (collapsed from two entity scope values 2026-09) |
| `sortOrder` | Execution order within a turn — ascending. The resolver sorts the active set by this before running |
| `enabled` | Master switch. Disabled scripts are never loaded by the resolver |
| `origin` | Immutable provenance: `in_app` for scripts created inside VT, `imported` for external code. Migration 0110 backfilled existing rows as `in_app` |
| `firstEnabledAt` | One-time trust marker for imported scripts. `origin='imported' && firstEnabledAt===null` is untrusted; the first disabled→enabled transition stamps it and later edits/disables never clear it |
| `code` | Raw JavaScript source, run verbatim in `node:vm` |
| `chatId` | Chat-scope FK (1:1 with a chat). The character/persona home-FK columns were dropped by migration 0107 (`LORE_SCRIPT_OWNERS_AS_LINKS`) — every character/persona owner is a plain `script_links` row |
| `extensions` | Free-form JSON bag (`extensions_json` column). Not read by the engine; available for editor metadata |

**M:N link-binding** (one script activating across multiple characters/personas without duplication) lives in the `script_links` junction — since migration 0107 links are the ONLY owner source (see [Scope Resolution](#scope-resolution)).

### `script_links` junction (`packages/db/src/db-schema.ts`)

Mirrors `lorebook_links`. A row `{ scriptId, targetType, targetId }` binds a script to a character or persona — since migration 0107 (`LORE_SCRIPT_OWNERS_AS_LINKS`) a link IS the owner binding (the separate home-scope FK columns were copied into this table and dropped). Composite PK `(scriptId, targetType, targetId)` makes links idempotent. `ON DELETE cascade` on `scriptId` cleans up links when a script is deleted; deleting an OWNER removes only its link rows (`deleteLinksForTarget`) — the script survives for its other owners.

Chat-scoped scripts stay 1:1 via the `chatId` FK — `script_links` supports `character` / `persona` targets only, identical to lorebooks. Linking a script to another chat is semantically meaningless (different conversation).

### Per-chat state (`chats.script_state_json`)

`Record<scriptId, Record<string, unknown>>` serialised as JSON. Each script gets its **own bucket** keyed by id; buckets are isolated — script A cannot read script B's writes via `context.state`. Cross-script communication happens through `context.shared` (turn-scoped, not persisted) and the shared mutable channels `character.personality`/`scenario` and `injectMessage`. Updated after every turn by `prompt-resolver.ts`. This is what makes the HP-tracker, dice-roller cache, and turn-counters survive across turns and server restarts.

---

## Execution Engine

Entry point: `executeScripts(input: ScriptExecutionInput): ScriptExecutionResult` in `services/api/src/domain/scripts-engine/script-sandbox.ts`. **Pure function** — no I/O, no DB. The caller (`prompt-resolver.ts`) loads the scripts, builds the input, persists the returned `updatedScriptState` back to the chat.

### High-level flow

```
executeScripts(input)
  │
  ├─ for each script in input.scripts (ITERATION ORDER = INPUT ORDER, see invariant below)
  │   ├─ init stateBucket from input.scriptState[script.id] (or {})
  │   ├─ build sandbox { context: {...}, Math, JSON, Date, ... allowlist }
  │   ├─ runInNewContext(script.code, sandbox, { timeout: 5000, filename })
  │   │    └─ on throw/syntax/timeout → capture to errors[], CONTINUE to next script
  │   └─ updatedScriptState[script.id] = { ...stateBucket }   ← INSIDE the try block
  │
  ▼
ScriptExecutionResult { character: {personality, scenario}, injectedMessages, updatedScriptState, errors }
```

### The `context` object

The script's only handle on the world. Built per-script from the input. All channels are either read-only (frozen, `Object.defineProperty` getters) or deliberately mutable.

**`context.chat`** — the conversation being generated for.
- `messages` — raw input array (`[{ message, role }]`)
- `lastMessage` — getter; `messages.at(-1)?.message ?? ""` (empty string when no messages)
- `messageCount` — getter; `messages.length`
- `injectMessage(content, role = 'system')` — pushes `{ content, role }` to the output channel. `role` is `'system' | 'user' | 'assistant'`. This is how scripts add prompt content without mutating character fields
- Janitor-AI snake_case aliases (getter-backed, same source): `last_message`, `message_count`, `inject_message`

**`context.character`** — the character being roleplayed. `name` is read-only; `personality` and `scenario` are getter/setter pairs backed by a shared mutable object — assignment propagates to the result.
- `name` — plain property (read-only in effect: assignment mutates a local copy the engine discards)
- `personality` — get/set
- `scenario` — get/set

**`context.lore.activeEntries`** — `Object.freeze`'d array of `Object.freeze`'d `{ title, content, keys }` snapshots of the lore entries that activated this turn. Read-only; mutation silently fails (or throws in strict mode, caught as an error). This is the bridge from the lore engine to scripts.

**`context.state`** — the per-script persistent bucket.
- `get(key, defaultValue?)` — **Map.get-style**: returns `defaultValue` when the key is absent. Without the second argument, returns `undefined` for missing keys. (The `defaultValue` parameter is required for the HP-tracker pattern — see [Engine Invariants](#engine-invariants).)
- `set(key, value)`
- `increment(key, amount = 1)` — adds to an existing number (or 0 if absent), returns the new total

**`context.persona`** — the active persona (`{ name, description }`), `Object.freeze`'d and read-only. Absent (undefined) when no persona is resolved for the chat, so persona-branching scripts can detect the no-persona case. Mirrors the protection on `context.lore`. Exposed so a script can react differently to different `{{user}}` identities.

**`context.shared`** — a turn-scoped key/value bag shared across all scripts in the same turn, NOT persisted across turns (distinct from `context.state`). Same shape as `state`: `get(key, defaultValue?)`, `set(key, value)`, `increment(key, amount = 1)`. Intended for cross-script communication: script A writes `context.shared.set('mood', 'angry')`, script B (running later in the same turn) reads it via `context.shared.get('mood')`. Because the channel is order-dependent, it ships with the drag-reorder UI (`sortOrder` editor in the build panel) so run order is user-controllable. Not a recursion mechanism — no auto-activation happens here, just plain turn-scoped memory.

**Utility context** — pure helpers, all seeded by a deterministic PRNG (see [Engine Invariants](#engine-invariants) §7).
- `random()` — seeded float in `[0, 1)`, reproducing the same sequence when the turn (message count) is the same
- `randomInt(min, max)` — inclusive integer, seeded
- `pick(arr)` — uniform random element, seeded
- `weightedPick(items)` — each item has a `weight` field; weighted random selection, seeded
- Bare `Math.random()` is also available in the sandbox globals for scripts that explicitly want nondeterminism.

### Sandbox globals (allowlist)

The VM context directly exposes only: `Math`, `JSON`, `Date`, `parseInt`, `parseFloat`, `isNaN`, `isFinite`, `Array`, `Object`, `String`, `Number`, `Boolean`, `RegExp`, `Map`, `Set`, `Error`, and a **captured** `console` (`log`/`warn`/`error` push `{ level, args }` entries into a per-script buffer, surfaced in the test panel's Console channel and in the trace's Script Runs accordion). Direct references to host capabilities such as `process`, `Bun`, `fetch`, and `WebSocket` are absent, but the allowlist is not a confinement boundary.

### Confinement posture

`node:vm` is retained as a runtime-isolation and compatibility tool because Bun preserves the engine's synchronous timeout, exception propagation, mutation transfer, console capture, and dynamic-import rejection behavior.

`node:vm` is explicitly not a security or confinement boundary, so scripts must be treated as trusted user-authored code.

Injected host-realm objects expose host constructors: chains such as `Object.constructor("return typeof process")()` and `context.constructor.constructor(...)` can reach a host-realm `Function`, then access `process`, `Bun`, `fetch`, and `WebSocket` even though those globals are absent from direct lookup.

The 5-second VM timeout bounds synchronous CPU execution only; Promise continuations can run after `executeScripts` returns and therefore outside the timeout window.

This posture applies to both `script-sandbox.ts` and `dice-script-sandbox.ts`, which use the same `runInNewContext` API.

Installing and enabling a script is therefore a deliberate act of granting it full access to the VT process; the import-time detector, warnings, and copilot review assist that assessment but guarantee nothing — absence of findings is not a safety claim.

---

## Import Safety

### Provenance and trust

Every script has immutable provenance (`origin`) and imported scripts have a one-time trust marker (`firstEnabledAt`).
Scripts created inside VT, including copilot-created scripts, use `origin='in_app'` and are trusted immediately; migration 0110 gave the same provenance to every pre-existing row.
Every external import path for prompt, dice, and interactive scripts stamps `origin='imported'` and forces `enabled=false`, including the mini-app bundle path that creates its rules script through `createScript`.
An imported script is untrusted while `firstEnabledAt` is null; its first explicit disabled→enabled transition stamps the timestamp exactly once.
Editing, disabling, or re-enabling a trusted script never revokes or restamps trust.
Copies inherit the source provenance but never its trust timestamp, so imported-origin copies start disabled and untrusted; bulk character/persona duplication reports how many previously enabled imported copies were turned off rather than doing so silently.
Acknowledging a one-off test warning permits that request but does not stamp trust — only explicit enable does.

### Detector and warning policy

`packages/domain/src/script-safety.ts` owns the pure `analyzeScriptSource(code, kind)` detector and the single executable `ALLOWED_SCRIPT_GLOBALS` registry for prompt, dice, and interactive sandboxes.
It parses with Acorn, reports stable rule ids and source locations, and treats syntax errors as the editors' responsibility rather than inventing safety findings.
The rule families cover host-reference escape primitives, string-to-code/module loading, out-of-surface globals, masking, and obfuscation; their evidence and intended limits live in `vibe_tavern_plan/reports/SCRIPT_SAFETY_DETECTOR_RESEARCH.md`, while the human-readable surface inventory lives in `vibe_tavern_plan/reference/SCRIPT_ALLOWED_SURFACE_REGISTRY.md`.
Editor linting runs for all origins: `info` findings are inline hints only, while `warning` and `critical` findings are highlighted and can trigger the findings modal on explicit actions for any imported script.
The findings modal is origin-based and cannot be suppressed, so it still appears for trusted imports and when the general warning preference is off; it takes precedence over the plain import warning and can jump to the first finding in the real editor.
A clean untrusted import gets the plain warning on enable or explicit test unless `suppressImportWarnings` is stored server-side; in-app scripts never get either modal.
The detector is a user-assist layer, not a security boundary: static analysis cannot prove code safe or see every dormant/steered behavior, and [AD-024](./decisions.md#ad-024-retain-nodevm-for-compatible-script-execution) still defines `node:vm` as compatibility isolation rather than confinement.

### Execution gates

`apps/web/src/lib/script-execution-guard.ts` is the shared web decision source for trust, execution intent, suppression, and blocking findings.
Automatic discovery in the Playground, experience setup, and chat assignment sends no request for an untrusted import and shows the shared unavailable-until-enabled state instead.
The experience copilot likewise refuses test/simulate tools, skips execution-based proposal validation, and omits rules-contract derivation while the imported script is untrusted.
Explicit enable, validation, Start/Restart, Discover, and Auto-run actions use the shared warning decision; Cancel and Show in code execute nothing, while Confirm consumes the pending action once.
Persisted script tests call `POST /scripts/:scriptId/test`, whose server independently rejects an imported never-enabled script unless `warningAcknowledged: true`; the stateless Playground endpoints have no acknowledgement field and remain client-guarded.
Interactive session start also rejects a selected rules script whose own `enabled` flag is false, regardless of the chat-level experience toggle.
After the first enable, automatic execution returns to normal and clean explicit actions become modal-free, but warning/critical detector findings remain visible and unsilenceable for imported provenance.

---

## Engine Invariants

Pinned by `services/api/test/script-sandbox.test.ts`. These are non-obvious contracts that a refactor could silently break.

### 1. The engine does NOT sort scripts — the caller does

`executeScripts` iterates `input.scripts` **verbatim**. Sorting by `sortOrder` is the caller's responsibility:
- `prompt-resolver.ts` (production): `.sort((a, b) => a.sortOrder - b.sortOrder)` before calling.
- `script-test-service.ts` (test panel): single script, no sort needed.

A future change to sort inside the engine would double-sort in production and change test-panel semantics. Pinned in `executeScripts — execution order`.

### 2. Pre-throw state writes are NOT persisted

`updatedScriptState[id] = { ...stateBucket }` runs **inside** the `try` block, after `runInNewContext` returns. If the script throws, that line is skipped — so `state.set('hp', 50)` calls made before the throw are lost.

Consequence for users: a script that decrements HP then throws does not get its HP change persisted. If state resilience against errors is wanted, the snapshot must move outside the try — but that is a behaviour change, not a fix, and would update the pinned test. See `executeScripts — error handling > a script that errors does NOT persist its pre-error state`.

### 3. `state.get(key, default)` honours the default

The HP-tracker template does `const hp = context.state.get('hp', 100)`. Before the 2026-06-29 fix, the sandbox's `get` took one parameter and the default was silently ignored — `hp` came back `undefined`, `undefined - dmg = NaN`, and the tracker produced `[HP] NaN/100` on first run. Now `get` accepts `(key, defaultValue?)` and returns the default when the key is undefined. Pinned by the REGRESSION test in `script-templates.test.ts — hp.js`.

### 4. Per-script state is isolated (but `context.shared` is shared)

Each script gets its own bucket from `scriptState[script.id]`. Script A's `state.set('x', 1)` is **not** visible to script B's `context.state.get('x')`. The only cross-script channels are `context.shared` (turn-scoped, not persisted), and the shared mutable channels (`character.*`, `injectMessage`). Cross-script coupling through `state` would be a silent contract change. Pinned in `executeScripts — execution order > state written by an earlier script is NOT visible to a later script` and `executeScripts — context.shared > shared does NOT leak into per-script state buckets`.

### 5. Errors do not abort siblings

A throwing/syntax-erroring/timing-out script is captured to `errors[]` and the loop continues to the next script. One bad script cannot break prompt assembly for everyone. Pinned in `executeScripts — error handling`.

### 6. The 5s VM timeout bounds synchronous runaway code

`runInNewContext(..., { timeout: 5000 })` kills synchronous infinite loops. There is no instruction-count limit, and Promise continuations that run after `executeScripts` returns are outside the timeout window. Pinned in `executeScripts — error handling > an infinite loop is killed by the 5s VM timeout`; see [Confinement posture](#confinement-posture) for the boundary limits.

### 7. RNG is seeded per turn (deterministic regeneration)

`context.random()`, `randomInt()`, `pick()`, and `weightedPick()` draw from a mulberry32 PRNG seeded from the message count (turn index). Regenerating the same turn reproduces the same sequence, so dice rolls and random picks do not flake on regen. A different turn (different message count) re-sows. Bare `Math.random()` is still available for scripts that explicitly want nondeterminism. Pinned in `executeScripts — context utilities > seeded RNG reproduces the same sequence` and `a different turn re-sows the RNG`.

---

## Pipeline Integration

The resolver runs scripts **after** `listActiveLoreEntries` and **before** `assemblePrompt`. Three output channels feed the pipeline:

| Script output | Pipeline destination |
|---------------|----------------------|
| `character.personality` (mutated) | `assemblePrompt.character.personality` — replaces the raw DB value for this turn only |
| `character.scenario` (mutated) | `assemblePrompt.character.scenario` — same |
| `injectedMessages[]` | `assemblePrompt.chat.scriptInjections` → becomes `in_chat` layers at `injectionDepth = 0` (right before the last message), `priority = 200 + i`, `sourceType = 'script_injection'` |

Character mutations are **non-persistent** — the DB row is not touched, only the per-turn prompt sees the mutated text. The next turn reads the original `character.personality` again and the script re-mutates it (possibly differently, based on new `messageCount` or state).

`injectedMessages` layers are visible in the prompt trace as `script_injection` source-type badges. See `packages/prompt-pipeline/src/assemble.ts` around the `Script-injected messages` block.

### Trace data

`prompt-assembly-service.ts` builds **one `scriptInjections` trace row per script that ran** (not a single synthetic pipeline row), each carrying the script's own `scriptId`/`scriptName`, run status (`ran`/`errored`), personality/scenario mutations, injected messages, console capture, and error + source line. A run gets a trace row when it produced any observable effect (mutation / injection / console) or errored — no-op runs are omitted. The UI renders these as the **Script Runs** accordion above the regular prompt trace (`TracePayloadView`). Older traces persisted before this change carry a single `'__pipeline'` synthetic row; the UI degrades gracefully (renders it as a generic pipeline entry).

---

## Scope Resolution

`ScriptStore.listAllEnabledForChat(characterId, personaId, chatId)` is the resolver entry point. Since migration 0107 it builds the enabled-script set from links only (plus the two FK-free scopes), then sorts by `sortOrder`:

1. **Global**: `scopeType = 'global'`.
2. **Chat**: the `chatId` FK (1:1, no junction).
3. **Junction-linked** (`script_links`): all scripts M:N-linked to `characterId` or `personaId` — the ONLY owner source; an entity-scoped script with no links is bound to nobody.

`LorebookStore.listAllActiveForChat` uses the same shape (`lorebook-chat-resolution.ts`). The two resolvers stay consistent. (Historical: before 0107 each resolver unioned entity home-FK columns with the junction; migration 0107 copied every home owner into the junction and dropped the columns, collapsing the union into one source.)

Editor tabs (`listByScope`) read links for character/persona scopes too, so a script appears in a character's editor tab iff it activates for that character — no editor/resolver divergence. Chat scope remains FK-only (1:1, no junction).

### Link management

`ScriptStore` exposes `getLinks` / `setLinks` (transactional replace) / `addLink` (idempotent) / `removeLink` / `deleteLinksForTarget` (owner deletion — link rows only, the script survives) / `listScriptsLinkedToTarget` (reverse query for the editor view). The UI binds scripts to targets via `LinkBindingPopover` in both directions: from the character/persona editor (`BoundResourcesField` lists scripts bound to this target) and from the script editor (`ScriptEditor` lists targets this script is bound to). Mirrors the lorebook binding UI.

---

## Persistence

### Database schema (`packages/db/src/db-schema.ts`)

- **`scripts`** — the script rows. Indexed on `chatId`, `scopeType`, and `scriptKind` (the `characterId` / `personaId` home-FK columns were dropped by migration 0107 — owner binding is `script_links` only).
- **`script_links`** — M:N junction (see above). Indexed on `(targetType, targetId)` and `scriptId`.

### Storage: the database row only

A script lives only in its `scripts` row — the `code` column is the single copy of the source, never written to disk.
The storage unification ended the former mirror write (every script used to be re-written as a canonical JSON file under `data/scripts/`): the store no longer writes text files, the `has_file_on_disk` / `content_hash` tracking columns are dropped (SU-7's drop migration), and the retired mirror files were moved untouched to `data/backups/pre-unification-<date>/` by the one-shot file-move pass.
Files stay on the import/export path only: the `{ code, script }` JSON shape is an import format, not storage.

### Per-chat state round-trip

1. `prompt-resolver.executeScripts` reads `chat.scriptState` (typed `Chat.scriptState`, parsed from `script_state_json`).
2. Passes it as `scriptState` to `executeScripts`.
3. `executeScripts` returns `updatedScriptState` (the post-run buckets).
4. Resolver persists via `chat-store.updateScriptState(chatId, state)` — only on a real send/regenerate. Under the assembly's `dryRun` (context preview, sidechat reads, tracker/objective/insight one-shots, summaries — every read-only assembly) the scripts still run and their injections and field changes still shape the assembled text, but the state write is skipped: a read never moves the chat's scripts (SC-4c). Persistence failures are swallowed (the pipeline does not crash on a state-write error).

---

## UI Editor

`apps/web/src/components/build/editors/ScriptEditor.tsx` (`useScriptPanel` hook). Follows the project's progressive-disclosure pattern.

- **List view** — scope-filtered script list with ON/OFF badges and **drag-reorder** (`@dnd-kit/core + sortable + DragOverlay`, mirroring `LoreEntryList`). Desktop drags the whole card; mobile uses a ≡ handle. Reorder persists `sortOrder` per affected script via `updateScript`.
- **Editor panel** — name, description, enabled toggle, delete; the `LinkBindingPopover` for forward binding (script → characters/personas); a `CodeEditor` for the body; a templates row; a test panel.
- **API Reference** — an in-panel collapsible that documents `context.chat.*`, `context.character.*`, `context.state.*`, `context.lore.*`, `context.persona.*`, `context.shared.*`, and the seeded `context.random*` utilities. This is the canonical user-facing API doc; keep it in sync with `script-sandbox.ts` when adding context fields.
- **AI Assistant** — `AiAssistantModal` in `script` mode can generate/replace script code.
- **Test panel** — runs the script against simulated inputs and renders seven output channels: errors, personality output, scenario output, injected messages (with role badges), **console** (captured `log`/`warn`/`error` entries, color-coded), script state (JSON), and **shared state** (the final turn-scoped bucket). The input is a multi-line textarea (one message per line, so `messageCount` is realistic); a collapsible "Advanced" section exposes character name/personality/scenario and persona name/description fields for testing template branches. Independent rendering matters: a script that injects a dice roll or only writes to console but touches no personality field still shows its output, rather than the old "no result" placeholder.
- **Trace Script Runs accordion** — `TracePayloadView` renders a **Script Runs** accordion **above** the regular prompt-trace payload, showing per-script results (ran/errored status, mutations, injected messages, console, error + line) for the last turn. This is where runtime errors surface — a script that throws on every turn no longer produces a silent regression.

### Templates (`script-templates/*.js`)

Nine shipped templates, each a standalone `.js` file imported as text in `script-templates/index.ts` via Bun's native `with { type: "text" }` import attribute (typed as `string` by `bun-types`' attribute-conditioned ambient modules, which need TypeScript ≥ 7.1 — see the `typescript` pin in the root `package.json`). Keys mirror the i18n keys `script_template_<key>` in `apps/web/src/i18n/locales/*.json`. The byte-exactness of that path is pinned by `scripts/build-web-text-imports.test.ts`.

| Key | Purpose |
|------|---------|
| `relationship` | Personality evolves with conversation length (message-count branches) |
| `events` | Keyword-triggered scenario events + a 10th-message milestone |
| `memory` | Remembers hobbies/preferences mentioned ≥ 10 messages ago |
| `lorebook` | Keyword→backstory, with a trust-gated secret at > 15 messages |
| `advanced_lore` | Mini lore-engine: priorities, `notWith`/`requiresAny`/`requiresAll` filters, recursive trigger activation |
| `hp` | Persistent HP with damage/heal; `state.get('hp', 100)` is the canonical use of the default-arg fix |
| `dice` | `/roll dN[+M][ adv|dis]` parser; output via `injectMessage`; per-message cached for stable regen (the cache predates the seeded RNG — the seeded `context.random*` now provides determinism at the engine level, making the per-template cache unnecessary for new scripts) |
| `random` | 5%-chance ambient event each turn |
| `fate_die` | d20 check against fixed outcome bands (`scriptKind: "dice"`); persona or character rolls, result is binding |

Every template is covered by `services/api/test/script-templates.test.ts`, which loads the bodies via `Bun.file()` and runs them through the real sandbox. This is the regression net for the engine invariants (the HP and dice tests are explicitly tagged REGRESSION).

### Built-in assistant skills (`assets/agent-script/skills`)

The script assistant ships with built-in skills: one folder per skill under `services/api/assets/agent-script/skills/`, each a `SKILL.md` manifest (`name` = the folder id, `description` = the catalog line the model picks by) with English prose and fenced examples tagged ```js prompt or ```js dice — the kind tag is mandatory because the two sandboxes have different APIs.
Achievability is enforced by a test, not by review: `services/api/test/builtin-skill-achievability.test.ts` runs every tagged example in its real sandbox (`executeScripts` for prompt examples; `discoverDiceChecks` plus one `executeDiceRoll` sample roll per registered check for dice examples) and rejects `context` members that do not exist for the example's kind, tools the kind does not serve, planned surfaces (`context.host` / `context.net` / `context.memory`), and bad manifests — each rule proven by a failing fixture on a temp root.
A skill text the guard rejects is fixed in the skill, never by loosening the guard.

---

## Lineage: Janitor AI, not SillyTavern

VT scripts trace to **Janitor AI's** scripting model, not SillyTavern. The code is explicit about this: the snake_case aliases in `script-sandbox.ts` are labelled "Janitor aliases" (see the comment above `last_message`), and `parseScriptImport` accepts the `{ code, script }` JSON shape used by JAI exports. The `context` shape (`chat` / `character` / `lore` / `state`) and per-character scoping follow the same convention.

The parity is **loose, not exact**: VT does not replicate JAI's full API surface, and a script written for JAI may need light porting (mainly around which `context.*` fields exist and how state is namespaced per script). It is a borrowed convention, not a compatibility shim.

**SillyTavern is a different parentage.** ST has no freeform per-turn-JS feature equivalent to VT/JAI scripts. Its extension surfaces — Quick Reply scripts (button-triggered), the slash-command system, the iframe `postMessage` API, the `event_types` lifecycle hooks — are a different model: event-driven, browser-iframe-sandboxed, not server-side-per-generation-turn. None of those are implemented in VT, and none were ever a target. VT's **lorebook** system is the ST parity surface (see `lorebooks.md`); VT's **script** system is not, and is not planned to become one.

Where a user expects to run an ST extension script unmodified in VT: it will not work, and there is no plan to make it work — the two systems solve different problems.

---

## References

- **Code**
  - `services/api/src/domain/scripts-engine/script-sandbox.ts` — the engine (`executeScripts`, context builders)
  - `services/api/src/domain/scripts-engine/script-test-service.ts` — `testScript` (test-panel backend) + `parseScriptImport`
  - `services/api/src/domain/prompt/prompt-resolver.ts` — `executeScripts` method: loads scripts, runs, persists state
  - `services/api/src/domain/prompt/prompt-assembly-service.ts` — pipeline integration; script output → `assemblePrompt` + trace
  - `packages/prompt-pipeline/src/assemble.ts` — `scriptInjections` → `in_chat` layers at depth 0
  - `packages/domain/src/entities.ts` — `Script` entity
  - `packages/domain/src/script-safety.ts` — Acorn-backed detector, rule registry, and per-kind allowed surface
  - `packages/db/src/db-schema.ts` — `scripts`, `script_links` tables; `chats.script_state_json`
  - `packages/db/src/stores/script-store.ts` — CRUD + link management + `listAllEnabledForChat` (resolver entry point)
  - `packages/db/src/stores/chat-store.ts` — `updateScriptState` (per-chat state persistence)
  - `services/api/src/api/routes/script.ts` + `adapters/script-adapter.ts` — HTTP routes + adapter
  - `apps/web/src/components/build/editors/ScriptEditor.tsx` — UI (`useScriptPanel`)
  - `apps/web/src/lib/script-execution-guard.ts` — shared automatic/explicit trust and warning decision
  - `apps/web/src/lib/script-safety-lint.ts` — detector findings → localized CodeMirror diagnostics
  - `apps/web/src/components/build/editors/script-templates/` — shipped template bodies + typed registry
  - `apps/web/src/components/shared/LinkBindingPopover.tsx` + `BoundResourcesField.tsx` — binding UI (shared with lorebooks)

- **Tests**
  - `services/api/test/script-sandbox.test.ts` — engine compatibility, confinement-posture, and invariant characterization
  - `services/api/test/script-templates.test.ts` — template coverage (23 tests, 2 REGRESSION)
  - `packages/db/test/script-store.test.ts` — store CRUD + link management + FK∪junction resolution
  - `packages/domain/test/script-safety.test.ts` — legitimate corpus, rule-family fixtures, and allowlist contract
  - `apps/web/src/lib/script-execution-guard.test.ts` — trust × execution-intent matrix

- **Planning repo** (`vibe_tavern_plan/`)
  - `reports/script-link-binding-gap.md` — the M:N link-binding gap analysis + execution log (the `script_links` junction shipped from this report)
  - `reports/SCRIPT_SAFETY_DETECTOR_RESEARCH.md` — detector evidence, masking limits, and severity policy
  - `reference/SCRIPT_ALLOWED_SURFACE_REGISTRY.md` — human-readable prompt/dice/interactive sandbox surface inventory
