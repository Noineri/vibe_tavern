import type { ProviderProfileRecord, FavoriteProviderModelRecord, ProviderModelSettingsRecord, ProviderModelOption, TestChatResponse, CoauthorConnectionSettingsRecord } from "./types.js";
import type { UpsertCoauthorConnectionSettingsValue } from "@vibe-tavern/api-contracts";
import type { CoauthorTransport, GenerationMode, ModelFavoriteScope, PhraseRepPen, ProviderProbeResponse, ModelSettingsOverlay, ProviderProxyMode, ThinkingMode } from "@vibe-tavern/domain";
import { client } from "./client.js";
import { unwrapRpc } from "./unwrap.js";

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
  coauthorTransport?: CoauthorTransport;
  /** Generation mode (LS-2a): chat (default) vs raw text completion. */
  generationMode?: GenerationMode;
  endpoint: string;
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
    coauthorTransport?: CoauthorTransport;
    /** Generation mode (LS-2a): chat (default) vs raw text completion. */
    generationMode?: GenerationMode;
    endpoint?: string;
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
  const response = await client.api.providers[":providerId"]["model-settings"][":modelId"].$get({ param: { providerId: providerProfileId, modelId } });
  return unwrapRpc(response);
}

export async function upsertProviderModelSettings(providerProfileId: string, modelId: string, settings: ModelSettingsOverlay): Promise<ProviderModelSettingsRecord> {
  const response = await client.api.providers[":providerId"]["model-settings"][":modelId"].$put({ param: { providerId: providerProfileId, modelId }, json: settings });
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

export async function testProfileChat(providerProfileId: string, model: string, transport?: CoauthorTransport): Promise<TestChatResponse> {
  const response = await client.api.providers[":providerId"]["test-chat"].$post({ param: { providerId: providerProfileId }, json: { model, transport } });
  return unwrapRpc(response);
}
