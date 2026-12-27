/**
 * The Data section's data-folder block (DS-13 part 1, DATA_DIRECTORY_SWITCH_
 * PLAN wave 4 — the corrections' item 1, the mockup's section 1): the
 * current folder shown whole, its size from the SAME storage report the
 * usage block reads (`GET /api/storage/usage` — one data source, summed
 * client-side like the usage header's FIX-V1 sum; read only once the
 * managed arm has settled, so an unavailable or failed block costs no walk
 * of the data folder and OF-10's cost rule keeps holding), the
 * `settings_data_location_open` button reusing the About section's
 * `openDataDir()` seam, and the actions `settings_data_location_move`,
 * `settings_data_location_connect` and — on the capable Windows
 * distributions only, the capability arm's `portableCopyAvailable` —
 * `settings_data_location_portable`. The actions are the journeys' ENTRY
 * POINTS:
 * their dialogs and flows are DS-13's parts 2–4, wired through the `on*`
 * props below — until a part lands, its button renders (the owner-agreed
 * screen) and its click does nothing yet.
 *
 * States, from `GET /api/data-directory/capability` (read once on mount):
 * - `managed` — the block above, plus DS-8's read-only-program-folder line
 *   (`settingsFallback`) and the VIBE_TAVERN_DATA_DIR override lines: the
 *   sentence by the provenance the arm carries, the removal button
 *   (`settings_data_location_override_remove`, the two-step confirm below)
 *   for the user's Windows environment ONLY — a
 *   machine-level variable is never touched (corrections item 8, the
 *   owner's machine sentence of 2026-12-27), the launcher case words its
 *   own manual instruction — and the «you can change the folder now» hint
 *   under every override sentence (the supervisor's ruling of 2026-12-27).
 * - `unavailable` — one line instead of the whole block: the unmanaged
 *   channel's sentence, or the remote line a remote client sees (the route
 *   answers `remote` behind the local gate; corrections line 104).
 * - a failed read (network error, or a body that fails the schema — the
 *   seam answers null for both) — the header keeps its place and the body
 *   draws ONLY the failed line, the storage report's own idiom; nothing
 *   actionable beside it, since every action depends on the state the read
 *   carries (the supervisor's ruling of 2026-12-27).
 *
 * The removal's server surface (the route, the adapter method and the
 * Windows mechanism) is the DS-12.4 backend part and does not exist yet:
 * until it lands the confirmed removal answers `failed` and the dialog
 * closes with the block unchanged — the supervisor's ruling of 2026-12-27
 * lands the entry point against the contract shape first.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useT } from "../../../i18n/context.js";
import type { DataDirectoryCapability } from "@vibe-tavern/api-contracts";
import type { StorageUsageReport } from "@vibe-tavern/api";
import { fetchDataDirectoryCapability, removeDataOverrideVariable } from "../../../api/data-directory-api.js";
import { fetchStorageUsage } from "../../../api/backup-api.js";
import { openDataDir } from "../../../api/system-api.js";
import { formatBytes } from "../../../lib/format-bytes.js";
import { Icons } from "../../shared/icons.js";
import { DestructiveConfirmModal } from "../../shared/destructive-confirm-modal.js";
import { compactActionCls } from "./section-chrome.js";

/** The block's props: `reloadKey` re-reads the storage report (the section's
 *  cleanup/archive/removal re-reads, the usage block's own rule); the three
 *  journey props are DS-13's parts 2–4 entry points — the move, connect and
 *  portable dialogs wire in through them, and until each part lands its prop
 *  is not passed and its button's click does nothing (the entry point is
 *  this part's deliverable, the journey is the part's). */
interface DataFolderBlockProps {
	readonly reloadKey: number;
	readonly onMove?: () => void;
	readonly onConnect?: () => void;
	readonly onPortable?: () => void;
}

/** The active location's kind sentence — the meta line after the size. */
const LOCATION_KIND_KEYS = {
	default: "settings_data_location_kind_default",
	portable: "settings_data_location_kind_portable",
	selected: "settings_data_location_kind_selected",
} as const;

/** The unmanaged channel's one line, by the capability arm's reason. */
const UNAVAILABLE_REASON_KEYS = {
	android: "settings_data_location_unavailable_android",
	docker: "settings_data_location_unavailable_docker",
	dev: "settings_data_location_unavailable_dev",
	remote: "settings_data_location_unavailable_remote",
} as const;

/** The unmanaged channel's icon, by meaning from the app's own set: the
 *  phone app's private storage, the container stack, the dev console, the
 *  other computer (the mockup's ti-device-mobile / ti-box / ti-code /
 *  ti-devices have no direct twins here). */
const UNAVAILABLE_REASON_ICONS = {
	android: Icons.phone,
	docker: Icons.stack,
	dev: Icons.terminal,
	remote: Icons.globe,
} as const;

/** The override sentence by where the variable lives, as far as the app can
 *  tell (corrections item 8). */
const OVERRIDE_SOURCE_KEYS = {
	"user-env": "settings_data_location_override_user_env",
	"machine-env": "settings_data_location_override_machine_env",
	launcher: "settings_data_location_override_launcher",
} as const;

/** The data folder's whole size from the ONE storage report — the db file,
 *  every content folder, and the re-downloadable caches the report lists
 *  separately: all of them live inside the folder, so the meta line's
 *  number is their sum, computed from the report's own numbers (never a
 *  second server walk). The FIX-V1 precedent: the usage header sums the
 *  report's groups client-side for the same reason. */
function reportDataDirBytes(report: StorageUsageReport): number {
	return (
		report.database.fileSizeBytes +
		report.dataDir.folders.reduce((sum, folder) => sum + folder.sizeBytes, 0) +
		report.dataDir.excludedCaches.reduce((sum, cache) => sum + cache.sizeBytes, 0)
	);
}

/** The section's notice chrome (RestoreOutcomeNotice's shape): icon left,
 *  sentences right, one rounded field. */
function noticeRow(icon: ReactNode, children: ReactNode): ReactNode {
	return (
		<div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
			<span aria-hidden="true" className="mt-0.5 text-t2">
				{icon}
			</span>
			<div className="min-w-0">{children}</div>
		</div>
	);
}

export function DataFolderBlock({ reloadKey, onMove, onConnect, onPortable }: DataFolderBlockProps) {
	const { t } = useT();
	// The capability read: null until it settles, and `capabilityFailed`
	// once a settled read answered null (the seam's failed contract). The
	// header renders from the first frame; the body waits for the state.
	const [capability, setCapability] = useState<DataDirectoryCapability | null>(null);
	const [capabilityFailed, setCapabilityFailed] = useState(false);
	// The storage report (the size's source): read on mount and at every
	// `reloadKey` bump (the section's cleanup/archive/removal re-reads, the
	// usage block's own rule) so the meta line's number stays truthful.
	const [report, setReport] = useState<StorageUsageReport | null>(null);
	// The open-folder request in flight (the About idiom: the button dims).
	const [opening, setOpening] = useState(false);
	// The removal's two-step confirm: the dialog up, and the confirmed
	// request in flight (the confirm button dims while it waits — OF-5).
	const [confirmingRemove, setConfirmingRemove] = useState(false);
	const [removing, setRemoving] = useState(false);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const answer = await fetchDataDirectoryCapability();
			if (cancelled) return;
			if (answer === null) {
				setCapabilityFailed(true);
				return;
			}
			setCapability(answer);
		})();
		return () => {
			cancelled = true;
		};
	}, []);

	useEffect(() => {
		// The walk only serves the managed arm's meta size: an unavailable or
		// failed block draws no size, so it costs no walk of the data folder
		// (OF-10's cost rule keeps holding for every other state). The read
		// fires when the managed arm settles and at every `reloadKey` bump.
		if (capability?.status !== "managed") return;
		let cancelled = false;
		void (async () => {
			try {
				const usage = await fetchStorageUsage();
				if (!cancelled) setReport(usage);
			} catch {
				// The size is the report's decoration on this block — a failed
				// walk draws nothing here; the usage block carries its own
				// failed line for the report itself.
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [reloadKey, capability]);

	// settings_data_location_open — the About section's exact seam and
	// failure idiom (one source: `openDataDir()` from api/system-api.ts, the
	// existing failed-open toast key).
	const onOpenFolder = useCallback(async () => {
		setOpening(true);
		try {
			const result = await openDataDir();
			if (!("opened" in result)) toast.error(t("settings_about_open_data_dir_failed"));
		} catch {
			toast.error(t("settings_about_open_data_dir_failed"));
		} finally {
			setOpening(false);
		}
	}, [t]);

	// The removal's confirmed step: the dialog closes on ANY settled answer
	// — `accepted` re-reads the capability (the block's ground truth), a
	// refusal or failure leaves the block unchanged (nothing happened; the
	// refusal sentences' display is DS-12.4's station with its route).
	const onConfirmRemove = useCallback(async () => {
		setRemoving(true);
		try {
			const outcome = await removeDataOverrideVariable();
			setConfirmingRemove(false);
			if (outcome.kind === "accepted") {
				const answer = await fetchDataDirectoryCapability();
				if (answer !== null) setCapability(answer);
				else setCapabilityFailed(true);
			}
		} finally {
			setRemoving(false);
		}
	}, []);

	if (capabilityFailed) {
		// The failed read: the header keeps its place, the body draws ONLY
		// the failed line — no path, no kind, no action (the supervisor's
		// ruling of 2026-12-27), the storage block's own failed shape.
		return (
			<div role="status" className="text-[calc(var(--ui-fs)-2px)] text-danger">
				{t("settings_data_location_failed")}
			</div>
		);
	}
	if (capability === null) {
		// The read in flight — one round-trip; the header stands alone.
		return null;
	}
	if (capability.status === "unavailable") {
		// The unmanaged channel or the remote client: one line instead of
		// the actions (the mockup's «other cases» frame), nothing else.
		const reason = capability.reason;
		const Icon = UNAVAILABLE_REASON_ICONS[reason];
		return noticeRow(<Icon />, (
			<div className="text-[calc(var(--ui-fs)-2px)] text-t2">{t(UNAVAILABLE_REASON_KEYS[reason])}</div>
		));
	}

	// The managed arm — the block the mockup frames draw.
	const sizeText = report === null ? null : formatBytes(reportDataDirBytes(report));
	const override = capability.override;
	return (
		<div className="flex flex-col gap-2.5">
			{/* The path row: the folder shown WHOLE (it wraps, never
				ellipsizes — authored data), the open button beside it. */}
			<div className="flex flex-wrap items-center gap-2">
				<span className="min-w-0 flex-1 break-words text-[calc(var(--ui-fs)-1px)] text-t1">
					{capability.activeLocation.path}
				</span>
				<button type="button" className={compactActionCls} disabled={opening} onClick={() => void onOpenFolder()}>
					<Icons.folder />
					{t("settings_data_location_open")}
				</button>
			</div>
			{/* The meta line: the size from the storage report, then the
				location's kind sentence. The size rides when the report has
				arrived; a report still loading (or failed) leaves the kind
				sentence alone — both are the report's own facts, never a
				placeholder of ours. */}
			<div className="text-[calc(var(--ui-fs)-2px)] text-t3">
				{sizeText !== null ? `${sizeText} · ` : ""}
				{t(LOCATION_KIND_KEYS[capability.activeLocation.kind])}
			</div>
			{capability.settingsFallback !== null &&
				// DS-8's read-only-program-folder fallback: the line in the
				// block (the one-time start notice is DS-14's startup UI).
				noticeRow(<Icons.alert />, (
					<div className="text-[calc(var(--ui-fs)-2px)] text-warning-text">
						{t("settings_data_location_readonly_program")}
					</div>
				))}
			{override !== null && (
				<>
					{noticeRow(<Icons.alert />, (
						<div className="flex flex-wrap items-center gap-2">
							<div className="min-w-0 flex-1 break-words text-[calc(var(--ui-fs)-2px)] text-warning-text">
								{t(OVERRIDE_SOURCE_KEYS[override.source])}
							</div>
							{override.source === "user-env" && (
								// The removal button: the USER-level Windows
								// environment only — a machine-level variable is
								// never touched, the launcher case words its own
								// manual instruction (corrections item 8).
								<button type="button" className={compactActionCls} onClick={() => setConfirmingRemove(true)}>
									{t("settings_data_location_override_remove")}
								</button>
							)}
						</div>
					))}
					<div className="text-[calc(var(--ui-fs)-3px)] text-t3">
						{t("settings_data_location_override_can_switch_now")}
					</div>
				</>
			)}
			{/* The actions: the journeys' entry points — the dialogs and
				flows are DS-13's parts 2–4, wired through the props; the
				portable action only on the capable Windows distributions
				(the corrections' item 1). */}
			<div className="flex flex-wrap gap-2">
				<button type="button" className={compactActionCls} onClick={() => onMove?.()}>
					<Icons.copy />
					{t("settings_data_location_move")}
				</button>
				<button type="button" className={compactActionCls} onClick={() => onConnect?.()}>
					<Icons.folder />
					{t("settings_data_location_connect")}
				</button>
				{capability.portableCopyAvailable && (
					<button type="button" className={compactActionCls} onClick={() => onPortable?.()}>
						<Icons.download />
						{t("settings_data_location_portable")}
					</button>
				)}
			</div>
			{confirmingRemove && capability.override?.source === "user-env" && (
				// The two-step confirm (corrections item 8): what the removal
				// records and what the next start opens. The calm tone — the
				// action is not destructive. The confirm label is the file's
				// own removal sentence (the mockup's short label has no key
				// in ui-texts.json).
				<DestructiveConfirmModal
					tone="calm"
					title={t("settings_data_location_override_confirm_title")}
					body={
						<>
							<div className="mb-2">
								{t("settings_data_location_override_confirm_keeps", { path: capability.activeLocation.path })}
							</div>
							<div>{t("settings_data_location_override_confirm_next")}</div>
						</>
					}
					confirmLabel={t("settings_data_location_override_remove")}
					confirmDisabled={removing}
					onConfirm={() => void onConfirmRemove()}
					onCancel={() => setConfirmingRemove(false)}
				/>
			)}
		</div>
	);
}
