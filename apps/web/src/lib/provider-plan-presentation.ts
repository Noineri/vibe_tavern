import type { ProviderOAuthStatus } from "@vibe-tavern/api-contracts";
import { PROVIDER_AUTH_KIND, type ProviderPlanBinding } from "@vibe-tavern/domain";
import type { ProviderProfileRecord } from "../api/types.js";
import type { useT } from "../i18n/context.js";

export const CHATGPT_PLAN_USAGE_URL = "https://chatgpt.com/settings/usage";
export const CHATGPT_PLAN_TERMS_URL = "https://openai.com/policies/sign-in-with-chatgpt-terms/";
export const CHATGPT_PLAN_PRIVACY_URL = "https://openai.com/policies/privacy-policy/";

export function providerPlanBindingKey(binding?: ProviderPlanBinding | null): string {
  if (!binding) return "";
  return binding.kind === "local" ? `local:${binding.accountId}` : `helper:${binding.linkId}`;
}

/** A recovery request names the profile AND the source it had when captured. */
export interface ProviderPlanRecoveryTarget {
  profileId: string;
  binding: ProviderPlanBinding;
}

type PlanProfile = Pick<ProviderProfileRecord, "id" | "authorization">;

export function capturePlanRecoveryTarget(profile?: PlanProfile | null): ProviderPlanRecoveryTarget | undefined {
  const auth = profile?.authorization;
  return profile && auth?.authKind === PROVIDER_AUTH_KIND.chatgptPlan
    ? { profileId: profile.id, binding: auth.planBinding }
    : undefined;
}

export function findPlanRecoveryProfile<T extends PlanProfile>(
  profiles: readonly T[], target: ProviderPlanRecoveryTarget,
): T | undefined {
  return profiles.find((profile) => {
    if (profile.id !== target.profileId) return false;
    const current = capturePlanRecoveryTarget(profile);
    return !!current && providerPlanBindingKey(current.binding) === providerPlanBindingKey(target.binding);
  });
}

/** The live overview, not the provider-profile's stored metadata, owns readiness. */
export function resolveProviderPlanSource(status: ProviderOAuthStatus | null, binding?: ProviderPlanBinding | null) {
  if (!status || !binding) return null;
  if (binding.kind === "local") return status.accounts.find(({ accountId }) => accountId === binding.accountId) ?? null;
  if (!status.capabilities.headlessPairing) return null;
  return status.links.find(({ linkId }) => linkId === binding.linkId) ?? null;
}

export function providerPlanReadinessText(
  t: ReturnType<typeof useT>["t"],
  readiness: NonNullable<ReturnType<typeof resolveProviderPlanSource>>["readiness"] | undefined,
): string {
  switch (readiness) {
    case "ready": return t("provider_plan_connected");
    case "needs_sign_in": return t("provider_plan_needs_sign_in");
    case "permission_required": return t("provider_plan_permission_required");
    case "helper_offline": return t("provider_plan_helper_offline");
    case "helper_revoked": return t("provider_plan_helper_revoked");
    default: return t("provider_plan_unavailable");
  }
}
