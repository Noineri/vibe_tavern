import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { MODEL_FAVORITE_SCOPE, type ModelFavoriteScope } from "@vibe-tavern/domain";
import type { FavoriteProviderModelRecord, ProviderProfileRecord } from "../../api/types.js";
import { useProviderDataStore } from "../provider-data-store.js";
import { wireProviderProfile } from "../../../test/wire-fixtures.js";
import * as actions from "./provider-actions.js";

const listFavoriteProviderModelsMock = mock();
const initial = useProviderDataStore.getState();
afterAll(() => useProviderDataStore.setState(initial, true));
const realProviderApi = { ...(await import("../../api/provider-api.js")) };

mock.module("../../api/provider-api.js", () => ({
	...realProviderApi,
	listFavoriteProviderModels: listFavoriteProviderModelsMock,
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
  const readProfile = mock((_id: string, _signal?: AbortSignal) => late.promise);
  const pending = actions.refreshProviderModelCachesAction([selected.id], { readProfile, signal: controller.signal });
  expect(readProfile).toHaveBeenCalledWith(selected.id, controller.signal);
  controller.abort();
  late.resolve(wireProviderProfile({ ...selected, cachedModels: { cachedAt: "2026-11-29T17:00:00.000Z", models: [] } }));
  await pending;
  expect(useProviderDataStore.getState().profiles[0]).toBe(selected);
});
