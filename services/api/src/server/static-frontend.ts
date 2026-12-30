/**
 * Where the built frontend comes from, and how its asset directories are
 * routed. Extracted verbatim from server-runtime.ts at BR-4 (DATA_BACKUP_
 * RESTORE_PLAN): the staging-sweep wiring pushed server-runtime.ts against
 * its 800-line arch-gate cap, and these two exports are one cohesive
 * concern — serving the SPA. Importers keep their path through the
 * server-runtime re-exports (the TC-6 / startup-maintenance precedent).
 *
 * SU-11/A: the static-frontend block of app-factory.ts's createApp moved
 * here VERBATIM as `mountStaticFrontend` — the real app and the recovery
 * app must serve the SAME bundle with the SAME caching behavior, so the
 * block is one function with two callers (one source, many consumers),
 * not a second copy.
 */

import { resolve } from "node:path";
import { serveStatic } from "hono/bun";
import type { Context, Hono } from "hono";
import { serveAssetFile, weakEtag, withStaticValidator } from "./static-conditional.js";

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

/**
 * The static-frontend block of createApp, moved VERBATIM from app-factory.ts
 * (SU-11/A) — extraction only: the `/` and `/index.html` document responder,
 * serveStatic, the embedded lookup with the SPA fallback and the missing-asset
 * 404, comments traveling with their code. The final `app.all("*", …)` 404
 * catch-all stays with each caller.
 *
 * DS-18: the SPA fallback passes the `/api` prefix through — an unmatched
 * GET to `/api` or `/api/*` reaches the caller's final 404 JSON, never the
 * shell. Both callers own that catch-all; this module never repeats the
 * 404 sentence.
 */
export async function mountStaticFrontend(
	app: Hono,
	deps: { readonly staticDir?: string; readonly embeddedWebFiles?: ReadonlyMap<string, Blob> },
): Promise<void> {
	// ─── Static frontend ─────────────────────────────────────────────────
	// Two compatible modes:
	//   1. Embedded (single-binary standalone): deps.embeddedWebFiles is a
	//      non-empty map of URL pathname → the file's bytes inside the .exe.
	//      No web/ folder on disk needed.
	//   2. On-disk (classic standalone/installer): deps.staticDir points at a
	//      web/ folder next to the binary; hono serveStatic serves it.
	// Both can be active: serveStatic handles whatever it finds on disk first,
	// the embedded map fills in any misses, then SPA fallback. This lets the
	// build ship a self-contained .exe while still allowing a hot-swappable
	// web/ folder for rapid frontend patches without recompiling.
	//
	// /assets/* and /fonts/* from disk are served before Hono by Bun routes
	// (server-runtime.ts → serveAssetFile), which validate with an ETag. What reaches
	// here is the embedded copy and index.html — neither has a file on disk to
	// validate, so both carry a weak ETag built from their own bytes.

	const hasEmbedded = (deps.embeddedWebFiles?.size ?? 0) > 0;
	const hasDiskStatic = !!deps.staticDir
		&& await Bun.file(resolve(deps.staticDir, "index.html")).exists();

	if (hasEmbedded || hasDiskStatic) {
		const staticDir = deps.staticDir;
		const embeddedIndex = deps.embeddedWebFiles?.get("/index.html") ?? null;
		const embeddedIndexHtml = embeddedIndex === null ? null : await embeddedIndex.text();

		/** The SPA document, for `/`, `/index.html` and every deep link.
		 *  Re-read from disk per request so a patched web/index.html still takes
		 *  effect without a restart (previously only `/` did — deep links were
		 *  answered from a startup snapshot, so the two disagreed), then tagged
		 *  with a validator built from those bytes so a reload costs a 304. */
		const respondWithIndex = async (c: Context): Promise<Response> => {
			let html = embeddedIndexHtml;
			if (hasDiskStatic && staticDir) {
				const file = Bun.file(resolve(staticDir, "index.html"));
				if (await file.exists()) html = await file.text();
			}
			if (html === null) return c.notFound();
			const body = html;
			return withStaticValidator(c.req.raw, weakEtag(body), () => c.html(body));
		};

		// Before serveStatic: it would answer `/` from disk without a validator.
		app.get("/", respondWithIndex);
		app.get("/index.html", respondWithIndex);

		if (hasDiskStatic) {
			// Serve built assets from disk: /assets/*, /fonts/*, etc.
			app.use("/*", serveStatic({ root: staticDir }));
		}

		// Embedded files are immutable for the life of the binary, so each
		// validator is computed once on first request and kept.
		const embeddedEtags = new Map<string, string>();

		// SPA fallback + embedded-file lookup + clear 404 for missing assets.
		app.get("*", async (c, next) => {
			const { pathname } = new URL(c.req.url);
			// An /api path is never the SPA's to answer: no API route matched,
			// so the request belongs to the caller's final `app.all("*")` 404
			// JSON — a client asking for a route this app does not mount must
			// get that named refusal, not the shell masquerading as the answer
			// (DS-18: the fallback used to claim every unmatched GET, so
			// `GET /api/definitely-not-a-route` answered 200 text/html and the
			// client failed with a JSON parse error instead of the 404). The
			// embedded lookup below is behind this guard too — an embedded copy
			// must not answer an /api path either. On the recovery app the
			// not-ready handler sits BEFORE this mount, so its unknown /api
			// traffic is already answered and never reaches here.
			if (pathname === "/api" || pathname.startsWith("/api/")) {
				return next();
			}
			// Embedded lookup (serves files baked into the .exe). Wins only when
			// serveStatic above didn't finalize — i.e. disk static is absent or
			// the file isn't on disk.
			const embedded = deps.embeddedWebFiles?.get(pathname);
			if (embedded) {
				let etag = embeddedEtags.get(pathname);
				if (etag === undefined) {
					etag = weakEtag(new Uint8Array(await embedded.arrayBuffer()));
					embeddedEtags.set(pathname, etag);
				}
				// Content-Type comes from the blob: Bun records each embedded
				// file's MIME at compile time from its extension.
				return withStaticValidator(c.req.raw, etag, () => new Response(embedded));
			}
			// Don't serve index.html for missing static assets — that returns
			// HTML with MIME text/html, which the browser rejects as a module
			// script ("Expected a JavaScript module ... got text/html"), masking
			// a missing-bundle problem as a baffling frozen splash with no
			// actionable console message.
			if (pathname.startsWith("/assets/") || pathname.startsWith("/fonts/")) {
				return c.text(`Asset not found: ${pathname}`, 404);
			}
			return respondWithIndex(c);
		});
	}
}
