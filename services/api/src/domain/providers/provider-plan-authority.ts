import { providerAuthorizationSchema } from "@vibe-tavern/api-contracts";
import type { ProviderOAuthStore } from "@vibe-tavern/db";
import {
  CHATGPT_PLAN_ENDPOINT, CHATGPT_PLAN_PRESET, COAUTHOR_TRANSPORT, GENERATION_MODE, PROVIDER_AUTH_KIND,
  PROVIDER_PLAN_BINDING_KIND, canUseChatgptPlanAuth, canUseCoauthorResponsesTransport, resolveProviderAuthorization,
  type ProviderPlanBinding, type StoredProviderProfileWithAuthorization,
} from "@vibe-tavern/domain";
import { validation } from "../../shared/errors.js";

export type ProviderPlanMetadata = Pick<ProviderOAuthStore, "getRegistration" | "getLink">;

type ProfileRouteFields = Pick<StoredProviderProfileWithAuthorization,
  "authorization" | "providerPreset" | "coauthorTransport" | "generationMode" | "endpoint" | "apiKey">;

export function samePlanBinding(a: ProviderPlanBinding, b: ProviderPlanBinding): boolean {
  return a.kind === b.kind && (a.kind === PROVIDER_PLAN_BINDING_KIND.local ? a.accountId === b.accountId : a.linkId === b.linkId);
}

export async function maySelectPlanBinding(binding: ProviderPlanBinding, metadata?: ProviderPlanMetadata): Promise<boolean> {
  if (binding.kind === PROVIDER_PLAN_BINDING_KIND.local) {
    const account = await metadata?.getRegistration(binding.accountId);
    return account?.id === binding.accountId && account.signedOutAt === null;
  }
  const link = await metadata?.getLink(binding.linkId);
  return link?.id === binding.linkId && link.revokedAt === null && link.localAccountId === null;
}

/** Validate the effective saved route (including fields omitted from a PATCH). */
export async function resolveProfileRoute(current: ProfileRouteFields | null, input: Partial<ProfileRouteFields>, metadata?: ProviderPlanMetadata) {
  const previous = resolveProviderAuthorization(current?.authorization);
  const parsed = providerAuthorizationSchema.safeParse(input.authorization === undefined ? previous : input.authorization);
  if (!parsed.success) throw validation("Invalid provider authorization.");
  const authorization = parsed.data;
  const plan = authorization.authKind === PROVIDER_AUTH_KIND.chatgptPlan;
  const enteringPlan = plan && previous.authKind !== PROVIDER_AUTH_KIND.chatgptPlan;
  const providerPreset = input.providerPreset ?? current?.providerPreset ?? CHATGPT_PLAN_PRESET;
  const endpoint = input.endpoint ?? (enteringPlan ? CHATGPT_PLAN_ENDPOINT : current?.endpoint ?? "");
  const generationMode = input.generationMode ?? (enteringPlan ? GENERATION_MODE.chat : current?.generationMode ?? GENERATION_MODE.chat);
  const coauthorTransport = input.coauthorTransport ?? (enteringPlan ? COAUTHOR_TRANSPORT.responses : current?.coauthorTransport ?? COAUTHOR_TRANSPORT.chatCompletions);

  if (plan) {
    if (!canUseChatgptPlanAuth(providerPreset) || endpoint !== CHATGPT_PLAN_ENDPOINT
      || generationMode !== GENERATION_MODE.chat || coauthorTransport !== COAUTHOR_TRANSPORT.responses) {
      throw validation("ChatGPT plan authorization requires the OpenAI preset, fixed endpoint, and Responses chat mode.");
    }
    if (input.apiKey != null) throw validation("ChatGPT plan authorization cannot include an API key.");
    // A restored/detached profile can be edited without pretending its source is ready.
    const keepsBinding = previous.authKind === PROVIDER_AUTH_KIND.chatgptPlan && samePlanBinding(previous.planBinding, authorization.planBinding);
    if (!keepsBinding && !(await maySelectPlanBinding(authorization.planBinding, metadata))) {
      throw validation("The selected ChatGPT plan account or helper link is unavailable.");
    }
  } else if (coauthorTransport === COAUTHOR_TRANSPORT.responses && !canUseCoauthorResponsesTransport(providerPreset)) {
    throw validation(`Co-Author Responses transport is available only for OpenAI-compatible provider presets; '${providerPreset}' uses a native transport.`, { providerPreset, coauthorTransport });
  }

  return { authorization, providerPreset, endpoint, generationMode, coauthorTransport };
}

/** Until SO-31 installs the private plan transport, never route plan profiles into key execution. */
export function assertApiKeyTransportAvailable(profile: Pick<StoredProviderProfileWithAuthorization, "authorization">): void {
  if (profile.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan) {
    throw validation("ChatGPT plan execution is not available without an authorized plan transport.", { code: "chatgpt-plan-not-ready" });
  }
}
