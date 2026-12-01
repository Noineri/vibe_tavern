import { createContext, useContext, useState, useSyncExternalStore, type ReactNode } from "react";
import { useIsMobile } from "../../hooks/use-mobile.js";
import { useT } from "../../i18n/context.js";
import { getNetworkSettingsBlocks, NETWORK_SETTINGS_ORDER, registerNetworkSettingsBlock, subscribeNetworkSettingsBlocks } from "../../lib/network-settings-registry.js";
import { registerSettingsSection, SETTINGS_SECTION } from "../../lib/settings-section-registry.js";
import { useModalStore } from "../../stores/modal-store.js";
import { Icons } from "../shared/icons.js";
import { SegmentedControl } from "../shared/SegmentedControl.js";
import { MobileAccessSection } from "./mobile-access-section.js";
import { ProxySettingsSection, type ProxySettingsSectionProps } from "./proxy-settings-section.js";
import { useSettingsSectionLeave } from "./settings-section-lifecycle.js";

const NetworkSettingsContext = createContext<ProxySettingsSectionProps | null>(null);
/** AppShell remains the sole owner of the proxy list/default and API callbacks. */
export function NetworkSettingsProvider({ value, children }: { value: ProxySettingsSectionProps; children: ReactNode }) {
  return <NetworkSettingsContext.Provider value={value}>{children}</NetworkSettingsContext.Provider>;
}
/** Read the AppShell's canonical default; never create a second proxy cache. */
export function useNetworkDefaultProxy() {
  const props = useContext(NetworkSettingsContext);
  if (!props) throw new Error("Network settings require the AppShell proxy source");
  return props.proxies.find((proxy) => proxy.id === props.defaultProxyId);
}

function NetworkProxySettings() {
  const props = useContext(NetworkSettingsContext);
  if (!props) throw new Error("Network settings require the AppShell proxy source");
  return <ProxySettingsSection {...props} />;
}

export function NetworkSettingsSection() {
  const { t } = useT();
  const isMobile = useIsMobile();
  const registered = useSyncExternalStore(subscribeNetworkSettingsBlocks, getNetworkSettingsBlocks, getNetworkSettingsBlocks);
  const visible = registered.filter((block) => !block.platform || block.platform === (isMobile ? "mobile" : "desktop"));
  const [requestedId, setRequestedId] = useState<string | null>(null);
  // One mounted pane beneath the strip: a requested id that left the visible
  // set (platform flip, unregistration) falls back to the first admitted pane,
  // and null starts on Proxies (order 0).
  const active = visible.find((block) => block.id === requestedId) ?? visible[0];
  // Tab clicks take the same guarded continuation as modal close and the
  // section sidebar — the pane's own leave guard stays the single dirty gate.
  const requestLeave = useSettingsSectionLeave();
  return <section aria-label={t("settings_section_network")} className="space-y-6">
    {active && <SegmentedControl
      value={active.id}
      ariaLabel={t("settings_section_network")}
      mobileScroll
      options={visible.map((block) => ({ value: block.id, label: t(block.labelKey) }))}
      onChange={(id) => requestLeave(() => setRequestedId(id))}
    />}
    {active && <div key={active.id} data-network-settings-block={active.id}>{active.render()}</div>}
  </section>;
}

export function openNetworkSettings(): void {
  useModalStore.getState().openSettings(SETTINGS_SECTION.network);
}

export function registerNetworkSettingsSection(): () => void {
  const disposers = [
    registerNetworkSettingsBlock({ id: "proxies", order: NETWORK_SETTINGS_ORDER.proxies, labelKey: "proxies", render: () => <NetworkProxySettings /> }),
    registerNetworkSettingsBlock({ id: "mobile-access", order: NETWORK_SETTINGS_ORDER.mobileAccess, labelKey: "mobile_access", platform: "desktop", render: () => <MobileAccessSection /> }),
    registerSettingsSection({ id: SETTINGS_SECTION.network, icon: <Icons.Globe />, labelKey: "settings_section_network", render: () => <NetworkSettingsSection /> }),
  ];
  return () => { for (const dispose of disposers.reverse()) dispose(); };
}
