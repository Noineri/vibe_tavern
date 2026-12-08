import { resolveOpenRouterProfilePin } from "../../domain/providers/openrouter-routing.js";
import type { ProviderFetch } from "../../domain/providers/provider-fetch-factory.js";
import type { OpenRouterObservation, ProviderExecutionInput } from "./provider-execution-types.js";
import { observeOpenRouterResponse } from "./openrouter-observation.js";
import { isOfficialOpenRouterApiBaseUrl } from "../../domain/providers/provider-transport.js";
import { extendFlexRequestLifetime, fetchOpenRouterFlex, type FlexDispatchEvidence } from "./openrouter-flex-retry.js";

/** Prepare only the RP model's inference fetch; attachment and feature calls keep their own transport. */
export async function prepareOpenRouterRpFetch(input: ProviderExecutionInput, transport?: ProviderFetch): Promise<{ fetch: ProviderFetch | undefined; flex: boolean; evidence?: FlexDispatchEvidence; observations?: OpenRouterObservation[] }> {
  if (!input.rpRouting) return { fetch: transport, flex: false };
  const routing = await resolveOpenRouterProfilePin({
    profile: input.profile,
    model: input.model,
    transport: input.policySnapshot?.transport ?? input.transport,
    fetch: transport,
    signal: input.signal,
  });
  if (routing.kind === "unavailable") throw new Error(routing.error);
  if (routing.kind === "auto" && !isOfficialOpenRouterApiBaseUrl(input.profile.endpoint)) return { fetch: transport, flex: false };
  const wire = routing.kind === "pin" ? routing.wire : undefined;
  const receiptExpectation = routing.kind === "pin" ? routing.receiptExpectation : undefined;
  const observations: OpenRouterObservation[] = [];
  const flex = wire?.service_tier === "flex";
  const evidence: FlexDispatchEvidence | undefined = flex ? { outcome: "not-dispatched" } : undefined;
  // Ambient request context avoids threading an OpenRouter concern through generic chat contracts.
  // Bun's idleTimeout:1 closed a parked ordinary request at ~4s granularity; timeout(original, 0) kept its peer alive.
  if (flex) extendFlexRequestLifetime();
  const wrapped = Object.assign(async (url: Parameters<ProviderFetch>[0], init?: RequestInit) => {
    if (typeof url !== "string" || url !== "https://openrouter.ai/api/v1/chat/completions" || init?.method !== "POST" || typeof init.body !== "string") {
      if (wire) throw new Error("OpenRouter pin requires the official Chat Completions transport.");
      return (transport ?? fetch)(url, init);
    }
    if (!wire) {
      const sentAt = Date.now();
      return observeOpenRouterResponse(await (transport ?? fetch)(url, init), observations, sentAt);
    }
    const body: unknown = JSON.parse(init.body);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid Chat Completions request.");
    const request = { ...body } as Record<string, unknown>;
    delete request.models;
    delete request.route;
    Object.assign(request, wire);
    const pinnedInit = { ...init, body: JSON.stringify(request) };
    let sentAt = Date.now();
    if (!evidence) return observeOpenRouterResponse(await (transport ?? fetch)(url, pinnedInit), observations, sentAt, receiptExpectation);
    const observed = Object.assign(async (target: Parameters<ProviderFetch>[0], options?: RequestInit) => {
      sentAt = Date.now();
      if (evidence.outcome !== "accepted") evidence.outcome = "uncertain";
      const response = await (transport ?? fetch)(target, options);
      if (evidence.outcome !== "accepted") evidence.outcome = response.status === 503 ? "capacity" : response.ok ? "accepted"
        : response.status === 400 || response.status === 422 ? "refused" : "other-response";
      return response;
    }, { preconnect: (transport ?? fetch).preconnect });
    return observeOpenRouterResponse(await fetchOpenRouterFlex(observed, url, pinnedInit), observations, sentAt, receiptExpectation);
  }, { preconnect: (transport ?? fetch).preconnect });
  return { fetch: wrapped, flex, observations, ...(evidence ? { evidence } : {}) };
}
