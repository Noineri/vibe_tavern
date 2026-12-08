import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";
import { resolveOpenRouterRouting, type OpenRouterRoutingInput } from "../src/domain/providers/openrouter-routing.js";

const model = "openrouter/hydrogen";
const row = (tag: string, tier?: string | null) => ({ tag, provider_name: "Google", pricing: {}, ...(tier !== undefined ? { service_tier: tier } : {}) });
const catalog = (rows = [row("google-ai-studio/flex", "flex"), row("google-ai-studio", null), row("google-vertex/global", null)]) =>
  parseOpenRouterEndpoints({ data: { id: model, endpoints: rows } });
const roots: string[] = [];
let fresh: Awaited<ReturnType<OpenRouterEndpointsMirror["refresh"]>>;
beforeAll(async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-routing-")); roots.push(root);
  const mirror = new OpenRouterEndpointsMirror(root);
  fresh = await mirror.refresh(model, async () => ({ data: { id: model, endpoints: [row("google-ai-studio/flex", "flex"), row("google-ai-studio", null), row("google-vertex/global", null)] } }));
});
const input = (tag: string): OpenRouterRoutingInput => ({
  model, tag,
  connection: { endpoint: "https://openrouter.ai/api/v1", providerPreset: "openai_compat", generationMode: "chat", authKind: "api_key" },
  refresh: { ...fresh, snapshot: { lastSuccessAt: fresh.snapshot!.lastSuccessAt, catalog: catalog() } },
});

test("Auto needs neither discovery nor a supported connection", () => {
  expect(resolveOpenRouterRouting({ model: "anything" })).toEqual({ kind: "auto" });
});

test("Hydrogen exact Standard, Flex, and region pins use one original model and explicit tier", () => {
  for (const [tag, tier] of [["google-ai-studio", "default"], ["google-ai-studio/flex", "flex"], ["google-vertex/global", "default"]] as const) {
    expect(resolveOpenRouterRouting(input(tag))).toEqual({ kind: "pin", wire: { model, provider: { only: [tag], allow_fallbacks: false }, service_tier: tier } });
  }
});

test("documented priority and fast selectors preserve the exact catalogue tag", () => {
  for (const tag of ["openai/priority", "openai/fast", "deepinfra/turbo"]) {
    const request = input(tag); request.model = "openai/gpt-6-astra";
    request.refresh!.snapshot!.catalog = { modelId: request.model, endpoints: catalog([row(tag, "priority")]).endpoints };
    expect(resolveOpenRouterRouting(request)).toEqual({ kind: "pin", wire: { model: request.model, provider: { only: [tag], allow_fallbacks: false }, service_tier: "priority" } });
  }
});

test("documented ultrafast selector uses explicit tier without changing tag", () => {
  const request = input("openai/ultrafast"); request.model = "openai/gpt-6-astra";
  request.refresh!.snapshot!.catalog = { modelId: request.model, endpoints: catalog([row("openai/ultrafast", "ultrafast")]).endpoints };
  expect(resolveOpenRouterRouting(request)).toEqual({ kind: "pin", wire: { model: request.model, provider: { only: ["openai/ultrafast"], allow_fallbacks: false }, service_tier: "ultrafast" } });
});

test("priority fast alias and prefix collisions are unavailable", () => {
  for (const other of ["openai/fast", "openai/fast/region", "openai/priority/region"]) {
    const request = input("openai/priority"); request.refresh!.snapshot!.catalog = catalog([row("openai/priority", "priority"), row(other, "priority")]);
    expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "unavailable", reason: "ambiguous-selector" });
  }
});

test("a concrete free variant is preserved only with matching current evidence", () => {
  const request = input("google-ai-studio"); request.model = "example/model:free"; request.refresh!.snapshot!.catalog.modelId = request.model;
  expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "pin", wire: { model: "example/model:free", service_tier: "default" } });
  request.refresh!.snapshot!.catalog.modelId = "example/model";
  expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "unavailable", reason: "unverified-catalog" });
});

test("prefix variants and duplicate rows cannot masquerade as an exact route", () => {
  const cases = [
    [row("google-vertex", null), row("google-vertex/global", null)],
    [row("google-vertex", null), row("google-vertex/global")],
    [row("google-vertex", null), row("google-vertex/global", "future")],
    [row("google-vertex", null), row("google-vertex", null)],
  ];
  for (const rows of cases) {
    const request = input("google-vertex");
    request.refresh!.snapshot!.catalog = catalog(rows);
    expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "unavailable", reason: "ambiguous-selector" });
  }
});

test("distinct Sonnet variants remain usable without rewriting names", () => {
  const tags = ["anthropic", "claude-on-aws", "amazon-bedrock/global", "azure/global", "google-vertex/global"];
  for (const tag of tags) {
    const request = input(tag);
    request.model = "anthropic/claude-sonnet-5";
    request.refresh!.snapshot!.catalog = { modelId: request.model, endpoints: catalog(tags.map((t) => row(t, null))).endpoints };
    expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "pin", wire: { model: request.model, provider: { only: [tag] }, service_tier: "default" } });
  }
});

test("missing, stale, mismatched and untrusted evidence never authorizes a pin", () => {
  const missing = input("google-ai-studio"); delete missing.refresh;
  const stale = input("google-ai-studio"); stale.refresh = undefined;
  const mismatch = input("google-ai-studio"); mismatch.refresh!.snapshot!.catalog.modelId = "other/model";
  for (const request of [missing, stale, mismatch]) expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "unavailable", reason: "unverified-catalog", action: "refresh-reselect-or-auto" });
  expect(resolveOpenRouterRouting(input("removed"))).toMatchObject({ kind: "unavailable", reason: "unknown-tag" });
});

test("unknown tier, missing tier, aliases and model variants fail closed", () => {
  for (const tier of [undefined, "", "future", "priority"]) {
    const request = input("google-ai-studio"); request.refresh!.snapshot!.catalog = catalog([row("google-ai-studio", tier)]);
    expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "unavailable", reason: "unsupported-tier" });
  }
  const noSuffix = input("google-ai-studio"); noSuffix.refresh!.snapshot!.catalog = catalog([row("google-ai-studio", "flex")]);
  expect(resolveOpenRouterRouting(noSuffix)).toMatchObject({ kind: "unavailable", reason: "unsupported-tier" });
  for (const alias of ["openrouter/auto", "openrouter/free", "openrouter/auto:free"]) {
    const request = input("google-ai-studio"); request.model = alias; request.refresh!.snapshot!.catalog.modelId = alias;
    expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "unavailable", reason: "unsupported-model" });
  }
  for (const modifier of [":floor", ":nitro", ":unknown"]) {
    const variant = input("google-ai-studio"); variant.model += modifier;
    expect(resolveOpenRouterRouting(variant)).toMatchObject({ kind: "unavailable", reason: "unsupported-model" });
  }
});

test("official chat and key transport gate is stricter than attribution", () => {
  for (const endpoint of ["http://openrouter.ai/api/v1", "https://sub.openrouter.ai/api/v1", "https://openrouter.ai/other", "https://openrouter.ai/api/v1?x=1"]) {
    const request = input("google-ai-studio"); request.connection!.endpoint = endpoint;
    expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "unavailable", reason: "unsupported-connection" });
  }
  for (const change of [{ providerPreset: "anthropic" }, { generationMode: "completion" }, { authKind: "oauth" }]) {
    const request = input("google-ai-studio"); request.connection = { ...request.connection!, ...change };
    expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "unavailable", reason: "unsupported-connection" });
  }
});

afterAll(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });

test("a keyless mirror refresh authorizes its exact parsed route; failures retain but do not authorize rows", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-routing-")); roots.push(root);
  const mirror = new OpenRouterEndpointsMirror(root);
  const request = input("google-ai-studio/flex");
  const payload = { data: { id: model, endpoints: [
    { tag: "google-ai-studio/flex", provider_name: "Google AI Studio", service_tier: "flex", pricing: { prompt: "0.00000075", completion: "0.00000375", input_cache_read: "0.0000000375" } },
    { tag: "google-ai-studio", provider_name: "Google AI Studio", service_tier: null, pricing: { prompt: "0.000001" } },
  ] } };
  request.refresh = await mirror.refresh(model, async () => payload);
  expect(resolveOpenRouterRouting(request)).toEqual({ kind: "pin", wire: { model, provider: { only: ["google-ai-studio/flex"], allow_fallbacks: false }, service_tier: "flex" } });
  request.refresh = await mirror.getStatus(model);
  expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "unavailable", reason: "unverified-catalog" });
  request.refresh = await mirror.refresh(model, async () => { throw new Error("offline"); });
  expect(request.refresh.snapshot).not.toBeNull();
  expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "unavailable", reason: "unverified-catalog" });
  request.refresh = await mirror.refresh(model, async () => ({ data: { ...payload.data, endpoints: [...payload.data.endpoints, payload.data.endpoints[0]] } }));
  expect(resolveOpenRouterRouting(request)).toMatchObject({ kind: "unavailable", reason: "ambiguous-selector" });
});
