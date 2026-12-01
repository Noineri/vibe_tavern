import { isRecord } from "./is-record.js";

export const PROVIDER_AUTH_KIND = {
  apiKey: "api_key",
  chatgptPlan: "chatgpt_plan",
} as const;

export type ProviderAuthKind = typeof PROVIDER_AUTH_KIND[keyof typeof PROVIDER_AUTH_KIND];

export const PROVIDER_PLAN_BINDING_KIND = {
  local: "local",
  helper: "helper",
} as const;

export type ProviderPlanBinding =
  | { readonly kind: typeof PROVIDER_PLAN_BINDING_KIND.local; readonly accountId: string; readonly linkId?: never }
  | { readonly kind: typeof PROVIDER_PLAN_BINDING_KIND.helper; readonly linkId: string; readonly accountId?: never };

export type ProviderAuthorization =
  | { readonly authKind: typeof PROVIDER_AUTH_KIND.apiKey; readonly planBinding?: never }
  | { readonly authKind: typeof PROVIDER_AUTH_KIND.chatgptPlan; readonly planBinding: ProviderPlanBinding };

export const CHATGPT_PLAN_PRESET = "openai";
export const CHATGPT_PLAN_ENDPOINT = "https://api.openai.com/v1";
export const SIWC_DIRECT_SCOPE = "chatgpt.tokens.use.direct";
export const SIWC_SCOPES = [
  "openid", "profile", "email", "offline_access", "resource.invoke", SIWC_DIRECT_SCOPE,
] as const;

export function canUseChatgptPlanAuth(preset: string | null | undefined): boolean {
  return preset === CHATGPT_PLAN_PRESET;
}

export function isProviderPlanBindingId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
}

/** An input must name exactly one source, with the ID belonging to its discriminator. */
export function isProviderPlanBinding(value: unknown): value is ProviderPlanBinding {
  if (!isRecord(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, "kind")) return false;
  if (value.kind === PROVIDER_PLAN_BINDING_KIND.local) {
    return Object.hasOwn(value, "accountId") && isProviderPlanBindingId(value.accountId);
  }
  return value.kind === PROVIDER_PLAN_BINDING_KIND.helper
    && Object.hasOwn(value, "linkId") && isProviderPlanBindingId(value.linkId);
}

/** Absence is reserved for existing/default API-key profiles, not a plan fallback. */
export function resolveProviderAuthorization(authorization?: ProviderAuthorization): ProviderAuthorization {
  return authorization ?? { authKind: PROVIDER_AUTH_KIND.apiKey };
}
