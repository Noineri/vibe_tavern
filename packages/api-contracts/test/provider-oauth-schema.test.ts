import { describe, expect, test } from "bun:test";
import { CHATGPT_PLAN_ENDPOINT } from "@vibe-tavern/domain";
import {
  clientProviderAuthorizationSchema,
  providerAuthorizationSchema,
  providerOAuthAccountParamsSchema,
  providerOAuthBackgroundConsentSchema,
  providerOAuthEmptyRequestSchema,
  providerOAuthFlowParamsSchema,
  providerOAuthFlowStatusSchema,
  providerOAuthLoginRequestSchema,
  providerOAuthLoginResponseSchema,
  providerOAuthSignOutResponseSchema,
  providerOAuthStatusSchema,
  providerOAuthLaunchPath,
  saveProviderDraftSchema,
  saveProviderWithAuthorizationSchema,
  updateProviderWithAuthorizationSchema,
} from "../src/index.js";

const LEGACY = { name: "OpenAI", providerPreset: "openai", endpoint: CHATGPT_PLAN_ENDPOINT };
const LOCAL = { authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: "reg_1" } } as const;
const HELPER = { authKind: "chatgpt_plan", planBinding: { kind: "helper", linkId: "link_2" } } as const;
const ACCOUNT = {
  accountId: "reg_1", displayLabel: "Account one", email: "owner@example.test",
  readiness: "permission_required", backgroundConsent: false, welcomeAcknowledged: false,
} as const;
const FLOW_ID = "flow_abc";
const START = { flowId: FLOW_ID, launchPath: `/api/providers/oauth/openai/login/${FLOW_ID}/launch`, expiresAt: "2026-12-02T12:00:00.000Z" };

describe("SIWC provider contracts", () => {
  test("keeps legacy save payloads and admits only complete, exact plan bindings when enabled", () => {
    const legacy = { ...LEGACY, apiKey: "synthetic-api-key" };
    expect(saveProviderWithAuthorizationSchema.parse(legacy)).toEqual(legacy);
    expect(saveProviderDraftSchema.safeParse({ ...LEGACY, authorization: LOCAL }).success).toBe(false);
    expect(saveProviderWithAuthorizationSchema.parse({ ...LEGACY, authorization: LOCAL })).toEqual({ ...LEGACY, authorization: LOCAL });
    expect(saveProviderWithAuthorizationSchema.safeParse({ ...legacy, authorization: LOCAL }).success).toBe(false);
    expect(updateProviderWithAuthorizationSchema.parse({ authorization: HELPER })).toEqual({ authorization: HELPER });
    expect(updateProviderWithAuthorizationSchema.parse({ authorization: { authKind: "api_key" } })).toEqual({ authorization: { authKind: "api_key" } });
    for (const authorization of [
      null,
      { authKind: "chatgpt_plan" },
      { authKind: "api_key", planBinding: LOCAL.planBinding },
      { authKind: "chatgpt_plan", planBinding: { kind: "local", linkId: "link_2" } },
      { authKind: "chatgpt_plan", planBinding: { ...LOCAL.planBinding, linkId: "link_2" } },
      { authKind: "chatgpt_plan", planBinding: { ...HELPER.planBinding, linkId: "../other" } },
      { authKind: "chatgpt_plan", planBinding: { ...LOCAL.planBinding, accessToken: "fake" } },
    ]) expect(updateProviderWithAuthorizationSchema.safeParse({ authorization }).success).toBe(false);
    expect(saveProviderWithAuthorizationSchema.safeParse({ ...LEGACY, authorization: LOCAL, refreshToken: "fake" }).success).toBe(false);
    expect(providerAuthorizationSchema.safeParse({ ...LOCAL, providerProfileId: "wrong-layer" }).success).toBe(false);
  });

  test("allows only the VT launch path for the exact flow; OAuth parameters are not client inputs", () => {
    expect(providerOAuthLoginRequestSchema.parse({})).toEqual({});
    expect(providerOAuthLoginRequestSchema.parse({ accountId: "reg_1" })).toEqual({ accountId: "reg_1" });
    for (const key of ["redirectUri", "callbackUrl", "clientId", "state", "scope", "authorizationUrl", "codeVerifier"]) {
      expect(providerOAuthLoginRequestSchema.safeParse({ [key]: "fake" }).success).toBe(false);
    }
    expect(providerOAuthLaunchPath(FLOW_ID)).toBe(START.launchPath);
    expect(providerOAuthLoginResponseSchema.parse(START)).toEqual(START);
    for (const path of ["https://openai.example/authorize", `//vt.test${START.launchPath}`, `${START.launchPath}?code=fake`, providerOAuthLaunchPath("flow_other")]) {
      expect(providerOAuthLoginResponseSchema.safeParse({ ...START, launchPath: path }).success).toBe(false);
    }
    expect(providerOAuthFlowParamsSchema.safeParse({ flowId: "../flow" }).success).toBe(false);
  });

  test("admits only enumerated terminal statuses, not token fields or upstream exception messages", () => {
    expect(providerOAuthFlowStatusSchema.parse({ flowId: FLOW_ID, status: "waiting" })).toEqual({ flowId: FLOW_ID, status: "waiting" });
    expect(providerOAuthFlowStatusSchema.safeParse({ flowId: FLOW_ID, status: "signed_in", account: ACCOUNT }).success).toBe(true);
    expect(providerOAuthFlowStatusSchema.safeParse({ flowId: FLOW_ID, status: "failed", reason: "provider_unavailable" }).success).toBe(true);
    expect(providerOAuthFlowStatusSchema.safeParse({ flowId: FLOW_ID, status: "failed", reason: "raw error or provider body" }).success).toBe(false);
    expect(providerOAuthFlowStatusSchema.safeParse({ flowId: FLOW_ID, status: "signed_in", account: { ...ACCOUNT, idToken: "fake" } }).success).toBe(false);
    expect(providerOAuthFlowStatusSchema.safeParse({ flowId: FLOW_ID, status: "signed_in", account: { ...ACCOUNT, readiness: "needs_sign_in" } }).success).toBe(false);
  });

  test("keeps connection status safe and source-specific, with no registration internals on the wire", () => {
    const status = {
      capabilities: { directSignIn: true, localHelper: true, headlessPairing: false },
      accounts: [ACCOUNT],
      links: [{ linkId: "link_2", displayLabel: "Private VT", readiness: "helper_offline" as const, backgroundConsent: false }],
    };
    expect(providerOAuthStatusSchema.parse(status)).toEqual(status);
    for (const key of ["accessToken", "refreshToken", "id_token", "clientId", "issuer", "subject"]) {
      expect(providerOAuthStatusSchema.safeParse({ ...status, accounts: [{ ...ACCOUNT, [key]: "fake" }] }).success).toBe(false);
    }
    expect(providerOAuthStatusSchema.safeParse({ ...status, links: [{ ...status.links[0], pairingCode: "fake" }] }).success).toBe(false);
    const disconnected = { ...LOCAL, readiness: "needs_sign_in", displayLabel: null, email: null } as const;
    expect(clientProviderAuthorizationSchema.parse(disconnected)).toEqual(disconnected);
    expect(clientProviderAuthorizationSchema.safeParse({ ...disconnected, readiness: "helper_offline" }).success).toBe(false);
    expect(clientProviderAuthorizationSchema.safeParse({ ...disconnected, accessToken: "fake" }).success).toBe(false);
    expect(clientProviderAuthorizationSchema.safeParse({ ...HELPER, readiness: "helper_offline", displayLabel: null, email: "not-for-helper@example.test" }).success).toBe(false);
  });

  test("bounds consent and account operations to a single safe binding or route ID", () => {
    expect(providerOAuthBackgroundConsentSchema.parse({ planBinding: HELPER.planBinding, allowed: false })).toEqual({ planBinding: HELPER.planBinding, allowed: false });
    expect(providerOAuthBackgroundConsentSchema.safeParse({ planBinding: LOCAL.planBinding, allowed: true, applyToAll: true }).success).toBe(false);
    expect(providerOAuthBackgroundConsentSchema.safeParse({ allowed: true }).success).toBe(false);
    expect(providerOAuthAccountParamsSchema.safeParse({ accountId: "reg_1" }).success).toBe(true);
    expect(providerOAuthAccountParamsSchema.safeParse({ accountId: ACCOUNT.email }).success).toBe(false);
    expect(providerOAuthEmptyRequestSchema.parse({})).toEqual({});
    expect(providerOAuthEmptyRequestSchema.safeParse({ refreshToken: "fake" }).success).toBe(false);
    expect(providerOAuthSignOutResponseSchema.parse({ status: "signed_out", revocation: "unconfirmed" })).toEqual({ status: "signed_out", revocation: "unconfirmed" });
    expect(providerOAuthSignOutResponseSchema.safeParse({ status: "signed_out", revocation: "unconfirmed", url: "https://wrong.example/" }).success).toBe(false);
  });
});
