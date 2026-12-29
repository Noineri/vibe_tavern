// ────────────────────────────────────────────────────────────────────────────
// Chat notifications — typed server→browser background events (W7 / SPC-7a)
// ────────────────────────────────────────────────────────────────────────────
// Per-chat SSE channel (GET /api/chats/:chatId/events, see
// services/api/.../chat-events-feature.ts) forwards these as
// `writeSSE({ event: kind, data })`. Auto-summary is the first producer; the
// transport is intentionally generic so future background events (script-error,
// insights-done, scene-ready…) ride the same channel by adding a variant of
// `ChatNotification` — no new endpoint.
//
// Lives in `packages/domain` (not services/api) so the EventMap augmentation is
// visible to EVERY workspace's typecheck. A `declare module` in a consuming
// package only augments for that package's compilation unit — cross-package
// consumers (apps/web) would not see the merged key. Keeping it next to the
// core EventMap is also more honest: this is an event definition.
// ────────────────────────────────────────────────────────────────────────────

import type { ChatSummarySource } from "./platform-constants.js";

/** In-memory active summary attempt metadata shared across snapshots and SSE events. */
export interface ActiveSummaryAttempt {
  readonly chatId: string;
  readonly attemptId: string;
  readonly source: ChatSummarySource;
  readonly startedAt: number;
  readonly from: number;
  readonly to: number;
  readonly label: string;
}

/** Scoped point-in-time snapshot paired with the monotonic ordering watermark. */
export interface ActiveSummarySnapshot {
  readonly watermark: number;
  readonly active: readonly ActiveSummaryAttempt[];
}

/**
 * Per-chat background notification, discriminated by `kind`. Carried over the
 * reusable SSE event channel. Each variant carries `chatId` so the route can
 * filter per-subscriber without unpacking the payload.
 *
 * The auto-summary lifecycle the badge mirrors: `summary.started` when
 * generation actually begins (after the enabled / provider / model / enough-
 * messages checks pass), `summary.generated` on success, `summary.failed` if
 * the generation throws. Skip paths (disabled config, no provider, too few
 * messages) emit nothing — there is nothing for the user to see.
 */
export type ChatNotification =
  | {
      readonly chatId: string;
      readonly kind: "summary.started";
      readonly source?: ChatSummarySource;
      readonly attemptId?: string;
      readonly seq?: number;
    }
  | {
      readonly chatId: string;
      readonly kind: "summary.generated";
      readonly summaryId: string;
      readonly label: string;
      readonly source?: ChatSummarySource;
      readonly attemptId?: string;
      readonly seq?: number;
    }
  | {
      readonly chatId: string;
      readonly kind: "summary.failed";
      readonly source?: ChatSummarySource;
      readonly attemptId?: string;
      readonly seq?: number;
    }
  | {
      readonly chatId: string;
      readonly kind: "summary.cancelled";
      readonly source: "manual";
      readonly attemptId?: string;
      readonly seq?: number;
    }
  | { readonly chatId: string; readonly kind: "queue.updated" }
  | {
      readonly chatId: string;
      readonly kind: "openrouter.quota.updated";
      readonly providerProfileId?: string;
      readonly branchId?: string | null;
      readonly purpose?: string;
    };

/**
 * Augment the core EventMap with the notification event. Relative module path
 * (`./event-bus.js`) resolves in-package — this file sits next to event-bus.ts.
 */
declare module "./event-bus.js" {
  interface EventMap {
    "chat.notification": ChatNotification;
  }
}
