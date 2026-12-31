# API Reference

> **`services/api`** — Hono HTTP API. All endpoints return JSON unless noted. Base URL defaults to `http://127.0.0.1:8787`.

---

## Conventions

| Convention | Detail |
|-----------|--------|
| **Auth** | Loopback requests (`127.0.0.1`/`::1`) bypass auth. Remote/LAN/Tailscale `/api/*` requests are fail-closed: if no mobile token is configured they return 401; otherwise they require `Authorization: Bearer <token>` or `?token=<token>`. |
| **Errors** | `{ error: string }` with appropriate HTTP status. `DomainError` kinds map to: 404 (NotFound), 400 (Validation), 409 (Conflict), 502 (Provider), 499 (Cancelled), 401 (Unauthorized), 500 (Internal). |
| **SSE streams** | Generation POSTs and replay GETs return `text/event-stream`; numbered event IDs are run-local cursors. Disconnect detaches the reader, not a detached producer. See the generation event table below. |
| **Snapshots** | Most mutating endpoints return a monolithic snapshot (`SessionSnapshot`) that the frontend ingests atomically via `ingestSnapshot()`. Some endpoints return partial data (e.g., `renameChat` returns `{ chatId, title }`). |
| **Validation** | Request bodies validated via Zod schemas (`@hono/zod-validator`). Invalid requests return 400 with field-level error details. |

---

## Sidebar chat previews

### `POST /api/chats/sidebar-previews`

Returns a bounded, read-only projection of eligible RP chats rather than full histories or an expanded bootstrap payload.
The strict request contains `chatIds` (1–64 unique nonempty IDs) and optional `characterId`; the response is `{ previews: [{ chatId, branchId, messageId, text }] }` and carries `Cache-Control: no-store`.
Missing, foreign, ineligible or unprojectable chats are omitted.
The candidate comes from the chat's resolved branch and selected message variant; pending output, reasoning, tools and attachments are excluded.
Candidates over 4096 code points, unsafe markup or unresolved render context, and messages with an active display regex for their role are omitted; simple paired emphasis is projected as text and normalized excerpts are capped at 160 code points.
The frontend calls this endpoint only when the user has enabled previews and an eligible list is open.

---

## Characters

### `POST /api/characters`

Create a new character.

**Body:** `createCharacterSchema`

```json
{
  "name": "Aria",
  "description": "A fire mage.",
  "firstMessage": "*looks up from her spellbook*",
  "scenario": "{{user}} enters the tower.",
  "personalitySummary": "Bold, curious",
  "mesExample": "<START>\n{{char}}: *casts fireball*",
  "mesExampleMode": "always",
  "mesExampleDepth": 4,
  "alternateGreetings": ["*glares at you*"],
  "postHistoryInstructions": "",
  "creatorNotes": "A character for fantasy RP.",
  "systemPrompt": "",
  "tags": ["fantasy", "mage"]
}
```

**Response:** `SessionSnapshot`

### `PATCH /api/characters/:characterId`

Update character fields.

**Body:** `updateCharacterSchema` (all fields optional)

```json
{
  "name": "Aria the Wise",
  "description": "An ancient fire mage.",
  "avatarAssetId": "asset_abc"
}
```

**Response:** `SessionSnapshot`

### `DELETE /api/characters/:characterId`

Delete a character and all associated data.

**Response:** `204` (empty body).

### `GET /api/characters/:characterId/export`

Export character as a SillyTavern V2/V3 card.

**Response:** JSON — the character card; the PNG with the embedded card is written in the browser (`apps/web/src/lib/png-writer.ts`).

### `PATCH /api/characters/:characterId/archive`

Archive a character (soft delete from active list).

**Response:** `{ characterId: string, status: "archived" }`

### `PATCH /api/characters/:characterId/unarchive`

Restore an archived character.

**Response:** `{ characterId: string, status: "active" }`

### `POST /api/characters/:characterId/duplicate`

Duplicate a character with a new ID.

**Response:** `SessionSnapshot`

### Character versions

Named versions of a character. Each version keeps its own text document in the database (`character_versions.content_json`); activating a version materializes that document onto the live character row in one transaction — no folder snapshots, no file swaps (formerly folder snapshots, VTF Phase 3; ended by the storage unification).

| Endpoint | Body | Response |
|----------|------|----------|
| `GET /api/characters/:characterId/versions` | — | `CharacterVersion[]` |
| `POST /api/characters/:characterId/versions` | `{ title: string }` (`createVersionSchema`) | `CharacterVersion` (201) |
| `POST /api/characters/:characterId/versions/:versionId/activate` | — | `CharacterVersion`. `404` if version not found, `400` if it doesn't belong to the character |
| `PATCH /api/characters/:characterId/versions/:versionId` | `{ title: string }` (`renameVersionSchema`) | `CharacterVersion`. `404` if not found |
| `DELETE /api/characters/:characterId/versions/:versionId` | — | `204`. `409` if deleting the active version, `400` otherwise |

### Character tracker template

The portable tracker setup a character carries (per version, in `extensions.vibe_tavern.tracker_template`; see [scene-tracker.md](scene-tracker.md#character-tracker-template)). Creating an RP chat seeds its trackers from the active version's template in the creating transaction.

| Endpoint | Body | Response |
|----------|------|----------|
| `GET /api/characters/:characterId/tracker-template` | — | `{ template: TrackerTemplate \| null }` |
| `PUT /api/characters/:characterId/tracker-template` | `{ template: TrackerTemplate }` (`updateTrackerTemplateSchema`) | `{ template: TrackerTemplate }` |
| `DELETE /api/characters/:characterId/tracker-template` | — | `204` |

### Character avatar

| Endpoint | Body | Response |
|----------|------|----------|
| `POST /api/characters/:characterId/avatar` | Multipart: `crop` (required File, the thumbnail) + optional `full` (File, uncropped original). Back-compat: a `file` field is accepted as the crop | `{ ... }` avatar metadata. `413` if too large, `415` if unsupported type |
| `GET /api/characters/:characterId/avatar` | — | Thumbnail image binary. `404` if none |
| `GET /api/characters/:characterId/avatar/full` | — | Uncropped original image binary (falls back to the thumbnail if no separate full is stored). `404` if none |
| `POST /api/characters/:characterId/avatar/describe` | — | `{ description }` — runs the vision `describe` pipeline to caption the avatar. Returns `{ description: "" }` if the client aborts (AbortController) |
| `POST /api/characters/:characterId/avatar/from-gallery` | Multipart: `sourceAssetId` (field) + `crop` (File) + `cropJson` (field, crop geometry %). Salvages the current avatar into the gallery before overwriting | `{ ... }` avatar metadata |

### Character media gallery (assets)

Per-character image gallery — the server-owned counterpart to `useGalleryStore`. Gallery images can be described (vision caption) and promoted into the general asset store for chat attachment.

| Endpoint | Body | Response |
|----------|------|----------|
| `GET /api/characters/:characterId/assets` | — | `CharacterAsset[]` (the gallery list) |
| `GET /api/characters/:characterId/assets/:assetRowId` | — | Image binary. `404` if not found |
| `POST /api/characters/:characterId/assets` | Multipart: `file` (File) | `CharacterAsset` (201). `413`/`415` on size/type error |
| `POST /api/characters/:characterId/assets/describe` | `{ assetRowIds?: string[] }` (omit/empty = describe all undescribed) | `{ updated, failed }` — vision-caption batch. Returns `{ updated: [], failed: [] }` if the client aborts mid-batch (partial results already persisted) |
| `PATCH /api/characters/:characterId/assets/:assetRowId` | `{ caption?, description?\|null, includeInPrompt? }` | `CharacterAsset`. `404` if not found |
| `PUT /api/characters/:characterId/assets/reorder` | `{ orderedIds: string[] }` | `204`. `400` if `orderedIds` is not a string array |
| `DELETE /api/characters/:characterId/assets/:assetRowId` | — | `204`. `404` if not found |
| `POST /api/characters/:characterId/assets/:assetRowId/promote-to-attachment` | — | `{ ... }` (201) — copies the gallery image into the general asset store so it can be attached to a chat draft without a client re-upload |

---

## Chats

### `POST /api/chats`

Create a new chat.

**Body:** `createChatSchema`

```json
{ "characterId": "char_1" }
```

If `characterId` omitted, uses the system character.

**Response:** `SessionSnapshot`

### `GET /api/chats/:chatId`

Get full chat state (messages, branches, variants, summaries).

**Response:** `SessionSnapshot`

### `PATCH /api/chats/:chatId/title`

Rename chat.

**Body:** `{ "title": "New Title" }` (`renameChatSchema`)

**Response:** `ChatListResponse` = `{ chats: SessionSnapshot["chats"] }` — only the sidebar label moved, so only the refreshed chats list is returned (not a full snapshot).

### `PATCH /api/chats/:chatId/greeting-index`

Select which alternate greeting to use.

**Body:** `{ "greetingIndex": 2 }`

**Response:** `SessionSnapshot`

### `DELETE /api/chats/:chatId`

Delete a chat and all associated data.

**Response:** `200` with a JSON body — the result of the deletion; not an empty `204`.

### `POST /api/chats/:chatId/clone`

Clone a chat (same character, same branch structure).

**Response:** `SessionSnapshot`

### `POST /api/chats/:chatId/fork`

Fork a chat from a specific message into a new branch.

**Body:** `{ "fromMessageId": "msg_42" }` (optional — defaults to last message)

**Response:** `SessionSnapshot`

### `POST /api/chats/:chatId/clear`

Clear all messages from a chat (keeps the chat itself).

**Response:** `SessionSnapshot`

### `GET /api/chats/:chatId/export.jsonl`

Export chat as JSONL (one JSON object per line, SillyTavern-compatible format).

**Response:** `application/x-ndjson; charset=utf-8` with `Content-Disposition` (ASCII fallback + RFC 5987 UTF-8 filename derived from the requested chat's title) and the JSONL body.

### `GET /api/chats/:chatId/export.txt`

Export the requested chat's active branch as a readable UTF-8 plain-text transcript (selected variants only, speaker labels, blank-line separation, distinct `[System]` label, readable attachment labels, no reasoning/traces/internal IDs).

**Response:** `text/plain; charset=utf-8` with `Content-Disposition` (ASCII fallback + RFC 5987 UTF-8 filename).

### `GET /api/chats/:chatId/export.md`

Export the requested chat's active branch as a readable UTF-8 Markdown transcript (chat title, speaker headings separated by horizontal rules, verbatim Markdown bodies, distinct `[System]` heading, readable attachment labels, no reasoning/traces/internal IDs).

**Response:** `text/markdown; charset=utf-8` with `Content-Disposition` (ASCII fallback + RFC 5987 UTF-8 filename).

### `GET /api/chats/:chatId/traces`

Lazy-load the branch-scoped prompt-trace history for Build Mode's prev/next navigation. This is the endpoint behind `useTraceHistoryStore`; it replaced the `promptTraceHistory` field that used to ship in every snapshot.

**Query:** `messageId` (optional, filter to one message), `branchId` (optional).

**Response:** `PromptTrace[]`.

---

## Messages

### `POST /api/chats/:chatId/messages/stream`

Send a user message and stream the AI response. **Primary generation endpoint.**

**Body:** `sendMessageSchema`

```json
{ "content": "Hello, Aria!" }
```

**Response:** `text/event-stream` (SSE)

Events:
| Event | Payload | Description |
|-------|---------|-------------|
| `generation-context` | `{ runId, chatId, branchId, operation, messageId }` | First numbered event; operation is send/regenerate/continue/generate and messageId is nullable for a fresh reply |
| `user-message-saved` | `{ messageId }` | Committed user-message identity, when a send appends one |
| `generation-metadata` | `{ modelId, presetName }` | Resolved generation identity |
| `text-delta` | `{ delta: string }` | Assistant text chunk |
| `reasoning-delta` | `{ delta: string }` | Thinking/reasoning chunk |
| `tool-call`, `tool-result`, `tool-input-start`, `tool-input-delta` | Tool-specific payload | Co-Author activities/streaming tool input |
| `reasoning-done` | `{ durationMs }` | Reasoning duration |
| `finish` | `{ finishReason, usage?, messageCount?, lorebookOverflows? }` | Result committed; refetch the chat rather than expecting an embedded snapshot |
| `abort` | `{ partialLength }` | Cooperative Stop, after partial persistence |
| `error` | `{ message, category?, code?, partialSaved? }` | Classified provider/bind error; mode-specific media gates may also carry type/attachments |

Both RP and Co-Author POST stream routes start server-owned execution and subscribe to that exact run.
Competing generations return 409 `{ error: string, code: "AGENT_RUN_ACTIVE" }` before opening SSE.
The registry holds its slot through final persistence, not merely until a finish-looking event appears.

### `POST /api/chats/:chatId/messages`

Send a user message and return the generated reply without streaming text deltas.

**Body:** `sendMessageSchema`

```json
{ "content": "Hello, Aria!" }
```

**Response:** `MessageResponse` (messages, latest prompt trace and optional summaries).

### `POST /api/chats/:chatId/messages/:messageId/regenerate/stream`

Regenerate a specific assistant message (streaming).

**Optional body:** `{ model?: string, promptPresetId?: string }` (`regenerateOverrideSchema`); keys affect only this generation, not the chat row.

**Response:** SSE stream (same format as `/messages/stream`)

### `POST /api/chats/:chatId/messages/:messageId/regenerate`

Regenerate a specific assistant message (non-streaming).

**Response:** `MessageResponse`.

### `POST /api/chats/:chatId/messages/:messageId/continue[/stream]`

Continue the selected assistant variant's text as a new variant, without sending that text from the browser.
No body; the native path returns `MessageResponse`, the stream path uses the event format above.

### `POST /api/chats/:chatId/generate-reply/stream`

Generate an assistant continuation without user input (streaming).

**Response:** SSE stream

### `POST /api/chats/:chatId/generate-reply`

Generate continuation without user input (non-streaming).

**Response:** `MessageResponse`.

### `POST /api/chats/:chatId/messages/:messageId/branch`

Create a new branch from a specific message.

**Response:** `SessionSnapshot`

### Chat generation recovery, queue and Co-Author review

| Endpoint | Body/query | Response / behavior |
|---|---|---|
| `GET /api/chats/:chatId/generation` | `after` non-negative safe integer, default `0` | SSE replay after that cursor plus live tail; 204 if no run is retained since server start |
| `POST /api/chats/:chatId/generation/stop` | — | `{ stopped: boolean }`; cooperative and idempotent, partial output persists before EOF |
| `GET /api/chats/:chatId/queue` | — | `ChatGenerationJob[]` in enqueue order |
| `POST /api/chats/:chatId/queue` | `{ messageId, model, promptPresetId: string \| null }` | 201 `ChatGenerationJob`; target must be an assistant in this chat |
| `DELETE /api/chats/:chatId/queue/:jobId` | — | `{ ok: true }`; pending becomes cancelled, running requests Stop, settled jobs are unchanged |
| `POST /api/chats/:chatId/queue/clear` | — | `{ ok: true }`; deletes pending rows only |
| `GET /api/chats/:chatId/coauthor/review` | — | Canonical CA-15 v1 envelope or `null`; Co-Author mode required |
| `PUT /api/chats/:chatId/coauthor/review` | `coauthorReviewEnvelopeSchema` | Validated full replacement envelope |
| `DELETE /api/chats/:chatId/coauthor/review` | — | `{ ok: true }`; clears only this chat's review, never applies it |
| `POST /api/chats/:chatId/coauthor/apply` | `coauthorApplySchema`: `profileMd`, `firstMessage`, `alternateGreetings`, `loreBundle`, `trackerTemplate`, `cardBaseline`, each optional | The card's merged snapshot with `corrections` and, when lore was written, `lore { lorebookIds, entryIds }`; the card is updated first, then the lore. `422` `lore_draft_conflict` when one and the same lore field changed both in the draft and in the saved lore: nothing is applied, `details.conflicts` names each entry or lorebook and its field, `details.cardUpdated` says whether the card had already been updated (AD-037). `422` `card_draft_conflict` when the request carries `cardBaseline` and one and the same card field — a profile field, a greeting slot or the tracker template — changed both in the proposal and on the saved card: nothing is applied, `details.conflicts` names each field (`{ field }`, an alternate greeting with its 1-based `index`); it is read before the lore's refusal (AD-038). `cardBaseline` is what the proposal's tool results carried — the digests of the card's fields at the start of the turn; a request without it is written whole, as before |

`ChatGenerationJob` (`packages/api-contracts/src/chat-generation-job.ts`) has id/chatId/messageId/model, nullable promptPresetId, pending/running/done/failed/cancelled status, epoch-ms enqueuedAt and optional variantIndex/error.
Unset results are omitted, and variantIndex zero is preserved; optional recordId is a UI correlation, not persisted ownership.
Native JSON chat calls reserve the same generation slot while executing but keep their request-signal cancellation behavior; native replay supplies context and settlement rather than invented text deltas.
The first standalone regenerate is not a job; queue execution follows its existing regenerate/profile path and remains pinned to the target message's branch.
Restart fails interrupted running jobs with a retry reason and resumes pending jobs; completed rows are not rerun.

### Unified notifications, run discovery, and per-chat events

| Endpoint | Response |
|---|---|
| `GET /api/events` | Unified versioned (`v: 1`) SSE stream per tab and effective gateway: `ready` (issues opaque `connectionId`), `provider.quota.*`, `agent.run`, `model.oracle`, and watched chat events (`summary.*`, `queue.updated`, `openrouter.quota.updated`) |
| `PUT /api/events/watches` | Replaces the connection's watched chat set (`{ v: 1, connectionId, revision, chatIds }`) and returns `{ v: 1, connectionId, revision, chatIds, summaries: { watermark, active } }`; rejects invalid/duplicate bodies (`400`), revoked tokens (`401`), foreign principals or denied chats (`403`), unknown/closed handles (`404`), and stale revisions (`409`) |
| `GET /api/agent-runs` | Active `{ threadId, owner, kind, title, startedAt }[]`; startedAt is epoch milliseconds |
| `GET /api/agent-runs/events` | Legacy SSE `ready`, then `agent.run` with `{ threadId, owner, kind, title, state }`; state is started/finished/asking/failed/stopped |
| `GET /api/chats/:chatId/events` | Legacy per-chat SSE (subscribe-before-`ready`, serialized writes; strips `chatId`, `attemptId`, `seq`, and `source: "auto"`): ready, summary.started/generated/failed/cancelled, queue.updated, openrouter.quota.updated |

The web client uses `GET /api/events` exclusively through `apps/web/src/lib/notification-stream-client.ts` (one physical `EventSource` per tab and effective gateway, authenticated via `appendTokenQuery` and `apiFetch` for `PUT /api/events/watches`).
Every frame on `GET /api/events` is strictly validated against the `notificationStreamEventSchema` allowlist (`packages/api-contracts/src/notification-stream.ts`).
Connections start with no watched chats, subscribe to all four producers before emitting `ready`, coalesce repeat invalidations (`queue.updated`, `openrouter.quota.updated`, `provider.quota.account-balance-updated`, `model.oracle` status, heartbeat), and disconnect on queue overflow (`128` pending writes) or token revocation so no slow consumer can block another client or producer.
Legacy SSE routes (`GET /api/quota/events`, `GET /api/agent-runs/events`, `GET /api/settings/model-oracle/events`, `GET /api/chats/:chatId/events`) remain mounted for already-open clients during this release.
Chat generations use threadId `chat:<chatId>` and owner `{ kind: "chat", chatId, mode }`; agent-thread owners retain script or chat-branch identities.
The notification channel is not a durable notification inbox or a generation-delta stream.
`queue.updated` triggers canonical queue refetch, including on reconnect/watch acknowledgement.
Summary lifecycle events carry `source` (`"manual"` or `"auto"`), `attemptId`, and monotonic `seq`; `POST /api/chats/:chatId/summaries/generate` returns the same `attemptId` (and `GET` includes optional `attemptId`), so clients settle each attempt once across whichever response arrives first and detect gaps against the watch snapshot's `watermark`.
`openrouter.quota.updated` is a local read-model invalidation on recorded dispatch or settlement, not a charge or a provider poll.

### `GET /api/chats/:chatId/quota`

Read the local OpenRouter request journal for this chat; this route makes no upstream request.
**Query:** optional `branchId` in `chatOpenRouterQuotaQuerySchema`; defaults to the active branch and must belong to this chat.
**Response:** `chatOpenRouterQuotaRecordSchema`.

- `totals` adds recorded charges across the chat's branches; `byPurpose.chat` and `byPurpose.warm` separate foreground requests from warming.
- USD amounts are canonical decimal strings; the sum contains only known charges, and `unknownCount` counts the rest.
- `lastReply` is the latest foreground dispatch in the selected branch with reply evidence, not the current provider selection or a warm attempt.
- `provider`, `serviceTier` and `endpointTag` describe reported response metadata; absence stays `null` and a request's outbound pin is not a reported tag.
- `cacheEstimate`, when present, gives an approximate `warmUntil` and its provenance; it is not an upstream expiry guarantee.
- A positive cached-token count alone does not establish a deadline; an unknown estimate is omitted and cannot drive an alert.
- `cacheWindow`, when present, is the learned estimate for a route with no provider expiry: a useful lifetime pooled from comparable local observations on this route, anchored to the completion of the branch's latest request when that request reported a cache hit (`lastHitCompletedAt` is null when it did not).
- The learned window is an approximation — never an upstream expiry and never an alert's source; the expiry advisory reads `cacheEstimate` alone.
- `collecting` says the learned estimate promises nothing yet: the observations are still too sparse to support a window, or no comparable pair has landed on the route at all — the branch then shows the collecting state with a count of zero; the learned figure is computed only where no evidence-backed `cacheEstimate` is shown, so the two never appear together.
- Credential revisions and cached-prefix identities stay server-side; rotating the originating key or deleting its profile retires the estimate and the learned window without erasing charges.
- Optional `manualWarm` is a local active-branch projection: `ready`, `busy`, `pending`, or `unavailable` with its `reason` — `non-rp-chat`, `no-profile` or `unsupported-profile`: what the scope read knows without assembling anything.
- After a one-shot action settles, `ready.lastResult` reports `hit`, `miss`, `provider-error` (with the provider's own `status` and `message`), `cancelled`, `unknown`, or `not-sent`, a canonical `costUsd` or `null`, and `cachedTokens` or `null`; only a compatible, settled provider receipt proves a hit or miss.
  A `not-sent` result may carry `notSentReason` — `image-not-described`, `voice-not-transcribed`, `unsupported-request`: the warm runs no describe or transcribe step, and a request that cannot be repeated exactly is not sent.

### `POST /api/chats/:chatId/warming-lease`

Renew the browser's short, authenticated visibility lease for the active RP chat; this does not request warming or an upstream lookup.
**Body:** strict `chatOpenRouterWarmingLeaseSchema`, with `clientId`, `branchId`, `profileId`, `model`, `route`, `visible`, and epoch-millisecond `issuedAt` and `expiresAt`; it contains no prompt or provider credentials.
**Response:** `{ ok: true }` on acceptance; malformed, replayed, expired or out-of-scope leases are rejected.

A live lease matches the chat's active branch and the active OpenRouter API-key profile, its default model, exact saved route, and saved warming opt-in.
Expiry must be in the future and at most 30 seconds from issuance; issuance must be less than 30 seconds old and not in the future.
The web client renews every 20 seconds while eligible and visible, rechecking the scope before posting.
Chat and Sidechat are the same open RP chat for this purpose; hiding the document or leaving the view stops renewal and lets this lease expire.
Separate tabs have separate client IDs; an accepted lease never makes an unproven route eligible to dispatch.

### `POST /api/chats/:chatId/warming-once`

Claim one paid request with the active branch's current prompt and the answer limited to one token, using the existing app/mobile authorization.
**Body:** strict `chatOpenRouterManualWarmIntentSchema`, containing `actionId`, `requestId`, `branchId`, `profileId`, `model`, and `route` from Quota's current `manualWarm.intent`.
For this action, `requestId` names the state the action was offered for — `null` for an empty branch, otherwise the id of the branch's last message at the offer — never a message to replay; `route` is the model's saved route tag, and the empty string names OpenRouter Auto.
**Response:** HTTP 202 `{ actionId, deadlineMs }` (`chatOpenRouterManualWarmStartSchema`) on claim — `deadlineMs` is the number of milliseconds the server waits before it frees the action by itself, the same constant its manual deadline is armed with, so the client arms its backstop cancel from the wire instead of a copied number; not a provider receipt; malformed requests are rejected and consumed or stale actions cannot be re-submitted.

The server rechecks the profile shape, current prompt authority, and the fresh binding — branch, last message, its selected variant, and the history stamp — before sending; on a pinned route it also rechecks the exact pin against the verified local route catalogue, and under Auto it consults no catalogue; it owns the bounded attempt and settlement independently of the HTTP connection.
The request is what the generation sends from the chat, attachments included; the warm runs no describe or transcribe step, and a request that cannot be repeated exactly is not sent, with its cause on the result.
On a pinned route it goes to the pinned endpoint and tier with the cache markers; under Auto it carries no provider restriction, no service tier and no markers, as the ordinary Auto request does.
The manual warm carries no money test: its admission is authority and wire shape alone, and OpenRouter's own error answers insufficient funds.
No previous provider receipt, auto opt-in, visibility lease or remaining automatic allowance is needed; there is no fallback, automatic retry or persistence of the prepared prompt.
Read progress and result through chat Quota: local `openrouter.quota.updated` invalidations refresh the projection, and a new connection can read existing state without starting another request.
The provider receipt contributes to `byPurpose.warm`; this action never replaces `lastReply` or establishes a cache-expiry estimate.

### `POST /api/chats/:chatId/warming-once/stop`

End the chat's pending one-shot warm at the user's request.
**Body:** strict `chatOpenRouterManualWarmIntentSchema`, the same intent Quota's `manualWarm` offered and the start route claimed.
**Response:** HTTP 202 `{ actionId, outcome }` (`chatOpenRouterManualWarmStopSchema`) on cancel, with `outcome` `not-sent` (ended before dispatch, no charge) or `cancelled` (dispatched, transport aborted); malformed requests are rejected and HTTP 409 answers a cancel that matches no pending action, leaving every running action untouched.

A charge the provider still reports after a `cancelled` dispatch stays in the ledger under the original request and branch and is shown on no action.
The pending action frees at once in both cases and its entry rotates its action id, so the result is read back through chat Quota and the next click is accepted while the transport may still be settling.
The 600 s deadline stays as the backstop for when nobody clicks, ending an uncancelled dispatched request as `unknown`.

### `POST /api/chats/:chatId/messages/:messageId/variants/:variantIndex/select`

Switch the active variant (swipe) for a message.

**Response:** `SessionSnapshot`

### `DELETE /api/chats/:chatId/messages/:messageId/variants/:variantIndex`

Delete a specific variant (swipe). Must not be the last variant.

**Response:** `SessionSnapshot`

### `PATCH /api/chats/:chatId/messages/:messageId`

Edit message content.

**Body:** `editMessageSchema`

```json
{ "content": "Edited message text." }
```

**Response:** `SessionSnapshot`

### `DELETE /api/chats/:chatId/messages/:messageId`

Delete a message.

**Response:** `SessionSnapshot`

### `POST /api/chats/:chatId/messages/:messageId/attachments/:attachmentId/regenerate-description`

Force-re-describe a single image/video attachment, ignoring any existing description (even a hand-edited one). Uses the exact shared description provider and model from Settings → Images, or the effective profile's legacy `visionModel` if the global setting is unset, with the `vision_describe` prompt. Manual only still allows this explicit action.

**Preconditions:** the attachment must be `image` or `video`, and the configured description target must resolve.

**Errors:**
- `400` — attachment is not an image/video, or no description target is available.
- `404` — attachment not found.

**Response:** `{ description: string }` — the new description, also persisted to the message's attachments JSON. Reasoning (`<think>…`) is stripped before persistence.

> Exposed for the lightbox "regenerate" button. The auto-describe cache (skip-if-described) is non-destructive; this endpoint is the only way to re-describe or add a description out-of-band. See [Vision and Attachment Pipeline](./backend.md#vision-and-attachment-pipeline).

### `PATCH /api/chats/:chatId/messages/:messageId/attachments/:attachmentId/description`

Edit a single attachment's description in place (e.g. the user hand-edits the caption in the lightbox).

**Body:** `{ "description": string }`

**Response:** the updated attachment. Persisted to the message's attachments JSON.

### `DELETE /api/chats/:chatId/messages/:messageId/attachments/:attachmentId`

Remove an attachment from a message.

**Response:** `204`.

### `PATCH /api/chats/:chatId/messages/:messageId/attachments/:attachmentId/include-in-prompt`

Toggle an attachment's prompt visibility. Body: `{ "includeInPrompt": boolean }`.

Semantics (one filter — `filterPromptVisibleAttachments` in `@vibe-tavern/domain`): ordinary uploads are included when the flag is absent or `true`, excluded on explicit `false`; image-gen slots are opt-in — absent or `false` means OFF, and enabling requires a description or generation prompt.

**Response:** the updated attachment.

### `PATCH /api/chats/:chatId/messages/:messageId/attachments/:attachmentId/prompt`

Edit the generation prompt of a generated image slot (image-gen provenance only — not text-file attachments).

**Body:** `{ "prompt": string }` (non-empty).

**Errors:** `400` — the attachment is not a generated-image slot, or the prompt is empty.

**Response:** `{ ok: true }`.

### `POST /api/chats/:chatId/messages/:messageId/attachments/:attachmentId/summarize`

Summarize a text-file attachment with the active profile's default model (one-shot `attachment-summarize.md` system prompt; the file's full text is read from the asset store server-side). The summary replaces `description` and is costed into `summaryTokenCount`; the prompt then prefers the summary over the full text.

**Errors:**
- `400` — `attachment_not_text` (only text files), or `attachment_summary_empty` (the model returned an empty summary).
- `404` — attachment not found, or `attachment_asset_missing` (the stored asset is gone).

**Response:** the updated attachment (`description` = summary, `summaryTokenCount` set). Honors `AbortSignal` between steps.

### `POST /api/chats/:chatId/messages/:messageId/attachments/:attachmentId/clear-summary`

Drop a text file's summary and restore the full text as the prompt representation. Only text files (`attachment_not_text` otherwise).

**Response:** the updated attachment (`description` = `null`, `summaryTokenCount` cleared).

---

## Branches

### `POST /api/chats/:chatId/branches/:branchId/activate`

Switch to a different branch.

**Response:** `SessionSnapshot`

### `DELETE /api/chats/:chatId/branches/:branchId`

Delete a branch and all its messages.

**Response:** `SessionSnapshot`

### `PATCH /api/chats/:chatId/branches/:branchId`

Rename a branch.

**Body:** `{ label: string }`

**Response:** `SessionSnapshot`

---

## Summaries & Memory

### `GET /api/chats/:chatId/summaries`

List all chat summaries.

**Response:** `SessionSnapshot` (summaries included)

### `POST /api/chats/:chatId/summaries`

Create a manual summary.

**Body:** `createChatSummarySchema`

```json
{
  "label": "Early adventure",
  "content": "The party met at the tavern...",
  "summarizedFrom": 1,
  "summarizedTo": 40,
  "includeInContext": true,
  "excludeSummarized": true,
  "source": "manual"
}
```

**Response:** `SessionSnapshot`

### `PATCH /api/chats/:chatId/summaries/:summaryId`

Update a summary.

**Body:** `updateChatSummarySchema` (all fields optional)

**Response:** `SessionSnapshot`

### `DELETE /api/chats/:chatId/summaries/:summaryId`

Delete a summary.

**Response:** `SessionSnapshot`

### `POST /api/chats/:chatId/summaries/budget`

Estimate the input needed by a manual summary before compaction, without a provider request, token-cache persistence, or memory, trace, and lore writes.

**Body:** `estimateChatSummaryBudgetSchema` — the branch ID, provider/model, inclusive range, optional prior-summary controls, and positive input cap.
The output limit is not an input to this estimate.

**Response:** `{ branchId, inputTokens, contextBudget }`.
The branch must belong to the chat; this is independent of ordinary roleplay context preview.

### `POST /api/chats/:chatId/summaries/generate`

Generate a summary using AI.

**Body:** `generateChatSummarySchema`

```json
{
  "providerProfileId": "provider_1",
  "model": "gpt-4o-mini",
  "summarizedFrom": 1,
  "summarizedTo": 40
}
```

**Response:** `{ summary, chatSummary, snapshot: SummaryResponse }` after the server-owned manual run settles.
Closing the request does not stop the run; a second manual run in that chat returns 409 `AGENT_RUN_ACTIVE` independently of reply generation.

| Endpoint | Response |
|---|---|
| `GET /api/chats/:chatId/summaries/generate` | `{ from, to, label, startedAt }` for the running manual summary, otherwise `null` |
| `POST /api/chats/:chatId/summaries/generate/stop` | `{ stopped: boolean }`; cancellation saves no late result |

### `PATCH /api/chats/:chatId/memory-settings`

Update memory/summary configuration.

**Body:** `updateMemorySettingsSchema`

```json
{
  "messageHistoryLimit": 100,
  "autoSummaryConfig": {
    "enabled": true,
    "everyN": 20,
    "excludeSummarized": true
  }
}
```

**Response:** `SessionSnapshot`

### `POST /api/chats/:chatId/insights/completion-refresh`

Join the current forward-state insight jobs (Objective and, when Scene-aware, the exact Scene target) without cancelling the shared jobs if this request is aborted. The target must still be owned by the path chat and requested branch — and, when `variantId` is present, the assistant variant must still exist — both before and after the join. This is the **single** completion transport: there is no second completion endpoint and no SSE channel for insight delivery.

**Body:** `insightsCompletionRefreshSchema`

```json
{
  "target": {
    "branchId": "branch_1",
    "messageId": "msg_42",
    "variantId": "var_7"
  }
}
```

`variantId` is optional: present → Scene-aware exact-variant join + scoped `message` patch returned; absent → backward-compatible Objective-only refresh. The two waits are composed through a `Promise.all` where each is individually failure-contained (one auxiliary failure never blocks the other or the main response).

**Response:** `InsightsCompletionPatchResponse` — echoes the immutable `{ chatId, branchId, messageId, variantId? }` target and returns only the matching scoped patch: `patch.objectiveState` (when Objective completed) and `patch.message` (the refreshed variant-bearing message, when the Scene target completed). It never returns a whole `SessionSnapshot`. The frontend applies it only while the request remains the latest target for that chat and the echoed message/variant still belongs to the active chat/branch.

## Scene Tracker (insights)

Scene state is owned by the **immutable assistant variant** (`{ chatId, branchId, messageId, variantId }`), never by message index. All Scene targets are trimmed-ownership objects; a wrong/stale target is rejected.

### `POST /api/chats/:chatId/insights/scene/generate`

Generate **or** Update the Scene record for a target variant. One route serves both the missing-record Generate and the existing-record Update: the service overwrites only on success, so failure/parse-error/cancel never erases a valid record. Generation is strict schema-validated JSON output (the prompt's `promptFormat` controls only main-model serialization, never model free-text parsing). Returns a scoped message patch (the refreshed variant-bearing message), not a whole snapshot.

### `POST /api/chats/:chatId/insights/scene/preview`

Trial-run the full generate pipeline for a target **without persisting** — returns the candidate record for UI preview. It is non-committing and cancellable.

### `POST /api/chats/:chatId/insights/scene/edit`

Manually edit a target variant's scene state against the current DSL (`{ target, sceneState }`); the service validates strictly (schema paths, reserved segments, ranges, bounds, limits, ownership/config revision) before atomic persistence. Returns a scoped message patch.

### `DELETE /api/chats/:chatId/insights/scene`

Delete the target variant's Scene record (`{ target }` in the body). Clears the canonical column; the cache follows.

### `POST /api/chats/:chatId/insights/scene/cancel`

Explicitly cancel an in-flight generation for a target (`{ target }`). Reaches the target coordinator and **never persists** a partial/cancelled result.

### `GET /api/chats/:chatId/insights/scene/status`

Server-authoritative target status (in-flight vs settled, current record freshness). Used for reload/multi-tab hydration and edit preflight — the frontend `scene-generation-store` is only a UX hint; this endpoint is the source of truth.

### `GET /api/chats/:chatId/insights/scene/config`

Read the chat's `SceneTrackerConfig` (DSL schema, auto-mode, context/injection windows, generation/inject prompts, provider profile + model, schemaHash + revision).

### `POST /api/chats/:chatId/insights/scene/backfill/start`

Start a durable history backfill run. **Body:** `{ mode?: "fill-missing" | "rebuild" }` (default `fill-missing`). Returns the typed `SceneBackfillStatusResponse`. The run is fire-and-forget server-side and **never blocks ordinary chat**.

### `POST /api/chats/:chatId/insights/scene/backfill/:runId/status`

Poll a run's typed status (`{ runId, status, total, processed, current, errors, summary, cancelRequested }`). Used by the client for progress + reload reattach; a stale `running` row resumes the unprocessed tail after a server restart.

### `POST /api/chats/:chatId/insights/scene/backfill/:runId/cancel`

Request cancellation of a run (`cancelRequested`); the active item is not force-persisted. Returns the updated status.

### `POST /api/chats/:chatId/insights/scene/backfill/:runId/retry`

Retry a run, reprocessing **only** failed + unprocessed items (succeeded items are never regenerated). Returns the updated (running) status.

### `POST /api/chats/:chatId/insights/apply-character-template`

«Взять из персонажа» — replace this chat's Scene-tracker config and Objective state with the active character version's template, in one transaction (the config and Objective state can never land out of sync; dice and mini-apps are untouched). RP chats only — other modes get a typed `422` `not_an_rp_chat`. Returns the config-patch snapshot.

### `POST /api/chats/:chatId/insights/save-as-character-template`

«Сохранить как заготовку персонажа» — capture this chat's current tracker setup as its character's template (overwriting an existing one); the chat itself is not modified. A chat with no tracker setup gets a typed `422` `empty_tracker_setup`. Returns `{ template: TrackerTemplate }`.

### `POST /api/chats/:chatId/summary`

Summarize chat messages using AI (legacy endpoint).

**Body:** `{ "providerProfileId": "provider_1", "model": "gpt-4o-mini", "maxMessages": 50 }`

**Response:** `{ "summary": "..." }`

### `PUT /api/chats/:chatId/summary`

Save or replace the chat summary text.

**Body:** `{ "summary": "Summary text..." }`

**Response:** `SessionSnapshot`

### `POST /api/chats/:chatId/set-persona`

Change the active persona for this chat.

**Body:** `{ "personaId": "pers_2" }`

**Response:** `SessionSnapshot`

### `POST /api/chats/:chatId/set-prompt-preset`

Change the active prompt preset for this chat.

**Body:** `{ "promptPresetId": "prompt_preset_2" }`

**Response:** `SessionSnapshot`

---

## Prompt Traces

### `GET /api/prompt-traces/:traceId/export`

Export a prompt trace as JSON (shows all layers, token counts, the final request messages, and the captured provider response for each model step). Non-streaming responses include the raw HTTP body when exposed by the provider; streaming responses include raw provider chunks. Diagnostic response headers such as rate-limit and request IDs are retained, while recognized credential-bearing headers are removed.

**Response:** JSON prompt trace object.

---

## Lorebooks

### `GET /api/lorebooks`

List lorebooks in a scope.

**Query:** `scopeType` (default `entity`) + `ownerId` (the character/persona/chat ID — an entity book's typed FK says which kind of owner).

### `GET /api/lorebooks/all`

List **all** lorebooks across every scope (used by the global lorebook manager).

### `GET /api/lorebooks/participating`

«Текущие»: lorebooks participating in a chat — the prompt pipeline's own binding rules (character/persona/chat bindings + links), attached-list semantics: disabled character/persona/chat books are included (the toggle is how the author turns them on); disabled global-pool-only books are excluded. 404 for an unknown chat.

**Query:** `chatId` (required)

### `POST /api/lorebooks`

Create a lorebook.

**Body:** `createLorebookSchema`

```json
{
  "name": "World Lore",
  "scopeType": "entity",
  "links": [{ "targetType": "character", "targetId": "char_1" }],
  "tokenBudget": 2048,
  "recursiveScanning": false
}
```

`links` is the explicit owner list (empty/omitted = unbound — no owner is derived from context).

### `PATCH /api/lorebooks/:lorebookId`

Update lorebook metadata.

**Body:** `updateLorebookMetaSchema` (all fields optional)

### `DELETE /api/lorebooks/:lorebookId`

Delete a lorebook and all its entries.

### `POST /api/lorebooks/:lorebookId/test-activation`

Test which entries would activate against sample text.

**Body:** `{ "text": "The dragon approaches the castle." }`

**Response:** Array of activated entry IDs and details.

### `GET /api/lorebooks/:lorebookId/entries`

List all entries in a lorebook.

### `POST /api/lorebooks/:lorebookId/entries`

Create a lore entry.

### `PATCH /api/lorebooks/:lorebookId/entries/reorder`

Reorder multiple entries at once (positional `sortOrder`, preserving file order on import).

**Body:** `{ updates: Array<{ entryId, order }> }` (`reorderLoreEntriesSchema`)

**Response:** the reordered entries.

Create a lore entry.

**Body:** `createLoreEntrySchema`

```json
{
  "title": "The Dragon",
  "content": "A red dragon lives in the mountain.",
  "keys": ["dragon", "mountain"],
  "secondaryKeys": ["fire"],
  "logic": "and_any",
  "position": "after_char",
  "priority": 10,
  "constant": false,
  "probability": 100,
  "role": "system",
  "groupName": "creatures"
}
```

### `PATCH /api/lorebooks/:lorebookId/entries/:entryId`

Update a lore entry.

**Body:** `updateLoreEntrySchema` (all fields optional)

### `DELETE /api/lorebooks/:lorebookId/entries/:entryId`

Delete a lore entry.

### `POST /api/lorebooks/:lorebookId/import`

Import a lorebook from SillyTavern format.

**Body:** `importLorebookSchema`

```json
{
  "name": "Imported Lorebook",
  "scopeType": "entity",
  "characterId": "char_1",
  "entries": [
    { "keys": ["castle"], "content": "An ancient fortress.", "position": "before_char" }
  ]
}
```

### `GET /api/lorebooks/:lorebookId/links`

Get all character/persona links for a lorebook.

**Response:** Array of `{ lorebookId, targetType, targetId }`

### `PUT /api/lorebooks/:lorebookId/links`

Replace all links for a lorebook.

**Body:** `setLorebookLinksSchema`

```json
{
  "links": [
    { "targetType": "character", "targetId": "char_1" },
    { "targetType": "persona", "targetId": "pers_2" }
  ]
}
```

### `POST /api/lorebooks/:lorebookId/duplicate`

Deep-copy a lorebook with all entries and links.

**Body:** `duplicateLorebookSchema` (all fields optional)

```json
{
  "name": "Copy of Lorebook",
  "scopeType": "entity",
  "characterId": "char_2"
}
```

**Response:** `{ lorebook, links }`

### `GET /api/lorebooks/:lorebookId/export`

Export a lorebook as SillyTavern-compatible JSON.

**Response:** JSON with `Content-Disposition: attachment` header. Format matches ST's `entries` structure (numeric keys, ST field names).

---

## Personas

### `GET /api/personas`

List all personas.

### `POST /api/personas`

Create a persona.

**Body:** `createPersonaSchema`

```json
{
  "name": "Olya",
  "description": "A careful archivist.",
  "pronouns": "she/her",
  "defaultForNewChats": true
}
```

### `PATCH /api/personas/:personaId`

Update a persona.

**Body:** `updatePersonaSchema` (all fields optional)

### `DELETE /api/personas/:personaId`

Delete a persona.

### `POST /api/personas/:personaId/set-default`

Mark a persona as the default for new chats (`defaultForNewChats`). Mutually exclusive — unsets the previous default.

**Response:** `204`.

### Persona avatar

Mirrors the [character avatar](#character-avatar) surface:

| Endpoint | Body | Response |
|----------|------|----------|
| `POST /api/personas/:personaId/avatar` | Multipart: `crop` (File) + optional `full` (File); `file` accepted as crop for back-compat | avatar metadata |
| `GET /api/personas/:personaId/avatar` | — | Thumbnail image binary. `404` if none |
| `GET /api/personas/:personaId/avatar/full` | — | Uncropped original (falls back to thumbnail). `404` if none |
| `POST /api/personas/:personaId/avatar/describe` | — | `{ description }` — vision-caption the persona avatar |

### `POST /api/personas/:personaId/duplicate`

Duplicate a persona.

---

## Providers

### `GET /api/providers`

List all provider profiles.

### `GET /api/providers/:providerId`

Get a single provider profile.

### `POST /api/providers`

Create a provider profile.

**Body:** `saveProviderDraftSchema`

```json
{
  "name": "OpenAI",
  "providerPreset": "openai",
  "endpoint": "https://api.openai.com/v1",
  "apiKey": "sk-...",
  "defaultModel": "gpt-4o-mini",
  "contextBudget": 128000,
  "maxTokens": 2048,
  "temperature": 0.8,
  "topP": 0.95,
  "stopSequences": ["\nUser:", "<|im_end|>"],
  "logitBias": [
    { "tokenId": 1234, "bias": -100, "text": "foo", "sourceText": "foo", "model": "gpt-4o-mini" }
  ],
  "customSamplers": true,
  "streamResponse": true
}
```

Sampler notes:

- `stopSequences` are always forwarded when non-empty.
- Advanced sampler fields are only forwarded when `customSamplers` is enabled; basic fields such as `temperature`, `maxTokens`, stop sequences, and seed can still be sent without custom samplers.
- `logitBias` is fail-closed and model-aware. The API only forwards entries whose `model` matches the current `defaultModel`, and only when the provider/model pair has known support via `resolveLogitBiasSupport()`.

### `PATCH /api/providers/:providerId`

Update a provider profile.

**Body:** `updateProviderProfileSchema` (all fields optional)

### `DELETE /api/providers/:providerId`

Delete a provider profile.

### `POST /api/providers/:providerId/activate`

Set this provider as the active profile.

### `POST /api/providers/test`

Test connection with draft settings (no saved profile needed).

**Body:** `testProviderDraftSchema`

```json
{
  "endpoint": "https://api.openai.com/v1",
  "apiKey": "sk-...",
  "providerType": "openai_compat"
}
```

**Response:** `{ success: boolean, models?: string[], error?: string }`

### `POST /api/providers/:providerId/test`

Test connection for a saved profile.

### `POST /api/providers/test-chat`

Send a test message using draft settings.

**Body:** `testChatSchema`

```json
{
  "baseUrl": "https://api.openai.com/v1",
  "apiKey": "sk-...",
  "model": "gpt-4o"
}
```

### `POST /api/providers/:providerId/test-chat`

Send a test message using a saved profile.

**Body:** `testChatProfileSchema`

```json
{ "model": "gpt-4o" }
```

### `POST /api/providers/fetch-models`

Fetch available models from a provider endpoint.

**Body:** `fetchModelsSchema`

```json
{
  "baseUrl": "https://api.openai.com/v1",
  "apiKey": "sk-...",
  "providerType": "openai_compat"
}
```

**Response:** `{ models: Array<{ id: string, name?: string }> }`

### `POST /api/providers/:providerId/models`

Refresh cached model list for a saved provider.

### `GET /api/providers/:providerId/model-favorites`

Get favorite models for a provider.

### `POST /api/providers/:providerId/model-favorites`

Add a model to favorites.

**Body:** `{ "modelId": "gpt-4o", "label": "GPT-4o", "contextLength": 128000 }`

### `DELETE /api/providers/:providerId/model-favorites`

Remove a model from favorites.

**Body:** `{ "modelId": "gpt-4o" }`

### Per-model settings overlay (binding)

`bindPerModel` lets a provider store a per-model settings overlay — a partial sampler config that applies only when that specific model is selected (e.g. a lower temperature for a reasoning model). The overlay is keyed by `modelId`.

| Endpoint | Body | Response |
|----------|------|----------|
| `GET /api/providers/:providerId/model-settings` | — | `ProviderModelSettingsRecord[]` |
| `GET /api/providers/:providerId/model-settings/:modelId` | — | `ProviderModelSettingsRecord \| null` |
| `PUT /api/providers/:providerId/model-settings/:modelId` | `modelSettingsOverlaySchema` (partial sampler fields) | `ProviderModelSettingsRecord` (upsert) |
| `DELETE /api/providers/:providerId/model-settings/:modelId` | — | `{ ok: true }` |

### OpenRouter route preferences and Quota

See the [OpenRouter user guide](../guides/openrouter-tiers.md) for the settings and chat surfaces.

On an official OpenRouter Chat Completions profile, `openRouterModelPreferences` in provider records holds per-model route and cache choices independently of `bindPerModel`.
A missing or `null` `routeTag` means Auto; a non-null tag is a request preference, never a response observation.
The server verifies the exact pin for the invoked model against a current endpoint lookup and fails closed on stale, ambiguous, or incompatible evidence; it does not add a fallback route.
Auto requests are not rewritten to adopt a pin or an explicit cache marker.

| Endpoint | Contract |
|----------|----------|
| `POST /api/providers/openrouter-endpoints` | `openRouterEndpointsLookupSchema`: saved profile ID + model ID, or draft proxy policy + model ID. Looks up the fixed OpenRouter endpoint catalogue without a provider key. Returns `openRouterEndpointsStatusSchema` with lookup status, endpoint prices per token, and projected cache policy. Last-good rows may remain on error; they do not authorize a pin. |
| `PATCH /api/providers/:providerId/openrouter-warming` | Strict `openRouterWarmingIntentSchema`: `{ model, warmingEnabled }`. Returns the saved provider record. Enabling requires a saved exact route and a valid time limit; the optional spend and attempt caps can independently be `null`. OFF invalidates that model's live automatic warming scope immediately without discarding incurred charges. |
| `GET /api/providers/:providerId/quota-capability` | `ProviderQuotaCapabilityRecord` with the profile's quota kind and poll capability. |
| `GET /api/providers/:providerId/quota` | `ProviderQuotaRecord`, the current local snapshot/config/error projection, without querying the provider. |
| `PUT /api/providers/:providerId/quota-config` | `updateProviderQuotaConfigSchema`; saves display, poll interval and supported notification settings, returning `ProviderQuotaRecord`. Polling is managed by the server, not triggered by a Quota read. |

Generic provider writes may update the named model entries and limits, but preserve the saved warming switch; only the narrow intent endpoint changes it.
New profiles start with warming off.
The per-model `warmingIntervalSeconds` defaults to 270, `warmingLimitMinutes` is required for ON, and `warmingCaps` carries `{ usd, attempts }`; legacy saved numeric limits retain their effective values until edited.
The `/key` monetary limit and a fresh reported free-model daily counter are separate facts.
On the official OpenRouter API, the existing display poll also checks `/credits` using the saved profile key; it requires no additional key configuration in VT.
`snapshot.openRouterAccountBalance` keeps available USD and its own last-success timestamp separate from `/key` data; a missing or refused balance is not zero, and balance failures do not erase key data or chat spend.
The existing `/api/quota/events` stream sends `provider.quota.account-balance-updated` with the profile ID after a balance check is stored; the browser reads the local projection without causing another provider request.
If the daily counter is missing, stale, or cannot be attributed to the current key and UTC day, `openRouterFreeAttempts` may report local attempts only; it is never used to infer OpenRouter's remaining allowance.
Chat spend, reply receipts, and estimated cache expiry use the separate [chat Quota read](#get-apichatschatidquota).
The runtime checks the active binding, exact route, current prices, key allowance and episode limits before paid automatic warming; saving ON or renewing a lease does not authorize an immediate request.
A verified sliding cache entry can renew near its proven deadline.
Scheduled replay can instead send the same prepared RP prompt with `stream: false` and `max_tokens: 1` after the saved delay, independent of any entry lifetime or previous hit.
Only a compatible settled hit can schedule another replay inside the original episode window; replay receipts contribute to `byPurpose.warm` without setting expiry or replacing `lastReply`.

### Co-Author per-connection generation settings

The Co-Author owns its generation set per provider connection — model, samplers, reasoning, max output, context budget — stored in `coauthor_connection_settings` (`settings` carries the complete `ModelSettingsOverlay` field set, never a partial RP inherit). `ui_settings.coauthorProviderId` stays as the app-wide binding of which connection is used; no Co-Author generation values live in `ui_settings` anymore.

| Endpoint | Body | Response |
|----------|------|----------|
| `GET /api/providers/:providerId/coauthor-settings` | — | `CoauthorConnectionSettingsRecord \| null` |
| `PUT /api/providers/:providerId/coauthor-settings` | `upsertCoauthorConnectionSettingsSchema` (`{ modelName, settings }`) | `CoauthorConnectionSettingsRecord` (upsert) |

Unknown provider ids fail closed with 404 — the Co-Author never falls back to the RP active profile.

### `POST /api/tokenize`

Count tokens for a text against a specific model's tokenizer (used by the UI token bar and context-budget preview).

**Body:** `{ text: string, model: string }` (`tokenizeSchema`)

**Response:** `{ tokens: number }`

---

## Prompt Presets

### `GET /api/prompt-presets`

List all prompt presets.

### `POST /api/prompt-presets`

Create a preset.

**Body:** `createPromptPresetSchema`

```json
{
  "name": "Celia V4.3",
  "system": "You are {{char}}. Roleplay with {{user}}.",
  "jailbreak": "[System: continue the story]",
  "prefill": "Understood.",
  "authorsNote": "Focus on sensory detail",
  "authorsNoteDepth": 4,
  "summary": "Summarize the events so far:",
  "tools": "Use search_lore to find relevant lore."
}
```

### `PATCH /api/prompt-presets/:presetId`

Update a preset.

**Body:** `updatePromptPresetSchema` (all fields optional)

### `DELETE /api/prompt-presets/:presetId`

Delete a preset.

---

## Regex Rules and Profiles

The UI terms are **Rule** and **Profile**, while the persisted domain/API name for a Rule remains `RegexPreset` for compatibility.
Regex scope accepts character and prompt-preset targets only; persona is not a Regex target.

### `GET /api/regex/presets/all`

List all Regex Rules across every scope, including Profile members.

### `GET /api/regex/presets/:id`

Get one Regex Rule, or 404 when it does not exist.

### `POST /api/regex/presets`

Create one Rule with `createRegexPresetSchema`.

```json
{
  "name": "Strip narration markers",
  "findRegex": "/\\*([^*]+)\\*/g",
  "replaceString": "$1",
  "disabled": true,
  "placement": [2],
  "isGlobal": false,
  "profileId": "regex_profile_1"
}
```

`profileId` is optional and lets a valid manual draft be born directly inside an existing Profile.
Omitted or `null` means Standalone.
Imports with multiple Rules use the atomic bundle route instead.

### `PATCH /api/regex/presets/:id`

Update one Rule with `updateRegexPresetSchema`.
Profile membership is not patched through this route; use attach/detach.

### `DELETE /api/regex/presets/:id`

Delete one Rule and cascade its junction links.

### `GET /api/regex/presets/:id/links`

List the Rule's stored character/prompt-preset links.
For a Profile member these links remain stored but are dormant until detach.

### `PUT /api/regex/presets/:id/links`

Replace all stored Rule links.

**Body:** `{ "links": [{ "targetType": "character" | "preset", "targetId": "..." }] }`

### `GET /api/regex/resolve-active`

Resolve enabled Rules visible in one generation context.

**Query:** optional `characterId` and `presetId`.

Standalone global/direct-link reachability and Profile-gated membership are deduplicated in deterministic order.
Placement and depth filtering happen later at the Regex application hook.

### `GET /api/regex/profiles/all`

List all Regex Profiles.

### `GET /api/regex/profiles/:id`

Get one Profile, or 404 when it does not exist.

### `POST /api/regex/profiles`

Create an empty Profile with `createRegexProfileSchema`.
Rules can later join through attach or direct Rule creation.

### `PATCH /api/regex/profiles/:id`

Update Profile name, master `disabled` state, global scope, or sort order with `updateRegexProfileSchema`.

### `DELETE /api/regex/profiles/:id`

Delete a Profile.

**Query:** `mode=keep|cascade` (default `keep`).

`keep` detaches surviving members to Standalone; `cascade` deletes the member Rules with the Profile.

### `POST /api/regex/profiles/bundle`

Create a complete Profile, its scope links, and one or more member Rules atomically.
This is the only new create route required by the bundle import workflow; ordinary Rule/Profile CRUD, links, and membership continue to reuse the endpoints in this section.

**Body:** `createRegexProfileBundleSchema`

```json
{
  "name": "Imported Celia Regex",
  "disabled": true,
  "isGlobal": false,
  "links": [
    { "targetType": "preset", "targetId": "preset_1" }
  ],
  "rules": [
    {
      "name": "Strip narration markers",
      "findRegex": "/\\*([^*]+)\\*/g",
      "replaceString": "$1",
      "disabled": false
    }
  ]
}
```

`disabled` is required for the Profile because the caller must resolve the **Enable Profile after import** choice explicitly.
Each Rule keeps its own source `disabled` value and must omit `profileId`, because membership is owned by the bundle.
A global Profile must have no links; non-global links accept character/preset targets only.
The transaction inserts every Rule with the new Profile ID and returns `{ profile, rules }` only after commit; any Profile, link, or Rule failure rolls back all bundle rows.

### `POST /api/regex/profiles/:id/attach`

Move an existing Rule into the Profile.
Exclusive membership means this also moves a Rule from another Profile when invoked by an authorized workflow.

**Body:** `{ "ruleId": "regex_rule_1" }`

### `POST /api/regex/presets/:id/detach`

Move a member Rule to Standalone while preserving its own stored global/link scope.

### `GET /api/regex/profiles/:id/members`

Return the Profile's member Rule IDs in deterministic order.

### `GET /api/regex/profiles/:id/links`

List the Profile's character/prompt-preset links.

### `PUT /api/regex/profiles/:id/links`

Replace all Profile links.

**Body:** `{ "links": [{ "targetType": "character" | "preset", "targetId": "..." }] }`

Prompt-preset and standalone-file import UIs call the bundle route after client-side parsing and preview.
Character-card import reaches the same atomic store operation through `POST /api/import/json`, where the server owns failure containment.

---

## Scripts

### `GET /api/scripts`

List all scripts (with scope information).

### `GET /api/scripts/all`

List **all** scripts across every scope (used by the global script manager).

### `GET /api/scripts/participating`

«Текущие» script counterpart: prompt- and dice-kind scripts participating in a chat — the script runtime's own binding rules, attached-list semantics (mirrors the lorebook participating route). 404 for an unknown chat.

**Query:** `chatId` (required)

### `GET /api/scripts/:scriptId`

Get a single script with full code.

### `POST /api/scripts`

Create a script.

**Body:** `createScriptSchema`

```json
{
  "name": "Mood Tracker",
  "description": "Tracks character mood across messages.",
  "code": "const last = context.chat.lastMessage;\nif (last.includes('angry')) {\n  context.state.set('mood', 'angry');\n}",
  "scopeType": "entity",
  "links": [{ "targetType": "character", "targetId": "char_1" }],
  "enabled": true,
  "sortOrder": 0
}
```

`links` is the explicit owner list (empty/omitted = unbound — no owner is derived from context).

### `PATCH /api/scripts/:scriptId`

Update a script.

**Body:** `updateScriptSchema` (all fields optional)

### `DELETE /api/scripts/:scriptId`

Delete a script.

### `POST /api/scripts/:scriptId/test`

Test a script with simulated context. The optional `code` field overrides the stored source for this run only, so authoring UIs can execute an unsaved buffer without persisting it.

**Body:** `testScriptSchema`

```json
{
  "code": "context.character.personality += '\nTest draft';",
  "messages": [
    { "role": "user", "content": "Hello!" },
    { "role": "assistant", "content": "Hi there!" }
  ],
  "characterName": "Aria",
  "lastMessage": "Hi there!"
}
```

**Response:** `{ output: any, error?: string, mutations?: object }`

### `GET /api/scripts/:scriptId/agent-plan`

The script-owned agent plan (`EXPERIENCE_COPILOT_PLAN_MODE_PLAN`). Returns `{ plan }` — the stored plan, or the empty plan (`{ goal: "", constraints: [], tasks: [] }`) when none is stored yet. The plan is shared by the copilot's `plan`/`read_plan` tools and the user-facing plan editor; it is NOT part of the copilot thread wire.

### `PUT /api/scripts/:scriptId/agent-plan`

Full-replace write of the plan. Runs the same `normalizeAgentPlan` validation as the `plan` tool: two `active` tasks are rejected with a typed `422` (ambiguous active task). **Body:** `{ plan: agentPlanSchema }` — **Response:** `{ plan }` (the normalized plan).

### `POST /api/scripts/import`

Import a script from JS code or JSON.

**Body:** `importScriptSchema`

```json
{
  "format": "js",
  "code": "// Script code here",
  "name": "Imported Script",
  "scopeType": "entity",
  "characterId": "char_1"
}
```

---

## AI Assistant

The AI Assistant subsystem (the lightbulb "assist" actions in the Build editor) is mounted as the `ai-assistant` [FeatureModule](./backend.md#feature-modules--lifecycle). These replaced the old `POST /api/scripts/ai-assistant` route.

### `POST /api/ai-assistant`

Run an AI Assistant mode and stream the result. The mode selects what to generate: `lore_entry`, `lore_keys`, `chat_impersonate`, `md_import`, `scene_schema`, `scene_rules`, `message_edit`, `message_merge`, `message_tts_annotate`, `regex` (plus backend-only `vision_describe`, which drives the attachment-description pipeline, not the modal); see [AI Assistant](./backend.md#ai-assistant) for the mode table and prompt fallback chain.

**Response:** `text/event-stream`. Events are mode-dependent: text modes stream `text-delta` chunks; JSON modes (`lore_keys`, `md_import`, `scene_schema`, `regex`) buffer, strip reasoning, parse against the mode schema, then emit the parsed result.

### `POST /api/ai-assistant/tokens`

Count tokens for an AI Assistant request before running it (context-budget preview for the modal).

---

## Experience Try Tab (unsaved-source tester)

Stateless endpoints that drive UNSAVED rules source through the real sandbox/kernel (no session, store, or chat binding). Typed failures are 422 (409 `stale_revision`) with `error.details.{code,kind,console}`.

| Endpoint | Purpose |
|---|---|
| `POST /api/experience/test/discover` | Discover-only: `{ rulesCode, scriptName? }` (strict) → `{ definition }` (same shape as `/test/run`'s `definition`); never runs `create`, grants nothing — the Try tab derives grants / roster / setup fields from it |
| `POST /api/experience/test/run` | Discover + `create` (with the request's `capabilityGrants`) + project + replay `actions` |
| `POST /api/experience/test/simulate` | Discover + `create`, then a bounded script-seat simulation |

---

## Experience Copilot

The authoring assistant for interactive experiences. Architecture: [Experience Copilot](./experience-copilot.md). All bodies/responses validate against `packages/api-contracts/src/schemas/experience-copilot-schema.ts`. Threads of ALL THREE kinds use these per-thread endpoints; each request resolves the thread to its kind through the stored `agent_kind` first (chat-owned threads), else through its script row (draft threads resolve to `experience`) — see [Agent Shell](./agent-shell.md). Script-owned sessions (both kinds) use the script lifecycle below; chat-owned sessions use the [chat-owned routes](#chat-owned-agents-sidechat).

### Sessions

| Endpoint | Purpose |
|---|---|
| `GET /api/experience-copilot/script/:scriptId/active` | The active thread (id + wire snapshot: title, step, `todo`, context fields) or `null` |
| `POST /api/experience-copilot/script/:scriptId/session` | Start a new session for the script (archives the current one); optional body `{ title? }` |
| `GET /api/experience-copilot/script/:scriptId/sessions` | Session list for the switcher |
| `POST /api/experience-copilot/:threadId/activate` | Make an archived thread active |
| `POST /api/experience-copilot/:threadId/archive` | Archive a thread |
| `PATCH /api/experience-copilot/:threadId/title` | Rename (`{ title }`, max 120) |
| `GET /api/experience-copilot/:threadId/messages` | Message history (user / assistant / tool rows, activities keyed by toolCallId) |

The thread wire's `todo` is REQUIRED (`CopilotTodoItem[]`, `[]` = no checklist yet) — the model's session-scoped quick checklist (PM-7), full-list-rewrite semantics; the model owns it, the UI renders it read-only. The durable plan is NOT on the thread wire — it is script-owned and served by [`GET`/`PUT /api/scripts/:scriptId/agent-plan`](#get-apiscriptsscriptidagent-plan) (`EXPERIENCE_COPILOT_PLAN_MODE_PLAN`).

### Stream

`POST /api/experience-copilot/:threadId/stream` — **Response:** `text/event-stream` with numbered event IDs.
Events include `user-message-saved`, `text-delta`, `reasoning-delta`, `tool-call`, `tool-result`, `reasoning-done`, `finish`, `abort`, `error`; the shared transport keeps its heartbeat during long thinking.
Client disconnect only unsubscribes; the server completes and persists the turn.
A competing start returns 409 `{ error: string, code: "AGENT_RUN_ACTIVE" }` before SSE.

`user-message-saved` carries `{ messageId: string }` for the actual committed new user row, after its accepted append and before model assembly/provider generation; answer and regenerate modes append no user row and emit no such receipt.
The receipt remains valid if generation later fails, returns no text or is stopped; assistant completion and the Stop HTTP acknowledgement are not saved-input receipts.
Replay may carry an existing producer's receipt, but following that run cannot acknowledge another caller's input; clients must bind confirmation to their own accepted request and frozen batch.
Missing acknowledgement does not prove that persistence failed, including a durable append whose acknowledgement was lost; timeout/network/5xx ambiguity or retained-persistence markers without the actual row identity must not be treated as retry-safe.
Selected-text quotes use ordinary `content`, not a new quote/source/ticket wire field, and the complete serialized labels, escaping, separators, quote bodies and typed draft share its existing 50,000-Unicode-code-point schema ceiling without truncation.

| Endpoint | Body/query | Response |
|---|---|---|
| `GET /api/experience-copilot/:threadId/run` | `after` non-negative safe integer, default `0` | Numbered replay/live SSE, or 204 if no retained run |
| `POST /api/experience-copilot/:threadId/stop` | — | `{ stopped: boolean }` |
| `GET /api/experience-copilot/:threadId/review` | — | Canonical v2 review envelope or `null` |
| `PUT /api/experience-copilot/:threadId/review` | `agentReviewEnvelopeSchema` | Validated full replacement envelope |
| `DELETE /api/experience-copilot/:threadId/review` | — | `{ ok: true }` |

The log remains until the thread's next start or process restart; a new browser projection rebuilds from cursor zero without another send or checkpoint.
Producers persist finalized buffer proposals and their review base/progress before terminal delivery, even without a subscriber; no-proposal turns leave an existing review intact.
These review routes cover the mini-app and script buffers; record proposals retain their existing explicit apply/reject endpoints.

**Body** (exactly one turn mode: new `content` and/or `attachments`, `answer`, or `regenerate: true`; file-only input may omit `content`):

```json
{
  "content": "make gravity speed up over time",
  "providerProfileId": "...", "model": "...",
  "step": "rules",
  "rules": "<live draft>", "visual": "<live draft>",
  "code": "<live draft (script kind)>",
  "testFeedback": { }
}
```

or the **answer mode** (split-turn resume — the answer continues the logical turn, no user row is appended; the awaiting `ask_user` tool-result row is rewritten in place):

```json
{ "answer": { "toolCallId": "...", "text": "yes, use the keyboard" }, "providerProfileId": "..." }
```

`answer` carries exactly one of `text` / `skipped` (a skip carries no text) — the `ask_user` family — or `decision: "allow" | "deny"` — the permission family (SC-23e): a sidechat `read_message_prompt` call that stopped the turn on its `awaiting_permission` marker is resumed by the decision, `allow` rewriting the row with the rendered `<rp_prompt>` result, `deny` with `{ status: "denied" }`. **DMT-11 extends the permission answer with an optional `instruction` (1–50 000 chars)** — the user-edited one-shot text for the Director's `request_message_swipe` family: on `allow` the edited text replaces the recorded draft and EXACTLY ONE ordinary branch-pinned RP regeneration runs with it as a request-local prompt layer (the stored receipt carries the final approved text; a deny carrying an `instruction` is rejected by the schema, and a prompt-read allow with one is refused by the stream — the family is thread state, so the field cannot turn a prompt read into a swipe). The `rules`/`visual`/`code` drafts are the editors' current unsaved sources — the backend prefers them over last-persisted buffers so the agent is never blind to in-progress edits. The experience kind reads `rules`/`visual` (plus `rulesSaved`/`visualSaved`, `step`, `testFeedback`, `launchContext`, `reviewSnapshot`); the script kind reads `code` (plus `codeSaved`) and treats `scriptKind` as advisory telemetry — the STORED script kind selects the API-knowledge section. Both share `content`/`answer` and the provider/model pair. A chat-owned `sidechat-ooc` thread additionally reads `attachedVariants` (see [the sidechat stream field](#stream-field-sidechat-threads)).

### Kind errors (stream assert + compact)

The stream route resolves the thread's kind BEFORE sending SSE headers, and the compact route resolves it before compacting; all three registry failures return the same HTTP 400 JSON (`{ error, code }`), never an in-stream error or a 500.

| `code` | When |
|---|---|
| `NO_AGENT_KIND_FOR_SCRIPT_KIND` | the thread's script kind is served by no registered kind |
| `UNKNOWN_AGENT_KIND` | the resolved kind id (including the draft fallback) is not a registered kind |
| `AGENT_KIND_NOT_WIRED` | the kind is registered but has no `stream` / `compaction` adapter entry (the error names its table) |

### Context

| Endpoint | Purpose |
|---|---|
| `GET /api/experience-copilot/:threadId/context` | Context-meter metrics + auto-compact flag |
| `PATCH /api/experience-copilot/:threadId/context` | `{ autoCompact?: boolean }` |
| `GET /api/experience-copilot/:threadId/context-links` | Pinned context entities |
| `PATCH /api/experience-copilot/:threadId/context-links` | Set links (`setCopilotContextLinksSchema`) — ordinary pins resolve by id at assembly time. `prompt_preset` links are pending sidechat selections, not delivered until carried by a send; they are chat-owned-thread-only: a script/draft thread gets the typed 400 `preset_link_not_chat_owned` |
| `POST /api/experience-copilot/:threadId/compact` | Manual compaction; optional `{ providerProfileId?, model? }` (defaults to the thread's last pair) |

### Message attachments

Agent messages carry attachments in the row's `attachments_json` (one `ADD COLUMN` migration; no join table). The action surface mirrors the chat's, over the same domain service (`domain/attachment/attachment-actions-service.ts`) — each adapter resolves message ownership (reference check via `json_each` over `attachments_json`) and persists only the patch:

| Endpoint | Purpose |
|---|---|
| `POST …/messages/:messageId/attachments/:attachmentId/summarize` | Text-file summary; optional `{ providerProfileId?, model? }` — the profile ladder defaults to the thread's last pair. Errors as the chat twin (`attachment_not_text` 400, `attachment_asset_missing`/404, `attachment_summary_empty` 400). Response: the updated attachment |
| `POST …/attachments/:attachmentId/clear-summary` | Drop the summary; response: the updated attachment |
| `PATCH …/attachments/:attachmentId/description` | Hand-edit an image/video caption (lightbox); response: the updated attachment |
| `POST …/attachments/:attachmentId/regenerate-description` | Force re-describe an image/video (chat-twin rules over the agent store; needs a `visionModel`). Response: `{ description }` |
| `PATCH …/attachments/:attachmentId/include-in-prompt` | Prompt-visibility toggle; response: `{ ok: true }` |
| `DELETE …/attachments/:attachmentId` | Remove an attachment and delete its now-unreferenced asset file; response: `{ ok: true }` |

Turn deletion (`POST /api/experience-copilot/:threadId/turns/delete`) takes `keepAttachmentFiles` to spare assets the user may re-attach.

### Profiles

CRUD under `/api/copilot/profiles` (see the copilot profile schemas); `?kind=` selects the kind (`experience` default) on every route, and an unknown kind is a 400 carrying `UNKNOWN_AGENT_KIND`. User profiles carry `basePrompt` + `toolSet` toggles validated against the owning kind's registered schema (a wrong-kind set is a 422 `copilot_profile_invalid_tool_set`): the experience keys are the 9 `copilotToolSetSchema` keys (`write_buffer`, `edit_buffer`, `run_test`, `run_simulate`, `suggest_visual_binding`, `plan`, `read_plan`, `todo`, `ask_user`); the script keys are the 6 `scriptAgentToolSetSchema` keys (`write_buffer`, `edit_buffer`, `run_script_test`, `plan`, `read_plan`, `ask_user`); the sidechat keys are the 9 `sidechatOocToolSetSchema` keys (`search_context`, `read_context_item`, `propose_objective`, `todo`, `read_plan`, `read_message_prompt`, `propose_plan`, `propose_tracker_template`, `ask_user` — the last three director-era toggles, on only in the `builtin-director` seed's default set). `read_skill_file` is in neither script/experience set (always on, never gated); `skillIds` was retired in PM-8 (skills are ungated; a payload carrying it is strict-rejected, as is any unknown key). A stored `todo: true` projects to `todo: true` and nothing else (the PM-2 alias onto `plan`+`read_plan` was removed with the todo mechanic's restoration in PM-7). Every built-in seed id is read-only (400 on update/delete); a kind's built-ins are listed first, in declared order (the sidechat kind ships `builtin` and `builtin-director`), before its user rows. `POST` accepts an optional `sourceBuiltinId` (DR-7b: provenance — the built-in this duplicate came from); it must name a built-in seed of the SAME kind, anything else is a 422 `copilot_profile_invalid_source_builtin`, and the field is immutable after create (the update contract omits it, so a PATCH smuggling it is strict-rejected). There is no step-limit field — the tool loop is unbounded (see the architecture doc).

### Skills

Per-kind skill libraries under `/api/copilot/skills` (mirroring the profile routes); `?kind=` selects the kind (`experience` default) on every route, and an unknown kind is a 400 carrying `UNKNOWN_AGENT_KIND`. `GET /api/copilot/skills` lists the merged built-in + user catalog (metadata only, no file bodies); `GET /api/copilot/skills/:id` reads one entry (404 when absent); `POST /api/copilot/skills/import` uploads a multipart skill where each file part's field name is its relative path (e.g. `my-skill/SKILL.md`) and returns 201; `DELETE /api/copilot/skills/:id` removes one user skill directory (a pure built-in is rejected). `GET /api/copilot/skills/:id/content` (AP-21; the Co-Author routes expose the identical endpoint at `/api/coauthor/skills/:id/content`) returns the full content view `{ id, path, content, body, files }` — `content` is the raw manifest read through the sandboxed `readSkillFile` (user shadow first, so a shadowed skill returns the USER's file), `body` is the same text with its frontmatter block stripped (the skill editor's text view), and `files` are the winning folder's POSIX-style relative file paths with the manifest itself excluded (it is already `content`/`body`); a missing skill (or an unreadable manifest) is a 404, and no absolute filesystem path crosses the wire. `POST /api/copilot/skills` and `PUT /api/copilot/skills/:id` (AP-23a; the Co-Author routes expose the identical pair under `/api/coauthor/skills`) save a user skill with the JSON body `{ name, description, body }`: create derives the folder id from the name (Cyrillic transliterated, lowercased, hyphenated, de-duplicated with `-2`/`-3` suffixes against both roots so a create never shadows a built-in) and writes a minimal manifest; update rewrites ONLY that user skill's `SKILL.md`, rebuilding the frontmatter from the existing block with every key kept and only `name`/`description` replaced, leaving `references/`/`assets/` untouched. Both paths validate the assembled manifest before any write (an invalid save writes nothing — 400); a built-in id on update is a 409 Conflict (built-ins are read-only; the duplicate flow is the user's path), a missing id is a 404, and both routes return the fresh catalog-entry DTO (201 on create, 200 on update).

---

## Chat-Owned Agents (sidechat)

The chat-owned arm of the agent shell: agent threads owned by a chat branch instead of a script, with `sidechat-ooc` (the RP-chat sidechat) the first kind. Architecture: [Agent Shell](./agent-shell.md). Chat-owned threads ride the owner-agnostic per-thread routes above (`/api/experience-copilot/:threadId/...`, dispatched to their kind through the stored `agent_kind`); the routes below are the chat/branch-scoped families, all under `/api/agent/`.

### Sessions

| Endpoint | Purpose |
|---|---|
| `GET /api/agent/chats/:chatId/branches/:branchId/:kind/active` | The kind's active thread on that branch, or `null` |
| `GET /api/agent/chats/:chatId/branches/:branchId/:kind/sessions` | Session list for the switcher (`[]` when the chat's mode is not served) |
| `POST /api/agent/chats/:chatId/branches/:branchId/:kind/session` | Start a new session (archives same-owner siblings); optional body `{ title? }` |

The `:kind` segment is validated through the agent-kind registry: an unregistered kind is a 400 `UNKNOWN_AGENT_KIND`, a script-owned kind a 400 `AGENT_KIND_NOT_CHAT_OWNED`, and a chat-owned kind on a chat whose mode it does not serve a 400 `AGENT_KIND_MODE_NOT_SERVED` — all the same `{ error, code }` JSON shape. A missing chat, a missing branch, or a branch of another chat is a 404.

### Kind settings (model + default profile)

| Endpoint | Purpose |
|---|---|
| `GET /api/agent/kinds/:kind/settings` | The kind's remembered model binding + profile default |
| `PATCH /api/agent/kinds/:kind/settings` | Partial write; `.strict()` body |

**GET response:** `{ agentKind, providerProfileId, modelName, defaultProfileId, autoCompactDefault, updatedAt, servesChatModes }` (nullable fields are `null`, never `undefined`). **PATCH body:** `{ providerProfileId?, modelName?, defaultProfileId?, autoCompactDefault? }` — absent keeps the stored value, `null` clears one. Every registered kind is addressable (script- and chat-owned alike); an unregistered kind is a 400 `UNKNOWN_AGENT_KIND`.
The binding is a remembered UI default, not a server override — the stream keeps taking provider/model per request. A kind with no row reads the legacy shared copilot pair ONLY if it is one of the two pre-split kinds (`experience`, `script`); every later kind reads nulls so its host's default model applies. `servesChatModes` is a registry fact carried on the wire (also in the bootstrap payload's per-kind map), never patched. `autoCompactDefault` (AP-20) is the kind's default for the auto-compact toggle on NEW sessions — non-nullable on the wire (the stored `NULL` = on resolves to `true`, the pre-AP-20 behavior); both new-session paths copy it onto the created thread's `auto_compact`, after which the per-thread toggle is authoritative.

### Profile own model (M1)

Any profile — built-ins included — may carry its own model choice (DIRECTOR_MODE_PLAN DR-2 / owner ruling 2026-10-25, M1 — see DIRECTOR_MODE_PLAN.md; the owner's RU quote lives in the plan repo, not here), stored per `(agent_kind, profile_id)` because built-in seed ids are kind-scoped:

| Endpoint | Purpose |
|---|---|
| `GET /api/agent/kinds/:kind/profiles/:profileId/model` | Read the binding — `{ model: null }` means no own model ("same as sidechat" in DR-8's labels; no row) |
| `PUT /api/agent/kinds/:kind/profiles/:profileId/model` | Set/replace the whole binding; `.strict()` body |
| `DELETE /api/agent/kinds/:kind/profiles/:profileId/model` | Clear (back to "same as sidechat"); idempotent |

**PUT body:** `{ providerProfileId: string, modelName?: string | null }` — `modelName` absent/`null` pins the provider's default model (resolved at turn time). **GET/PUT response:** `{ model: { providerProfileId, modelName } | null }`.
The model is a setting, not an edit: set/clear is served for the kind's built-in seed ids too (the read-only guard protects a built-in's prompt/tools only). The `(kind, id)` pair must address a declared seed of the kind or a user row of the kind — a foreign kind's built-in, another kind's profile, or a dangling user id is a 404; an unknown kind is the family's 400 `UNKNOWN_AGENT_KIND`. The provider link is soft (no FK): a dangling id stores fine and the stream falls through to the request's pair at turn time. Deleting a user profile removes its model row with it.
The stream's model chain with M1, one line: the resolved profile's own model (this table, applied server-side where the per-turn profile resolves) → the request's pair (the kind binding above, derived client-side by the web binding hook) → the provider's default model. With no stored own model every kind resolves exactly as before.

### Chat settings (profile choice per chat)

| Endpoint | Purpose |
|---|---|
| `GET /api/agent/chats/:chatId/:kind/settings` | The chat's own profile choice for that kind |
| `PATCH /api/agent/chats/:chatId/:kind/settings` | Partial write; `.strict()` body |

**GET response:** `{ chatId, agentKind, profileId, updatedAt }` (`profileId`/`updatedAt` `null` on a pair with no row). **PATCH body:** `{ profileId? }` — `null` clears the choice (follow the kind default), a built-in seed id of the kind (the first is always the sentinel `"builtin"`) pins that seed for this chat; a built-in id of ANOTHER kind falls through like a dangling id. The stream's chat-owned profile chain: chat row → kind default → the kind's first built-in; a dangling id falls through, never errors. A PATCH that changes the EFFECTIVE profile writes the frozen `profile_changed` event into every active thread's feed (or parks it for the next session, migration 0129) — see [Thread events](#thread-events); re-pinning the same effective profile writes nothing. Kind errors as above; a missing chat is a 404.

### Branch plan

| Endpoint | Purpose |
|---|---|
| `GET /api/agent/chats/:chatId/branches/:branchId/plan` | `{ plan }` — the stored branch plan, or the empty plan when none is stored yet |
| `PUT /api/agent/chats/:chatId/branches/:branchId/plan` | Full-replace write (`{ plan }`), same validation as the script plan; on the ACTIVE branch it also drives the goal tracker (see below) |

The chat-branch twin of [`GET`/`PUT /api/scripts/:scriptId/agent-plan`](#get-apiscriptsscriptidagent-plan): two `active` tasks are a 422 `agent_plan_multiple_active`, an unusable shape a 422 `agent_plan_invalid`; a missing chat/branch (or a branch of another chat) is a 404. Each `AgentPlanTask` carries optional `at` (story clock `{ day, part }`) and optional `cardSuit` (`threat` / `encounter` / `discovery` / `mystery` / `change`, preserved by `normalizeAgentPlan` and populated when an event originates from a played twist card). The sidechat kind reads this plan read-only through its `read_plan` tool — no sidechat tool writes the plan directly (the director proposes; Accept applies through the proposals route below). Since DR-3 the PUT routes through the story-plan sync's `applyPlan`: on the chat's ACTIVE branch the save projects the events onto the goal tracker (goals mode, tracker on when events exist); a non-active branch saves without touching the tracker. Per-chat Story Plan visibility is controlled by `insightsConfig.storyPlanEnabled` via `PATCH /api/chats/:chatId/insights-config` (`updateInsightsConfigSchema`, default `false` on new chats, default-free PATCH, boot backfill enables legacy chats with non-empty plans/decks without overwriting explicit `false`).

### Story deck

The per-branch twist-deck twin of the branch plan (DIRECTOR_DECK_CALENDAR_PLAN, extended in Wave 5): the `story_branch_decks` table (`packages/db/src/db-schema.ts`) holds one row per (chat, branch) — both columns hard FKs with cascade, the deck JSON in `content_json` — and a missing row reads as the empty deck. The domain shapes live in `packages/domain/src/story-deck.ts` (`StoryDeck`, `StoryCard`, `StoryTarotCard`, `StoryStagedCard`, `MessageStoryCardSnapshot`) and `packages/domain/src/story-tarot-catalog.ts` (78-card canonical catalog); the wire contract is `storyDeckSchema` (`packages/api-contracts/src/schemas/story-deck-schema.ts`). Routes in `services/api/src/api/routes/agent-branch-deck.ts`, the plan routes' shared ownership check (`chat-branch-ownership.ts`) on all three; a missing chat/branch (or a branch of another chat) is a 404.

Send endpoints (`POST /api/chats/:chatId/messages` and `/messages/stream`) accept optional `storyCardCommit: { stagedRevision: number }`: when present, `StoryDeckStore.bindStagedAndConsumeInTx` binds the branch's staged Event & Tarot cards to the new user message in `message_story_cards`, removes bound Event cards from `deck.cards` while keeping Tarot cards in `deck.tarot.cards`, and clears `staged` atomically; a revision mismatch returns HTTP 409 (or SSE error `code: "stale_revision"` / `"cards_not_found"`). User `MessageDto` rows include optional frozen `storyCards?: MessageStoryCardSnapshot[]`.

| Endpoint | Body | Response / behavior |
|---|---|---|
| `GET /api/agent/chats/:chatId/branches/:branchId/deck` | — | `{ deck }` — the stored deck, or `{ cards: [] }` when none is stored yet |
| `PUT /api/agent/chats/:chatId/branches/:branchId/deck` | `{ deck: storyDeckSchema }` (STRICT — a bad shape is a 400, not the plan route's normalize-or-422: no model feeds the deck) | `{ deck }` as saved; the empty deck is a valid write |
| `POST /api/agent/chats/:chatId/branches/:branchId/deck/:cardId/play` | `{ replaceForeignGoals?: boolean }` (`storyDeckPlaySchema`, STRICT) | `{ deck, event }` — the deck after the card's removal plus the played (promoted) plan event (`cardSuit: card.suit`) |

The play route (DK-4a) routes through `StoryPlanSync.playCard` (`services/api/src/domain/director/story-plan-sync.ts`): the card leaves the deck exactly once and enters the branch plan as a NEW event carrying `cardSuit: card.suit` that is promoted to the CURRENT event — the interrupted active event turns pending directly after it, so the RP model reads the played card with its next reply; a branch with no plan gets a one-event plan. An unknown `cardId` is a 404 before any write. The typed 409 `story_deck_foreign_goals` (body `details` also carries `foreignGoalCount`) answers a play on a branch with no plan whose goal tracker holds goals not from a plan — the projection would silently replace them; the caller retries the same request with `{ replaceForeignGoals: true }` to accept the replacement. The deck write and the plan write are one transaction (see [backend](./backend.md#plan-driven-goals-story-plan--tracker-sync)).

### Thread events

`GET /api/agent/threads/:threadId/events` — for a chat-owned thread, its frozen context events in merged-timeline order, each `{ id, kind, payload, beforeMessageId }`.
`kind` is one of `rp_sync` / `variants_attached` / `selection_changed` / `branch_forked` / `profile_changed`; `payload` is the event mapped through the same parser the sidechat context loader uses (a corrupt stored payload surfaces as an error, never a silent skip); since SC-23a the `rp_sync` / `variants_attached` / `selection_changed` payloads additionally carry the frozen generation provenance — nullable `model` / `preset` (and `number` on variants) — where `null` means unknown, because the provenance is what was frozen at the time and is never inferred (events frozen before SC-23a parse and render exactly as before); `beforeMessageId` anchors each event to the first message row after it on the merged timeline, `null` when the event is the newest row — the web interleaves separators without a `seq` on the message wire (the shared messages route above is unchanged). `profile_changed` (DR-12) carries `{ from: { id, name }, to: { id, name } }` — the profile ids plus display names frozen at write time — and is user-feed provenance only: the context loader and the compaction service skip it, and only this route serves it (it survives reloads here). A script-owned or draft thread answers `[]`; a missing thread is a 404.

### Feed paging (windowed history)

The additive paged reads the virtualized agent feed rides (AFP, release 1.5.1); the legacy full-list routes above are unchanged and remain what prompt assembly, compaction and replay consume.

| Endpoint | Purpose |
|---|---|
| `GET /api/agent/threads/:threadId/feed` | ONE coherent windowed page of the merged message+event timeline |
| `GET /api/agent/threads/:threadId/events/:eventId` | One bounded slice of an immutable frozen event detail |

**Feed query** — mutually exclusive modes, one per request: none (newest window, default limit 100 primary records), `before` (older page below an opaque cursor, default 40), `after` (bridge page above a cursor, default 40), `aroundMessageId` (a bounded neighborhood of one message — the search plan's seam, never a walk from the beginning). `limit` is an explicit 1..200 override (rejected, never clamped). Positions and cursors follow the canonical merged-timeline order (chat-owned `seq` with the legacy NULL-seq prefix first, then `createdAt`, then `id`, message-before-event as the final tie); cursors are versioned opaque keysets carrying thread/epoch ownership.

**Feed response** — `{ threadId, historyEpoch, head, range{oldest,newest}, messages[], events[], hasOlder, hasNewer, cursors{before,after}, boundary }`: legacy per-message wire rows, TEXT-FREE event summaries (kind, ordering/placement, counts, frozen labels, `detailAvailable`) in the same logical range as the messages (event-only intervals and trailing events included), coverage flags equivalent to the adjacent cursors, and a boundary block with partial-turn flags, turn opener, split tool pairs, thread-scoped last user and digest coverage facts (the loaded/unloaded/dangling anchor tri-state) so a cut page never corrupts turn state. A typed 409 `AGENT_FEED_STALE_WINDOW` (current `historyEpoch` in the body) answers a cursor whose epoch died under an invalidating write — the client revalidates instead of restarting silently; a malformed/foreign cursor is a 400; a missing thread is a 404.

**Detail query** — the immutable frozen body of ONE event, scoped to its owning thread, paged: first request (no cursor) returns the first `50` items plus `nextCursor`; each continuation echoes that cursor for the next slice. Responses carry the event's epoch/version; a 409 `AGENT_EVENT_CURSOR_STALE` names the current epoch, 404/422 cover missing/wrong-thread and corrupt sources. Frozen snapshots are exact history — editing, swiping or deleting the RP source never rewrites them.

### Selected-sidechat transcript search

`GET /api/agent/threads/:threadId/search` searches persisted user/assistant content in exactly one owned `sidechat-ooc` session, including an archived session or inactive branch without activating it.
Tool/reasoning/digest rows, frozen RP/context-event payloads and attachment bodies are excluded; this read is not the model-facing `search_context` tool and cannot create sessions, generate or search RP/global history.
The route inherits the app's origin/mobile-auth boundary; a transport `token` is consumed separately and never forwarded as business scope.
Contracts are `packages/api-contracts/src/schemas/sidechat-search-schema.ts`, with the sole grammar/canonical predicate in `packages/domain/src/sidechat-search-query.ts`.

| Query | Contract |
|---|---|
| `q` | Required raw query, at most 256 Unicode code points including syntax; at least 3 code points in the whole decoded search text, not per word |
| `before` | Optional opaque continuation from `nextCursor`, at most 8192 characters; never an offset or a client-authored owner/query/head |
| `limit` | Optional digit-string page limit, 1..100, default 30; invalid values are rejected rather than clamped |

Whitespace-separated words and ASCII-double-quoted phrases are literal AND infixes that must all occur in one stored message, independent of word boundaries; `moon` matches `moonlight`.
`red moon` accepts the two terms anywhere in that message, while `"red moon"` requires their exact contiguous phrase; a doubled quote inside a phrase represents one literal quote, as in `"say ""hi"""`.
Matching uses locale-independent Unicode lowercase only, with no stemming, accent/yo folding, Unicode normalization, stop-word removal or FTS/operator syntax; malformed/empty phrases are refused rather than broadened.
Short words remain real terms, and a query containing only short terms can require explicit bounded continuation even when one page has zero hits.

The response is `{ threadId, historyEpoch, head, results, hasMore, nextCursor, scanComplete }`, newest-first in canonical message order.
Each result is `{ messageId, role, createdAt, position, snippet, matches }`, with `role: "user" | "assistant"`, a bounded plain-text snippet (protocol ceiling 512 code points), and half-open UTF-16 `{ start, end }` ranges into that exact snippet that never split a surrogate pair.
No full body, reasoning, hidden source metadata or rendered HTML is returned; the client renders plain text and merges overlapping highlight ranges.
The continuation binds thread, parsed query, epoch, frozen eligible head and last examined candidate; suffix appends remain outside that snapshot, and bounded work resumes explicitly rather than silently restarting or scanning the whole thread.
`scanComplete: false` means that snapshot still has unchecked candidates, not "no matches": it retains `hasMore: true` plus `nextCursor`, even for an empty result page.
Request/schema/malformed or foreign cursor errors are HTTP 400; missing/ineligible or invalidly owned threads are HTTP 404; an invalidated snapshot is exactly HTTP 409 `{ error: string, code: "SIDECHAT_SEARCH_STALE", historyEpoch: number }`, requiring explicit refresh.
Search uses transactional FTS5 trigram candidate acceleration plus the canonical literal predicate, never raw user FTS syntax; `rebuildSearchIndex` is atomic store maintenance, not another HTTP route or a client fallback.
Result reveal reuses the feed's bounded `aroundMessageId` operation and revalidates the actual loaded body before claiming a landing, without downloading full history or inferring a nearby message.

### Record proposals (apply / reject)

| Endpoint | Purpose |
|---|---|
| `POST /api/agent/threads/:threadId/proposals/:toolCallId/apply` | Accept a pending sidechat record proposal |
| `POST /api/agent/threads/:threadId/proposals/:toolCallId/reject` | Reject it (its domain data untouched) |

Six record types resolve today, dispatched through ONE registry by `recordType` (`SIDECHAT_RECORD_PROPOSAL_REGISTRY`, `domain/sidechat/sidechat-objective-proposal.ts`; an unknown `recordType` is the typed 422 `unknown_proposal_record_type`, refused before any write):

- `objective` (`propose_objective`) — as before while the active branch has no plan with events: apply reads the tracker at Accept time (tracker off → the 409 `objective_tracker_disabled`; mode `route` adds a task, mode `goals` a short-term goal). Under a plan with events, apply inserts the goal as the NEXT PLAN EVENT instead (right after the current one; never a tracker item) and the response carries the refreshed plan beside the proposal.
- `story-plan` (`propose_plan`) — apply runs the story-plan sync's `applyPlan` on the proposal's target branch (normalize-or-422, save, ACTIVE-branch projection; response `{ plan }`) and auto-enables `insightsConfig.storyPlanEnabled: true` after a successful write; an apply body `{ enableAutoCheck: true }` also sets the tracker's auto-check frequency to 1.
- `tracker-scene` (`propose_tracker_template`) — apply writes the generated scene half with the objective half nulled (response carries the insights patch); goals come from the plan. A payload carrying `withClock: true` (DK-5a) first extends the scene schema with the canonical story-clock fields through the domain's `withStoryClockFields` — never duplicating a marked field the schema already has.
- `story-deck` (`propose_deck`, DK-5a + Wave 5 DK-21c) — apply validates the payload with the registry's `matches` parse gate and supports both Event mode (`cards[]`, preserving existing `tarot`/`activeMode`/`staged`) and Tarot mode (`mode: "tarot"`, `tarotCards[]` appended into `tarot.cards` with fresh ids), auto-enabling `insightsConfig.storyPlanEnabled: true` after a successful write. No wire companion (the bare `{ proposal }` response); reject/422/404 leave `storyPlanEnabled` untouched.
- `message-edit` (`propose_message_edit`, DMT-22) — apply runs the ordinary guarded chat edit over the proposal's frozen source identity on the thread's own branch: the transactional selected-variant + reviewed-base guards refuse a moved selection, a newer edit to the same swipe, a deleted target or a foreign-chat message (the typed 409s / 404), and nothing is written on such a refusal (the row stays pending).
- `message-variant` (`propose_message_variant`, DMT-22) — apply appends and selects a separate swipe through the ordinary add-variant path with DIRECTOR authorship (no model/preset provenance, no prompt trace attached), with the same source/ownership refusals; reject writes only the row's status for both message types.

Body-less except `story-plan`'s optional `{ enableAutoCheck }`; the proposal payload lives in the addressed tool row. The thread must be a chat-owned `sidechat-ooc` thread and the `toolCallId` a proposal row of it — anything else (missing, foreign, non-proposal) is a 404. Only a `pending` proposal resolves: a second apply/reject (double click, second tab) is the 409 `objective_proposal_already_resolved`. **Response:** `{ proposal }` — the record proposal with its final `status` (`applied` / `rejected`), also written back into the tool row so a reload shows the resolution (plus the type's companion data: the refreshed `plan` for `objective`-under-a-plan and `story-plan`, the insights `patch` for `tracker-scene`, and — DMT-22, on an ACCEPTED `message-edit` / `message-variant` resolution only — the optional `message` companion `{ chatId, branchId, message, variants }`: the affected message row + its FULL post-write variant list scoped by chat/branch, so a client merges it into exactly its named message (the canonical ingest refuses a different open conversation or an unloaded message) instead of refetching the whole chat; a rejected message proposal carries no `message`).

### Branch sidechat fork + summary

| Endpoint | Purpose |
|---|---|
| `POST /api/agent/chats/:chatId/branches/:branchId/fork-sidechat` | Copy the branch's ACTIVE sidechat threads + branch plan + story deck onto the target branch |
| `GET /api/agent/chats/:chatId/branches/:branchId/sidechat-summary` | `{ hasSessions, count }` — ACTIVE chat-owned sessions on the branch, for the fork/delete confirms |

**Fork body:** `{ targetBranchId }`. **Response:** `{ copiedThreads: [{ threadId, agentKind }] }` — the kinds the store actually had ACTIVE source threads for. The fork point comes from the target branch row (`parent_branch_id` must name the source): a target that is not a child is the 400 `target_branch_not_child_of_source`, a target that already has an active same-kind thread the 400 `target_branch_thread_active` (nothing is copied, the existing conversation stays). The copy re-keys id references onto the fork's new message ids, so the copy's first RP sync appends nothing for the copied history; frozen text is untouched. The story deck copies under the same rules as the plan (DK-3): a source with no deck row copies nothing, a stored deck — an empty one included — copies verbatim. A missing chat/branch on either side is a 404.

### Stream fields (sidechat threads)

`POST /api/experience-copilot/:threadId/stream` gains `attachedVariants?: Array<{ messageId, variantId }>` — RP variants attached to this sidechat turn as plain pairs; only the `sidechat-ooc` kind reads the field (the other kinds ignore it entirely). The request never carries a `selected` marker — the server reads the RP's own selection at freeze time. A message or variant outside the thread's own chat + branch is the typed 400 `attached_variant_not_in_branch` and nothing is frozen (the user message is not persisted). The pinned-context `PATCH /api/experience-copilot/:threadId/context-links` is reused as-is for the sidechat's `@` pins (characters, personas, lorebooks, scripts, skills), resolved by id at assembly time like every kind's.

The send body may also carry `promptAttachments?: Array<{ presetId: string }>` (identity only); only `sidechat-ooc` reads it, including the Director profile.
Before dispatch, each existing selected preset is dry-assembled into an `<rp_prompt>` reference view and persisted on the originating user message as `{ presetId, displayName, promptText }`.
The frozen text rides that message in the discussion history, subject to normal history-window and compaction rules; editing or deleting the preset or removing a pending chip cannot rewrite it.
Dangling preset IDs are skipped without failing the turn.
On successful completion, the sent preset identities are removed from the currently stored pending links, without affecting other link types; legacy links are not backfilled onto old messages.
A later stale full-replace PATCH can reintroduce a pending link, but a pending link alone never delivers preset material.

---

## Assets

### `POST /api/assets/upload`

Upload an asset (image, audio, or a text file — avatars, gallery images, voice notes, chat-attached files).

**Body:** `multipart/form-data` with file field.

**Response:** `{ assetId: string, url: string, tokenCount?: number }` — `tokenCount` is present only for text files: the server UTF-8-decodes the bytes (BOM stripped) and counts with the default tokenizer once, at upload (`AssetService.upload`); the count rides the attachment so the UI can show `~N tok.` without reading the file again.

**MIME resolution:** browsers report OS-guessed MIME types for text files (a Windows `.csv` arrives as `application/vnd.ms-excel`). `resolveAttachmentUploadMime` (`@vibe-tavern/domain`) is the one shared browser/server rule: a known text extension wins over any non-media reported MIME. `TEXT_MIME_TO_EXT` is the single extension↔MIME table.

### `GET /api/assets/:assetId`

Serve an asset file. **Public** (no auth required — img tags can't send headers).

**Response:** Binary image file with appropriate Content-Type.

---

## Import

### `POST /api/import/json`

Import a character/chat from JSON (SillyTavern or internal format).

**Body:** `importJsonSchema`

```json
{
  "fileName": "Aria.png",
  "jsonText": "{ \"data\": { \"name\": \"Aria\", ... } }",
  "chatId": "chat_1",
  "skipExisting": false,
  "enableImportedRegexProfile": false
}
```

`enableImportedRegexProfile` is optional and defaults to `false` at the server boundary.
When the card contains Regex Rules, the importer creates exactly one atomic character-linked Profile; `true` makes its master switch active immediately, while every member preserves its source enabled/disabled state.
A Regex bundle failure reports zero created Regex and does not fail the character import, while the bundle transaction prevents partial Profile/Rule rows.

**Response:** Import result with created entity IDs.

### `POST /api/import/st-scan`

Scan a SillyTavern data directory for importable content.

**Body:** `{ "directoryPath": "C:\\Users\\user\\SillyTavern\\data" }`

**Response:** List of importable characters, chats, lorebooks, and scripts.

### `POST /api/import/st-directory`

Bulk import from a SillyTavern directory.

**Body:** `{ "directoryPath": "C:\\Users\\user\\SillyTavern\\data" }`

**Response:** Import summary with counts per entity type.

---

## Settings

### `GET /api/settings/ui`

Get the UI settings record (theme, layout prefs, editor toggles).

### `PATCH /api/settings/ui`

Update UI settings (partial patch).

**Body:** partial UI settings object.

`imageDescriptionSetting` is one atomic field, also returned by GET and bootstrap. Omit it to preserve the current value. An adopted setting is `{ "mode": "when_needed" | "always" | "manual_only", "target": { "providerProfileId": string, "model": string } | null }`; `target: null` explicitly clears the target without restoring legacy assignments, while a top-level `null` is the legacy compatibility state. A malformed value returns `400`; an ineligible target returns `422` using only the saved profile and local cached model facts. Neither error applies the rest of the patch.

### Mobile access

### `GET /api/settings/mobile-access`

Get mobile access status, available IP addresses, port, TLS status, and current token if one exists.

The web modal uses this to generate `http(s)://IP:PORT/#token=...` QR/copy URLs. The token is placed in the hash so it is not sent to the server as part of normal navigation; the web app stores it in localStorage and removes the hash from the visible URL.

### `POST /api/settings/mobile-access/regenerate`

Generate or regenerate the mobile access token. Invalidates the previous token immediately; server restart is not required.

### `DELETE /api/settings/mobile-access`

Disable mobile access by revoking the token immediately. Remote `/api/*` access then returns 401 until a new token is generated.

### Model oracle

### `GET /api/settings/model-oracle/status`

Catalog status snapshot — `{ loading, snapshot: { lastSuccessAt, modelCount } | null, error }`. `error` is one of the four displayable contract reasons (`missing-default-proxy` / `fetch-failed` / `invalid-catalog` / `cache-write-failed`) or `null`; a retained snapshot is served together with an error after a failed refresh. Performs no network I/O.

### `POST /api/settings/model-oracle/refresh`

Explicit manual authorization for the keyless OpenRouter catalog download. The body is an empty object — it carries no routing overrides; proxy routing follows the saved `modelCatalogUseProxy` setting and the global default proxy. Concurrent POSTs coalesce into the admitted operation. **Response:** the same status shape as GET.

### `GET /api/settings/model-oracle/events`

SSE (heartbeat every 15 s): `ready` on connect, then `model.oracle` notices — `status` (each time an admitted operation settles), `cache-changed` (`providerProfileIds`; the client refreshes only already-present profiles' cached models), and `effort-fallback` (`{ eventId, providerProfileId, modelId, requested, accepted }`, emitted once for the first learned mapping in its scope). Auth accepts Bearer or the `?token=` query like the other SSE channels. Connections never own or cancel the underlying catalog operation.

---

## Debug

### `POST /api/debug/send-log`

Submit a debug log for troubleshooting.

**Body:** Any JSON (logged to `data/logs/send-debug.log`).

### `GET /api/bootstrap`

Get the bootstrap snapshot — all reference data needed on app startup (chats, characters, personas, presets, providers, UI settings).

**Response:** Full bootstrap object.

### `GET /api/defaults/ai-assistant-prompt`

Get the default system prompt for an AI Assistant mode (used by the Settings prompt editor to show the editable default).

**Query:** `mode` (default `lore_entry`) — any of the [AI Assistant modes](./backend.md#ai-assistant).

**Response:** `{ prompt: string }`.

---

## Backups, restore and storage usage

The backup and storage routes serve the Data section of the settings modal; `apps/web/src/api/backup-api.ts` is its web client.
How the archive, the restore swap at the next start and the live merge work is in [Backend Architecture](./backend.md#backups-restore-and-merge).
Routes: `services/api/src/api/routes/backup.ts` and `services/api/src/api/routes/storage.ts`; the wire shapes are declared once in `services/api/src/api/contract/backup-api.ts` and `services/api/src/api/contract/storage-api.ts`, the request schemas (`backupCreateRequestSchema`, `backupRestoreRequestSchema`, `storageTraceCleanupScopeSchema`, …) in `packages/api-contracts/src/schemas/backup-schema.ts` and `packages/api-contracts/src/schemas/storage-schema.ts`.
Every response carries `Cache-Control: no-store` — an archive can hold API keys, so a browser cache is no place for it.
Every refusal is a `DomainError` through the shared mapping with a stable `error.details.reason`; the web client turns each reason into one sentence (`apps/web/src/api/backup-refusal-key.ts`).
These are ordinary authenticated routes of the real app: every authorized device gets the same answers on all of them, and none carries a direct-local gate (RV-0); `services/api/test/backup-storage-access.test.ts` pins each route for the app's own device and for a token-bearing remote device (RV-17a).
A completed replace staging ends the process: the two restore routes answer first and then exit, after a 1.5 s grace (`RESTORE_EXIT_GRACE_MS`, `services/api/src/api/routes/backup.ts`) — with `RESTART_REQUESTED_EXIT_CODE` (75), the restart request a supervisor reads (`services/api/src/domain/update/update-orchestrator.ts`): the Android launcher starts the server again once, a container with a restart policy comes back, and the standalone desktop build is started again by hand.
The swap happens at the next start.
A merge does not stage and does not exit: it applies to the working installation while the server runs (BR-13, `POST /api/backup/restore` below).
While a completed staging holds that grace, data-changing requests are refused with a named `503` `restore_staged_awaiting_restart` (RV-6), and while a live merge applies, with the named `503` `restore_merge_in_progress` — among them `POST /api/backup`, `DELETE /api/backup/prior-installs/:name` and `POST /api/storage/traces/cleanup`; reads such as the status, the progress and the archives list still answer.
A refused staging never exits: the server keeps serving so another archive can be picked.
The routes the recovery screen uses instead, while a start is refused, are in the [next section](#recovery-mode-a-refused-or-failed-start).

### `POST /api/backup`

Creates a full backup of this install and answers the archive itself, streamed — never buffered as one byte array.
Options live in the JSON body: an absent or empty body means both flags off, and a body that is present must parse and validate.

**Body:** `{ "secretsIncluded": false, "tracesIncluded": false }` — both default to `false`.

**Response:** the `.vtbackup` bytes (`application/zip`) with `Content-Disposition: attachment` and a `vibe-tavern-<timestamp>.vtbackup` file name.

**Non-2xx:** `400` (a body that is not JSON or fails the schema — an unknown field included: the schema is strict, so a misspelled option is refused by name instead of being silently dropped).

### `POST /api/backup/upload`

Starts one chunked upload of an archive to restore; the server issues the id.

**Body:** optional; `{}` (`backupUploadStartRequestSchema`, strict).

**Response:** `{ uploadId }` — the client echoes it on every later call.

**Non-2xx:** `400` (a body that is not JSON or fails the schema).

### `POST /api/backup/upload/:uploadId/chunk?index=<n>&offset=<bytes>`

Appends one chunk; the request body IS the chunk's raw bytes (never base64).
The metadata is parsed and validated before the body is read.
`offset` must equal the staged file's current size — the staged position is keyed on the offset alone, `index` is carried for the wire contract.
One chunk may be at most 16 MiB (`MAX_UPLOAD_CHUNK_BYTES`); the web client sends 8 MiB.

**Response:** `{ stagedBytes }` — the staged file's size after this chunk, the client's next offset.

**Non-2xx:** `400` — `invalid_upload_id`, `invalid_offset`, `empty_chunk`, `chunk_too_large`, or a body that could not be read; `404` `unknown_upload`; `409` `offset_mismatch`, carrying `details.declaredOffset` and `details.currentSize` — a retry of an already-received chunk is the normal resume path, not an error to escalate.

### `POST /api/backup/upload/:uploadId/complete`

Verifies the assembled file against the declared size and the SHA-256 of the whole file (hashed by the server in one streaming pass) and keeps the staged archive for validation.
A size or checksum mismatch removes the staged upload.

**Body:** `{ "size": <bytes>, "sha256": "<64 lowercase hex characters>" }` (strict).

**Response:** `{ uploadId, size, sha256 }`.

**Non-2xx:** `400` — `invalid_upload_id`, `invalid_declared_size`, `invalid_checksum`; `404` `unknown_upload`; `422` — `size_mismatch`, `checksum_mismatch`.

### `POST /api/backup/upload/validate`

Validates one completed upload in full and answers the restore preview (the check order is in [Backend Architecture](./backend.md#restore-step-by-step)).
After a success the extracted set stays staged for the restore; after a refusal the extraction is removed.

**Body:** `{ "uploadId": "…" }` (strict).

**Response:** `BackupValidateWireResponse`:

```json
{
  "vtVersion": "1.5.1",
  "createdAt": "2026-12-11T23:32:53.071Z",
  "entityCounts": { "characters": 12, "personas": 2 },
  "mergeAnalysis": { "characters": { "new": 1, "identical": 10, "conflict": 1 } },
  "secretsIncluded": false,
  "tracesIncluded": false,
  "droppedEntries": [{ "path": "logs/app.log", "reason": "install-local logs" }],
  "directLocal": true
}
```

- `vtVersion`, `createdAt` — from the manifest; `null` for a legacy data-dir zip without one.
- `entityCounts` — rows per root entity of the backup (one count per `ROOT_ENTITIES` root; a missing table counts 0).
- `mergeAnalysis` — per root entity, against THIS install: `new` (only in the backup), `identical` (on both sides, no differing row), `conflict` (on both sides, at least one differing row); roots that are never merged — the traces family, the `assets` pseudo-root — carry zeros.
  For `chats` three more counts ride along — `added`, `branchConflicts`, `chatWideConflicts`: a chat is in `conflict` only for a difference in a branch (a tail beyond the common messages, an edited message) or in the chat itself (its title, its settings), and a chat whose backup is merely older counts as `identical`.
- `secretsIncluded`, `tracesIncluded` — the archive's two flags; both `true` for a legacy zip (it may carry anything).
- `droppedEntries` — every extracted entry the exclusion list removed, with the exclusion's reason.
- `directLocal` — `true` when the request came from the server's own device; the interface shows the restart warning only when it is `false` (RV-0).

**Non-2xx:** `400` — a body that is not JSON or fails the schema, `invalid_staging_path`; `404` `unknown_upload`; `422` — the validator's named refusals: `unsafe_entry`, `duplicate_entry`, `corrupt_archive`, `invalid_manifest`, `newer_format_version` (made by a newer Vibe Tavern), `not_a_backup`, `unlisted_entry`, `missing_entry`, `checksum_mismatch`, `db_missing`, `corrupt_db`, `schema_newer`, `db_upgrade_failed`.

### `POST /api/backup/restore`

Applies a restore of a validated upload.
`mode: "replace"` stages the replace swap: nothing live is written — the restore point, the marker and the staged set land under `backups/`, and the swap is the next start's first step.
`mode: "merge"` applies the merge to the working installation at once (BR-13): the rows in one transaction, the files right after, the outcome recorded — no marker, no exit.
A merge is refused with `409` `merge_while_busy` while a generation or a run is in flight — before any long work, and again right before the write.

**Body:**

```json
{ "uploadId": "…", "mode": "merge", "conflictPolicy": "keep-both" }
```

`conflictPolicy` (`"keep-current"` | `"take-backup"` | `"keep-both"`) is the ONE choice for every conflict: required for a merge, and refused on a replace instead of being silently dropped.

**Response:** `200 { restartRequired: true }` for a replace — then the process stops serving and exits with the restart request code (75); the client shows a non-dismissable restart notice and reloads when the restored server answers.
`200 { restartRequired: false }` for a merge — the server keeps serving, the outcome is already recorded (`GET /api/backup/restore/status`), and the client marks the return and reloads onto it.

**Non-2xx:** `400` — a body that is not JSON or fails the schema; `missing_conflict_policy`; `conflict_policy_on_replace`; `unsupported_restore_mode`; `404` `unknown_upload`; `409` `staging_in_progress` (one staging or one live merge at a time, whichever stager runs), `restore_already_staged` (a completed staging still awaits the exit — a live marker is never replaced, RV-6) and `merge_while_busy` (a generation or a run is in progress); `422` — the validator's named refusals (as for validate), and `merge_apply_failed` (the merge could not be applied — nothing was staged, and on a live merge the working database is exactly as it was); `merge_branch_anchor_lost` (under `take-backup`, a branch only the current side has forks from a message the backup's version of its parent does not have — nothing was written, and `details.branch` carries the branch's label).

### `GET /api/backup/restore/status`

The recorded outcome of the last restore — what the start-up hook wrote to `backups/restore-result.json` at the swap, or a live merge wrote as soon as it landed — read after a restart, or at once after a merge, to say how the restore went.

**Response:** `null` when no outcome is recorded (no swap has ever run, or the file is unreadable), otherwise `PendingRestoreResult`:

```json
{
  "resultVersion": 1,
  "status": "applied",
  "mode": "merge",
  "nonce": "…",
  "restorePoint": "pre-restore-2026-12-11T23-48-02-000Z.vtbackup",
  "reason": null,
  "detail": null,
  "movedAsideDir": "replaced-by-merge-2026-12-11T23-48-20-000Z",
  "appliedCount": 2,
  "finishedAt": "2026-12-11T23:48:21.180Z"
}
```

- `status` — `"applied"`, `"rolled-back"` or `"failed"`.
- `mode` — `"replace"` or `"merge"`; `null` when the outcome was recorded before the marker's mode could be read.
- `restorePoint` — the restore point's file name in `backups/`; `null` for an emergency staging whose current state could not be archived — a restore staged on a healthy server from the archives list has one too (RV-4).
- `reason`, `detail` — null on `applied`; otherwise a stable code with its human text (`swap_failed`, `recovery_incomplete`, a marker refusal such as `corrupt_marker` / `unsupported_marker_version`, or `damaged_marker_start_anyway` — the user's confirmed start over a damaged marker, OF-6).
- `movedAsideDir` — the name of the folder the previous content moved into: `backups/replaced-<timestamp>/` on a replace, `backups/replaced-by-merge-<timestamp>/` on a live merge, set there only when a file operation moved live content aside; `null` when nothing was moved.
- `appliedCount` — how many items were swapped into place; files moved aside are not counted — on a live merge, 1 for the database transaction plus the operations that landed.
- `mergeAccounting` — on an applied merge (RV-11, `services/api/src/domain/backup/merge-accounting.ts`): the effective outcome per kind — entities inserted, overwritten or kept as a second copy, the files moved, the skipped rows with their reasons, the dependents lost and the files the archive promised but did not carry — plus `previewDrift`, the reasons a staged result may differ from the preview; a live merge records no drift reason (it has no copy to overtake); the Data section renders its count lines from it.
- `failedFiles` — on an applied live merge, present only when a file operation did not land: an array of `{ name, reason }`; the rows are merged, and the restore point stays where a replace can use it.
- `libraryChangedAfterCopy` — `true` when a write overtook a replace staging's snapshot (RV-6); the outcome notice says the result may differ from the preview. A live merge never carries it.
- A start that set a damaged marker aside (RV-3b) answers the same `failed` shape with the marker's refusal code, its `detail` naming the set-aside file, and `mode` and `nonce` `null` — the marker could not be read.

### `GET /api/backup/restore/progress`

What a restore preparation is doing right now, for every device the status route answers (OF-13).
A preparation is the validation of an uploaded archive for its preview, a staging, or a live merge: a replace from an upload, a live merge from an upload, a restore from the archives list, the recovery screen's staging.
The record lives in memory alone, in one module (`services/api/src/domain/backup/restore-progress.ts`); it is never stored on disk, and after the restart the recorded outcome stays the truth.
The waiting pages poll this route every second, the loading page's own interval, and derive no step, no order and no state from anything else.

**Response:** `{ "active": false, "staged": false, "operation": null, "mode": null, "phase": null, "elapsedMs": null, "steps": [] }` while nothing runs.
While a preparation runs, `active` is true and the facts ride:

```json
{
  "active": true,
  "staged": false,
  "operation": "upload",
  "mode": "merge",
  "phase": "staging",
  "elapsedMs": 754000,
  "steps": [
    { "step": "extract", "state": "done", "share": null },
    { "step": "checks", "state": "done", "share": null },
    { "step": "database", "state": "done", "share": null },
    { "step": "merge-analysis", "state": "done", "share": null },
    { "step": "restore-point", "state": "running", "share": { "done": 412, "total": 980 } },
    { "step": "retention", "state": "waiting", "share": null },
    { "step": "merge", "state": "waiting", "share": null },
    { "step": "media-ops", "state": "waiting", "share": null }
  ]
}
```

- `operation` — `upload` (the preview validation, the replace staging and the live merge from an upload), `archive-list` or `recovery`.
- `mode` — `replace` or `merge`; `null` while only the preview's validation runs, because nothing is confirmed yet: the page then shows the time and the steps alone and promises nothing about closing the page or the application.
- `phase` — `validating` (the validator's checks over the archive) or `staging` (everything after them).
- `elapsedMs` — milliseconds since the operation began, read from the server's clock at every answer; the page moves the time between two answers and sets it right by each.
- `steps` — the list the server declared for THIS operation and mode, in the order the code runs it.
- `steps[].state` — `done`, `running` or `waiting`, derived from one running mark; exactly one entry is running.
- `steps[].share` — `{ done, total }` on the running entry only, while the step's own loop counts: the zip extraction's file entries, the manifest checksums' entries, the restore point's packed entries; the numbers are read from the loop, never estimated.

The declared lists:

- the preview validation — `extract`, `checks`, `database`, `merge-analysis`;
- a replace from an upload, and a restore from the archives list — `extract`, `checks`, `database`, `restore-point`, `retention`, `marker` (a replace validates without the merge analysis);
- a live merge from an upload — `extract`, `checks`, `database`, `merge-analysis`, `restore-point`, `retention`, `merge`, `media-ops`;
- the recovery staging — `extract`, `checks`, `database`, `marker` (no restore point and no retention can be made there).

From a completed replace staging to the exit the route answers `{ "active": false, "staged": true, "operation": null, "mode": null, "phase": null, "elapsedMs": null, "steps": [] }` for the whole exit grace: the preparation is done and the process is about to exit, and a page that did not confirm the restore learns the completion from it.
A live merge ends with the inactive snapshot: a page that did not confirm it reads the outcome record once and reloads onto it when it changed.
A read like the status route, so the staged hold never refuses it (`services/api/test/restore-hold-middleware.test.ts`); its access is pinned beside the status route's (`services/api/test/backup-storage-access.test.ts`).

### `GET /api/backup/archives`

Lists the archives the Data section shows: automatic backups and restore points.
An ordinary authenticated read — a phone sees the list too.

**Response:** `{ archives: [{ name, size, modifiedAt, archivedAt, kind, manifestKind }], directLocal }` — every `.vtbackup` file directly in `backups/`, newest first by `archivedAt` (then by name), NOT validated here (the chosen one is validated in full when it is staged); `kind` is `"auto-backup"` | `"pre-restore"` | `"other"`, read from the file name; `archivedAt` is when the archive was taken — the stamp in its name when it carries one, otherwise the file's modification time — and is the date both screens show; `modifiedAt` is the file's modification time, ISO UTC; `manifestKind` (OF-7) is what THAT archive's own manifest says it carries — `"full"`, `"db-only"` or `"db-and-files"`, read from the archive's central directory without extracting it and put through the ONE manifest parse (`backup-manifest-parse.ts`), so an automatic copy's row says what THAT copy carries (`auto-` archives written since OF-4 answer `"db-and-files"`, ones written before it `"db-only"`); `null` when the manifest cannot be read or cannot be trusted (an absent one — a legacy or foreign archive —, a malformed archive, a manifest the parse refuses) — the row stays listed and the interface falls back to the sentence that says the content is checked when the copy is chosen.

`directLocal` — the same per-request fact as on validate (RV-0): the interface decides by it whether the restore confirm shows the restart warning.

### `POST /api/backup/archives/restore`

Stages one archive from that list for the restore swap at the NEXT start — on a healthy server through `stageHealthyArchiveRestore` (RV-4); `stageRecoveryRestore` stays the recovery screen's emergency staging.
Any authorized device may call it, like every route of this section (RV-0): staging a restore ends the process, and the confirm's warning says Vibe Tavern must be started again on the device it runs on.

**Body:** `{ "name": "<archive file name, directly in backups/>" }` through `recoveryRestoreRequestSchema` (the recovery screen's request shape: non-empty, ≤ 255 characters, strict).

**Effect on success:** the archive is validated in full and the pending-restore marker is written last with `origin: "recovery"`.
On a healthy server a fresh, verified restore point of the current state is written first (RV-4); it is skipped only when it cannot be made, and then the marker carries `restorePoint: null` — what keeps the data safe is the swap's own rule that nothing is deleted (every current item moves into `backups/replaced-<timestamp>/`).
A `db-and-files` archive (an automatic backup since OF-4) swaps the database and the file roots' content, and a local file inside the roots the copy does not carry moves aside, never deleted; a `db-only` archive (an automatic backup written before OF-4) swaps the database alone.
Only then does the process schedule its exit — with the restart request code (75) — after the same 1.5 s grace as the upload flow's restore.

**Response:** `{ restartRequired: true, name, kind, createdAt }` — `kind` is `full`, `db-and-files` or `db-only` (`full` for a legacy zip without a manifest); `createdAt` comes from the archive's manifest, `null` for a legacy zip.

**Non-2xx:** `400` (a body that is not JSON or fails the schema; `invalid_archive_name` — a schema-valid name that is not a plain `.vtbackup` file name); `404` `archive_not_found`; `409` `staging_in_progress` or `restore_already_staged`; `422` (the validator's named refusals, as for validate); a staging failure outside those named refusals (the disk filled, a refused permission, a held file) answers `500`.

### `DELETE /api/backup/archives/:name`

Deletes one archive from that list.
Any authorized device may call it (RV-0); deleting removes a file of the install.
The name reaches the staging layer's own gate, which refuses anything that is not a plain `.vtbackup` file name before any path is built.

**Response:** `{ deleted: true }`.

**Non-2xx:** `400` `invalid_archive_name`; `404` `archive_not_found`; `409` `protected_by_pending_restore` — an archive a pending restore still needs is never deleted.

### `GET /api/backup/prior-installs`

Lists the folders completed restores moved aside (RV-15): a replace's `backups/replaced-<timestamp>/` and a live merge's `backups/replaced-by-merge-<timestamp>/`, each row with its name, its kind, when it was made, its size and whether it may be removed.
An ordinary authenticated read — a phone sees the list too.

**Response:** `{ priorInstalls: [{ name, kind, replacedAt, bytes, removable, blockedReason }] }` — `name` is the folder's whole name; `kind` is `"install"` (the copy a replace set aside) or `"merge"` (the files a live merge overwrote), read off the name's own pattern; `replacedAt` the stamp the name encodes, as ISO UTC; `bytes` its recursive size (links never followed).
`removable` is `false` only while a pending restore is live (`blockedReason: "protected_by_pending_restore"` — every copy is spared then) or when the entry is a link or a plain file (`"unsafe_prior_install_path"`); otherwise `blockedReason` is `null`.

### `DELETE /api/backup/prior-installs/:name`

Removes one prior install by hand — nothing is ever removed automatically.
The facts are read again right before the removal, so a restore staged between the list and this request makes it refuse.
Any authorized device may call it.

**Response:** `{ deleted: true }`.

**Non-2xx:** `400` `invalid_prior_install_name` (anything but the whole `replaced-<timestamp>` or `replaced-by-merge-<timestamp>` pattern, before any path is built); `404` `prior_install_not_found`; `409` `protected_by_pending_restore`; `422` `unsafe_prior_install_path`.

### `GET /api/storage/usage`

What the install's storage holds — the Data section's bars.
Reads actual bytes and writes nothing.

**Response:** `StorageUsageReport`:

```json
{
  "database": {
    "fileSizeBytes": 1474560,
    "groups": { "chats": 274432, "traces": 32768, "other": 1134592 }
  },
  "dataDir": {
    "folders": [{ "name": "assets", "sizeBytes": 0 }, { "name": "backups", "sizeBytes": 1639367 }],
    "excludedCaches": [{ "name": "kokoro-model-cache", "sizeBytes": 31850496, "reason": "re-downloadable TTS model cache" }],
    "unreadableFolders": []
  }
}
```

- `database.groups` — `dbstat` page sums with each table's indexes attributed back, grouped into `chats`, `traces` and `other` through the inventory's own `ROOT_ENTITIES` rules; a family whose root table holds no rows reports `0` in its group and its pages count under `other`, so the three groups always sum to the whole database image.
- `database.fileSizeBytes` — the size on disk of the database file with its `-wal` and `-shm` sidecars.
- `dataDir.folders` — the data dir's top-level folders, sized recursively, sorted by name; `backups/` is counted like every other folder.
- `dataDir.excludedCaches` — the re-downloadable model caches, listed apart so they never drown the content bars; each with the exclusion list's own reason.
- `dataDir.unreadableFolders` — the top-level folders the walk could not read (a denied permission, a folder that vanished while its tree was walked), sorted by name; empty when the walk was complete.
The database files and other loose root files are in neither list.
One unreadable folder answers a partial `200` (OF-3): the folder's bytes are in no bar and in no cache list, and the whole database section answers as before — a cache folder that cannot be read is named in `unreadableFolders` and appears in neither list.

**Non-2xx:** `507` with `error.details.reason: "storage_failure"` (the `Storage` kind, with `details.code` when the system gave one) — the database could not be measured for the report; the route never answers it as an unnamed error.

### `GET /api/storage/traces/cleanup/preview?scope=all`

The dry run of the trace cleanup: writes nothing.

**Query:** `scope=all`, or `scope=olderThan&olderThanDays=<integer 1…36500>` — parsed through the same schema the run's body nests; a missing, malformed, or out-of-range `olderThanDays` (beyond the representable date range) is a named `400`, never silently treated as `all` and never a silent `Invalid Date`.
Unknown query parameters are ignored.

**Response:** `TraceCleanupPreview` — `{ scope, traceCount, estimatedFreeableBytes, deferredChunkBytes, previewToken }` (plus `olderThanDays` for `olderThan`): the number of traces the scope resolves to, the compressed bytes freed now, the chunk space held back while the trace-storage v2 pass repairs legacy references (never claimed as freeable now), and the digest of the resolved id set — the token that binds the run's confirmation to exactly this set.

**Non-2xx:** `400` (a scope that fails the schema).

### `POST /api/storage/traces/cleanup`

Deletes prompt traces on the user's explicit request — traces only: never a chat, a message or a branch — reclaims their chunks, and runs the explicit `VACUUM`.
Nothing cleans up automatically.
An empty scope runs nothing at all (no `VACUUM`) and answers zeros.

**Body:** `{ "scope": { "scope": "all" }, "previewToken": "<the preview's token>" }` or `{ "scope": { "scope": "olderThan", "olderThanDays": 30 }, "previewToken": "…" }` (`storageTraceCleanupRunSchema`, strict — unknown fields are refused).
The server re-resolves the scope and refuses with `409` and the stable reason `preview_stale` unless its digest matches the token: exactly the set the user's preview showed is deleted (RV-14) — a trace saved between the preview and the confirmation is never silently swept in.

**Response:** `TraceCleanupResult` — the preview's fields plus `deletedTraceCount`, `chunkReclaimFailed` and `compaction`: `vacuumed` (the explicit `VACUUM` ran), `failed` (with `error` — the deletion is already committed, the space is not freed yet), or `skipped` (an empty scope ran nothing).
The result's `estimatedFreeableBytes` is what the run really released (OF-2): a reclamation of the chunks that lost a part is not counted as freed and `chunkReclaimFailed` is `true` (the rest is reclaimed after the next restart); while the trace-storage v2 conversion is in flight the result keeps the preview's numbers and the flag is `false`.

**Non-2xx:** `400` (a body that is not JSON or fails the schema — including a missing or empty `previewToken` and an out-of-range `olderThanDays`); `409` with `error.details.reason: "preview_stale"` (the confirmed set no longer matches the current one).

---

## Data directory (the library's folder and a portable copy)

The surface Settings → Data uses to move the library, connect another one and publish a portable copy (AD-040; the rules are in [the backend architecture](backend.md#data-directory)).
The wire shapes are declared once in `packages/api-contracts/src/schemas/data-directory-schema.ts` and `data-directory-recovery-schema.ts`; the contract's names are re-exported by `services/api/src/api/contract/data-directory-api.ts`.
Answers carry counts, bytes, paths and stable refusal codes — never a sentence, a token, a key or a file's contents; the interface owns the sentences, one per code.

**The guard.** `/api/data-directory/*` and `/api/fs/*` answer only a direct local request (`requireDirectLocal`, one predicate with the recovery and mobile-access gates): a remote client gets the local gate's refusal, whatever token it holds.
An unknown `/api` path that no route answered gets the API's own 404 JSON, never the SPA shell (DS-18).

### `GET /api/data-directory/capability`

What this launch can do with the data folder — the Data block's ground truth.
The managed arm carries `installKind`, the `activeLocation` with its kind, the staged `pendingSwitch`, the `previousLocation`, the `override`'s provenance, the settings fallback and `portableCopyAvailable`; the unavailable arm names the unmanaged channel (Docker, a dev launch, Android); the local gate answers `remote` for a non-local client.

### `POST /api/data-directory/inspect`

Body: `{ action: "move" | "connect" | "portable", path }` — the ONE preview a candidate target goes through; nothing is written to the target.
A safe target answers the counts, the bytes (`sourceBytes`, `requiredBytes`, `freeBytes`, `programBytes`, `dataBytes`), the backups that would stay behind, and mints an opaque `previewId` bound server-side to this action and the target's baseline facts.
A refused target answers a named `code` of the shared refusal vocabulary — the current, nested, in-use, application, link-escape, unavailable, damaged, newer and unwritable families, with the occupied target and the insufficient capacity among them.
`freeBytes` is the free space of the target or of its nearest existing ancestor (DS-17); `null` when the volume cannot answer.

### `POST /api/data-directory/confirm`

Body: `{ previewId }` and nothing else — the schema is strict, a path key is refused on the wire: the user confirms what she was shown.
`accepted` mints the `operationId` and states `restartRequired` (true for a move or a connect, false for a portable copy); `refused` names `folder_changed` (the target changed after the preview), `preview_unknown` or `busy`.

### `POST /api/data-directory/operations/status` and `POST /api/data-directory/operations/cancel`

Body: `{ operationId }` — the lifecycle is keyed by the confirmation's id and nothing else; the operations are process-scoped.
The status carries the phase, the file and byte counters, the active and pending locations and the restart requirement; its terminal arms are `completed`, `stopped` (both folders unchanged), `failed` (the cause and the partial copy's path) and `unknown`.
Cancel answers `cancel_requested` — the operation stops at the next phase boundary — or refuses `operation_not_cancellable` once the library is published: a published library is never un-published.

### `POST /api/data-directory/switch/cancel`

Body: `{ operationId }` — the capability's `pendingSwitch.operationId`.
`cancelled` clears the pending choice and leaves the active location untouched; an id that binds no pending switch refuses `switch_unknown`.

### `POST /api/data-directory/override/remove`

Body: empty — the action is bound to this installation's own override, never to a path.
First the override's root is recorded as the active location (its refusal is the answer, and the variable stays); then `VIBE_TAVERN_DATA_DIR` leaves the user-level Windows environment.
`accepted` carries the recorded location; a machine-level variable refuses `override_machine_env` and is never touched.

### The recovery-mode routes (a refused start)

Served by the recovery app beside its own backup-recovery routes, under the same local guard.
`GET /api/data-directory/recovery/status` — the state the boot refused with (`location_missing` for a folder on a drive that is not connected) with the facts its sentences need — the folder, the settings file, the previous and the default locations — and the `actions` it offers; on a first use it is the choice with the detected library's facts and sizes.
`POST /api/data-directory/recovery/action` — Body: `{ action, confirm? }`.
`retry` re-runs the boot in this process (`restartRequired: false`); `find_folder` opens the chooser and answers `no_selection` when it is cancelled; the two-step actions demand `confirm: true` — `false` refuses `confirmation_required`; an action that starts a copy (`copy_here`) answers the `operationId`.

### `POST /api/fs/open-path`

Body: `{ path }` — opens ONE client-named existing absolute directory in the operating system's file manager (the "open the copy's folder" action); a relative or missing path is refused.
Its sisters under the same gate: `POST /api/fs/native-dialog` (the system folder dialog) and `POST /api/fs/open-data-dir` (the data directory).

---

## Recovery mode (a refused or failed start)

Served by the recovery app (`services/api/src/server/recovery-app.ts`) instead of the real API while a start is refused or failed (AD-033): the same process, the same port, the same static bundle; the database is never opened, so no mobile token is checked and these routes never answer 401.
The error mapping (`recoveryErrorResponse`) maps `DomainError`s through the shared table — 400 (Validation), 404 (NotFound), 409 (Conflict), 422 (Unprocessable), 499 (Cancelled), 500 (Internal), 502 (Provider) — except that an Unauthorized kind answers **403**, never 401 (the web client's single fetch seam reads a 401 from this API as a dead mobile token and raises the "session revoked" screen); anything that is not a `DomainError` answers 500 `{ error: { kind: "Internal", message } }`.
Every response carries `Cache-Control: no-store`.
The wire shapes are declared once in `services/api/src/api/contract/recovery-api.ts`; the restore request schema and the token header's name live in `packages/api-contracts/src/schemas/recovery-schema.ts`.

**The guard (shared by every route below).** Who may call: only a direct local request — ONE predicate, `isDirectLocalRequest` (`services/api/src/domain/mobile-access/direct-local.ts`: a loopback socket, a loopback host name in the URL, no forwarding header) — reached through the same remote-address and origin-guard middlewares the real app mounts.
The origin guard's allowed headers name the token header (`RECOVERY_TOKEN_HEADER` rides in the guard's `Access-Control-Allow-Headers` beside `Content-Type` and `Authorization`), so in a split-origin deployment the browser's preflight for the three action routes is granted and the POST is not blocked while the GET routes work.
The action routes (`restore`, `retry`, `start-anyway`) additionally demand the per-process recovery token in the `X-VT-Recovery-Token` header (`RECOVERY_TOKEN_HEADER`), compared in constant time; the token is created once per recovery app and handed out only in the local status answer.
A non-local peer gets `403 { error: { kind: "Forbidden", message } }` carrying none of the reason, the token or the list — and no `details`.
A LOCAL peer whose token is missing or wrong gets the same 403 shape with `details: { reason: "token_mismatch" }` and the same message ("This recovery action requires the recovery token from the status endpoint.") — the screen can tell an operator with a stale token (the application was restarted, the tab was not reloaded) apart from a remote viewer.
The token does not stop a request the predicate itself admits: a relayed request that the predicate cannot see (a reverse proxy on the same host) receives the token through the status and can act — the predicate is the boundary for that, not the token.
A recovery app built without actions (none of today's wirings) serves a read-only status without `actionToken`/`lastRestore`, with `refusedOverDamagedMarker` derived from the failure alone, with `startAnyway` answering `{ available: false, evidence: null }`, and no action routes.

### `GET /health` (recovery mode)

Answers **503 for everyone**: a 200 is what "the app is usable" looks like to a poller, and recovery mode is not usable — the repository's own `/health` poller, `scripts/smoke-npm-install.ts`, waits until `/health` answers `response.ok`.
And **no `Retry-After`**: nothing is still coming, so a poller must not be told to wait — the loading page's poll reloads on this shape instead of spinning forever.

**Response:** `{ ok: false, service: "vibe-tavern-api", error: "Server could not start — recovery mode", recovery: { stage, storageUpdate, storeOpened } }` — the minimal object the loading page keys on (`stage`: `"restore-point"` or `"boot"`; `storageUpdate`: `"not-reached"` / `"refused"` / `"approved"` / `"not-needed"`; `storeOpened`: boolean).

### `GET /api/recovery/status`

What happened, for a local peer (no token needed to read; the token is handed out here).

**Response:** `{ ok: false, recovery: { failure, appVersion, bootStartedAt, actionToken, lastRestore, refusedOverDamagedMarker, startAnyway } }` (`RecoveryStartAnywayChoice`, `services/api/src/api/contract/recovery-api.ts`, is the shape of `startAnyway`):

- `failure` — the typed `StartupFailure` (`services/api/src/server/startup-failure.ts`); its wire shape is declared by `recoveryStartupFailureSchema` (`packages/api-contracts/src/schemas/recovery-schema.ts`), and a test parses the real status response's failure with it (`services/api/test/recovery-app.test.ts`) so the server's shape and the contract cannot drift — at runtime nothing validates it today.
- `failure.stage` and `failure.storageUpdate` — `"restore-point"` or `"boot"`; `"not-reached"` / `"refused"` / `"approved"` / `"not-needed"`.
- `failure.storeOpened` — true from the moment the database FILE was opened in this process: `createDb` fires its `onOpened` callback right after the handle exists (`packages/db/src/db-connection.ts`), BEFORE migrations and the storage update run inside the same open, so a failure in there reads as opened (SU-12/A1).
- `failure.storeReady` — true once that open completed; between the two the update's work has written but the boot is not through the open.
- `failure.restoreAtThisStart` — what the pending-restore hook did at THIS start: `{ status: "applied" | "rolled-back" | "failed", reason: string | null }`, or null when no marker existed; it rides on a refusal too, because the hook runs before the gate — a refusal right after an applied swap never says the data was untouched.
- `failure.restorePointPath` — string | null, the storage update's complete restore point when this start made or reused one.
- `failure.reason` and `failure.errorName` — the technical text and the error's class name.
- `failure.cause` — one of `disk_full`, `file_locked`, `database_damaged`, `access_denied`, `unknown`, classified from the reason text with that order of precedence (a reason carrying two causes resolves to the earlier one — a lock or damage outranks a refused permission; `disk_full` also matches SQLite's own full-disk message, `database or disk is full` — `SQLITE_FULL`).
- `appVersion` — the running server's version, or null when unknown.
- `bootStartedAt` — ISO UTC, when THIS process began its start; how the screen tells that a recorded restore outcome belongs to THIS start.
- `actionToken` — the per-process token the action routes demand.
- `lastRestore` — the recorded outcome of the swap at the last start (`backups/restore-result.json`), or null; `{ status: "applied" | "rolled-back" | "failed", finishedAt, reason, ... }` (`PendingRestoreResult`, `services/api/src/server/pending-restore.ts`).
- `refusedOverDamagedMarker` — boolean (OF-9): THIS start was refused over a pending-restore marker the hook could not act on — this start's own outcome (`failure.restoreAtThisStart`) was `failed` with one of the damaged-marker reasons (`corrupt_marker`, `unsupported_marker_version`, `unsupported_restore_mode`, `unsupported_marker_kind`, `unsafe_marker_path`). The recovery screen reads it to replace the Retry instruction, which cannot help there; the read-only app derives it from the failure alone.
- `startAnyway` — `{ available: boolean, evidence: string | null }` (OF-6): whether the screen may offer the confirmed Start anyway right now. `available` is true exactly when all four hold: this start's own outcome (`failure.restoreAtThisStart`) was `failed` with a damaged-marker reason (`corrupt_marker`, `unsupported_marker_version`, `unsupported_restore_mode`, `unsupported_marker_kind`, `unsafe_marker_path`); the marker on the disk is still one the hook cannot act on; the live database file stands and swap material the disk cannot explain exists (`findDamagedMarkerChoice`); and the store was never opened with no exit pending. `evidence` is the disk fact that stands unexplained (a technical sentence, never shown to the user) and rides only with a standing offer.

**Non-2xx:** `403` for a non-local peer (the guard above).

### `GET /api/recovery/backups`

What can be staged from `backups/` right now, for a local peer; the route reads no token.

**Response:** `{ backups: [{ name, size, modifiedAt, archivedAt, kind, manifestKind }] }` — every `.vtbackup` FILE directly in the backups folder, newest first by `archivedAt` (then by name), NOT validated here (the chosen one is validated in full when it is staged); `kind` is `auto-backup` | `pre-restore` | `other`, read from the file name; `archivedAt` is when the archive was taken (the stamp in its name when it carries one, otherwise the file's modification time) — the same list the Data section's archives block reads, `manifestKind` included (OF-7: what THAT archive's own manifest says it carries — `"full"`, `"db-only"` or `"db-and-files"`, read without extracting; `null` when the manifest cannot be read or trusted, the row kept and the interface falling back to the checked-when-chosen sentence).

**Non-2xx:** `403` for a non-local peer.

### `GET /api/recovery/restore/progress`

The same record as `GET /api/backup/restore/progress`, for a local peer: the restore dialog polls it every second while its staging request is in flight, so the user sees the running time and the steps instead of one static sentence (OF-13).
The recovery staging declares `extract`, `checks`, `database`, `marker`.

**Response:** the progress record's shape; `active` only while the recovery staging runs.

**Non-2xx:** `403` for a non-local peer (the guard above).
The read-only recovery app, built when no action can be taken, answers the same path ungated and always inactive: no staging can run there.

### `POST /api/recovery/restore`

Stage one archive already in `backups/` for the replace-restore swap at the NEXT start.
Guard: local peer + token, then the exit window, then the body, then the staging — a refusal before the staging never schedules the exit, so the server keeps serving and the user can pick another archive.

**Body:** `{ "name": "<archive file name, directly in backups/>" }` through `recoveryRestoreRequestSchema` (non-empty, ≤ 255 characters, strict).
A body that is not JSON or fails the schema → `400 Validation`.

**Effect on success:** the archive is validated in full and the pending-restore marker is written last with `origin: "recovery"` and a null restore point (no fresh restore point — there is none to make); only then does the process schedule its own exit through the updater's path — with the restart request code (75), as every staged restore — after a 1.5 s grace window so this answer flushes first (`RESTORE_EXIT_GRACE_MS`, `services/api/src/api/routes/backup.ts`).
From the completed staging to the exit NOTHING else is accepted: in that window a second restore, a retry or a start-anyway answers `409 Conflict` with `error.details.reason` `exit_scheduled` — a second archive would be killed mid-extraction or overwrite the staged marker, and a retry would run the start while the exit is pending.
The exit awaits ONE bounded step (SU-12/A2): `shutdownAfterUpdate(actions.stopServer, actions.exit, { outcome: "restore" })` — `stopServer` is `stopRuntimeServer`, whose single await runs the listener stop, the runtime teardowns and the SOCKS-bridge cleanup together, all under one ten-second deadline `STOP_SERVER_DEADLINE_MS` (`services/api/src/domain/update/update-orchestrator.ts`); when it passes, one log line names the step and the exit continues, so the screen's "the application will close" stays true.
The signal-driven shutdown (Ctrl+C, `gracefulShutdown`) bounds each of its two awaited steps the same way through `SHUTDOWN_STEP_DEADLINE_MS`.
An unreadable CURRENT database no longer refuses by itself (owner decision 2026-12-08): the schema comparison falls back to the application's own migrations — the newest entry's `when` and the entry count of the migrations folder's journal, read through `readApplicationMigrationJournal` (`services/api/src/server/migration-journal-file.ts`).
A copy newer than the application still refuses with `schema_newer`; `running_journal_unreadable` remains only when the fallback fails too.

**Response:** `{ restartRequired: true, name, kind, createdAt }` — `kind` is `full`, `db-and-files` or `db-only` (`full` for a legacy zip without a manifest); `createdAt` comes from the archive's manifest, null for a legacy zip.

**Non-2xx:** `403` (non-local peer — no `details`; local peer with a missing or wrong token — `details.reason` `token_mismatch`); `400` (body not JSON / schema refusal; a schema-valid name that is not a `.vtbackup` file directly in `backups/` — the staging layer's `invalid_archive_name` refusal); `404` (`archive_not_found`); `409` (`staging_in_progress` — one staging at a time; `exit_scheduled` — a staged restore awaits its exit, nothing is accepted in the window); `422` (the validator's named refusals — `running_journal_unreadable` now only when the fallback above fails too); a staging failure OUTSIDE those named refusals (the disk filled, a refused permission, a held file) answers the same 422 with `error.details.reason` `staging_failed` and `error.details.cause` classified by `classifyStartupCause` — one of `disk_full`, `file_locked`, `access_denied`, `unknown` (SU-11/P); `500`.

### `POST /api/recovery/retry`

Run the start again in this same process (AD-033).
Guard: the same local-peer + token gate as the restore, then the exit window (`409` `exit_scheduled`, as for the restore); the request body is not read.
The 202 goes out BEFORE the retry runs — a start takes seconds to minutes, and the loading page (put back into the handler first) is already the progress display.

**Response:** `202 { accepted: true }`.

**Non-2xx:** `403` (the guard — the same `token_mismatch` shape as the restore); `409 Conflict` with `error.details.reason` `exit_scheduled` (a staged restore awaits its exit), `retry_not_safe` (the failed attempt already opened the store — a same-process retry is not safe; start the application again) or `retry_in_progress` (one rerun at a time — the flag is the one the start-anyway route below holds too, so a start asked for by either route blocks the other; it clears even if the action ever threw synchronously, so a broken action cannot lock the route).

### `POST /api/recovery/start-anyway`

The confirmed Start anyway over a damaged pending-restore marker (OF-6 — the owner's decision of 2026-12-13, with an explicit confirmation by the user): the user is not kept out of an install whose disk cannot tell whether a swap began.
Guard: the same local-peer + token gate as the restore and the retry, then the exit window, then the store precondition (`409` `retry_not_safe`, as for the retry), then this start's own outcome (`409` `start_anyway_unavailable` when the failed start was not a refusal over a damaged marker — a stale screen cannot act on a state the offer never stood for), then the rerun flag (`409` `retry_in_progress`, the flag the retry route holds); the request body is not read.
The action moves exactly one thing: the disk is read again now (`findDamagedMarkerChoice` — the marker still damaged, the live database file present, swap material the disk cannot explain), the damaged marker is set aside by a rename through the ONE set-aside the boot's own damaged-marker rule uses (`backups/pending-restore.json.set-aside-<timestamp>`, never deleted), and the outcome is recorded `failed` with the reason `damaged_marker_start_anyway` — what the Data section shows as the sentence that says the replacement may have reached the database.
Nothing else moves: the replaced folder, the staged extraction and every other file are left as they are by the action.
The answer waits for the action — a failed set-aside must answer its named `422`, never a 202 whose work then fails — and only then runs the start again in this same process through the retry seam, under the retry route's own contract (the loading page is already the progress display).

**Response:** `202 { accepted: true }`.

**Non-2xx:** `403` (the guard — the same `token_mismatch` shape); `409 Conflict` with `error.details.reason` `exit_scheduled`, `retry_not_safe`, `start_anyway_unavailable` (this start was not refused over a damaged marker, or the marker no longer stands over swap material the disk cannot explain — use Retry or start the application again) or `retry_in_progress`; `422` with `error.details.reason` `set_aside_failed` (the marker could not be renamed — it stays under its own name, nothing was recorded, and the recovery screen stays).

### Every other `/api/*` path (recovery mode)

Any method: the same structured 503 the loading placeholder answers while the runtime initializes — `{ ok: false, service: "vibe-tavern-api", error: "Server is still starting up" }` with `Retry-After: 2`.
Registered before the static mount, so API traffic never falls into the SPA fallback.
