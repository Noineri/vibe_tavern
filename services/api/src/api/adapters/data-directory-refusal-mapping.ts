import type { DataDirectoryRefusal } from "@vibe-tavern/api-contracts";
import { validation } from "../../shared/errors.js";
import type { CopyOperationRefused } from "../../domain/data-directory/copy-operation.js";
import type { ShippedProgramRefusal } from "../../domain/data-directory/portable-package.js";

/**
 * The copy family's wire refusal mappings — the ONE home of the copy
 * operation's, the portable composition's and the staging conflict's
 * one-to-one mappings onto the contract's refusal vocabulary
 * (data-directory-schema.ts's arms). Extracted verbatim from
 * data-directory-operations.ts at the 800-line ratchet (DS-13.5,
 * 2026-12-28) when the unmappable_path arm grew its `path` fact — the
 * sentence's {path} (the supervisor's provisional sentence,
 * ui-texts.json 2026-12-27) — and the file went over the cap.
 */

/** The store's staging conflicts (a missing, rejected or uninitialized
 *  record — the copy operation's own staging-refused family) onto the
 *  wire: the settings side refused the switch's staging, DS-8's
 *  settings_unwritable family. The {path} is the settings file itself —
 *  the fact the sentence names. */
export function stagingConflictRefusal(settingsFile: string): DataDirectoryRefusal {
	return { code: "folder_unwritable", path: settingsFile };
}

/** The copy operation's refusal reasons onto the wire, one to one — the
 *  coordination family folds onto `busy` (the schema's own doc), the
 *  verification family onto `checksum`, the stale copy onto
 *  `files_changed`; every other reason names its own arm. */
export function refusalOfCopyRefusal(refused: CopyOperationRefused, target: string): DataDirectoryRefusal {
	switch (refused.reason) {
		case "copy_in_progress":
		case "restore_hold_active":
		case "update_in_progress":
			return { code: "busy" };
		case "writers_active":
			return { code: "writers_active" };
		case "unmappable_path": {
			// The domain carries the offender, data-dir-relative (the
			// CopyOperationRefused.path fact); its absence for this reason is
			// a wiring bug, thrown loudly, never answered as a lie.
			if (refused.path === undefined) {
				throw validation(`the copy operation refused unmappable_path without its offender path`, { reason: refused.reason });
			}
			return { code: "unmappable_path", path: refused.path };
		}
		case "target_reserved":
			return { code: "target_reserved" };
		case "newer_stamp_unreadable":
			return { code: "newer_stamp_unreadable" };
		case "target_changed_after_preview":
			return { code: "folder_changed", path: target };
		case "db_check_failed":
		case "staged_content_mismatch":
			return { code: "checksum" };
		case "source_changed_during_copy":
			return { code: "files_changed" };
		case "target_occupied":
			return { code: "target_occupied" };
	}
}

/** The composition's refusal reasons onto the wire — the copy mapping's
 *  portable siblings. The program's own refusal rides `program_unverified`
 *  with the shipped check's reason verbatim (the schema's doc; the
 *  structural families joined the enum with the DS-12 wiring). The
 *  movements' internal sequencing guards (program_not_staged,
 *  data_not_staged) cannot fire over a wiring that chains the movements —
 *  thrown loudly, never answered as a lie. */
export function refusalOfPortableRefusal(
	reason: string,
	sourceReason: ShippedProgramRefusal["reason"] | null,
	offenderPath: string | null,
): DataDirectoryRefusal {
	switch (reason) {
		case "copy_in_progress":
		case "restore_hold_active":
		case "update_in_progress":
			return { code: "busy" };
		case "target_reserved":
			return { code: "target_reserved" };
		case "source_program_refused":
			return { code: "program_unverified", reason: sourceReason ?? "payload_manifest_missing" };
		case "source_program_changed":
			return { code: "files_changed" };
		case "staged_program_mismatch":
		case "staged_selection_mismatch":
		case "staged_content_mismatch":
		case "db_check_failed":
			return { code: "checksum" };
		case "newer_stamp_unreadable":
			return { code: "newer_stamp_unreadable" };
		case "unmappable_path": {
			// The data movement carries the offender, data-dir-relative (the
			// PortableDataRefused.path fact); its absence for this reason is
			// a wiring bug, thrown loudly, never answered as a lie.
			if (offenderPath === null) {
				throw validation(`the portable composition refused unmappable_path without its offender path`, { reason });
			}
			return { code: "unmappable_path", path: offenderPath };
		}
		case "target_occupied":
			return { code: "target_occupied" };
		default:
			throw validation(`the portable composition refused with a family the wiring cannot carry`, { reason });
	}
}
