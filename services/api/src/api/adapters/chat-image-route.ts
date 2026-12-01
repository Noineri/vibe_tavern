import type { StoreContainer } from '@vibe-tavern/db';
import { IMAGE_ROUTE, type ImageRoute, type StoredProviderProfileRecord } from '@vibe-tavern/domain';
import {
  IMAGE_DESCRIPTION_TARGET_STATE,
  primaryTakesNativeImages,
  resolveImageDescriptionOperation,
  shouldAutoDescribe,
  type ImageDescriptionOperation,
  type ImageDescriptionTargetPair,
} from '../../domain/providers/image-description-target.js';
import { resolveCachedModels } from '../../domain/providers/model-cache-service.js';
import type { ProviderProfileService } from '../../domain/providers/provider-profile-service.js';
import { notFound, validation } from '../../shared/errors.js';

/** The part of the image-route rule after the profile + model are known
 *  (CA-4e1): the ONE frozen image-description operation over this exact
 *  profile+model, projected to the advisory route (NI-33 — the shell's
 *  profile-level route, the chat route and the agent sends now read the same
 *  policy projection, so RP, Co-Author and the shared agents agree on native,
 *  describe or unavailable). For the unset setting the projection equals the
 *  former `modelSeesImages` + `resolveImageRoute` derivation line for line. */
export async function imageRouteForProfile(
  stores: StoreContainer,
  profile: StoredProviderProfileRecord,
  model: string,
): Promise<{ route: ImageRoute }> {
  return { route: chatImageRouteFromOperation(await chatImageDescriptionOperation(stores, profile, model)) };
}

/** The shell's profile-level twin of the chat image route (CA-4e1): the shell
 *  sends `providerProfileId` + `model` per turn and has no chat to resolve.
 *  Model = the query's model, else the profile's default; none is a validation
 *  error, an unknown profile the shared not-found family. */
export async function resolveProfileImageRoute(
  stores: StoreContainer,
  providers: ProviderProfileService,
  providerProfileId: string,
  model?: string,
): Promise<{ route: ImageRoute }> {
  const profile = await providers.getProviderProfile(providerProfileId);
  if (!profile) throw notFound('ProviderProfile', `Provider profile '${providerProfileId}' was not found.`);
  const resolvedModel = (model ?? profile.defaultModel ?? '').trim();
  if (!resolvedModel) throw validation('Select a model to resolve the image route.');
  return imageRouteForProfile(stores, profile, resolvedModel);
}

/** Uses the SEND resolver, not a second RP/Co-Author connection derivation. */
export async function resolveChatImageRoute(
  stores: StoreContainer,
  chatId: string,
  resolveProfile: (chatId: string) => Promise<{ profile: StoredProviderProfileRecord & { defaultModel: string } }>,
): Promise<{ route: ImageRoute }> {
  if (!await stores.chats.getById(chatId)) throw notFound('Chat', `Chat '${chatId}' was not found.`);
  const { profile } = await resolveProfile(chatId);
  return { route: chatImageRouteFromOperation(await chatImageDescriptionOperation(stores, profile, profile.defaultModel)) };
}

// ---------------------------------------------------------------------------
// NI-32 (NETWORK_AND_IMAGE_SETTINGS_PLAN Wave 3 rule 8): the chat side of the
// shared image-description policy. Everything below resolves through the ONE
// frozen operation (image-description-target.ts) — the send's media step, the
// advisory route and the explicit describe action all read the same decision,
// so they can never disagree on route or address. The unset setting keeps the
// legacy functions above byte-identical.
// ---------------------------------------------------------------------------

/** The ONE frozen image-description operation for a resolved effective
 *  profile+model: the persisted global setting, the profile's cached catalog
 *  facts and the providers store seam resolve together. `profile` is the
 *  caller's EFFECTIVE generation profile (the send resolver's output), so a
 *  Co-Author turn never reads the RP default; `model` is that call's effective
 *  model — the chat paths pass the resolver's `profile.defaultModel`, the
 *  shell's profile-level route its query-model-else-default (NI-33). */
export async function chatImageDescriptionOperation(
  stores: StoreContainer,
  profile: StoredProviderProfileRecord,
  model: string,
): Promise<ImageDescriptionOperation> {
  return resolveImageDescriptionOperation({
    setting: (await stores.uiSettings.get()).imageDescriptionSetting,
    primaryProfile: profile,
    primaryModel: model,
    legacyVisionModel: profile.visionModel ?? null,
    cachedModels: await resolveCachedModels(stores, profile),
    profiles: stores.providers,
  });
}

/** The advisory route projection of the operation — the send's effective route
 *  for a current image attachment: native pixels, a description the policy will
 *  generate, or none (the warning surface for an undeliverable attachment). */
export function chatImageRouteFromOperation(operation: ImageDescriptionOperation): ImageRoute {
  if (primaryTakesNativeImages(operation)) return IMAGE_ROUTE.native;
  if (shouldAutoDescribe(operation)) return IMAGE_ROUTE.describe;
  return IMAGE_ROUTE.none;
}

/** The honest configuration error for an explicit describe whose operation
 *  resolved no target — the state's own reason, shared by the chat twin
 *  (lightbox regenerate) and the agent twin (NI-33) so the copy can never
 *  drift between the two surfaces. The legacy state keeps its exact
 *  pre-policy message. */
export function describeTargetUnavailableMessage(operation: ImageDescriptionOperation): string {
  return operation.targetState === IMAGE_DESCRIPTION_TARGET_STATE.legacy
    ? 'No vision model configured in the active provider profile. Set one in Provider settings.'
    : operation.targetState === IMAGE_DESCRIPTION_TARGET_STATE.stale
      ? 'The saved image-description model is no longer available. Set a new one in Settings → Images.'
      : 'No image-description model is available. Set one in Settings → Images.';
}

/** The explicit describe action's address (the lightbox regenerate twin of the
 *  send's describe step): the same frozen operation — the legacy visionModel
 *  while the global setting is unset, the adopted exact pair once set. Manual
 *  only governs AUTOMATIC describes, so a valid target still serves the
 *  explicit action (Wave 3 rule 5); a missing target fails with the state's
 *  honest configuration error, never a redirect (rules 6–7). */
export async function resolveChatDescribeTarget(
  stores: StoreContainer,
  profile: StoredProviderProfileRecord & { defaultModel: string },
): Promise<ImageDescriptionTargetPair> {
  const operation = await chatImageDescriptionOperation(stores, profile, profile.defaultModel);
  if (!operation.describeTarget) {
    throw validation(describeTargetUnavailableMessage(operation));
  }
  return operation.describeTarget;
}
