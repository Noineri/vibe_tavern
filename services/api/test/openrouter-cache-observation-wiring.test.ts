import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  characters,
  chatBranches,
  chats,
  createDb,
  OpenRouterCacheObservationStore,
  OpenRouterRequestStore,
  type AppDb,
} from "@vibe-tavern/db";
import { openRouterPoolKey } from "../src/domain/chat/openrouter-cache-observation-learner.js";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import { fingerprintOpenRouterRequest } from "../src/domain/chat/openrouter-prefix-fingerprint.js";
import { wireOpenRouterCacheObservations } from "../src/server/openrouter-cache-observation-wiring.js";

// The REAL observation wiring (openrouter-cache-observation-wiring.ts), consumed in
// production only by server-runtime.ts: every other test wires the seams by hand, so a
// dropped listener registration or a dropped restore in the wiring function itself would
// fail nothing anywhere. This file drives the function the server runs — a settle persists
// the branch's latest observation (the settle seam), an eligible pair records its row (the
// pair seam), and a second wiring over the same database (a restart) pairs the first request
// with the observation persisted before it (the restore).
//
// Fixture discipline (vibe-tavern-testing): real databases built through createDb (template
// backed) in a `vt-` mkdtemp root — never a raw handle, never the owner's data; the
// services/api preload's closeAllDbs sweep owns the root's cleanup.

const MODEL = "anthropic/test";
const PROFILE = "profile";
const REV = "rev-1";
const PROVIDER = "Anthropic";
const TIER = "default";
const FIXED_NOW = Date.parse("2026-03-01T00:00:00.000Z");
/** The pool a fixture pair lands in (model|provider|tier|kind|contextBand|prefixBand). */
const POOL_KEY = openRouterPoolKey({ model: MODEL, provider: PROVIDER, serviceTier: TIER, kind: "growing-history", contextBand: "16k-32k", prefixBand: "4k-16k" });

function sharedFingerprint(key: string, turns: number) {
  const messages: unknown[] = [];
  for (let index = 0; index < turns; index++) {
    messages.push(index === 0
      ? { role: "user", content: `${"x".repeat(5000)}` }
      : { role: "user", content: `a later turn ${index}` });
  }
  return fingerprintOpenRouterRequest(key, { messages });
}

function seedChat(db: AppDb, chatId = "chat", branchId = "branch"): void {
  const stamp = new Date(FIXED_NOW).toISOString();
  db.insert(characters).values({ id: `character-${chatId}`, name: "Wiring", createdAt: stamp, updatedAt: stamp }).run();
  db.insert(chats).values({ id: chatId, characterId: `character-${chatId}`, activeBranchId: branchId, title: "Wiring", createdAt: stamp, updatedAt: stamp }).run();
  db.insert(chatBranches).values({ id: branchId, chatId, label: "Branch", createdAt: stamp }).run();
}

describe("wireOpenRouterCacheObservations — the registrations the server runs on", () => {
  test("a settle persists the branch's latest observation, and an eligible pair records its row", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-cache-wiring-"));
    const db = await createDb(join(root, "vibe-tavern.db"));
    seedChat(db);
    const store = new OpenRouterCacheObservationStore(db);
    const wiring = wireOpenRouterCacheObservations(store);
    const meter = new OpenRouterMetering(new OpenRouterRequestStore(db), undefined, wiring.collector);
    // The first hit is a cold start — no pair can exist yet — and its settle alone must
    // persist the latest observation: that is the settle seam's registration.
    const first = meter.begin({ sentAt: Date.now() - 2_000, freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(wiring.collector.fingerprintKey, 1) });
    first.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    expect(store.getLatestObservation("branch")).toMatchObject({ requestId: first.requestId, lastPairPoolKey: null });
    // The second hit heads the branch's first eligible pair — the pair seam records its row.
    const second = meter.begin({ sentAt: Date.now(), freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(wiring.collector.fingerprintKey, 2) });
    second.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    expect(store.getLatestObservation("branch")).toMatchObject({ requestId: second.requestId, lastPairPoolKey: POOL_KEY });
    expect(wiring.learner.counts(POOL_KEY)).toEqual([
      { band: "under-1m", hits: 1, eligible: 1, cachedTokens: 8_000, inputTokens: 16_000 },
    ]);
  });

  test("a second wiring over the same database (a restart) pairs the first request with the observation persisted before it", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-cache-wiring-restart-"));
    const dbPath = join(root, "vibe-tavern.db");

    // ── before the restart: the real wiring persists hit, pair and latest observation ──
    const db1 = await createDb(dbPath);
    seedChat(db1);
    const store1 = new OpenRouterCacheObservationStore(db1);
    const wiring1 = wireOpenRouterCacheObservations(store1);
    const meter1 = new OpenRouterMetering(new OpenRouterRequestStore(db1), undefined, wiring1.collector);
    const first = meter1.begin({ sentAt: Date.now() - 4_000, freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(wiring1.collector.fingerprintKey, 1) });
    first.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    const second = meter1.begin({ sentAt: Date.now(), freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(wiring1.collector.fingerprintKey, 2) });
    second.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    const persisted = store1.getLatestObservation("branch");
    expect(persisted).toMatchObject({ requestId: second.requestId, lastPairPoolKey: POOL_KEY });
    const persistedCompletedAt = persisted?.completedAt;
    if (persistedCompletedAt === undefined) throw new Error("The fixture must persist a completed latest observation");

    // ── after the restart: a second wiring over the same database restores the persisted
    // observations before any dispatch — the first request pairs with the one persisted
    // before it. The gap runs from the PERSISTED completion, proving the previous member is
    // the restored observation, not a cold start; a dropped restore, a dropped registration
    // or a regenerated fingerprint secret each fail this.
    const db2 = await createDb(dbPath);
    const store2 = new OpenRouterCacheObservationStore(db2);
    const wiring2 = wireOpenRouterCacheObservations(store2);
    const meter2 = new OpenRouterMetering(new OpenRouterRequestStore(db2), undefined, wiring2.collector);
    const sentAtAfter = Date.now();
    const third = meter2.begin({ sentAt: sentAtAfter, freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(wiring2.collector.fingerprintKey, 3) });
    third.settle({ sentAt: sentAtAfter, inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    const spanning = store2.getPairObservation(third.requestId);
    expect(spanning).toMatchObject({ gapMs: sentAtAfter - persistedCompletedAt, hit: true });
    expect(store2.listPoolObservations(POOL_KEY)).toHaveLength(2);
    expect(store2.getLatestObservation("branch")).toMatchObject({ requestId: third.requestId, lastPairPoolKey: POOL_KEY });
  });
});
