import { resolveProviderAuthorization, type ChatId, type MessageId, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import { prepareOpenRouterManualWarm } from "./openrouter-manual-warm-prepare.js";
import { decideOpenRouterManual, resolvePaidWarmRoute, type OpenRouterReplayAdmissionInput, type OpenRouterWarmAllowance } from "./openrouter-replay-admission.js";
import { classifyReplay } from "./openrouter-warm-replay-schedule.js";

/** Prepare offline, then revalidate authority and spend immediately before admission. */
export async function prepareManualDispatch(input: {
  chatId: ChatId;
  branchId: string;
  messageId: MessageId;
  profile: StoredProviderProfileWithAuthorization;
  chatRuntime: Parameters<typeof prepareOpenRouterManualWarm>[0]["chatRuntime"];
  route: OpenRouterReplayAdmissionInput["route"];
  now: number;
  revalidate(): Promise<{ now: number; allowance: OpenRouterWarmAllowance } | null>;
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
  const candidate = await prepareOpenRouterManualWarm({ chatId, messageId: input.messageId, profile, wire: pin.wire, endpoint: pin.endpoint, chatRuntime: input.chatRuntime });
  if (!candidate) return undefined;
  const final = await input.revalidate();
  if (!final) return undefined;
  // Every UTF-8 byte is conservatively budgeted as one token, with per-message framing overhead.
  const messages: unknown = JSON.parse(candidate.messagesBytes);
  if (!Array.isArray(messages)) return undefined;
  const inputTokensUpperBound = Buffer.byteLength(candidate.messagesBytes, "utf8") + 64 * (messages.length + 1);
  const decision = decideOpenRouterManual({ now: final.now, binding: { chatId, branchId, providerProfileId: profile.id, keyRevision,
    model, connection, preference }, route, settings: candidate.settings, inputTokensUpperBound, allowance: final.allowance });
  if (!decision.admissible) return undefined;
  return { candidate, decision, classify: classifyReplay(decision, pin) };
}
