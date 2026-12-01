import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import * as oracle from "./model-oracle-api.js";

const originalFetch = globalThis.fetch;
beforeEach(() => { globalThis.fetch = originalFetch; });
afterAll(() => { globalThis.fetch = originalFetch; });

test("requests validated status and explicitly posts the empty refresh payload", async () => {
  const status = { loading: false, snapshot: null, error: null };
  const transport = mock(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(status));
  globalThis.fetch = testFetch(transport);

  expect(await oracle.getModelCatalogStatus()).toEqual(status);
  expect(await oracle.refreshModelCatalog()).toEqual(status);
  expect(transport.mock.calls[0]?.[0]).toEndWith("/api/settings/model-oracle/status");
  expect(transport.mock.calls[1]?.[0]).toEndWith("/api/settings/model-oracle/refresh");
  expect(transport.mock.calls[1]?.[1]).toMatchObject({ method: "POST", body: "{}" });
  expect(new Headers(transport.mock.calls[1]?.[1]?.headers).get("content-type")).toBe("application/json");
});

test("rejects both HTTP errors and malformed success payloads", async () => {
  const transport = mock(async () => Response.json({ error: "Unavailable" }, { status: 503 }));
  globalThis.fetch = testFetch(transport);
  await expect(oracle.getModelCatalogStatus()).rejects.toMatchObject({ status: 503 });

  transport.mockImplementation(async () => Response.json({ loading: "false", snapshot: null, error: null }));
  await expect(oracle.refreshModelCatalog()).rejects.toThrow();
});

test("only emits valid oracle notices and detaches the SSE listeners on close", () => {
  const source = Object.assign(new EventTarget(), { close: mock(() => undefined) });
  const connect = mock((_url: string) => source);
  const onReady = mock(() => undefined);
  const onNotice = mock((_notice: unknown) => undefined);
  const stop = oracle.subscribeToModelOracle({ onNotice, onReady }, connect);
  const notice = { kind: "cache-changed", providerProfileIds: ["profile-1"] };
  const emit = (type: string, data: string) => source.dispatchEvent(new MessageEvent(type, { data }));
  emit("ready", "{}");
  emit("model.oracle", "broken JSON");
  emit("model.oracle", JSON.stringify({ ...notice, providerProfileIds: [""] }));
  emit("model.oracle", JSON.stringify(notice));
  expect(connect.mock.calls[0]?.[0]).toEndWith("/api/settings/model-oracle/events");
  expect(onReady).toHaveBeenCalledTimes(1);
  expect(onNotice.mock.calls).toEqual([[notice]]);
  stop();
  emit("ready", "{}");
  emit("model.oracle", JSON.stringify(notice));
  expect(onNotice).toHaveBeenCalledTimes(1);
  expect(onReady).toHaveBeenCalledTimes(1);
  expect(source.close).toHaveBeenCalledTimes(1);
});
