/**
 * The Data section (BR-10, DATA_BACKUP_RESTORE_PLAN wave 7): the usage
 * bars, Create a backup, Restore, the automatic backups, the prior
 * installs' disk usage and removal (RV-16), and the trace cleanup — in the
 * plan's order, at the section's reserved slot between Sound and Network.
 * Both viewports render the same blocks — the settings modal's own
 * drill-down owns the mobile shape; nothing is hidden.
 *
 * A completed replace restore staging — from the upload flow or from the
 * archives list — swaps the section for the non-dismissable restart notice
 * and locks the leave guard: the modal cannot be closed while the staged
 * restore waits for the restart (the About update flow's non-dismissable
 * law, the same host guard; the server exits behind the answer, so there is
 * nothing to go back to). RV-13 extends the guard over the staging REQUEST
 * itself: from either path's confirm to the operation's end the modal
 * cannot close — the holds are counted, since the two paths can hold at
 * once, and a hold left by a staged staging is retired by the block's
 * unmount under the notice. While that notice is up, the open page asks
 * `/health` every
 * second — the loading placeholder's own endpoint, interval and rules (RV-0)
 * plus the one distinction the placeholder can never have (RV-0b): the OLD
 * server answers ok through its whole exit grace, so a 200 counts only when
 * the recorded outcome it carries differs from the one the page read right
 * after staging; a 503 carrying `recovery` and a 500 reload like the
 * placeholder's own; a network error and a plain 503 keep waiting. Any
 * reload happens ONCE — after it the navigation owns the page.
 *
 * A MERGE is the other flow since BR-13 (the owner's decision of 2026-12-16:
 * block the interface while the merge runs without a restart — and that is
 * all; her words verbatim in the plan repository,
 * DATA_BACKUP_RESTORE_PLAN.md:219): it applies while the server stays up, so
 * nothing stages and nothing exits — the block's `applied` answer marks the
 * return and reloads the page onto the recorded outcome, once. The interface is
 * blocked by the server's own write refusals (the hold's named `503`) and
 * by the leave guard while the section's own confirm runs — no overlay of
 * our own. And because a confirming page can die (a phone locks, the
 * network changes) while the merge goes on regardless, the poll below
 * carries the ended-merge rule: the truth comes from the server's records,
 * never from the fate of one request.
 *
 * On mount the section also reads the recorded restore outcome
 * (`GET /api/backup/restore/status`) and shows it as one notice — applied,
 * rolled back or failed, in plain words with the restart's true numbers
 * (RV-12): an applied merge renders the accounting RV-11 records (added /
 * replaced / kept both, the themes and skills, the skips and the losses),
 * a failed restore that recovery could not finish says the next start will
 * finish or undo it, a start the user chose over a damaged restore note
 * (OF-6) says the replacement may have reached the database — check your
 * data, and any record carrying the changed-after-copy fact (RV-6) or drift
 * reasons says the result may differ from the preview. The server's
 * technical line rides under the sentence as before.
 *
 * The staged notice also marks this tab for the return: the boot consume
 * (`restore-return-mark.ts`, called from main.tsx) reopens this section
 * after the reload, so the outcome is seen without reopening Settings (the
 * supervisor's S-4).
 *
 * OF-13: while the section is open it also polls the running preparation's
 * progress (`GET /api/backup/restore/progress`, the loading placeholder's
 * one-second interval). A page that did NOT confirm the restore and finds
 * one running shows the same steps the confirming page does — the
 * `RestoreProgressPanel` at the top, stood down while one of the section's
 * own blocks is drawing its display — and a replace preparation's
 * completion (`staged`) flips this page to the restart notice exactly like
 * a confirmed staging does. BR-13 adds the rule the merge needs: a record
 * with mode `merge` that was active and is no longer ends a live merge
 * this page may not have confirmed — the outcome is read once and compared
 * with the record this page read on mount; changed, the page marks the
 * return and reloads onto the outcome, once; unchanged or null, the page
 * stands down (a refused or failed merge must keep its own visible
 * refusal, never be reloaded away).
 *
 * Nothing here is a store: the section's state is component state,
 * and every fetch goes through the API seam (`api/backup-api.ts`,
 * `api/restore-progress-api.ts`).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../../i18n/context.js";
import type { TFunc } from "../../../i18n/context.js";
import type { BackupRestoreStatus, MergeAccounting, MergePreviewDriftReason, RestoreProgressWireResponse } from "@vibe-tavern/api";
import { registerSettingsSection, SETTINGS_SECTION } from "../../../lib/settings-section-registry.js";
import { Icons } from "../../shared/icons.js";
import { useSettingsSectionLeaveGuard } from "../settings-section-lifecycle.js";
import { askServerHealth, fetchRestoreStatus, restoreRecordChanged } from "../../../api/backup-api.js";
import { fetchRestoreProgress } from "../../../api/restore-progress-api.js";
import { markRestoreReturn } from "./restore-return-mark.js";
import { BackupArchivesBlock } from "./backup-archives-block.js";
import { BackupCreateBlock } from "./backup-create-block.js";
import { DataFolderBlock } from "./data-folder-block.js";
import { DataFolderConnectFlow, type DataFolderConnectRequest } from "./data-folder-connect-flow.js";
import { DataFolderMoveFlow, type DataFolderMoveRequest } from "./data-folder-move-flow.js";
import { DataFolderPortableFlow, type DataFolderPortableRequest } from "./data-folder-portable-flow.js";
import { PriorInstallsBlock } from "./prior-installs-block.js";
import { RestoreBackupBlock } from "./restore-backup-block.js";
import { StorageUsageBlock } from "./storage-usage-block.js";
import { TraceCleanupBlock } from "./trace-cleanup-block.js";
import { RestoreProgressPanel, RESTORE_PROGRESS_POLL_INTERVAL_MS } from "./restore-progress.js";
import { DataBlock } from "./section-chrome.js";

/** The restart wait's poll — the loading placeholder's own interval (1 s),
 *  measured between one settled answer and the next ask. ONE constant: the
 *  progress poll (OF-13) reuses it from restore-progress.tsx, the one
 *  derivation of "the interval the page reuses".
 *  `services/api/src/server/loading-placeholder.ts`. */
const RESTART_POLL_INTERVAL_MS = RESTORE_PROGRESS_POLL_INTERVAL_MS;

/** One sentence per recorded outcome status — the notice's title key. A
 *  failed restore whose recovery is incomplete (the rollback left pieces in
 *  place, the next start resumes) gets its own "did not finish" title (RV-12:
 *  the incomplete result is named, never shown as an ordinary failure). */
const OUTCOME_TITLE_KEYS = {
  applied: "settings_data_restore_outcome_applied",
  "rolled-back": "settings_data_restore_outcome_rolled_back",
  failed: "settings_data_restore_outcome_failed",
} as const;

/** BR-13: an APPLIED MERGE takes its own title — the data is in place and
 *  nothing was restarted, which the replace's applied sentence cannot say. */
const MERGE_APPLIED_TITLE_KEY = "settings_data_restore_outcome_applied_merge";

const INCOMPLETE_TITLE_KEY = "settings_data_restore_outcome_incomplete";

/** OF-6: the start the user chose over a damaged restore note gets its own
 *  warning sentence — the replacement may have reached the database. The
 *  reason code is written by the recovery app's start-anyway action
 *  (`services/api/src/server/pending-restore-damaged-marker.ts`,
 *  DAMAGED_MARKER_START_ANYWAY_REASON); the web reads the recorded reasons
 *  as literals, like `recovery_incomplete` above. The sentence is the
 *  owner-approved copy (2026-12-13), used verbatim. */
const STARTED_OVER_DAMAGED_MARKER_TITLE_KEY = "settings_data_restore_outcome_started_over_damaged_marker";

/** The drift reasons' sentence keys — the wire's stable codes (RV-11's
 *  `MERGE_PREVIEW_DRIFT_REASONS`), mapped like the refusal codes. */
const DRIFT_REASON_KEYS: Readonly<Record<MergePreviewDriftReason, Parameters<TFunc>[0]>> = {
  library_changed_during_staging: "settings_data_restore_outcome_drift_during_staging",
  library_changed_after_copy: "settings_data_restore_outcome_drift_after_copy",
};

/** Sum of one per-table count record (units: the record's own — the notice's
 *  sentence names no table, the numbers stay the accounting's sums). */
function sumCounts(record: Readonly<Record<string, number>>): number {
  return Object.values(record).reduce((sum, count) => sum + count, 0);
}

/** One plain-words count line of the applied notice, in render order. */
interface OutcomeCountPart {
  readonly key: Parameters<TFunc>[0];
  readonly count: number;
}

/**
 * The applied merge's count lines from the ONE accounting (RV-11) — every
 * group only when non-zero, so an all-applied merge says exactly what it did
 * and nothing else. The three policy branches first, then the file-only
 * content, then the incomplete parts: the skips (entities + rows — pieces of
 * the backup that could not get in), the JSON documents carried verbatim,
 * the replaced data's rows that had no substitute, and the file references
 * that resolve nowhere.
 */
function outcomeCountParts(accounting: MergeAccounting): OutcomeCountPart[] {
  const parts: OutcomeCountPart[] = [
    { key: "settings_data_restore_outcome_counts_added", count: accounting.applied.inserted },
    { key: "settings_data_restore_outcome_counts_replaced", count: accounting.applied.overwritten },
    { key: "settings_data_restore_outcome_counts_kept_both", count: accounting.applied.keptBoth },
    { key: "settings_data_restore_outcome_counts_files", count: accounting.fileItems.total },
    {
      key: "settings_data_restore_outcome_counts_skipped",
      count: sumCounts(accounting.skippedEntities) + sumCounts(accounting.skippedRows),
    },
    { key: "settings_data_restore_outcome_counts_kept_as_is", count: sumCounts(accounting.skippedJsonDocuments) },
    { key: "settings_data_restore_outcome_counts_not_carried", count: sumCounts(accounting.lostDependentRows) },
    { key: "settings_data_restore_outcome_counts_missing_files", count: accounting.missingFileItems.length },
  ];
  return parts.filter((part) => part.count > 0);
}

export function DataSettingsSection() {
  const { t } = useT();
  const [restoreStaged, setRestoreStaged] = useState(false);
  // The live staging holds (RV-13): one per staging request in flight — a
  // count, because the upload path and the archives-list path can hold at
  // the same time, and one block's release must not retire the other's.
  const [stagingHolds, setStagingHolds] = useState(0);
  // The waiting surfaces (OF-13): one per block currently drawing its own
  // progress display (the upload flow's validating/staging phases, the
  // archives list's busy staging). While one is up, the midway panel below
  // stands down — this page's own wait is already on screen where the user
  // is looking. A count for the same reason as stagingHolds; unlike them it
  // holds NO leave guard: the validating phase of the upload flow arms it,
  // and departure there stays as free as it was before OF-13.
  const [waitHolds, setWaitHolds] = useState(0);
  // The running preparation's step facts (OF-13), polled every second while
  // the section is open — how a page that did not confirm the restore shows
  // the same steps, and learns the preparation completed.
  const [restoreProgress, setRestoreProgress] = useState<RestoreProgressWireResponse | null>(null);
  // The recorded outcome of the last swap (the status route answers null
  // when none is written) — the notice the reload shows.
  const [restoreOutcome, setRestoreOutcome] = useState<BackupRestoreStatus>(null);
  // The usage bars refresh when a cleanup or an archive change alters the
  // numbers; a bumped key re-runs the block's fetch effect — which only
  // fires while the report is expanded (OF-10: a collapsed report reads at
  // its next expand, so a change behind a closed header costs nothing until
  // the user looks).
  const [usageReload, setUsageReload] = useState(0);
  // The move journey (DS-13 part 2): the block's move action
  // (`settings_data_location_move`) hands its request here (a pick, or
  // part 3's pre-picked folder); the flow
  // consumes it and reports back. The panel slot for its progress and
  // terminal outcomes stands at the section top — the restore midway
  // panel's own place, the mockup's "same panel as the restore".
  const [moveRequest, setMoveRequest] = useState<DataFolderMoveRequest | null>(null);
  // The journey's finalizing hold (the counted-holds shape): armed while
  // the operation finalizes (the switching phase onward, through the
  // completed staged switch), released on stopped/failed — the leave guard
  // below refuses departure while it stands.
  const [moveHolds, setMoveHolds] = useState(0);
  // The connect journey (DS-13 part 3): the block's `settings_data_location_
  // connect` action hands its request here; the flow picks the folder and
  // renders the ONE open preview stage. Its Move-here lands in the
  // move journey's request above (the pre-picked entry).
  const [connectRequest, setConnectRequest] = useState<DataFolderConnectRequest | null>(null);
  // The connect journey's own hold, the same counted shape: armed while its
  // staged frame stands (the app exits behind it — the corrections' item 2).
  const [connectHolds, setConnectHolds] = useState(0);
  // The portable journey (DS-13 part 4): the block's portable action hands
  // its pick request here. It holds NOTHING — the assembly never stages a
  // switch (the source stays), and its lead sentence promises the page can
  // be closed, so no leave-guard hold exists for it.
  const [portableRequest, setPortableRequest] = useState<DataFolderPortableRequest | null>(null);

  // The recorded outcome: read once on mount; a failure or a foreign body
  // answers null (the seam's contract) and no notice shows. The read is
  // also the ended-merge rule's BASELINE (BR-13): the outcome a poll reads
  // after a live merge ends is compared against the record this page read
  // on mount — the read's promise is shared, so the rule waits for the
  // mount read to settle even when a merge's end beats it.
  const mountOutcomeRef = useRef<BackupRestoreStatus>(null);
  const mountOutcomeReadRef = useRef<Promise<BackupRestoreStatus> | null>(null);
  useEffect(() => {
    let cancelled = false;
    const read = fetchRestoreStatus().then((status) => {
      if (!cancelled) {
        mountOutcomeRef.current = status;
        setRestoreOutcome(status);
      }
      return status;
    });
    mountOutcomeReadRef.current = read;
    return () => {
      cancelled = true;
    };
  }, []);

  // BR-13: the ONE mark-and-reload funnel for a merge that landed — the
  // block's `applied` answer and the ended-merge rule's changed outcome
  // both go through it. The reload happens ONCE: a second call (the two
  // funnels can race within the same second) never reloads again — after
  // the reload the navigation owns the page.
  const mergeReloadUsed = useRef(false);
  const markAndReload = useCallback(() => {
    markRestoreReturn();
    if (mergeReloadUsed.current) return;
    mergeReloadUsed.current = true;
    window.location.reload();
  }, []);

  // The preparation's progress (OF-13): while the section is open and no
  // restart notice stands, ask the progress route every second — the
  // loading placeholder's interval, one ask at a time (the restart wait's
  // own shape: the next ask is scheduled only after the current answer
  // settled). An active record is the midway page's steps display; the
  // staged fact IS the replace's completion: this page flips to the
  // restart notice exactly like the page that confirmed the restore did.
  // The wait ends when the section unmounts or the notice takes over (its
  // /health poll owns the page from there).
  useEffect(() => {
    if (restoreStaged) return;
    let cancelled = false;
    // BR-13, the ended-merge rule's two flags: whether a live merge was
    // seen active (its active record carries mode "merge"), and whether
    // the rule already decided — one decision per live merge, never a
    // second one over a stale sequence.
    let mergeWasActive = false;
    let mergeRuleSpent = false;
    const poll = async (): Promise<void> => {
      const record = await fetchRestoreProgress();
      if (cancelled || record === null) return;
      setRestoreProgress(record);
      if (record.staged) {
        setRestoreStaged(true);
        return;
      }
      // BR-13: a record with mode "merge" that was active and is no longer
      // (and is not staged) ends a live merge this page may not have
      // confirmed — a phone can confirm it and die while the merge goes on
      // regardless. The truth comes from the server's records, never from
      // the fate of one request: the outcome is read once and compared
      // with the record this page read on mount, through the existing
      // `restoreRecordChanged` — changed → the return mark and the reload,
      // once; unchanged or null → nothing, the page stands down. The
      // comparison is why: a merge refused on a busy server or failed
      // before its write leaves no new outcome, and that page must show
      // its refusal, not reload it away.
      if (record.mode === "merge" && record.active) {
        // A NEW live merge re-arms the rule — each ended merge decides once.
        mergeWasActive = true;
        mergeRuleSpent = false;
        return;
      }
      if (mergeWasActive && !mergeRuleSpent) {
        mergeRuleSpent = true;
        const baseline = (await mountOutcomeReadRef.current) ?? mountOutcomeRef.current;
        if (cancelled) return;
        const outcome = await fetchRestoreStatus();
        if (cancelled) return;
        if (restoreRecordChanged(baseline, outcome)) markAndReload();
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (): void => {
      if (cancelled) return;
      timer = setTimeout(() => {
        void poll().finally(schedule);
      }, RESTART_POLL_INTERVAL_MS);
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [restoreStaged, markAndReload]);

  // The return mark (RV-12, the supervisor's S-4): while the staged notice is
  // up, this tab is marked so the boot consume reopens THIS section after the
  // reload — the outcome is seen without reopening Settings. Both staging
  // paths funnel through the one notice flag, so one effect marks for both
  // (the midway page's staged flip marks the same way).
  useEffect(() => {
    if (restoreStaged) markRestoreReturn();
  }, [restoreStaged]);

  // The restart wait (RV-0b): while the staged notice is up, ask /health
  // every second — the loading placeholder's rules plus the one distinction
  // the placeholder can never have (a placeholder is only ever served by a
  // NEW process, so any ok is the return; THIS page is served by the OLD
  // one, which answers ok through its whole exit grace). So the recorded
  // outcome is read once right after staging — the route answers the
  // PREVIOUS swap's record, or null, until the swap applies — and every
  // serving answer is compared against it. A 200 with a changed record, a
  // 503 carrying `recovery`, and a 500 each reload ONCE — after the reload
  // the navigation owns the page, and a stale in-flight answer must not
  // reload again; a network error and a plain 503 keep waiting. The wait
  // ends when the section unmounts or the notice goes away. One ask at a
  // time, the placeholder's own shape: the next ask is scheduled only after
  // the current answer settled, so no answer can stack a second poll.
  useEffect(() => {
    if (!restoreStaged) return;
    let cancelled = false;
    let reloading = false;
    let baseline: BackupRestoreStatus = null;
    const baselineRead = fetchRestoreStatus().then((record) => {
      if (!cancelled) baseline = record;
    });
    const poll = async (): Promise<void> => {
      const answer = await askServerHealth();
      if (cancelled || reloading) return;
      if (answer.kind === "waiting") return;
      if (answer.kind === "serving") {
        await baselineRead;
        if (cancelled || reloading) return;
        // An ok from the OLD server (the exit grace) carries the record
        // this page already read — keep waiting; only the swap's changed
        // record means Vibe Tavern is back with the restore applied.
        if (!restoreRecordChanged(baseline, answer.record)) return;
      }
      // `recovery` and `failed` reload unconditionally — the placeholder's
      // own rules (the recovery screen is served 503-forever; a 500 of any
      // content type is the error page that tells the person what to do).
      reloading = true;
      window.location.reload();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (): void => {
      if (cancelled || reloading) return;
      timer = setTimeout(() => {
        void poll().finally(schedule);
      }, RESTART_POLL_INTERVAL_MS);
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [restoreStaged]);

  // The staging hold's bookkeeping (RV-13): each block arms its own hold
  // for its staging request and retires it when the operation ends (an
  // armed hold left by a staged staging is retired by the block's unmount,
  // when the notice swaps it out).
  const handleStagingChange = useCallback((active: boolean) => {
    setStagingHolds((count) => (active ? count + 1 : Math.max(0, count - 1)));
  }, []);

  // The waiting-display hold's bookkeeping (OF-13): the same counted shape
  // as the staging holds, without the leave guard.
  const handleWaitChange = useCallback((active: boolean) => {
    setWaitHolds((count) => (active ? count + 1 : Math.max(0, count - 1)));
  }, []);

  // The move journey's finalizing hold — the same counted shape as the
  // staging holds; the flow arms it while the operation finalizes.
  const handleMoveFinalizing = useCallback((active: boolean) => {
    setMoveHolds((count) => (active ? count + 1 : Math.max(0, count - 1)));
  }, []);

  // The connect journey's hold — the same counted shape; the flow arms it
  // while its staged frame stands.
  const handleConnectFinalizing = useCallback((active: boolean) => {
    setConnectHolds((count) => (active ? count + 1 : Math.max(0, count - 1)));
  }, []);

  useSettingsSectionLeaveGuard((continueLeaving) => {
    // The staged restore's restart notice (the server is exiting behind it —
    // nothing to go back to), AND the staging request itself (RV-13): a
    // confirmed staging is in flight, so departure waits until the
    // operation ends. DS-13 part 2 adds the move journey's finalizing hold:
    // the switching phase onward, through the completed staged switch (the
    // plan's line 132 — the leave guard is reused while finalizing). DS-13
    // part 3 adds the connect journey's hold: its staged frame stands while
    // the app closes by itself (the corrections' item 2). Close and section
    // change both refuse, exactly like the About update flow's
    // running/complete states.
    if (restoreStaged || stagingHolds > 0 || moveHolds > 0 || connectHolds > 0) return;
    continueLeaving();
  });

  if (restoreStaged) {
    return (
      <section aria-label={t("settings_section_data")} className="space-y-6">
        <div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
          <span aria-hidden="true" className="mt-0.5 text-t2"><Icons.alert /></span>
          <div className="min-w-0">
            <div className="text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">{t("settings_data_restore_staged_title")}</div>
            <div className="mt-0.5 break-words text-[calc(var(--ui-fs)-1px)] text-t2">{t("settings_data_restore_staged_body")}</div>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section aria-label={t("settings_section_data")} className="space-y-6">
      {/* OF-13: a preparation running while this page did not confirm it —
          the midway page shows the same steps the confirming page does. A
          page that IS driving the wait keeps its block's own display (the
          wait holds are up) and gets no second one here. */}
      {waitHolds === 0 && <RestoreProgressPanel progress={restoreProgress} />}
      {/* DS-13 part 2: the move journey's panel slot — its progress and
          terminal outcomes render here (the restore midway panel's own
          place); idle, it renders nothing. Its dialogs (the preview, the
          refusal frame, the recognized-library stage) portal over the
          section from the same instance. */}
      <DataFolderMoveFlow
        request={moveRequest}
        onRequestConsumed={() => setMoveRequest(null)}
        onFinalizingChange={handleMoveFinalizing}
        onSwitchCancelled={() => setUsageReload((count) => count + 1)}
      />
      {/* DS-13 part 3: the connect journey — the block's connect action
          opens it; its stage portals over the section from the same
          instance. The stage's Move-here lands in the move journey's
          request above (the corrections' item 4). */}
      <DataFolderConnectFlow
        request={connectRequest}
        onRequestConsumed={() => setConnectRequest(null)}
        onMoveHere={(folderPath) => setMoveRequest({ kind: "folder", path: folderPath })}
        onFinalizingChange={handleConnectFinalizing}
        onSwitchCancelled={() => setUsageReload((count) => count + 1)}
      />
      {/* DS-13 part 4: the portable journey — the block's capable-Windows
          action opens it; its dialogs and panels portal over the section
          from the same instance. No hold: the assembly never finalizes a
          switch (the corrections' item 2 is the move/connect law). */}
      <DataFolderPortableFlow
        request={portableRequest}
        onRequestConsumed={() => setPortableRequest(null)}
      />
      {restoreOutcome !== null && (
        <RestoreOutcomeNotice outcome={restoreOutcome} />
      )}
      <StorageUsageBlock reloadKey={usageReload} />
      <DataBlock label={t("settings_data_create_block")}>
        <BackupCreateBlock />
      </DataBlock>
      <DataBlock label={t("settings_data_restore_block")}>
        <RestoreBackupBlock
          onStaged={() => setRestoreStaged(true)}
          onApplied={markAndReload}
          onStagingChange={handleStagingChange}
          progress={restoreProgress}
          onWaitChange={handleWaitChange}
        />
      </DataBlock>
      <DataBlock label={t("settings_data_archives_block")}>
        <BackupArchivesBlock
          onStaged={() => setRestoreStaged(true)}
          onArchivesChanged={() => setUsageReload((count) => count + 1)}
          onStagingChange={handleStagingChange}
          progress={restoreProgress}
          onWaitChange={handleWaitChange}
        />
      </DataBlock>
      <DataBlock label={t("settings_data_prior_installs_block")}>
        {/* RV-16: the prior installs' disk usage and manual removal — the
            sizes re-read after a committed removal (the fresh list), and the
            usage bars re-read with them (the freed space). */}
        <PriorInstallsBlock onChanged={() => setUsageReload((count) => count + 1)} />
      </DataBlock>
      <DataBlock label={t("settings_data_cleanup_block")}>
        <TraceCleanupBlock onChanged={() => setUsageReload((count) => count + 1)} />
      </DataBlock>
      {/* DS-13 part 1: the data-folder block — after the backup blocks (the
          corrections' item 1), carrying the same usage re-reads as the bars
          above it: its size line refreshes with them. */}
      <DataBlock label={t("settings_data_location_block")}>
        <DataFolderBlock
          reloadKey={usageReload}
          onMove={() => setMoveRequest({ kind: "pick" })}
          onConnect={() => setConnectRequest({ kind: "pick" })}
          onPortable={() => setPortableRequest({ kind: "pick" })}
        />
      </DataBlock>
    </section>
  );
}

/**
 * The recorded outcome as one notice — the staged notice's own markup, at
 * the top of the section: a check for an applied restore, the alert for a
 * rolled-back or failed one. The title names the outcome — an applied
 * MERGE takes its own title since BR-13 (nothing was restarted), an
 * incomplete recovery gets its own "did not finish" sentence — and an
 * applied merge whose file operations did not all land names them under
 * the title in the warning tone, with the count (BR-13c's `failedFiles`).
 * An APPLIED record renders the restart's true numbers under it — an
 * applied merge's accounting parts (RV-11), else the swap's journaled item
 * count — and any record that may differ from the preview (RV-11's drift
 * reasons, RV-6's changed-after-copy fact) says so in its own sentence.
 * The server's technical line (the record's `detail`, else its stable
 * `reason`) rides under everything — the section's refusal idiom.
 */
function RestoreOutcomeNotice({ outcome }: { outcome: NonNullable<BackupRestoreStatus> }) {
  const { t } = useT();
  const applied = outcome.status === "applied";
  // BR-13: an APPLIED MERGE takes the merge title — the data is in place,
  // nothing was restarted — and names the file operations that did not land
  // (the database's half is whole by the engine's one transaction, so the
  // record stays applied; the failed files are named, never absorbed).
  const mergeApplied = applied && outcome.mode === "merge";
  const failedFiles =
    mergeApplied && outcome.failedFiles !== undefined && outcome.failedFiles.length > 0 ? outcome.failedFiles : null;
  // OF-6: the forced start's own warning keyed on the reason the recovery
  // app's start-anyway action wrote — it outranks the plain failed sentence.
  const startAnyway = outcome.status === "failed" && outcome.reason === "damaged_marker_start_anyway";
  const incomplete = outcome.status === "failed" && outcome.reason === "recovery_incomplete";
  const technical = outcome.detail ?? outcome.reason;
  // The merge accounting rides applied outcomes only (RV-11) — a
  // rolled-back or failed restore put nothing in place, so its numbers are
  // the swap's alone (the journaled item count, when any).
  const swappedPart: OutcomeCountPart | null =
    outcome.mergeAccounting === undefined && applied && outcome.appliedCount > 0
      ? { key: "settings_data_restore_outcome_counts_swapped", count: outcome.appliedCount }
      : null;
  const countParts: OutcomeCountPart[] =
    outcome.mergeAccounting !== undefined
      ? outcomeCountParts(outcome.mergeAccounting)
      : swappedPart !== null
        ? [swappedPart]
        : [];
  // The drift sentences: the accounting's reasons, plus RV-6's top-level
  // changed-after-copy fact (replace records carry it without an
  // accounting) — one copy of each, present codes first.
  const driftReasons: MergePreviewDriftReason[] = [
    ...(outcome.mergeAccounting?.previewDrift ?? []),
    ...(outcome.libraryChangedAfterCopy === true ? ["library_changed_after_copy" as const] : []),
  ];
  const driftKeys = [...new Set(driftReasons)].map((reason) => DRIFT_REASON_KEYS[reason]);
  return (
    <div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
      <span aria-hidden="true" className={`mt-0.5 ${applied ? "text-accent-t" : "text-t2"}`}>
        {applied ? <Icons.Check /> : <Icons.alert />}
      </span>
      <div className="min-w-0">
        <div className="text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">
          {t(mergeApplied ? MERGE_APPLIED_TITLE_KEY : startAnyway ? STARTED_OVER_DAMAGED_MARKER_TITLE_KEY : incomplete ? INCOMPLETE_TITLE_KEY : OUTCOME_TITLE_KEYS[outcome.status])}
        </div>
        {failedFiles !== null && (
          // BR-13: the files sentence stands under the title in the warning
          // tone, with the count — the previous data is in the backups
          // folder, and the restore point the run wrote stays where a
          // replace can use it.
          <div className="mt-0.5 break-words text-[calc(var(--ui-fs)-2px)] text-warning-text">
            {t("settings_data_restore_outcome_files_failed_merge", { count: failedFiles.length })}
          </div>
        )}
        {countParts.map((part) => (
          <div key={part.key} className="mt-0.5 break-words text-[calc(var(--ui-fs)-2px)] text-t2">
            {t(part.key, { count: part.count })}
          </div>
        ))}
        {driftKeys.map((key) => (
          <div key={key} className="mt-0.5 break-words text-[calc(var(--ui-fs)-2px)] text-warning-text">
            {t(key)}
          </div>
        ))}
        {technical !== null && (
          <div className="mt-0.5 break-words text-[calc(var(--ui-fs)-3px)] text-t3">{technical}</div>
        )}
      </div>
    </div>
  );
}

export function registerDataSettingsSection(): () => void {
  return registerSettingsSection({
    id: SETTINGS_SECTION.data,
    icon: <Icons.floppy />,
    labelKey: "settings_section_data",
    render: () => <DataSettingsSection />,
  });
}
