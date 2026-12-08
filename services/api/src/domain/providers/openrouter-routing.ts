import { GENERATION_MODE, PROVIDER_AUTH_KIND, PROVIDER_TYPE, normalizeProviderType } from "@vibe-tavern/domain";
import { OPENROUTER_ENDPOINTS_REFRESH, type OpenRouterEndpointsStatus } from "./openrouter-endpoints-mirror.js";
import { isOpenRouterEndpoint, normalizeOpenAiCompatibleBaseUrl, tryParseUrl } from "./provider-transport.js";

export type OpenRouterRoutingResult =
  | { kind: "auto" }
  | { kind: "pin"; wire: { model: string; provider: { only: [string]; allow_fallbacks: false }; service_tier: "default" | "flex" | "priority" | "ultrafast" } }
  | { kind: "unavailable"; reason: "unsupported-connection" | "unverified-catalog" | "unsupported-model" | "unknown-tag" | "unsupported-tier" | "ambiguous-selector"; action: "refresh-reselect-or-auto" };

/**
 * For a pin, pass the result of a current, proxy-aware mirror refresh for the
 * actual model, not getStatus or a hydrated last-good snapshot. Failed refreshes
 * retain rows but cannot authorize a pin. Auto requires no refresh. This policy
 * performs no I/O; the caller owns refresh timing and the existing proxy policy.
 */
export interface OpenRouterRoutingInput {
  model: string;
  tag?: string;
  connection?: { endpoint: string; providerPreset: string; generationMode: string; authKind: string };
  refresh?: OpenRouterEndpointsStatus;
}

const unavailable = (reason: Extract<OpenRouterRoutingResult, { kind: "unavailable" }>["reason"]): OpenRouterRoutingResult =>
  ({ kind: "unavailable", reason, action: "refresh-reselect-or-auto" });

function supportedConnection(connection: OpenRouterRoutingInput["connection"]): boolean {
  if (!connection) return false;
  const url = tryParseUrl(normalizeOpenAiCompatibleBaseUrl(connection.endpoint));
  return isOpenRouterEndpoint(connection.endpoint) && !!url && url.protocol === "https:" && url.hostname === "openrouter.ai"
    && !url.port && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/api/v1"
    && normalizeProviderType(connection.providerPreset) === PROVIDER_TYPE.openaiCompat
    && connection.generationMode === GENERATION_MODE.chat && connection.authKind === PROVIDER_AUTH_KIND.apiKey;
}

export function resolveOpenRouterRouting(input: OpenRouterRoutingInput): OpenRouterRoutingResult {
  if (input.tag === undefined) return { kind: "auto" };
  if (!supportedConnection(input.connection)) return unavailable("unsupported-connection");
  // :free is a concrete catalogue variant; other modifiers need separate proof.
  if (!/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(?::free)?$/.test(input.model)) return unavailable("unsupported-model");
  if (input.model === "openrouter/auto" || input.model === "openrouter/free" || input.model === "openrouter/auto:free" || input.model === "openrouter/free:free") return unavailable("unsupported-model");
  if (!input.refresh || !(OPENROUTER_ENDPOINTS_REFRESH in input.refresh) || input.refresh[OPENROUTER_ENDPOINTS_REFRESH] !== true || input.refresh.loading || input.refresh.error || !input.refresh.snapshot || input.refresh.snapshot.catalog.modelId !== input.model) return unavailable("unverified-catalog");
  const rows = input.refresh.snapshot.catalog.endpoints;
  const exact = rows.filter((row) => row.tag === input.tag);
  if (exact.length === 0) return unavailable("unknown-tag");
  if (exact.length !== 1) return unavailable("ambiguous-selector");
  const selected = exact[0];
  if (!selected || !/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/.test(selected.tag)) return unavailable("unknown-tag");
  const tier = selected.serviceTier;
  const suffix = selected.tag.split("/").at(-1);
  if (tier !== null && tier !== "flex" && tier !== "priority" && tier !== "ultrafast") return unavailable("unsupported-tier");
  if (tier !== null && !selected.tag.includes("/")
    || tier === "flex" && suffix !== "flex" || tier === "ultrafast" && suffix !== "ultrafast"
    || tier === "priority" && !["priority", "fast", "turbo", "highspeed", "prime"].includes(suffix ?? "")
    || tier === null && selected.tag.includes("/") && ["flex", "priority", "fast", "ultrafast", "turbo", "highspeed", "prime"].includes(suffix ?? "")) return unavailable("unsupported-tier");
  // Fast and priority are documented interchangeable selector suffixes. Never
  // rewrite the wire tag; compare both spellings and all their descendants.
  const selectors = [selected.tag];
  if (tier === "priority" && (suffix === "fast" || suffix === "priority")) {
    selectors.push(`${selected.tag.slice(0, -suffix.length)}${suffix === "fast" ? "priority" : "fast"}`);
  }
  const matches = rows.filter((row) => selectors.some((selector) => row.tag === selector || row.tag.startsWith(`${selector}/`)));
  if (matches.some((row) => {
    if (row === selected) return false;
    if (tier !== null) return true;
    const ending = row.tag.split("/").at(-1);
    // Only documented, noncontradictory non-default tiers can be excluded by default.
    return !(row.serviceTier === "flex" && ending === "flex"
      || row.serviceTier === "ultrafast" && ending === "ultrafast"
      || row.serviceTier === "priority" && ["priority", "fast", "turbo", "highspeed", "prime"].includes(ending ?? ""));
  })) return unavailable("ambiguous-selector");
  return { kind: "pin", wire: { model: input.model, provider: { only: [selected.tag], allow_fallbacks: false }, service_tier: tier === null ? "default" : tier } };
}
