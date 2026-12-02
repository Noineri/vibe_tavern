/**
 * SO-24 route boundary for the ChatGPT-plan sign-in: typed local-admin
 * mutations and sanitized status under `/api/providers/oauth/openai`, served
 * by the real app over real SQLite.
 *
 * Pinned here: the strict loopback-socket gate on every credential operation
 * (LAN admin sessions and the `VIBE_TAVERN_TRUST_PRIVATE` escape hatch are
 * refused), the per-browser-session flow ownership (another session's status,
 * cancel, and launch are refused; an expired flow reads as expired), the
 * one-use VT launch navigation (302 to the loopback listener, never an OpenAI
 * URL or a ticket in JSON), no-store on every response including errors,
 * sanitized status projection, and the sign-out / welcome-acknowledgment /
 * background-consent operations through the real stores.
 *
 * No real account and no live OpenAI traffic: the provider is a fixture at
 * the flow manager's injected `fetch` boundary, and the default vault is an
 * in-memory double (the flagship completion test keeps the real protected
 * vault end to end). Responses are parsed with the SO-13 wire schemas, so a
 * shape drift fails the test before an assertion does.
 *
 * Test fixtures are fork #1 of services/api/test/openai-plan-oauth.test.ts
 * (subset: EC signing key, synthetic provider double, drive-to-authorize
 * mechanics) — the boundary differs (routes + real stores), the provider
 * fixtures are the same shapes; a third occurrence must unify.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign as signBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  providerOAuthBackgroundConsentSchema, providerOAuthFlowStatusSchema,
  providerOAuthLaunchPath, providerOAuthLoginResponseSchema,
  providerOAuthSignOutResponseSchema, providerOAuthStatusSchema,
  providerOAuthWelcomeResponseSchema,
} from "@vibe-tavern/api-contracts";
import { CHATGPT_PLAN_ENDPOINT, SIWC_DIRECT_SCOPE, SIWC_SCOPES } from "@vibe-tavern/domain";
import { createStoreContainer, ProviderOAuthStore, type StoreContainer } from "@vibe-tavern/db";
import { createProviderOAuthAdapter } from "../src/api/adapters/provider-oauth-adapter.js";
import {
  createProviderOAuthVault,
  type ProviderOAuthCredentialRecord, type ProviderOAuthVault,
} from "../src/domain/providers/siwc/provider-oauth-vault.js";
import { FLOW_TTL_MS } from "../src/domain/providers/siwc/openai-plan-oauth.js";
import { createApp } from "../src/server/app-factory.js";
import { guardModelDiscovery } from "./model-discovery-guard.js";
import { makeRuntimeApi } from "./routes-test-builders.js";
import { testFetch } from "./test-fetch-seam.js";

guardModelDiscovery("api.openai.com");

// ── Synthetic OpenAI fixtures (fork subset, see header) ──────────────────

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const ISSUED_CLIENT_ID = "oaiapp_issued-one";
const SUBJECT = "subject-one";
const EMAIL = "user@example.test";
const AUTH_CODE = "synthetic-authorization-code";
const ACCESS_TOKEN = "synthetic-access-token";
const SIWC_ISSUER = "https://auth.openai.com";
const TOKEN_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/token";
const JWKS_URL = "https://auth.openai.com/siwc/jwks.json";
const DISCOVERY_URL = "https://auth.openai.com/.well-known/openid-configuration";
const CALLBACK_PATH = "/auth/callback";

function makeSigningKey(kid: string) {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    kid, privateKey: pair.privateKey,
    publicJwk: { ...pair.publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" },
  };
}

const EC_KEY = makeSigningKey("synthetic-ec-key");

function signJwt(key: ReturnType<typeof makeSigningKey>, claims: Record<string, unknown>): string {
  const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signingInput = `${encode({ alg: "ES256", kid: key.kid, typ: "JWT" })}.${encode(claims)}`;
  const signature = signBytes("sha256", Buffer.from(signingInput, "utf8"), {
    key: key.privateKey, dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${signature.toString("base64url")}`;
}

function idTokenClaims(nonce: string): Record<string, unknown> {
  const nowSeconds = Math.floor(NOW / 1000);
  return {
    iss: SIWC_ISSUER, aud: ISSUED_CLIENT_ID, sub: SUBJECT, email: EMAIL,
    exp: nowSeconds + 3600, iat: nowSeconds, nonce,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

interface ProviderCall { readonly url: string; readonly method: string }

/** Synthetic OpenAI discovery/JWKS/token endpoints behind the injected fetch.
 * The ID token is minted per token exchange from the holder below, so the
 * callback's nonce (only known once the authorize URL exists) is honored. */
function createProviderDouble(keys: readonly ReturnType<typeof makeSigningKey>["publicJwk"][], idToken: () => string) {
  const calls: ProviderCall[] = [];
  const fetchFn = testFetch(async (input, init) => {
    const url = input instanceof URL ? input.toString() : String(input);
    calls.push({ url, method: init?.method ?? "GET" });
    if (url === DISCOVERY_URL) {
      return jsonResponse({
        issuer: SIWC_ISSUER,
        authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
        token_endpoint: TOKEN_ENDPOINT, jwks_uri: JWKS_URL,
      });
    }
    if (url === JWKS_URL) return jsonResponse({ keys });
    if (url === `${CHATGPT_PLAN_ENDPOINT}/models` && new Headers(init?.headers).get("authorization") === `Bearer ${ACCESS_TOKEN}`) {
      return jsonResponse({ models: [
        { slug: "listed-plan-model", display_name: "Listed model", visibility: "list" },
        { slug: "hidden-plan-model", visibility: "hidden" },
      ] });
    }
    if (url === TOKEN_ENDPOINT) {
      return jsonResponse({
        access_token: ACCESS_TOKEN, id_token: idToken(), refresh_token: "synthetic-refresh-token",
        token_type: "Bearer", expires_in: 3600, scope: SIWC_SCOPES.join(" "),
      });
    }
    return jsonResponse({ detail: "unexpected provider URL" }, 404);
  });
  return { calls, fetchFn, tokenExchanges: () => calls.filter((call) => call.url === TOKEN_ENDPOINT) };
}

/** In-memory ProviderOAuthVault double — the vault boundary itself stays
 * SO-21's pinned suite; the flagship completion test swaps the real vault in. */
function memoryVault(): ProviderOAuthVault & { stored: () => number } {
  const credentials = new Map<string, ProviderOAuthCredentialRecord>();
  return {
    getHostId: () => Promise.resolve(`urn:uuid:${crypto.randomUUID()}`),
    read: (registrationId) => Promise.resolve(credentials.get(registrationId) ?? null),
    save: (credential) => {
      credentials.set(credential.registrationId, credential);
      return Promise.resolve();
    },
    remove: (registrationId) => {
      credentials.delete(registrationId);
      return Promise.resolve();
    },
    stored: () => credentials.size,
  };
}

// ── Harness ──────────────────────────────────────────────────────────────

interface Harness {
  readonly app: Awaited<ReturnType<typeof createApp>>;
  readonly stores: StoreContainer;
  readonly oauth: ProviderOAuthStore;
  readonly vault: ProviderOAuthVault & { stored: () => number };
  readonly provider: ReturnType<typeof createProviderDouble>;
  advanceClock(ms: number): void;
  /** The nonce the live authorize URL carried; the synthetic ID token honors it. */
  armNonce(nonce: string): void;
  dispose(): Promise<void>;
}

let activeHarness: Harness | null = null;
let trustPrivateOriginal: string | undefined;
let trustPrivateTouched = false;

afterEach(async () => {
  const harness = activeHarness;
  activeHarness = null;
  if (harness) await harness.dispose();
});

afterEach(() => {
  if (trustPrivateTouched) {
    trustPrivateTouched = false;
    if (trustPrivateOriginal === undefined) delete process.env.VIBE_TAVERN_TRUST_PRIVATE;
    else process.env.VIBE_TAVERN_TRUST_PRIVATE = trustPrivateOriginal;
  }
});

const MOBILE_TOKEN = "test-mobile-token";
const LAN_ADDRESS = "192.168.1.50";

async function makeHarness(options: { realVault?: boolean } = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "vt-provider-oauth-api-"));
  const stores = await createStoreContainer(":memory:", root);
  const oauth = new ProviderOAuthStore(stores.db);
  const vault = options.realVault === true ? withStoredCount(createProviderOAuthVault(root)) : memoryVault();
  const nonceHolder: { nonce: string } = { nonce: "unfilled" };
  const provider = createProviderDouble([EC_KEY.publicJwk], () => signJwt(EC_KEY, idTokenClaims(nonceHolder.nonce)));
  let now = NOW;
  const providerOAuth = createProviderOAuthAdapter({
    stores, dataDir: root, vault, clock: () => now, fetch: provider.fetchFn,
  });
  const app = await createApp({
    runtime: makeRuntimeApi({ providerOAuth }),
    mobileAccessToken: MOBILE_TOKEN,
    enforceMobileAuth: true,
  });
  const harness: Harness = {
    app, stores, oauth, vault, provider,
    advanceClock: (ms) => { now += ms; },
    armNonce: (nonce) => { nonceHolder.nonce = nonce; },
    dispose: () => providerOAuth.dispose(),
  };
  activeHarness = harness;
  return harness;
}

/** The real vault's interface has no count; the flagship asserts the credential
 * file appeared and disappeared through a wrapping counter. */
function withStoredCount(vault: ProviderOAuthVault): ProviderOAuthVault & { stored: () => number } {
  let storedCount = 0;
  return {
    getHostId: () => vault.getHostId(),
    read: (id) => vault.read(id),
    save: (credential) => vault.save(credential).then(() => { storedCount += 1; }),
    remove: (id) => vault.remove(id).then(() => { storedCount = 0; }),
    stored: () => storedCount,
  };
}

/** A request from the machine itself — the only shape the credential gate admits. */
async function loopback(harness: Harness, path: string, init: RequestInit = {}): Promise<Response> {
  return await harness.app.request(path, init, { requestIP: () => ({ address: "127.0.0.1" }) });
}

/** A request from another device whose admin carries the valid mobile token. */
async function lanAdmin(harness: Harness, path: string, init: RequestInit = {}): Promise<Response> {
  return await harness.app.request(
    path,
    { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${MOBILE_TOKEN}` } },
    { requestIP: () => ({ address: LAN_ADDRESS }) },
  );
}

function asSession(cookieValue: string): Record<string, string> {
  return { Cookie: `vt_oauth_session=${cookieValue}` };
}

/** Start a session the way the SPA does: POST /login with no cookie, read the
 * server-issued session cookie back off the response. */
async function issuedSession(harness: Harness): Promise<{ cookie: string; login: ReturnType<typeof providerOAuthLoginResponseSchema.parse> }> {
  const response = await loopback(harness, "/api/providers/oauth/openai/login", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}),
  });
  expect(response.status).toBe(200);
  const setCookie = response.headers.get("set-cookie");
  expect(setCookie).toContain("vt_oauth_session=");
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("SameSite=Lax");
  expect(setCookie).toContain("Path=/api/providers/oauth/openai");
  const match = /vt_oauth_session=([^;]+)/.exec(setCookie ?? "");
  const login = providerOAuthLoginResponseSchema.parse(await response.json());
  return { cookie: match![1]!, login };
}

/** Seed one known registration row; returns its id. Registrations are
 * identified by (issuer, subject, client_id) — each seed derives a unique
 * identity unless the caller pins the fixture values. */
async function seedRegistration(harness: Harness, overrides: { subject?: string; clientId?: string; email?: string | null; displayLabel?: string } = {}): Promise<string> {
  const accountId = `reg_${crypto.randomUUID()}`;
  const suffix = accountId.slice(-8);
  await harness.oauth.saveRegistration({
    id: accountId, issuer: SIWC_ISSUER,
    subject: overrides.subject ?? `${SUBJECT}-${suffix}`,
    clientId: overrides.clientId ?? `${ISSUED_CLIENT_ID}-${suffix}`,
    email: overrides.email ?? EMAIL,
    displayLabel: overrides.displayLabel ?? "Private account",
  });
  return accountId;
}

/** Drive a started flow through the real one-use launch navigation to the
 * synthetic authorize URL, exactly like the owner's local browser would. */
async function driveToAuthorize(harness: Harness, cookie: string, login: ReturnType<typeof providerOAuthLoginResponseSchema.parse>) {
  const launch = await loopback(harness, login.launchPath, { headers: asSession(cookie) });
  expect(launch.status).toBe(302);
  const listenerUrl = launch.headers.get("location");
  expect(listenerUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/launch\?ticket=/);
  const listenerPort = new URL(listenerUrl!).port;
  expect(listenerPort).not.toBe("");
  const step = await fetch(listenerUrl!, { redirect: "manual" });
  expect(step.status).toBe(302);
  const authorize = new URL(step.headers.get("location")!);
  expect(`${authorize.origin}${authorize.pathname}`).toBe("https://auth.openai.com/api/accounts/authorize");
  const state = authorize.searchParams.get("state");
  const nonce = authorize.searchParams.get("nonce");
  expect(state).not.toBeNull();
  expect(nonce).not.toBeNull();
  harness.armNonce(nonce!);
  return { authorize, port: listenerPort };
}

async function completeCallback(authorize: URL, port: string): Promise<Response> {
  const callback = `http://127.0.0.1:${port}${CALLBACK_PATH}?${new URLSearchParams({
    state: authorize.searchParams.get("state") ?? "",
    code: AUTH_CODE,
    client_id: ISSUED_CLIENT_ID,
  }).toString()}`;
  return await fetch(callback, { redirect: "manual" });
}

// ── Tests ────────────────────────────────────────────────────────────────

describe("provider oauth routes — sanitized status", () => {
  test("projects registrations, links, and fixed capabilities without secrets", async () => {
    const h = await makeHarness();
    const accountId = await seedRegistration(h);
    await h.oauth.saveLink({ id: `link_${crypto.randomUUID()}`, alias: "Private VT", remoteInstanceId: "owner_instance", localAccountId: accountId });
    const status = providerOAuthStatusSchema.parse(await (await loopback(h, "/api/providers/oauth/openai/status")).json());
    expect(status.capabilities).toEqual({ directSignIn: true, localHelper: true, headlessPairing: false });
    expect(status.accounts).toEqual([{
      accountId, displayLabel: "Private account", email: EMAIL,
      readiness: "needs_sign_in", backgroundConsent: false, welcomeAcknowledged: false,
    }]);
    expect(status.links).toHaveLength(1);
    expect(status.links[0]).toMatchObject({ displayLabel: "Private VT", readiness: "helper_offline", backgroundConsent: false });
    const raw = JSON.stringify(status);
    expect(raw).not.toContain(ISSUED_CLIENT_ID);
    expect(raw).not.toContain("token");
    // Ordinary VT policy: a remote admin with the valid token may read status.
    const remote = providerOAuthStatusSchema.parse(await (await lanAdmin(h, "/api/providers/oauth/openai/status")).json());
    expect(remote.accounts).toHaveLength(1);
  });

  test("a revoked helper link reads helper_revoked and its consent resets", async () => {
    const h = await makeHarness();
    const linkId = `link_${crypto.randomUUID()}`;
    await h.oauth.saveLink({ id: linkId, alias: "Outbound VT", remoteInstanceId: "other", localAccountId: null });
    await h.oauth.setLinkBackgroundConsent(linkId, true);
    await h.oauth.revokeLink(linkId);
    const status = providerOAuthStatusSchema.parse(await (await loopback(h, "/api/providers/oauth/openai/status")).json());
    expect(status.links[0]).toMatchObject({ displayLabel: "Outbound VT", readiness: "helper_revoked", backgroundConsent: false });
  });
});

describe("provider oauth routes — local-admin gate", () => {
  const GATED: Array<[string, RequestInit]> = [
    ["/api/providers/oauth/openai/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
    ["/api/providers/oauth/openai/login/flow_x/cancel", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
    ["/api/providers/oauth/openai/login/flow_x/launch", { method: "GET" }],
    ["/api/providers/oauth/openai/accounts/reg_x/sign-out", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
    ["/api/providers/oauth/openai/accounts/reg_x/acknowledge-welcome", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }],
    ["/api/providers/oauth/openai/background-consent", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ planBinding: { kind: "local", accountId: "reg_x" }, allowed: true }) }],
  ];

  test("credential operations refuse LAN admin sessions even with a valid token", async () => {
    const h = await makeHarness();
    for (const [path, init] of GATED) {
      const response = await lanAdmin(h, path, init);
      expect(response.status).toBe(403);
      const body = await response.json() as { error: { kind: string } };
      expect(body.error.kind).toBe("Forbidden");
    }
  });

  test("the trusted-subnet escape hatch does not loosen the gate", async () => {
    const h = await makeHarness();
    trustPrivateTouched = true;
    trustPrivateOriginal = process.env.VIBE_TAVERN_TRUST_PRIVATE;
    process.env.VIBE_TAVERN_TRUST_PRIVATE = "1";
    for (const [path, init] of GATED) {
      const response = await lanAdmin(h, path, init);
      expect(response.status).toBe(403);
    }
  });

  test("mobile auth, the browser-origin guard, and unknown sockets stay in front, unchanged", async () => {
    const h = await makeHarness();
    const noToken = await h.app.request(
      "/api/providers/oauth/openai/login",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      { requestIP: () => ({ address: LAN_ADDRESS }) },
    );
    expect(noToken.status).toBe(401);
    const foreignOrigin = await h.app.request(
      "/api/providers/oauth/openai/login",
      { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.example" }, body: "{}" },
      { requestIP: () => ({ address: "127.0.0.1" }) },
    );
    expect(foreignOrigin.status).toBe(403);
    // Unknown socket provenance fails closed: mobile-auth passes a
    // token-bearing request, and the route gate then refuses the address it
    // cannot vouch for.
    const unknownSocket = await h.app.request(
      "/api/providers/oauth/openai/login",
      { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${MOBILE_TOKEN}` }, body: "{}" },
    );
    expect(unknownSocket.status).toBe(403);
    const body = await unknownSocket.json() as { error: { kind: string } };
    expect(body.error.kind).toBe("Forbidden");
  });
});

describe("provider oauth routes — login and session issuance", () => {
  test("login issues the session cookie and returns only the VT launch path", async () => {
    const h = await makeHarness();
    const { cookie, login } = await issuedSession(h);
    expect(login.launchPath).toBe(providerOAuthLaunchPath(login.flowId));
    const raw = JSON.stringify(login);
    expect(raw).not.toContain("auth.openai.com");
    expect(raw).not.toContain("ticket");
    expect(raw).not.toContain("token");
    // The issued cookie is the owner: polling with it finds the flow waiting.
    const own = providerOAuthFlowStatusSchema.parse(
      await (await loopback(h, `/api/providers/oauth/openai/login/${login.flowId}/status`, { headers: asSession(cookie) })).json(),
    );
    expect(own).toEqual({ status: "waiting", flowId: login.flowId });
  });

  test("a valid session header is honored without re-issuing; a malformed one is replaced", async () => {
    const h = await makeHarness();
    const { cookie } = await issuedSession(h);
    const honored = await loopback(h, "/api/providers/oauth/openai/login", {
      method: "POST", headers: { "Content-Type": "application/json", ...asSession(cookie) }, body: "{}",
    });
    expect(honored.status).toBe(200);
    expect(honored.headers.get("set-cookie")).toBeNull();
    const replaced = await loopback(h, "/api/providers/oauth/openai/login", {
      method: "POST", headers: { "Content-Type": "application/json", ...asSession("bogus") }, body: "{}",
    });
    expect(replaced.status).toBe(200);
    expect(replaced.headers.get("set-cookie")).toContain("vt_oauth_session=");
  });

  test("an unknown re-login account is refused before any listener starts", async () => {
    const h = await makeHarness();
    const response = await loopback(h, "/api/providers/oauth/openai/login", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ accountId: `reg_${crypto.randomUUID()}` }),
    });
    expect(response.status).toBe(404);
    expect(h.provider.calls).toHaveLength(0);
  });
});

describe("provider oauth routes — flow ownership and expiry", () => {
  test("another session's status read, cancel, and launch are refused", async () => {
    const h = await makeHarness();
    const { cookie, login } = await issuedSession(h);
    const foreign = asSession(crypto.randomUUID());
    const status = await loopback(h, `/api/providers/oauth/openai/login/${login.flowId}/status`, { headers: foreign });
    expect(status.status).toBe(404);
    const cancel = await loopback(h, `/api/providers/oauth/openai/login/${login.flowId}/cancel`, {
      method: "POST", headers: { "Content-Type": "application/json", ...foreign }, body: "{}",
    });
    expect(cancel.status).toBe(404);
    const launch = await loopback(h, login.launchPath, { headers: foreign });
    expect(launch.status).toBe(404);
    // The owner still sees the flow as waiting — nothing was consumed.
    const own = providerOAuthFlowStatusSchema.parse(
      await (await loopback(h, `/api/providers/oauth/openai/login/${login.flowId}/status`, { headers: asSession(cookie) })).json(),
    );
    expect(own).toEqual({ status: "waiting", flowId: login.flowId });
  });

  test("an expired flow reads as expired and can no longer launch", async () => {
    const h = await makeHarness();
    const { cookie, login } = await issuedSession(h);
    h.advanceClock(FLOW_TTL_MS + 1);
    const status = providerOAuthFlowStatusSchema.parse(
      await (await loopback(h, `/api/providers/oauth/openai/login/${login.flowId}/status`, { headers: asSession(cookie) })).json(),
    );
    expect(status).toEqual({ status: "expired", flowId: login.flowId });
    const launch = await loopback(h, login.launchPath, { headers: asSession(cookie) });
    expect(launch.status).toBe(404);
  });

  test("cancel settles the flow once and never touches the provider", async () => {
    const h = await makeHarness();
    const { cookie, login } = await issuedSession(h);
    const cancelled = providerOAuthFlowStatusSchema.parse(
      await (await loopback(h, `/api/providers/oauth/openai/login/${login.flowId}/cancel`, {
        method: "POST", headers: { "Content-Type": "application/json", ...asSession(cookie) }, body: "{}",
      })).json(),
    );
    expect(cancelled).toEqual({ status: "cancelled", flowId: login.flowId });
    const again = providerOAuthFlowStatusSchema.parse(
      await (await loopback(h, `/api/providers/oauth/openai/login/${login.flowId}/status`, { headers: asSession(cookie) })).json(),
    );
    expect(again).toEqual({ status: "cancelled", flowId: login.flowId });
    expect(h.provider.calls).toHaveLength(0);
  });
});

describe("provider oauth routes — launch navigation", () => {
  test("the one-use launch is a no-referrer 302 to the loopback listener, never JSON", async () => {
    const h = await makeHarness();
    const { cookie, login } = await issuedSession(h);
    const launch = await loopback(h, login.launchPath, { headers: asSession(cookie) });
    expect(launch.status).toBe(302);
    expect(launch.headers.get("cache-control")).toBe("no-store");
    expect(launch.headers.get("referrer-policy")).toBe("no-referrer");
    expect(launch.headers.get("location")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/launch\?ticket=/);
  });
});

describe("provider oauth routes — completed sign-in", () => {
  test("a real browser round-trip commits the registration and the status reads ready", async () => {
    const h = await makeHarness({ realVault: true });
    const { cookie, login } = await issuedSession(h);
    const { authorize, port } = await driveToAuthorize(h, cookie, login);
    const finish = await completeCallback(authorize, port);
    expect(finish.status).toBe(200);
    const page = await finish.text();
    expect(page).not.toContain("window.opener");
    expect(page).not.toContain(ACCESS_TOKEN);
    const status = providerOAuthFlowStatusSchema.parse(
      await (await loopback(h, `/api/providers/oauth/openai/login/${login.flowId}/status`, { headers: asSession(cookie) })).json(),
    );
    expect(status).toMatchObject({ status: "signed_in", flowId: login.flowId, account: { email: EMAIL, readiness: "ready" } });
    const overview = providerOAuthStatusSchema.parse(await (await loopback(h, "/api/providers/oauth/openai/status")).json());
    expect(overview.accounts).toHaveLength(1);
    expect(overview.accounts[0]).toMatchObject({ email: EMAIL, readiness: "ready", displayLabel: EMAIL });
    // The registration is store-backed, marked signed in, and label-derived.
    const rows = await h.oauth.listRegistrations();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ clientId: ISSUED_CLIENT_ID, subject: SUBJECT, email: EMAIL, displayLabel: EMAIL, signedOutAt: null });
    expect(h.vault.stored()).toBe(1);
    expect(h.provider.tokenExchanges()).toHaveLength(1);
  });
});

describe("provider oauth routes — account operations", () => {
  test("sign-out clears the local credential, retains the registration, and reports unconfirmed without a refresh token", async () => {
    const h = await makeHarness();
    const accountId = await seedRegistration(h);
    await h.vault.save({
      registrationId: accountId, issuer: SIWC_ISSUER, subject: SUBJECT, clientId: ISSUED_CLIENT_ID,
      accessToken: "synthetic-access", refreshToken: null, idToken: "synthetic-id-token",
      expiresAt: new Date(NOW + 3600_000).toISOString(), scopes: [...SIWC_SCOPES],
    });
    const { cookie } = await issuedSession(h);
    const signedOut = providerOAuthSignOutResponseSchema.parse(
      await (await loopback(h, `/api/providers/oauth/openai/accounts/${accountId}/sign-out`, {
        method: "POST", headers: { "Content-Type": "application/json", ...asSession(cookie) }, body: "{}",
      })).json(),
    );
    expect(signedOut).toEqual({ status: "signed_out", revocation: "unconfirmed" });
    expect(h.vault.stored()).toBe(0);
    expect(await h.oauth.getRegistration(accountId)).not.toBeNull();
    expect((await h.oauth.getRegistration(accountId))?.signedOutAt).not.toBeNull();
    const overview = providerOAuthStatusSchema.parse(await (await loopback(h, "/api/providers/oauth/openai/status")).json());
    expect(overview.accounts[0]).toMatchObject({ readiness: "needs_sign_in" });
  });

  test("sign-out refuses unknown accounts and LAN admins", async () => {
    const h = await makeHarness();
    await issuedSession(h);
    const unknown = await loopback(h, `/api/providers/oauth/openai/accounts/reg_${crypto.randomUUID()}/sign-out`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    expect(unknown.status).toBe(404);
    const lan = await lanAdmin(h, `/api/providers/oauth/openai/accounts/reg_x/sign-out`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    });
    expect(lan.status).toBe(403);
  });

  test("welcome acknowledgment persists once and refuses signed-out or unknown accounts", async () => {
    const h = await makeHarness();
    const accountId = await seedRegistration(h);
    const { cookie } = await issuedSession(h);
    const ackPath = `/api/providers/oauth/openai/accounts/${accountId}/acknowledge-welcome`;
    const ack = providerOAuthWelcomeResponseSchema.parse(
      await (await loopback(h, ackPath, { method: "POST", headers: { "Content-Type": "application/json", ...asSession(cookie) }, body: "{}" })).json(),
    );
    expect(ack).toEqual({ acknowledged: true });
    const overview = providerOAuthStatusSchema.parse(await (await loopback(h, "/api/providers/oauth/openai/status")).json());
    expect(overview.accounts[0]).toMatchObject({ welcomeAcknowledged: true });
    // A signed-out account that was never acknowledged cannot be acknowledged.
    const signedOutId = await seedRegistration(h);
    await h.oauth.markRegistrationSignedOut(signedOutId);
    const afterSignOut = await loopback(h, `/api/providers/oauth/openai/accounts/${signedOutId}/acknowledge-welcome`, {
      method: "POST", headers: { "Content-Type": "application/json", ...asSession(cookie) }, body: "{}",
    });
    expect(afterSignOut.status).toBe(409);
    const unknown = await loopback(h, `/api/providers/oauth/openai/accounts/reg_${crypto.randomUUID()}/acknowledge-welcome`, {
      method: "POST", headers: { "Content-Type": "application/json", ...asSession(cookie) }, body: "{}",
    });
    expect(unknown.status).toBe(404);
  });

  test("background consent writes through the exact local or helper binding and refuses dead bindings", async () => {
    const h = await makeHarness();
    const accountId = await seedRegistration(h);
    const linkId = `link_${crypto.randomUUID()}`;
    await h.oauth.saveLink({ id: linkId, alias: "Private VT", remoteInstanceId: "owner_instance", localAccountId: null });
    const { cookie } = await issuedSession(h);
    const consent = (binding: object, allowed: boolean) =>
      loopback(h, "/api/providers/oauth/openai/background-consent", {
        method: "POST", headers: { "Content-Type": "application/json", ...asSession(cookie) },
        body: JSON.stringify({ planBinding: binding, allowed }),
      });
    expect((await consent({ kind: "local", accountId }, true)).status).toBe(200);
    let overview = providerOAuthStatusSchema.parse(await (await loopback(h, "/api/providers/oauth/openai/status")).json());
    expect(overview.accounts[0]?.backgroundConsent).toBe(true);
    expect((await consent({ kind: "local", accountId }, false)).status).toBe(200);
    overview = providerOAuthStatusSchema.parse(await (await loopback(h, "/api/providers/oauth/openai/status")).json());
    expect(overview.accounts[0]?.backgroundConsent).toBe(false);
    expect((await consent({ kind: "helper", linkId }, true)).status).toBe(200);
    overview = providerOAuthStatusSchema.parse(await (await loopback(h, "/api/providers/oauth/openai/status")).json());
    expect(overview.links[0]?.backgroundConsent).toBe(true);
    await h.oauth.markRegistrationSignedOut(accountId);
    expect((await consent({ kind: "local", accountId }, true)).status).toBe(409);
    await h.oauth.revokeLink(linkId);
    expect((await consent({ kind: "helper", linkId }, true)).status).toBe(409);
    expect((await consent({ kind: "local", accountId: `reg_${crypto.randomUUID()}` }, true)).status).toBe(404);
    // The echo is the contract shape.
    const echoed = providerOAuthBackgroundConsentSchema.parse(
      await (await consent({ kind: "helper", linkId }, false)).json(),
    );
    expect(echoed).toEqual({ planBinding: { kind: "helper", linkId }, allowed: false });
  });
});

test("lists draft plan models for the exact admitted binding without saving or selecting a model", async () => {
  const h = await makeHarness();
  async function seedAccount(label: string, scopes: string[], accessToken: string) {
    const subject = `subject-${label}`;
    const clientId = `issued-${label}`;
    const accountId = await seedRegistration(h, { subject, clientId, displayLabel: label });
    await h.vault.save({ registrationId: accountId, issuer: SIWC_ISSUER, subject, clientId,
      accessToken, refreshToken: null, idToken: "synthetic-id-token", expiresAt: new Date(NOW + 3_600_000).toISOString(), scopes });
    return { kind: "local", accountId } as const;
  }
  const primary = await seedAccount("Ready", [...SIWC_SCOPES], ACCESS_TOKEN);
  const identityOnly = await seedAccount("Identity only", SIWC_SCOPES.filter((scope) => scope !== SIWC_DIRECT_SCOPE), "other-synthetic-token");
  const profile = await h.stores.providers.create({ name: "Bound profile", providerPreset: "openai", endpoint: CHATGPT_PLAN_ENDPOINT,
    coauthorTransport: "responses", authorization: { authKind: "chatgpt_plan", planBinding: primary } });
  await h.oauth.saveLink({ id: `link_${crypto.randomUUID()}`, alias: "Private VT", remoteInstanceId: "owner_instance", localAccountId: primary.accountId });
  const before = await h.stores.providers.listAll();
  const cache = await h.stores.providers.getCachedModels(profile.id);
  const path = "/api/providers/oauth/openai/models";
  const input = (binding: object): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(binding) });

  const missingScope = await loopback(h, path, input(identityOnly));
  expect(missingScope.status).toBe(400);
  expect(await missingScope.json()).toMatchObject({ error: { details: { reason: "permission_required" } } });
  const queryOnly = await h.app.request(`${path}?token=${MOBILE_TOKEN}`, input(primary), { requestIP: () => ({ address: LAN_ADDRESS }) });
  expect(queryOnly.status).toBe(401);
  expect(h.provider.calls).toEqual([]);

  const admitted = await lanAdmin(h, path, input(primary));
  expect(admitted.status).toBe(200);
  expect(admitted.headers.get("Cache-Control")).toBe("no-store");
  expect(await admitted.json()).toEqual({ models: [{ id: "listed-plan-model", label: "Listed model" }] });
  expect(h.provider.calls).toEqual([{ method: "GET", url: `${CHATGPT_PLAN_ENDPOINT}/models` }]);
  expect(await h.stores.providers.listAll()).toEqual(before);
  expect(await h.stores.providers.getCachedModels(profile.id)).toEqual(cache);
  const status = providerOAuthStatusSchema.parse(await (await loopback(h, "/api/providers/oauth/openai/status")).json());
  expect(status.accounts.find((entry) => entry.accountId === primary.accountId)?.signOutImpact).toEqual({ profiles: 1, links: 1 });
  expect(status.accounts.find((entry) => entry.accountId === identityOnly.accountId)?.signOutImpact).toEqual({ profiles: 0, links: 0 });
});

describe("provider oauth routes — no-store everywhere", () => {
  test("every response, errors included, carries Cache-Control: no-store", async () => {
    const h = await makeHarness();
    const { cookie, login } = await issuedSession(h);
    const foreign = asSession(crypto.randomUUID());
    const responses = [
      await loopback(h, "/api/providers/oauth/openai/status"),
      await loopback(h, `/api/providers/oauth/openai/login/${login.flowId}/status`, { headers: asSession(cookie) }),
      await loopback(h, `/api/providers/oauth/openai/login/${login.flowId}/cancel`, {
        method: "POST", headers: { "Content-Type": "application/json", ...asSession(cookie) }, body: "{}",
      }),
      await loopback(h, login.launchPath, { headers: asSession(cookie) }),
      // A refused foreign launch (404) and a gated LAN login (403) too.
      await loopback(h, login.launchPath, { headers: foreign }),
      await lanAdmin(h, "/api/providers/oauth/openai/login", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      }),
    ];
    for (const response of responses) {
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });
});
