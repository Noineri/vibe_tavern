import { resolveProviderAuthorization, type ChatId, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import { prepareOpenRouterManualWarm, type ManualWarmAnchor, type ManualWarmMedia } from "./openrouter-manual-warm-prepare.js";
import { decideOpenRouterManual, resolvePaidWarmRoute, type OpenRouterReplayAdmissionInput } from "./openrouter-replay-admission.js";
import { classifyManualReplay } from "./openrouter-warm-replay-schedule.js";

/** Prepare offline, then revalidate the authority immediately before admission. The request
 * follows the branch at dispatch: the anchor is read from the fresh scope, never from the intent.
 * A named preparation refusal (ORR-108) is carried out as-is; every other dead end stays a bare
 * `undefined` and the action settles the bare not-sent. A pinned route verifies its pin against
 * the click's catalogue; without one the click goes where OpenRouter routes it (ORR-109) — no
 * catalogue is consulted, and `route` stays absent because nothing reads it. */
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
  /** The click's verified catalogue; absent on an Auto click (ORR-109), which consults none. */
  route?: OpenRouterReplayAdmissionInput["route"];
  now: number;
  revalidate(): Promise<{ now: number } | null>;
}) {
  const { profile, chatId, branchId, route } = input;
  const model = profile.defaultModel;
  const preference = model ? profile.openRouterModelPreferences?.[model] : undefined;
  const keyRevision = "keyRevision" in profile ? profile.keyRevision : undefined;
  if (!model || typeof keyRevision !== "string" || !keyRevision) return undefined;
  const connection = { endpoint: profile.endpoint, generationMode: profile.generationMode, providerPreset: profile.providerPreset,
    authKind: resolveProviderAuthorization(profile.authorization).authKind };
  // A pinned click verifies its route first: no verified pin, no request. An Auto click (ORR-109)
  // prepares with no wire and no endpoint — the ordinary Auto request names no endpoint.
  const tag = preference?.routeTag;
  const pin = tag && route ? resolvePaidWarmRoute({ ...route, now: input.now, model, tag, connection }) : null;
  if (tag && !pin) return undefined;
  const candidate = await prepareOpenRouterManualWarm({ chatId, message: input.message, profile,
    route: pin ? { kind: "pin", wire: pin.wire, endpoint: pin.endpoint } : { kind: "auto" }, chatRuntime: input.chatRuntime, media: input.media });
  if (!candidate) return undefined;
  // A named refusal is not a dead end: it rides to the action's settlement (ORR-108).
  if ("notSentReason" in candidate) return candidate;
  const final = await input.revalidate();
  if (!final) return undefined;
  const decision = decideOpenRouterManual({ now: final.now, binding: { chatId, branchId, providerProfileId: profile.id, keyRevision,
    model, connection, preference }, route, settings: candidate.settings });
  if (!decision.admissible) return undefined;
  return { candidate, decision, classify: classifyManualReplay(pin ? { kind: "pin", pin } : { kind: "auto" }) };
}
