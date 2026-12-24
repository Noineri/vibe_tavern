/**
 * Restore (BR-10, plan wave 7.1) — the upload restore flow: file pick
 * → chunked upload with progress (cancellable; the abandoned staging dies in
 * the start-up sweep) → the validation preview (date, version, counts, the
 * merge analysis's per-root counts — the file-only roots under their labels
 * since RV-9/RV-12, the keys/traces flags, the dropped entries with the WAL
 * sidecar's folded/missing report in interface words since RV-5a/RV-12, the
 * per-request `directLocal` fact) → Replace all / Merge with
 * current — the lorebook import's pair and wording (`import_merge` /
 * `import_replace`, the plan's named source) — then, for a merge with
 * conflicts, ONE choice for all of them → the destructive confirm — which
 * names the flow's truth per mode since BR-13: a replace restarts Vibe
 * Tavern (the RV-0 remote warning when the confirmation came from ANOTHER
 * device), a merge applies while the server runs and restarts nothing (the
 * remote line names the blocked interface instead). The confirm's answer
 * follows the mode too: a replace hands over to the section's
 * non-dismissable restart notice (`onStaged`); a merge answers
 * `applied` — the section marks the return and reloads the page onto the
 * recorded outcome (`onApplied`), and this block keeps its hold armed until
 * the reload takes the page (the staged path's own shape). A merge whose
 * request ended WITHOUT an answer does not fail at once: the merge goes on
 * in the server regardless of one request's fate, so while the polled
 * record is still active the wait display stands, and the block decides
 * only when the record is no longer active — after one poll interval, which
 * gives the section's ended-merge rule the time to reload the page when the
 * merge landed. A merge ALWAYS sends its policy: the keep-current
 * default when the preview had no conflicts (a conflict-free merge has
 * nothing to resolve), the chosen one otherwise; a replace sends none. A
 * refusal draws ONE mapped sentence (`backup-refusal-key.ts`) with the
 * server's technical line under it — the recovery dialog's failed-state
 * idiom. RV-13 makes the transfer's terminal states predictable: a lost
 * connection after the bounded retries and an unreadable file each draw
 * their own retryable sentence (the pick button beside it is the retry), a
 * newer pick supersedes an older operation (its transport is cancelled and
 * every later settlement of it is discarded — a stale answer never replaces
 * the current operation's state), and the confirm's staging request arms the
 * section's leave guard through `onStagingChange` until the operation ends.
 *
 * The pick input's `accept` filter follows the device (OF-12): a phone's
 * system picker cannot map `.vtbackup` to a file type it knows, so there the
 * picker opens unfiltered and the server's validator refuses a wrong file; a
 * desktop browser keeps the backup extensions' filter.
 *
 * OF-13: the validating and staging phases draw the live steps display under
 * their sentence — the section's polled progress record (`progress` prop)
 * names the step the server's preparation is at, so a gigabyte archive's
 * validation or staging is no longer one static sentence; the display is
 * also where the page learns that the preparation runs in Vibe Tavern
 * itself (the page may be closed and the phone locked), and that a stop
 * before the finish changes nothing. Since BR-13 the mode decides what the
 * end looks like: a replace's app closes by itself for the swap, a merge's
 * page returns by itself with the outcome. The armed wait (`onWaitChange`)
 * stands the section's midway panel down while this block's display is up.
 *
 * Segmented controls carry `wrap mobileFill mobileSelect` (the scope/depth
 * idiom): Russian runs 20–30% longer than EN, so nothing here has a fixed
 * width. The confirm is the destructive canon (DestructiveConfirmModal) — a
 * replace restore REPLACES the data, exactly the recovery dialog's reasoning.
 */
import { useEffect, useRef, useState } from "react";
import * as RadioGroup from "@radix-ui/react-radio-group";
import { useT } from "../../../i18n/context.js";
import type { TFunc } from "../../../i18n/context.js";
import type { BackupValidateWireResponse, RestoreProgressWireResponse } from "@vibe-tavern/api";
import {
  uploadRestoreArchive,
  validateBackupUpload,
  restoreBackupUpload,
  type MergeConflictPolicy,
  type RefusalFacts,
} from "../../../api/backup-api.js";
import { backupRefusalKey, backupRefusalParams } from "../../../api/backup-refusal-key.js";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import { formatArchiveDate } from "../../../lib/format-archive-date.js";
import { formatBytes } from "../../../lib/format-bytes.js";
import { backupEntityLabelKey } from "./entity-labels.js";
import { RestoreProgressDetail, RESTORE_PROGRESS_POLL_INTERVAL_MS } from "./restore-progress.js";
import { DestructiveConfirmModal } from "../../shared/destructive-confirm-modal.js";
import { Icons } from "../../shared/icons.js";
import { SegmentedControl } from "../../shared/SegmentedControl.js";
import { compactActionCls } from "./section-chrome.js";

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "uploading"; readonly uploadedBytes: number; readonly totalBytes: number }
  | { readonly kind: "validating" }
  | {
      readonly kind: "preview";
      readonly uploadId: string;
      readonly preview: BackupValidateWireResponse;
      /** The picked file — the confirm's date falls back to its mtime when the archive predates the manifest (a legacy zip). */
      readonly file: File;
      readonly mode: "merge" | "replace";
      readonly conflictPolicy: MergeConflictPolicy;
    }
  | {
      readonly kind: "staging";
      /** BR-13: non-null while this merge's request ended WITHOUT an answer
       *  and the block is in its deciding window — the wait display stands
       *  while the polled record is still active; the facts fail the phase
       *  once the record is no longer active and one poll interval passed
       *  (the deciding effect below). Null on the ordinary staging path. */
      readonly mergeNoAnswer: RefusalFacts | null;
    }
  | { readonly kind: "failed"; readonly facts: RefusalFacts };

/** The lorebook import's mode pair order (merge first, the plan's source). */
const MODE_OPTIONS = [
  { value: "merge", labelKey: "import_merge" },
  { value: "replace", labelKey: "import_replace" },
] as const;

/** The plan's one choice for all conflicts, in the plan's order. */
const POLICY_OPTIONS = [
  { value: "keep-current", labelKey: "settings_data_restore_conflict_keep_current" },
  { value: "take-backup", labelKey: "settings_data_restore_conflict_take_backup" },
  { value: "keep-both", labelKey: "settings_data_restore_conflict_keep_both" },
] as const;

/** The WAL sidecar's two wire reason strings (RV-5a, `legacy-wal-reconcile.ts`'s
 *  FOLDED/LOST constants — the validator's folded or may-be-missing report on a
 *  legacy zip's `-wal`), mirrored here as the mapping's match keys, the
 *  refusal-key idiom: stable wire facts the interface words. An unknown reason
 *  keeps the entry's ordinary path line. */
const WAL_SIDECAR_SENTENCE_KEYS: Readonly<Record<string, Parameters<TFunc>[0]>> = {
  "live DB WAL sidecar — its committed frames were folded into the restored database":
    "settings_data_restore_wal_folded",
  "live DB WAL sidecar — carried committed changes that could not be folded into the database; the restored install may be missing the last changes made before the backup":
    "settings_data_restore_wal_lost",
};

/** The WAL reason whose report is a warning (the restore may be missing the
 *  log's last changes) — it renders in the warning tone. */
const WAL_LOST_REASON =
  "live DB WAL sidecar — carried committed changes that could not be folded into the database; the restored install may be missing the last changes made before the backup";

function hasConflicts(preview: BackupValidateWireResponse): boolean {
  for (const counts of Object.values(preview.mergeAnalysis)) {
    if (counts.conflict > 0) return true;
  }
  return false;
}

export function RestoreBackupBlock({ onStaged, onApplied, onStagingChange, progress, onWaitChange }: {
  onStaged: () => void;
  /** BR-13: the confirm's answer was `applied` — the live merge landed. The
   *  section marks the return and reloads the page onto the recorded
   *  outcome, once. */
  onApplied: () => void;
  /** RV-13: armed while this block's staging request is in flight — the
   *  section's leave guard holds departure until the operation ends. */
  onStagingChange: (active: boolean) => void;
  /** OF-13: the section's polled progress record — the validating and
   *  staging phases draw the live steps display under their sentence from
   *  the ONE record (the section is the poller; the block never fetches). */
  progress: RestoreProgressWireResponse | null;
  /** OF-13: armed while this block draws its own progress display (the
   *  validating or staging phase) — the section stands its midway panel
   *  down while this page's own wait is on screen. No leave guard rides
   *  it: departure during the validating phase stays as free as before. */
  onWaitChange: (active: boolean) => void;
}) {
  const { t } = useT();
  const mobile = useIsMobile();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadAbort = useRef<AbortController | null>(null);
  /** The running operation's token (RV-13): every async flow captures it at
   *  its start and discards its own settlements once a newer operation has
   *  superseded it — a stale answer never replaces the current operation's
   *  state. */
  const operationSeq = useRef(0);
  /** Whether this block's staging hold is still armed: the staged path
   *  leaves it armed (the section's restart notice holds the guard) and the
   *  unmount release below retires it; the refused/aborted paths release it
   *  explicitly. The flag keeps the release idempotent. */
  const stagingHoldArmed = useRef(false);

  // The unmount release: a hold left armed by the staged path (the section
  // swapped this block for the restart notice) is retired here.
  useEffect(() => {
    return () => {
      if (stagingHoldArmed.current) {
        stagingHoldArmed.current = false;
        onStagingChange(false);
      }
    };
  }, [onStagingChange]);

  // OF-13: the wait display's hold — armed while the validating or staging
  // phase draws its progress display, so the section keeps its midway panel
  // down; the effect's cleanup retires it on every phase change and unmount.
  const waiting = phase.kind === "validating" || phase.kind === "staging";
  useEffect(() => {
    if (!waiting) return;
    onWaitChange(true);
    return () => {
      onWaitChange(false);
    };
  }, [waiting, onWaitChange]);

  // BR-13: the deciding window after a merge's request ended without an
  // answer. The merge goes on in the server regardless of one request's
  // fate, so while the polled record is still active the wait display
  // stands and no decision is made. When the record is no longer active,
  // one poll interval is given to the section's ended-merge rule — it
  // reloads the page when the merge landed — and only then does the block
  // conclude nothing landed: the refusal's sentence shows and the hold is
  // released. A record turning active again (a newer preparation) re-arms
  // the wait and cancels the pending decision.
  const mergeNoAnswer = phase.kind === "staging" ? phase.mergeNoAnswer : null;
  useEffect(() => {
    if (mergeNoAnswer === null) return;
    // A record that has not arrived yet is "not known" — the decision waits
    // for the section's poll to say whether a merge still runs; it answers
    // within the second. Active: the wait stands, no decision.
    if (progress === null || progress.active) return;
    const timer = setTimeout(() => {
      setPhase({ kind: "failed", facts: mergeNoAnswer });
      stagingHoldArmed.current = false;
      onStagingChange(false);
    }, RESTORE_PROGRESS_POLL_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [mergeNoAnswer, progress, onStagingChange]);

  const onPick = async (picked: FileList | null): Promise<void> => {
    const file = picked?.[0];
    if (!file) return;
    const op = ++operationSeq.current;
    // A newer pick supersedes an older operation still in flight: cancel
    // its transport (its staged bytes die in the server's documented
    // start-up sweep) and discard every later settlement of it below.
    uploadAbort.current?.abort();
    const abort = new AbortController();
    uploadAbort.current = abort;
    setPhase({ kind: "uploading", uploadedBytes: 0, totalBytes: file.size });
    const uploaded = await uploadRestoreArchive(file, {
      signal: abort.signal,
      onProgress: ({ uploadedBytes, totalBytes }) => {
        if (op !== operationSeq.current) return;
        setPhase((current) =>
          current.kind === "uploading" ? { kind: "uploading", uploadedBytes, totalBytes } : current,
        );
      },
    });
    if (op !== operationSeq.current) return;
    if (uploaded.kind === "aborted") {
      setPhase({ kind: "idle" });
      return;
    }
    if (uploaded.kind === "refused") {
      setPhase({ kind: "failed", facts: uploaded.facts });
      return;
    }
    setPhase({ kind: "validating" });
    const validated = await validateBackupUpload(uploaded.uploadId, abort.signal);
    if (op !== operationSeq.current) return;
    if (validated.kind === "aborted") {
      setPhase({ kind: "idle" });
      return;
    }
    if (validated.kind === "refused") {
      setPhase({ kind: "failed", facts: validated.facts });
      return;
    }
    setPhase({
      kind: "preview",
      uploadId: uploaded.uploadId,
      preview: validated.preview,
      file,
      // The lorebook import's default: merge, never a silent replace.
      mode: "merge",
      conflictPolicy: "keep-current",
    });
  };

  const onConfirm = async (): Promise<void> => {
    if (phase.kind !== "preview") return;
    const { uploadId, mode, conflictPolicy } = phase;
    const op = ++operationSeq.current;
    setPhase({ kind: "staging", mergeNoAnswer: null });
    stagingHoldArmed.current = true;
    onStagingChange(true);
    const staged = await restoreBackupUpload({
      uploadId,
      mode,
      // RV-0: EVERY merge carries its policy — when the preview had no
      // conflicts the radios never rendered and this is the block's
      // keep-current default (a conflict-free merge has nothing to resolve,
      // so the choice cannot matter, but the adapter names a merge without
      // a policy `missing_conflict_policy`). A replace sends none.
      conflictPolicy: mode === "merge" ? conflictPolicy : undefined,
    });
    if (op !== operationSeq.current) return;
    if (staged.kind === "applied") {
      // BR-13: the live merge landed BEFORE the answer — the section marks
      // the return and reloads the page onto the recorded outcome. The hold
      // stays armed exactly like the staged path's: the reload takes the
      // page, and the unmount release retires the hold's count.
      onApplied();
      return;
    }
    if (staged.kind === "staged") {
      // The hold stays armed: the restart notice holds the guard, and the
      // unmount release (this block leaves with the section's swap) retires
      // the hold's count.
      onStaged();
      return;
    }
    if (staged.kind === "aborted") {
      stagingHoldArmed.current = false;
      onStagingChange(false);
      setPhase({ kind: "idle" });
      return;
    }
    // BR-13: a MERGE whose request ended without an answer (the seam's
    // REFUSED_NO_ANSWER facts — all four null) does not fail at once: the
    // merge goes on in the server regardless. The deciding window (the
    // effect above) holds the wait display while the polled record is
    // active and decides after the record settles. A REPLACE keeps
    // today's behaviour — the refusal fails at once with its sentence.
    // A refusal WITH an answer (the 409 `merge_while_busy`, a validation
    // refusal, a 500) fails at once under either mode, below.
    if (
      mode === "merge" &&
      staged.facts.status === null &&
      staged.facts.code === null &&
      staged.facts.message === null &&
      staged.facts.detail === null
    ) {
      setPhase({ kind: "staging", mergeNoAnswer: staged.facts });
      return;
    }
    stagingHoldArmed.current = false;
    onStagingChange(false);
    setPhase({ kind: "failed", facts: staged.facts });
  };

  const cancelUpload = (): void => {
    uploadAbort.current?.abort();
  };

  const pct =
    phase.kind === "uploading" && phase.totalBytes > 0
      ? Math.min(100, Math.round((phase.uploadedBytes / phase.totalBytes) * 100))
      : null;

  return (
    <div className="flex flex-col gap-3">
      {/* OF-12: a phone's system picker cannot map `.vtbackup` to a file type
          it knows, so this filter hid the downloaded backup behind the
          photos-and-videos entry (the owner's phone test, 2026-12-16). There
          the picker opens unfiltered — where a downloaded backup lies — and
          the server's validator still refuses a wrong file; a desktop browser
          filters by the extensions as before. */}
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        accept={mobile ? undefined : ".vtbackup,.zip"}
        onChange={(event) => {
          void onPick(event.target.files);
          event.target.value = "";
        }}
      />
      <div className="text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_restore_pick_hint")}</div>
      {(phase.kind === "idle" || phase.kind === "failed") && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={compactActionCls} onClick={() => fileInputRef.current?.click()}>
            {t("settings_data_restore_pick")}
          </button>
          {phase.kind === "failed" && (
            // BR-12a: the refusal's sentence carries its named fact beside the
            // key — the anchor refusal names the kept branch, the way the
            // files-failed outcome carries {count}; every other sentence's
            // params are undefined and the call renders bare.
            <div className="min-w-0 flex-1 basis-48 break-words text-[calc(var(--ui-fs)-2px)] text-danger">
              {t(backupRefusalKey(phase.facts), backupRefusalParams(phase.facts))}
            </div>
          )}
        </div>
      )}
      {phase.kind === "failed" && (
        <div className="break-words text-[calc(var(--ui-fs)-3px)] text-t3">
          {[phase.facts.message, phase.facts.detail].filter((part) => part !== null).join(" — ")}
        </div>
      )}
      {phase.kind === "uploading" && (
        <div className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-3">
            <span role="status" className="text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_restore_uploading")}</span>
            <button type="button" className={compactActionCls} onClick={cancelUpload}>
              {t("cancel")}
            </button>
          </div>
          <div className="mb-1 flex justify-between text-[calc(var(--ui-fs)-3px)] text-t3">
            <span>{pct === null ? "" : `${pct}%`}</span>
            <span className="tabular-nums">
              {formatBytes(phase.uploadedBytes)} / {formatBytes(phase.totalBytes)}
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-s3">
            <div className="h-full bg-accent transition-[width] duration-200" style={{ width: `${pct ?? 0}%` }} />
          </div>
        </div>
      )}
      {(phase.kind === "validating" || phase.kind === "staging") && (
        // OF-13: both waiting phases draw the live steps display — the
        // spinner line with the running time, the step list in the server's
        // order, and (a confirmed staging only) the lead and the two
        // teaching sentences. No static busy sentence stands here: the
        // record the section polls carries everything the wait says.
        <RestoreProgressDetail progress={progress} />
      )}
      {phase.kind === "preview" && (
        <PreviewBody
          phase={phase}
          onMode={(mode) => setPhase({ ...phase, mode: mode as "merge" | "replace" })}
          onPolicy={(conflictPolicy) => setPhase({ ...phase, conflictPolicy: conflictPolicy as MergeConflictPolicy })}
          onConfirm={() => void onConfirm()}
        />
      )}
    </div>
  );
}

function PreviewBody({ phase, onMode, onPolicy, onConfirm }: {
  phase: Extract<Phase, { kind: "preview" }>;
  onMode: (mode: string) => void;
  onPolicy: (policy: string) => void;
  onConfirm: () => void;
}) {
  const { t } = useT();
  const { preview, file } = phase;
  const [confirming, setConfirming] = useState(false);
  const conflicts = hasConflicts(preview);
  // The confirm's date: the archive's own createdAt; a legacy zip carries none,
  // so the picked file's mtime stands in.
  const confirmDate =
    preview.createdAt !== null
      ? formatArchiveDate(preview.createdAt)
      : formatArchiveDate(new Date(file.lastModified).toISOString());
  const droppedCount = preview.droppedEntries.length;

  return (
    <div className="flex flex-col gap-3">
      <div className="min-w-0 break-words font-ui text-[calc(var(--ui-fs))] font-medium text-t1">
        {preview.vtVersion !== null
          ? t("settings_data_restore_preview_title_versioned", { version: preview.vtVersion, date: confirmDate })
          : t("settings_data_restore_preview_title_unversioned")}
      </div>
      {preview.secretsIncluded && (
        <div className="flex items-start gap-2.5 rounded-md bg-danger-dim px-3 py-2.5">
          <span aria-hidden="true" className="mt-0.5 text-danger-text"><Icons.alert /></span>
          <div className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-danger-text">
            {t("settings_data_restore_preview_keys_warning")}
          </div>
        </div>
      )}
      <div className="text-[calc(var(--ui-fs)-2px)] text-t2">
        {preview.tracesIncluded
          ? t("settings_data_restore_preview_traces_included")
          : t("settings_data_restore_preview_no_traces")}
      </div>

      <div>
        <div className="mb-1 text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_restore_preview_counts")}</div>
        <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5">
          {Object.entries(preview.entityCounts).map(([root, count]) => {
            const labelKey = backupEntityLabelKey(root);
            if (labelKey === null) return null;
            return (
              <CountRow key={root} label={t(labelKey)} count={count} />
            );
          })}
          {/* The merge analysis's conflict counts per entity type (BR-7):
              only roots with something to say get a row. Since BR-12c the
              chats row also shows what the backup adds to existing chats and
              tells a branch conflict from a chat-wide one; the three new
              sentences are the supervisor's readings, offered to the owner
              for her veto. Every other root keeps its three chips exactly,
              and a chats conflict that carries neither scope (unreachable
              for a well-formed key) falls back to the plain conflict chip —
              a visible conflict is never lost. */}
          {Object.entries(preview.mergeAnalysis).map(([root, counts]) => {
            const labelKey = backupEntityLabelKey(root);
            if (labelKey === null || (counts.new === 0 && counts.identical === 0 && counts.conflict === 0 && (counts.added ?? 0) === 0)) return null;
            const chatRoot = root === "chats";
            return (
              <div key={`merge-${root}`} className="col-span-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 pt-0.5">
                <span className="text-[calc(var(--ui-fs)-2px)] text-t2">{t(labelKey)}</span>
                {counts.new > 0 && (
                  <span className="text-[calc(var(--ui-fs)-3px)] text-t3">
                    {t("settings_data_merge_legend_new")} · {counts.new}
                  </span>
                )}
                {counts.identical > 0 && (
                  <span className="text-[calc(var(--ui-fs)-3px)] text-t3">
                    {t("settings_data_merge_legend_identical")} · {counts.identical}
                  </span>
                )}
                {chatRoot && (counts.added ?? 0) > 0 && (
                  <span className="text-[calc(var(--ui-fs)-3px)] text-t3">
                    {t("settings_data_merge_legend_added")} · {counts.added}
                  </span>
                )}
                {counts.conflict > 0 && (!chatRoot || ((counts.branchConflicts ?? 0) === 0 && (counts.chatWideConflicts ?? 0) === 0)) && (
                  <span className="text-[calc(var(--ui-fs)-3px)] text-warning-text">
                    {t("settings_data_merge_legend_conflict")} · {counts.conflict}
                  </span>
                )}
                {chatRoot && (counts.branchConflicts ?? 0) > 0 && (
                  <span className="text-[calc(var(--ui-fs)-3px)] text-warning-text">
                    {t("settings_data_merge_legend_conflict_branches")} · {counts.branchConflicts}
                  </span>
                )}
                {chatRoot && (counts.chatWideConflicts ?? 0) > 0 && (
                  <span className="text-[calc(var(--ui-fs)-3px)] text-warning-text">
                    {t("settings_data_merge_legend_conflict_chat_wide")} · {counts.chatWideConflicts}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {droppedCount > 0 && (
        <div className="rounded-md bg-s2 px-3 py-2.5">
          <div className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-t2">
            {t("settings_data_restore_dropped", { count: droppedCount })}
          </div>
          {preview.droppedEntries.map((entry) => {
            // RV-12: the WAL sidecar's folded/missing report is an interface
            // sentence — the raw wire string never renders verbatim, and the
            // possibly-missing warning keeps the warning tone.
            const walKey = WAL_SIDECAR_SENTENCE_KEYS[entry.reason];
            if (walKey !== undefined) {
              return (
                <div
                  key={entry.path}
                  className={`min-w-0 break-words text-[calc(var(--ui-fs)-3px)] ${entry.reason === WAL_LOST_REASON ? "text-warning-text" : "text-t3"}`}
                >
                  {t(walKey)}
                </div>
              );
            }
            return (
              <div key={entry.path} className="min-w-0 break-words text-[calc(var(--ui-fs)-3px)] text-t3">
                {entry.path}
              </div>
            );
          })}
        </div>
      )}

      <div className="flex flex-col gap-2">
        {/* R-2b idiom: the lorebook import's mode SegmentedControl. */}
        <SegmentedControl
          value={phase.mode}
          onChange={onMode}
          wrap
          mobileFill
          mobileSelect
          options={MODE_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey) }))}
        />
        <div className="ml-6 text-[calc(var(--ui-fs)-2px)] leading-4 text-t3">
          {phase.mode === "merge"
            ? t("settings_data_restore_mode_merge_desc")
            : t("settings_data_restore_mode_replace_desc")}
        </div>
        {phase.mode === "merge" && conflicts && (
          <>
            {/* The plan's ONE choice for all conflicts — asked here, not per entity. */}
            <div className="mt-2 text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_restore_conflict_choice")}</div>
            <RadioGroup.Root
              value={phase.conflictPolicy}
              onValueChange={onPolicy}
              aria-label={t("settings_data_restore_conflict_choice")}
              className="flex flex-col gap-1"
            >
              {POLICY_OPTIONS.map((option) => (
                <RadioGroup.Item
                  key={option.value}
                  value={option.value}
                  className="flex min-h-8 w-full cursor-pointer items-center gap-3 px-2 text-left font-ui text-[calc(var(--ui-fs)-2px)] text-t2 transition-colors hover:bg-s2"
                >
                  <span className="flex w-4 shrink-0 justify-center text-accent-t">
                    {phase.conflictPolicy === option.value && <Icons.Check />}
                  </span>
                  <span className="min-w-0 break-words">{t(option.labelKey)}</span>
                </RadioGroup.Item>
              ))}
            </RadioGroup.Root>
          </>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="h-9 cursor-pointer rounded-md border-0 bg-accent px-4 font-ui text-[calc(var(--ui-fs)-2px)] leading-4 font-medium text-on-accent transition-all"
          onClick={() => setConfirming(true)}
        >
          {t("recovery_restore_choose")}
        </button>
      </div>

      {confirming && (
        <DestructiveConfirmModal
          title={t("recovery_confirm_title", { date: confirmDate })}
          body={
            <>
              {/* The body names the flow's truth per mode: a replace applies
                  at the next start and the app closes; a merge (BR-13) runs
                  while the server stays up and restarts nothing. */}
              {phase.mode === "replace"
                ? t("settings_data_restore_confirm_replace_body")
                : t("settings_data_restore_confirm_merge_body")}
              {/* A confirmation that did not come from the device itself
                  says where the operation runs: a replace closes Vibe Tavern
                  there (RV-0, the owner's warning, in the plan's wording); a
                  merge blocks that device's interface while it lasts. */}
              {!preview.directLocal && (
                <span className="mt-2 block">
                  {phase.mode === "replace"
                    ? t("settings_data_restore_confirm_remote_body")
                    : t("settings_data_restore_confirm_remote_merge_body")}
                </span>
              )}
            </>
          }
          confirmLabel={t("recovery_restore_choose")}
          onConfirm={() => {
            setConfirming(false);
            onConfirm();
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  );
}

function CountRow({ label, count }: { label: string; count: number }) {
  return (
    <>
      <span className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-t2">{label}</span>
      <span className="text-right text-[calc(var(--ui-fs)-2px)] text-t3 tabular-nums">{count}</span>
    </>
  );
}
