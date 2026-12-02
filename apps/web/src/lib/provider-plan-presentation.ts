import type { ProviderErrorCategory, ProviderOAuthStatus } from "@vibe-tavern/api-contracts";
import { PROVIDER_AUTH_KIND, type ProviderPlanBinding } from "@vibe-tavern/domain";
import type { ProviderProfileRecord } from "../api/types.js";
import type { TFunc } from "../i18n/locale-helpers.js";
import type Resources from "../i18n/resources.js";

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
  t: TFunc,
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

type CopyKey = keyof Resources["en"];
type ConnectionLabel = "provider_plan_sign_in_again" | "provider_plan_enable" | "provider_helper_reconnect";
type RecoveryAction =
  | { kind: "usage"; label: "provider_plan_manage_usage"; href: typeof CHATGPT_PLAN_USAGE_URL }
  | { kind: "connection"; label: ConnectionLabel; target: ProviderPlanRecoveryTarget };

interface PlanRecovery {
  message: CopyKey;
  hint?: CopyKey;
  action?: RecoveryAction;
  canRetry?: boolean;
}

/** Only typed plan failures get subscription-specific copy or actions. An
 * unowned/replayed turn may have no trusted target: never guess a binding. */
export function providerPlanRecovery(category: ProviderErrorCategory, target?: ProviderPlanRecoveryTarget): PlanRecovery | undefined {
  const local = target?.binding.kind === "local" ? target : undefined;
  const helper = target?.binding.kind === "helper" ? target : undefined;
  switch (category) {
    case "plan_usage_limit": return {
      message: "provider_plan_usage_limit", action: { kind: "usage", label: "provider_plan_manage_usage", href: CHATGPT_PLAN_USAGE_URL },
    };
    case "plan_authorization": return {
      message: "provider_plan_needs_sign_in",
      hint: helper ? "provider_plan_recover_on_helper" : undefined,
      action: local && { kind: "connection", label: "provider_plan_sign_in_again", target: local },
    };
    case "plan_consent_required": return {
      message: "provider_plan_permission_required",
      hint: helper ? "provider_plan_recover_on_helper" : undefined,
      action: local && { kind: "connection", label: "provider_plan_enable", target: local },
    };
    case "plan_helper_unavailable": return {
      message: "provider_plan_helper_offline", hint: "provider_plan_headless_hint",
      action: helper && { kind: "connection", label: "provider_helper_reconnect", target: helper },
    };
    case "plan_ineligible": return { message: "provider_plan_ineligible" };
    case "plan_unsupported": return { message: "provider_plan_request_unsupported" };
    case "plan_provider_unavailable": return { message: "provider_plan_provider_unavailable", canRetry: true };
    default: return undefined;
  }
}
