/**
 * End-to-end smoke of the Windows ZIP distribution — the DS-15 part 2
 * matrix, against the BUILT archive itself. The boot discipline is
 * smoke-windows-zip.ts's own, imported (one harness, no fork): every leg
 * boots the ARCHIVE'S OWN executable on a free port, from its own copy of
 * the pristine extraction, with the per-user OS default pointed INSIDE the
 * scratch root and the data-path overrides stripped.
 *
 * The four legs:
 *
 *   5. Portable creation onto simulated removable media (an empty scratch
 *      directory standing in for the drive): the composed package is
 *      self-contained — its own executable, its own record naming its own
 *      data, the source library's token and its data (the marker write
 *      rides the copy) — while the source keeps working: the copy retained
 *      the source.
 *   6. The drive letter changed: leg 5's package is moved to another
 *      directory (the other letter's stand-in), the recorded root is gone —
 *      the boot refuses into `location_missing` naming the old root, the
 *      actions are the recovery's four, and NOTHING is created anywhere:
 *      the machine never silently switches or re-initializes.
 *   7. Update and rollback: the move journey stages the switch, the
 *      restart applies it (the source retained), the unplugged storage
 *      refuses into `location_missing` with the retained source named as
 *      the way back, `return_previous` reopens the source, and a connect
 *      opens another installation's handed-over library in place.
 *   8. Two isolated profiles: two installations, two per-user roots — an
 *      independent write on the second installation never appears on the
 *      first (not even while both run), and neither install borrows the
 *      per-user locations.
 *
 * The user-data marker on every moving library is the script-safety
 * singleton (`PUT /api/settings/script-safety`) — a server-stored
 * per-library flag: the write is visible on the installation that made it
 * and must stay absent on every other one.
 *
 * Usage:
 *   bun scripts/smoke-windows-zip-matrix.ts <path-to-zip-or-directory>
 *
 * Legs are selectable with VIBE_TAVERN_ZIP_SMOKE_LEGS="5,7" (leg 6 needs
 * leg 5's composed package; a filtered run skips the rest). The scratch
 * root comes from VIBE_TAVERN_ZIP_SMOKE_SCRATCH like the base script's.
 * On a FAILED leg the run's tree is kept for diagnosis; a passing run
 * cleans up after itself. Windows only: the artifact under test is the
 * Windows ZIP.
 */

import { cp, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { VERSION } from "./_version.js";
import { WINDOWS_EXECUTABLE_NAME } from "../services/api/src/domain/data-directory/windows-payload-inventory.js";
import { ZIP_SETTINGS_FILENAME } from "../services/api/src/server/data-directory/location-policy.js";
import { readLibraryStamp } from "../services/api/src/server/data-directory/library-stamp.js";
import { readLocationSelection } from "../services/api/src/server/data-directory/selection-store.js";
import type { DataDirectoryRecoveryStatus } from "../packages/api-contracts/src/schemas/data-directory-recovery-schema.js";
import type {
	DataDirectoryConfirmAnswer,
	DataDirectoryInspectAnswer,
	DataDirectoryOperationStatusAnswer,
} from "../packages/api-contracts/src/schemas/data-directory-schema.js";
import type { ScriptSafetySettings } from "../packages/api-contracts/src/schemas/script-safety-settings-schema.js";
import {
	DATA_DIRECTORY_CONFIRM_PATH,
	DATA_DIRECTORY_INSPECT_PATH,
	DATA_DIRECTORY_OPERATION_STATUS_PATH,
} from "../services/api/src/api/routes/data-directory.js";
import {
	DB_FILENAME,
	bytesEqual,
	bootLeg,
	extractZip,
	fail,
	fileBytes,
	ok,
	pathExists,
	POLL_INTERVAL_MS,
	resolveZip,
	stopServer,
	waitForJson,
} from "./smoke-windows-zip.js";

const RECOVERY_STATUS_PATH = "/api/data-directory/recovery/status";
const RECOVERY_ACTION_PATH = "/api/data-directory/recovery/action";
const SCRIPT_SAFETY_PATH = "/api/settings/script-safety";
/** The portable assembly copies the whole program payload — far slower
 *  than a library-only move; the poll ceiling gives it room. */
const OPERATION_TIMEOUT_MS = 600_000;

function step(message: string): void {
	console.log(`\n🔨 ${message}`);
}

/** One JSON request against a leg's own server — the body absent for a
 *  GET. A non-2xx or non-JSON answer names its cause and stops the leg. */
async function requestJson(label: string, url: string, method: "GET" | "POST" | "PUT", body?: unknown): Promise<unknown> {
	const response = await fetch(url, {
		method,
		headers: body === undefined ? undefined : { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(15_000),
	});
	const text = await response.text();
	if (!response.ok) fail(`${label} responded ${response.status}: ${text.slice(0, 400)}`);
	try {
		return JSON.parse(text) as unknown;
	} catch {
		fail(`${label} answered non-JSON: ${text.slice(0, 200)}`);
	}
}

/** Poll an operation to its completed arm — the failed and stopped arms
 *  name their cause and stop the leg; the refusal rides the answer. */
type CompletedOperation = Extract<DataDirectoryOperationStatusAnswer, { status: "completed" }>;

async function waitForOperation(label: string, baseUrl: string, operationId: string): Promise<CompletedOperation> {
	const deadline = Date.now() + OPERATION_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const answer = (await requestJson(label, `${baseUrl}${DATA_DIRECTORY_OPERATION_STATUS_PATH}`, "POST", {
			operationId,
		})) as DataDirectoryOperationStatusAnswer;
		if (answer.status === "completed") return answer;
		if (answer.status === "failed") {
			fail(`${label} failed: ${JSON.stringify(answer.refusal)} (partial copy: ${String(answer.partialCopyPath)})`);
		}
		if (answer.status === "stopped") fail(`${label} reported stopped before completion`);
		await Bun.sleep(POLL_INTERVAL_MS);
	}
	fail(`${label} never completed within ${OPERATION_TIMEOUT_MS / 1000}s`);
}

/** The script-safety singleton — the marker write the matrix rides on. */
async function scriptSafety(baseUrl: string, label: string): Promise<ScriptSafetySettings> {
	return (await requestJson(label, `${baseUrl}${SCRIPT_SAFETY_PATH}`, "GET")) as ScriptSafetySettings;
}

async function setScriptSafety(baseUrl: string, label: string, value: boolean): Promise<void> {
	const answer = (await requestJson(label, `${baseUrl}${SCRIPT_SAFETY_PATH}`, "PUT", {
		suppressImportWarnings: value,
	})) as ScriptSafetySettings;
	if (answer.suppressImportWarnings !== value) {
		fail(`${label} did not store suppressImportWarnings=${value}: ${JSON.stringify(answer)}`);
	}
}

/** A fresh copy of the pristine extraction — every leg boots its own tree,
 *  so one leg's record or library can never leak into a later leg. */
async function freshInstall(pristineExtract: string, runRoot: string, name: string): Promise<string> {
	const installDir = join(runRoot, name);
	await cp(pristineExtract, installDir, { recursive: true });
	return installDir;
}

/** The compiled classifier's answer on a booting leg — the real app is
 *  serving, not a recovery screen that happens to answer the same path. */
async function expectStandalone(baseUrl: string, label: string): Promise<void> {
	const info = (await waitForJson(label, `${baseUrl}/api/runtime/info`)) as { installKind?: unknown };
	if (info.installKind !== "standalone") {
		fail(`${label}: installKind is ${JSON.stringify(info.installKind)}, expected "standalone"`);
	}
}

async function leg5_portableToRemovableDrive(pristineExtract: string, runRoot: string): Promise<string> {
	step("Leg 5 — portable creation onto simulated removable media; the composed package boots its own copy");
	const installDir = await freshInstall(pristineExtract, runRoot, "leg5-source");
	const dataDir = join(installDir, "data");
	const recordFile = join(installDir, ZIP_SETTINGS_FILENAME);
	const usbDir = join(runRoot, "removable-e");
	await mkdir(usbDir, { recursive: true });

	const leg = await bootLeg(installDir, join(runRoot, "per-user-leg5"), "/health", "leg 5's fresh server");
	let packageDir: string | null = null;
	let sourceToken: string | null = null;
	try {
		await expectStandalone(leg.baseUrl, "leg 5 runtime info");
		const stamp = await readLibraryStamp(dataDir);
		if (stamp === null) fail("leg 5 could not read the fresh source library's stamp");
		sourceToken = stamp.libraryToken;
		await setScriptSafety(leg.baseUrl, "leg 5's source marker", true);

		const inspected = (await requestJson("leg 5 portable inspect", `${leg.baseUrl}${DATA_DIRECTORY_INSPECT_PATH}`, "POST", {
			action: "portable",
			path: usbDir,
		})) as DataDirectoryInspectAnswer;
		if (inspected.status !== "inspected" || inspected.action !== "portable") {
			fail(`the portable inspect refused: ${JSON.stringify(inspected)}`);
		}
		const mib = (bytes: number): string => `${(bytes / 1048576).toFixed(1)} MiB`;
		ok(
			`portable preview accepted — program ${mib(inspected.programBytes)}, data ${mib(inspected.dataBytes)}, free ${
				inspected.freeBytes === null ? "unknown" : mib(inspected.freeBytes)
			}`,
		);

		const confirmed = (await requestJson("leg 5 portable confirm", `${leg.baseUrl}${DATA_DIRECTORY_CONFIRM_PATH}`, "POST", {
			previewId: inspected.previewId,
		})) as DataDirectoryConfirmAnswer;
		if (confirmed.status !== "accepted") fail(`the portable confirm refused: ${JSON.stringify(confirmed)}`);
		if (confirmed.restartRequired !== false) fail("the portable assembly demanded a source restart — the source stays open");
		ok("the assembly accepted, no restart of the source required");

		const done = await waitForOperation("the portable assembly", leg.baseUrl, confirmed.operationId);
		if (done.publishedLocation === null) fail("the completed assembly published no package folder");
		if (done.leftBehindBackups.length !== 0) {
			fail(`the assembly left backups behind unexpectedly: ${JSON.stringify(done.leftBehindBackups)}`);
		}
		packageDir = done.publishedLocation;
		ok(`the package published at ${packageDir}`);

		const read = await readLocationSelection(recordFile);
		if (read.status !== "ok") fail(`the source's record became unreadable during the assembly (status ${read.status})`);
		if (resolve(read.record.activeLocation) !== resolve(dataDir)) fail("the assembly rewrote the source's record");
		const stampAfter = await readLibraryStamp(dataDir);
		if (stampAfter === null || stampAfter.libraryToken !== sourceToken) {
			fail("the assembly disturbed the source library's identity");
		}
		if ((await scriptSafety(leg.baseUrl, "leg 5's source after the assembly")).suppressImportWarnings !== true) {
			fail("the source lost its marker write during the assembly");
		}
		ok("the source untouched: record, token and marker all still its own");

		for (const name of [WINDOWS_EXECUTABLE_NAME, ZIP_SETTINGS_FILENAME, join("data", DB_FILENAME)]) {
			if (!(await pathExists(join(packageDir, name)))) fail(`the package is missing ${name} — not self-contained`);
		}
		ok("the package carries its own executable, record and database");
	} finally {
		await stopServer(leg.server);
	}
	if (packageDir === null || sourceToken === null) fail("leg 5's assembly never completed");

	const pkg = await bootLeg(packageDir, join(runRoot, "per-user-leg5-package"), "/health", "the composed package's server");
	try {
		await expectStandalone(pkg.baseUrl, "the package's runtime info");
		const pkgRecord = await readLocationSelection(join(packageDir, ZIP_SETTINGS_FILENAME));
		if (pkgRecord.status !== "ok") fail(`the package's record is unreadable (status ${pkgRecord.status})`);
		if (resolve(pkgRecord.record.activeLocation) !== resolve(join(packageDir, "data"))) {
			fail(`the package's record names ${pkgRecord.record.activeLocation} — not its own data`);
		}
		const pkgStamp = await readLibraryStamp(join(packageDir, "data"));
		if (pkgStamp === null || pkgStamp.libraryToken !== sourceToken) {
			fail("the package's library is not the copied one (the token changed)");
		}
		const marker = await scriptSafety(pkg.baseUrl, "the package's marker");
		if (marker.suppressImportWarnings !== true) fail("the package's copy lost the source's marker write — the data did not travel");
		ok("the package boots standalone on the simulated drive with the source library's token and its data");
	} finally {
		await stopServer(pkg.server);
	}
	return packageDir;
}

async function leg6_driveLetterChange(packageDir: string, runRoot: string): Promise<void> {
	step("Leg 6 — the drive letter changed: the moved package refuses into location_missing, never a silent switch");
	const movedDir = join(runRoot, "removable-f");
	const movedDataDir = join(movedDir, "data");
	const movedRecord = join(movedDir, ZIP_SETTINGS_FILENAME);
	const oldDataDir = join(packageDir, "data");
	const dbBefore = await fileBytes(join(oldDataDir, DB_FILENAME));
	await rename(packageDir, movedDir);

	const leg = await bootLeg(movedDir, join(runRoot, "per-user-leg6"), RECOVERY_STATUS_PATH, "the moved package's recovery app");
	try {
		const status = (await waitForJson("the moved package's recovery status", `${leg.baseUrl}${RECOVERY_STATUS_PATH}`)) as DataDirectoryRecoveryStatus;
		if (status.state !== "location_missing") {
			fail(`the moved package answered ${JSON.stringify(status.state)} — expected location_missing (the record's root is gone; the machine must not silently switch)`);
		}
		if (resolve(status.dataDir) !== resolve(oldDataDir)) {
			fail(`location_missing names ${status.dataDir}, expected the recorded old root ${oldDataDir}`);
		}
		if (resolve(status.defaultLocation) !== resolve(movedDataDir)) {
			fail(`the state's default is ${status.defaultLocation}, expected the moved package's own data ${movedDataDir}`);
		}
		if (resolve(status.settingsFile) !== resolve(movedRecord)) {
			fail(`the state names settings at ${status.settingsFile}, expected ${movedRecord}`);
		}
		if (JSON.stringify(status.actions) !== JSON.stringify(["retry", "find_folder", "return_previous", "start_over"])) {
			fail(`the state offers ${JSON.stringify(status.actions)}`);
		}
		if (await pathExists(oldDataDir)) fail("the recorded old root re-appeared — the refused boot recreated it");
		if (!bytesEqual(await fileBytes(join(movedDataDir, DB_FILENAME)), dbBefore)) {
			fail("the moved package's own data was written during the refused boot — a silent re-initialization at the default");
		}
		ok("location_missing served, naming the old root and the four recovery actions; nothing created anywhere");
	} finally {
		await stopServer(leg.server);
	}
}

async function leg7_updateRollback(pristineExtract: string, runRoot: string): Promise<void> {
	step("Leg 7 — update and rollback: the move applies at restart, the unplugged storage refuses, return_previous reopens the retained source, a connect opens the handed-over library in place");
	const installDir = await freshInstall(pristineExtract, runRoot, "leg7-source");
	const sourceDataDir = join(installDir, "data");
	const recordFile = join(installDir, ZIP_SETTINGS_FILENAME);
	const removableDir = join(runRoot, "leg7-removable");
	await mkdir(removableDir, { recursive: true });

	// Boot 1 — the fresh source; the marker write rides the library through
	// everything that follows.
	const leg = await bootLeg(installDir, join(runRoot, "per-user-leg7"), "/health", "leg 7's fresh server");
	let token: string | null = null;
	let newRoot: string | null = null;
	try {
		await expectStandalone(leg.baseUrl, "leg 7 runtime info");
		const stamp = await readLibraryStamp(sourceDataDir);
		if (stamp === null) fail("leg 7 could not read the fresh library's stamp");
		token = stamp.libraryToken;
		await setScriptSafety(leg.baseUrl, "leg 7's marker", true);

		const inspected = (await requestJson("leg 7 move inspect", `${leg.baseUrl}${DATA_DIRECTORY_INSPECT_PATH}`, "POST", {
			action: "move",
			path: removableDir,
		})) as DataDirectoryInspectAnswer;
		if (inspected.status !== "inspected" || inspected.action !== "move") fail(`the move inspect refused: ${JSON.stringify(inspected)}`);
		if (resolve(inspected.source) !== resolve(sourceDataDir)) fail(`the move's source is ${inspected.source}, expected ${sourceDataDir}`);
		const confirmed = (await requestJson("leg 7 move confirm", `${leg.baseUrl}${DATA_DIRECTORY_CONFIRM_PATH}`, "POST", {
			previewId: inspected.previewId,
		})) as DataDirectoryConfirmAnswer;
		if (confirmed.status !== "accepted") fail(`the move confirm refused: ${JSON.stringify(confirmed)}`);
		if (confirmed.restartRequired !== true) fail("the move did not stage a restart");
		const done = await waitForOperation("the move", leg.baseUrl, confirmed.operationId);
		if (done.pendingLocation === null) fail("the completed move staged no switch");
		newRoot = resolve(done.pendingLocation);
		if (!(await pathExists(join(newRoot, DB_FILENAME)))) fail("the move left no database at the new root");
		if (!(await pathExists(join(sourceDataDir, DB_FILENAME)))) {
			fail("the move removed the source database — the source must be retained until the switch applies");
		}
		ok(`the move completed; the switch is staged for ${newRoot}; the source is retained`);
	} finally {
		await stopServer(leg.server);
	}
	if (token === null || newRoot === null) fail("leg 7's move never completed");

	// Boot 2 — the restart applies the staged switch.
	const restarted = await bootLeg(installDir, join(runRoot, "per-user-leg7"), "/health", "leg 7's restarted server");
	try {
		const read = await readLocationSelection(recordFile);
		if (read.status !== "ok") fail(`the restarted install's record is unreadable (${read.status})`);
		if (resolve(read.record.activeLocation) !== newRoot) {
			fail(`the restart did not apply the staged switch — the record names ${read.record.activeLocation}, expected ${newRoot}`);
		}
		const stamp = await readLibraryStamp(newRoot);
		if (stamp === null || stamp.libraryToken !== token) fail("the applied switch lost the library's identity");
		if ((await scriptSafety(restarted.baseUrl, "leg 7 after the applied switch")).suppressImportWarnings !== true) {
			fail("the marker write did not travel with the moved library");
		}
		ok("the restart applied the switch: the SAME library opens at the new root, marker included");
	} finally {
		await stopServer(restarted.server);
	}

	// The storage disappears — the drive is unplugged (the directory's
	// rename stands in for the letter vanishing).
	const unpluggedDir = `${newRoot}-unplugged`;
	await rename(newRoot, unpluggedDir);

	// Boot 3 — location_missing, with the retained source named as the way
	// back; the action rolls the record onto it.
	const refused = await bootLeg(installDir, join(runRoot, "per-user-leg7"), RECOVERY_STATUS_PATH, "leg 7's recovery app");
	try {
		const status = (await waitForJson("leg 7's recovery status", `${refused.baseUrl}${RECOVERY_STATUS_PATH}`)) as DataDirectoryRecoveryStatus;
		if (status.state !== "location_missing") fail(`the unplugged boot answered ${JSON.stringify(status.state)}, expected location_missing`);
		if (resolve(status.dataDir) !== newRoot) fail(`location_missing names ${status.dataDir}, expected the unplugged root ${newRoot}`);
		if (status.previousLocation === null) {
			fail("location_missing names no previous location — the retained source is not offered as the way back");
		}
		if (resolve(status.previousLocation) !== resolve(sourceDataDir)) {
			fail(`the previous location is ${status.previousLocation}, expected the retained source ${sourceDataDir}`);
		}
		if (await pathExists(newRoot)) fail("the unplugged root re-appeared — the refused boot recreated it");
		const action = (await requestJson("leg 7 return_previous", `${refused.baseUrl}${RECOVERY_ACTION_PATH}`, "POST", {
			action: "return_previous",
			confirm: false,
		})) as { status: string; restartRequired?: boolean };
		if (action.status !== "accepted") fail(`return_previous refused: ${JSON.stringify(action)}`);
		if (action.restartRequired !== true) fail("return_previous claimed no restart is required");
		ok("return_previous accepted — the retained source is the way back");
	} finally {
		await stopServer(refused.server);
	}

	// Boot 4 — the rollback applied: the source root is active again.
	const rolledBack = await bootLeg(installDir, join(runRoot, "per-user-leg7"), "/health", "leg 7's rolled-back server");
	try {
		const read = await readLocationSelection(recordFile);
		if (read.status !== "ok") fail(`the rolled-back install's record is unreadable (${read.status})`);
		if (resolve(read.record.activeLocation) !== resolve(sourceDataDir)) {
			fail(`the rollback did not reopen the retained source — the record names ${read.record.activeLocation}`);
		}
		const stamp = await readLibraryStamp(sourceDataDir);
		if (stamp === null || stamp.libraryToken !== token) fail("the rolled-back install lost the library's identity");
		if ((await scriptSafety(rolledBack.baseUrl, "leg 7 after the rollback")).suppressImportWarnings !== true) {
			fail("the retained source lost its marker write");
		}
		ok("the rollback reopened the retained source; the library and its data are intact");
	} finally {
		await stopServer(rolledBack.server);
	}

	// The handoff — the connect journey opens ANOTHER installation's library
	// IN PLACE: a second fresh install first makes a library this install
	// never used (a folder in the record's previous/pending set is the
	// `folder_in_use` family by design — the way back there is
	// return_previous, which the rollback above already exercised). Nothing
	// is copied, so the operation settles fast; the staged switch lives in
	// the durable record.
	const handoffDir = await freshInstall(pristineExtract, runRoot, "leg7-handoff");
	const handoffDataDir = join(handoffDir, "data");
	const handoffPerUser = join(runRoot, "per-user-leg7-handoff");
	await mkdir(handoffPerUser, { recursive: true });
	const second = await bootLeg(handoffDir, handoffPerUser, "/health", "leg 7's second install");
	let handoffToken: string | null = null;
	try {
		const stamp = await readLibraryStamp(handoffDataDir);
		if (stamp === null) fail("leg 7's second install made no library stamp");
		handoffToken = stamp.libraryToken;
		if (handoffToken === token) fail("the second install shares the first's library token — not a separate library");
	} finally {
		await stopServer(second.server);
	}
	if (handoffToken === null) fail("leg 7's handoff library never materialized");

	const connector = await bootLeg(installDir, join(runRoot, "per-user-leg7"), "/health", "leg 7's server before the connect");
	let connectPreview: string | null = null;
	try {
		const inspected = (await requestJson("leg 7 connect inspect", `${connector.baseUrl}${DATA_DIRECTORY_INSPECT_PATH}`, "POST", {
			action: "connect",
			path: handoffDataDir,
		})) as DataDirectoryInspectAnswer;
		if (inspected.status !== "inspected" || inspected.action !== "connect") fail(`the connect inspect refused: ${JSON.stringify(inspected)}`);
		if (inspected.library === null) fail("the connect inspect did not recognize the handed-over library");
		if (inspected.library.libraryToken !== handoffToken) fail("the handed-over library's token changed between the installs");
		connectPreview = inspected.previewId;
		const confirmed = (await requestJson("leg 7 connect confirm", `${connector.baseUrl}${DATA_DIRECTORY_CONFIRM_PATH}`, "POST", {
			previewId: inspected.previewId,
		})) as DataDirectoryConfirmAnswer;
		if (confirmed.status !== "accepted") fail(`the connect confirm refused: ${JSON.stringify(confirmed)}`);
		if (confirmed.restartRequired !== true) fail("the connect did not stage a restart");
		const deadline = Date.now() + 30_000;
		for (;;) {
			const op = (await requestJson("the connect's operation", `${connector.baseUrl}${DATA_DIRECTORY_OPERATION_STATUS_PATH}`, "POST", {
				operationId: confirmed.operationId,
			})) as DataDirectoryOperationStatusAnswer;
			if (op.status === "completed" || op.status === "unknown") break;
			if (op.status === "failed") fail(`the connect failed: ${JSON.stringify(op.refusal)}`);
			if (op.status === "stopped") fail("the connect reported stopped");
			if (Date.now() > deadline) fail("the connect's staging never settled");
			await Bun.sleep(POLL_INTERVAL_MS);
		}
		ok("the connect accepted and staged its switch to the handed-over library");
	} finally {
		await stopServer(connector.server);
	}
	if (connectPreview === null) fail("leg 7's connect never produced a preview");

	// Boot 5 — the connect applied: the handed-over library opens where it
	// lies, and the previous root's folder stays on disk (a connect copies
	// and deletes nothing).
	const connected = await bootLeg(installDir, join(runRoot, "per-user-leg7"), "/health", "leg 7's connected server");
	try {
		const read = await readLocationSelection(recordFile);
		if (read.status !== "ok") fail(`the connected install's record is unreadable (${read.status})`);
		if (resolve(read.record.activeLocation) !== resolve(handoffDataDir)) {
			fail(`the connect did not apply — the record names ${read.record.activeLocation}, expected ${handoffDataDir}`);
		}
		const stamp = await readLibraryStamp(handoffDataDir);
		if (stamp === null || stamp.libraryToken !== handoffToken) fail("the connected library's token changed");
		if (!(await pathExists(sourceDataDir))) fail("the connect removed the previous root's folder — a connect deletes nothing");
		ok("the connect opened the handed-over library in place; the old folders stay");
	} finally {
		await stopServer(connected.server);
	}
}

async function leg8_twoIsolatedProfiles(pristineExtract: string, runRoot: string): Promise<void> {
	step("Leg 8 — two isolated profiles: an independent write on the second installation never appears on the first");
	const installA = await freshInstall(pristineExtract, runRoot, "leg8-profile-a");
	const installB = await freshInstall(pristineExtract, runRoot, "leg8-profile-b");
	const perUserA = join(runRoot, "per-user-profile-a");
	const perUserB = join(runRoot, "per-user-profile-b");
	await mkdir(perUserA, { recursive: true });
	await mkdir(perUserB, { recursive: true });

	// Profile A boots first and stays running — the isolation is proven
	// WHILE the second installation writes, not only after.
	const a = await bootLeg(installA, perUserA, "/health", "profile A's server");
	try {
		await expectStandalone(a.baseUrl, "profile A runtime info");
		const stampA = await readLibraryStamp(join(installA, "data"));
		if (stampA === null) fail("profile A has no library stamp");
		const before = await scriptSafety(a.baseUrl, "profile A's flag before the handoff");
		if (before.suppressImportWarnings !== false) fail("profile A's fresh library answered a non-default script-safety flag");

		const b = await bootLeg(installB, perUserB, "/health", "profile B's server");
		try {
			await expectStandalone(b.baseUrl, "profile B runtime info");
			const stampB = await readLibraryStamp(join(installB, "data"));
			if (stampB === null) fail("profile B has no library stamp");
			if (stampB.libraryToken === stampA.libraryToken) {
				fail("the two installations share one library token — the profiles are not isolated");
			}
			// The independent write on the second installation — visible there…
			await setScriptSafety(b.baseUrl, "profile B's independent write", true);
			// …and NOWHERE on the first, not even while both are running.
			const during = await scriptSafety(a.baseUrl, "profile A's flag while B runs");
			if (during.suppressImportWarnings !== false) fail("profile B's write appeared on profile A while both were running");
			ok("the second installation wrote its own library; the first saw nothing while both ran");
		} finally {
			await stopServer(b.server);
		}

		// The repeat restart: A reopened fresh — still without B's write, its
		// own record and token standing.
		const a2 = await bootLeg(installA, perUserA, "/health", "profile A's restarted server");
		try {
			const after = await scriptSafety(a2.baseUrl, "profile A's flag after the restart");
			if (after.suppressImportWarnings !== false) fail("profile B's write surfaced on profile A after the restart");
			const read = await readLocationSelection(join(installA, ZIP_SETTINGS_FILENAME));
			if (read.status !== "ok") fail(`profile A's record is unreadable (${read.status})`);
			if (resolve(read.record.activeLocation) !== resolve(join(installA, "data"))) {
				fail(`profile A's record names ${read.record.activeLocation} — not its own data root`);
			}
			const stampAfter = await readLibraryStamp(join(installA, "data"));
			if (stampAfter === null || stampAfter.libraryToken !== stampA.libraryToken) fail("profile A's library identity changed across the restart");
			ok("profile A reopened after the restart without the second installation's write");
		} finally {
			await stopServer(a2.server);
		}

		// Neither install borrowed the per-user locations — the ZIP channel
		// works beside its own executable under both profiles.
		for (const [root, name] of [
			[perUserA, "profile A"],
			[perUserB, "profile B"],
		] as const) {
			if (await pathExists(join(root, "VibeTavern"))) fail(`${name}'s per-user location was borrowed`);
		}
		ok("two isolated profiles hold independent libraries; no per-user borrowing");
	} finally {
		await stopServer(a.server);
	}
}

/** Which legs this run covers — VIBE_TAVERN_ZIP_SMOKE_LEGS="5,7"; unset
 *  or empty runs every leg. */
function parseWantedLegs(): (leg: number) => boolean {
	const raw = process.env.VIBE_TAVERN_ZIP_SMOKE_LEGS;
	if (raw === undefined || raw.trim() === "") return () => true;
	const legs = new Set(
		raw
			.split(",")
			.map((part) => Number.parseInt(part.trim(), 10))
			.filter((n) => Number.isInteger(n)),
	);
	return (leg) => legs.has(leg);
}

async function main() {
	if (process.platform !== "win32") fail("the Windows ZIP matrix smoke runs on Windows only — the artifact under test is the Windows ZIP");
	const input = process.argv[2];
	if (input === undefined) fail("Usage: bun scripts/smoke-windows-zip-matrix.ts <zip-or-directory>");

	const zipPath = await resolveZip(input);
	console.log(`📦 Matrix smoke (DS-15 part 2) against the Windows ZIP: ${zipPath}`);
	console.log(`   this build's version: ${VERSION}`);

	const scratchRoot = process.env.VIBE_TAVERN_ZIP_SMOKE_SCRATCH ?? (await mkdtemp(join(tmpdir(), "vt-zip-matrix-")));
	await mkdir(scratchRoot, { recursive: true });
	const runRoot = join(scratchRoot, `run-${Date.now()}`);
	await mkdir(runRoot, { recursive: true });
	const wanted = parseWantedLegs();
	let failed = false;

	try {
		// One pristine extraction; every leg copies its own tree from it.
		const pristineExtract = join(runRoot, "pristine");
		await extractZip(zipPath, pristineExtract);

		let packageDir: string | null = null;
		if (wanted(5)) packageDir = await leg5_portableToRemovableDrive(pristineExtract, runRoot);
		if (wanted(6)) {
			if (packageDir === null) fail("leg 6 needs leg 5's composed package — include leg 5 in the run");
			await leg6_driveLetterChange(packageDir, runRoot);
		}
		if (wanted(7)) await leg7_updateRollback(pristineExtract, runRoot);
		if (wanted(8)) await leg8_twoIsolatedProfiles(pristineExtract, runRoot);
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		if (failed) {
			console.error(`\n⚠️ A leg failed — the run's tree is kept for diagnosis under ${runRoot}`);
		} else {
			await rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
		}
	}

	console.log("\n✅ Windows ZIP matrix smoke (DS-15 part 2) passed.");
}

if (import.meta.main) await main();
