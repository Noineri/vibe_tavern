import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { MODEL_FAVORITE_SCOPE, type ModelFavoriteScope } from "@vibe-tavern/domain";
import type { FavoriteProviderModelRecord, ProviderProfileRecord } from "../../api/types.js";
import { useProviderDataStore } from "../provider-data-store.js";
import { wireProviderProfile } from "../../../test/wire-fixtures.js";
import * as actions from "./provider-actions.js";

const listFavoriteProviderModelsMock = mock();
const fetchProviderProfileModelsMock = mock();
const initial = useProviderDataStore.getState();
afterAll(() => useProviderDataStore.setState(initial, true));
const realProviderApi = { ...(await import("../../api/provider-api.js")) };

mock.module("../../api/provider-api.js", () => ({
	...realProviderApi,
	listFavoriteProviderModels: listFavoriteProviderModelsMock,
	fetchProviderProfileModels: fetchProviderProfileModelsMock,
}));

let loadFavoriteModelsAction: typeof import("./provider-actions.js").loadFavoriteModelsAction;
beforeAll(async () => {
	({ loadFavoriteModelsAction } = await import("./provider-actions.js"));
});

function favorite(scope: ModelFavoriteScope): FavoriteProviderModelRecord {
  return {
    id: `fav_${scope}`,
    providerProfileId: "prov_1",
    modelId: `model_${scope}`,
    scope,
    label: null,
    contextLength: null,
    createdAt: "2025-05-04T12:00:00.000Z",
  };
}

beforeEach(() => {
  listFavoriteProviderModelsMock.mockReset();
  fetchProviderProfileModelsMock.mockReset();
  useProviderDataStore.setState({
    profiles: [],
    favoritesByProfile: {},
    coauthorFavoritesByProfile: {},
  });
});

describe("loadFavoriteModelsAction", () => {
  test("keeps RP and Co-Author loads in separate caches", async () => {
    listFavoriteProviderModelsMock.mockImplementation(async (_profileId: string, scope: ModelFavoriteScope) => [favorite(scope)]);

    await loadFavoriteModelsAction("prov_1", MODEL_FAVORITE_SCOPE.rp);
    await loadFavoriteModelsAction("prov_1", MODEL_FAVORITE_SCOPE.coauthor);

    expect(useProviderDataStore.getState().favoritesByProfile.prov_1).toMatchObject([
      { scope: MODEL_FAVORITE_SCOPE.rp },
    ]);
    expect(useProviderDataStore.getState().coauthorFavoritesByProfile.prov_1).toMatchObject([
      { scope: MODEL_FAVORITE_SCOPE.coauthor },
    ]);
  });
});

test("refreshes only the announced model cache and ignores the older same-profile response", async () => {
  const selected = wireProviderProfile({ id: "changed", isActive: true, defaultModel: "picked" });
  const other = wireProviderProfile({ id: "untouched" });
  useProviderDataStore.getState().setProfiles([selected, other]);
  const late = Promise.withResolvers<ProviderProfileRecord>();
  const first = actions.refreshProviderModelCachesAction(["changed"], { readProfile: () => late.promise });
  const cachedModels = { cachedAt: "2026-11-29T17:00:00.000Z", models: [{ id: "picked", label: "Picked", capabilities: { vision: true } }] };
  const read = mock(async (_id: string, _signal?: AbortSignal) => wireProviderProfile({ id: "changed", defaultModel: "stale-selection", cachedModels }));
  await actions.refreshProviderModelCachesAction(["changed", "changed", "absent"], { readProfile: read });
  late.resolve(wireProviderProfile({ id: "changed" }));
  await first;
  expect(read.mock.calls).toEqual([["changed", undefined]]);
  const [updated, untouched] = useProviderDataStore.getState().profiles;
  expect(updated).toEqual({ ...selected, cachedModels });
  expect(untouched).toBe(other);
});

test("an aborted oracle lease cannot apply an already-sent cache response", async () => {
  const selected = wireProviderProfile({ id: "aborted", isActive: true, defaultModel: "picked" });
  useProviderDataStore.getState().setProfiles([selected]);
  const controller = new AbortController();
  const late = Promise.withResolvers<ProviderProfileRecord>();
  const readProfile = mock(async (_id: string, _signal?: AbortSignal) => late.promise);
  const pending = actions.refreshProviderModelCachesAction([selected.id], { readProfile, signal: controller.signal });
  expect(readProfile).toHaveBeenCalledWith(selected.id, controller.signal);
  controller.abort();
  late.resolve(wireProviderProfile({ ...selected, cachedModels: { cachedAt: "2026-11-29T17:00:00.000Z", models: [] } }));
  await pending;
  expect(useProviderDataStore.getState().profiles[0]).toBe(selected);
});

// ─── MCE-6e: the manual refresh result becomes the canonical cache ─────────

test("a manual profile model refresh patches the canonical cachedModels projection", async () => {
  const refreshed = wireProviderProfile({ id: "prof-refresh", defaultModel: "glm-5.3" });
  const untouched = wireProviderProfile({ id: "prof-other" });
  useProviderDataStore.getState().setProfiles([refreshed, untouched]);
  fetchProviderProfileModelsMock.mockImplementation(async (id: string) => {
    expect(id).toBe("prof-refresh");
    return {
      models: [
        // The enriched refresh result (MCE-6c): canonical facts plus the
        // display-only vendor fields the picker renders.
        { id: "glm-5.3-flash", label: "GLM-5.3-Flash", contextLength: 1_048_576, pricing: { input: 0, output: 0 }, description: "flash tier", capabilities: { vision: true, tools: true, reasoning: true, webSearch: true, sources: { reasoning: "catalog" } } },
        { id: "glm-5.3", label: "GLM-5.3", contextLength: 131_072, pricing: { input: 1, output: 2 }, capabilities: { vision: false, tools: true } },
      ],
    };
  });
  await actions.fetchProviderModelsAction("prof-refresh");
  const [updated, other] = useProviderDataStore.getState().profiles;
  // Canonical projection only: the vendor's pricing/description and the
  // webSearch extension flag stay out of the cachedModels record — the same
  // boundary the server draws when it persists the enriched rows.
  expect(updated.cachedModels?.models).toEqual([
    { id: "glm-5.3-flash", label: "GLM-5.3-Flash", contextLength: 1_048_576, capabilities: { vision: true, tools: true, reasoning: true, sources: { reasoning: "catalog" } } },
    { id: "glm-5.3", label: "GLM-5.3", contextLength: 131_072, capabilities: { vision: false, tools: true } },
  ]);
  expect(other).toBe(untouched);
});

test("a manual refresh for a profile that left the store patches nothing", async () => {
  const refreshed = wireProviderProfile({ id: "prof-gone", cachedModels: { cachedAt: "2026-11-29T00:00:00.000Z", models: [{ id: "old", label: "Old" }] } });
  useProviderDataStore.getState().setProfiles([refreshed]);
  fetchProviderProfileModelsMock.mockImplementation(async () => {
    // The profile row disappeared while the refresh was in flight.
    useProviderDataStore.getState().setProfiles([]);
    return { models: [{ id: "fresh", label: "Fresh", contextLength: 4096, capabilities: { vision: true } }] };
  });
  await actions.fetchProviderModelsAction("prof-gone");
  expect(useProviderDataStore.getState().profiles).toHaveLength(0);
});
