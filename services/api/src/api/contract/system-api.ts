/**
 * System-level runtime surface — host integration that belongs to no domain.
 *
 * Two actions, both direct-local-gated at the route layer (fs.ts):
 * `openDataDir` — the server's own data directory in the OS file manager,
 * the About settings section's action; `openPath` (DS-12.5) — ONE
 * client-named existing directory, the portable done screen's
 * `settings_data_portable_open_copy` action. Desktop-only by design: the
 * Android APK's data directory is private to the app process and no file
 * manager can show it, so `openDataDir` answers `{ available: false }` there
 * and the section hides the button as well.
 */

export type OpenDataDirResult =
	| { opened: true }
	| { available: false }
	| { error: string };

export interface SystemRuntimeApi {
	openDataDir: () => Promise<OpenDataDirResult>;
	/** Open ONE given existing directory (the contracts'
	 * `fsOpenPathRequestSchema` path) in the OS file manager. */
	openPath: (path: string) => Promise<OpenDataDirResult>;
}
