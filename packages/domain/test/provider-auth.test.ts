import { describe, expect, test } from "bun:test";
import {
  CHATGPT_PLAN_ENDPOINT,
  PROVIDER_AUTH_KIND,
  PROVIDER_PLAN_BINDING_KIND,
  SIWC_DIRECT_SCOPE,
  SIWC_SCOPES,
  canUseChatgptPlanAuth,
  isProviderPlanBinding,
  resolveProviderAuthorization,
  type ProviderAuthorization,
} from "../src/index.js";

describe("provider authorization", () => {
  test("unmarked or explicit legacy profiles use the API-key route", () => {
    expect(resolveProviderAuthorization()).toEqual({ authKind: "api_key" });
    expect(resolveProviderAuthorization({ authKind: PROVIDER_AUTH_KIND.apiKey })).toEqual({ authKind: "api_key" });
  });

  test("keeps the explicit local or helper source instead of selecting an account", () => {
    const local: ProviderAuthorization = {
      authKind: PROVIDER_AUTH_KIND.chatgptPlan,
      planBinding: { kind: PROVIDER_PLAN_BINDING_KIND.local, accountId: "account_1" },
    };
    const helper: ProviderAuthorization = {
      authKind: PROVIDER_AUTH_KIND.chatgptPlan,
      planBinding: { kind: PROVIDER_PLAN_BINDING_KIND.helper, linkId: "link_2" },
    };
    expect(resolveProviderAuthorization(local)).toEqual(local);
    expect(resolveProviderAuthorization(helper)).toEqual(helper);
    expect(isProviderPlanBinding(local.planBinding)).toBe(true);
    expect(isProviderPlanBinding(helper.planBinding)).toBe(true);
  });

  test("rejects ambiguous, mismatched, and missing plan sources", () => {
    for (const candidate of [
      undefined,
      null,
      [],
      { kind: "local" },
      { kind: "local", linkId: "link_1" },
      { kind: "helper", accountId: "account_1" },
      { kind: "local", accountId: "account_1", linkId: "link_1" },
      { kind: "helper", linkId: "" },
      { kind: "local", accountId: " space " },
      { kind: "helper", linkId: "a".repeat(129) },
      { kind: "unknown", linkId: "link_1" },
    ]) {
      expect(isProviderPlanBinding(candidate)).toBe(false);
    }
  });

  test("only the exact OpenAI preset may use the plan endpoint and scope set", () => {
    expect(canUseChatgptPlanAuth("openai")).toBe(true);
    for (const disallowed of ["OpenAI", "openai ", "openai_compat", "openrouter", "custom", "", null]) {
      expect(canUseChatgptPlanAuth(disallowed)).toBe(false);
    }
    expect(CHATGPT_PLAN_ENDPOINT).toBe("https://api.openai.com/v1");
    expect(SIWC_DIRECT_SCOPE).toBe("chatgpt.tokens.use.direct");
    expect(SIWC_SCOPES).toEqual([
      "openid", "profile", "email", "offline_access", "resource.invoke", SIWC_DIRECT_SCOPE,
    ]);
  });
});
