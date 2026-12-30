/**
 * OpenAI ChatGPT-plan account token lifecycle (SO-23): single-flight refresh
 * with rotation, terminal versus transient failure handling,
 * `earliest_refresh_at` honoring, bounded revocation, and the saved-account
 * service (picker semantics, sign-out warning, credential clearing).
 *
 * OpenAI is a fixture at the network boundary: the manager's injected `fetch`
 * answers discovery and the token/revocation endpoints, and every wait is a
 * parked promise or a recorded injected delay. No real account and no live
 * traffic. Credentials are synthetic strings; nothing is echoed into failure
 * output beyond those fixtures.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderOAuthAccountSummary } from "@vibe-tavern/api-contracts";
import { CHATGPT_PLAN_ENDPOINT, SIWC_DIRECT_SCOPE, SIWC_SCOPES } from "@vibe-tavern/domain";
import { testFetch } from "./test-fetch-seam.js";
import { createFixtureVault } from "./provider-oauth-vault-io-fixture.js";
import {
  createOpenAiPlanTokenManager, REVOCATION_ATTEMPTS, REVOCATION_BACKOFF_MS, TOKEN_REFRESH_MARGIN_MS,
} from "../src/domain/providers/siwc/openai-plan-tokens.js";
import {
  createProviderOAuthAccountService, ProviderOAuthAccountError,
  type ProviderOAuthRegistrationFact,
} from "../src/domain/providers/siwc/provider-oauth-account-service.js";
import {
  ProviderOAuthVaultError,
  type ProviderOAuthCredentialRecord, type ProviderOAuthVault,
} from "../src/domain/providers/siwc/provider-oauth-vault.js";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const SIWC_ISSUER = "https://auth.openai.com";
const DISCOVERY_URL = "https://auth.openai.com/.well-known/openid-configuration";
const TOKEN_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/token";
const REVOCATION_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/revoke";
const JWKS_URL = "https://auth.openai.com/siwc/jwks.json";
const RESOURCE = CHATGPT_PLAN_ENDPOINT;
const EMAIL = "user@example.test";
const ACCOUNT = "reg_alpha";
const OTHER_ACCOUNT = "reg_beta";

/** Terminal refresh-error codes (official errors-and-recovery page). */
const TERMINAL_REFRESH_ERRORS = [
  "invalid_grant", "invalid_refresh_token", "token_expired",
  "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused",
] as const;

function credential(overrides: Partial<ProviderOAuthCredentialRecord> = {}): ProviderOAuthCredentialRecord {
  return {
    registrationId: ACCOUNT,
    issuer: SIWC_ISSUER,
    subject: "subject-alpha",
    clientId: "oaiapp_client-alpha",
    accessToken: "access-alpha-1",
    refreshToken: "refresh-alpha-1",
    idToken: "id-token-alpha-1",
    expiresAt: new Date(NOW + 2 * 60 * 60_000).toISOString(),
    scopes: [...SIWC_SCOPES],
    ...overrides,
  };
}

function registration(accountId: string, overrides: Partial<ProviderOAuthRegistrationFact> = {}): ProviderOAuthRegistrationFact {
  return {
    accountId,
    email: EMAIL,
    displayLabel: `Label ${accountId}`,
    signedOut: false,
    backgroundConsent: false,
    welcomeAcknowledged: false,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((step) => { resolve = step; });
  return { promise, resolve };
}

/** In-memory vault double for the vault INTERFACE. The real protected vault
 * (fs privacy, atomicity) is SO-21's suite; this unit's boundary is the
 * manager and service against that interface, and real-vault writes cost
 * ~1 s each on Windows — enough real writes in one test to blow bun's
 * 5 s per-test timeout. One test keeps the real vault end to end. */
function createMemoryVault(): ProviderOAuthVault {
  const records = new Map<string, ProviderOAuthCredentialRecord>();
  return {
    getHostId: async () => "urn:uuid:00000000-0000-4000-8000-000000000001",
    read: async (registrationId) => records.get(registrationId) ?? null,
    save: async (credential) => { records.set(credential.registrationId, credential); },
    remove: async (registrationId) => { records.delete(registrationId); },
  };
}

function defaultDiscovery(): Record<string, string> {
  return {
    issuer: SIWC_ISSUER,
    authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
    token_endpoint: TOKEN_ENDPOINT,
    jwks_uri: JWKS_URL,
    revocation_endpoint: REVOCATION_ENDPOINT,
  };
}

/** Synthetic OpenAI endpoints: discovery, the refresh token endpoint, and the
 * revocation endpoint, served through the manager's injected fetch. A refresh
 * override set via `onRefresh` is ONE-SHOT; unoverridden refresh responses
 * rotate synthetic tokens (`access-rotated-<n>` …). `holdNextRefresh` parks
 * one in-flight refresh so a concurrent operation can queue behind the
 * per-account lock. */
function createProviderDouble() {
  const refreshCalls: URLSearchParams[] = [];
  const revocationCalls: URLSearchParams[] = [];
  const destinations: { url: string; redirect: RequestInit["redirect"] }[] = [];
  let discoveryBody: unknown = defaultDiscovery();
  let rotation = 0;
  let pendingRefresh: (() => Response) | null = null;
  let holdRefresh: Promise<void> | null = null;
  let revocationBehavior: (attempt: number) => Response = () => new Response(null, { status: 200 });
  let revocationAttempts = 0;
  const refreshStarted = createDeferred();
  const fetchFn = testFetch(async (input, init) => {
    const url = String(input);
    destinations.push({ url, redirect: init?.redirect });
    const form = init?.method === "POST" && typeof init?.body === "string"
      ? new URLSearchParams(init.body)
      : new URLSearchParams();
    if (url === DISCOVERY_URL) return jsonResponse(discoveryBody);
    if (url === TOKEN_ENDPOINT) {
      refreshCalls.push(form);
      refreshStarted.resolve();
      if (holdRefresh) {
        const gate = holdRefresh;
        holdRefresh = null;
        await gate;
      }
      const build = pendingRefresh;
      pendingRefresh = null;
      if (build) return build();
      rotation += 1;
      return jsonResponse({
        access_token: `access-rotated-${rotation}`,
        refresh_token: `refresh-rotated-${rotation}`,
        id_token: `id-rotated-${rotation}`,
        token_type: "Bearer",
        expires_in: 3600,
        scope: [...SIWC_SCOPES].join(" "),
      });
    }
    if (url === REVOCATION_ENDPOINT) {
      revocationCalls.push(form);
      return revocationBehavior(++revocationAttempts);
    }
    throw new Error(`unexpected provider URL: ${url}`);
  });
  return {
    fetchFn, refreshCalls, revocationCalls, destinations, refreshStarted: refreshStarted.promise,
    setDiscovery: (body: unknown) => { discoveryBody = body; },
    onRefresh: (build: () => Response) => { pendingRefresh = build; },
    holdNextRefresh: (gate: Promise<void>) => { holdRefresh = gate; },
    onRevocation: (build: (attempt: number) => Response) => { revocationBehavior = build; },
  };
}

interface Harness {
  readonly vault: ProviderOAuthVault;
  readonly provider: ReturnType<typeof createProviderDouble>;
  readonly tokens: ReturnType<typeof createOpenAiPlanTokenManager>;
  readonly service: ReturnType<typeof createProviderOAuthAccountService>;
  readonly delays: number[];
  readonly registrations: Map<string, ProviderOAuthRegistrationFact>;
  readonly marksSignedOut: string[];
  readonly profileCounts: Map<string, number>;
  readonly profileQueries: string[];
  readonly linkQueries: string[];
  advanceClock(ms: number): void;
}

let activeHarness: Harness | null = null;

afterEach(() => { activeHarness = null; });

async function createHarness(options: {
  vault?: ProviderOAuthVault;
  realVault?: boolean;
  authorizeCredential?: (record: ProviderOAuthCredentialRecord) => Promise<boolean>;
} = {}): Promise<Harness> {
  const vault = options.vault ?? (options.realVault === true
    ? createFixtureVault(await mkdtemp(join(tmpdir(), "vt-siwc-tokens-"))).vault
    : createMemoryVault());
  const provider = createProviderDouble();
  const delays: number[] = [];
  let now = NOW;
  const registrations = new Map<string, ProviderOAuthRegistrationFact>();
  const marksSignedOut: string[] = [];
  const profileCounts = new Map<string, number>();
  const profileQueries: string[] = [];
  const linkQueries: string[] = [];
  const tokens = createOpenAiPlanTokenManager({
    vault,
    authorizeCredential: async (record) => registrations.get(record.registrationId)?.signedOut !== true
      && (await options.authorizeCredential?.(record) ?? true),
    clock: () => now,
    fetch: provider.fetchFn,
    delay: async (ms) => { delays.push(ms); },
  });
  const service = createProviderOAuthAccountService({
    vault,
    tokens,
    listRegistrations: async () => [...registrations.values()],
    markRegistrationSignedOut: async (accountId) => {
      marksSignedOut.push(accountId);
      const row = registrations.get(accountId);
      if (row) registrations.set(accountId, { ...row, signedOut: true, backgroundConsent: false });
    },
    countAccountProfiles: async (accountId) => { profileQueries.push(accountId); return profileCounts.get(accountId) ?? 0; },
    countAccountLinks: async (accountId) => { linkQueries.push(accountId); return 0; },
  });
  const harness: Harness = {
    vault, provider, tokens, service, delays, registrations, marksSignedOut,
    profileCounts, profileQueries, linkQueries,
    advanceClock: (ms) => { now += ms; },
  };
  activeHarness = harness;
  return harness;
}

describe("OpenAI ChatGPT-plan token lifecycle", () => {
  test("serves a cached access token without provider traffic while it is valid", async () => {
    const h = await createHarness();
    await h.vault.save(credential());
    const outcome = await h.tokens.getAccessToken(ACCOUNT);
    expect(outcome).toEqual({ ok: true, accessToken: "access-alpha-1" });
    expect(h.provider.refreshCalls).toHaveLength(0);
    expect(h.provider.revocationCalls).toHaveLength(0);
    expect(h.delays).toEqual([]);
  });

  test("refreshes an expiring token with the documented form-encoded request and rotates the credential", async () => {
    // Real vault and disk publication; native Windows ACLs are pinned in provider-oauth-vault.test.
    const h = await createHarness({ realVault: true });
    await h.vault.save(credential({ expiresAt: new Date(NOW + 30_000).toISOString() }));
    const outcome = await h.tokens.getAccessToken(ACCOUNT);
    expect(outcome).toEqual({ ok: true, accessToken: "access-rotated-1" });
    expect(h.provider.refreshCalls).toHaveLength(1);
    const form = h.provider.refreshCalls[0];
    if (!form) throw new Error("Expected exactly one refresh request");
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("client_id")).toBe("oaiapp_client-alpha");
    expect(form.get("refresh_token")).toBe("refresh-alpha-1");
    expect(form.get("resource")).toBe(RESOURCE);
    expect(form.get("scope")).toBeNull();
    expect(form.get("client_secret")).toBeNull();
    expect(h.provider.destinations).toEqual([{ url: TOKEN_ENDPOINT, redirect: "error" }]);
    const stored = await h.vault.read(ACCOUNT);
    if (!stored) throw new Error("Expected the rotated credential in the vault");
    expect(stored.accessToken).toBe("access-rotated-1");
    expect(stored.refreshToken).toBe("refresh-rotated-1");
    expect(stored.idToken).toBe("id-rotated-1");
    expect(stored.scopes).toEqual([...SIWC_SCOPES]);
    expect(stored.expiresAt).toBe(new Date(NOW + 3_600_000).toISOString());
  });

  test("does not materialize a plan bearer or refresh an identity-only grant", async () => {
    const h = await createHarness();
    for (const expiresAt of [credential().expiresAt, new Date(NOW + 30_000).toISOString()]) {
      await h.vault.save(credential({ scopes: ["openid"], expiresAt }));
      expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: false, reason: "permission_required" });
    }
    expect(h.provider.refreshCalls).toHaveLength(0);
  });

  test.each(["openid", ""])("persists a rotated grant but never uses it without the direct scope (%j)", async (scope) => {
    const h = await createHarness();
    await h.vault.save(credential({ expiresAt: new Date(NOW + 30_000).toISOString() }));
    h.provider.onRefresh(() => jsonResponse({
      access_token: "access-narrowed", refresh_token: "refresh-narrowed", expires_in: 3600, scope,
    }));
    expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: false, reason: "permission_required" });
    expect((await h.vault.read(ACCOUNT))?.refreshToken === "refresh-narrowed").toBe(true);
    expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: false, reason: "permission_required" });
    expect(h.provider.refreshCalls).toHaveLength(1);
  });

  test("serializes concurrent refreshes into exactly one provider call", async () => {
    const h = await createHarness();
    await h.vault.save(credential({ expiresAt: new Date(NOW + 30_000).toISOString() }));
    const gate = createDeferred();
    h.provider.holdNextRefresh(gate.promise);
    const first = h.tokens.getAccessToken(ACCOUNT);
    const second = h.tokens.getAccessToken(ACCOUNT);
    await h.provider.refreshStarted;
    gate.resolve();
    expect(await first).toEqual({ ok: true, accessToken: "access-rotated-1" });
    expect(await second).toEqual({ ok: true, accessToken: "access-rotated-1" });
    expect(h.provider.refreshCalls).toHaveLength(1);
    const stored = await h.vault.read(ACCOUNT);
    expect(stored?.refreshToken).toBe("refresh-rotated-1");
  });

  test("clears credentials on terminal refresh errors", async () => {
    const h = await createHarness();
    for (const code of TERMINAL_REFRESH_ERRORS) {
      await h.vault.save(credential({ expiresAt: new Date(NOW + 30_000).toISOString() }));
      h.provider.onRefresh(() => jsonResponse({ error: code }, 400));
      expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: false, reason: "terminal_grant" });
      expect(await h.vault.read(ACCOUNT)).toBeNull();
    }
    expect(h.provider.refreshCalls).toHaveLength(TERMINAL_REFRESH_ERRORS.length);
    expect(h.marksSignedOut).toEqual([]);
  });

  test("preserves credentials on transient failures and refreshes afterwards", async () => {
    const h = await createHarness();
    const original = credential({ expiresAt: new Date(NOW + 30_000).toISOString() });
    const variants: Array<() => Response> = [
      () => jsonResponse({ error: "server_error" }, 500),
      () => new Response("route unavailable", { status: 503 }),
      () => jsonResponse({ error: "some_future_error_code" }, 400),
      () => new Response("not-json", { status: 200, headers: { "content-type": "application/json" } }),
      () => jsonResponse({ access_token: "access-no-rotation", expires_in: 3600 }),
    ];
    for (const build of variants) {
      await h.vault.save(original);
      h.provider.onRefresh(build);
      expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: false, reason: "transient" });
      const kept = await h.vault.read(ACCOUNT);
      expect(kept?.accessToken).toBe("access-alpha-1");
      expect(kept?.refreshToken).toBe("refresh-alpha-1");
    }
    // Network failure and timeout both surface as a rejected fetch: the token
    // set must survive them the same way.
    await h.vault.save(original);
    h.provider.onRefresh(() => { throw new Error("synthetic network failure"); });
    expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: false, reason: "transient" });
    expect((await h.vault.read(ACCOUNT))?.refreshToken).toBe("refresh-alpha-1");

    h.provider.onRefresh(() => jsonResponse({
      access_token: "access-rotated-final", refresh_token: "refresh-rotated-final",
      id_token: "id-rotated-final", expires_in: 3600, scope: [...SIWC_SCOPES].join(" "),
    }));
    expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: true, accessToken: "access-rotated-final" });
    expect((await h.vault.read(ACCOUNT))?.refreshToken).toBe("refresh-rotated-final");
  });

  test("reports invalid_client as a configuration defect and preserves credentials", async () => {
    const h = await createHarness();
    await h.vault.save(credential({ expiresAt: new Date(NOW + 30_000).toISOString() }));
    h.provider.onRefresh(() => jsonResponse({ error: "invalid_client" }, 400));
    expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: false, reason: "invalid_client" });
    const kept = await h.vault.read(ACCOUNT);
    expect(kept?.refreshToken).toBe("refresh-alpha-1");
    expect(h.provider.refreshCalls).toHaveLength(1);
  });

  test("honors earliest_refresh_at and ignores a hint from another token chain", async () => {
    const h = await createHarness();
    await h.vault.save(credential({ expiresAt: new Date(NOW + 10_000).toISOString() }));
    // First refresh: no hint exists yet, so no delay is recorded. The rotated
    // token is short-lived and carries the next allowed refresh instant.
    h.provider.onRefresh(() => jsonResponse({
      access_token: "access-rotated-1", refresh_token: "refresh-rotated-1", id_token: "id-rotated-1",
      expires_in: 1, scope: [...SIWC_SCOPES].join(" "),
      earliest_refresh_at: new Date(NOW + 5_000).toISOString(),
    }));
    expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: true, accessToken: "access-rotated-1" });
    expect(h.delays).toEqual([]);
    // The rotated token sits inside the refresh margin: the next call must
    // wait for the provider's earliest_refresh_at before sending anything.
    h.provider.onRefresh(() => jsonResponse({
      access_token: "access-rotated-2", refresh_token: "refresh-rotated-2", id_token: "id-rotated-2",
      expires_in: 3600, scope: [...SIWC_SCOPES].join(" "),
      earliest_refresh_at: new Date(NOW + 7_000).toISOString(),
    }));
    expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: true, accessToken: "access-rotated-2" });
    expect(h.delays).toEqual([5_000]);
    expect(h.provider.refreshCalls).toHaveLength(2);
    // A re-login saves a different token chain: the hint bound to the old
    // chain must be ignored, so the next refresh sends with no recorded wait.
    h.provider.onRefresh(() => jsonResponse({
      access_token: "access-final", refresh_token: "refresh-final", id_token: "id-final",
      expires_in: 3600, scope: [...SIWC_SCOPES].join(" "),
    }));
    await h.vault.save(credential({
      accessToken: "access-relogin-1", refreshToken: "refresh-relogin-1", idToken: "id-relogin-1",
      expiresAt: new Date(NOW + 30_000).toISOString(),
    }));
    expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: true, accessToken: "access-final" });
    expect(h.delays).toEqual([5_000]);
    expect(h.provider.refreshCalls[2]?.get("refresh_token")).toBe("refresh-relogin-1");
  });

  test("reports needs_sign_in without credentials and vault_unavailable when storage fails", async () => {
    const h = await createHarness();
    expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: false, reason: "needs_sign_in" });
    expect(h.provider.refreshCalls).toHaveLength(0);

    const brokenVault: ProviderOAuthVault = {
      getHostId: () => Promise.reject(new ProviderOAuthVaultError("privacy_unavailable")),
      read: () => Promise.reject(new ProviderOAuthVaultError("storage_unavailable")),
      save: () => Promise.reject(new ProviderOAuthVaultError("storage_unavailable")),
      remove: () => Promise.reject(new ProviderOAuthVaultError("storage_unavailable")),
    };
    const broken = await createHarness({ vault: brokenVault });
    expect(await broken.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: false, reason: "vault_unavailable" });
    expect(broken.provider.refreshCalls).toHaveLength(0);
  });
});

describe("OpenAI ChatGPT-plan revocation", () => {
  test("posts the documented form to the discovery revocation endpoint and confirms on an empty 200", async () => {
    const h = await createHarness();
    const stored = credential({ refreshToken: "refresh-alpha-revoked" });
    expect(await h.tokens.revoke(stored)).toBe("confirmed");
    expect(h.provider.revocationCalls).toHaveLength(1);
    const form = h.provider.revocationCalls[0];
    if (!form) throw new Error("Expected exactly one revocation request");
    expect(form.get("token")).toBe("refresh-alpha-revoked");
    expect(form.get("token_type_hint")).toBe("refresh_token");
    expect(form.get("client_id")).toBe("oaiapp_client-alpha");
    expect(h.provider.destinations).toEqual([
      { url: DISCOVERY_URL, redirect: "error" }, { url: REVOCATION_ENDPOINT, redirect: "error" },
    ]);
    expect(form.get("client_secret")).toBeNull();
    expect(h.delays).toEqual([]);
  });

  test("retries boundedly on network and 5xx failures, then confirms or reports unconfirmed", async () => {
    const h = await createHarness();
    // Network failure, then a 500, then success: confirmed within the bound.
    let networkFailures = 0;
    h.provider.onRevocation((attempt) => {
      if (attempt <= 2) {
        if (attempt === 1) { networkFailures += 1; throw new Error("synthetic network failure"); }
        return new Response("unavailable", { status: 500 });
      }
      return new Response(null, { status: 200 });
    });
    expect(await h.tokens.revoke(credential())).toBe("confirmed");
    expect(h.provider.revocationCalls).toHaveLength(3);
    expect(h.delays).toEqual([REVOCATION_BACKOFF_MS, REVOCATION_BACKOFF_MS]);

    // Persistent 5xx exhausts the bound and reports unconfirmed.
    const h2 = await createHarness();
    h2.provider.onRevocation(() => new Response("unavailable", { status: 500 }));
    expect(await h2.tokens.revoke(credential())).toBe("unconfirmed");
    expect(h2.provider.revocationCalls).toHaveLength(REVOCATION_ATTEMPTS);
    expect(h2.delays).toEqual([REVOCATION_BACKOFF_MS, REVOCATION_BACKOFF_MS]);
  });

  test.each([undefined, "http://auth.openai.com/api/accounts/oauth/revoke", "https://elsewhere.example.test/revoke"])(
    "reports unconfirmed without posting when discovery has no trusted revocation endpoint (%j)", async (endpoint) => {
      const h = await createHarness();
      h.provider.setDiscovery({ ...defaultDiscovery(), revocation_endpoint: endpoint });
      expect(await h.tokens.revoke(credential())).toBe("unconfirmed");
      expect(h.provider.destinations.map(({ url }) => url)).toEqual([DISCOVERY_URL]);
    },
  );
});

describe("provider-oauth-account-service", () => {
  test("lists saved accounts with readiness isolated by registration id, never email", async () => {
    const h = await createHarness();
    h.registrations.set(ACCOUNT, registration(ACCOUNT));
    h.registrations.set("reg_beta", registration("reg_beta"));
    h.registrations.set("reg_gamma", registration("reg_gamma", { signedOut: true }));
    h.registrations.set("reg_delta", registration("reg_delta", { signedOut: false }));
    await h.vault.save(credential());
    await h.vault.save(credential({
      registrationId: "reg_beta", subject: "subject-beta", clientId: "oaiapp_client-beta",
      accessToken: "access-beta-1", refreshToken: "refresh-beta-1", idToken: "id-token-beta-1",
      scopes: ["openid", "profile", "email"],
    }));
    await h.vault.save(credential({
      registrationId: "reg_gamma", subject: "subject-gamma", clientId: "oaiapp_client-gamma",
      accessToken: "access-gamma-1", refreshToken: "refresh-gamma-1", idToken: "id-token-gamma-1",
    }));
    const expected: ProviderOAuthAccountSummary[] = [
      { accountId: ACCOUNT, displayLabel: `Label ${ACCOUNT}`, email: EMAIL, readiness: "ready", backgroundConsent: false, welcomeAcknowledged: false },
      { accountId: "reg_beta", displayLabel: "Label reg_beta", email: EMAIL, readiness: "permission_required", backgroundConsent: false, welcomeAcknowledged: false },
      { accountId: "reg_gamma", displayLabel: "Label reg_gamma", email: EMAIL, readiness: "needs_sign_in", backgroundConsent: false, welcomeAcknowledged: false },
      { accountId: "reg_delta", displayLabel: "Label reg_delta", email: EMAIL, readiness: "needs_sign_in", backgroundConsent: false, welcomeAcknowledged: false },
    ];
    expect(await h.service.listAccounts()).toEqual(expected);
  });

  test("previews the sign-out warning counts from the bound profiles and links", async () => {
    const h = await createHarness();
    h.registrations.set(ACCOUNT, registration(ACCOUNT));
    h.profileCounts.set(ACCOUNT, 3);
    expect(await h.service.describeSignOut(ACCOUNT)).toEqual({ profiles: 3, links: 0 });
    expect(h.profileQueries).toEqual([ACCOUNT]);
    expect(h.linkQueries).toEqual([ACCOUNT]);
    await expect(h.service.describeSignOut("reg_unknown")).rejects.toMatchObject({ code: "account_not_found" });
    await expect(h.service.describeSignOut("not an id")).rejects.toMatchObject({ code: "account_not_found" });
  });

  test("signs out with confirmed revocation: aborts this account's calls, clears tokens, retains the registration", async () => {
    const h = await createHarness();
    h.registrations.set(ACCOUNT, registration(ACCOUNT));
    h.registrations.set(OTHER_ACCOUNT, registration(OTHER_ACCOUNT));
    await h.vault.save(credential());
    await h.vault.save(credential({
      registrationId: OTHER_ACCOUNT, subject: "subject-beta", clientId: "oaiapp_client-beta",
      accessToken: "access-beta-1", refreshToken: "refresh-beta-1", idToken: "id-token-beta-1",
    }));
    const aborted: string[] = [];
    const handle = h.service.calls.track(ACCOUNT, () => aborted.push(ACCOUNT));
    h.service.calls.track(OTHER_ACCOUNT, () => aborted.push(OTHER_ACCOUNT));

    expect(await h.service.signOut(ACCOUNT)).toEqual({ status: "signed_out", revocation: "confirmed" });
    expect(aborted).toEqual([ACCOUNT]);
    expect(await h.vault.read(ACCOUNT)).toBeNull();
    expect(h.marksSignedOut).toEqual([ACCOUNT]);
    // The registration mapping is retained: the fake store has no removal
    // path and the row survives (the store's own retention is SO-12's suite).
    expect(h.registrations.has(ACCOUNT)).toBe(true);
    // Sign-out consults neither warning-count seam nor other accounts.
    expect(h.profileQueries).toEqual([]);
    expect(h.linkQueries).toEqual([]);
    expect((await h.vault.read(OTHER_ACCOUNT))?.refreshToken).toBe("refresh-beta-1");
    expect(h.provider.revocationCalls[0]?.get("client_id")).toBe("oaiapp_client-alpha");
    handle.dispose();
  });

  test("signs out unconfirmed when there is nothing to revoke and still clears and marks", async () => {
    const h = await createHarness();
    h.registrations.set(ACCOUNT, registration(ACCOUNT));
    // No refresh token retained: no renewable session to revoke remotely.
    await h.vault.save(credential({ refreshToken: null }));
    expect(await h.service.signOut(ACCOUNT)).toEqual({ status: "signed_out", revocation: "unconfirmed" });
    expect(h.provider.revocationCalls).toHaveLength(0);
    expect(await h.vault.read(ACCOUNT)).toBeNull();
    expect(h.marksSignedOut).toEqual([ACCOUNT]);

    // No credential at all: the same idempotent local outcome.
    expect(await h.service.signOut(ACCOUNT)).toEqual({ status: "signed_out", revocation: "unconfirmed" });
    expect(h.provider.revocationCalls).toHaveLength(0);
    expect(h.marksSignedOut).toEqual([ACCOUNT, ACCOUNT]);
    expect(h.registrations.has(ACCOUNT)).toBe(true);
  });

  test("serializes sign-out against an in-flight refresh and revokes the rotated token", async () => {
    const h = await createHarness();
    h.registrations.set(ACCOUNT, registration(ACCOUNT));
    await h.vault.save(credential({ expiresAt: new Date(NOW + 30_000).toISOString() }));
    const gate = createDeferred();
    h.provider.holdNextRefresh(gate.promise);
    const refresh = h.tokens.getAccessToken(ACCOUNT);
    await h.provider.refreshStarted;
    const signOut = h.service.signOut(ACCOUNT);
    gate.resolve();
    expect(await refresh).toEqual({ ok: true, accessToken: "access-rotated-1" });
    expect(await signOut).toEqual({ status: "signed_out", revocation: "confirmed" });
    // The revocation named the ROTATED refresh token — the one actually stored
    // when the revocation ran, never the pre-rotation token.
    expect(h.provider.revocationCalls[0]?.get("token")).toBe("refresh-rotated-1");
    expect(await h.vault.read(ACCOUNT)).toBeNull();
    expect(h.marksSignedOut).toEqual([ACCOUNT]);
  });

  test("does not materialize credentials outside their live registration", async () => {
    const h = await createHarness({ authorizeCredential: async (record) => record.clientId === "oaiapp_expected" });
    await h.vault.save(credential());
    expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: false, reason: "needs_sign_in" });
    expect(h.provider.refreshCalls).toHaveLength(0);
  });

  test("disables account use even if sign-out cannot remove its local record", async () => {
    const vault = createMemoryVault();
    const h = await createHarness({ vault: { ...vault, remove: async () => { throw new ProviderOAuthVaultError("storage_unavailable"); } } });
    h.registrations.set(ACCOUNT, registration(ACCOUNT));
    await h.vault.save(credential());
    await expect(h.service.signOut(ACCOUNT)).rejects.toMatchObject({ code: "vault_unavailable" });
    expect((await h.vault.read(ACCOUNT)) !== null).toBe(true);
    expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: false, reason: "needs_sign_in" });
    expect((await h.service.listAccounts())[0]?.readiness).toBe("needs_sign_in");
  });

  test("refuses new token use after sign-out while same-email accounts stay isolated", async () => {
    const h = await createHarness();
    h.registrations.set(ACCOUNT, registration(ACCOUNT));
    h.registrations.set(OTHER_ACCOUNT, registration(OTHER_ACCOUNT));
    await h.vault.save(credential());
    await h.vault.save(credential({
      registrationId: OTHER_ACCOUNT, subject: "subject-beta", clientId: "oaiapp_client-beta",
      accessToken: "access-beta-1", refreshToken: "refresh-beta-1", idToken: "id-token-beta-1",
    }));
    expect(await h.service.signOut(ACCOUNT)).toEqual({ status: "signed_out", revocation: "confirmed" });
    expect(await h.tokens.getAccessToken(ACCOUNT)).toEqual({ ok: false, reason: "needs_sign_in" });
    expect(await h.tokens.getAccessToken(OTHER_ACCOUNT)).toEqual({ ok: true, accessToken: "access-beta-1" });
    // The signed-out account cannot trigger a refresh either.
    expect(h.provider.refreshCalls).toHaveLength(0);
    await expect(h.service.signOut("reg_unknown")).rejects.toBeInstanceOf(ProviderOAuthAccountError);
  });
});
