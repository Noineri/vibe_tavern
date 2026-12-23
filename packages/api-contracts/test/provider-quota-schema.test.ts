import { describe, expect, test } from "bun:test";
import {
  OPENROUTER_KEY_LIMIT_STATE,
  PROVIDER_BALANCE_KIND,
  PROVIDER_BALANCE_UNIT,
  PROVIDER_QUOTA_KIND,
  PROVIDER_QUOTA_NONE_REASON,
  PROVIDER_QUOTA_WINDOW_KIND,
  type BalanceProviderQuotaSnapshot,
  type NoProviderQuotaSnapshot,
  type OpenRouterKeyQuota,
  type ProviderQuotaConfig,
  type WindowedProviderQuotaSnapshot,
} from "@vibe-tavern/domain";
import {
  openRouterKeyMoneySchema,
  openRouterKeyQuotaSchema,
} from "../src/schemas/provider-quota-schema.js";
import {
  canonicalDecimalSchema,
  canonicalUtcInstantSchema,
  chatOpenRouterManualWarmIntentSchema,
  chatOpenRouterManualWarmStartSchema,
  chatOpenRouterManualWarmStopSchema,
  chatOpenRouterQuotaQuerySchema,
  chatOpenRouterQuotaRecordSchema,
  openRouterLocalFreeAttemptsSchema,
  openRouterNonNegativeUsdSchema,
  providerQuotaConfigSchema,
  providerQuotaSnapshotSchema,
} from "../src/index.js";

// Derived from the verified vendor shapes (Z.AI monitor quota, Kimi /usages).
const ZAI_SNAPSHOT = {
  kind: "windowed",
  providerProfileId: "prov_1",
  capabilityId: "zai",
  capabilityVersion: 1,
  observedAt: "2026-08-07T10:00:00.000Z",
  windows: [
    { kind: "session", label: "GLM Coding Pro", usedPercent: 41.5, resetsAt: "2026-08-07T14:00:00.000Z" },
    { kind: "weekly", label: "GLM Coding Pro", usedPercent: 12, resetsAt: "2026-08-11T00:00:00.000Z" },
  ],
} satisfies WindowedProviderQuotaSnapshot;

const KIMI_SNAPSHOT = {
  kind: "windowed",
  providerProfileId: "prov_2",
  capabilityId: "kimi",
  capabilityVersion: 1,
  observedAt: "2026-08-07T10:00:00.000Z",
  windows: [
    { kind: "session", label: "5 hours", usedPercent: 88, resetsAt: "2026-08-07T13:30:00.000Z" },
  ],
} satisfies WindowedProviderQuotaSnapshot;

const OPENROUTER_SNAPSHOT = {
  kind: "windowed",
  providerProfileId: "prov_3",
  capabilityId: "openrouter",
  capabilityVersion: 1,
  observedAt: "2026-08-07T10:00:00.000Z",
  windows: [
    { kind: "spend_limit", label: "Key limit", usedPercent: 30, resetsAt: null },
  ],
  balances: [
    { kind: "credits", unit: "credits", amount: "12.34", primary: true },
  ],
} satisfies WindowedProviderQuotaSnapshot;

const OPENROUTER_KEY_SNAPSHOT = {
  kind: "windowed",
  providerProfileId: "prov_3",
  capabilityId: "openrouter",
  capabilityVersion: 2,
  observedAt: "2026-08-07T10:00:00.000Z",
  windows: [
    { kind: "spend_limit", label: "sk-or-v1-au7...890", usedPercent: 18.69, resetsAt: null },
  ],
  openRouterKey: {
    spendLimit: {
      state: OPENROUTER_KEY_LIMIT_STATE.limited,
      remainingUsd: "406.54343450199997",
      limitUsd: "500",
      reset: "weekly",
    },
    freeModelDailyRequests: {
      limit: 50,
      used: 12,
      remaining: 38,
    },
  },
} satisfies WindowedProviderQuotaSnapshot;

const MOONSHOT_SNAPSHOT = {
  kind: "balance",
  providerProfileId: "prov_4",
  capabilityId: "moonshot",
  capabilityVersion: 1,
  observedAt: "2026-08-07T10:00:00.000Z",
  balances: [
    { kind: "available", unit: "cny", amount: "49.50", primary: true },
    { kind: "voucher", unit: "cny", amount: "0", primary: false },
    { kind: "cash", unit: "cny", amount: "49.50", primary: false },
  ],
} satisfies BalanceProviderQuotaSnapshot;

const NONE_SNAPSHOT = {
  kind: "none",
  providerProfileId: "prov_5",
  reason: "not_exposed",
} satisfies NoProviderQuotaSnapshot;

describe("canonicalUtcInstantSchema", () => {
  test("accepts what toISOString emits", () => {
    expect(canonicalUtcInstantSchema.parse(new Date(0).toISOString())).toBe("1970-01-01T00:00:00.000Z");
  });

  test.each([
    ["2026-08-07T10:00:00Z", "no milliseconds"],
    ["2026-08-07T10:00:00.000+02:00", "offset instead of Z"],
    ["2026-08-07 10:00:00.000Z", "space separator"],
    ["1786123865000", "epoch millis"],
  ])("rejects %s (%s)", (value) => {
    expect(canonicalUtcInstantSchema.safeParse(value).success).toBe(false);
  });
});

describe("canonicalDecimalSchema", () => {
  test.each(["0", "12", "12.5", "49.50", "-3.25", "0.00000001"])("accepts %s", (value) => {
    expect(canonicalDecimalSchema.parse(value)).toBe(value);
  });

  test.each([
    ["0.30000000000000004", "float artifact — more than 8 fractional digits"],
    ["-0", "negative zero"],
    ["-0.000", "negative zero, padded"],
    ["007.5", "leading zero padding"],
    ["1e3", "exponent notation"],
    ["1.", "trailing dot"],
    ["", "empty"],
    ["12,5", "comma decimal separator"],
  ])("rejects %s (%s)", (value) => {
    expect(canonicalDecimalSchema.safeParse(value).success).toBe(false);
  });
});

describe("providerQuotaSnapshotSchema round-trip", () => {
  test("Z.AI two-window snapshot parses to the domain type", () => {
    const parsed = providerQuotaSnapshotSchema.parse(ZAI_SNAPSHOT);
    expect(parsed).toEqual(ZAI_SNAPSHOT);
    expect(ZAI_SNAPSHOT.windows).toHaveLength(2);
  });

  test("Kimi single-window snapshot parses", () => {
    expect(providerQuotaSnapshotSchema.parse(KIMI_SNAPSHOT)).toEqual(KIMI_SNAPSHOT);
  });

  test("OpenRouter spend-limit window keeps a null resetsAt and carries balances", () => {
    const parsed = providerQuotaSnapshotSchema.parse(OPENROUTER_SNAPSHOT);
    expect(parsed).toEqual(OPENROUTER_SNAPSHOT);
    expect(OPENROUTER_SNAPSHOT.windows[0].resetsAt).toBeNull();
  });

  test("account balance round-trips independently of key facts and preserves high precision", () => {
    for (const balance of [
      { state: "fresh", availableUsd: "0", observedAt: OPENROUTER_KEY_SNAPSHOT.observedAt },
      { state: "stale", availableUsd: "0.000000000000000001", observedAt: "2026-08-07T09:00:00.000Z" },
      { state: "unavailable" },
    ] as const) {
      const snapshot = { ...OPENROUTER_KEY_SNAPSHOT, openRouterAccountBalance: balance };
      expect(providerQuotaSnapshotSchema.parse(snapshot)).toEqual(snapshot);
      expect(providerQuotaSnapshotSchema.safeParse({ ...snapshot, capabilityId: "zai" }).success).toBe(false);
    }
    const invalid = { ...OPENROUTER_KEY_SNAPSHOT, openRouterAccountBalance: { state: "unavailable", availableUsd: "0" } };
    expect(providerQuotaSnapshotSchema.safeParse(invalid).success).toBe(false);
  });

  test("OpenRouter v2 snapshot preserves high-precision key remainder, zero, unlimited, exempt, and unknown states", () => {
    expect(providerQuotaSnapshotSchema.parse(OPENROUTER_KEY_SNAPSHOT)).toEqual(OPENROUTER_KEY_SNAPSHOT);

    const zeroRemaining = {
      ...OPENROUTER_KEY_SNAPSHOT,
      windows: [{ kind: "spend_limit", label: "Key limit", usedPercent: 100, resetsAt: null }],
      openRouterKey: {
        spendLimit: { state: "limited", remainingUsd: "0", limitUsd: "50", reset: null },
        freeModelDailyRequests: { limit: 1000, used: 1004, remaining: 0 },
      },
    } satisfies WindowedProviderQuotaSnapshot;
    expect(providerQuotaSnapshotSchema.parse(zeroRemaining)).toEqual(zeroRemaining);

    const unlimited = {
      ...OPENROUTER_KEY_SNAPSHOT,
      windows: [],
      openRouterKey: {
        spendLimit: { state: "unlimited", remainingUsd: null, limitUsd: null, reset: null },
      },
    } satisfies WindowedProviderQuotaSnapshot;
    expect(providerQuotaSnapshotSchema.parse(unlimited)).toEqual(unlimited);

    const unknownCap = {
      ...OPENROUTER_KEY_SNAPSHOT,
      windows: [{ kind: "spend_limit", label: "Key limit", usedPercent: 20, resetsAt: null }],
      openRouterKey: {
        spendLimit: { state: "unknown", remainingUsd: null, limitUsd: "10", reset: "daily" },
      },
    } satisfies WindowedProviderQuotaSnapshot;
    expect(providerQuotaSnapshotSchema.parse(unknownCap)).toEqual(unknownCap);
  });

  test("Moonshot balance snapshot parses to the domain type", () => {
    const parsed = providerQuotaSnapshotSchema.parse(MOONSHOT_SNAPSHOT);
    expect(parsed).toEqual(MOONSHOT_SNAPSHOT);
    expect(MOONSHOT_SNAPSHOT.balances.filter((row) => row.primary)).toHaveLength(1);
  });

  test("none snapshot carries a reason and no timestamps", () => {
    const parsed = providerQuotaSnapshotSchema.parse(NONE_SNAPSHOT);
    expect(parsed).toEqual(NONE_SNAPSHOT);
    expect(NONE_SNAPSHOT.reason).toBe(PROVIDER_QUOTA_NONE_REASON.notExposed);
  });
});

describe("providerQuotaSnapshotSchema rejections", () => {
  function firstIssuePath(input: unknown): string {
    const result = providerQuotaSnapshotSchema.safeParse(input);
    expect(result.success).toBe(false);
    return result.success ? "" : result.error.issues[0]!.path.join(".");
  }

  test("duplicate window kinds are rejected with the offending path", () => {
    const path = firstIssuePath({
      ...ZAI_SNAPSHOT,
      windows: [
        { kind: PROVIDER_QUOTA_WINDOW_KIND.session, label: "a", usedPercent: 10, resetsAt: null },
        { kind: PROVIDER_QUOTA_WINDOW_KIND.session, label: "b", usedPercent: 20, resetsAt: null },
      ],
    });
    expect(path).toBe("windows.1.kind");
  });

  test("two primary balances are rejected", () => {
    const path = firstIssuePath({
      ...MOONSHOT_SNAPSHOT,
      balances: [
        { kind: PROVIDER_BALANCE_KIND.available, unit: PROVIDER_BALANCE_UNIT.cny, amount: "1", primary: true },
        { kind: PROVIDER_BALANCE_KIND.cash, unit: PROVIDER_BALANCE_UNIT.cny, amount: "1", primary: true },
      ],
    });
    expect(path).toBe("balances");
  });

  test("zero primary balances is rejected", () => {
    const path = firstIssuePath({
      ...MOONSHOT_SNAPSHOT,
      balances: [
        { kind: PROVIDER_BALANCE_KIND.available, unit: PROVIDER_BALANCE_UNIT.cny, amount: "1", primary: false },
      ],
    });
    expect(path).toBe("balances");
  });

  test("a float artifact in a balance amount is rejected", () => {
    const path = firstIssuePath({
      ...MOONSHOT_SNAPSHOT,
      balances: [
        { kind: PROVIDER_BALANCE_KIND.available, unit: PROVIDER_BALANCE_UNIT.usd, amount: "0.30000000000000004", primary: true },
      ],
    });
    expect(path).toBe("balances.0.amount");
  });

  test("unknown keys are rejected (strict objects)", () => {
    expect(providerQuotaSnapshotSchema.safeParse({ ...KIMI_SNAPSHOT, planName: "pro" }).success).toBe(false);
  });

  test("a windowed snapshot with no windows is accepted — a key with no cap is a real state", () => {
    expect(providerQuotaSnapshotSchema.safeParse({ ...KIMI_SNAPSHOT, windows: [] }).success).toBe(true);
  });

  test("a none snapshot may not carry an observedAt", () => {
    expect(providerQuotaSnapshotSchema.safeParse({ ...NONE_SNAPSHOT, observedAt: "2026-08-07T10:00:00.000Z" }).success).toBe(false);
  });

  test("rejects usedPercent outside 0..100 and accepts exact boundaries 0 and 100", () => {
    expect(firstIssuePath({
      ...KIMI_SNAPSHOT,
      windows: [{ kind: PROVIDER_QUOTA_WINDOW_KIND.session, label: "x", usedPercent: -0.01, resetsAt: null }],
    })).toBe("windows.0.usedPercent");
    expect(firstIssuePath({
      ...KIMI_SNAPSHOT,
      windows: [{ kind: PROVIDER_QUOTA_WINDOW_KIND.session, label: "x", usedPercent: 101, resetsAt: null }],
    })).toBe("windows.0.usedPercent");

    for (const boundary of [0, 100]) {
      const candidate = {
        ...KIMI_SNAPSHOT,
        windows: [{ kind: PROVIDER_QUOTA_WINDOW_KIND.session, label: "x", usedPercent: boundary, resetsAt: null }],
      };
      expect(providerQuotaSnapshotSchema.parse(candidate)).toEqual(candidate);
    }
  });

  test("rejects openRouterKey on non-OpenRouter capabilityId", () => {
    expect(firstIssuePath({
      ...ZAI_SNAPSHOT,
      openRouterKey: OPENROUTER_KEY_SNAPSHOT.openRouterKey,
    })).toBe("openRouterKey");
  });

  test("enforces openRouterKey decimal, unlimited/unknown nullness, and free-counter invariants", () => {
    for (const valid of ["0", "406.54343450199997", "-12", "0.0000000001"]) {
      expect(openRouterKeyMoneySchema.parse(valid)).toBe(valid);
    }
    for (const invalid of ["1e-7", "-0", "-0.00", "007.5", "1.", "", "12,5"]) {
      expect(openRouterKeyMoneySchema.safeParse(invalid).success).toBe(false);
    }

    expect(openRouterKeyQuotaSchema.safeParse({
      spendLimit: { state: "unlimited", remainingUsd: "0", limitUsd: null, reset: null },
    }).success).toBe(false);
    expect(openRouterKeyQuotaSchema.safeParse({
      spendLimit: { state: "unlimited", remainingUsd: null, limitUsd: "50", reset: null },
    }).success).toBe(false);
    expect(openRouterKeyQuotaSchema.safeParse({
      spendLimit: { state: "unknown", remainingUsd: "0", limitUsd: null, reset: null },
    }).success).toBe(false);
    expect(openRouterKeyQuotaSchema.safeParse({
      spendLimit: { state: "limited", remainingUsd: "10", limitUsd: "0", reset: null },
    }).success).toBe(false);
    expect(openRouterKeyQuotaSchema.safeParse({
      spendLimit: { state: "unlimited", remainingUsd: null, limitUsd: null, reset: null },
      freeModelDailyRequests: { limit: 50, used: -1, remaining: 51 },
    }).success).toBe(false);
    expect(openRouterKeyQuotaSchema.safeParse({
      spendLimit: { state: "unlimited", remainingUsd: null, limitUsd: null, reset: null },
      freeModelDailyRequests: { limit: 50.5, used: 1, remaining: 49 },
    }).success).toBe(false);
    const typed: OpenRouterKeyQuota = openRouterKeyQuotaSchema.parse(OPENROUTER_KEY_SNAPSHOT.openRouterKey);
    expect(typed).toEqual(OPENROUTER_KEY_SNAPSHOT.openRouterKey);
  });
});

describe("providerQuotaConfigSchema", () => {
  test("the windowed config has six exact keys and rejects unknown keys", () => {
    const config = {
      kind: PROVIDER_QUOTA_KIND.windowed,
      displayEnabled: true,
      lowQuotaEnabled: true,
      lowQuotaRemainingPercent: 10,
      resetNotifyEnabled: false,
      pollIntervalMinutes: 5,
    };
    const parsed: ProviderQuotaConfig = providerQuotaConfigSchema.parse(config);
    expect(parsed).toEqual(config);
    expect(Object.keys(parsed)).toHaveLength(6);
    expect(providerQuotaConfigSchema.safeParse({ ...config, bogusToggle: true }).success).toBe(false);
  });

  test("the balance config has display plus the poll period — notification keys are rejected", () => {
    const config = { kind: PROVIDER_QUOTA_KIND.balance, displayEnabled: true, pollIntervalMinutes: 3 };
    expect(providerQuotaConfigSchema.parse(config)).toEqual(config);
    expect(providerQuotaConfigSchema.safeParse({ ...config, lowQuotaEnabled: true }).success).toBe(false);
  });

  test.each([0, 6, 2.5, -1])("poll period %p minutes is rejected", (value) => {
    const result = providerQuotaConfigSchema.safeParse({
      kind: PROVIDER_QUOTA_KIND.balance,
      displayEnabled: true,
      pollIntervalMinutes: value,
    });
    expect(result.success).toBe(false);
    expect(result.success ? "" : result.error.issues[0]!.path.join(".")).toBe("pollIntervalMinutes");
  });

  test("the none config carries nothing at all", () => {
    expect(providerQuotaConfigSchema.parse({ kind: PROVIDER_QUOTA_KIND.none })).toEqual({ kind: PROVIDER_QUOTA_KIND.none });
    expect(providerQuotaConfigSchema.safeParse({ kind: PROVIDER_QUOTA_KIND.none, displayEnabled: true }).success).toBe(false);
  });

  test.each([0, 101, 10.5, -1])("threshold %p is rejected", (value) => {
    const result = providerQuotaConfigSchema.safeParse({
      kind: PROVIDER_QUOTA_KIND.windowed,
      displayEnabled: true,
      lowQuotaEnabled: true,
      lowQuotaRemainingPercent: value,
      resetNotifyEnabled: false,
      pollIntervalMinutes: 5,
    });
    expect(result.success).toBe(false);
    expect(result.success ? "" : result.error.issues[0]!.path.join(".")).toBe("lowQuotaRemainingPercent");
  });

  test("no endpoint or url field may be smuggled into a config", () => {
    for (const key of ["endpoint", "url", "baseUrl", "apiKey"]) {
      expect(providerQuotaConfigSchema.safeParse({
        kind: PROVIDER_QUOTA_KIND.balance,
        displayEnabled: true,
        pollIntervalMinutes: 5,
        [key]: "https://evil.example",
      }).success).toBe(false);
    }
  });
});

describe("OpenRouter key fallback and chat quota schemas", () => {
  test("validates UTC day and non-negative canonical USD strings", () => {
    const attempts = openRouterLocalFreeAttemptsSchema.parse({ utcDay: "2026-12-08", sentCount: 4 });
    expect(attempts).toEqual({ utcDay: "2026-12-08", sentCount: 4 });
    expect(openRouterLocalFreeAttemptsSchema.safeParse({ utcDay: "2026-02-30", sentCount: 1 }).success).toBe(false);
    expect(openRouterLocalFreeAttemptsSchema.safeParse({ utcDay: "2026-12-08", sentCount: -1 }).success).toBe(false);
    expect(openRouterLocalFreeAttemptsSchema.safeParse({ utcDay: "2026-12-08", sentCount: 1, keyRevision: "rev_secret" }).success).toBe(false);

    for (const valid of ["0", "0.0000000416666666666667", "12.5"]) {
      expect(openRouterNonNegativeUsdSchema.parse(valid)).toBe(valid);
    }
    for (const invalid of ["-1", "-0", "0.50", "1e-7", "007", "1."]) {
      expect(openRouterNonNegativeUsdSchema.safeParse(invalid).success).toBe(false);
    }
  });

  test("validates chatOpenRouterQuotaRecordSchema and enforces count arithmetic and strict keys", () => {
    const valid = {
      chatId: "chat_1",
      branchId: "brnch_1",
      totals: { requestCount: 3, knownCount: 2, unknownCount: 1, knownCostUsd: "0.0000000416666666666667" },
      byPurpose: {
        chat: { requestCount: 2, knownCount: 1, unknownCount: 1, knownCostUsd: "0.0000000416666666666667" },
        warm: { requestCount: 1, knownCount: 1, unknownCount: 0, knownCostUsd: "0" },
      },
      lastReply: {
        requestId: "req_1",
        providerProfileId: "prov_1",
        sentAt: "2026-12-08T10:00:00.000Z",
        firstResponseAt: "2026-12-08T10:00:01.000Z",
        generationId: "gen_1",
        provider: "Anthropic",
        serviceTier: "default",
        endpointTag: null,
        costUsd: null,
        inputTokens: 100,
        cacheReadTokens: 40,
        cacheWriteTokens: 0,
        pinMismatch: false,
      },
    };
    expect(chatOpenRouterQuotaRecordSchema.parse(valid)).toEqual(valid);
    const intent = { actionId: "123e4567-e89b-42d3-a456-426614174000", requestId: "req_1", branchId: "brnch_1", profileId: "prov_1", model: "model", route: "route" };
    // The intent's route: a pinned tag parses, and the empty string names OpenRouter Auto (ORR-109) —
    // a missing route is still refused, it is not read as Auto.
    expect(chatOpenRouterManualWarmIntentSchema.parse(intent)).toEqual(intent);
    expect(chatOpenRouterManualWarmIntentSchema.parse({ ...intent, route: "" })).toEqual({ ...intent, route: "" });
    const { route: _droppedRoute, ...withoutRoute } = intent;
    expect(chatOpenRouterManualWarmIntentSchema.safeParse(withoutRoute).success).toBe(false);
    for (const cachedTokens of [null, 0, 123]) {
      const manualWarm = { status: "ready", intent, lastResult: { outcome: "hit", costUsd: "0", cachedTokens } } as const;
      expect(chatOpenRouterQuotaRecordSchema.parse({ ...valid, manualWarm }).manualWarm).toEqual(manualWarm);
    }
    for (const cachedTokens of [-1, 0.5]) {
      expect(chatOpenRouterQuotaRecordSchema.safeParse({ ...valid, manualWarm: { status: "ready", intent, lastResult: { outcome: "hit", costUsd: "0", cachedTokens } } }).success).toBe(false);
    }
    // `requestId: null` is an empty branch — the intent stays valid (ORR-106); a missing
    // `requestId` is refused, it is not read as the empty branch.
    const emptyBranch = { ...intent, requestId: null };
    const emptyWarm = { status: "ready", intent: emptyBranch, lastResult: { outcome: "hit", costUsd: "0", cachedTokens: 0 } } as const;
    expect(chatOpenRouterQuotaRecordSchema.parse({ ...valid, manualWarm: emptyWarm }).manualWarm).toEqual(emptyWarm);
    const { requestId: _dropped, ...withoutRequestId } = intent;
    expect(chatOpenRouterQuotaRecordSchema.safeParse({ ...valid, manualWarm: { status: "ready", intent: withoutRequestId } }).success).toBe(false);
    // The manual warm's outcome list: the provider's own error joins it, and its failure answer is an
    // optional field that only that outcome carries; every other result parses without the field.
    // `cancelled` is a request that was dispatched and then ended by the user; a request ended before
    // dispatch stays `not-sent`.
    const providerError = { status: 503, message: "Provider capacity exceeded" };
    const refused = { status: "ready", intent, lastResult: { outcome: "provider-error", costUsd: null, cachedTokens: null, providerError } } as const;
    expect(chatOpenRouterQuotaRecordSchema.parse({ ...valid, manualWarm: refused }).manualWarm).toEqual(refused);
    const cancelled = { status: "ready", intent, lastResult: { outcome: "cancelled", costUsd: null, cachedTokens: null } } as const;
    expect(chatOpenRouterQuotaRecordSchema.parse({ ...valid, manualWarm: cancelled }).manualWarm).toEqual(cancelled);
    expect(chatOpenRouterQuotaRecordSchema.safeParse({ ...valid, manualWarm: { status: "ready", intent,
      lastResult: { outcome: "provider-error", costUsd: null, cachedTokens: null, providerError: { status: 503 } } } }).success).toBe(false);
    // The retired `settled` status no longer parses (owner ruling 2026-12-18): after a warm the state
    // is `ready` with `lastResult`, and the outcome list lives only on `lastResult`.
    expect(chatOpenRouterQuotaRecordSchema.safeParse({ ...valid, manualWarm: { status: "settled", intent, outcome: "hit", costUsd: null } }).success).toBe(false);
    expect(chatOpenRouterQuotaQuerySchema.parse({ branchId: "brnch_1" })).toEqual({ branchId: "brnch_1" });
    expect(chatOpenRouterQuotaQuerySchema.safeParse({ branchId: "" }).success).toBe(false);

    expect(chatOpenRouterQuotaRecordSchema.safeParse({
      ...valid,
      totals: { requestCount: 2, knownCount: 2, unknownCount: 1, knownCostUsd: "0" },
    }).success).toBe(false);

    expect(chatOpenRouterQuotaRecordSchema.safeParse({
      ...valid,
      lastReply: { ...valid.lastReply, keyRevision: "rev_1" },
    }).success).toBe(false);
  });

  // ORR-108 — the absence and the not-sent refusal name their cause: every `unavailable` reason
  // parses as the record's manualWarm state, an unknown one is refused (`no-character` among
  // them — it left the contract: a chat cannot outlive its character, so no consistent install
  // holds a chat whose character row is gone), and each `notSentReason` parses on a `not-sent`
  // result while an unknown one is refused. Both objects are strict.
  test("the manual warm's unavailable reasons and the not-sent reasons parse strictly", () => {
    const valid = {
      chatId: "chat_1",
      branchId: "brnch_1",
      totals: { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" },
      byPurpose: {
        chat: { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" },
        warm: { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" },
      },
      lastReply: null,
    };
    const intent = { actionId: "123e4567-e89b-42d3-a456-426614174000", requestId: "req_1", branchId: "brnch_1", profileId: "prov_1", model: "model", route: "route" };
    for (const reason of ["non-rp-chat", "no-profile", "unsupported-profile"] as const) {
      const unavailable = { status: "unavailable", reason } as const;
      expect(chatOpenRouterQuotaRecordSchema.parse({ ...valid, manualWarm: unavailable }).manualWarm).toEqual(unavailable);
    }
    expect(chatOpenRouterQuotaRecordSchema.safeParse({ ...valid, manualWarm: { status: "unavailable", reason: "no-reply" } }).success).toBe(false);
    expect(chatOpenRouterQuotaRecordSchema.safeParse({ ...valid, manualWarm: { status: "unavailable", reason: "no-character" } }).success).toBe(false);
    // Strict and exact: no reason, or any extra field beside the reason, refuses.
    expect(chatOpenRouterQuotaRecordSchema.safeParse({ ...valid, manualWarm: { status: "unavailable" } }).success).toBe(false);
    expect(chatOpenRouterQuotaRecordSchema.safeParse({ ...valid, manualWarm: { status: "unavailable", reason: "non-rp-chat", intent } }).success).toBe(false);
    for (const notSentReason of ["image-not-described", "voice-not-transcribed", "unsupported-request"] as const) {
      const notSent = { status: "ready", intent, lastResult: { outcome: "not-sent", costUsd: null, cachedTokens: null, notSentReason } } as const;
      expect(chatOpenRouterQuotaRecordSchema.parse({ ...valid, manualWarm: notSent }).manualWarm).toEqual(notSent);
    }
    expect(chatOpenRouterQuotaRecordSchema.safeParse({ ...valid, manualWarm: { status: "ready", intent,
      lastResult: { outcome: "not-sent", costUsd: null, cachedTokens: null, notSentReason: "no-reply" } } }).success).toBe(false);
    expect(chatOpenRouterQuotaRecordSchema.safeParse({ ...valid, manualWarm: { status: "ready", intent,
      lastResult: { outcome: "not-sent", costUsd: null, cachedTokens: null, notSentReason: "image-not-described", extra: 1 } } }).success).toBe(false);
  });

  // The learned cache window (implicit-cache report step 5): optional and nullable like the
  // estimate, strict, and honest about what it promises — a collecting window carries zeros
  // for the window and the rate, a supported one carries the estimator's figures.
  test("validates the learned cacheWindow: absent, null, collecting zeros, supported figures, strict keys", () => {
    const valid = {
      chatId: "chat_1",
      branchId: "brnch_1",
      totals: { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" },
      byPurpose: {
        chat: { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" },
        warm: { requestCount: 0, knownCount: 0, unknownCount: 0, knownCostUsd: "0" },
      },
      lastReply: null,
    };
    // Absent parses and stays absent; an explicit null parses as null.
    expect(chatOpenRouterQuotaRecordSchema.parse(valid).cacheWindow).toBeUndefined();
    expect(chatOpenRouterQuotaRecordSchema.parse({ ...valid, cacheWindow: null }).cacheWindow).toBeNull();
    const collecting = {
      providerProfileId: "prov_1", model: "google/gemini-4-neon", routeTag: null,
      windowMs: 0, hitRatePercent: 0, sampleCount: 7, lastHitCompletedAt: null, collecting: true,
    } as const;
    expect(chatOpenRouterQuotaRecordSchema.parse({ ...valid, cacheWindow: collecting }).cacheWindow).toEqual(collecting);
    const supported = {
      providerProfileId: "prov_1", model: "google/gemini-4-neon", routeTag: "google-ai-studio/flex",
      windowMs: 60_000, hitRatePercent: 100, sampleCount: 20,
      lastHitCompletedAt: "2026-12-20T10:00:00.000Z", collecting: false,
    } as const;
    expect(chatOpenRouterQuotaRecordSchema.parse({ ...valid, cacheWindow: supported }).cacheWindow).toEqual(supported);
    // Strict keys and honest ranges: an extra key, a negative window, a rate over 100 and a
    // non-instant completion all refuse.
    expect(chatOpenRouterQuotaRecordSchema.safeParse({ ...valid, cacheWindow: { ...supported, keyRevision: "rev_1" } }).success).toBe(false);
    for (const broken of [
      { ...supported, windowMs: -1 },
      { ...supported, windowMs: 60_000.5 },
      { ...supported, hitRatePercent: 101 },
      { ...supported, hitRatePercent: -1 },
      { ...supported, sampleCount: -1 },
      { ...supported, lastHitCompletedAt: "2026-12-20T10:00:00" },
      { ...supported, collecting: "no" },
    ]) {
      expect(chatOpenRouterQuotaRecordSchema.safeParse({ ...valid, cacheWindow: broken }).success).toBe(false);
    }
  });

  // The start route's 202 carries the server's own manual deadline, and the client arms its
  // backstop cancel from the wire instead of a copied number (the supervisor's acceptance reading,
  // 2026-12-18 batch report; the owner ruled a hung request cancelled from the client side,
  // 2026-12-18), so the number must be a positive whole millisecond count beside the claimed
  // action id — nothing else on the body.
  test("the manual warm start response parses with its server deadline", () => {
    const start = { actionId: "123e4567-e89b-42d3-a456-426614174000", deadlineMs: 600_000 } as const;
    expect(chatOpenRouterManualWarmStartSchema.parse(start)).toEqual(start);
    expect(chatOpenRouterManualWarmStartSchema.safeParse({ actionId: start.actionId, deadlineMs: 0 }).success).toBe(false);
    expect(chatOpenRouterManualWarmStartSchema.safeParse({ actionId: start.actionId, deadlineMs: -1 }).success).toBe(false);
    expect(chatOpenRouterManualWarmStartSchema.safeParse({ actionId: start.actionId, deadlineMs: 1.5 }).success).toBe(false);
    expect(chatOpenRouterManualWarmStartSchema.safeParse({ actionId: "not-a-uuid", deadlineMs: 600_000 }).success).toBe(false);
    expect(chatOpenRouterManualWarmStartSchema.safeParse({ actionId: start.actionId, deadlineMs: 600_000, providerError: null }).success).toBe(false);
    // The stop route's 202 answers how the ended action finished — only the two end shapes.
    const stop = { actionId: start.actionId, outcome: "cancelled" } as const;
    expect(chatOpenRouterManualWarmStopSchema.parse(stop)).toEqual(stop);
    expect(chatOpenRouterManualWarmStopSchema.parse({ actionId: start.actionId, outcome: "not-sent" }).outcome).toBe("not-sent");
    expect(chatOpenRouterManualWarmStopSchema.safeParse({ actionId: start.actionId, outcome: "hit" }).success).toBe(false);
    expect(chatOpenRouterManualWarmStopSchema.safeParse({ actionId: start.actionId, outcome: "cancelled", deadlineMs: 1 }).success).toBe(false);
  });
});
