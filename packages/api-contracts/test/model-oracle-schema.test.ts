import { expect, test } from "bun:test";
import * as contracts from "../src/index.js";

const empty = { loading: false, snapshot: null, error: null };
const snapshot = { lastSuccessAt: "2026-11-29T10:00:00.000Z", modelCount: 3 };
const fallback = {
  kind: "effort-fallback",
  eventId: "notice-1",
  providerProfileId: "profile-1",
  modelId: "vendor/synthetic-model",
  requested: "medium",
  accepted: "high",
} satisfies contracts.ModelOracleNotice;

test("status and manual refresh results represent no data, an active load and a retained snapshot", () => {
  expect(contracts.modelCatalogStatusSchema.parse(empty)).toEqual(empty);
  const loading = { ...empty, loading: true, snapshot };
  expect(contracts.modelCatalogStatusSchema.parse(loading)).toEqual(loading);
  const failed = { ...empty, snapshot, error: "fetch-failed" } satisfies contracts.ModelCatalogStatus;
  expect(contracts.modelCatalogRefreshResponseSchema.parse(failed)).toEqual(failed);
});

test("status rejects malformed counts, dates and raw error payloads", () => {
  for (const invalid of [
    { ...empty, loading: 1 },
    { ...empty, snapshot: { ...snapshot, modelCount: -1 } },
    { ...empty, snapshot: { ...snapshot, modelCount: 1.5 } },
    { ...empty, snapshot: { ...snapshot, lastSuccessAt: "2026-11-29" } },
    { ...empty, snapshot: { ...snapshot, privateEndpoint: "internal" } },
    { ...empty, error: "provider error details" },
    { ...empty, rawError: "provider error details" },
  ]) {
    expect(contracts.modelCatalogStatusSchema.safeParse(invalid).success).toBe(false);
  }
});

test("manual refresh does not accept caller-supplied routing or credentials", () => {
  expect(contracts.modelCatalogRefreshRequestSchema.parse({})).toEqual({});
  for (const invalid of [null, { useProxy: false }, { apiKey: "secret" }, { url: "custom" }]) {
    expect(contracts.modelCatalogRefreshRequestSchema.safeParse(invalid).success).toBe(false);
  }
});

test("notices use one strict discriminated wire contract", () => {
  const notices: contracts.ModelOracleNotice[] = [
    { kind: "status", status: empty },
    { kind: "cache-changed", providerProfileIds: ["profile-1", "profile-2"] },
    fallback,
  ];
  for (const notice of notices) {
    expect(contracts.modelOracleNoticeSchema.parse(notice)).toEqual(notice);
  }
  for (const invalid of [
    { kind: "unknown" },
    { kind: "cache-changed", providerProfileIds: [""] },
    { ...fallback, eventId: "" },
    { ...fallback, requested: "legacy-value" },
    { ...fallback, requested: "off" },
    { ...fallback, requested: "auto" },
    { ...fallback, accepted: "" },
    { ...fallback, accepted: "raw provider error" },
    { ...fallback, prompt: "private" },
  ]) {
    expect(contracts.modelOracleNoticeSchema.safeParse(invalid).success).toBe(false);
  }
});
