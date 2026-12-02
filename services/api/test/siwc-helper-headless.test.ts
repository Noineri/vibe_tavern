import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SIWC_HELPER_PROTOCOL_VERSION as v, SIWC_HELPER_SOCKET_PATH, decodeSiwcHelperFrame, siwcHelperCommandSchema,
  siwcHeadlessPairingSchema, providerOAuthStatusSchema,
} from "@vibe-tavern/api-contracts";
import { createStoreContainer, ProviderOAuthStore } from "@vibe-tavern/db";
import { createProviderOAuthAdapter } from "../src/api/adapters/provider-oauth-adapter.js";
import { readSiwcHeadlessPort, startSiwcHeadlessRuntime } from "../src/domain/providers/siwc/helper-headless-runtime.js";
import { getActiveOpenAiPlanCatalog, setActiveOpenAiPlanCatalog } from "../src/domain/providers/siwc/openai-plan-models.js";
import { getActiveOpenAiPlanInvocation, setActiveOpenAiPlanInvocation } from "../src/infrastructure/ai/provider-execution-types.js";
import { createApp } from "../src/server/app-factory.js";
import { makeRuntimeApi } from "./routes-test-builders.js";
import { testFetch } from "./test-fetch-seam.js";

const API = "/api/providers/oauth/openai";
const MOBILE_TOKEN = "vt-synthetic-mobile-token";
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "vt-siwc-headless-"));
  const stores = await createStoreContainer(":memory:", root);
  const oauth = new ProviderOAuthStore(stores.db);
  const headless = await startSiwcHeadlessRuntime({ dataDir: root, port: 0, displayLabel: "Test headless VT", oauth });
  cleanup.push(() => headless.close());
  const requests: string[] = [];
  const previousCatalog = getActiveOpenAiPlanCatalog();
  const previousInvocation = getActiveOpenAiPlanInvocation();
  const providerOAuth = createProviderOAuthAdapter({ stores, dataDir: root, headless, fetch: testFetch((request) => {
    requests.push(String(request));
    return new Response(null, { status: 500 });
  }) });
  cleanup.push(async () => {
    try { await providerOAuth.dispose(); }
    finally {
      setActiveOpenAiPlanCatalog(previousCatalog);
      setActiveOpenAiPlanInvocation(previousInvocation);
    }
  });
  const app = await createApp({ runtime: makeRuntimeApi({ providerOAuth }), mobileAccessToken: MOBILE_TOKEN, enforceMobileAuth: true });
  const localAdmin = async (path: string, init?: RequestInit) =>
    app.request(`http://127.0.0.1:8787${API}${path}`, init, { requestIP: () => ({ address: "127.0.0.1" }) });
  const socketUrl = `ws://127.0.0.1:${headless.port}${SIWC_HELPER_SOCKET_PATH}`;
  return { app, headless, localAdmin, oauth, requests, root, socketUrl };
}

function json(body: unknown, extra: Record<string, string> = {}) {
  return { method: "POST", headers: { "Content-Type": "application/json", ...extra }, body: JSON.stringify(body) };
}

function openSocket(url: string) {
  const socket = new WebSocket(url);
  const opened = new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("Private test socket did not open")), { once: true });
  });
  const closed = new Promise<CloseEvent>((resolve) => socket.addEventListener("close", resolve, { once: true }));
  cleanup.push(() => socket.close());
  return { socket, opened, closed };
}

function readFrame(socket: WebSocket) {
  return new Promise((resolve) => socket.addEventListener("message", (event) => resolve(event.data), { once: true }))
    .then((data) => decodeSiwcHelperFrame(siwcHelperCommandSchema, data));
}

describe("the headless ChatGPT helper port", () => {
  it("is explicit, numeric and distinct from the application port", () => {
    expect(readSiwcHeadlessPort(undefined, 8787)).toBeUndefined();
    expect(readSiwcHeadlessPort("43100", 8787)).toBe(43100);
    for (const invalid of ["8787", "0", "65536", "43100.example.invalid", "", "0x1234"]) {
      expect(() => readSiwcHeadlessPort(invalid, 8787)).toThrow();
    }
  });

  it("does not enable OAuth in headless mode or open pairing to remote or foreign-origin browsers", async () => {
    const { app, localAdmin, requests, root } = await setup();
    const status = providerOAuthStatusSchema.parse(await (await localAdmin("/status")).json());
    expect(status).toEqual({ capabilities: { directSignIn: false, localHelper: false, headlessPairing: true }, localAdmin: true, accounts: [], links: [] });
    const remoteStatus = await app.request(`http://127.0.0.1:8787${API}/status`, { headers: { Authorization: `Bearer ${MOBILE_TOKEN}` } }, { requestIP: () => ({ address: "192.0.2.12" }) });
    expect(providerOAuthStatusSchema.parse(await remoteStatus.json())).toEqual({ ...status, localAdmin: false });
    const forwardedStatus = await localAdmin("/status", { headers: { Forwarded: "for=192.0.2.12" } });
    expect(providerOAuthStatusSchema.parse(await forwardedStatus.json())).toEqual({ ...status, localAdmin: false });
    const direct = await localAdmin("/login", json({}));
    expect(direct.status).toBe(409);
    expect(direct.headers.get("cache-control")).toBe("no-store");
    expect(requests).toEqual([]);
    expect(await Bun.file(join(root, "local-provider-auth", "host-id")).exists()).toBe(false);
    const remote = await app.request(`http://127.0.0.1:8787${API}/helper/pairing`, json({}, { Authorization: `Bearer ${MOBILE_TOKEN}`, "X-Forwarded-For": "127.0.0.1" }), { requestIP: () => ({ address: "192.0.2.12" }) });
    expect(remote.status).toBe(403);
    const foreign = await localAdmin("/helper/pairing", json({}, { Origin: "https://example.invalid" }));
    expect(foreign.status).toBe(403);
    expect(await localAdmin("/helper/pairing", json({}, { "X-Forwarded-Host": "127.0.0.1" })).then((r) => r.status)).toBe(403);
  });

  it("rejects ordinary HTTP, browser upgrades, and a wrong code on the private listener", async () => {
    const { headless, socketUrl, oauth } = await setup();
    const privateHttp = `http://127.0.0.1:${headless.port}`;
    expect(await fetch(`${privateHttp}${API}/status`).then((r) => r.status)).toBe(404);
    expect(await fetch(`${privateHttp}${SIWC_HELPER_SOCKET_PATH}`, { headers: { Origin: "http://127.0.0.1:8787" } }).then((r) => r.status)).toBe(403);
    const { socket, opened, closed } = openSocket(socketUrl);
    await opened;
    socket.send(JSON.stringify({ v, kind: "pair", code: crypto.randomUUID(), sourceId: "source_1", displayLabel: "Fixture helper" }));
    expect((await closed).code).toBe(1008);
    expect(await oauth.listLinks()).toEqual([]);
  });

  it("keeps the link out of storage until the exact socket offers explicit approval", async () => {
    const { localAdmin, socketUrl, oauth } = await setup();
    const issuedResponse = await localAdmin("/helper/pairing", json({}));
    expect(issuedResponse.status).toBe(200);
    expect(issuedResponse.headers.get("cache-control")).toBe("no-store");
    const issued = siwcHeadlessPairingSchema.parse(await issuedResponse.json());
    const { socket, opened, closed } = openSocket(socketUrl);
    await opened;
    const offerFrame = readFrame(socket);
    const claim = { v, kind: "pair", code: issued.code, sourceId: "source_1", displayLabel: "Fixture helper" };
    socket.send(JSON.stringify(claim));
    const offer = await offerFrame;
    if (offer?.kind !== "offer") throw new Error("Expected isolated offer");
    expect({ linkId: offer.linkId, instanceId: offer.instanceId }).toEqual({ linkId: issued.linkId, instanceId: issued.instanceId });
    expect(await oauth.listLinks()).toEqual([]);
    const status = await (await localAdmin("/status")).text();
    expect(status).not.toContain(issued.code);
    const rejected = openSocket(socketUrl);
    await rejected.opened;
    rejected.socket.send(JSON.stringify(claim));
    expect((await rejected.closed).code).toBe(1008);
    const confirmed = readFrame(socket);
    socket.send(JSON.stringify({ v, kind: "approve", linkId: offer.linkId, instanceId: offer.instanceId, epoch: offer.epoch }));
    expect(await confirmed).toEqual({ v, kind: "ready", linkId: issued.linkId, epoch: offer.epoch });
    expect(await oauth.getLink(issued.linkId)).toMatchObject({ remoteInstanceId: "source_1", localAccountId: null, alias: "Fixture helper", revokedAt: null });
    expect(providerOAuthStatusSchema.parse(await (await localAdmin("/status")).json()).links).toEqual([
      { linkId: issued.linkId, displayLabel: "Fixture helper", readiness: "ready", backgroundConsent: false },
    ]);
    expect(await localAdmin(`/helper/links/${issued.linkId}/revoke`, json({})).then((r) => r.status)).toBe(200);
    expect((await closed).code).toBe(1008);
    expect(await localAdmin("/helper/pairing", json({ linkId: issued.linkId })).then((r) => r.status)).toBe(409);
  });
});
