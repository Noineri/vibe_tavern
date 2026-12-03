import type { StoreContainer } from '@vibe-tavern/db';
import { COAUTHOR_TRANSPORT, PROVIDER_AUTH_KIND, resolveEffectiveSettings, resolveProviderAuthorization } from '@vibe-tavern/domain';
import type { CopilotProfile } from '@vibe-tavern/api-contracts';
import type { AgentStreamDeps } from '../../domain/agent/agent-stream.js';
import type { AgentOwnModelBinding } from '../../domain/agent/agent-own-model.js';
import { resolveCachedModels } from '../../domain/providers/model-cache-service.js';
import { resolveModel } from '../../infrastructure/ai/provider-executor-utils.js';
import { resolveVisionDescribePrompt, type AttachmentAssetLoader } from '../../infrastructure/ai/vision-gate.js';
import { notFound } from '../../shared/errors.js';

/** One provider trio for all agent kinds, plus the chat's media field sources.
 * No voice transcriber: the agent shell's scope is images and files (CA-4b2).
 * DR-2 (M1) adds `getAgentOwnModel` — the ONE wiring of the per-profile
 * own-model read every kind's stream deps spreads in. */
export function buildAgentProviderDeps({ stores, attachmentAssetLoader }: {
  stores: StoreContainer;
  attachmentAssetLoader?: AttachmentAssetLoader;
}): Required<Pick<AgentStreamDeps, 'getProviderProfile' | 'getEffectiveProviderProfile' | 'resolveModel' | 'resolveVisionAssets'>> & {
  getAgentOwnModel: (profile: CopilotProfile) => Promise<AgentOwnModelBinding | null>;
  readStoredKindModel: (profile: CopilotProfile) => Promise<AgentOwnModelBinding | null>;
} {
  return {
    getProviderProfile: (id: string) => stores.providers.getById(id),
    getEffectiveProviderProfile: async (id: string, model: string) => {
      const profile = await stores.providers.getById(id);
      if (!profile) {
        throw notFound("ProviderProfile", `Provider profile '${id}' was not found.`);
      }
      if (!profile.bindPerModel) return profile;
      const overlay = await stores.providers.getModelSettings(id, model);
      return resolveEffectiveSettings(profile, overlay?.settings ?? null);
    },
    resolveModel: (
      profile,
      model,
      fetch,
    ) =>
      resolveModel(
        profile,
        model,
        // SO-33 fill twin of resolveModel's plan-transport guard (the
        // chat-adapter RP derivation): the EFFECTIVE profile's own binding
        // names the route — a plan binding takes the pinned Responses
        // transport (the invocation itself fills from the process
        // composition, as for every ordinary caller), an API-key profile
        // keeps today's protocol adapter byte-identically.
        resolveProviderAuthorization(profile.authorization).authKind === PROVIDER_AUTH_KIND.chatgptPlan
          ? COAUTHOR_TRANSPORT.responses
          : COAUTHOR_TRANSPORT.chatCompletions,
        fetch,
      ),
    resolveVisionAssets: async (profile) => ({
      cachedModels: await resolveCachedModels(stores, profile),
      visionModel: profile.visionModel,
      assetLoader: attachmentAssetLoader,
      visionDescribePrompt: await resolveVisionDescribePrompt(stores.db),
      // NI-33: the shared agents' automatic describes ride the SAME frozen
      // image-description policy as the chat send (chat-adapter's
      // resolveReplyMediaAssets twin) — the persisted global setting and the
      // providers store (its getById is the whole lookup seam) resolve once
      // per media step in attachment-media.ts, from THIS call's effective
      // profile. The unset setting keeps the legacy visionModel above in
      // force byte-identically.
      imageDescriptionSetting: (await stores.uiSettings.get()).imageDescriptionSetting,
      imageDescriptionProfiles: stores.providers,
    }),
    // DR-2 (M1): the profile's own-model row keyed by the resolved profile's
    // own (kind, id) — null when none is stored (same as sidechat). The row's
    // dangling-provider fall-through is applied by the generic loop, together
    // with the rest of the model chain.
    getAgentOwnModel: (profile) => stores.agentProfileModels.get(profile.agentKind, profile.id),
    readStoredKindModel: async (profile) => {
      // No legacy pair, host suggestion or first-profile fallback is evidence for plan maintenance.
      const { providerProfileId, modelName } = await stores.agentKindSettings.get(profile.agentKind);
      return providerProfileId ? { providerProfileId, modelName } : null;
    },
  };
}
