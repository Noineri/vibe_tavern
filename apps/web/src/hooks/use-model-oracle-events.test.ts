import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { useDomEnv } from "../../test/dom-env.js";

useDomEnv();

const { act, renderHook } = await import("@testing-library/react");
const { useModelOracleEvents } = await import("./use-model-oracle-events.js");
const { subscribeToModelOracle } = await import("../api/model-oracle-api.js");
const { createModelOracleStore } = await import("../stores/model-oracle-store.js");
const { i18next, initI18n } = await import("../i18n/i18n.js");
const { useSessionStore } = await import("../stores/session-store.js");
const initialSession = useSessionStore.getState();
const initialLanguage = i18next.language;
afterEach(() => useSessionStore.setState(initialSession, true));
afterAll(async () => {
  useSessionStore.setState(initialSession, true);
  if (i18next.isInitialized) await i18next.changeLanguage(initialLanguage || "en");
});

test("the bootstrapped app owns one channel without the settings modal; duplicate, invalid and late events do not toast", async () => {
  initI18n("en");
  await i18next.changeLanguage("en");
  const source = Object.assign(new EventTarget(), { close: mock(() => undefined) });
  const sourceFactory = mock(() => source);
  const refreshProviderCaches = mock(async (_ids: readonly string[], _options?: { signal?: AbortSignal }) => undefined);
  const status = { loading: false, snapshot: null, error: null };
  const store = createModelOracleStore({
    readStatus: async () => status, refresh: async () => status, refreshProviderCaches,
    subscribe: handlers => subscribeToModelOracle(handlers, sourceFactory),
  });
  const notify = mock((_message: string) => undefined);
  const view = renderHook(({ enabled }) => useModelOracleEvents(enabled, store.getState().connect, notify), { initialProps: { enabled: false } });
  expect(sourceFactory).not.toHaveBeenCalled();
  view.rerender({ enabled: true });
  expect(sourceFactory).toHaveBeenCalledTimes(1);
  const emit = (payload: unknown) => source.dispatchEvent(new MessageEvent("model.oracle", { data: JSON.stringify(payload) }));
  const fallback = { kind: "effort-fallback", eventId: "fixture", providerProfileId: "profile", modelId: "model", requested: "medium", accepted: "high" };
  emit({ ...fallback, requested: "off" });
  emit({ kind: "status", status: { ...status, error: "fetch-failed" } });
  expect(notify).not.toHaveBeenCalled();
  // The actual store leases one stream when the settings block opens too.
  const closeSettings = store.getState().connect();
  expect(sourceFactory).toHaveBeenCalledTimes(1);
  closeSettings();
  expect(source.close).not.toHaveBeenCalled();
  emit(fallback);
  source.dispatchEvent(new MessageEvent("ready", { data: "{}" }));
  emit(fallback);
  expect(notify.mock.calls).toEqual([["model: medium was unavailable. Used high instead."]]);
  emit({ kind: "cache-changed", providerProfileIds: ["profile"] });
  expect(refreshProviderCaches.mock.calls[0]?.[0]).toEqual(["profile"]);
  const signal = refreshProviderCaches.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  act(() => useSessionStore.getState().markRevoked());
  expect(signal?.aborted).toBe(true);
  expect(source.close).toHaveBeenCalledTimes(1);
  emit({ ...fallback, eventId: "late" });
  expect(notify).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(source.close).toHaveBeenCalledTimes(1);
});
