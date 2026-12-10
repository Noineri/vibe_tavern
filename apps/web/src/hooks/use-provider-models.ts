import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import { resolveProviderPlanSource } from "../lib/provider-plan-presentation.js";
import { mergeFreshModelFacts, normalizeProviderModel, type ProviderModel } from "../lib/provider-model-capabilities.js";
import { fetchProviderModelsAction } from "../stores/api-actions/provider-actions.js";
import { useProviderDataStore } from "../stores/provider-data-store.js";

const discoveries = new Map<string, ReturnType<typeof fetchProviderModelsAction>>();

function discoverModels(profileId: string) {
  const existing = discoveries.get(profileId);
  if (existing) return existing;
  const request = fetchProviderModelsAction(profileId).finally(() => discoveries.delete(profileId));
  discoveries.set(profileId, request);
  return request;
}

interface CatalogRequest {
  binding: { profileId: string | null };
  loading: boolean;
  error: string | null;
  // The store owns catalog membership and facts; these live rows only supply
  // transient display data (pricing and description) missing from the cache.
  displayRows?: ProviderModel[];
}

/** Cache-first provider-model loader. It intentionally does not filter by UI policy or favorites. */
export function useProviderModels(
  providerProfileId: string | null | undefined,
  { discoverOnMiss = true } = {},
): { models: ProviderModel[]; loading: boolean; error: string | null; refresh: () => Promise<void> } {
  const profile = useProviderDataStore((state) => state.profiles.find(({ id }) => id === providerProfileId));
  const profileId = profile?.id ?? null;
  const cachedRows = profile?.cachedModels?.models;
  const mayAutoDiscover = discoverOnMiss && profileId !== null && profile?.authorization?.authKind !== PROVIDER_AUTH_KIND.chatgptPlan;
  const binding = useMemo(() => ({ profileId }), [profileId]);
  const [request, setRequest] = useState<CatalogRequest | null>(null);
  const requestSequence = useRef(0);
  const current = request?.binding === binding ? request : null;
  const displayRows = current?.displayRows;
  const models = useMemo<ProviderModel[]>(
    () => cachedRows ? mergeFreshModelFacts(displayRows ?? [], cachedRows) : [],
    [cachedRows, displayRows],
  );

  const refresh = useCallback(async () => {
    const { profileId } = binding;
    if (!profileId) return;
    const store = useProviderDataStore.getState();
    const profile = store.profiles.find(({ id }) => id === profileId);
    if (!profile) return;
    const authorization = profile.authorization;
    if (authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan &&
        resolveProviderPlanSource(store.oauthStatus, authorization.planBinding)?.readiness !== "ready") return;

    const sequence = ++requestSequence.current;
    setRequest((prior) => ({ binding, loading: true, error: null, displayRows: prior?.binding === binding ? prior.displayRows : undefined }));
    try {
      const response = await discoverModels(profileId);
      if (sequence !== requestSequence.current) return;
      setRequest({ binding, loading: false, error: null, displayRows: response.models.map(normalizeProviderModel) });
    } catch (reason: unknown) {
      if (sequence !== requestSequence.current) return;
      const error = reason instanceof Error ? reason.message : "Failed to load models";
      setRequest((prior) => ({ binding, loading: false, error, displayRows: prior?.displayRows }));
    }
  }, [binding]);

  useEffect(() => () => { ++requestSequence.current; }, [binding]);

  useEffect(() => {
    if (!mayAutoDiscover) return;
    const currentProfile = useProviderDataStore.getState().profiles.find(({ id }) => id === profileId);
    // A cache change is an output, not a trigger. On a miss only this activation
    // may start discovery; a populated result, empty result or error all settle it.
    if (!currentProfile?.cachedModels?.models.length) void refresh();
  }, [mayAutoDiscover, profileId, refresh]);

  return { models, loading: current?.loading ?? false, error: current?.error ?? null, refresh };
}
