/**
 * Where the built frontend comes from, and how its asset directories are
 * routed. Extracted verbatim from server-runtime.ts at BR-4 (DATA_BACKUP_
 * RESTORE_PLAN): the staging-sweep wiring pushed server-runtime.ts against
 * its 800-line arch-gate cap, and these two exports are one cohesive
 * concern — serving the SPA. Importers keep their path through the
 * server-runtime re-exports (the TC-6 / startup-maintenance precedent).
 */

import { resolve } from "node:path";
import { serveAssetFile } from "./static-conditional.js";

/**
 * Where this process gets the frontend from, and whether it has one at all.
 *
 * The single-file build serves the SPA out of the executable, so an absent
 * web/ directory is not an API-only run there. Deciding on `staticEnabled`
 * alone told the user of a freshly extracted .exe that their frontend was
 * missing — and skipped the browser launch — while the binary was serving it.
 */
export function resolveFrontendSource(config: {
	readonly staticEnabled: boolean;
	readonly staticDir: string;
	readonly embeddedWebFiles?: ReadonlyMap<string, Blob>;
}): { readonly available: boolean; readonly label: string } {
	if (config.staticEnabled) return { available: true, label: config.staticDir };
	const embeddedCount = config.embeddedWebFiles?.size ?? 0;
	if ((config.embeddedWebFiles?.size ?? 0) > 0) {
		return { available: true, label: `(embedded in the executable — ${embeddedCount} file(s))` };
	}
	return { available: false, label: "(not built — API-only mode)" };
}

/**
 * Bun routes for the built frontend's asset directories.
 *
 * These run before `fetch`, so /assets/* and /fonts/* never reach Hono — and
 * that is the point: they answer with an `ETag` + `Last-Modified` and turn a
 * reload into a 304, while hono's serveStatic sends no validator at all
 * (measured on the built bundle: 10.0 MB re-downloaded per page load).
 * Bypassing the middleware chain is a no-op for these paths — the origin guard
 * and mobile auth both explicitly skip everything outside /api.
 *
 * The handlers resolve the file per request (`serveAssetFile`) rather than
 * using Bun `{dir}` routes: a `{dir}` route holds the directory it opened at
 * bind time, and the web build deletes and recreates it — after a rebuild
 * every asset 404ed until a restart (owner-found 2026-10-01). Per-request
 * resolution also makes a directory that is not built yet a plain 404.
 *
 * A route miss does NOT fall through to `fetch`, so these routes must not be
 * registered when the binary also carries an embedded copy: a file that exists
 * only inside the executable would 404 instead of being served.
 */
export function resolveStaticDirRoutes(config: {
	readonly staticEnabled: boolean;
	readonly staticDir: string;
	readonly embeddedWebFiles?: ReadonlyMap<string, Blob>;
}): Record<string, (request: Request) => Response> {
	if (!config.staticEnabled) return {};
	if ((config.embeddedWebFiles?.size ?? 0) > 0) return {};
	const routes: Record<string, (request: Request) => Response> = {};
	for (const name of ["assets", "fonts"]) {
		const dir = resolve(config.staticDir, name);
		routes[`/${name}/*`] = (request) => serveAssetFile(dir, `/${name}`, request);
	}
	return routes;
}
