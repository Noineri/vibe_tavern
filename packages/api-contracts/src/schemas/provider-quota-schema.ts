import { z } from "zod";
import {
  OPENROUTER_KEY_LIMIT_STATE,
  PROVIDER_BALANCE_KIND,
  PROVIDER_BALANCE_UNIT,
  PROVIDER_QUOTA_KIND,
  PROVIDER_QUOTA_NONE_REASON,
  PROVIDER_QUOTA_WINDOW_KIND,
  QUOTA_POLL_INTERVAL_MINUTES_MAX,
  QUOTA_POLL_INTERVAL_MINUTES_MIN,
  normalizeOpenRouterMoney,
} from "@vibe-tavern/domain";

/**
 * Canonical UTC instant: ISO-8601, always `Z`, always millisecond precision.
 * Exactly what `Date.prototype.toISOString()` emits — adapters normalize every
 * vendor timestamp (epoch ms, offset ISO, fractionless ISO) through a Date, so
 * anything that reaches the wire in another shape is a normalization bug.
 */
export const canonicalUtcInstantSchema = z.string().datetime({ offset: false, precision: 3 });

const CANONICAL_DECIMAL = /^-?(0|[1-9]\d*)(\.\d{1,8})?$/;
const OPENROUTER_SIGNED_DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const NEGATIVE_ZERO = /^-0(\.0+)?$/;

/** Non-negative canonical OpenRouter USD amount string (arbitrary precision, no trailing fraction zeroes). */
export const openRouterNonNegativeUsdSchema = z.string().refine(
  (value) => {
    try {
      return normalizeOpenRouterMoney(value) === value;
    } catch {
      return false;
    }
  },
  { message: "Expected a canonical non-negative OpenRouter decimal string (no trailing fraction zeroes, no exponent, no -0)" },
);

/**
 * Money as a canonical decimal STRING — it never round-trips through a float.
 *
 * Rejects leading-zero padding (`007.5`), `-0` in any spelling, exponent
 * notation, and anything past 8 fractional digits. That last bound is the
 * float-artifact tripwire: a value like `0.30000000000000004` can only come
 * from an adapter doing arithmetic on a parsed number instead of passing the
 * vendor's own string through.
 */
export const canonicalDecimalSchema = z.string().refine(
  (value) => CANONICAL_DECIMAL.test(value) && !NEGATIVE_ZERO.test(value),
  { message: "Expected a canonical decimal string (no exponent, no padding, no -0, ≤8 fractional digits)" },
);

/** Signed plain decimal string for OpenRouter `/key` USD fields (supports high vendor precision). */
export const openRouterKeyMoneySchema = z.string().refine(
  (value) => OPENROUTER_SIGNED_DECIMAL.test(value) && !NEGATIVE_ZERO.test(value),
  { message: "Expected a plain OpenRouter decimal string (no exponent, no padding, no -0)" },
);

const openRouterPositiveUsdSchema = z.string().refine(
  (value) => OPENROUTER_SIGNED_DECIMAL.test(value) && !value.startsWith("-") && /[1-9]/.test(value),
  { message: "Expected a positive plain OpenRouter decimal string" },
);

export const openRouterKeyLimitStateSchema = z.nativeEnum(OPENROUTER_KEY_LIMIT_STATE);

const openRouterKeyLimitedSchema = z.object({
  state: z.literal(OPENROUTER_KEY_LIMIT_STATE.limited),
  remainingUsd: openRouterKeyMoneySchema,
  limitUsd: openRouterPositiveUsdSchema.nullable(),
  reset: z.string().min(1).nullable(),
}).strict();

const openRouterKeyUnlimitedSchema = z.object({
  state: z.literal(OPENROUTER_KEY_LIMIT_STATE.unlimited),
  remainingUsd: z.null(),
  limitUsd: z.null(),
  reset: z.string().min(1).nullable(),
}).strict();

const openRouterKeyUnknownSchema = z.object({
  state: z.literal(OPENROUTER_KEY_LIMIT_STATE.unknown),
  remainingUsd: z.null(),
  limitUsd: openRouterPositiveUsdSchema.nullable(),
  reset: z.string().min(1).nullable(),
}).strict();

export const openRouterKeySpendLimitSchema = z.discriminatedUnion("state", [
  openRouterKeyLimitedSchema,
  openRouterKeyUnlimitedSchema,
  openRouterKeyUnknownSchema,
]);

export const openRouterFreeModelDailyRequestsSchema = z.object({
  limit: z.number().int().min(0),
  used: z.number().int().min(0),
  remaining: z.number().int().min(0),
}).strict();

export const openRouterKeyQuotaSchema = z.object({
  spendLimit: openRouterKeySpendLimitSchema,
  freeModelDailyRequests: openRouterFreeModelDailyRequestsSchema.optional(),
}).strict();

export const providerQuotaWindowKindSchema = z.nativeEnum(PROVIDER_QUOTA_WINDOW_KIND);
export const providerBalanceKindSchema = z.nativeEnum(PROVIDER_BALANCE_KIND);
export const providerBalanceUnitSchema = z.nativeEnum(PROVIDER_BALANCE_UNIT);
export const providerQuotaNoneReasonSchema = z.nativeEnum(PROVIDER_QUOTA_NONE_REASON);

export const providerQuotaWindowSchema = z.object({
  kind: providerQuotaWindowKindSchema,
  label: z.string(),
  usedPercent: z.number().min(0).max(100),
  /** Null only for windows that genuinely never reset (a spend cap). */
  resetsAt: canonicalUtcInstantSchema.nullable(),
}).strict();

export const providerBalanceAmountSchema = z.object({
  kind: providerBalanceKindSchema,
  unit: providerBalanceUnitSchema,
  amount: canonicalDecimalSchema,
  primary: z.boolean(),
}).strict();

const openRouterAccountBalanceSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.enum(["fresh", "stale"]),
    availableUsd: openRouterNonNegativeUsdSchema,
    observedAt: canonicalUtcInstantSchema,
  }).strict(),
  z.object({ state: z.literal("unavailable") }).strict(),
]);

const windowedSnapshotSchema = z.object({
  kind: z.literal(PROVIDER_QUOTA_KIND.windowed),
  providerProfileId: z.string().min(1),
  capabilityId: z.string().min(1),
  capabilityVersion: z.number().int().min(1),
  observedAt: canonicalUtcInstantSchema,
  /** MAY be empty: an OpenRouter key with no spend cap has nothing to window. */
  windows: z.array(providerQuotaWindowSchema),
  balances: z.array(providerBalanceAmountSchema).min(1).optional(),
  openRouterKey: openRouterKeyQuotaSchema.optional(),
  openRouterAccountBalance: openRouterAccountBalanceSchema.optional(),
}).strict();

const balanceSnapshotSchema = z.object({
  kind: z.literal(PROVIDER_QUOTA_KIND.balance),
  providerProfileId: z.string().min(1),
  capabilityId: z.string().min(1),
  capabilityVersion: z.number().int().min(1),
  observedAt: canonicalUtcInstantSchema,
  balances: z.array(providerBalanceAmountSchema).min(1),
}).strict();

const noneSnapshotSchema = z.object({
  kind: z.literal(PROVIDER_QUOTA_KIND.none),
  providerProfileId: z.string().min(1),
  reason: providerQuotaNoneReasonSchema,
}).strict();

function checkWindows(windows: ReadonlyArray<{ kind: string }>, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  windows.forEach((window, index) => {
    if (seen.has(window.kind)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["windows", index, "kind"],
        message: `Duplicate window kind "${window.kind}" — a snapshot carries at most one window per kind`,
      });
    }
    seen.add(window.kind);
  });
}

function checkBalances(balances: ReadonlyArray<{ kind: string; primary: boolean }>, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  balances.forEach((balance, index) => {
    if (seen.has(balance.kind)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["balances", index, "kind"],
        message: `Duplicate balance kind "${balance.kind}" — a snapshot carries at most one row per kind`,
      });
    }
    seen.add(balance.kind);
  });

  const primaries = balances.filter((balance) => balance.primary).length;
  if (primaries !== 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["balances"],
      message: `Expected exactly one primary balance, found ${primaries}`,
    });
  }
}

/**
 * The full snapshot union. Cross-field rules live on the union rather than the
 * members because `z.discriminatedUnion` only accepts plain objects — a
 * `.superRefine()`ed member is a ZodEffects and cannot be discriminated.
 */
export const providerQuotaSnapshotSchema = z
  .discriminatedUnion("kind", [windowedSnapshotSchema, balanceSnapshotSchema, noneSnapshotSchema])
  .superRefine((snapshot, ctx) => {
    if (snapshot.kind === PROVIDER_QUOTA_KIND.windowed) {
      checkWindows(snapshot.windows, ctx);
      if (snapshot.balances) checkBalances(snapshot.balances, ctx);
      if (snapshot.openRouterKey && snapshot.capabilityId !== "openrouter") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["openRouterKey"],
          message: `OpenRouter key facts are only valid for capabilityId "openrouter", got "${snapshot.capabilityId}"`,
        });
      }
      if (snapshot.openRouterAccountBalance && snapshot.capabilityId !== "openrouter") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["openRouterAccountBalance"],
          message: "Account balance is only valid for the OpenRouter capability",
        });
      }
      return;
    }
    if (snapshot.kind === PROVIDER_QUOTA_KIND.balance) {
      checkBalances(snapshot.balances, ctx);
    }
  });

// ─── Config (the user's toggles + the poll period — nothing more here) ─────

const pollIntervalMinutesSchema = z
  .number()
  .int()
  .min(QUOTA_POLL_INTERVAL_MINUTES_MIN)
  .max(QUOTA_POLL_INTERVAL_MINUTES_MAX);

export const windowedProviderQuotaConfigSchema = z.object({
  kind: z.literal(PROVIDER_QUOTA_KIND.windowed),
  displayEnabled: z.boolean(),
  lowQuotaEnabled: z.boolean(),
  lowQuotaRemainingPercent: z.number().int().min(1).max(100),
  resetNotifyEnabled: z.boolean(),
  pollIntervalMinutes: pollIntervalMinutesSchema,
}).strict();

export const balanceProviderQuotaConfigSchema = z.object({
  kind: z.literal(PROVIDER_QUOTA_KIND.balance),
  displayEnabled: z.boolean(),
  pollIntervalMinutes: pollIntervalMinutesSchema,
}).strict();

export const noneProviderQuotaConfigSchema = z.object({
  kind: z.literal(PROVIDER_QUOTA_KIND.none),
}).strict();

export const providerQuotaConfigSchema = z.discriminatedUnion("kind", [
  windowedProviderQuotaConfigSchema,
  balanceProviderQuotaConfigSchema,
  noneProviderQuotaConfigSchema,
]);

/** Body of `PUT /api/providers/:providerId/quota-config`. */
export const updateProviderQuotaConfigSchema = providerQuotaConfigSchema;

// ─── OpenRouter fallback & chat quota read models ───────────────────────────

/** Canonical UTC calendar date (`YYYY-MM-DD`). */
export const utcDaySchema = z.string().regex(
  /^\d{4}-\d{2}-\d{2}$/,
  "Expected UTC day in YYYY-MM-DD format",
).refine(
  (value) => {
    const parsed = Date.parse(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
  },
  "Expected a valid calendar date in YYYY-MM-DD format",
);

/**
 * Fallback local count of VT `:free` / `openrouter/free` / free-catalogue
 * requests sent for the current key revision and UTC day when no current valid
 * OpenRouter `/key` daily counter is reported.
 */
export const openRouterLocalFreeAttemptsSchema = z.object({
  utcDay: utcDaySchema,
  sentCount: z.number().int().min(0),
}).strict();

export type OpenRouterLocalFreeAttempts = z.infer<typeof openRouterLocalFreeAttemptsSchema>;

export const chatOpenRouterSpendSummarySchema = z.object({
  requestCount: z.number().int().min(0),
  knownCount: z.number().int().min(0),
  unknownCount: z.number().int().min(0),
  knownCostUsd: openRouterNonNegativeUsdSchema,
}).strict().superRefine((summary, ctx) => {
  if (summary.knownCount + summary.unknownCount !== summary.requestCount) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["requestCount"],
      message: "requestCount must equal knownCount + unknownCount",
    });
  }
});

export type ChatOpenRouterSpendSummary = z.infer<typeof chatOpenRouterSpendSummarySchema>;

export const chatOpenRouterLastReplySchema = z.object({
  requestId: z.string().min(1),
  providerProfileId: z.string().min(1),
  sentAt: canonicalUtcInstantSchema,
  firstResponseAt: canonicalUtcInstantSchema.nullable(),
  generationId: z.string().min(1).nullable(),
  provider: z.string().min(1).nullable(),
  serviceTier: z.string().min(1).nullable(),
  endpointTag: z.string().min(1).nullable(),
  costUsd: openRouterNonNegativeUsdSchema.nullable(),
  inputTokens: z.number().int().min(0).nullable(),
  cacheReadTokens: z.number().int().min(0).nullable(),
  cacheWriteTokens: z.number().int().min(0).nullable(),
  pinMismatch: z.boolean(),
}).strict();

export type ChatOpenRouterLastReply = z.infer<typeof chatOpenRouterLastReplySchema>;

export const chatOpenRouterQuotaQuerySchema = z.object({
  branchId: z.string().min(1).optional(),
}).strict();

export type ChatOpenRouterQuotaQuery = z.infer<typeof chatOpenRouterQuotaQuerySchema>;

export const chatOpenRouterManualWarmIntentSchema = z.object({
  actionId: z.string().uuid(),
  /** `null` is an empty branch — no message to name; otherwise the id of the branch's last message at the offer. */
  requestId: z.string().min(1).nullable(),
  branchId: z.string().min(1),
  profileId: z.string().min(1),
  model: z.string().min(1),
  /** The empty string names OpenRouter Auto — the model's preference has no pinned route, and the
   * request goes where OpenRouter routes it; a non-empty value is the pinned route's tag. */
  route: z.string(),
}).strict();
export type ChatOpenRouterManualWarmIntent = z.infer<typeof chatOpenRouterManualWarmIntentSchema>;

/** A manual warm's outcome list. `unknown` means the answer proved no result — statistics absent, the
 * route not confirmed, or an incomplete or contradictory answer; the absence of statistics is not a
 * separate value, it is the null cached count and the null cost. `provider-error` is the provider's own
 * failure answer; `not-sent` is a request that never left; `cancelled` is a request that was dispatched
 * and then ended by the user (owner ruling 2026-12-18). */
export const manualWarmOutcomeSchema = z.enum(["hit", "miss", "unknown", "provider-error", "not-sent", "cancelled"]);
export type ChatOpenRouterManualWarmOutcome = z.infer<typeof manualWarmOutcomeSchema>;
/** The provider's failure answer for a manual warm: the HTTP status and the message the shared
 * provider-error body reader returned. Carried on `lastResult` only when the outcome is `provider-error`. */
export const manualWarmProviderErrorSchema = z.object({ status: z.number().int(), message: z.string() }).strict();
export type ChatOpenRouterManualWarmProviderError = z.infer<typeof manualWarmProviderErrorSchema>;
/** Why the server offers no manual warm action here (ORR-108): what the scope read knows cheaply
 * and exactly, without assembling anything — a non-RP chat, no active provider profile, a chat
 * whose character is gone, or a profile the request cannot be built on. */
export const manualWarmUnavailableReasonSchema = z.enum(["non-rp-chat", "no-profile", "no-character", "unsupported-profile"]);
export type ChatOpenRouterManualWarmUnavailableReason = z.infer<typeof manualWarmUnavailableReasonSchema>;
/** Why a click's request never left (ORR-108): the warm runs no describe or transcribe step (owner
 * ruling 2026-12-18), so an image with no stored description and a voice note with no transcript
 * stay unsent, and a serialized request the replay allowlist refuses is named too. A not-sent
 * result without one of these — a changed authority, a missing catalogue, the deadline before
 * dispatch — keeps the plain line. */
export const manualWarmNotSentReasonSchema = z.enum(["image-not-described", "voice-not-transcribed", "unsupported-request"]);
export type ChatOpenRouterManualWarmNotSentReason = z.infer<typeof manualWarmNotSentReasonSchema>;
const chatOpenRouterManualWarmStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), intent: chatOpenRouterManualWarmIntentSchema, lastResult: z.object({
    outcome: manualWarmOutcomeSchema, costUsd: openRouterNonNegativeUsdSchema.nullable(), cachedTokens: z.number().int().min(0).nullable(),
    providerError: manualWarmProviderErrorSchema.optional(),
    notSentReason: manualWarmNotSentReasonSchema.optional(),
  }).strict().optional() }).strict(),
  z.object({ status: z.literal("busy") }).strict(),
  z.object({ status: z.literal("pending"), intent: chatOpenRouterManualWarmIntentSchema }).strict(),
  z.object({ status: z.literal("unavailable"), reason: manualWarmUnavailableReasonSchema }).strict(),
]);
export type ChatOpenRouterManualWarmState = z.infer<typeof chatOpenRouterManualWarmStateSchema>;

/** Body of `POST /api/chats/:chatId/warming-once`'s 202: the claimed action id plus the number of
 * milliseconds the server waits before it frees the action by itself. The owner ruled a hung
 * request cancelled from the client side (2026-12-18); that the client arms its backstop cancel
 * from the wire — the same constant the server's manual deadline is armed with, and no deadline
 * number copied into the web application — is the supervisor's acceptance reading (2026-12-18
 * batch report). */
export const chatOpenRouterManualWarmStartSchema = z.object({
  actionId: z.string().uuid(),
  deadlineMs: z.number().int().positive(),
}).strict();
export type ChatOpenRouterManualWarmStart = z.infer<typeof chatOpenRouterManualWarmStartSchema>;

/** Body of `POST /api/chats/:chatId/warming-once/stop`'s 202: the ended action's id and how it
 * ended — `not-sent` before dispatch (no charge) or `cancelled` after one (a charge the provider
 * still reports stays in the ledger under the original request). */
export const chatOpenRouterManualWarmStopSchema = z.object({
  actionId: z.string().uuid(),
  outcome: z.enum(["not-sent", "cancelled"]),
}).strict();
export type ChatOpenRouterManualWarmStop = z.infer<typeof chatOpenRouterManualWarmStopSchema>;

export const chatOpenRouterQuotaRecordSchema = z.object({
  chatId: z.string().min(1),
  branchId: z.string().min(1),
  totals: chatOpenRouterSpendSummarySchema,
  byPurpose: z.object({
    chat: chatOpenRouterSpendSummarySchema,
    warm: chatOpenRouterSpendSummarySchema,
  }).strict(),
  lastReply: chatOpenRouterLastReplySchema.nullable(),
  manualWarm: chatOpenRouterManualWarmStateSchema.optional(),
  cacheEstimate: z.object({
    state: z.enum(["warm", "expired"]),
    warmUntil: canonicalUtcInstantSchema,
    provenance: z.object({
      requestId: z.string().min(1), sentAt: canonicalUtcInstantSchema,
      providerProfileId: z.string().min(1), branchId: z.string().min(1),
      model: z.string().min(1), routeTag: z.string().min(1),
      policy: z.enum(["claude", "gemini"]), ttl: z.enum(["5m", "1h"]),
    }).strict(),
  }).strict().nullable().optional(),
  /** The learned cache window (implicit-cache report step 5): an approximation pooled from
   *  comparable local observations on this route — never an upstream expiry and never an
   *  alert's source. Present only where no evidence-backed `cacheEstimate` is shown; a rotated
   *  key or a deleted profile retires it exactly as they retire the estimate. `windowMs` and
   *  `hitRatePercent` are 0 while `collecting` — the pool has observations but too few to
   *  support a window yet. */
  cacheWindow: z.object({
    providerProfileId: z.string(),
    model: z.string(),
    routeTag: z.string().nullable(),
    /** The estimator's window after a hit, in milliseconds. 0 while collecting. */
    windowMs: z.number().int().min(0),
    /** The pooled share of eligible requests that hit within it, 0 to 100. 0 while collecting. */
    hitRatePercent: z.number().min(0).max(100),
    /** The observations inside it. */
    sampleCount: z.number().int().min(0),
    /** The completion of the branch's latest request that reported a hit; null when that
     *  request reported none. */
    lastHitCompletedAt: canonicalUtcInstantSchema.nullable(),
    /** True while nothing is promised yet: the branch has no eligible pool at all (learning
     *  has begun, nothing to count), or the pool has observations but too few to support a
     *  window. */
    collecting: z.boolean(),
  }).strict().nullable().optional(),
}).strict();

export type ChatOpenRouterQuotaRecord = z.infer<typeof chatOpenRouterQuotaRecordSchema>;
