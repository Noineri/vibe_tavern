import { OPENROUTER_ENDPOINTS_REFRESH, type OpenRouterEndpointsMirror, type OpenRouterEndpointsRefresh } from "./openrouter-endpoints-mirror.js";
import type { ProviderFetch } from "./provider-fetch-factory.js";

let activeMirror: OpenRouterEndpointsMirror | undefined;

/** Process composition shared by picker lookup and RP dispatch. */
export function setOpenRouterEndpointsMirror(mirror: OpenRouterEndpointsMirror | undefined): void { activeMirror = mirror; }
export function getOpenRouterEndpointsMirror(): OpenRouterEndpointsMirror | undefined { return activeMirror; }

/** Fixed-origin keyless lookup; never follow redirects or accept an arbitrary URL. */
export async function refreshOpenRouterEndpoints(mirror: OpenRouterEndpointsMirror, model: string, transport?: ProviderFetch, signal?: AbortSignal) {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*\/[A-Za-z0-9_-][A-Za-z0-9_.:-]*$/.test(model)) throw new Error("Invalid OpenRouter model identity.");
  const [author, slug] = model.split("/");
  const url = `https://openrouter.ai/api/v1/models/${encodeURIComponent(author!)}/${encodeURIComponent(slug!)}/endpoints`;
  return mirror.refresh(model, async (lookupSignal) => {
    const response = await (transport ?? fetch)(url, { signal: lookupSignal, redirect: "error" });
    if (!response.ok) throw new Error("Endpoint lookup failed.");
    return response.json();
  }, signal);
}

/** Where the catalogue of one manual warm click comes from (owner ruling 2026-12-18): the local mirror's
 * snapshot while it is valid — no mandatory catalogue request before every click — otherwise exactly one
 * keyless lookup; null when no verified catalogue is available, so the click is not sent without a
 * verified pin. Only a pinned click consults it — a pinned click needs a verified pin; an Auto click
 * needs no catalogue (ORR-109) and the action never asks. A snapshot is valid when no refresh has
 * failed since it was taken (error null), it is not mid-refresh, it belongs to the model, and its age
 * is inside the window measured with the warm service's clock — the clock resolvePaidWarmRoute compares
 * the observation against; the pin accepts the same window as its earliest acceptable observation
 * (now minus validMs). The RP lane keeps its own rule: a refresh before every pinned request. */
export async function resolveManualWarmCatalogue(input: {
  mirror: OpenRouterEndpointsMirror;
  model: string;
  /** Validity of the local route catalogue for a manual warm. */
  validMs: number;
  /** The warm service's clock reading for this click. */
  now: number;
  transport?: ProviderFetch;
  signal?: AbortSignal;
}): Promise<OpenRouterEndpointsRefresh | null> {
  const status = await input.mirror.getStatus(input.model);
  const snapshot = status.snapshot;
  const refreshedAt = snapshot ? Date.parse(snapshot.lastSuccessAt) : NaN;
  if (!status.loading && status.error === null && snapshot && snapshot.catalog.modelId === input.model
    && Number.isSafeInteger(refreshedAt) && refreshedAt >= input.now - input.validMs) {
    return { loading: status.loading, snapshot, error: status.error, [OPENROUTER_ENDPOINTS_REFRESH]: true };
  }
  const refresh = await refreshOpenRouterEndpoints(input.mirror, input.model, input.transport, input.signal);
  return refresh.error === null && refresh.snapshot ? refresh : null;
}
