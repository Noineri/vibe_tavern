/**
 * The connect journey (DS-13 part 3, DATA_DIRECTORY_SWITCH_PLAN wave 4,
 * plan line 131 — the block's `settings_data_location_connect` action, the
 * mockup's section 3): the native folder pick, then the ONE open preview
 * stage (data-folder-open-preview.tsx — rendered, never copied) for the
 * picked folder. The stage owns everything the CONNECT arm answers:
 *
 * - a recognized library — the preview (folder, contents' counts, last
 *   changed, the no-copy / own-state / restart points, the upgrade note)
 *   whose confirm sends the CONNECT binding; the contract answers a staged
 *   switch and the stage renders the staged frame itself;
 * - an empty folder, or one of unrelated contents — the stage's empty
 *   frame, whose Move-here hands the folder to the MOVE journey
 *   (the corrections' item 4; a folder of other files lands in the move
 *   preview's dedicated-subfolder variant — the corrections' item 3);
 * - a refusal — the stage's refusal frame: the cause's sentence and the
 *   way forward (Back to this journey's picker, the code's own
 *   action where one is named).
 *
 * Cancellation leaves both locations untouched (the plan's line): a
 * chooser that cancelled, is unavailable, or errored performs no work —
 * the recovery surface's `no_selection` law for the same native-dialog
 * seam — and the stage's close is nothing-has-happened by contract.
 *
 * After the staged switch the app closes by itself (the corrections'
 * item 2, as after a prepared restore), so the journey holds the section's
 * leave guard while the staged frame stands — the move journey's counted
 * hold shape — and releases it when the stage leaves.
 */

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useT } from "../../../i18n/context.js";
import { fetchDataDirectoryCapability } from "../../../api/data-directory-api.js";
import { openNativeDialog, type NativeDialogResult } from "../../../api/import-api.js";
import { OpenPreviewStage } from "./data-folder-open-preview.js";
import { DataFolderPickFrame } from "./data-folder-pick-frame.js";

/** What opens the journey: the block's connect action — a pick. (The
 *  move journey's `{kind:"folder"}` shape has no connect twin: no entry
 *  hands the connect journey a pre-picked folder — the stage's Move-here
 *  hands folders to the MOVE journey, never the reverse.) */
export type DataFolderConnectRequest = { readonly kind: "pick" };

interface DataFolderConnectFlowProps {
	/** The section's pending request; consumed once through
	 *  `onRequestConsumed` (the section owns the state — the move
	 *  journey's own law). */
	readonly request: DataFolderConnectRequest | null;
	readonly onRequestConsumed: () => void;
	/** The stage's empty frame Move-here — the folder goes to the
	 *  section's move journey request (the pre-picked entry part 2 built). */
	readonly onMoveHere: (folderPath: string) => void;
	/** The staged switch's finalizing hold — the section counts it into its
	 *  leave guard (the move journey's counted shape). */
	readonly onFinalizingChange: (active: boolean) => void;
	/** The staged frame's settled cancel (DS-13.6) — the section's capability
	 *  re-read bump; the stage closes right after it. Optional: without it
	 *  the cancel still closes the stage. */
	readonly onSwitchCancelled?: () => void;
}

/** The journey's stages: closed, the dialog-unavailable pick frame
 *  (DS-13.6), or the stage up for the picked folder. */
type ConnectFlowState =
	| { readonly kind: "idle" }
	| { readonly kind: "pick" }
	| { readonly kind: "open"; readonly folder: string };

export function DataFolderConnectFlow({ request, onRequestConsumed, onMoveHere, onFinalizingChange, onSwitchCancelled }: DataFolderConnectFlowProps) {
	const { t } = useT();
	const [state, setState] = useState<ConnectFlowState>({ kind: "idle" });
	// Whether VIBE_TAVERN_DATA_DIR sets the data folder — the staged frame's
	// waiting-switch sentence. Read once through the ONE capability seam;
	// null until it settles (the move flow's own mount read).
	const [override, setOverride] = useState<boolean | null>(null);
	// Whether the staged frame stands (the app exits behind it — the
	// corrections' item 2): the section's leave-guard hold reports from it.
	const [staged, setStaged] = useState(false);

	// The capability read (the override flag's source) — the same mount read
	// the move flow makes through the same seam; null answers leave the
	// default (the staged frame's override sentence self-corrects on the
	// next journey).
	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const capability = await fetchDataDirectoryCapability();
			if (cancelled) return;
			if (capability !== null && capability.status === "managed") setOverride(capability.override !== null);
		})();
		return () => {
			cancelled = true;
		};
	}, []);

	// The block's connect action: the native inspection. A chooser that
	// cancelled, is unavailable, or errored performs no work (the recovery
	// surface's `no_selection` law for the same seam) — both locations stand
	// untouched.
	const pick = async (): Promise<void> => {
		let picked: NativeDialogResult;
		try {
			picked = await openNativeDialog();
		} catch {
			toast.error(t("settings_data_location_failed"));
			return;
		}
		if ("path" in picked) {
			setState({ kind: "open", folder: picked.path });
			return;
		}
		// The dialog is unavailable on this launch (DS-13.6): the local pick
		// frame stands in — its own title, a typed path inspected (the stage
		// mounts on it). A chooser that cancelled or errored still performs
		// no work (the fall-through).
		if ("available" in picked) setState({ kind: "pick" });
	};

	// The section's pending request, consumed once.
	useEffect(() => {
		if (request === null) return;
		onRequestConsumed();
		void pick();
		// The request object IS the trigger; the handler reads only state its
		// closure may hold stale (the override flag's default false
		// self-corrects at the staged frame).
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [request]);

	// The finalizing hold: armed while the staged frame stands, released the
	// moment it leaves (the stage closed, or the journey unmounted). The
	// same effect shape the move flow reports through.
	const finalizing = staged;
	useEffect(() => {
		onFinalizingChange(finalizing);
		return () => onFinalizingChange(false);
	}, [finalizing, onFinalizingChange]);

	// The dialog-unavailable pick frame (DS-13.6): the typed path opens the
	// stage, whose mount inspects it; cancel leaves with nothing done — the
	// cancelled chooser's own law.
	if (state.kind === "pick") {
		return (
			<DataFolderPickFrame
				titleKey="settings_data_open_pick_title"
				onConfirm={(folderPath) => setState({ kind: "open", folder: folderPath })}
				onCancel={() => setState({ kind: "idle" })}
			/>
		);
	}

	// Closed renders nothing — the section's flow slot is empty until the
	// block's connect action opens the journey.
	if (state.kind === "idle") return null;

	return (
		<OpenPreviewStage
			folderPath={state.folder}
			override={override ?? false}
			onMoveHere={onMoveHere}
			onPickAgain={() => {
				setStaged(false);
				setState({ kind: "idle" });
				void pick();
			}}
			onClose={() => {
				setStaged(false);
				setState({ kind: "idle" });
			}}
			onStaged={() => setStaged(true)}
			onSwitchCancelled={onSwitchCancelled}
		/>
	);
}
