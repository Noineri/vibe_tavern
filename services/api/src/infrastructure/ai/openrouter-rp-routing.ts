import { resolveOpenRouterProfilePin } from "../../domain/providers/openrouter-routing.js";
import type { ProviderFetch } from "../../domain/providers/provider-fetch-factory.js";
import type { ProviderExecutionInput } from "./provider-execution-types.js";
import { extendFlexRequestLifetime, fetchOpenRouterFlex, type FlexDispatchEvidence } from "./openrouter-flex-retry.js";

/** Prepare only the RP model's inference fetch; attachment and feature calls keep their own transport. */
export async function prepareOpenRouterRpFetch(input: ProviderExecutionInput, transport?: ProviderFetch): Promise<{ fetch: ProviderFetch | undefined; flex: boolean; evidence?: FlexDispatchEvidence }> {
  if (!input.rpRouting) return { fetch: transport, flex: false };
  const routing = await resolveOpenRouterProfilePin({
    profile: input.profile,
    model: input.model,
    transport: input.policySnapshot?.transport ?? input.transport,
    fetch: transport,
    signal: input.signal,
  });
  if (routing.kind === "auto") return { fetch: transport, flex: false };
  if (routing.kind === "unavailable") throw new Error(routing.error);
  const wire = routing.wire;
  const flex = wire.service_tier === "flex";
  const evidence: FlexDispatchEvidence | undefined = flex ? { outcome: "not-dispatched" } : undefined;
  // Ambient request context avoids threading an OpenRouter concern through generic chat contracts.
  // Bun's idleTimeout:1 closed a parked ordinary request at ~4s granularity; timeout(original, 0) kept its peer alive.
  if (flex) extendFlexRequestLifetime();
  const wrapped = Object.assign(async (url: Parameters<ProviderFetch>[0], init?: RequestInit) => {
    if (typeof url !== "string" || url !== "https://openrouter.ai/api/v1/chat/completions" || init?.method !== "POST" || typeof init.body !== "string") {
      throw new Error("OpenRouter pin requires the official Chat Completions transport.");
    }
    const body: unknown = JSON.parse(init.body);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid Chat Completions request.");
    const request = { ...body } as Record<string, unknown>;
    delete request.models;
    delete request.route;
    Object.assign(request, wire);
    const pinnedInit = { ...init, body: JSON.stringify(request) };
    if (!evidence) return (transport ?? fetch)(url, pinnedInit);
    const observed = Object.assign(async (target: Parameters<ProviderFetch>[0], options?: RequestInit) => {
      if (evidence.outcome !== "accepted") evidence.outcome = "uncertain";
      const response = await (transport ?? fetch)(target, options);
      if (evidence.outcome !== "accepted") evidence.outcome = response.status === 503 ? "capacity" : response.ok ? "accepted"
        : response.status === 400 || response.status === 422 ? "refused" : "other-response";
      return response;
    }, { preconnect: (transport ?? fetch).preconnect });
    return fetchOpenRouterFlex(observed, url, pinnedInit);
  }, { preconnect: (transport ?? fetch).preconnect });
  return { fetch: wrapped, flex, ...(evidence ? { evidence } : {}) };
}
