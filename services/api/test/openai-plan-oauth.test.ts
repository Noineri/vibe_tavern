/**
 * OpenAI ChatGPT-plan sign-in flow (SO-22): a real loopback listener, the
 * provider redirect/exchange against synthetic endpoints, validated identity,
 * and explicit flow ownership, cancel, and expiry.
 *
 * The provider is a fixture at the network boundary: the manager's injected
 * `fetch` answers discovery, JWKS, and the token endpoint from fixtures, and
 * test ID tokens are signed with key pairs generated below. No real account
 * and no live OpenAI traffic. Signed fixtures stay out of assertion diffs:
 * token values are compared through boolean expressions, never inside
 * `expect` arguments that would print them on failure.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign as signBytes, type KeyObject } from "node:crypto";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { providerOAuthLaunchPath } from "@vibe-tavern/api-contracts";
import { CHATGPT_PLAN_ENDPOINT, SIWC_DIRECT_SCOPE, SIWC_SCOPES } from "@vibe-tavern/domain";
import { testFetch } from "./test-fetch-seam.js";
import { createFixtureVault } from "./provider-oauth-vault-io-fixture.js";
import {
  createOpenAiPlanOAuthFlowManager, FLOW_TTL_MS,
} from "../src/domain/providers/siwc/openai-plan-oauth.js";
import {
  createProviderOAuthVault, PROVIDER_OAUTH_VAULT_DIRECTORY,
} from "../src/domain/providers/siwc/provider-oauth-vault.js";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const OWNER = "session-owner-one";
const FOREIGN_OWNER = "session-owner-other";
const ISSUED_CLIENT_ID = "oaiapp_issued-one";
const SUBJECT = "subject-one";
const EMAIL = "user@example.test";
const AUTH_CODE = "synthetic-authorization-code";
const ACCESS_TOKEN = "synthetic-access-token";
const REFRESH_TOKEN = "synthetic-refresh-token";
const SIWC_ISSUER = "https://auth.openai.com";
const AUTHORIZE_ENDPOINT = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/token";
const JWKS_URL = "https://auth.openai.com/siwc/jwks.json";
const DISCOVERY_URL = "https://auth.openai.com/.well-known/openid-configuration";
const CALLBACK_PATH = "/auth/callback";
const FINISH_TEXT = "Vibe Tavern — sign-in complete. You can close this tab and return to Vibe Tavern.";
const RETRY_TEXT = "Vibe Tavern — sign-in was not completed. Close this tab and return to Vibe Tavern to try again.";

/** A test signing key: the private half signs fixtures, the public half is
 * what the synthetic JWKS serves. The JWK type is the one `KeyObject.export`
 * produces, inferred — the runtime types carry it without a named export. */
function makeSigningKey(alg: "ES256" | "RS256", kid: string) {
  const pair = alg === "ES256"
    ? generateKeyPairSync("ec", { namedCurve: "P-256" })
    : generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    alg, kid, privateKey: pair.privateKey,
    publicJwk: { ...pair.publicKey.export({ format: "jwk" }), kid, alg, use: "sig" },
  };
}

type SigningKey = ReturnType<typeof makeSigningKey>;

const EC_KEY = makeSigningKey("ES256", "synthetic-ec-key");
const RSA_KEY = makeSigningKey("RS256", "synthetic-rsa-key");
const FORGED_KEY = makeSigningKey("ES256", "forged-unknown-key");

function signJwt(key: SigningKey, claims: Record<string, unknown>): string {
  const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");
  const signingInput = `${encode({ alg: key.alg, kid: key.kid, typ: "JWT" })}.${encode(claims)}`;
  const data = Buffer.from(signingInput, "utf8");
  const signature = key.alg === "ES256"
    ? signBytes("sha256", data, { key: key.privateKey, dsaEncoding: "ieee-p1363" })
    : signBytes("sha256", data, key.privateKey);
  return `${signingInput}.${signature.toString("base64url")}`;
}

function idTokenClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const nowSeconds = Math.floor(NOW / 1000);
  return {
    iss: SIWC_ISSUER, aud: ISSUED_CLIENT_ID, sub: SUBJECT, email: EMAIL,
    exp: nowSeconds + 3600, iat: nowSeconds, nonce: "unfilled",
    ...overrides,
  };
}

interface ProviderCall {
  readonly url: string;
  readonly method: string;
  readonly form: URLSearchParams;
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((step) => { resolve = step; });
  return { promise, resolve };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function defaultDiscovery(): Record<string, string> {
  return { issuer: SIWC_ISSUER, authorization_endpoint: AUTHORIZE_ENDPOINT, token_endpoint: TOKEN_ENDPOINT, jwks_uri: JWKS_URL };
}

/** Synthetic OpenAI endpoints served through the manager's injected fetch. */
function createProviderDouble(options: { discovery?: unknown; keys?: readonly SigningKey["publicJwk"][]; tokenGate?: Promise<void> } = {}) {
  const calls: ProviderCall[] = [];
  const tokenStarted = createDeferred();
  let buildTokenResponse = (): Response => jsonResponse({});
  const fetchFn = testFetch(async (input, init) => {
    const url = input instanceof URL ? input.toString() : String(input);
    const method = init?.method ?? "GET";
    const form = method === "POST" && typeof init?.body === "string" ? new URLSearchParams(init.body) : new URLSearchParams();
    calls.push({ url, method, form });
    if (url === DISCOVERY_URL) return jsonResponse(options.discovery ?? defaultDiscovery());
    if (url === JWKS_URL) return jsonResponse({ keys: options.keys ?? [EC_KEY.publicJwk] });
    if (url === TOKEN_ENDPOINT) {
      tokenStarted.resolve();
      if (options.tokenGate) await options.tokenGate;
      return buildTokenResponse();
    }
    return jsonResponse({ detail: "unexpected provider URL" }, 404);
  });
  return {
    calls, fetchFn, tokenStarted,
    setTokenResponse: (build: () => Response) => { buildTokenResponse = build; },
    tokenExchanges: () => calls.filter((call) => call.url === TOKEN_ENDPOINT),
  };
}

interface Harness {
  readonly manager: ReturnType<typeof createOpenAiPlanOAuthFlowManager>;
  readonly vault: ReturnType<typeof createProviderOAuthVault>;
  readonly hostId: string;
  readonly provider: ReturnType<typeof createProviderDouble>;
  readonly commits: Array<{ accountId: string; issuer: string; subject: string; clientId: string; email: string | null }>;
  readonly registrations: Map<string, { clientId: string; subject: string; email: string | null }>;
  readonly vaultRoot: string;
  advanceClock(ms: number): void;
  close(): Promise<void>;
}

let activeHarness: Harness | null = null;

afterEach(async () => {
  const harness = activeHarness;
  activeHarness = null;
  if (harness) await harness.close();
});

async function createHarness(options: { keys?: SigningKey[]; discovery?: unknown; tokenGate?: Promise<void>; commitFailure?: Error } = {}): Promise<Harness> {
  const keys = options.keys ?? [EC_KEY];
  const dataDir = await mkdtemp(join(tmpdir(), "vt-siwc-flow-"));
  const vaultRoot = join(dataDir, PROVIDER_OAUTH_VAULT_DIRECTORY);
  const vault = createFixtureVault(dataDir).vault;
  const hostId = await vault.getHostId();
  const provider = createProviderDouble({
    discovery: options.discovery,
    keys: keys.map((key) => key.publicJwk),
    tokenGate: options.tokenGate,
  });
  let now = NOW;
  const commits: Harness["commits"] = [];
  const registrations: Harness["registrations"] = new Map();
  const manager = createOpenAiPlanOAuthFlowManager({
    vault,
    clock: () => now,
    fetch: provider.fetchFn,
    findRegistration: async (accountId) => registrations.get(accountId) ?? null,
    commitRegistration: async (registration) => {
      if (options.commitFailure) throw options.commitFailure;
      commits.push({ ...registration });
      return { displayLabel: "Synthetic account", backgroundConsent: false, welcomeAcknowledged: false };
    },
  });
  const harness: Harness = {
    manager, vault, hostId, provider, commits, registrations, vaultRoot,
    advanceClock: (ms) => { now += ms; },
    close: () => manager.closeAll(),
  };
  activeHarness = harness;
  return harness;
}

interface DrivenFlow {
  readonly flowId: string;
  readonly launchUrl: string;
  readonly port: string;
  readonly authorize: URL;
  readonly state: string;
  readonly nonce: string;
  readonly challenge: string;
}

/** Start a flow, take the one-use launch navigation, and follow its 302 to the
 * synthetic authorize URL exactly like the owner's browser would. */
async function driveToAuthorize(harness: Harness, accountId?: string): Promise<DrivenFlow> {
  const manager = harness.manager;
  const login = await manager.startSignIn(accountId === undefined ? { owner: OWNER } : { owner: OWNER, accountId });
  const launchUrl = await manager.launchSignIn(login.flowId, OWNER);
  const launch = new URL(launchUrl);
  if (launch.protocol !== "http:" || launch.hostname !== "127.0.0.1") throw new Error(`Expected a numeric loopback launch URL, got ${launchUrl}`);
  if (launch.pathname !== "/auth/launch") throw new Error(`Expected the launch path on the listener, got ${launchUrl}`);
  const port = launch.port;
  if (port === "") throw new Error("Expected an explicit port on the launch URL");
  const response = await fetch(launchUrl, { redirect: "manual" });
  expect(response.status).toBe(302);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  const location = response.headers.get("location");
  if (location === null) throw new Error("Expected the launch redirect to carry the authorize location");
  const authorize = new URL(location);
  if (`${authorize.origin}${authorize.pathname}` !== AUTHORIZE_ENDPOINT) throw new Error(`Unexpected authorize endpoint: ${location}`);
  const state = authorize.searchParams.get("state");
  const nonce = authorize.searchParams.get("nonce");
  const challenge = authorize.searchParams.get("code_challenge");
  if (state === null || nonce === null || challenge === null) throw new Error("Expected fresh state, nonce, and PKCE challenge on the authorize URL");
  return { flowId: login.flowId, launchUrl, port, authorize, state, nonce, challenge };
}

function callbackUrl(port: string, params: Record<string, string>): string {
  return `http://127.0.0.1:${port}${CALLBACK_PATH}?${new URLSearchParams(params).toString()}`;
}

function armPlanTokenResponse(harness: Harness, key: SigningKey, claims: Record<string, unknown>, granted: readonly string[] = [...SIWC_SCOPES]): string {
  const idToken = signJwt(key, claims);
  harness.provider.setTokenResponse(() => jsonResponse({
    access_token: ACCESS_TOKEN,
    id_token: idToken,
    refresh_token: REFRESH_TOKEN,
    token_type: "Bearer",
    expires_in: 3600,
    scope: granted.join(" "),
  }));
  return idToken;
}

/** Assert a listener page: fixed content type, no-store, no-referrer, the exact
 * text, no script, no window.opener, and none of the secrets echoed back. */
async function expectListenerPage(response: Response, text: string, secrets: readonly string[]): Promise<string> {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  const body = await response.text();
  expect(body).toContain(text);
  expect(body.includes("<script")).toBe(false);
  expect(body.includes("window.opener")).toBe(false);
  for (const secret of secrets) expect(body.includes(secret)).toBe(false);
  return body;
}

async function expectVaultUnwritten(harness: Harness): Promise<void> {
  expect(await readdir(harness.vaultRoot)).toEqual(["host-id"]);
}

function expectSignedIn(status: Awaited<ReturnType<Harness["manager"]["getStatus"]>>): { accountId: string; readiness: "ready" | "permission_required" } {
  expect(status.status).toBe("signed_in");
  if (status.status !== "signed_in") throw new Error("Expected a signed_in terminal status");
  const { account } = status;
  expect(account.displayLabel).toBe("Synthetic account");
  expect(account.backgroundConsent).toBe(false);
  expect(account.welcomeAcknowledged).toBe(false);
  return { accountId: account.accountId, readiness: account.readiness };
}

describe("OpenAI ChatGPT-plan browser sign-in flow", () => {
  test("completes a new sign-in on a real loopback listener with a validated identity and a safe finish page", async () => {
    const harness = await createHarness();
    const drive = await driveToAuthorize(harness);
    expect(drive.authorize.searchParams.get("response_type")).toBe("code");
    expect(drive.authorize.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(drive.authorize.searchParams.get("agent_name_hint")).toBe("Vibe Tavern");
    expect(drive.authorize.searchParams.get("ext_agent_host_id")).toBe(harness.hostId);
    expect(drive.authorize.searchParams.get("scope")).toBe(SIWC_SCOPES.join(" "));
    expect(drive.authorize.searchParams.get("resource")).toBe(CHATGPT_PLAN_ENDPOINT);
    expect(drive.authorize.searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${drive.port}${CALLBACK_PATH}`);
    expect(drive.authorize.searchParams.get("code_challenge_method")).toBe("S256");

    const idToken = armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: drive.nonce }));
    const page = await fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state, client_id: ISSUED_CLIENT_ID }));
    await expectListenerPage(page, FINISH_TEXT, [ACCESS_TOKEN, REFRESH_TOKEN, AUTH_CODE, drive.state, ISSUED_CLIENT_ID, idToken]);

    const status = await harness.manager.getStatus(drive.flowId, OWNER);
    const { accountId, readiness } = expectSignedIn(status);
    expect(readiness).toBe("ready");

    const exchanges = harness.provider.tokenExchanges();
    expect(exchanges).toHaveLength(1);
    const exchange = exchanges[0];
    if (!exchange || exchange.method !== "POST") throw new Error("Expected exactly one form-encoded token exchange");
    expect(exchange.form.get("grant_type")).toBe("authorization_code");
    expect(exchange.form.get("code")).toBe(AUTH_CODE);
    expect(exchange.form.get("client_id")).toBe(ISSUED_CLIENT_ID);
    expect(exchange.form.get("redirect_uri")).toBe(`http://127.0.0.1:${drive.port}${CALLBACK_PATH}`);
    expect(exchange.form.get("resource")).toBe(CHATGPT_PLAN_ENDPOINT);
    expect(exchange.form.get("client_secret")).toBeNull();
    const verifier = exchange.form.get("code_verifier");
    if (verifier === null) throw new Error("Expected a PKCE code verifier on the exchange");
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(drive.challenge);

    expect(harness.commits).toEqual([{
      accountId, issuer: SIWC_ISSUER, subject: SUBJECT, clientId: ISSUED_CLIENT_ID, email: EMAIL,
    }]);
    const credential = await harness.vault.read(accountId);
    if (!credential) throw new Error("Expected the credential to be committed to the vault");
    expect(credential.registrationId).toBe(accountId);
    expect(credential.clientId).toBe(ISSUED_CLIENT_ID);
    expect(credential.subject).toBe(SUBJECT);
    expect(credential.accessToken).toBe(ACCESS_TOKEN);
    expect(credential.refreshToken).toBe(REFRESH_TOKEN);
    expect(credential.idToken === idToken).toBe(true);
    expect(credential.scopes).toEqual([...SIWC_SCOPES]);
    expect(credential.expiresAt).toBe(new Date(NOW + 3_600_000).toISOString());
  });

  test("expires the attempt exactly when the server-owned login window ends", async () => {
    const harness = await createHarness();
    const login = await harness.manager.startSignIn({ owner: OWNER });
    expect(login.launchPath).toBe(providerOAuthLaunchPath(login.flowId));
    expect(login.expiresAt).toBe(new Date(NOW + FLOW_TTL_MS).toISOString());
    await harness.manager.cancel(login.flowId, OWNER);
  });

  test("re-login reuses the issued client id with its own hints and never another client's token set", async () => {
    const harness = await createHarness();
    const accountId = "reg_existing-one";
    const retainedIdToken = signJwt(EC_KEY, idTokenClaims({ nonce: "retained-nonce", exp: Math.floor(NOW / 1000) - 10 }));
    await harness.vault.save({
      registrationId: accountId, issuer: SIWC_ISSUER, subject: SUBJECT, clientId: ISSUED_CLIENT_ID,
      accessToken: ACCESS_TOKEN, refreshToken: null, idToken: retainedIdToken,
      expiresAt: new Date(NOW - 60_000).toISOString(), scopes: [...SIWC_SCOPES],
    });
    harness.registrations.set(accountId, { clientId: ISSUED_CLIENT_ID, subject: SUBJECT, email: EMAIL });

    const drive = await driveToAuthorize(harness, accountId);
    const query = drive.authorize.searchParams;
    expect(query.get("client_id")).toBe(ISSUED_CLIENT_ID);
    expect(query.get("id_token_hint") === retainedIdToken).toBe(true);
    expect(query.get("login_hint")).toBe(EMAIL);
    expect(query.get("agent_name_hint")).toBeNull();
    expect(query.get("ext_agent_host_id")).toBe(harness.hostId);
    expect(query.get("client_id")).not.toBe("dynamic_agent_client");

    const replacementIdToken = armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: drive.nonce }));
    const page = await fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state }));
    await expectListenerPage(page, FINISH_TEXT, [ACCESS_TOKEN, AUTH_CODE, ISSUED_CLIENT_ID, replacementIdToken]);

    const status = await harness.manager.getStatus(drive.flowId, OWNER);
    const { accountId: confirmedId } = expectSignedIn(status);
    expect(confirmedId).toBe(accountId);
    const exchanges = harness.provider.tokenExchanges();
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]?.form.get("client_id")).toBe(ISSUED_CLIENT_ID);
    expect(harness.commits).toEqual([{
      accountId, issuer: SIWC_ISSUER, subject: SUBJECT, clientId: ISSUED_CLIENT_ID, email: EMAIL,
    }]);
    const credential = await harness.vault.read(accountId);
    if (!credential) throw new Error("Expected the replacement credential in the vault");
    expect(credential.idToken === replacementIdToken).toBe(true);
    expect(credential.refreshToken).toBe(REFRESH_TOKEN);
  });

  test("verifies RS256 signatures against the discovery JWKS", async () => {
    const harness = await createHarness({ keys: [RSA_KEY] });
    const drive = await driveToAuthorize(harness);
    armPlanTokenResponse(harness, RSA_KEY, idTokenClaims({ nonce: drive.nonce }));
    const page = await fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state, client_id: ISSUED_CLIENT_ID }));
    await expectListenerPage(page, FINISH_TEXT, [ACCESS_TOKEN, AUTH_CODE]);
    expectSignedIn(await harness.manager.getStatus(drive.flowId, OWNER));
  });

  test("rejects forged identities: nonce, signature, issuer, audience, and expiry", async () => {
    const harness = await createHarness();
    const nowSeconds = Math.floor(NOW / 1000);
    const variants: Array<{ name: string; key?: SigningKey; overrides: Record<string, unknown> }> = [
      { name: "nonce", overrides: { nonce: "forged-nonce" } },
      { name: "signature", key: FORGED_KEY, overrides: {} },
      { name: "issuer", overrides: { iss: "https://auth.forge.example" } },
      { name: "audience", overrides: { aud: "oaiapp_someone-else" } },
      { name: "expiry", overrides: { exp: nowSeconds - 120 } },
    ];
    for (const variant of variants) {
      const drive = await driveToAuthorize(harness);
      armPlanTokenResponse(harness, variant.key ?? EC_KEY, idTokenClaims({ nonce: drive.nonce, ...variant.overrides }));
      const page = await fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state, client_id: ISSUED_CLIENT_ID }));
      await expectListenerPage(page, RETRY_TEXT, [ACCESS_TOKEN, AUTH_CODE]);
      const status = await harness.manager.getStatus(drive.flowId, OWNER);
      expect(status).toEqual({ status: "failed", flowId: drive.flowId, reason: "invalid_identity" });
    }
    expect(harness.commits).toHaveLength(0);
    await expectVaultUnwritten(harness);
  });

  test("keeps the flow owned by its initiating session and ignores foreign state callbacks", async () => {
    const harness = await createHarness();
    const drive = await driveToAuthorize(harness);
    await expect(harness.manager.getStatus(drive.flowId, FOREIGN_OWNER)).rejects.toMatchObject({ code: "flow_not_found" });
    await expect(harness.manager.cancel(drive.flowId, FOREIGN_OWNER)).rejects.toMatchObject({ code: "flow_not_found" });
    await expect(harness.manager.launchSignIn(drive.flowId, FOREIGN_OWNER)).rejects.toMatchObject({ code: "flow_not_found" });

    const foreign = await fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: "foreign-state-value", client_id: ISSUED_CLIENT_ID }));
    await expectListenerPage(foreign, RETRY_TEXT, [ACCESS_TOKEN, AUTH_CODE]);
    expect(await harness.manager.getStatus(drive.flowId, OWNER)).toEqual({ status: "waiting", flowId: drive.flowId });
    expect(harness.provider.tokenExchanges()).toHaveLength(0);

    const idToken = armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: drive.nonce }));
    const genuine = await fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state, client_id: ISSUED_CLIENT_ID }));
    await expectListenerPage(genuine, FINISH_TEXT, [ACCESS_TOKEN, AUTH_CODE, idToken]);
    expectSignedIn(await harness.manager.getStatus(drive.flowId, OWNER));
  });

  test("a consumed callback or launch ticket cannot be replayed", async () => {
    const harness = await createHarness();
    const drive = await driveToAuthorize(harness);
    const idToken = armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: drive.nonce }));
    const first = await fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state, client_id: ISSUED_CLIENT_ID }));
    await expectListenerPage(first, FINISH_TEXT, [ACCESS_TOKEN, AUTH_CODE, idToken]);
    // The settled flow's listener is already down: a replayed callback cannot
    // even reach a second exchange, let alone settle a second terminal.
    await expect(fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state, client_id: ISSUED_CLIENT_ID }))).rejects.toThrow();
    expect(harness.provider.tokenExchanges()).toHaveLength(1);
    expectSignedIn(await harness.manager.getStatus(drive.flowId, OWNER));

    await expect(fetch(drive.launchUrl, { redirect: "manual" })).rejects.toThrow();
    await expect(harness.manager.launchSignIn(drive.flowId, OWNER)).rejects.toMatchObject({ code: "flow_not_found" });
  });

  test("records a provider denial as declined and other callback errors as provider failures", async () => {
    const harness = await createHarness();
    const denial = await driveToAuthorize(harness);
    const deniedPage = await fetch(callbackUrl(denial.port, { error: "access_denied", state: denial.state }));
    await expectListenerPage(deniedPage, RETRY_TEXT, [AUTH_CODE]);
    expect(await harness.manager.getStatus(denial.flowId, OWNER)).toEqual({ status: "declined", flowId: denial.flowId });

    const failure = await driveToAuthorize(harness);
    const failedPage = await fetch(callbackUrl(failure.port, { error: "server_error", state: failure.state }));
    await expectListenerPage(failedPage, RETRY_TEXT, [AUTH_CODE]);
    expect(await harness.manager.getStatus(failure.flowId, OWNER)).toEqual({ status: "failed", flowId: failure.flowId, reason: "provider_unavailable" });

    expect(harness.provider.tokenExchanges()).toHaveLength(0);
    expect(harness.commits).toHaveLength(0);
    await expectVaultUnwritten(harness);
  });

  test("cancel while the token exchange is parked wins before credential commit", async () => {
    const gate = createDeferred();
    const harness = await createHarness({ tokenGate: gate.promise });
    const drive = await driveToAuthorize(harness);
    const idToken = armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: drive.nonce }));
    const page = fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state, client_id: ISSUED_CLIENT_ID }));
    await harness.provider.tokenStarted.promise;
    const cancelPromise = harness.manager.cancel(drive.flowId, OWNER);
    gate.resolve();
    await expectListenerPage(await page, RETRY_TEXT, [ACCESS_TOKEN, AUTH_CODE, idToken]);
    expect(await cancelPromise).toEqual({ status: "cancelled", flowId: drive.flowId });
    expect(await harness.manager.getStatus(drive.flowId, OWNER)).toEqual({ status: "cancelled", flowId: drive.flowId });
    expect(harness.commits).toHaveLength(0);
    await expectVaultUnwritten(harness);
    await expect(fetch(`http://127.0.0.1:${drive.port}/auth/launch`)).rejects.toThrow();
  });

  test("cancel before the callback wins and the late callback stays inert", async () => {
    const harness = await createHarness();
    const drive = await driveToAuthorize(harness);
    armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: drive.nonce }));
    expect(await harness.manager.cancel(drive.flowId, OWNER)).toEqual({ status: "cancelled", flowId: drive.flowId });
    // The cancelled flow's listener is down: the late callback never reaches
    // an exchange and cannot resurrect the attempt.
    await expect(fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state, client_id: ISSUED_CLIENT_ID }))).rejects.toThrow();
    expect(await harness.manager.getStatus(drive.flowId, OWNER)).toEqual({ status: "cancelled", flowId: drive.flowId });
    expect(harness.provider.tokenExchanges()).toHaveLength(0);
    expect(harness.commits).toHaveLength(0);
    await expectVaultUnwritten(harness);
    await expect(fetch(`http://127.0.0.1:${drive.port}/auth/launch`)).rejects.toThrow();
  });

  test("expiry is server-owned: polling expires the attempt and late navigation is refused", async () => {
    const harness = await createHarness();
    const drive = await driveToAuthorize(harness);
    armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: drive.nonce }));
    harness.advanceClock(FLOW_TTL_MS + 1);
    expect(await harness.manager.getStatus(drive.flowId, OWNER)).toEqual({ status: "expired", flowId: drive.flowId });
    await expect(harness.manager.launchSignIn(drive.flowId, OWNER)).rejects.toMatchObject({ code: "flow_not_found" });
    // The expired flow's listener is down: a callback arriving after the
    // server-owned deadline cannot complete anything.
    await expect(fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state, client_id: ISSUED_CLIENT_ID }))).rejects.toThrow();
    expect(await harness.manager.getStatus(drive.flowId, OWNER)).toEqual({ status: "expired", flowId: drive.flowId });
    expect(harness.provider.tokenExchanges()).toHaveLength(0);
    await expect(fetch(`http://127.0.0.1:${drive.port}/auth/launch`)).rejects.toThrow();
  });

  test("a verified identity without the direct plan scope lands in permission_required and never counts as ready", async () => {
    const harness = await createHarness();
    const drive = await driveToAuthorize(harness);
    const granted = ["openid", "profile", "email"];
    armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: drive.nonce }), granted);
    const page = await fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state, client_id: ISSUED_CLIENT_ID }));
    await expectListenerPage(page, FINISH_TEXT, [ACCESS_TOKEN, AUTH_CODE]);
    const { accountId, readiness } = expectSignedIn(await harness.manager.getStatus(drive.flowId, OWNER));
    expect(readiness).toBe("permission_required");
    const credential = await harness.vault.read(accountId);
    if (!credential) throw new Error("Expected the identity-only credential in the vault");
    expect(credential.scopes).toEqual(granted);
    expect(credential.scopes.includes(SIWC_DIRECT_SCOPE)).toBe(false);
  });

  test("enforces the callback client id rules for new registrations and re-login", async () => {
    const harness = await createHarness();

    const fresh = await driveToAuthorize(harness);
    armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: fresh.nonce }));
    const missingIssued = await fetch(callbackUrl(fresh.port, { code: AUTH_CODE, state: fresh.state }));
    await expectListenerPage(missingIssued, RETRY_TEXT, [AUTH_CODE]);
    expect(await harness.manager.getStatus(fresh.flowId, OWNER)).toEqual({ status: "failed", flowId: fresh.flowId, reason: "invalid_callback" });

    const entrypoint = await driveToAuthorize(harness);
    const entrypointPage = await fetch(callbackUrl(entrypoint.port, { code: AUTH_CODE, state: entrypoint.state, client_id: "dynamic_agent_client" }));
    await expectListenerPage(entrypointPage, RETRY_TEXT, [AUTH_CODE]);
    expect(await harness.manager.getStatus(entrypoint.flowId, OWNER)).toEqual({ status: "failed", flowId: entrypoint.flowId, reason: "invalid_callback" });

    const accountId = "reg_existing-two";
    const retainedIdToken = signJwt(EC_KEY, idTokenClaims({ nonce: "retained-nonce" }));
    await harness.vault.save({
      registrationId: accountId, issuer: SIWC_ISSUER, subject: SUBJECT, clientId: ISSUED_CLIENT_ID,
      accessToken: ACCESS_TOKEN, refreshToken: null, idToken: retainedIdToken,
      expiresAt: new Date(NOW + 3_600_000).toISOString(), scopes: [...SIWC_SCOPES],
    });
    harness.registrations.set(accountId, { clientId: ISSUED_CLIENT_ID, subject: SUBJECT, email: EMAIL });
    const returning = await driveToAuthorize(harness, accountId);
    armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: returning.nonce }));
    const foreignClient = await fetch(callbackUrl(returning.port, { code: AUTH_CODE, state: returning.state, client_id: "oaiapp_someone-else" }));
    await expectListenerPage(foreignClient, RETRY_TEXT, [AUTH_CODE]);
    expect(await harness.manager.getStatus(returning.flowId, OWNER)).toEqual({ status: "failed", flowId: returning.flowId, reason: "invalid_callback" });

    expect(harness.provider.tokenExchanges()).toHaveLength(0);
    expect(harness.commits).toHaveLength(0);
    const credential = await harness.vault.read(accountId);
    if (!credential) throw new Error("Expected the retained credential to survive the rejected callbacks");
    expect(credential.idToken === retainedIdToken).toBe(true);
  });

  test("a returning sign-in whose verified subject differs from the registration is an account mismatch", async () => {
    const harness = await createHarness();
    const accountId = "reg_existing-three";
    await harness.vault.save({
      registrationId: accountId, issuer: SIWC_ISSUER, subject: SUBJECT, clientId: ISSUED_CLIENT_ID,
      accessToken: ACCESS_TOKEN, refreshToken: null, idToken: signJwt(EC_KEY, idTokenClaims()),
      expiresAt: new Date(NOW + 3_600_000).toISOString(), scopes: [...SIWC_SCOPES],
    });
    harness.registrations.set(accountId, { clientId: ISSUED_CLIENT_ID, subject: "another-owner-subject", email: EMAIL });
    const drive = await driveToAuthorize(harness, accountId);
    armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: drive.nonce }));
    const page = await fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state }));
    await expectListenerPage(page, RETRY_TEXT, [ACCESS_TOKEN, AUTH_CODE]);
    expect(await harness.manager.getStatus(drive.flowId, OWNER)).toEqual({ status: "failed", flowId: drive.flowId, reason: "account_mismatch" });
    expect(harness.commits).toHaveLength(0);
  });

  test("stops on an incompatible discovery document instead of relaxing the pinned endpoints", async () => {
    const harness = await createHarness({
      discovery: { ...defaultDiscovery(), token_endpoint: "https://auth.forge.example/oauth/token" },
    });
    const drive = await driveToAuthorize(harness);
    armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: drive.nonce }));
    const page = await fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state, client_id: ISSUED_CLIENT_ID }));
    await expectListenerPage(page, RETRY_TEXT, [ACCESS_TOKEN, AUTH_CODE]);
    expect(await harness.manager.getStatus(drive.flowId, OWNER)).toEqual({ status: "failed", flowId: drive.flowId, reason: "provider_unavailable" });
    expect(harness.provider.tokenExchanges()).toHaveLength(0);
  });

  test("a failed registration commit maps to vault_unavailable and writes no credential", async () => {
    const harness = await createHarness({ commitFailure: new Error("synthetic registration write failure") });
    const drive = await driveToAuthorize(harness);
    armPlanTokenResponse(harness, EC_KEY, idTokenClaims({ nonce: drive.nonce }));
    const page = await fetch(callbackUrl(drive.port, { code: AUTH_CODE, state: drive.state, client_id: ISSUED_CLIENT_ID }));
    await expectListenerPage(page, RETRY_TEXT, [ACCESS_TOKEN, AUTH_CODE]);
    expect(await harness.manager.getStatus(drive.flowId, OWNER)).toEqual({ status: "failed", flowId: drive.flowId, reason: "vault_unavailable" });
    await expectVaultUnwritten(harness);
  });

  test("closeAll stops every live listener", async () => {
    const harness = await createHarness();
    const first = await driveToAuthorize(harness);
    const second = await driveToAuthorize(harness);
    await harness.close();
    await expect(fetch(`http://127.0.0.1:${first.port}/auth/launch`)).rejects.toThrow();
    await expect(fetch(`http://127.0.0.1:${second.port}/auth/launch`)).rejects.toThrow();
  });
});
