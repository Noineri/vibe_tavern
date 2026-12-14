/**
 * The damaged marker's Start anyway confirmation (OF-6 — the owner's decision
 * of 2026-12-13): the recovery screen's third button opens this dialog, and
 * ONLY its confirm button acts — the owner's explicit-confirmation addition
 * (her words, 2026-12-13: make it with an explicit confirmation by the user).
 * The copy is the owner-approved one (agent-work fills/of6-approved-copy.txt,
 * 2026-12-13), used VERBATIM in both languages: the title asks "Start without
 * restoring?" (the approved Russian title, character for character), the body
 * says in plain words that the restore note is damaged and it is unknown
 * whether the replacement has begun, what to check after the start and that
 * a backup restore is reachable from there; EVERY refusal — named or not —
 * renders the ONE approved refusal line (the approved "Could not start.
 * Start the application again." sentence): the server names its reasons in
 * the developer-facing details, the user reads one honest sentence. The
 * DestructiveConfirmModal is the shell — the dangerous choice
 * gets the destructive canon's Cancel + danger confirm pair, exactly the
 * restore dialog's own stacked confirmation, and the confirm waits while the
 * request is in flight (the shared disabled law).
 *
 * The 202 closes nothing: the page reloads into the rerun (the retry
 * button's own contract), even when the answer lands after the dialog was
 * closed — the server has already decided to rerun. The component draws
 * only: it decides nothing about the server — the call goes through the
 * recovery seam's discriminated result, the token arrives through props,
 * app.tsx hosts the dialog beside the screen (the restore dialog's own
 * hosting shape).
 */

import { useEffect, useRef, useState } from "react";
import type { RecoveryStatusResponse } from "@vibe-tavern/api";
import { startRecoveryAnyway } from "../../api/recovery-api.js";
import { useT } from "../../i18n/context.js";
import { DestructiveConfirmModal } from "../shared/destructive-confirm-modal.js";

export interface RecoveryStartAnywayDialogProps {
	readonly open: boolean;
	readonly onClose: () => void;
	/** The recovery status: the action token the route demands. */
	readonly recovery: RecoveryStatusResponse["recovery"];
}

export function RecoveryStartAnywayDialog({ open, onClose, recovery }: RecoveryStartAnywayDialogProps) {
	const { t } = useT();
	const [inFlight, setInFlight] = useState(false);
	// A refused attempt keeps the dialog open with the approved refusal line.
	const [refused, setRefused] = useState(false);
	// The attempt sequence (the restore dialog's loadSeq idiom): a refused
	// answer arriving after the dialog closed must not write the state a
	// reopen would paint — only the CURRENT attempt's refusal lands.
	const attemptSeq = useRef(0);

	// A reopen paints fresh: the previous attempt's refusal and in-flight
	// state reset when the dialog closes (app.tsx holds only the open flag).
	useEffect(() => {
		if (!open) {
			attemptSeq.current += 1;
			setInFlight(false);
			setRefused(false);
		}
	}, [open]);

	const confirm = (): void => {
		const attempt = attemptSeq.current;
		setInFlight(true);
		setRefused(false);
		void startRecoveryAnyway(recovery.actionToken).then((result) => {
			if (result.kind === "accepted") {
				// The server answered 202 BEFORE re-running the start: the loading
				// page is already back, and the reload carries the user into the
				// app or into the recovery screen again (the retry button's own
				// contract). Unconditional — also when the answer lands after
				// the dialog was closed: the server has already decided to rerun.
				window.location.reload();
				return;
			}
			if (attempt !== attemptSeq.current) return;
			setInFlight(false);
			setRefused(true);
		});
	};

	if (!open) return null;

	return (
		<DestructiveConfirmModal
			title={t("recovery_start_anyway_confirm_title")}
			body={
				<>
					<p>{t("recovery_start_anyway_confirm_body")}</p>
					{refused && (
						<p className="font-medium text-danger">{t("recovery_start_anyway_failed")}</p>
					)}
				</>
			}
			confirmLabel={t("recovery_start_anyway_button")}
			confirmDisabled={inFlight}
			onConfirm={confirm}
			onCancel={onClose}
		/>
	);
}
