import { COAUTHOR_TRANSPORT, resolveProviderAuthorization, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import { getOpenRouterEndpointsMirror, refreshOpenRouterEndpoints } from "../../domain/providers/openrouter-endpoints-lookup.js";
import { resolveOpenRouterRouting } from "../../domain/providers/openrouter-routing.js";
import { isOpenRouterEndpoint } from "../../domain/providers/provider-transport.js";
import type { ProviderFetch } from "../../domain/providers/provider-fetch-factory.js";
import type { ProviderExecutionInput } from "./provider-execution-types.js";

function authorizationKind(profile: StoredProviderProfileWithAuthorization) {
  return resolveProviderAuthorization(profile.authorization).authKind;
}

/** Prepare only the RP model's inference fetch; attachment and feature calls keep their own transport. */
export async function prepareOpenRouterRpFetch(input: ProviderExecutionInput, transport?: ProviderFetch): Promise<ProviderFetch | undefined> {
  if (!input.rpRouting || !isOpenRouterEndpoint(input.profile.endpoint)) return transport;
  const tag = input.profile.openRouterModelPreferences?.[input.model]?.routeTag;
  if (tag == null) return transport;
  const connection = { endpoint: input.profile.endpoint, providerPreset: input.profile.providerPreset, generationMode: input.profile.generationMode, authKind: authorizationKind(input.profile) };
  const preflight = resolveOpenRouterRouting({ model: input.model, tag, connection });
  if (preflight.kind !== "unavailable" || preflight.reason !== "unverified-catalog" || (input.policySnapshot?.transport ?? input.transport ?? COAUTHOR_TRANSPORT.chatCompletions) !== COAUTHOR_TRANSPORT.chatCompletions) {
    throw new Error("OpenRouter pin unavailable; refresh, reselect, or use Auto.");
  }
  const mirror = getOpenRouterEndpointsMirror();
  if (!mirror) throw new Error("OpenRouter pin unavailable; endpoint catalogue is not ready.");
  const refresh = await refreshOpenRouterEndpoints(mirror, input.model, transport, input.signal);
  const result = resolveOpenRouterRouting({ model: input.model, tag, connection, refresh });
  if (result.kind !== "pin") throw new Error("OpenRouter pin unavailable; refresh, reselect, or use Auto.");
  const wire = result.wire;
  return Object.assign(async (url: Parameters<ProviderFetch>[0], init?: RequestInit) => {
    if (typeof url !== "string" || url !== "https://openrouter.ai/api/v1/chat/completions" || init?.method !== "POST" || typeof init.body !== "string") {
      throw new Error("OpenRouter pin requires the official Chat Completions transport.");
    }
    const body: unknown = JSON.parse(init.body);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid Chat Completions request.");
    const request = { ...body } as Record<string, unknown>;
    delete request.models;
    delete request.route;
    Object.assign(request, wire);
    return (transport ?? fetch)(url, { ...init, body: JSON.stringify(request) });
  }, { preconnect: (transport ?? fetch).preconnect });
}
