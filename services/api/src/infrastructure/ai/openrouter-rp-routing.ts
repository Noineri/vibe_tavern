import { COAUTHOR_TRANSPORT, isRecord, resolveOpenRouterWarmingLimits } from "@vibe-tavern/domain";
import { deriveOpenRouterCachePolicy } from "../../domain/providers/openrouter-cache-policy.js";
import { getOpenRouterEndpointsMirror } from "../../domain/providers/openrouter-endpoints-lookup.js";
import { resolveOpenRouterProfilePin } from "../../domain/providers/openrouter-routing.js";
import type { ProviderFetch } from "../../domain/providers/provider-fetch-factory.js";
import type { OpenRouterForegroundCandidate, OpenRouterObservation, OpenRouterPreparedWarmCandidate, OpenRouterReceiptSink, ProviderExecutionInput } from "./provider-execution-types.js";
import { observeOpenRouterResponse } from "./openrouter-observation.js";
import { fingerprintOpenRouterRequest } from "../../domain/chat/openrouter-prefix-fingerprint.js";
import { prepareOpenRouterReplay, reusableWarmText, warmRequestSettings } from "./openrouter-warm-request.js";
import { isOfficialOpenRouterApiBaseUrl, type OpenRouterPinWire } from "../../domain/providers/provider-transport.js";
import { extendFlexRequestLifetime, fetchOpenRouterFlex, type FlexDispatchEvidence } from "./openrouter-flex-retry.js";
import { applyOpenRouterCacheMarkers } from "./openrouter-cache-markers.js";

async function isFreeCompletion(request: Record<string, unknown> | null, wire?: OpenRouterPinWire): Promise<boolean> {
  const model = request?.model;
  if (typeof model !== "string" || request?.models !== undefined || request?.route !== undefined) return false;
  // https://openrouter.ai/docs/api-reference/limits — documented variant and Free Models Router.
  if (model === "openrouter/free" || /^[^/:]+\/[^/:]+:free$/.test(model)) return true;
  const status = await getOpenRouterEndpointsMirror()?.getStatus(model);
  if (status?.error || status?.snapshot?.catalog.modelId !== model) return false;
  const endpoints = status.snapshot.catalog.endpoints.filter((row) => !wire || row.tag === wire.provider.only[0]);
  // Auto is only proven free if every possible endpoint has explicit zero token prices and no paid component.
  return endpoints.length > 0 && endpoints.every(({ pricing }) =>
    pricing.prompt === "0" && pricing.completion === "0" && Object.values(pricing).every((price) => price === "0"));
}

function completionBody(body: string): Record<string, unknown> | null {
  try { const parsed: unknown = JSON.parse(body); return isRecord(parsed) ? parsed : null; }
  catch { return null; }
}

function prepareWarmCandidate(input: ProviderExecutionInput, request: Record<string, unknown>, messages: unknown[], boundary: number,
  prefixIdentity: string, wire: OpenRouterPinWire): OpenRouterPreparedWarmCandidate | undefined {
  const preference = input.profile.openRouterModelPreferences?.[input.model];
  const limits = resolveOpenRouterWarmingLimits(preference);
  if (!preference?.warmingEnabled || !limits
    || boundary < 0 || boundary !== messages.length - 2 || input.prefill || input.continuationFallback || input.tools
    || input.prompt.scriptInjections.length || input.prompt.retrievedMemories.length || input.prompt.activatedLoreEntries.length
    || input.prompt.layers.some((layer) => layer.injectionDepth !== undefined)
    || !reusableWarmText(request, false)) return undefined;
  // Reuse the exact serialized messages used in the foreground identity. Automatic Claude markers do not disclose the
  // upstream breakpoint; capturing these bytes alone does not prove which part of the request was cached.
  const settings = warmRequestSettings(request);
  return { prefixIdentity, prefixBytes: JSON.stringify(messages.slice(0, boundary + 1)), messagesBytes: JSON.stringify(messages), boundary, settings,
    routeTag: wire.provider.only[0], serviceTier: wire.service_tier, limitUsd: limits.caps.usd, limitMinutes: limits.minutes,
    limitAttempts: limits.caps.attempts };
}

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
  const meterDispatch = "openRouterDispatch" in input ? input.openRouterDispatch : undefined;
  const modelPreference = input.profile.openRouterModelPreferences?.[input.model];
  const preference = modelPreference?.cache;
  const status = wire && (preference?.enabled || meterDispatch)
    ? await getOpenRouterEndpointsMirror()?.getStatus(input.model) : undefined;
  const endpoint = status && !status.error && status.snapshot?.catalog.modelId === input.model
    ? status.snapshot.catalog.endpoints.find((row) => row.tag === wire?.provider.only[0]) : undefined;
  const policy = deriveOpenRouterCachePolicy({ model: input.model, endpoint, transport: input.policySnapshot?.transport ?? input.transport ?? COAUTHOR_TRANSPORT.chatCompletions });
  const observations: OpenRouterObservation[] = [];
  const flex = wire?.service_tier === "flex";
  const evidence: FlexDispatchEvidence | undefined = flex ? { outcome: "not-dispatched" } : undefined;
  // Ambient request context avoids threading an OpenRouter concern through generic chat contracts.
  // Bun's idleTimeout:1 closed a parked ordinary request at ~4s granularity; timeout(original, 0) kept its peer alive.
  if (flex) extendFlexRequestLifetime();
  const baseFetch = transport ?? fetch;
  const wrapped = Object.assign(async (url: Parameters<ProviderFetch>[0], init?: RequestInit) => {
    if (typeof url !== "string" || url !== "https://openrouter.ai/api/v1/chat/completions" || init?.method !== "POST" || typeof init.body !== "string") {
      if (wire) throw new Error("OpenRouter pin requires the official Chat Completions transport.");
      return baseFetch(url, init);
    }
    let request = wire || meterDispatch ? completionBody(init.body) : null;
    if (wire) {
      if (!request) throw new Error("Invalid Chat Completions request.");
      request = { ...request };
      delete request.models;
      delete request.route;
      Object.assign(request, wire);
      init = { ...init, body: JSON.stringify(request) };
    }
    let cache: Pick<OpenRouterObservation, "cachePolicy" | "cacheRequestTtl" | "cachePrefixIdentity" | "cacheRouteTag"> | undefined;
    let warmCandidate: OpenRouterForegroundCandidate | undefined;
    const marked = wire && request ? applyOpenRouterCacheMarkers(request, policy, preference) : undefined;
    if (marked && wire && preference && policy.kind === "explicit") {
      request = marked.request;
      cache = { cachePolicy: policy.provider, cacheRequestTtl: preference.ttl, cacheRouteTag: wire.provider.only[0], cachePrefixIdentity: marked.prefixIdentity };
      init = { ...init, body: JSON.stringify(request) };
      if (meterDispatch && policy.mode === "request-level" && policy.sliding && preference.ttl === "5m") {
        warmCandidate = prepareWarmCandidate(input, request, marked.messages, marked.boundary, marked.prefixIdentity, wire);
      }
    }
    if (meterDispatch && wire && request && policy.replayReadBenefit) {
      // The automatic replay lane's capture: a non-sliding warming-enabled foreground carries its
      // prepared replay. The manual echo half that fed the retired capture buffer is gone with it
      // (capture-based manual warm retired, owner ruling 2026-12-18).
      const explicitlySliding = policy.kind === "explicit" && policy.sliding && cache?.cacheRequestTtl === "5m";
      const autoReplay = !explicitlySliding && modelPreference?.warmingEnabled === true && !!resolveOpenRouterWarmingLimits(modelPreference);
      if (autoReplay) {
        const replay = prepareOpenRouterReplay(input, request, wire);
        if (replay) warmCandidate = replay;
      }
    }
    const freeAttempt = meterDispatch ? await isFreeCompletion(request, wire) : false;
    // The dispatch observation's fingerprint (implicit-cache report step 1): computed once per
    // prepared body from the parsed request the boundary already holds — the final request, after
    // the wire merge and any cache markers — and carried on every attempt this closure makes (a
    // flex or SDK retry is its own ledger row over the same body). The key is the metering
    // collector's; without it (store-level callers) no fingerprint is computed.
    const fingerprint = meterDispatch && input.openRouterFingerprintKey && request
      ? fingerprintOpenRouterRequest(input.openRouterFingerprintKey, request) : undefined;
    const routeTag = wire ? wire.provider.only[0] : null;
    let sentAt = 0;
    let settleReceipt: OpenRouterReceiptSink | undefined;
    let signal: AbortSignal | undefined;
    const dispatch = Object.assign(async (target: Parameters<ProviderFetch>[0], options?: RequestInit) => {
      signal = options?.signal ?? undefined;
      if (meterDispatch) {
        input.signal?.throwIfAborted();
        signal?.throwIfAborted();
      }
      sentAt = Date.now();
      settleReceipt = meterDispatch?.({ sentAt, freeAttempt, routeTag, ...(fingerprint ? { fingerprint } : {}), ...(warmCandidate ? { warmCandidate } : {}) });
      if (evidence && evidence.outcome !== "accepted") evidence.outcome = "uncertain";
      const response = await baseFetch(target, options);
      if (evidence && evidence.outcome !== "accepted") evidence.outcome = response.status === 503 ? "capacity" : response.ok ? "accepted"
        : response.status === 400 || response.status === 422 ? "refused" : "other-response";
      // OpenRouter's definitive pre-generation refusals. Timeouts, upstream
      // errors and missing receipts remain unknown, not zero.
      if ([400, 401, 402, 403, 404, 422, 429, 503].includes(response.status)) settleReceipt?.({ sentAt, cost: "0" }, { ok: false });
      return response;
    }, { preconnect: baseFetch.preconnect });
    const response = evidence ? await fetchOpenRouterFlex(dispatch, url, init) : await dispatch(url, init);
    return observeOpenRouterResponse(response, observations, sentAt, receiptExpectation, settleReceipt ? { settle: settleReceipt, signal } : undefined, cache);
  }, { preconnect: baseFetch.preconnect });
  return { fetch: wrapped, flex, observations, ...(evidence ? { evidence } : {}) };
}
