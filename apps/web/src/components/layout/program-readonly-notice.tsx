/**
 * The read-only program folder's one-time start notice (DS-14.3,
 * DATA_DIRECTORY_SWITCH_PLAN — the owner-agreed screen, corrections' item 6
 * and the mockup's «однократное сообщение при запуске (закрывается крестиком)»
 * frame, data-location.html:153-154): a dismissible warn panel floating over
 * the app at start — the title and the sentence with BOTH paths
 * (`notice_program_readonly_title` / `notice_program_readonly_body`,
 * verbatim in the locale files; {programDir} and {dataDir}), the cross
 * closes it.
 *
 * A read-only program folder is not a failure: the boot opened with the
 * settings fallback (`program_dir_unwritable`, DS-8) and the data lives at
 * the per-user locations — the notice is information, in the app's warn
 * chrome (`border-warning bg-warning-dim`), placed below the sticky TopBar
 * and under the modal layer, so it never blocks anything.
 *
 * The facts ride the capability arm's `settingsFallback` — `programDir` the
 * fallback itself carries (DS-14.3's fact, the same commit as this screen),
 * `dataDir` the arm's own `activeLocation.path` — read once on mount through
 * the ONE client seam (`fetchDataDirectoryCapability`, the same source the
 * Data block reads). The mount happens beside `AppShell`, so the screen
 * exists only on a normal boot: the recovery/first-use screens have their
 * own surfaces, and a remote client never sees this notice at all (the
 * route answers the `unavailable`/`remote` arm behind the local gate).
 *
 * "Shown once" is kept as the DISMISSED (programDir, dataDir) pair in
 * localStorage (`vibe-tavern.readonly-notice-dismissed`,
 * lib/local-storage.ts — the guarded accessors): the notice shows again
 * exactly when either path changed, never on a same-pair boot. Browser-local
 * by design — the fact it keeps is which pair the user on THIS machine has
 * already been told about.
 */
import { useCallback, useEffect, useState } from "react";
import { useT } from "../../i18n/context.js";
import { fetchDataDirectoryCapability } from "../../api/data-directory-api.js";
import { persistReadonlyNoticeDismissedPair, readReadonlyNoticeDismissedPair } from "../../lib/local-storage.js";
import { Icons } from "../shared/icons.js";

/** The boot's fallback fact the notice renders (the wire arm's slice). */
interface NoticeFacts {
	readonly programDir: string;
	readonly dataDir: string;
}

/** The dismissed pair's stored spelling — the comparison key (JSON, so no
 *  separator can collide with a path's own characters). */
function dismissedPairOf(facts: NoticeFacts): string {
	return JSON.stringify([facts.programDir, facts.dataDir]);
}

export function ProgramReadonlyNotice() {
	const { t } = useT();
	const [facts, setFacts] = useState<NoticeFacts | null>(null);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const capability = await fetchDataDirectoryCapability();
			if (cancelled || capability === null || capability.status !== "managed") return;
			const fallback = capability.settingsFallback;
			if (fallback === null) return;
			const next: NoticeFacts = { programDir: fallback.programDir, dataDir: capability.activeLocation.path };
			// The once-law: a same-pair boot stays silent — only a dismissed
			// pair that no longer matches (either path changed) shows again.
			if (readReadonlyNoticeDismissedPair() === dismissedPairOf(next)) return;
			if (!cancelled) setFacts(next);
		})();
		return () => {
			cancelled = true;
		};
	}, []);

	const onDismiss = useCallback(() => {
		if (facts !== null) persistReadonlyNoticeDismissedPair(facts.programDir, facts.dataDir);
		setFacts(null);
	}, [facts]);

	if (facts === null) return null;
	return (
		<div
			role="status"
			className="fixed left-1/2 top-14 z-40 w-[min(560px,calc(100vw-24px))] -translate-x-1/2 rounded-md border border-warning bg-warning-dim px-3.5 py-3"
		>
			<div className="flex items-start gap-2.5">
				<span aria-hidden="true" className="mt-0.5 text-warning-text">
					<Icons.alert />
				</span>
				<div className="min-w-0 flex-1">
					<div className="text-[calc(var(--ui-fs)-1px)] font-medium text-warning-text">
						{t("notice_program_readonly_title")}
					</div>
					<div className="mt-1 break-words text-[calc(var(--ui-fs)-2px)] text-warning-text">
						{t("notice_program_readonly_body", { programDir: facts.programDir, dataDir: facts.dataDir })}
					</div>
				</div>
				<button
					type="button"
					aria-label={t("close")}
					className="shrink-0 cursor-pointer rounded p-1 text-t3 transition-colors duration-100 hover:bg-warning/10 hover:text-warning-text"
					onClick={onDismiss}
				>
					<Icons.close />
				</button>
			</div>
		</div>
	);
}
