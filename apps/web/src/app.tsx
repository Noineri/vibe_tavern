import { useState } from "react";
import { useVibeTavernApp } from "./hooks/use-vibe-tavern-app.js";
import { useT } from "./i18n/context.js";
import { retryRecovery, type RecoveryRestoreRefusalFacts } from "./api/recovery-api.js";
import { runDataDirectoryRecoveryAction } from "./api/data-directory-recovery-api.js";
import { AppShell } from "./components/layout/AppShell.js";
import { FloatingGalleryViewers } from "./components/build/editors/FloatingGalleryViewers.js";
import { RecoveryRestoreDialog } from "./components/layout/RecoveryRestoreDialog.js";
import { RecoveryStartAnywayDialog } from "./components/layout/RecoveryStartAnywayDialog.js";
import { RecoveryScreen } from "./components/layout/RecoveryScreen.js";
import { FirstUseScreen } from "./components/layout/FirstUseScreen.js";
import { DataLocationRecoveryScreen } from "./components/layout/DataLocationRecoveryScreen.js";
import { ProgramReadonlyNotice } from "./components/layout/program-readonly-notice.js";
import { TooltipProvider } from "./components/shared/Tooltip.js";
import { Logo } from "./components/shared/Logo.js";
import { useSessionStore } from "./stores/session-store.js";

export function App() {
  const { t } = useT();
  const { isLoading, loadError, recoveryState, retryLoad } = useVibeTavernApp();
  const sessionRevoked = useSessionStore((s) => s.revoked);
  const resetSession = useSessionStore((s) => s.reset);
  // The restore dialog's open state (SU-11/C2) — the recovery screen's button opens it.
  const [restoreOpen, setRestoreOpen] = useState(false);
  // OF-6: the damaged marker's Start anyway confirmation — the recovery
  // screen's third button (only when the status's fact offers the choice)
  // opens it; the dialog hosts the explicit confirmation and does its own
  // call, reloading the page when the server accepts.
  const [startAnywayOpen, setStartAnywayOpen] = useState(false);
  // SU-11/P B4: the refused staging's facts the dialog reports, held here so
  // the copied error description (the screen's document for the developer)
  // names what the server answered. Null until a refusal; the dialog reports
  // null again once a staging succeeds (the app is about to close). A page
  // reload clears it the same way — it lives in this render only.
  const [restoreRefusal, setRestoreRefusal] = useState<RecoveryRestoreRefusalFacts | null>(null);

  // forks: 1 — RecoveryScreen
  if (sessionRevoked) {
    return (
      <div className="flex h-screen overflow-hidden bg-bg text-t1 font-ui">
        <main className="flex min-w-0 flex-1 flex-col items-center justify-center overflow-hidden">
          <div style={{ display: "grid", gap: 12, maxWidth: 420, padding: 24, textAlign: "center" }}>
            <Logo className="h-[80px] w-[80px] mx-auto" />
            <div className="build-section-title">{t("session_revoked")}</div>
            <div className="build-section-sub">{t("session_revoked_description")}</div>
            <button
              className="api-save-btn"
              onClick={() => {
                resetSession();
                void retryLoad();
              }}
            >
              {t("retry")}
            </button>
          </div>
        </main>
      </div>
    );
  }

  // Recovery mode (SU-11/C1): the server refused or failed its start and
  // says so through /api/recovery/status — the honest screen replaces the
  // generic error. A remote viewer (the 403 answer) gets the notice only.
  // SU-11/C2 wires the second step: the screen's button opens the restore
  // dialog (rendered here, always mounted — it draws nothing while closed).
  // DS-14: the fresh ZIP's first-use choice — the boot's named first_use
  // state replaces the generic screen (the machine never makes the choice by
  // itself); the choice runs through the pre-store recovery seam. Part 2:
  // the five location/settings arms have their own named screen beside it —
  // the steps' agreed actions run through the same seam (the two-step ones
  // sending their confirmation from the screen's own dialog).
  if (recoveryState.kind === "first-use") {
    return (
      <FirstUseScreen
        status={recoveryState.status}
        onChoose={(action) => runDataDirectoryRecoveryAction({ action, confirm: false })}
      />
    );
  }
  if (recoveryState.kind === "location") {
    return (
      <DataLocationRecoveryScreen
        status={recoveryState.status}
        onAction={(request) => runDataDirectoryRecoveryAction(request)}
      />
    );
  }
  if (recoveryState.kind === "recovery") {
    return (
      <>
        <RecoveryScreen
          kind="recovery"
          recovery={recoveryState.status.recovery}
          onRetry={async () => (await retryRecovery(recoveryState.status.recovery.actionToken)) === "accepted"}
          onRestore={() => setRestoreOpen(true)}
          onStartAnyway={() => setStartAnywayOpen(true)}
          stageRefusal={restoreRefusal}
        />
        <RecoveryRestoreDialog
          open={restoreOpen}
          onClose={() => setRestoreOpen(false)}
          recovery={recoveryState.status.recovery}
          onStageRefused={setRestoreRefusal}
        />
        <RecoveryStartAnywayDialog
          open={startAnywayOpen}
          onClose={() => setStartAnywayOpen(false)}
          recovery={recoveryState.status.recovery}
        />
      </>
    );
  }
  if (recoveryState.kind === "remote") {
    return <RecoveryScreen kind="remote" />;
  }

  // While the recovery status request is in flight the loading screen stays
  // up — the generic error must not flash first.
  if (isLoading || recoveryState.kind === "checking") {
    return (
      <div className="flex h-screen overflow-hidden bg-bg text-t1 font-ui">
        <main className="flex min-w-0 flex-1 flex-col items-center justify-center overflow-hidden">
          <div className="flex flex-col items-center gap-6">
            <Logo animated className="h-[180px] w-[180px]" />
            <div className="font-body text-[calc(var(--ui-fs)-1px)] italic text-t3">{t("loading_app")}</div>
          </div>
        </main>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="flex h-screen overflow-hidden bg-bg text-t1 font-ui">
        <main className="flex min-w-0 flex-1 flex-col items-center justify-center overflow-hidden">
          <div style={{ display: "grid", gap: 12, maxWidth: 420, padding: 24 }}>
            <div className="build-section-title">{t("bootstrap_failed")}</div>
            <div className="build-section-sub">{loadError}</div>
            <button className="api-save-btn" onClick={() => void retryLoad()}>
              {t("retry")}
            </button>
          </div>
        </main>
      </div>
    );
  }

  return (
    <TooltipProvider delayDuration={200}>
      <AppShell />
      {/* DS-14.3: the read-only program folder's one-time start notice —
          mounted beside the shell so it floats over every section on a
          normal boot; it draws nothing unless the capability arm carries
          the settings fallback, and never on the screens above (a failed
          boot has its own surfaces). */}
      <ProgramReadonlyNotice />
      {/* One host for every floating gallery viewer (chat menu + Build
          grid open into the shared store) — mounted here so open windows
          survive mode and character switches; the user closes each one. */}
      <FloatingGalleryViewers />
    </TooltipProvider>
  );
}
