import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ComponentProps } from "react";
import type { OpenRouterEndpointsStatusDto } from "@vibe-tavern/api-contracts";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { DetachedWindowAPI } from "happy-dom";
import type { ProviderProbeResponse } from "@vibe-tavern/domain";
import type { OpenRouterEndpoint, OpenRouterModelRoutesState } from "../../../hooks/use-openrouter-model-routes.js";
import type { ProviderProfileRecord } from "../../../api/types.js";
import { useDomEnv } from "../../../../test/dom-env.js";
import { wireProviderProfile } from "../../../../test/wire-fixtures.js";
import en from "../../../i18n/locales/en.json" with { type: "json" };
import ru from "../../../i18n/locales/ru.json" with { type: "json" };

useDomEnv({ failOnNetwork: true });

const browser = window as typeof window & { happyDOM: DetachedWindowAPI };
const originalUrl = window.location.href;
browser.happyDOM.setURL("http://localhost");

const { act, cleanup, fireEvent, render, waitFor, within } = await import("@testing-library/react");
const { initI18n, i18next } = await import("../../../i18n/i18n.js");
const { LocaleProvider } = await import("../../../i18n/context.js");
const { TooltipProvider } = await import("../../shared/Tooltip.js");
const { Modal } = await import("../../shared/Modal.js");
const { useModalStore } = await import("../../../stores/modal-store.js");
const { useProviderDataStore } = await import("../../../stores/provider-data-store.js");
const {
  OpenRouterRoutePicker,
  formatOpenRouterEndpointLabels,
  formatOpenRouterEndpointPrices,
} = await import("./OpenRouterRoutePicker.js");
const { ProviderModal } = await import("../../modals/ProviderModal.js");

const originalFetch = globalThis.fetch;
const initialProviderData = useProviderDataStore.getState();
const initialModalState = useModalStore.getState();

function makeEndpoint(
  overrides: Partial<OpenRouterEndpoint> & Pick<OpenRouterEndpoint, "tag" | "providerName">,
): OpenRouterEndpoint {
  return {
    serviceTier: null,
    quantization: null,
    pricing: { prompt: "0.000001", completion: "0.000002" },
    ...overrides,
  };
}

function makeRoutesState(over: Partial<OpenRouterModelRoutesState> = {}): OpenRouterModelRoutesState {
  return {
    requestKey: "req-1",
    proxyRevision: "direct",
    eligibility: { eligible: true, modelId: "google/gemini-2.5-pro", context: "saved" },
    catalogStatus: "ready",
    endpoints: [],
    lastSuccessAt: "2026-12-08T12:00:00.000Z",
    error: null,
    pending: false,
    selectedModelId: "google/gemini-2.5-pro",
    preference: undefined,
    routeTag: null,
    isDirty: false,
    pinState: { kind: "auto" },
    refresh: async () => null,
    savePreference: async () => null,
    ...over,
  };
}

function makeOpenRouterProfile(overrides: Partial<ProviderProfileRecord> = {}): ProviderProfileRecord {
  return wireProviderProfile({
    id: "or_1",
    name: "OpenRouter",
    providerPreset: "openrouter",
    endpoint: "https://openrouter.ai/api/v1",
    hasStoredApiKey: true,
    defaultModel: "google/gemini-2.5-pro",
    isActive: true,
    cachedModels: {
      cachedAt: "2026-12-08T12:00:00.000Z",
      models: [
        { id: "google/gemini-2.5-pro", label: "Gemini 2.5 Pro", contextLength: 1_048_576 },
        { id: "anthropic/claude-sonnet-4", label: "Claude Sonnet 4", contextLength: 200_000 },
      ],
    },
    ...overrides,
  });
}

function setViewportWidth(width: number): void {
  browser.happyDOM.setWindowSize({ width, height: 760 });
  window.dispatchEvent(new Event("resize"));
}

async function setTestLocale(locale: "en" | "ru"): Promise<void> {
  initI18n(locale);
  await i18next.changeLanguage(locale);
}

beforeAll(() => {
  initI18n("en");
});

beforeEach(async () => {
  globalThis.fetch = originalFetch;
  useProviderDataStore.setState(initialProviderData, true);
  useModalStore.setState(initialModalState, true);
  setViewportWidth(1280);
  await setTestLocale("en");
});

afterEach(async () => {
  await act(async () => {});
  cleanup();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  useProviderDataStore.setState(initialProviderData, true);
  useModalStore.setState(initialModalState, true);
  setViewportWidth(1280);
  browser.happyDOM.setURL(originalUrl);
  await setTestLocale("en");
});

function keyEchoT(key: keyof typeof en, opts?: Record<string, unknown>): string {
  const template: string = en[key] ?? key;
  if (!opts) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in opts ? String(opts[name]) : match,
  );
}

function getTrigger(view: ReturnType<typeof render>): HTMLButtonElement {
  return view.getByTestId("openrouter-route-trigger") as HTMLButtonElement;
}

describe("OpenRouterRoutePicker formatting helpers", () => {
  test("shows upstream and known tier without noisy tags when unique, and adds quant/region only on collision", () => {
    const hydrogenEndpoints = [
      makeEndpoint({ tag: "google-ai-studio/flex", providerName: "Google AI Studio", serviceTier: "flex" }),
      makeEndpoint({ tag: "google-ai-studio", providerName: "Google AI Studio", serviceTier: null }),
      makeEndpoint({ tag: "google-vertex/global", providerName: "Google", serviceTier: null }),
    ];
    const hydrogenLabels = formatOpenRouterEndpointLabels(hydrogenEndpoints, keyEchoT);
    expect(hydrogenLabels.get("google-ai-studio/flex")).toBe("Google AI Studio · Flex");
    expect(hydrogenLabels.get("google-ai-studio")).toBe("Google AI Studio · Standard");
    expect(hydrogenLabels.get("google-vertex/global")).toBe("Google Vertex · Standard");

    const colliding = [
      makeEndpoint({ tag: "deepinfra/fp8", providerName: "DeepInfra", serviceTier: null, quantization: "fp8" }),
      makeEndpoint({ tag: "deepinfra/bf16", providerName: "DeepInfra", serviceTier: null, quantization: "bf16" }),
      makeEndpoint({ tag: "google-vertex/us-central1", providerName: "Google", serviceTier: null, quantization: null }),
      makeEndpoint({ tag: "google-vertex/europe-west1", providerName: "Google", serviceTier: null, quantization: null }),
      makeEndpoint({ tag: "together/priority", providerName: "Together", serviceTier: "priority", quantization: "fp8" }),
      makeEndpoint({ tag: "together/fast", providerName: "Together", serviceTier: "priority", quantization: "fp8" }),
    ];
    const collidingLabels = formatOpenRouterEndpointLabels(colliding, keyEchoT);
    expect(collidingLabels.get("deepinfra/fp8")).toBe("DeepInfra · Standard · fp8");
    expect(collidingLabels.get("deepinfra/bf16")).toBe("DeepInfra · Standard · bf16");
    expect(collidingLabels.get("google-vertex/us-central1")).toBe("Google Vertex · Standard · us-central1");
    expect(collidingLabels.get("google-vertex/europe-west1")).toBe("Google Vertex · Standard · europe-west1");
    expect(collidingLabels.get("together/priority")).toBe("Together · Priority · priority");
    expect(collidingLabels.get("together/fast")).toBe("Together · Priority · fast");
  });

  test("scales per-token prices losslessly per million, keeps zero as $0, and marks missing prices unavailable", () => {
    expect(
      formatOpenRouterEndpointPrices(
        { prompt: "0.00000075", input_cache_read: "0.0000000375", completion: "0.00000375" },
        keyEchoT,
      ),
    ).toBe("Input $0.75 · Cache read $0.0375 · Output $3.75");

    expect(
      formatOpenRouterEndpointPrices(
        { prompt: "0", input_cache_read: "0", completion: "0" },
        keyEchoT,
      ),
    ).toBe("Input $0 · Cache read $0 · Output $0");

    expect(
      formatOpenRouterEndpointPrices(
        { prompt: "0.000002", completion: "0.00001" },
        keyEchoT,
      ),
    ).toBe("Input $2 · Cache read unavailable · Output $10");

    expect(formatOpenRouterEndpointPrices({}, keyEchoT)).toBe(
      "Input unavailable · Cache read unavailable · Output unavailable",
    );
  });
});

describe("OpenRouterRoutePicker component states and interaction", () => {
  test("renders Auto closed/open details and priced routes (including zero and missing prices)", async () => {
    const selected: Array<string | null> = [];
    const endpoints = [
      makeEndpoint({
        tag: "google-ai-studio/flex",
        providerName: "Google AI Studio",
        serviceTier: "flex",
        pricing: { prompt: "0.00000075", input_cache_read: "0.0000000375", completion: "0.00000375" },
      }),
      makeEndpoint({
        tag: "free-vendor/free",
        providerName: "FreeHost",
        serviceTier: null,
        pricing: { prompt: "0", input_cache_read: "0", completion: "0" },
      }),
      makeEndpoint({
        tag: "partial-vendor",
        providerName: "PartialHost",
        serviceTier: null,
        pricing: { prompt: "0.0000015" },
      }),
    ];

    const routes = makeRoutesState({ endpoints });
    const view = render(
      <LocaleProvider initialLocale="en">
        <Modal open onClose={() => {}}>
          <OpenRouterRoutePicker
            routes={routes}
            onSelectRoute={(tag) => selected.push(tag)}
          />
        </Modal>
      </LocaleProvider>,
    );

    const trigger = getTrigger(view);
    expect(trigger.textContent).toContain(en.openrouter_route_auto);
    expect(trigger.textContent).toContain(en.openrouter_route_auto_detail);
    expect(view.getByTestId("openrouter-route-section").textContent).toContain(en.openrouter_route_hint_auto);

    fireEvent.click(trigger);

    const portal = document.getElementById("modal-portal")!;
    const items = await waitFor(() => {
      const found = Array.from(portal.querySelectorAll<HTMLElement>("[cmdk-item]"));
      expect(found.length).toBe(4);
      return found;
    });

    expect(items[0]!.textContent).toContain(en.openrouter_route_auto);
    expect(items[0]!.textContent).toContain(en.openrouter_route_auto_detail);
    expect(items[1]!.textContent).toContain("Google AI Studio · Flex");
    expect(items[1]!.textContent).toContain("Input $0.75 · Cache read $0.0375 · Output $3.75");
    expect(items[2]!.textContent).toContain("FreeHost · Standard");
    expect(items[2]!.textContent).toContain("Input $0 · Cache read $0 · Output $0");
    expect(items[3]!.textContent).toContain("PartialHost · Standard");
    expect(items[3]!.textContent).toContain("Input $1.5 · Cache read unavailable · Output unavailable");

    fireEvent.click(items[1]!);
    expect(selected).toEqual(["google-ai-studio/flex"]);

    // When re-rendered pinned to Flex, closed field displays label + Flex prices + Flex hint.
    view.rerender(
      <LocaleProvider initialLocale="en">
        <Modal open onClose={() => {}}>
          <OpenRouterRoutePicker
            routes={makeRoutesState({
              endpoints,
              routeTag: "google-ai-studio/flex",
              pinState: {
                kind: "pinned",
                routeTag: "google-ai-studio/flex",
                endpoint: endpoints[0]!,
                lastSuccessAt: "2026-12-08T12:00:00.000Z",
              },
            })}
            onSelectRoute={(tag) => selected.push(tag)}
          />
        </Modal>
      </LocaleProvider>,
    );

    const pinnedTrigger = getTrigger(view);
    expect(pinnedTrigger.textContent).toContain("Google AI Studio · Flex");
    expect(pinnedTrigger.textContent).toContain("Input $0.75 · Cache read $0.0375 · Output $3.75");
    expect(view.getByTestId("openrouter-route-section").textContent).toContain(en.openrouter_route_hint_flex);
  });

  test("a healthy Standard pin shows prices without an extra status announcement", () => {
    const endpoint = makeEndpoint({ tag: "google-ai-studio", providerName: "Google AI Studio" });
    const routes = makeRoutesState({
      endpoints: [endpoint],
      routeTag: endpoint.tag,
      pinState: { kind: "pinned", routeTag: endpoint.tag, endpoint, lastSuccessAt: "2026-12-08T12:00:00.000Z" },
    });
    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterRoutePicker routes={routes} onSelectRoute={() => {}} />
      </LocaleProvider>,
    );
    const trigger = getTrigger(view);
    expect(trigger.textContent).toContain("Google AI Studio · Standard");
    expect(trigger.textContent).toContain("Input $1");
    const descriptions = trigger.getAttribute("aria-describedby")?.split(/\s+/).map((id) => document.getElementById(id)?.textContent);
    expect(descriptions).toEqual([en.openrouter_route_units]);
  });

  test("marks stale quotes as non-live in trigger, open options, and hint, and wires Retry + Use Auto", async () => {
    let refreshCount = 0;
    const selected: Array<string | null> = [];
    const staleEndpoint = makeEndpoint({
      tag: "google-ai-studio",
      providerName: "Google AI Studio",
      serviceTier: null,
      pricing: { prompt: "0.0000015", input_cache_read: "0.000000075", completion: "0.0000075" },
    });

    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterRoutePicker
          routes={makeRoutesState({
            catalogStatus: "stale",
            error: "fetch-failed",
            routeTag: "google-ai-studio",
            endpoints: [staleEndpoint],
            pinState: {
              kind: "stale",
              routeTag: "google-ai-studio",
              error: "fetch-failed",
              endpoint: staleEndpoint,
              lastSuccessAt: "2026-12-08T11:00:00.000Z",
              reason: "unverified-catalog",
            },
            refresh: async () => {
              refreshCount++;
              return null;
            },
          })}
          onSelectRoute={(tag) => selected.push(tag)}
        />
      </LocaleProvider>,
    );

    const trigger = getTrigger(view);
    expect(trigger.textContent).toContain("Google AI Studio · Standard");
    expect(trigger.textContent).toContain("Input $1.5 · Cache read $0.075 · Output $7.5");
    expect(trigger.textContent).toContain(en.openrouter_route_stale_badge);
    expect(view.container.textContent).toContain("cached, not live");

    fireEvent.click(trigger);
    const items = await waitFor(() => Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]")));
    expect(items[1]!.textContent).toContain(en.openrouter_route_stale_badge);

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    fireEvent.click(view.getByRole("button", { name: en.openrouter_route_retry }));
    expect(refreshCount).toBe(1);

    fireEvent.click(view.getByRole("button", { name: en.openrouter_route_use_auto }));
    expect(selected).toEqual([null]);
  });

  test("lists Argon Vertex and AI Studio Standard independently without changing the saved selector", async () => {
    const vertex = makeEndpoint({ tag: "google-vertex/global", providerName: "Google" });
    const studio = makeEndpoint({ tag: "google-ai-studio", providerName: "Google AI Studio" });
    const endpoints = [vertex, studio];
    const saved: (string | null)[] = [];
    const picker = (pinned: boolean) => <LocaleProvider initialLocale="en"><OpenRouterRoutePicker
      routes={makeRoutesState({ endpoints, selectedModelId: "google/gemini-4-argon", ...(pinned ? {
        routeTag: vertex.tag, pinState: { kind: "pinned", routeTag: vertex.tag, endpoint: vertex, lastSuccessAt: "2026-12-08T12:00:00.000Z" },
      } : {}) })} onSelectRoute={(tag) => saved.push(tag)} />
    </LocaleProvider>;
    const view = render(picker(false));
    fireEvent.click(getTrigger(view));
    expect(await view.findByText("Google AI Studio · Standard")).toBeTruthy();
    fireEvent.click(await view.findByText("Google Vertex · Standard"));
    expect(saved).toEqual(["google-vertex/global"]);
    view.unmount();
    expect(getTrigger(render(picker(true))).textContent).toContain("Google Vertex · Standard");
  });

  test("excludes ambiguous/unsupported endpoints from options and flags unavailable saved pins", async () => {
    const selected: Array<string | null> = [];
    const endpoints = [
      makeEndpoint({ tag: "google-vertex", providerName: "Google", serviceTier: null }),
      makeEndpoint({ tag: "google-vertex/global", providerName: "Google", serviceTier: null }),
      makeEndpoint({ tag: "experimental/future", providerName: "Exp", serviceTier: "future" }),
    ];

    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterRoutePicker
          routes={makeRoutesState({
            catalogStatus: "ready",
            endpoints,
            routeTag: "google-vertex",
            pinState: {
              kind: "unavailable",
              routeTag: "google-vertex",
              reason: "ambiguous-selector",
              endpoint: null,
              lastSuccessAt: "2026-12-08T12:00:00.000Z",
            },
          })}
          onSelectRoute={(tag) => selected.push(tag)}
        />
      </LocaleProvider>,
    );

    const trigger = getTrigger(view);
    expect(trigger.textContent).toContain("google-vertex");
    expect(view.container.textContent).toContain("ambiguous in OpenRouter");

    fireEvent.click(trigger);
    const items = await waitFor(() => Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]")));
    const values = items.map((el) => el.getAttribute("data-value"));
    expect(values).toEqual(["__dropdown_select_empty__", "google-vertex/global"]);

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(view.getByRole("button", { name: en.openrouter_route_use_auto }));
    expect(selected).toEqual([null]);
  });

  test("supports keyboard open and selection via ArrowDown and Enter", async () => {
    const selected: Array<string | null> = [];
    const endpoints = [
      makeEndpoint({ tag: "google-ai-studio/flex", providerName: "Google AI Studio", serviceTier: "flex" }),
      makeEndpoint({ tag: "google-ai-studio", providerName: "Google AI Studio", serviceTier: null }),
    ];

    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterRoutePicker
          routes={makeRoutesState({ endpoints })}
          onSelectRoute={(tag) => selected.push(tag)}
        />
      </LocaleProvider>,
    );

    const trigger = getTrigger(view);
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });

    const command = await waitFor(() => {
      const node = document.body.querySelector<HTMLElement>("[cmdk-root]");
      expect(node).not.toBeNull();
      return node!;
    });

    fireEvent.keyDown(command, { key: "ArrowDown" });
    fireEvent.keyDown(command, { key: "Enter" });
    expect(selected).toEqual(["google-ai-studio/flex"]);
  });

  test("filters large route lists using searchText when >8 endpoints exist", async () => {
    const endpoints = Array.from({ length: 10 }, (_, idx) =>
      makeEndpoint({
        tag: `vendor-${idx}/${idx === 7 ? "eu-west" : "global"}`,
        providerName: `Vendor ${idx}`,
        serviceTier: null,
        quantization: idx === 7 ? "fp8" : null,
      }),
    );

    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterRoutePicker
          routes={makeRoutesState({ endpoints })}
          onSelectRoute={() => {}}
        />
      </LocaleProvider>,
    );

    fireEvent.click(getTrigger(view));
    const searchInput = await waitFor(() => {
      const input = document.body.querySelector<HTMLInputElement>("[cmdk-input]");
      expect(input).not.toBeNull();
      return input!;
    });

    fireEvent.change(searchInput, { target: { value: "eu-west" } });
    const filtered = Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]"));
    expect(filtered.map((el) => el.getAttribute("data-value"))).toEqual(["vendor-7/eu-west"]);
  });

  test("handles offline proxy error, empty catalog, and router model ineligibility honestly", () => {
    let retries = 0;
    const selected: Array<string | null> = [];
    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterRoutePicker
          routes={makeRoutesState({
            catalogStatus: "offline",
            error: "proxy-unavailable",
            routeTag: "google-ai-studio",
            pinState: {
              kind: "offline",
              routeTag: "google-ai-studio",
              error: "proxy-unavailable",
              endpoint: null,
            },
            refresh: async () => {
              retries++;
              return null;
            },
          })}
          onSelectRoute={(tag) => selected.push(tag)}
        />
      </LocaleProvider>,
    );

    const offlineSection = view.getByTestId("openrouter-route-section").textContent ?? "";
    expect(offlineSection).toContain(en.openrouter_route_error_proxy);
    expect(offlineSection).toContain("google-ai-studio");
    fireEvent.click(view.getByRole("button", { name: en.openrouter_route_retry }));
    expect(retries).toBe(1);
    fireEvent.click(view.getByRole("button", { name: en.openrouter_route_use_auto }));
    expect(selected).toEqual([null]);

    view.rerender(
      <LocaleProvider initialLocale="en">
        <OpenRouterRoutePicker
          routes={makeRoutesState({
            catalogStatus: "empty",
            routeTag: null,
            pinState: { kind: "auto" },
          })}
          onSelectRoute={(tag) => selected.push(tag)}
        />
      </LocaleProvider>,
    );
    expect(view.getByTestId("openrouter-route-section").textContent).toContain(en.openrouter_route_empty);
    expect(getTrigger(view).disabled).toBe(false);

    view.rerender(
      <LocaleProvider initialLocale="en">
        <OpenRouterRoutePicker
          routes={makeRoutesState({
            eligibility: { eligible: false, reason: "unsupported-model" },
            catalogStatus: "ineligible",
            routeTag: "stale-pin",
            pinState: {
              kind: "unavailable",
              routeTag: "stale-pin",
              reason: "unsupported-model",
              endpoint: null,
              lastSuccessAt: null,
            },
          })}
          onSelectRoute={(tag) => selected.push(tag)}
        />
      </LocaleProvider>,
    );
    expect(getTrigger(view).disabled).toBe(true);
    expect(view.getByTestId("openrouter-route-section").textContent).toContain("stale-pin");
    fireEvent.click(view.getByRole("button", { name: en.openrouter_route_use_auto }));
    expect(selected).toEqual([null, null]);
  });
});

describe("ProviderModal integration, model switching, rollback, and 360px RU mobile layout", () => {
  function setupModalHarness(initialProfile: ProviderProfileRecord) {
    const profileRef = { current: initialProfile };
    useProviderDataStore.getState().setProfiles([initialProfile]);
    const patchCalls: unknown[] = [];
    const endpointRequests: unknown[] = [];
    let failNextRoutePatch = false;

    globalThis.fetch = testFetch(async (input, init) => {
      const request = input instanceof Request ? input : undefined;
      const url = new URL(request?.url ?? String(input), "http://localhost");
      const method = init?.method ?? request?.method ?? "GET";

      if (url.pathname === "/api/providers" && method === "GET") {
        return Response.json([profileRef.current]);
      }
      if (url.pathname.startsWith("/api/tts") || url.pathname.startsWith("/api/stt") || url.pathname.startsWith("/api/image-gen")) {
        return Response.json([]);
      }
      if (url.pathname.includes("/quota")) {
        return Response.json({
          providerProfileId: initialProfile.id,
          kind: "none",
          capabilityId: null,
          capabilityVersion: null,
          pollIntervalMs: null,
          reason: "not_exposed",
        });
      }
      if (url.pathname === "/api/providers/openrouter-endpoints" && method === "POST") {
        const body = JSON.parse(request ? await request.clone().text() : String(init?.body ?? "{}")) as {
          modelId: string;
        };
        endpointRequests.push(body);
        if (body.modelId === "google/gemini-2.5-pro") {
          return Response.json({
            loading: false,
            error: null,
            snapshot: {
              lastSuccessAt: "2026-12-08T12:00:00.000Z",
              catalog: {
                modelId: "google/gemini-2.5-pro",
                endpoints: [
                  makeEndpoint({
                    tag: "google-ai-studio/flex",
                    providerName: "Google AI Studio",
                    serviceTier: "flex",
                    pricing: { prompt: "0.00000075", input_cache_read: "0.0000000375", completion: "0.00000375" },
                  }),
                  makeEndpoint({
                    tag: "google-vertex/global",
                    providerName: "Google",
                    serviceTier: null,
                    pricing: { prompt: "0.0000015", input_cache_read: "0.000000075", completion: "0.0000075" },
                  }),
                ],
              },
            },
          } satisfies OpenRouterEndpointsStatusDto);
        }
        return Response.json({
          loading: false,
          error: null,
          snapshot: {
            lastSuccessAt: "2026-12-08T12:00:00.000Z",
            catalog: {
              modelId: body.modelId,
              endpoints: [
                makeEndpoint({
                  tag: "anthropic",
                  providerName: "Anthropic",
                  serviceTier: null,
                  pricing: { prompt: "0.000003", input_cache_read: "0.0000003", completion: "0.000015" },
                }),
              ],
            },
          },
        } satisfies OpenRouterEndpointsStatusDto);
      }
      if (url.pathname === `/api/providers/${initialProfile.id}` && method === "PATCH") {
        const body = JSON.parse(request ? await request.clone().text() : String(init?.body ?? "{}")) as Record<string, unknown>;
        patchCalls.push(body);
        if (failNextRoutePatch) {
          return Response.json({ error: "Route save rejected" }, { status: 500 });
        }
        const incomingPrefs = body.openRouterModelPreferences as Record<string, Record<string, unknown>> | undefined;
        const mergedPrefs = incomingPrefs
          ? { ...(profileRef.current.openRouterModelPreferences ?? {}), ...incomingPrefs }
          : profileRef.current.openRouterModelPreferences;
        const nextProfile: ProviderProfileRecord = {
          ...profileRef.current,
          ...(typeof body.defaultModel === "string" ? { defaultModel: body.defaultModel } : {}),
          openRouterModelPreferences: mergedPrefs as ProviderProfileRecord["openRouterModelPreferences"],
        };
        profileRef.current = nextProfile;
        return Response.json(nextProfile);
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    });

    const props: ComponentProps<typeof ProviderModal> = {
      providerProfiles: [profileRef.current],
      activeProviderProfileId: initialProfile.id,
      onCreateProfile: async () => null,
      onDuplicateProfile: async () => null,
      onDeleteProfile: async () => {},
      onActivateProfile: async () => {},
      onSaveProfile: async (form) => {
        await Promise.resolve();
        const next: ProviderProfileRecord = {
          ...profileRef.current,
          defaultModel: form.model || null,
          contextBudget: form.contextBudget,
        };
        profileRef.current = next;
        useProviderDataStore.getState().setProfiles([next]);
        return next;
      },
      onTestDraft: async () => ({ success: true }) as ProviderProbeResponse,
      onTestProfile: async () => ({ success: true }) as ProviderProbeResponse,
      onTestChat: async () => ({ success: true }),
      onFetchModels: async () => [],
      onFetchModelsForProfile: async () => [],
      favoriteModelsByProfile: {},
      onToggleFavoriteModel: async () => {},
      onRefreshProfiles: async () => {},
      proxies: [],
      defaultProxyId: null,
      onSetDefaultProxy: async () => {},
    };

    return {
      props,
      patchCalls,
      endpointRequests,
      setFailNextRoutePatch: (v: boolean) => {
        failNextRoutePatch = v;
      },
    };
  }

  function StoreBackedModal({ props, locale }: { props: ComponentProps<typeof ProviderModal>; locale: "en" | "ru" }) {
    const profiles = useProviderDataStore((s) => s.profiles);
    return (
      <LocaleProvider initialLocale={locale}>
        <TooltipProvider>
          <ProviderModal {...props} providerProfiles={profiles} />
        </TooltipProvider>
      </LocaleProvider>
    );
  }

  test("mounts picker right after model selector on OpenRouter chat profiles, preserves per-model routes across model switching, and rolls back failed saves", async () => {
    const initial = makeOpenRouterProfile({
      openRouterModelPreferences: {
        "google/gemini-2.5-pro": { routeTag: "google-ai-studio/flex" },
      },
    });
    const harness = setupModalHarness(initial);
    useModalStore.setState({ isProviderModalOpen: true });

    const view = render(<StoreBackedModal props={harness.props} locale="en" />);

    const trigger = await waitFor(() => getTrigger(view));
    await waitFor(() => expect(trigger.textContent).toContain("Google AI Studio · Flex"));
    expect(trigger.textContent).toContain("Input $0.75 · Cache read $0.0375 · Output $3.75");

    // Picker sits after the model selector ("Selected Model") and before Test Hello ("Test \"Hello\"").
    const testHelloBtn = view.getByRole("button", { name: en.test_hi_btn });
    expect(trigger.compareDocumentPosition(testHelloBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Switch model to Claude Sonnet 4 (no pin yet -> Auto), save a pin, and verify model A's pin stays intact.
    const modelTrigger = view.getByText("Gemini 2.5 Pro").closest("button")!;
    fireEvent.click(modelTrigger);
    const modelOption = await waitFor(() => {
      const row = Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]")).find(
        (el) => el.getAttribute("data-value") === "anthropic/claude-sonnet-4",
      );
      expect(row).toBeDefined();
      return row!;
    });
    fireEvent.click(modelOption);

    await waitFor(() => expect(getTrigger(view).textContent).toContain(en.openrouter_route_auto));
    await waitFor(() =>
      expect(harness.endpointRequests.some((req) => (req as { modelId?: string }).modelId === "anthropic/claude-sonnet-4")).toBe(true),
    );

    fireEvent.click(getTrigger(view));
    const anthropicItem = await waitFor(() => {
      const row = Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]")).find(
        (el) => el.getAttribute("data-value") === "anthropic",
      );
      expect(row).toBeDefined();
      return row!;
    });
    fireEvent.click(anthropicItem);

    await waitFor(() => expect(harness.patchCalls).toHaveLength(1));
    expect(harness.patchCalls[0]).toEqual({
      openRouterModelPreferences: {
        "anthropic/claude-sonnet-4": { routeTag: "anthropic" },
      },
    });
    await waitFor(() => expect(getTrigger(view).textContent).toContain("Anthropic · Standard"));

    // Failed route save rolls back to Anthropic without dirtying modal close guard.
    harness.setFailNextRoutePatch(true);
    fireEvent.click(getTrigger(view));
    const autoItem = await waitFor(() => {
      const row = Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]")).find(
        (el) => el.getAttribute("data-value") === "__dropdown_select_empty__",
      );
      expect(row).toBeDefined();
      return row!;
    });
    fireEvent.click(autoItem);

    await waitFor(() => expect(view.getByTestId("openrouter-route-section").textContent).toContain("Route save rejected"));
    expect(getTrigger(view).textContent).toContain("Anthropic · Standard");

    // Switch back to Gemini 2.5 Pro -> original Flex pin and Flex prices return.
    fireEvent.click(view.getByText("Claude Sonnet 4").closest("button")!);
    const geminiItem = await waitFor(() => {
      const row = Array.from(document.body.querySelectorAll<HTMLElement>("[cmdk-item]")).find(
        (el) => el.getAttribute("data-value") === "google/gemini-2.5-pro",
      );
      expect(row).toBeDefined();
      return row!;
    });
    fireEvent.click(geminiItem);

    await waitFor(() => expect(getTrigger(view).textContent).toContain("Google AI Studio · Flex"));
    expect(getTrigger(view).textContent).toContain("Input $0.75 · Cache read $0.0375 · Output $3.75");

    // Closing must not open unsaved changes dialog after failed/auto-saved route interactions.
    fireEvent.click(view.getByRole("button", { name: en.close }));
    expect(view.queryByText(en.unsaved_changes_title)).toBeNull();
  });

  test("omits route picker and skips lookups for non-OpenRouter or text-completion profiles", async () => {
    const nonOr = makeOpenRouterProfile({
      id: "other_1",
      name: "Custom",
      providerPreset: "openai",
      endpoint: "https://api.example.com/v1",
      defaultModel: "google/gemini-2.5-pro",
    });
    const harness = setupModalHarness(nonOr);
    useModalStore.setState({ isProviderModalOpen: true });

    const view = render(<StoreBackedModal props={harness.props} locale="en" />);
    await waitFor(() => expect(view.getByRole("button", { name: en.test_hi_btn })).toBeTruthy());
    expect(view.queryByTestId("openrouter-route-trigger")).toBeNull();
    expect(harness.endpointRequests).toHaveLength(0);
  });

  test("renders wrapping RU labels and modal overlay cleanly at 360px mobile width", async () => {
    await setTestLocale("ru");
    setViewportWidth(360);

    const initial = makeOpenRouterProfile({
      openRouterModelPreferences: {
        "google/gemini-2.5-pro": { routeTag: "google-ai-studio/flex" },
      },
    });
    const harness = setupModalHarness(initial);
    useModalStore.setState({ isProviderModalOpen: true });

    const view = render(<StoreBackedModal props={harness.props} locale="ru" />);

    // Open profile detail pane on mobile master-detail modal via the drill-down chevron.
    const drillDown = await waitFor(() => view.getByRole("button", { name: ru.master_detail_open }));
    fireEvent.click(drillDown);

    const trigger = await waitFor(() => getTrigger(view));
    await waitFor(() => expect(trigger.textContent).toContain("Google AI Studio · Flex"));

    const section = view.getByTestId("openrouter-route-section");
    expect(section.textContent).toContain(ru.openrouter_route_label);
    expect(section.textContent).toContain(ru.openrouter_route_units);
    expect(trigger.textContent).toContain(ru.openrouter_price_output.replace("{price}", "$3.75"));

    expect(trigger.className).toContain("min-w-0");
    expect(trigger.className).not.toContain("whitespace-nowrap");
    expect(trigger.className).not.toContain("truncate");
    const wrappedSpans = Array.from(trigger.querySelectorAll("span")).filter((el) =>
      el.className.includes("whitespace-normal"),
    );
    expect(wrappedSpans.length).toBeGreaterThanOrEqual(2);
    for (const span of wrappedSpans) {
      expect(span.className).toContain("break-words");
      expect(span.className).not.toContain("text-ellipsis");
      expect(span.className).not.toContain("truncate");
    }

    // Opening route dropdown on mobile stays inside #modal-portal.
    fireEvent.click(trigger);
    const portal = document.getElementById("modal-portal")!;
    const portalList = await waitFor(() => {
      const list = portal.querySelector<HTMLElement>("[cmdk-list]");
      expect(list).not.toBeNull();
      return list!;
    });
    expect(within(portalList).getByText(ru.openrouter_route_auto)).toBeTruthy();
  });
});
