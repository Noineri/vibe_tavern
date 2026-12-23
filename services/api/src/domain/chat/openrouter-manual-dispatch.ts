import { resolveProviderAuthorization, type ChatId, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import { prepareOpenRouterManualWarm, type ManualWarmAnchor, type ManualWarmMedia } from "./openrouter-manual-warm-prepare.js";
import { decideOpenRouterManual, resolvePaidWarmRoute, type OpenRouterReplayAdmissionInput } from "./openrouter-replay-admission.js";
import { classifyManualReplay } from "./openrouter-warm-replay-schedule.js";

/** Prepare offline, then revalidate the authority immediately before admission. The request
 * follows the branch at dispatch: the anchor is read from the fresh scope, never from the intent.
 * A named preparation refusal (ORR-108) is carried out as-is; every other dead end stays a bare
 * `undefined` and the action settles the bare not-sent. */
export async function prepareManualDispatch(input: {
  chatId: ChatId;
  branchId: string;
  /** The branch's last message at the fresh scope, or null on an empty branch. */
  message: ManualWarmAnchor;
  profile: StoredProviderProfileWithAuthorization;
  chatRuntime: Parameters<typeof prepareOpenRouterManualWarm>[0]["chatRuntime"];
  /** The attachment media seam (openrouter-manual-warm-prepare.ts), resolved once per click's
   * scope profile; absent — a branch with attachments stays unsent. */
  media?: ManualWarmMedia;
  route: OpenRouterReplayAdmissionInput["route"];
  now: number;
  revalidate(): Promise<{ now: number } | null>;
}) {
  const { profile, chatId, branchId, route } = input;
  const model = profile.defaultModel;
  const preference = model ? profile.openRouterModelPreferences?.[model] : undefined;
  const keyRevision = "keyRevision" in profile ? profile.keyRevision : undefined;
  if (!model || !preference?.routeTag || typeof keyRevision !== "string" || !keyRevision) return undefined;
  const connection = { endpoint: profile.endpoint, generationMode: profile.generationMode, providerPreset: profile.providerPreset,
    authKind: resolveProviderAuthorization(profile.authorization).authKind };
  const pin = resolvePaidWarmRoute({ ...route, now: input.now, model, tag: preference.routeTag, connection });
  if (!pin) return undefined;
  const candidate = await prepareOpenRouterManualWarm({ chatId, message: input.message, profile, wire: pin.wire, endpoint: pin.endpoint, chatRuntime: input.chatRuntime, media: input.media });
  if (!candidate) return undefined;
  // A named refusal is not a dead end: it rides to the action's settlement (ORR-108).
  if ("notSentReason" in candidate) return candidate;
  const final = await input.revalidate();
  if (!final) return undefined;
  const decision = decideOpenRouterManual({ now: final.now, binding: { chatId, branchId, providerProfileId: profile.id, keyRevision,
    model, connection, preference }, route, settings: candidate.settings });
  if (!decision.admissible) return undefined;
  return { candidate, decision, classify: classifyManualReplay(pin) };
}
