import type { ProviderProfileRecord, FavoriteProviderModelRecord, ProviderModelSettingsRecord, ProviderModelOption, TestChatResponse, CoauthorConnectionSettingsRecord } from "./types.js";
import {
  openRouterEndpointsStatusSchema,
  type OpenRouterEndpointsLookup, type OpenRouterEndpointsStatusDto,
  providerOAuthFlowStatusSchema, providerOAuthLoginResponseSchema,
  providerOAuthSignOutResponseSchema, providerOAuthStatusSchema, providerOAuthWelcomeResponseSchema,
  siwcHeadlessPairingSchema, siwcHelperRevokedSchema, siwcLocalHelperApprovalSchema, siwcLocalHelperCancelledSchema,
  siwcLocalHelperConnectedSchema, siwcLocalHelperConnectSchema, siwcLocalHelperOfferSchema,
  type ProviderOAuthLoginResponse, type SiwcLocalHelperApproval,
  type SiwcLocalHelperConnect, type UpsertCoauthorConnectionSettingsValue,
} from "@vibe-tavern/api-contracts";
import type { CoauthorTransport, GenerationMode, ModelFavoriteScope, OpenRouterModelPreferences, PhraseRepPen, ProviderProbeResponse, ModelSettingsOverlay, ProviderProxyMode, ThinkingMode, ProviderAuthorization, ProviderPlanBinding } from "@vibe-tavern/domain";
import { client, getGatewayBaseUrl } from "./client.js";
import { unwrapRpc } from "./unwrap.js";
import { opaquePathSegment } from "./path-segment.js";

const planOAuth = client.api.providers.oauth.openai;
const cookieInit = { credentials: "include", cache: "no-store" } as const;

function oauthReadInit(signal?: AbortSignal): RequestInit {
  const deadline = AbortSignal.timeout(15_000);
  return { ...cookieInit, signal: signal ? AbortSignal.any([signal, deadline]) : deadline };
}

export async function getProviderOAuthStatus(signal?: AbortSignal) {
  return providerOAuthStatusSchema.parse(await unwrapRpc(await planOAuth.status.$get({}, { init: oauthReadInit(signal) })));
}

export async function fetchDraftPlanModels(binding: ProviderPlanBinding, signal?: AbortSignal): Promise<ProviderModelOption[]> {
  const result = await unwrapRpc(await planOAuth.models.$post({ json: binding }, { init: oauthReadInit(signal) }));
  return result.models;
}

export async function startProviderOAuthLogin(accountId?: string) {
  return providerOAuthLoginResponseSchema.parse(await unwrapRpc(await planOAuth.login.$post({ json: { accountId } }, { init: oauthReadInit() })));
}

export function providerOAuthLaunchUrl(login: ProviderOAuthLoginResponse): string {
  const { launchPath } = providerOAuthLoginResponseSchema.parse(login);
  return new URL(launchPath, getGatewayBaseUrl()).href;
}

export async function readProviderOAuthFlow(flowId: string, signal: AbortSignal) {
  const result = providerOAuthFlowStatusSchema.parse(await unwrapRpc(await planOAuth.login[":flowId"].status.$get({
    param: { flowId },
  }, { init: oauthReadInit(signal) })));
  if (result.flowId !== flowId) throw new Error("Unexpected ChatGPT sign-in flow.");
  return result;
}

export async function cancelProviderOAuthLogin(flowId: string) {
  const result = providerOAuthFlowStatusSchema.parse(await unwrapRpc(await planOAuth.login[":flowId"].cancel.$post({
    param: { flowId }, json: {},
  }, { init: oauthReadInit() })));
  if (result.flowId !== flowId) throw new Error("Unexpected ChatGPT sign-in flow.");
  return result;
}

export async function signOutProviderOAuthAccount(accountId: string) {
  return providerOAuthSignOutResponseSchema.parse(await unwrapRpc(await planOAuth.accounts[":accountId"]["sign-out"].$post({
    param: { accountId }, json: {},
  }, { init: cookieInit })));
}

export async function acknowledgeProviderOAuthWelcome(accountId: string) {
  return providerOAuthWelcomeResponseSchema.parse(await unwrapRpc(await planOAuth.accounts[":accountId"]["acknowledge-welcome"].$post({
    param: { accountId }, json: {},
  }, { init: cookieInit })));
}

export async function issueProviderHelperCode(linkId?: string) {
  const result = siwcHeadlessPairingSchema.parse(await unwrapRpc(await planOAuth.helper.pairing.$post({ json: { linkId } }, { init: oauthReadInit() })));
  if (linkId !== undefined && result.linkId !== linkId) throw new Error("Unexpected ChatGPT helper link.");
  return result;
}

export async function connectProviderHelper(input: SiwcLocalHelperConnect) {
  return siwcLocalHelperOfferSchema.parse(await unwrapRpc(await planOAuth.helper.connect.$post({
    json: siwcLocalHelperConnectSchema.parse(input),
  }, { init: oauthReadInit() })));
}

export async function approveProviderHelper(attemptId: string, input: SiwcLocalHelperApproval) {
  return siwcLocalHelperConnectedSchema.parse(await unwrapRpc(await planOAuth.helper.attempts[":attemptId"].approve.$post({
    param: { attemptId }, json: siwcLocalHelperApprovalSchema.parse(input),
  }, { init: oauthReadInit() })));
}

export async function cancelProviderHelper(attemptId: string): Promise<void> {
  siwcLocalHelperCancelledSchema.parse(await unwrapRpc(await planOAuth.helper.attempts[":attemptId"].cancel.$post({
    param: { attemptId }, json: {},
  }, { init: oauthReadInit() })));
}

export async function revokeProviderHelper(linkId: string): Promise<void> {
  siwcHelperRevokedSchema.parse(await unwrapRpc(await planOAuth.helper.links[":linkId"].revoke.$post({
    param: { linkId }, json: {},
  }, { init: oauthReadInit() })));
}

export async function listProviderProfiles(): Promise<ProviderProfileRecord[]> {
  const response = await client.api.providers.$get();
  return unwrapRpc(response);
}

export async function fetchProviderProfile(providerProfileId: string, signal?: AbortSignal): Promise<ProviderProfileRecord> {
  const response = await client.api.providers[":providerId"].$get({ param: { providerId: providerProfileId } }, { init: { signal } });
  return unwrapRpc(response);
}

export async function saveProviderProfile(input: {
  id?: string;
  name: string;
  providerPreset: string;
  authorization?: ProviderAuthorization;
  coauthorTransport?: CoauthorTransport;
  /** Generation mode (LS-2a): chat (default) vs raw text completion. */
  generationMode?: GenerationMode;
  endpoint: string;
  openRouterModelPreferences?: OpenRouterModelPreferences;
  apiKey?: string | null;
  defaultModel?: string | null;
  visionModel?: string | null;
  contextBudget?: number | null;
  pinContextBudget?: boolean;
  tokenPadding?: number;
  temperature?: number;
  topP?: number;
  minP?: number;
  topK?: number;
  topA?: number;
  typicalP?: number;
  tfsZ?: number;
  adaptiveTarget?: number;
  adaptiveDecay?: number;
  dynatempRange?: number;
  dynatempExponent?: number;
  topNSigma?: number;
  smoothingFactor?: number;
  repeatLastN?: number;
  mirostat?: number;
  mirostatTau?: number;
  mirostatEta?: number;
  dryMultiplier?: number;
  dryBase?: number;
  dryAllowedLength?: number;
  drySequenceBreakers?: string[];
  xtcThreshold?: number;
  xtcProbability?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  repetitionPenalty?: number;
  unifiedLinear?: number;
  unifiedQuad?: number;
  unifiedConf?: number;
  repetitionPenaltySlope?: number;
  phraseRepPen?: PhraseRepPen;
  thinkingMode?: ThinkingMode;
  maxTokens?: number;
  stopSequences?: string[];
  bannedStrings?: string[];
  logitBias?: Array<{ tokenId: number; bias: number; text?: string; sourceText?: string; model?: string }>;
  seed?: string | null;
  reasoningEffort?: string;
  showReasoning?: boolean;
  streamResponse?: boolean;
  customSamplers?: boolean;
  proxyMode?: ProviderProxyMode;
  proxyId?: string | null;
}): Promise<ProviderProfileRecord> {
  const response = await client.api.providers.$post({ json: input });
  return unwrapRpc(response);
}

export async function updateProviderProfile(
  providerProfileId: string,
  patch: {
    name?: string;
    providerPreset?: string;
    authorization?: ProviderAuthorization;
    coauthorTransport?: CoauthorTransport;
    /** Generation mode (LS-2a): chat (default) vs raw text completion. */
    generationMode?: GenerationMode;
    endpoint?: string;
    openRouterModelPreferences?: OpenRouterModelPreferences;
    apiKey?: string | null;
    defaultModel?: string | null;
    visionModel?: string | null;
    contextBudget?: number | null;
    pinContextBudget?: boolean;
    tokenPadding?: number;
    temperature?: number;
    topP?: number;
    minP?: number;
    topK?: number;
    topA?: number;
    typicalP?: number;
    tfsZ?: number;
    adaptiveTarget?: number;
    adaptiveDecay?: number;
    dynatempRange?: number;
    dynatempExponent?: number;
    topNSigma?: number;
    smoothingFactor?: number;
    repeatLastN?: number;
    mirostat?: number;
    mirostatTau?: number;
    mirostatEta?: number;
    dryMultiplier?: number;
    dryBase?: number;
    dryAllowedLength?: number;
    drySequenceBreakers?: string[];
    xtcThreshold?: number;
    xtcProbability?: number;
    frequencyPenalty?: number;
    presencePenalty?: number;
    repetitionPenalty?: number;
    unifiedLinear?: number;
    unifiedQuad?: number;
    unifiedConf?: number;
    repetitionPenaltySlope?: number;
    phraseRepPen?: PhraseRepPen;
    thinkingMode?: ThinkingMode;
    maxTokens?: number;
    stopSequences?: string[];
    bannedStrings?: string[];
    logitBias?: Array<{ tokenId: number; bias: number; text?: string; sourceText?: string; model?: string }>;
    seed?: string | null;
    reasoningEffort?: string;
    showReasoning?: boolean;
    streamResponse?: boolean;
    customSamplers?: boolean;
    proxyMode?: ProviderProxyMode;
    proxyId?: string | null;
  },
): Promise<ProviderProfileRecord> {
  const response = await client.api.providers[":providerId"].$patch({ param: { providerId: providerProfileId }, json: patch });
  return unwrapRpc(response);
}

export async function deleteProviderProfile(providerProfileId: string): Promise<{ ok: true }> {
  const response = await client.api.providers[":providerId"].$delete({ param: { providerId: providerProfileId } });
  return unwrapRpc(response);
}

export async function reorderProviderProfiles(updates: Array<{ id: string; sortOrder: number }>): Promise<ProviderProfileRecord[]> {
  const response = await client.api.providers.reorder.$patch({ json: { updates } });
  return unwrapRpc(response);
}

export async function activateProviderProfile(providerProfileId: string): Promise<ProviderProfileRecord> {
  const response = await client.api.providers[":providerId"].activate.$post({ param: { providerId: providerProfileId } });
  return unwrapRpc(response);
}

export async function testProviderDraft(input: { endpoint: string; apiKey: string; providerType?: string; proxyMode?: ProviderProxyMode; proxyId?: string | null; providerProfileId?: string }): Promise<ProviderProbeResponse> {
  const response = await client.api.providers.test.$post({ json: input });
  return unwrapRpc(response);
}

export async function testProviderProfile(providerProfileId: string): Promise<ProviderProbeResponse> {
  const response = await client.api.providers[":providerId"].test.$post({ param: { providerId: providerProfileId } });
  return unwrapRpc(response);
}

export async function fetchProviderProfileModels(providerProfileId: string): Promise<{ models: ProviderModelOption[] }> {
  const response = await client.api.providers[":providerId"].models.$post({ param: { providerId: providerProfileId } });
  return unwrapRpc(response);
}

export async function listFavoriteProviderModels(providerProfileId: string, scope: ModelFavoriteScope): Promise<FavoriteProviderModelRecord[]> {
  const response = await client.api.providers[":providerId"]["model-favorites"].$get({
    param: { providerId: providerProfileId },
    query: { scope },
  });
  return unwrapRpc(response);
}

export async function addFavoriteProviderModel(
  providerProfileId: string,
  model: { modelId: string; label?: string | null; contextLength?: number | null; scope: ModelFavoriteScope },
): Promise<FavoriteProviderModelRecord> {
  const response = await client.api.providers[":providerId"]["model-favorites"].$post({ param: { providerId: providerProfileId }, json: model });
  return unwrapRpc(response);
}

export async function removeFavoriteProviderModel(providerProfileId: string, modelId: string, scope: ModelFavoriteScope): Promise<{ ok: true }> {
  const response = await client.api.providers[":providerId"]["model-favorites"].$delete({
    param: { providerId: providerProfileId },
    json: { modelId, scope },
  });
  return unwrapRpc(response);
}

// ── Per-model settings overlay (binding) ────────────────────────────────────

export async function listProviderModelSettings(providerProfileId: string): Promise<ProviderModelSettingsRecord[]> {
  const response = await client.api.providers[":providerId"]["model-settings"].$get({ param: { providerId: providerProfileId } });
  return unwrapRpc(response);
}

export async function getProviderModelSettings(providerProfileId: string, modelId: string): Promise<ProviderModelSettingsRecord | null> {
  const response = await client.api.providers[":providerId"]["model-settings"][":modelId"].$get({ param: { providerId: providerProfileId, modelId: opaquePathSegment(modelId) } });
  return unwrapRpc(response);
}

export async function upsertProviderModelSettings(providerProfileId: string, modelId: string, settings: ModelSettingsOverlay): Promise<ProviderModelSettingsRecord> {
  const response = await client.api.providers[":providerId"]["model-settings"][":modelId"].$put({ param: { providerId: providerProfileId, modelId: opaquePathSegment(modelId) }, json: settings });
  return unwrapRpc(response);
}

// ── Co-Author per-connection generation set (CG-1) ─────────────────────────

/** The connection's Co-Author row, or null when the connection has no saved
 *  set yet — the domain resolver `resolveCoauthorGenerationSettings`
 *  (@vibe-tavern/domain) completes such a set with the Co-Author defaults. */
export async function reorderCoauthorProviderProfiles(updates: Array<{ id: string; sortOrder: number }>): Promise<void> {
  const response = await client.api.providers["coauthor-order"].$patch({ json: { updates } });
  await unwrapRpc(response);
}

export async function getCoauthorConnectionSettings(providerProfileId: string): Promise<CoauthorConnectionSettingsRecord | null> {
  const response = await client.api.providers[":providerId"]["coauthor-settings"].$get({ param: { providerId: providerProfileId } });
  return unwrapRpc(response);
}

/** Replace the connection's whole Co-Author set. The route replaces the
 *  record, so a model-only switch must re-send the current settings
 *  unchanged (read-modify-write — see use-coauthor-provider-binding.ts). */
export async function upsertCoauthorConnectionSettings(
  providerProfileId: string,
  body: UpsertCoauthorConnectionSettingsValue,
): Promise<CoauthorConnectionSettingsRecord> {
  const response = await client.api.providers[":providerId"]["coauthor-settings"].$put({ param: { providerId: providerProfileId }, json: body });
  return unwrapRpc(response);
}

export async function fetchModelsByEndpoint(baseUrl: string, apiKey?: string, providerType?: string, proxyMode?: ProviderProxyMode, proxyId?: string | null): Promise<{ models: ProviderModelOption[] }> {
  const response = await client.api.providers["fetch-models"].$post({ json: { baseUrl, apiKey: apiKey ?? "", providerType, proxyMode, proxyId } });
  return unwrapRpc(response);
}

export async function testProviderChat(baseUrl: string, apiKey: string, model: string, providerType?: string, proxyMode?: ProviderProxyMode, proxyId?: string | null): Promise<TestChatResponse> {
  const response = await client.api.providers["test-chat"].$post({ json: { baseUrl, apiKey, model, providerType, proxyMode, proxyId } });
  return unwrapRpc(response);
}

export async function lookupOpenRouterEndpoints(
  input: OpenRouterEndpointsLookup,
  signal?: AbortSignal,
): Promise<OpenRouterEndpointsStatusDto> {
  const response = await client.api.providers["openrouter-endpoints"].$post(
    { json: input },
    signal ? { init: { signal } } : undefined,
  );
  return openRouterEndpointsStatusSchema.parse(await unwrapRpc(response));
}

/**
 * Flip one model's warming switch through the explicit warming-intent
 * endpoint (ORR-63) — the ONLY writer of `warmingEnabled`. Never rides the
 * generic preference patch, so a stale model-scoped editor cannot re-enable
 * warming after a quick OFF.
 */
export async function setOpenRouterWarmingIntent(
  providerProfileId: string,
  model: string,
  warmingEnabled: boolean,
): Promise<ProviderProfileRecord> {
  const response = await client.api.providers[":providerId"]["openrouter-warming"].$patch({
    param: { providerId: providerProfileId },
    json: { model, warmingEnabled },
  });
  return unwrapRpc(response);
}

export async function testProfileChat(providerProfileId: string, model: string, transport?: CoauthorTransport): Promise<TestChatResponse> {
  const response = await client.api.providers[":providerId"]["test-chat"].$post({ param: { providerId: providerProfileId }, json: { model, transport } });
  return unwrapRpc(response);
}
