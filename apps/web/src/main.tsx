import React from "react";
import { useState, useEffect } from "react";
import ReactDOM from "react-dom/client";
import { App } from "./app.js";
import "./lib/register-core-panels.jsx";
import { LocaleProvider } from "./i18n/context.js";
import { initI18n } from "./i18n/i18n.js";
import { useInterfaceSettingsStore } from "./stores/interface-settings-store.js";
import { registerInterfaceSettingsSection } from "./components/settings/interface-settings-section.js";
import { registerNetworkSettingsSection } from "./components/settings/network-settings-section.js";
import { registerModelCatalogSettingsBlock } from "./components/settings/model-catalog-settings-block.js";
import { registerImageDescriptionSettingsSection } from "./components/settings/image-description-settings-section.js";
import { registerAboutSettingsSection } from "./components/settings/about-settings-section.js";
import { registerDataSettingsSection } from "./components/settings/backup-restore/data-settings-section.js";
import { consumeRestoreReturnToData } from "./components/settings/backup-restore/restore-return-mark.js";
import { registerSoundAlertsSection } from "./components/settings/sound-alerts-section.js";
import { ThemeTuner } from "./components/dev/ThemeTuner.js";
import { VibeMdThemePreview } from "./components/build/editors/VibeMdThemePreview.js";
import { ExperienceDetachedHost, isDetachedExperienceWindow } from "./components/experience/ExperienceDetachedWindow.js";
import { clearMobileToken, extractTokenFromHash, saveMobileToken } from "./lib/mobile-token.js";
import { initNavigationPersistence } from "./stores/navigation-persistence.js";
// D5 (v1.2.1): last-resort boundary — a render throw anywhere in the app must
// show the crash screen, never unmount the tree into a blank page.
import { RootErrorBoundary } from "./components/shared/RootErrorBoundary.js";
import "./styles.css";

// Extract the mobile token from the URL hash BEFORE React mounts. Child
// components (AppShell → providers/personas fetches) fire useEffects before
// the parent App's useEffect, so saving the token inside useVibeTavernApp's
// load() is too late — those early calls go out without a token and 401.
if (typeof window !== "undefined") {
  const hashToken = extractTokenFromHash();
  if (hashToken) saveMobileToken(hashToken);
}

// F5 restore (BUILD_MODE_F5_RESTORE_REPORT A): persist play/build mode +
// build tab to sessionStorage on every change; restored after the initial
// bootstrap in useVibeTavernApp.load().
initNavigationPersistence();

// NOTE (2026-09-29 mobile outage): there is deliberately NO global fetch
// patching here anymore. Mobile auth (Bearer injection) and the 401
// "session revoked" watch both live in ONE seam — apiFetch in api/client.ts —
// and every same-origin /api call must go through it; scripts/check-bare-api-fetch.ts
// blocks a bare `fetch("/api/…")` from ever landing again (that bug class
// bricked LAN/mobile clients while desktop loopback stayed green).

// The persisted store owns saved-choice → browser → default resolution,
// including migration of the old raw tweaks key before this first read.
const initialLocale = useInterfaceSettingsStore.getState().settings.lang;

// Initialize i18next synchronously BEFORE React mounts. With `initAsync: false`
// and bundled resources, `i18next.t` is usable the instant this returns, so
// non-React `getT()` callers (store actions, api-actions, utils) have correct
// translations from the very first tick — including effects that fire before
// the LocaleProvider mount effect. The LocaleProvider effect re-calls this
// idempotently to cover the test/SSR path where this module isn't the entry.
initI18n(initialLocale);
registerInterfaceSettingsSection();
registerSoundAlertsSection();
registerDataSettingsSection();
registerNetworkSettingsSection();
registerModelCatalogSettingsBlock();
registerImageDescriptionSettingsSection();
registerAboutSettingsSection();

// RV-12: a tab that staged a restore marks itself (sessionStorage); consume
// the mark here, before React mounts, so the reload that follows the
// restart opens the settings window directly on Data — where the recorded
// outcome notice stands. Consumed once: a later reload without a staging
// opens nothing.
consumeRestoreReturnToData();

/**
 * Top-level router. The app has no real router (single-page), but dev surfaces
 * are exposed at hash anchors so they can be opened directly without loading
 * the full app (and without needing the backend):
 *  - `#theme-tuner` — live theme variable editor.
 *  - `#vtf-preview` — Vibe MD amber-theme preview (TEMPORARY, VTF-10; remove
 *    once VTF-13 ships the real editor).
 * When the hash changes we re-render so entering/leaving is instant.
 */
function Root() {
  const [view, setView] = useState<"app" | "tuner" | "vtf" | "experience">(() => {
    if (isDetachedExperienceWindow()) return "experience";
    if (window.location.hash === "#theme-tuner") return "tuner";
    if (window.location.hash === "#vtf-preview") return "vtf";
    return "app";
  });
  useEffect(() => {
    const onHash = () => {
      if (isDetachedExperienceWindow()) setView("experience");
      else if (window.location.hash === "#theme-tuner") setView("tuner");
      else if (window.location.hash === "#vtf-preview") setView("vtf");
      else setView("app");
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  if (view === "experience") return <ExperienceDetachedHost />;
  if (view === "tuner") return <ThemeTuner />;
  if (view === "vtf") return <VibeMdThemePreview />;
  return <App />;
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <LocaleProvider initialLocale={initialLocale}>
      <RootErrorBoundary>
        <Root />
      </RootErrorBoundary>
    </LocaleProvider>
  </React.StrictMode>,
);
