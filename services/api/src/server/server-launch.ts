/**
 * First-run launch messaging (SU-11/A): opens the user's browser at the
 * freshly bound server, or tells them how to reach it / why no UI will come
 * up. Moved from server-runtime.ts (which sits near its 800-line arch-gate
 * cap — extraction, never compression, the server-port.ts precedent), with
 * one named adaptation: `mode` is spelled out as the "prod" | "standalone"
 * union instead of ServerRuntimeConfig["mode"], so this module need not
 * import the type from server-runtime.ts. The same union — the compiler
 * keeps it in sync at the call site, where config.mode must stay assignable.
 */

export function openBrowserOrPrintMessage(options: {
	readonly mode: "prod" | "standalone";
	readonly frontendAvailable: boolean;
	readonly port: number;
	readonly missingFrontendMessage: string;
}): void {
	const tag = `[${options.mode}]`;
	if (options.frontendAvailable && process.env.VIBE_TAVERN_OPEN_BROWSER !== "0") {
		const browserUrl = `http://127.0.0.1:${options.port}`;
		console.log(`${tag} Opening browser at ${browserUrl}`);
		const args =
			process.platform === "win32" ? ["cmd", "/c", "start", "", browserUrl]
			: process.platform === "darwin" ? ["open", browserUrl]
			: ["xdg-open", browserUrl];
		Bun.spawn(args, { stdout: "ignore", stderr: "ignore", stdin: "ignore", detached: true });
	} else if (options.frontendAvailable) {
		console.log(`${tag} Open http://127.0.0.1:${options.port} in your browser.`);
	} else {
		console.log(`${tag} ${options.missingFrontendMessage}`);
	}
}

/**
 * The start banner's first lines (SU-11/B3 extraction: the retry wiring
 * pushed server-runtime.ts over the arch-gate cap — extraction, never
 * compression, the same precedent as this file). The "Listening on ..." and
 * TLS/mobile lines stay at the bind site: they are facts of the bind, not of
 * the start.
 */
export function logProdStartBanner(options: {
	readonly mode: "prod" | "standalone";
	readonly rootDir?: string;
	readonly dataDir: string;
	readonly staticLabel: string;
	readonly host: string;
	readonly port: number;
}): void {
	const tag = `[${options.mode}]`;
	console.log(`${tag} Starting Vibe Tavern...`);
	if (options.rootDir) console.log(`${tag} Root: ${options.rootDir}`);
	console.log(`${tag} Data: ${options.dataDir}`);
	console.log(`${tag} Static: ${options.staticLabel}`);
	console.log(`${tag} Host: ${options.host}:${options.port}`);
}
