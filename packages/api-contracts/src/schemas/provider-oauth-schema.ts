import { PROVIDER_AUTH_KIND, PROVIDER_PLAN_BINDING_KIND, isProviderPlanBindingId, type ProviderAuthorization } from "@vibe-tavern/domain";
import { z } from "zod";
import { canonicalUtcInstantSchema } from "./provider-quota-schema.js";

const opaqueIdSchema = z.string().refine(isProviderPlanBindingId, "Expected an opaque VT identifier");
const apiKeyAuthorizationSchema = z.strictObject({ authKind: z.literal(PROVIDER_AUTH_KIND.apiKey) });
const localBindingSchema = z.strictObject({ kind: z.literal(PROVIDER_PLAN_BINDING_KIND.local), accountId: opaqueIdSchema });
const helperBindingSchema = z.strictObject({ kind: z.literal(PROVIDER_PLAN_BINDING_KIND.helper), linkId: opaqueIdSchema });

export const providerPlanBindingSchema = z.discriminatedUnion("kind", [localBindingSchema, helperBindingSchema]);
export const providerAuthorizationSchema = z.discriminatedUnion("authKind", [
  apiKeyAuthorizationSchema,
  z.strictObject({ authKind: z.literal(PROVIDER_AUTH_KIND.chatgptPlan), planBinding: providerPlanBindingSchema }),
]) satisfies z.ZodType<ProviderAuthorization>;

const labelSchema = z.string().min(1).max(256);
const emailSchema = z.string().min(1).max(320).nullable();
const signedInReadinessSchema = z.enum(["permission_required", "ready"]);
const localReadinessSchema = z.enum(["needs_sign_in", ...signedInReadinessSchema.options]);
const helperReadinessSchema = z.enum(["helper_offline", "helper_revoked", "ready"]);

/** The stored registration and connection lease are never serialized as a profile. */
export const clientProviderAuthorizationSchema = z.union([
  apiKeyAuthorizationSchema,
  z.strictObject({
    authKind: z.literal(PROVIDER_AUTH_KIND.chatgptPlan),
    planBinding: localBindingSchema,
    readiness: localReadinessSchema,
    displayLabel: labelSchema.nullable(),
    email: emailSchema,
  }),
  z.strictObject({
    authKind: z.literal(PROVIDER_AUTH_KIND.chatgptPlan),
    planBinding: helperBindingSchema,
    readiness: helperReadinessSchema,
    displayLabel: labelSchema.nullable(),
  }),
]);

const accountSummarySchema = z.strictObject({
  accountId: opaqueIdSchema,
  displayLabel: labelSchema,
  email: emailSchema,
  readiness: localReadinessSchema,
  backgroundConsent: z.boolean(),
  welcomeAcknowledged: z.boolean(),
});

const linkSummarySchema = z.strictObject({
  linkId: opaqueIdSchema,
  displayLabel: labelSchema,
  readiness: helperReadinessSchema,
  backgroundConsent: z.boolean(),
});

export const providerOAuthStatusSchema = z.strictObject({
  capabilities: z.strictObject({ directSignIn: z.boolean(), localHelper: z.boolean(), headlessPairing: z.boolean() }),
  /** Browser admission is projected by the HTTP route, not by the runtime adapter. */
  localAdmin: z.boolean().optional(),
  accounts: z.array(accountSummarySchema.extend({
    signOutImpact: z.strictObject({ profiles: z.number().int().nonnegative(), links: z.number().int().nonnegative() }).optional(),
  })),
  links: z.array(linkSummarySchema),
});

export const providerOAuthLoginRequestSchema = z.strictObject({ accountId: opaqueIdSchema.optional() });
export const providerOAuthFlowParamsSchema = z.strictObject({ flowId: opaqueIdSchema });
export const providerOAuthAccountParamsSchema = z.strictObject({ accountId: opaqueIdSchema });
export const providerOAuthEmptyRequestSchema = z.strictObject({});

export function providerOAuthLaunchPath(flowId: string): string {
  if (!isProviderPlanBindingId(flowId)) throw new Error("Invalid provider OAuth flow ID");
  return `/api/providers/oauth/openai/login/${flowId}/launch`;
}

export const providerOAuthLoginResponseSchema = providerOAuthFlowParamsSchema.extend({
  launchPath: z.string(),
  expiresAt: canonicalUtcInstantSchema,
}).refine(({ flowId, launchPath }) => isProviderPlanBindingId(flowId) && launchPath === providerOAuthLaunchPath(flowId), {
  path: ["launchPath"], message: "Expected the local launch path for this flow",
});

// A failed attempt returns only a fixed, actionable reason, not a provider body.
const flowFailureSchema = z.enum(["browser_unavailable", "provider_unavailable", "invalid_callback", "invalid_identity", "account_mismatch", "vault_unavailable"]);
export const providerOAuthFlowStatusSchema = z.discriminatedUnion("status", [
  providerOAuthFlowParamsSchema.extend({ status: z.enum(["waiting", "cancelled", "declined", "expired"]) }),
  providerOAuthFlowParamsSchema.extend({ status: z.literal("signed_in"), account: accountSummarySchema.extend({ readiness: signedInReadinessSchema }) }),
  providerOAuthFlowParamsSchema.extend({ status: z.literal("failed"), reason: flowFailureSchema }),
]);

export const providerOAuthSignOutResponseSchema = z.strictObject({
  status: z.literal("signed_out"), revocation: z.enum(["confirmed", "unconfirmed"]),
});
export const providerOAuthWelcomeResponseSchema = z.strictObject({ acknowledged: z.literal(true) });
export const providerOAuthBackgroundConsentSchema = z.strictObject({ planBinding: providerPlanBindingSchema, allowed: z.boolean() });

export type ClientProviderAuthorization = z.infer<typeof clientProviderAuthorizationSchema>;
export type ProviderOAuthStatus = z.infer<typeof providerOAuthStatusSchema>;
export type ProviderOAuthAccountSummary = z.infer<typeof accountSummarySchema>;
export type ProviderOAuthLinkSummary = z.infer<typeof linkSummarySchema>;
export type ProviderOAuthLoginRequest = z.infer<typeof providerOAuthLoginRequestSchema>;
export type ProviderOAuthLoginResponse = z.infer<typeof providerOAuthLoginResponseSchema>;
export type ProviderOAuthFlowStatus = z.infer<typeof providerOAuthFlowStatusSchema>;
export type ProviderOAuthSignOutResponse = z.infer<typeof providerOAuthSignOutResponseSchema>;
export type ProviderOAuthWelcomeResponse = z.infer<typeof providerOAuthWelcomeResponseSchema>;
export type ProviderOAuthBackgroundConsent = z.infer<typeof providerOAuthBackgroundConsentSchema>;
