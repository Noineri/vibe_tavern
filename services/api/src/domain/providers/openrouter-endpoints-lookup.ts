import { OpenRouterEndpointsMirror } from "./openrouter-endpoints-mirror.js";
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
