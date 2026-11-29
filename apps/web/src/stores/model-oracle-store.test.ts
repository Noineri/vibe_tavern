import { expect, mock, test } from "bun:test";
import type { ModelCatalogStatus } from "@vibe-tavern/api-contracts";
import * as oracle from "./model-oracle-store.js";

const empty: ModelCatalogStatus = { loading: false, snapshot: null, error: null };
const cached: ModelCatalogStatus = { ...empty, snapshot: { lastSuccessAt: "2026-11-29T12:00:00.000Z", modelCount: 23 } };

test("shares manual work and retains the last good snapshot on failures", async () => {
  const result = Promise.withResolvers<ModelCatalogStatus>();
  const refresh = mock(() => result.promise);
  const store = oracle.createModelOracleStore({ readStatus: async () => cached, refresh, refreshProviderCaches: async () => {} });
  await store.getState().readStatus();
  const first = store.getState().refresh();
  expect(store.getState().refresh()).toBe(first);
  expect(store.getState().isRefreshing).toBe(true);
  expect(store.getState().status).toEqual(cached);
  result.reject(new Error("transport down"));
  await first;
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(store.getState()).toMatchObject({ status: cached, isRefreshing: false, requestError: "refresh" });

  refresh.mockImplementation(async () => ({ ...cached, error: "missing-default-proxy" }));
  await store.getState().refresh();
  expect(store.getState()).toMatchObject({ status: { ...cached, error: "missing-default-proxy" }, requestError: null });
});

test("newer notices and manual operations supersede slow status reads", async () => {
  const read = Promise.withResolvers<ModelCatalogStatus>();
  const result = Promise.withResolvers<ModelCatalogStatus>();
  const store = oracle.createModelOracleStore({ readStatus: () => read.promise, refresh: () => result.promise, refreshProviderCaches: async () => {} });
  const pending = store.getState().readStatus();
  const refresh = store.getState().refresh();
  await store.getState().handleNotice({ kind: "status", status: { ...empty, loading: true } });
  expect(store.getState().status?.loading).toBe(true);
  await store.getState().handleNotice({ kind: "status", status: cached });
  result.resolve(empty);
  read.resolve(empty);
  await Promise.all([refresh, pending]);
  expect(store.getState()).toMatchObject({ status: cached, isRefreshing: false, isReading: false, requestError: null });
});

test("reads status without refreshing and forwards cache notice ids without owning model data", async () => {
  const readStatus = mock(async (): Promise<ModelCatalogStatus> => { throw new Error("offline"); });
  const refresh = mock(async () => cached);
  const refreshProviderCaches = mock(async (_ids: readonly string[]) => undefined);
  const store = oracle.createModelOracleStore({ readStatus, refresh, refreshProviderCaches });
  expect(readStatus).not.toHaveBeenCalled();
  await store.getState().readStatus();
  expect(store.getState()).toMatchObject({ status: null, requestError: "status" });
  await store.getState().handleNotice({ kind: "cache-changed", providerProfileIds: ["profile-1"] });
  expect(refreshProviderCaches.mock.calls).toEqual([[["profile-1"]]]);
  expect(refresh).not.toHaveBeenCalled();
});
