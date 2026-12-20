/**
 * OpenRouterCacheSection — the provider-form prompt-cache disclosure (ORR-53).
 *
 * The pins that matter: the disclosure sits after the route picker and renders
 * ONLY server-derived facts (each endpoint's `cachePolicy` rides the lookup
 * response — the form never re-derives policy). An explicit Claude route offers
 * 5m + 1h with the 1h tab gated by the route facts; an explicit Gemini route
 * offers 5m only; a non-explicit (auto/observational/unknown) route replaces
 * the whole policy block with the muted unknown paragraph and never a magic
 * TTL. Toggles project narrow dirty patches through the same seam the route
 * picker uses (route → cache → warning saved per model, never a bulk rewrite).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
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

const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { initI18n, i18next } = await import("../../../i18n/i18n.js");
const { LocaleProvider } = await import("../../../i18n/context.js");
const { TooltipProvider } = await import("../../shared/Tooltip.js");
const { useModalStore } = await import("../../../stores/modal-store.js");
const { useProviderDataStore } = await import("../../../stores/provider-data-store.js");
const { OpenRouterCacheSection } = await import("./OpenRouterCacheSection.js");
const { ProviderModal } = await import("../../modals/ProviderModal.js");

const originalFetch = globalThis.fetch;
const initialProviderData = useProviderDataStore.getState();
const initialModalState = useModalStore.getState();

type CacheRoutes = ComponentProps<typeof OpenRouterCacheSection>["routes"];

function claudeEndpoint(): OpenRouterEndpoint {
  return {
    tag: "anthropic",
    providerName: "Anthropic",
    serviceTier: null,
    quantization: null,
    pricing: {
      prompt: "0.000003",
      completion: "0.000015",
      input_cache_read: "0.0000003",
      input_cache_write: "0.00000375",
      input_cache_write_1h: "0.000006",
    },
    supportsImplicitCaching: false,
    cachePolicy: {
      kind: "explicit",
      provider: "claude",
      mode: "request-level",
      ttls: ["5m", "1h"],
      sliding: true,
      cacheReadPrice: "0.0000003",
      writePrice5m: "0.00000375",
      writePrice1h: "0.000006",
    },
  };
}

function geminiEndpoint(): OpenRouterEndpoint {
  return {
    tag: "google-ai-studio",
    providerName: "Google AI Studio",
    serviceTier: null,
    quantization: null,
    pricing: {
      prompt: "0.0000015",
      completion: "0.0000075",
      input_cache_read: "0.000000075",
      input_cache_write: "0.000001875",
    },
    supportsImplicitCaching: false,
    cachePolicy: {
      kind: "explicit",
      provider: "gemini",
      mode: "block-before-final-user",
      ttls: ["5m"],
      sliding: false,
      cacheReadPrice: "0.000000075",
      writePrice5m: "0.000001875",
    },
  };
}

function makeCacheRoutes(over: Partial<CacheRoutes> = {}): CacheRoutes {
  const endpoint = claudeEndpoint();
  return {
    endpoints: [endpoint],
    routeTag: "anthropic",
    preference: { routeTag: "anthropic", cache: { enabled: true, ttl: "5m" } },
    pinState: {
      kind: "pinned",
      routeTag: "anthropic",
      endpoint,
      lastSuccessAt: "2026-12-08T12:00:00.000Z",
    },
    ...over,
  };
}

function openDisclosure(view: ReturnType<typeof render>, title: string): void {
  fireEvent.click(view.getByText(title));
}

beforeAll(() => {
  initI18n("en");
});

beforeEach(async () => {
  globalThis.fetch = originalFetch;
  useProviderDataStore.setState(initialProviderData, true);
  useModalStore.setState(initialModalState, true);
  await i18next.changeLanguage("en");
});

afterEach(async () => {
  await act(async () => {});
  cleanup();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  useProviderDataStore.setState(initialProviderData, true);
  useModalStore.setState(initialModalState, true);
  browser.happyDOM.setURL(originalUrl);
  await i18next.changeLanguage("en");
});

describe("OpenRouterCacheSection explicit policies", () => {
  test("Claude route offers 5m + 1h, shows the 5m write price, and projects TTL + toggle patches", () => {
    const patches: unknown[] = [];
    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterCacheSection
          routes={makeCacheRoutes()}
          onSaveCache={(patch) => { patches.push(patch); }}
        />
      </LocaleProvider>,
    );
    openDisclosure(view, en.openrouter_cache_title);

    const section = view.getByTestId("openrouter-cache-section");
    expect(section.textContent).toContain(en.openrouter_cache_enabled);
    expect(section.textContent).toContain(en.openrouter_cache_enabled_hint);
    expect(section.textContent).toContain(en.openrouter_cache_ttl_label);

    // Both TTL tabs render; the 1h tab exists only because the route facts offer it.
    expect(view.getByRole("radio", { name: en.openrouter_cache_ttl_5m })).toBeTruthy();
    expect(view.getByRole("radio", { name: en.openrouter_cache_ttl_1h })).toBeTruthy();

    // $0.00000375/token → $3.75 per 1M via the shared per-million + charge helpers.
    expect(view.getByTestId("openrouter-cache-write-price").textContent).toContain(
      en.openrouter_cache_write_price.replace("{price}", "$3.75"),
    );

    fireEvent.click(view.getByRole("radio", { name: en.openrouter_cache_ttl_1h }));
    expect(patches).toEqual([{ cache: { enabled: true, ttl: "1h" } }]);

    fireEvent.click(view.getByRole("switch", { name: en.openrouter_cache_enabled }));
    expect(patches).toEqual([
      { cache: { enabled: true, ttl: "1h" } },
      { cache: { enabled: false, ttl: "5m" } },
    ]);

    fireEvent.click(view.getByRole("switch", { name: en.openrouter_cache_notify }));
    expect(patches).toEqual([
      { cache: { enabled: true, ttl: "1h" } },
      { cache: { enabled: false, ttl: "5m" } },
      { expiryWarningEnabled: true },
    ]);
  });

  test("Gemini route offers 5m only — no 1h tab, never a magic TTL", () => {
    const endpoint = geminiEndpoint();
    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterCacheSection
          routes={makeCacheRoutes({
            endpoints: [endpoint],
            routeTag: "google-ai-studio",
            preference: { routeTag: "google-ai-studio", cache: { enabled: true, ttl: "5m" } },
            pinState: {
              kind: "pinned",
              routeTag: "google-ai-studio",
              endpoint,
              lastSuccessAt: "2026-12-08T12:00:00.000Z",
            },
          })}
          onSaveCache={() => {}}
        />
      </LocaleProvider>,
    );
    openDisclosure(view, en.openrouter_cache_title);

    expect(view.getByText(en.openrouter_cache_ttl_5m)).toBeTruthy();
    expect(view.queryByRole("radiogroup")).toBeNull();
    expect(view.queryByText(en.openrouter_cache_ttl_1h)).toBeNull();
    expect(view.getByTestId("openrouter-cache-write-price").textContent).toContain("$1.875");
  });

  test("disabled cache hides the TTL and price; enabled cache labels an unknown write price", () => {
    const endpoint = claudeEndpoint();
    const policy = endpoint.cachePolicy;
    if (policy?.kind !== "explicit") throw new Error("Claude fixture must carry an explicit policy");
    const routes = makeCacheRoutes({
      preference: { routeTag: "anthropic" },
      pinState: {
        kind: "pinned",
        routeTag: "anthropic",
        endpoint: { ...endpoint, cachePolicy: { ...policy, writePrice5m: undefined } },
        lastSuccessAt: "2026-12-08T12:00:00.000Z",
      },
    });
    const panel = (cacheEnabled: boolean) => (
      <LocaleProvider initialLocale="en">
        <OpenRouterCacheSection
          routes={cacheEnabled ? { ...routes, preference: { routeTag: "anthropic", cache: { enabled: true, ttl: "5m" } } } : routes}
          onSaveCache={() => {}}
        />
      </LocaleProvider>
    );
    const view = render(panel(false));
    openDisclosure(view, en.openrouter_cache_title);

    expect(view.queryByRole("radio", { name: en.openrouter_cache_ttl_5m })).toBeNull();
    expect(view.queryByTestId("openrouter-cache-write-price")).toBeNull();
    // The independent warning stays reachable even with caching off.
    expect(view.getByRole("switch", { name: en.openrouter_cache_notify })).toBeTruthy();
    view.rerender(panel(true));
    expect(view.getByTestId("openrouter-cache-write-price").textContent).toBe(en.openrouter_cache_write_price_unknown);
  });

  test("an unsupported saved 1h TTL stays inactive until the user enables the available TTL", () => {
    const endpoint = geminiEndpoint();
    const patches: unknown[] = [];
    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterCacheSection
          routes={makeCacheRoutes({
            endpoints: [endpoint],
            routeTag: endpoint.tag,
            preference: { routeTag: endpoint.tag, cache: { enabled: true, ttl: "1h" }, expiryWarningEnabled: true },
            pinState: { kind: "pinned", routeTag: endpoint.tag, endpoint, lastSuccessAt: "2026-12-08T12:00:00.000Z" },
          })}
          onSaveCache={(patch) => { patches.push(patch); }}
        />
      </LocaleProvider>,
    );
    openDisclosure(view, en.openrouter_cache_title);
    const toggle = view.getByRole("switch", { name: en.openrouter_cache_enabled });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(view.getByText(en.openrouter_cache_unsupported_ttl)).toBeTruthy();
    expect(view.getByRole("switch", { name: en.openrouter_cache_notify }).getAttribute("aria-checked")).toBe("true");
    expect(patches).toEqual([]);
    fireEvent.click(toggle);
    expect(patches).toEqual([{ cache: { enabled: true, ttl: "5m" } }]);
  });
});

describe("OpenRouterCacheSection non-explicit routes", () => {
  test("auto/observational route shows the muted unknown paragraph with no TTL control", () => {
    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterCacheSection
          routes={makeCacheRoutes({
            endpoints: [],
            routeTag: null,
            preference: undefined,
            pinState: { kind: "auto" },
          })}
          onSaveCache={() => {}}
        />
      </LocaleProvider>,
    );
    openDisclosure(view, en.openrouter_cache_title);

    expect(view.getByTestId("openrouter-cache-unknown").textContent).toContain(
      en.openrouter_cache_unknown,
    );
    expect(view.queryByRole("radio", { name: en.openrouter_cache_ttl_5m })).toBeNull();
    expect(view.queryByRole("radio", { name: en.openrouter_cache_ttl_1h })).toBeNull();
    expect(view.queryByRole("switch", { name: en.openrouter_cache_enabled })).toBeNull();
    expect(view.queryByTestId("openrouter-cache-write-price")).toBeNull();
    // The warning opt-in is independent of policy and stays rendered.
    expect(view.getByRole("switch", { name: en.openrouter_cache_notify })).toBeTruthy();
  });

  test("save errors surface inside the disclosure", () => {
    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterCacheSection
          routes={makeCacheRoutes()}
          saveError="boom"
          onSaveCache={() => {}}
        />
      </LocaleProvider>,
    );
    openDisclosure(view, en.openrouter_cache_title);
    expect(view.getByTestId("openrouter-cache-section").textContent).toContain("boom");
  });
});

describe("OpenRouterCacheSection warming controls (ORR-64)", () => {
  function renderWarming(
    routesOver: Partial<CacheRoutes> = {},
    handlers: {
      onSaveCache?: (patch: Record<string, unknown>) => void | Promise<boolean>;
      onSaveWarming?: (enabled: boolean) => void;
    } = {},
  ) {
    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterCacheSection
          routes={makeCacheRoutes({ preference: { routeTag: "anthropic" }, ...routesOver })}
          onSaveCache={(patch) => handlers.onSaveCache?.(patch as Record<string, unknown>)}
          onSaveWarming={handlers.onSaveWarming}
        />
      </LocaleProvider>,
    );
    openDisclosure(view, en.openrouter_cache_title);
    return view;
  }

  test("defaults to OFF, blank caps, 30 minutes and a 4:30 delay", () => {
    const view = renderWarming();
    const toggle = view.getByRole("switch", { name: en.openrouter_warming_enabled });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect((view.getByTestId("openrouter-warming-usd-input") as HTMLInputElement).value).toBe("");
    expect((view.getByTestId("openrouter-warming-minutes-input") as HTMLInputElement).value).toBe("30");
    expect((view.getByTestId("openrouter-warming-attempts-input") as HTMLInputElement).value).toBe("");
    expect((view.getByTestId("openrouter-warming-delay-minutes") as HTMLInputElement).value).toBe("4");
    expect((view.getByTestId("openrouter-warming-delay-seconds") as HTMLInputElement).value).toBe("30");
    const section = view.getByTestId("openrouter-cache-section");
    expect(section.textContent).toContain(en.openrouter_warming_enabled_hint);
    expect(section.textContent).toContain(en.openrouter_warming_window_hint);
  });

  test("rejects an invalid saved attempt limit when enabling", () => {
    const view = renderWarming({ preference: { routeTag: "anthropic", warmingLimitAttempts: 100 } });
    expect(view.getByRole("switch", { name: en.openrouter_warming_enabled }).hasAttribute("disabled")).toBe(true);
    expect(view.getByTestId("openrouter-cache-section").textContent).toContain(en.openrouter_warming_invalid_attempts);
  });

  test("invalid attempt drafts show danger and prevent enabling", () => {
    const seen: { cache: unknown[]; warming: unknown[] } = { cache: [], warming: [] };
    const view = renderWarming({}, { onSaveCache: (patch) => { seen.cache.push(patch); }, onSaveWarming: (enabled) => { seen.warming.push(enabled); } });
    const attempts = view.getByTestId("openrouter-warming-attempts-input");
    fireEvent.change(attempts, { target: { value: "1.5" } });
    fireEvent.blur(attempts);
    expect(view.getByText(en.openrouter_warming_invalid_attempts)).toBeTruthy();
    fireEvent.click(view.getByRole("switch", { name: en.openrouter_warming_enabled }));
    expect(seen).toEqual({ cache: [], warming: [] });
  });

  test("keeps the toggle disabled until both limits are valid positive values", () => {
    const seen: { cache: unknown[]; warming: unknown[] } = { cache: [], warming: [] };
    const view = renderWarming({}, {
      onSaveCache: (patch) => { seen.cache.push(patch); },
      onSaveWarming: (enabled) => { seen.warming.push(enabled); },
    });
    const toggle = () => view.getByRole("switch", { name: en.openrouter_warming_enabled });
    const usd = () => view.getByTestId("openrouter-warming-usd-input") as HTMLInputElement;
    expect(toggle().getAttribute("aria-disabled")).not.toBe("true");

    fireEvent.change(usd(), { target: { value: "abc" } });
    expect(view.getByText(en.openrouter_warming_invalid_usd)).toBeTruthy();
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle());
    expect(seen.warming).toEqual([]);

    // A comma decimal parses but only commits on blur, canonicalized to a dot.
    fireEvent.change(usd(), { target: { value: "0,25" } });
    expect(view.queryByText(en.openrouter_warming_invalid_usd)).toBeNull();
    fireEvent.blur(usd());
    expect(seen.cache).toEqual([{ warmingCaps: { usd: "0.25", attempts: null } }]);
  });

  test("sends the toggle through the warming intent, never the generic patch", async () => {
    const seen: { cache: unknown[]; warming: unknown[] } = { cache: [], warming: [] };
    const view = renderWarming(
      { preference: { routeTag: "anthropic", warmingLimitUsd: "0.10", warmingLimitMinutes: "30", warmingLimitAttempts: 3 } },
      {
        onSaveCache: (patch) => { seen.cache.push(patch); },
        onSaveWarming: (enabled) => { seen.warming.push(enabled); },
      },
    );
    fireEvent.click(view.getByRole("switch", { name: en.openrouter_warming_enabled }));
    await waitFor(() => expect(seen.warming).toEqual([true]));
    expect(seen.cache).toEqual([]);
  });

  test("commits dirty limits before enabling", async () => {
    const seen: { cache: unknown[]; warming: unknown[] } = { cache: [], warming: [] };
    const view = renderWarming({}, {
      onSaveCache: (patch) => { seen.cache.push(patch); },
      onSaveWarming: (enabled) => { seen.warming.push(enabled); },
    });
    const usd = view.getByTestId("openrouter-warming-usd-input") as HTMLInputElement;
    fireEvent.change(usd, { target: { value: "0,50" } });
    fireEvent.click(view.getByRole("switch", { name: en.openrouter_warming_enabled }));
    await waitFor(() => expect(seen.warming).toEqual([true]));
    expect(seen.cache).toEqual([{ warmingCaps: { usd: "0.50", attempts: null }, warmingLimitMinutes: "30" }]);
  });

  test("a failed limits save never issues an ON intent", async () => {
    const pending = Promise.withResolvers<boolean>();
    const warming = mock();
    const save = mock(() => pending.promise);
    const view = renderWarming({}, { onSaveCache: save, onSaveWarming: warming });
    fireEvent.click(view.getByRole("switch", { name: en.openrouter_warming_enabled }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(warming).not.toHaveBeenCalled();
    pending.resolve(false);
    await pending.promise;
    expect(warming).not.toHaveBeenCalled();
  });

  test.each([[
    "usd", { usd: null, attempts: 7 },
  ], [
    "attempts", { usd: "0.10", attempts: null },
  ]] as const)("clearing %s preserves the other legacy cap", (field, warmingCaps) => {
    const save = mock();
    const view = renderWarming({ preference: { routeTag: "anthropic", warmingLimitUsd: "0.10", warmingLimitMinutes: "30", warmingLimitAttempts: 7 } }, { onSaveCache: save });
    const input = view.getByTestId(`openrouter-warming-${field}-input`);
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(save.mock.calls).toEqual([[{ warmingCaps }]]);
  });

  test("saves delay independently of caps and duration", () => {
    const save = mock();
    const view = renderWarming({}, { onSaveCache: save });
    const input = view.getByTestId("openrouter-warming-delay-minutes");
    fireEvent.change(input, { target: { value: "7" } });
    fireEvent.blur(input);
    expect(save.mock.calls).toEqual([[{ warmingIntervalSeconds: 450 }]]);
  });

  test("turning OFF always saves through the intent, even with invalid limits", () => {
    const seen: { cache: unknown[]; warming: unknown[] } = { cache: [], warming: [] };
    const view = renderWarming(
      { preference: { routeTag: "anthropic", warmingEnabled: true, warmingLimitUsd: "0.10", warmingLimitMinutes: "30" } },
      {
        onSaveCache: (patch) => { seen.cache.push(patch); },
        onSaveWarming: (enabled) => { seen.warming.push(enabled); },
      },
    );
    const toggle = view.getByRole("switch", { name: en.openrouter_warming_enabled });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    const usd = view.getByTestId("openrouter-warming-usd-input") as HTMLInputElement;
    fireEvent.change(usd, { target: { value: "nope" } });
    fireEvent.click(view.getByRole("switch", { name: en.openrouter_warming_enabled }));
    expect(seen.warming).toEqual([false]);
    expect(seen.cache).toEqual([]);
  });

  test("commits edited whole minutes through the generic patch", () => {
    const seen: unknown[] = [];
    const view = renderWarming(
      { preference: { routeTag: "anthropic", warmingLimitUsd: "0.10", warmingLimitMinutes: "30" } },
      { onSaveCache: (patch) => { seen.push(patch); } },
    );
    const minutes = view.getByTestId("openrouter-warming-minutes-input") as HTMLInputElement;
    fireEvent.change(minutes, { target: { value: "45" } });
    fireEvent.blur(minutes);
    expect(seen).toEqual([{ warmingLimitMinutes: "45" }]);
  });

  test("renders RU copy with a comma decimal by default", async () => {
    await i18next.changeLanguage("ru");
    const view = render(
      <LocaleProvider initialLocale="ru">
        <OpenRouterCacheSection
          routes={makeCacheRoutes({ preference: { routeTag: "anthropic", warmingLimitUsd: "0.10" } })}
          onSaveCache={() => {}}
          onSaveWarming={() => {}}
        />
      </LocaleProvider>,
    );
    openDisclosure(view, ru.openrouter_cache_title);
    expect(view.getByRole("switch", { name: ru.openrouter_warming_enabled })).toBeTruthy();
    expect(view.getByTestId("openrouter-cache-section").textContent).toContain(ru.openrouter_warming_enabled_hint);
    expect(view.getByTestId("openrouter-cache-section").textContent).toContain(ru.openrouter_warming_window_hint);
    expect((view.getByTestId("openrouter-warming-usd-input") as HTMLInputElement).value).toBe("0,10");
  });

  test("ORR-68: the shared hint describes paid warming in both locales", async () => {
    const view = renderWarming();
    openDisclosure(view, en.openrouter_cache_title);
    const section = view.getByTestId("openrouter-cache-section");
    expect(section.textContent).toContain("Warming can repeat the last prompt as a paid request. A cache hit isn’t guaranteed.");
    await i18next.changeLanguage("ru");
    view.unmount();
    const ruView = render(
      <LocaleProvider initialLocale="ru">
        <OpenRouterCacheSection
          routes={makeCacheRoutes()}
          onSaveCache={() => {}}
          onSaveWarming={() => {}}
        />
      </LocaleProvider>,
    );
    openDisclosure(ruView, ru.openrouter_cache_title);
    expect(ruView.getByTestId("openrouter-cache-section").textContent).toContain("Прогрев может повторить последний промпт платным запросом. Попадание в кэш не гарантировано.");
  });
});

describe("OpenRouterCacheSection warming hints per model family (implicit cache fix step 8)", () => {
  function renderForModel(selectedModelId: string | null, over: Partial<CacheRoutes> = {}) {
    const view = render(
      <LocaleProvider initialLocale="en">
        <OpenRouterCacheSection
          routes={makeCacheRoutes({ selectedModelId, preference: { routeTag: "anthropic" }, ...over })}
          onSaveCache={() => {}}
          onSaveWarming={() => {}}
        />
      </LocaleProvider>,
    );
    openDisclosure(view, en.openrouter_cache_title);
    return view;
  }

  test("a Gemini 4 route shows the Gemini warming hint and the order hint, never the generic one", () => {
    const view = renderForModel("google/gemini-4");
    const section = view.getByTestId("openrouter-cache-section");
    expect(section.textContent).toContain(en.openrouter_warming_enabled_hint_gemini);
    expect(section.textContent).toContain(en.openrouter_gemini_order_hint);
    expect(section.textContent).not.toContain(en.openrouter_warming_enabled_hint);
  });

  test("another Gemini model route keeps the generic hint and adds the order hint", () => {
    const view = renderForModel("google/gemini-2.5-pro");
    const section = view.getByTestId("openrouter-cache-section");
    expect(section.textContent).toContain(en.openrouter_warming_enabled_hint);
    expect(section.textContent).toContain(en.openrouter_gemini_order_hint);
    expect(section.textContent).not.toContain(en.openrouter_warming_enabled_hint_gemini);
  });

  test("a route that is not Gemini shows the generic hint alone", () => {
    const view = renderForModel("anthropic/claude-sonnet-4.5");
    const section = view.getByTestId("openrouter-cache-section");
    expect(section.textContent).toContain(en.openrouter_warming_enabled_hint);
    expect(section.textContent).not.toContain(en.openrouter_warming_enabled_hint_gemini);
    expect(section.textContent).not.toContain(en.openrouter_gemini_order_hint);
  });

  test("both Gemini lines hold with the switch off and with it on", () => {
    const panel = (warmingOn: boolean) => (
      <LocaleProvider initialLocale="en">
        <OpenRouterCacheSection
          routes={makeCacheRoutes({
            selectedModelId: "google/gemini-4",
            preference: { routeTag: "anthropic", ...(warmingOn ? { warmingEnabled: true } : {}) },
          })}
          onSaveCache={() => {}}
          onSaveWarming={() => {}}
        />
      </LocaleProvider>
    );
    const view = render(panel(false));
    openDisclosure(view, en.openrouter_cache_title);
    expect(view.getByRole("switch", { name: en.openrouter_warming_enabled }).getAttribute("aria-checked")).toBe("false");
    let section = view.getByTestId("openrouter-cache-section");
    expect(section.textContent).toContain(en.openrouter_warming_enabled_hint_gemini);
    expect(section.textContent).toContain(en.openrouter_gemini_order_hint);

    view.rerender(panel(true));
    expect(view.getByRole("switch", { name: en.openrouter_warming_enabled }).getAttribute("aria-checked")).toBe("true");
    section = view.getByTestId("openrouter-cache-section");
    expect(section.textContent).toContain(en.openrouter_warming_enabled_hint_gemini);
    expect(section.textContent).toContain(en.openrouter_gemini_order_hint);
  });

  test("the Russian layout renders both Gemini lines whole from the locale resources", async () => {
    await i18next.changeLanguage("ru");
    const view = render(
      <LocaleProvider initialLocale="ru">
        <OpenRouterCacheSection
          routes={makeCacheRoutes({ selectedModelId: "google/gemini-4", preference: { routeTag: "anthropic" } })}
          onSaveCache={() => {}}
          onSaveWarming={() => {}}
        />
      </LocaleProvider>,
    );
    openDisclosure(view, ru.openrouter_cache_title);
    // getByText matches the whole text node, so a CSS-clamped line would still
    // match it — what this assertion catches is SHORTENED copy. The line staying
    // unclamped rests on the component's markup classes (the hint elements carry
    // no clamp or truncate utilities), not on this query.
    expect(view.getByText(ru.openrouter_warming_enabled_hint_gemini)).toBeTruthy();
    expect(view.getByText(ru.openrouter_gemini_order_hint)).toBeTruthy();
  });
});

describe("OpenRouterCacheSection RU/EN parity", () => {
  test("renders the mockup's normative RU copy for the Claude state", async () => {
    await i18next.changeLanguage("ru");
    const view = render(
      <LocaleProvider initialLocale="ru">
        <OpenRouterCacheSection
          routes={makeCacheRoutes()}
          onSaveCache={() => {}}
        />
      </LocaleProvider>,
    );
    openDisclosure(view, ru.openrouter_cache_title);

    const section = view.getByTestId("openrouter-cache-section");
    expect(section.textContent).toContain(ru.openrouter_cache_enabled);
    expect(section.textContent).toContain(ru.openrouter_cache_enabled_hint);
    expect(section.textContent).toContain(ru.openrouter_cache_ttl_label);
    expect(view.getByRole("radio", { name: ru.openrouter_cache_ttl_5m })).toBeTruthy();
    expect(view.getByRole("radio", { name: ru.openrouter_cache_ttl_1h })).toBeTruthy();
    expect(view.getByTestId("openrouter-cache-write-price").textContent).toContain(
      ru.openrouter_cache_write_price.replace("{price}", "$3.75"),
    );
    expect(view.getByRole("switch", { name: ru.openrouter_cache_notify })).toBeTruthy();
    expect(section.textContent).toContain(ru.openrouter_cache_notify_hint);
  });

  test("renders the muted unknown paragraph in RU for non-explicit routes", async () => {
    await i18next.changeLanguage("ru");
    const view = render(
      <LocaleProvider initialLocale="ru">
        <OpenRouterCacheSection
          routes={makeCacheRoutes({
            endpoints: [],
            routeTag: null,
            preference: undefined,
            pinState: { kind: "auto" },
          })}
          onSaveCache={() => {}}
        />
      </LocaleProvider>,
    );
    openDisclosure(view, ru.openrouter_cache_title);
    expect(view.getByTestId("openrouter-cache-unknown").textContent).toContain(
      ru.openrouter_cache_unknown,
    );
  });
});

describe("ProviderModal cache seam (network boundary)", () => {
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
        ],
      },
      openRouterModelPreferences: {
        "google/gemini-2.5-pro": { routeTag: "google-ai-studio" },
      },
      ...overrides,
    });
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

  test("enable + warning toggles PATCH the sparse per-model cache preference through the route seam", async () => {
    const initial = makeOpenRouterProfile();
    const profileRef = { current: initial };
    useProviderDataStore.getState().setProfiles([initial]);
    const patchCalls: unknown[] = [];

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
          providerProfileId: initial.id,
          kind: "none",
          capabilityId: null,
          capabilityVersion: null,
          pollIntervalMs: null,
          reason: "not_exposed",
        });
      }
      if (url.pathname === "/api/providers/openrouter-endpoints" && method === "POST") {
        return Response.json({
          loading: false,
          error: null,
          snapshot: {
            lastSuccessAt: "2026-12-08T12:00:00.000Z",
            catalog: {
              modelId: "google/gemini-2.5-pro",
              endpoints: [geminiEndpoint()],
            },
          },
        } satisfies OpenRouterEndpointsStatusDto);
      }
      if (url.pathname === `/api/providers/${initial.id}` && method === "PATCH") {
        const body = JSON.parse(request ? await request.clone().text() : String(init?.body ?? "{}")) as Record<string, unknown>;
        patchCalls.push(body);
        const incomingPrefs = body.openRouterModelPreferences as Record<string, Record<string, unknown>> | undefined;
        const nextProfile: ProviderProfileRecord = {
          ...profileRef.current,
          openRouterModelPreferences: { ...(profileRef.current.openRouterModelPreferences ?? {}), ...incomingPrefs } as ProviderProfileRecord["openRouterModelPreferences"],
        };
        profileRef.current = nextProfile;
        return Response.json(nextProfile);
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    });

    const props: ComponentProps<typeof ProviderModal> = {
      providerProfiles: [profileRef.current],
      activeProviderProfileId: initial.id,
      onCreateProfile: async () => null,
      onDuplicateProfile: async () => null,
      onDeleteProfile: async () => {},
      onActivateProfile: async () => {},
      onSaveProfile: async (form) => {
        await Promise.resolve();
        const next: ProviderProfileRecord = { ...profileRef.current, defaultModel: form.model || null };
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

    useModalStore.setState({ isProviderModalOpen: true });
    const view = render(<StoreBackedModal props={props} locale="en" />);

    // The pinned Gemini route feeds the disclosure its explicit 5m-only facts.
    await waitFor(() => expect(view.getByTestId("openrouter-route-trigger").textContent).toContain("Google AI Studio · Standard"));

    fireEvent.click(view.getByText(en.openrouter_cache_title));
    const section = await waitFor(() => view.getByTestId("openrouter-cache-section"));
    expect(section.textContent).toContain(en.openrouter_cache_enabled);
    // The TTL block stays hidden until caching is enabled (mockup behavior).
    expect(view.queryByRole("radio", { name: en.openrouter_cache_ttl_5m })).toBeNull();

    fireEvent.click(view.getByRole("switch", { name: en.openrouter_cache_enabled }));
    await waitFor(() => expect(patchCalls).toHaveLength(1));
    expect(patchCalls[0]).toEqual({
      openRouterModelPreferences: {
        "google/gemini-2.5-pro": {
          routeTag: "google-ai-studio",
          cache: { enabled: true, ttl: "5m" },
        },
      },
    });

    // The saved preference projects back into the form: fixed 5m TTL + write price appear.
    await waitFor(() => expect(view.getByText(en.openrouter_cache_ttl_5m)).toBeTruthy());
    expect(view.queryByRole("radiogroup", { name: en.openrouter_cache_ttl_label })).toBeNull();
    expect(view.getByTestId("openrouter-cache-write-price").textContent).toContain("$1.875");

    fireEvent.click(view.getByRole("switch", { name: en.openrouter_cache_notify }));
    await waitFor(() => expect(patchCalls).toHaveLength(2));
    expect(patchCalls[1]).toEqual({
      openRouterModelPreferences: {
        "google/gemini-2.5-pro": {
          routeTag: "google-ai-studio",
          cache: { enabled: true, ttl: "5m" },
          expiryWarningEnabled: true,
        },
      },
    });
  });

  test("warming toggle uses the intent endpoint while limits ride the generic patch", async () => {
    const initial = makeOpenRouterProfile();
    const profileRef = { current: initial };
    useProviderDataStore.getState().setProfiles([initial]);
    const patchCalls: unknown[] = [];
    const intentCalls: unknown[] = [];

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
          providerProfileId: initial.id,
          kind: "none",
          capabilityId: null,
          capabilityVersion: null,
          pollIntervalMs: null,
          reason: "not_exposed",
        });
      }
      if (url.pathname === "/api/providers/openrouter-endpoints" && method === "POST") {
        return Response.json({
          loading: false,
          error: null,
          snapshot: {
            lastSuccessAt: "2026-12-08T12:00:00.000Z",
            catalog: {
              modelId: "google/gemini-2.5-pro",
              endpoints: [geminiEndpoint()],
            },
          },
        } satisfies OpenRouterEndpointsStatusDto);
      }
      if (url.pathname === `/api/providers/${initial.id}/openrouter-warming` && method === "PATCH") {
        const body = JSON.parse(request ? await request.clone().text() : String(init?.body ?? "{}")) as Record<string, unknown>;
        intentCalls.push(body);
        const model = body.model as string;
        const current = profileRef.current.openRouterModelPreferences?.[model] ?? {};
        const nextProfile: ProviderProfileRecord = {
          ...profileRef.current,
          openRouterModelPreferences: {
            ...(profileRef.current.openRouterModelPreferences ?? {}),
            [model]: { ...current, warmingEnabled: body.warmingEnabled },
          } as ProviderProfileRecord["openRouterModelPreferences"],
        };
        profileRef.current = nextProfile;
        return Response.json(nextProfile);
      }
      if (url.pathname === `/api/providers/${initial.id}` && method === "PATCH") {
        const body = JSON.parse(request ? await request.clone().text() : String(init?.body ?? "{}")) as Record<string, unknown>;
        patchCalls.push(body);
        const incomingPrefs = body.openRouterModelPreferences as Record<string, Record<string, unknown>> | undefined;
        const nextProfile: ProviderProfileRecord = {
          ...profileRef.current,
          openRouterModelPreferences: { ...(profileRef.current.openRouterModelPreferences ?? {}), ...incomingPrefs } as ProviderProfileRecord["openRouterModelPreferences"],
        };
        profileRef.current = nextProfile;
        return Response.json(nextProfile);
      }
      throw new Error(`Unexpected fetch: ${method} ${url.pathname}`);
    });

    const props: ComponentProps<typeof ProviderModal> = {
      providerProfiles: [profileRef.current],
      activeProviderProfileId: initial.id,
      onCreateProfile: async () => null,
      onDuplicateProfile: async () => null,
      onDeleteProfile: async () => {},
      onActivateProfile: async () => {},
      onSaveProfile: async (form) => {
        await Promise.resolve();
        const next: ProviderProfileRecord = { ...profileRef.current, defaultModel: form.model || null };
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

    useModalStore.setState({ isProviderModalOpen: true });
    const view = render(<StoreBackedModal props={props} locale="en" />);

    await waitFor(() => expect(view.getByTestId("openrouter-route-trigger").textContent).toContain("Google AI Studio · Standard"));
    fireEvent.click(view.getByText(en.openrouter_cache_title));
    await waitFor(() => view.getByTestId("openrouter-cache-section"));

    // Presented defaults: OFF with no optional caps and 30 minutes.
    expect(view.getByRole("switch", { name: en.openrouter_warming_enabled }).getAttribute("aria-checked")).toBe("false");
    expect((view.getByTestId("openrouter-warming-usd-input") as HTMLInputElement).value).toBe("");
    expect((view.getByTestId("openrouter-warming-minutes-input") as HTMLInputElement).value).toBe("30");

    // A comma decimal canonicalizes to the stored dot form through the generic seam.
    const usd = view.getByTestId("openrouter-warming-usd-input") as HTMLInputElement;
    fireEvent.change(usd, { target: { value: "0,25" } });
    fireEvent.blur(usd);
    await waitFor(() => expect(patchCalls).toHaveLength(1));
    expect(patchCalls[0]).toEqual({
      openRouterModelPreferences: {
        "google/gemini-2.5-pro": {
          routeTag: "google-ai-studio",
          warmingCaps: { usd: "0.25", attempts: null },
        },
      },
    });

    // The toggle itself never rides the generic patch — it uses the intent endpoint.
    await waitFor(() => expect(view.getByRole("switch", { name: en.openrouter_warming_enabled }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(view.getByRole("switch", { name: en.openrouter_warming_enabled }));
    await waitFor(() => expect(intentCalls).toHaveLength(1));
    expect(intentCalls[0]).toEqual({ model: "google/gemini-2.5-pro", warmingEnabled: true });
    expect(patchCalls).toHaveLength(2);
    expect(patchCalls[1]).toEqual({ openRouterModelPreferences: { "google/gemini-2.5-pro": {
      routeTag: "google-ai-studio", warmingCaps: { usd: "0.25", attempts: null }, warmingLimitMinutes: "30",
    } } });
    await waitFor(() => expect(
      view.getByRole("switch", { name: en.openrouter_warming_enabled }).getAttribute("aria-checked"),
    ).toBe("true"));
  });
});
