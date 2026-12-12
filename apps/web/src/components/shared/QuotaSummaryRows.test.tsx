import { describe, expect, it } from "bun:test";
import { PROVIDER_QUOTA_KIND, PROVIDER_QUOTA_WINDOW_KIND, type ProviderQuotaSnapshot } from "@vibe-tavern/domain";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";

useDomEnv();
installI18nContextSeam({
  custom: {
    t: (key, opts) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
    tDynamic: () => "Localized session",
  },
});

const { render, fireEvent } = await import("@testing-library/react");
const { TooltipProvider } = await import("./Tooltip.js");
const { QuotaSummaryRows } = await import("./QuotaSummaryRows.js");

const rawLabel = "A provider supplied quota window label that differs from its localized display";
const snapshot: ProviderQuotaSnapshot = {
  kind: PROVIDER_QUOTA_KIND.windowed,
  providerProfileId: "provider-1",
  capabilityId: "zai",
  capabilityVersion: 1,
  observedAt: "2026-08-08T12:00:00.000Z",
  windows: [{ kind: PROVIDER_QUOTA_WINDOW_KIND.session, label: rawLabel, usedPercent: 25, resetsAt: null }],
  balances: [],
};

describe("QuotaSummaryRows", () => {
  it("only shows the raw window label as a tooltip when its localized display is clipped", async () => {
    const scrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    let clipped = false;
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => clipped ? 300 : 100 });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 100 });
    try {
      const ui = <TooltipProvider delayDuration={0}><div style={{ width: 100 }}><QuotaSummaryRows snapshot={snapshot} lastError={null} now={0} /></div></TooltipProvider>;
      const first = render(ui);
      const visible = first.getByText("Localized session");
      expect(visible.tagName).toBe("SPAN");
      expect(visible.className).toBe("truncate min-w-0 text-t2");
      fireEvent.pointerMove(visible, { pointerType: "mouse" });
      expect(first.queryByRole("tooltip")).toBeNull();
      first.unmount();

      clipped = true;
      const second = render(ui);
      const measured = second.getByText("Localized session");
      expect(measured.className).toBe("truncate min-w-0 text-t2");
      fireEvent.pointerMove(measured, { pointerType: "mouse" });
      expect((await second.findByRole("tooltip")).textContent).toBe(rawLabel);
      second.unmount();
    } finally {
      if (scrollWidth) Object.defineProperty(HTMLElement.prototype, "scrollWidth", scrollWidth);
      else delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
      if (clientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidth);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
    }
  });

  it("puts the account amount before a configured key cap and does not render a duplicate meter", () => {
    const limitedView = render(
      <QuotaSummaryRows
        snapshot={{
          kind: PROVIDER_QUOTA_KIND.windowed,
          providerProfileId: "provider-or",
          capabilityId: "openrouter",
          capabilityVersion: 2,
          observedAt: "2026-12-08T12:00:00.000Z",
          windows: [{ kind: PROVIDER_QUOTA_WINDOW_KIND.spendLimit, label: "Key", usedPercent: 36, resetsAt: null }],
          openRouterAccountBalance: { state: "fresh", availableUsd: "10.6343", observedAt: "2026-12-08T12:00:00.000Z" },
          openRouterKey: {
            spendLimit: { state: "limited", remainingUsd: "6.4", limitUsd: "10", reset: "daily" },
            freeModelDailyRequests: { limit: 50, used: 12, remaining: 38 },
          },
        }}
        lastError={null}
        now={0}
      />,
    );
    expect(limitedView.getByText("quota_openrouter_key_remaining")).toBeTruthy();
    expect(limitedView.getByText("$10.6343")).toBeTruthy();
    expect(limitedView.container.textContent?.indexOf("quota_openrouter_balance")).toBeLessThan(
      limitedView.container.textContent!.indexOf("quota_openrouter_key_remaining"),
    );
    expect(limitedView.queryByText("Localized session")).toBeNull();
    expect(limitedView.getByText("$6.4")).toBeTruthy();
    expect(limitedView.getByText('quota_openrouter_key_cap:{"amount":"$10"} · quota_openrouter_reset_daily')).toBeTruthy();
    expect(limitedView.getByText("quota_openrouter_free_source_server")).toBeTruthy();
    expect(limitedView.getByText('quota_openrouter_free_server_value:{"used":12,"limit":50}')).toBeTruthy();
    expect(limitedView.getByText('quota_openrouter_free_remaining:{"remaining":38}')).toBeTruthy();
    expect(limitedView.getByText("quota_openrouter_key_remaining").className).not.toContain("truncate");
    limitedView.unmount();

    const overspentView = render(
      <QuotaSummaryRows
        snapshot={{
          kind: PROVIDER_QUOTA_KIND.windowed,
          providerProfileId: "provider-or",
          capabilityId: "openrouter",
          capabilityVersion: 2,
          observedAt: "2026-12-08T12:00:00.000Z",
          windows: [{ kind: PROVIDER_QUOTA_WINDOW_KIND.spendLimit, label: "Key", usedPercent: 100, resetsAt: null }],
          openRouterKey: {
            spendLimit: { state: "limited", remainingUsd: "-0.25", limitUsd: "5", reset: null },
          },
        }}
        lastError={null}
        now={0}
      />,
    );
    expect(overspentView.getByText("-$0.25").className).toContain("text-danger-text");
    expect(overspentView.queryByText("quota_openrouter_key_unlimited")).toBeNull();
    overspentView.unmount();

    const unlimitedView = render(
      <QuotaSummaryRows
        snapshot={{
          kind: PROVIDER_QUOTA_KIND.windowed,
          providerProfileId: "provider-or",
          capabilityId: "openrouter",
          capabilityVersion: 2,
          observedAt: "2026-12-08T12:00:00.000Z",
          windows: [],
          openRouterAccountBalance: { state: "fresh", availableUsd: "0", observedAt: "2026-12-08T12:00:00.000Z" },
          openRouterKey: {
            spendLimit: { state: "unlimited", remainingUsd: null, limitUsd: null, reset: null },
          },
        }}
        lastError={null}
        now={0}
        openRouterFreeAttempts={{ utcDay: "2026-12-09", sentCount: 7 }}
      />,
    );
    expect(unlimitedView.queryByText("quota_openrouter_key_unlimited")).toBeNull();
    expect(unlimitedView.queryByText("quota_openrouter_key_remaining")).toBeNull();
    expect(unlimitedView.getByText("$0")).toBeTruthy();
    expect(unlimitedView.getByText('quota_openrouter_free_local_value:{"sent":7}')).toBeTruthy();
    expect(unlimitedView.getByText('quota_openrouter_free_source_local:{"day":"2026-12-09"}')).toBeTruthy();
    expect(unlimitedView.queryByText("quota_no_data")).toBeNull();
    unlimitedView.unmount();

    const unknownView = render(
      <QuotaSummaryRows
        snapshot={{
          kind: PROVIDER_QUOTA_KIND.windowed,
          providerProfileId: "provider-or",
          capabilityId: "openrouter",
          capabilityVersion: 2,
          observedAt: "2026-12-08T12:00:00.000Z",
          windows: [],
          openRouterKey: {
            spendLimit: { state: "unknown", remainingUsd: null, limitUsd: "25", reset: "monthly" },
            freeModelDailyRequests: { limit: 50, used: 65, remaining: 0 },
          },
        }}
        lastError={null}
        now={0}
        openRouterFreeAttempts={{ utcDay: "2026-12-09", sentCount: 99 }}
      />,
    );
    expect(unknownView.queryByText("quota_openrouter_key_remaining")).toBeNull();
    expect(unknownView.getByText('quota_openrouter_key_cap:{"amount":"$25"} · quota_openrouter_reset_monthly')).toBeTruthy();
    // Authoritative server counter overrides fallback local count; never merges or displays fallback.
    expect(unknownView.getByText('quota_openrouter_free_server_value:{"used":65,"limit":50}')).toBeTruthy();
    expect(unknownView.queryByText('quota_openrouter_free_local_value:{"sent":99}')).toBeNull();
    unknownView.unmount();
  });

  it("distinguishes a stale tiny balance from an unavailable balance, without zero or a key cap placeholder", () => {
    const base = { ...snapshot, capabilityId: "openrouter", windows: [] };
    const stale = render(<QuotaSummaryRows
      snapshot={{ ...base, openRouterAccountBalance: { state: "stale", availableUsd: "0.000000001", observedAt: snapshot.observedAt } }}
      lastError="auth"
      now={0}
    />);
    expect(stale.getByText("$0.000000001")).toBeTruthy();
    expect(stale.getByText(/^quota_openrouter_balance_stale:/)).toBeTruthy();
    expect(stale.getByText("quota_error_auth")).toBeTruthy();
    stale.unmount();

    const unavailable = render(<QuotaSummaryRows
      snapshot={{ ...base, openRouterAccountBalance: { state: "unavailable" } }}
      lastError={null}
      now={0}
    />);
    expect(unavailable.getByText("quota_openrouter_balance_unavailable")).toBeTruthy();
    expect(unavailable.queryByText("$0")).toBeNull();
  });
});
