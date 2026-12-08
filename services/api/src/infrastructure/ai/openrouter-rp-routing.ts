import { resolveOpenRouterProfilePin } from "../../domain/providers/openrouter-routing.js";
import type { ProviderFetch } from "../../domain/providers/provider-fetch-factory.js";
import type { ProviderExecutionInput } from "./provider-execution-types.js";

/** Prepare only the RP model's inference fetch; attachment and feature calls keep their own transport. */
export async function prepareOpenRouterRpFetch(input: ProviderExecutionInput, transport?: ProviderFetch): Promise<ProviderFetch | undefined> {
  if (!input.rpRouting) return transport;
  const routing = await resolveOpenRouterProfilePin({
    profile: input.profile,
    model: input.model,
    transport: input.policySnapshot?.transport ?? input.transport,
    fetch: transport,
    signal: input.signal,
  });
  if (routing.kind === "auto") return transport;
  if (routing.kind === "unavailable") throw new Error(routing.error);
  const wire = routing.wire;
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
