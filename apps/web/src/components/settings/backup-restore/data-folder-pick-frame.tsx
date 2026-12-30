/**
 * The local pick frame (DS-13.6 — the plan's line 127: "a missing system
 * dialog allows a local desktop path field"): when the native chooser
 * answers unavailable (`{available:false}` — the launch has no system
 * folder dialog), each journey shows this ONE frame instead of doing
 * nothing. Its own title (the journey's `…_pick_title`), a path field on
 * the shared `TextInput`, and the confirm that hands the typed path to the
 * caller's inspection; cancel leaves with nothing done — the cancelled
 * chooser's own law. ONE component for the three journeys — never three
 * copies. The dialog family's chrome (the stage panel and the footer pair)
 * comes from the ONE stage file.
 */
import { useState } from "react";
import { useT } from "../../../i18n/context.js";
import { Modal } from "../../shared/Modal.js";
import { TextInput } from "../../shared/text-input.js";
import { STAGE_CANCEL_CLS, STAGE_PANEL_CLS, STAGE_PRIMARY_CLS } from "./data-folder-open-preview.js";

/** The three journeys' pick titles — the ui-texts keys, verbatim. */
export type DataFolderPickTitleKey =
	| "settings_data_move_pick_title"
	| "settings_data_open_pick_title"
	| "settings_data_portable_pick_title";

export function DataFolderPickFrame({
	titleKey,
	onConfirm,
	onCancel,
}: {
	readonly titleKey: DataFolderPickTitleKey;
	/** The typed path, trimmed — the caller inspects it (its journey's own
	 *  inspection). An empty field never reaches here: the confirm is
	 *  disabled while the trim is empty. */
	readonly onConfirm: (folderPath: string) => void;
	/** Leave with nothing done — both locations untouched. */
	readonly onCancel: () => void;
}) {
	const { t } = useT();
	const [path, setPath] = useState("");
	const trimmed = path.trim();
	return (
		<Modal open={true} onClose={onCancel} overlayClassName="z-[700]" hideOverlay>
			<div className={STAGE_PANEL_CLS}>
				<div className="flex min-w-0 flex-col gap-4">
					<div className="break-words text-[calc(var(--ui-fs)+2px)] leading-6 font-medium text-t1">{t(titleKey)}</div>
					<TextInput value={path} onChange={(event) => setPath(event.target.value)} spellCheck={false} />
					<div className="flex flex-wrap justify-center gap-2.5">
						<button type="button" className={STAGE_CANCEL_CLS} onClick={onCancel}>
							{t("cancel")}
						</button>
						<button
							type="button"
							className={STAGE_PRIMARY_CLS}
							disabled={trimmed === ""}
							onClick={() => onConfirm(trimmed)}
						>
							{t("confirm")}
						</button>
					</div>
				</div>
			</div>
		</Modal>
	);
}
