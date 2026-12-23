import { expect, test } from "bun:test";
import { GENERATION_MODE, PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import { decideOpenRouterManual, type OpenRouterReplayAdmissionInput } from "../src/domain/chat/openrouter-replay-admission.js";
import { OPENROUTER_ENDPOINTS_REFRESH, type OpenRouterEndpointsRefresh } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";

// Pure unit tests for the manual warm decision alone (owner ruling 2026-12-18): no input bound, no
// allowance, no price read — the catalogue verifies the pin, and the wire must be sendable with one
// token. The catalogue objects are plain branded literals built through the real parser; no doubles.
const now = Date.parse("2026-12-18T12:00:00Z");
const windowMs = 24 * 60 * 60 * 1000;
const model = "google/gemini-4-carbon";
const tag = "google-ai-studio/flex";

function catalogue(pricing: Record<string, string>, observedAt: number, supportedParameters: string[] = ["max_tokens"]): OpenRouterEndpointsRefresh {
  return { [OPENROUTER_ENDPOINTS_REFRESH]: true, loading: false, error: null,
    snapshot: { lastSuccessAt: new Date(observedAt).toISOString(),
      catalog: parseOpenRouterEndpoints({ data: { id: model, endpoints: [{ tag, provider_name: "Google AI Studio", service_tier: "flex",
        supports_implicit_caching: false, supported_parameters: supportedParameters, pricing }] } }) } };
}

const binding = (preference: OpenRouterReplayAdmissionInput["binding"]["preference"] = { routeTag: tag }): OpenRouterReplayAdmissionInput["binding"] => ({
  chatId: "chat", branchId: "branch", providerProfileId: "profile", keyRevision: "rev", model,
  connection: { endpoint: "https://openrouter.ai/api/v1", providerPreset: "openai_compat", generationMode: GENERATION_MODE.chat, authKind: PROVIDER_AUTH_KIND.apiKey },
  preference,
});

const route = (refresh: OpenRouterEndpointsRefresh | undefined, pricesFreshSince = now - windowMs): OpenRouterReplayAdmissionInput["route"] =>
  ({ refresh, pricesFreshSince });

test("admits a priceless endpoint observed inside the window, without an input bound and without an allowance", () => {
  // Prices are absent and the catalogue is hours old — inside the manual warm's local-catalogue window.
  const decision = decideOpenRouterManual({ now, binding: binding(), route: route(catalogue({}, now - 3_600_000)), settings: {} });
  expect(decision).toEqual({ admissible: true, wire: { model, provider: { only: [tag], allow_fallbacks: false }, service_tier: "flex" } });
  expect(decision).not.toHaveProperty("reservationUsd");
  expect(decision).not.toHaveProperty("inputTokensUpperBound");
  // The output estimate leaves admission only as the unsupported-body denial of malformed reasoning
  // settings; the admissible result carries no bound — the manual lane classifies on the answer's
  // shape and the reported counts, never on a local output estimate.
  expect(decision).not.toHaveProperty("outputTokensUpperBound");
});

test("admits Auto with a null wire and no catalogue; a broken binding and a malformed budget still refuse", () => {
  // ORR-109 — a model whose preference carries no tag rides OpenRouter Auto: the decision reads no
  // catalogue and no endpoint (the request names no endpoint, and OpenRouter's own error answers a
  // refusal the way it answers insufficient funds — the owner's ruling of 2026-12-18). Pinned here
  // instead of the old truth this line held before ("a preference without a tag" denied
  // `invalid-preference`).
  expect(decideOpenRouterManual({ now, binding: binding({ routeTag: undefined }), route: undefined, settings: {} }))
    .toEqual({ admissible: true, wire: null });
  expect(decideOpenRouterManual({ now, binding: binding({ routeTag: null }), settings: {} }))
    .toEqual({ admissible: true, wire: null });
  // The checks that survive under Auto: an incomplete binding — no key revision identifies the
  // credential the charge belongs to — and a malformed reasoning budget.
  expect(decideOpenRouterManual({ now, binding: { ...binding({ routeTag: undefined }), keyRevision: "" }, settings: {} }))
    .toEqual({ admissible: false, reason: "unmatched-replay" });
  expect(decideOpenRouterManual({ now, binding: binding({ routeTag: undefined }), settings: { reasoning: "high" } }))
    .toEqual({ admissible: false, reason: "unsupported-body" });
});

test("refuses an unknown tag, an incomplete binding, an unsendable body and an unverified catalogue on a pinned route", () => {
  const verified = catalogue({}, now - 3_600_000);
  // A tag the catalogue does not know cannot be verified as a pin.
  expect(decideOpenRouterManual({ now, binding: binding({ routeTag: "google-vertex/global" }), route: route(verified), settings: {} }))
    .toEqual({ admissible: false, reason: "unverified-route" });
  // Incomplete binding: no key revision identifies the credential the charge belongs to.
  expect(decideOpenRouterManual({ now, binding: { ...binding(), keyRevision: "" }, route: route(verified), settings: {} }))
    .toEqual({ admissible: false, reason: "unmatched-replay" });
  // The wire pins max_tokens: an endpoint without it, or an output that cannot be bounded, is unsendable.
  expect(decideOpenRouterManual({ now, binding: binding(), route: route(catalogue({}, now - 3_600_000, ["reasoning"])), settings: {} }))
    .toEqual({ admissible: false, reason: "unsupported-body" });
  expect(decideOpenRouterManual({ now, binding: binding(), route: route(verified), settings: { reasoning: "high" } }))
    .toEqual({ admissible: false, reason: "unsupported-body" });
  // Unverified catalogue: observed before the window, a failed refresh, or none at all.
  expect(decideOpenRouterManual({ now, binding: binding(), route: route(catalogue({}, now - windowMs - 1)), settings: {} }))
    .toEqual({ admissible: false, reason: "unverified-route" });
  expect(decideOpenRouterManual({ now, binding: binding(),
    route: route({ ...catalogue({}, now - 3_600_000), error: "fetch-failed" }), settings: {} }))
    .toEqual({ admissible: false, reason: "unverified-route" });
  expect(decideOpenRouterManual({ now, binding: binding(), route: route(undefined), settings: {} }))
    .toEqual({ admissible: false, reason: "unverified-route" });
});
