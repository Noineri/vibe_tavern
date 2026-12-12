import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { compress } from "hono/compress";
import { DiceBindError, ExperienceBindError, StoryCardBindError } from "@vibe-tavern/db";
import { isDomainError, httpStatusForDomainError, domainErrorToJson } from "../shared/errors.js";
import { ProviderExecutionError } from "../infrastructure/ai/provider-execution-types.js";
import { AgentRunActiveError } from "../domain/agent/agent-run-registry.js";
import {
	OpenAiCompatTtsConfigError,
	OpenAiCompatTtsError,
} from "../domain/tts/backends/openai-tts.js";
import { GeminiTtsError } from "../domain/tts/backends/gemini-tts.js";
import { ElevenLabsTtsError } from "../domain/tts/backends/elevenlabs-tts.js";
import { logSendDebug } from "../shared/send-debug-log.js";
import { createApiRouter, type RuntimeApi } from "../api/routes/index.js";
import { createKokoroMirrorRoutes } from "../api/routes/kokoro-mirror.js";
import { KokoroMirrorService } from "../domain/tts/kokoro-mirror.js";
import { createSttWhisperMirrorRoutes } from "../api/routes/stt-whisper-mirror.js";
import { WhisperMirrorService } from "../domain/stt/whisper-mirror.js";
import { createMobileAuthMiddleware, type MobileAccessTokenSource } from "../domain/mobile-access/mobile-auth.js";
import { createRestoreHoldMiddleware } from "./restore-hold-middleware.js";
import { createConfiguredOriginGuardMiddleware } from "./request-origin-guard.js";
import { createRemoteAddressMiddleware } from "./remote-address.js";
import { mountStaticFrontend } from "./static-frontend.js";
import { userMessageSavedFlag } from "../domain/chat/user-message-saved.js";

export interface AppDeps {
	runtime: RuntimeApi;
	/** Absolute path to the built frontend assets directory. When set, the app
	 *  serves static files and falls back to index.html for SPA routing. */
	staticDir?: string;
	/** Current mobile/LAN token. Prefer a getter so regenerate/revoke works without restart. */
	mobileAccessToken?: MobileAccessTokenSource;
	/** Deny remote /api/* requests when mobile access has no token. */
	enforceMobileAuth?: boolean;
	/** Mount feature routes before static frontend fallback and final 404 catch-all. */
	configureFeatures?: (app: Hono) => void;
	/** App data directory (DB, assets, caches). When set, the Kokoro model
	 *  mirror route is mounted, caching the in-browser TTS model under
	 *  <dataDir>/kokoro-model-cache. */
	dataDir?: string;
	/** Frontend files baked into the standalone binary, keyed by the URL
	 *  pathname each answers. When non-empty, the SPA is served from the
	 *  binary itself and no on-disk web/ folder is required. Sourced from
	 *  embedded-web-assets.ts. */
	embeddedWebFiles?: ReadonlyMap<string, Blob>;
}

/**
 * Creates a fully-configured Hono application with middleware,
 * error handling, health-check, and all API routes.
 */
export async function createApp(deps: AppDeps): Promise<Hono> {
	const { runtime } = deps;
	const apiRouter = createApiRouter(runtime);
	if (deps.dataDir) {
		apiRouter.route(
			"/",
			createKokoroMirrorRoutes(new KokoroMirrorService(deps.dataDir)),
		);
		apiRouter.route(
			"/",
			createSttWhisperMirrorRoutes(new WhisperMirrorService(deps.dataDir)),
		);
	}

	const app = new Hono();
	// The default content-type filter excludes SSE and JSONL: their producers
	// must keep delivering individual events without compression buffering.
	// Disk assets bypass Hono; embedded assets use this same middleware.
	app.use("*", compress());

	// ─── Detect real remote IP ────────────────────────────────────────────
	// The ONE remote-address middleware (remote-address.ts) — the recovery
	// app sets the same context variable through the same factory.
	app.use("*", createRemoteAddressMiddleware());

	// ─── Middleware ──────────────────────────────────────────────────────

	// Fail-closed browser-origin boundary for the local API. Replaces the
	// previous global cors({ origin: "*" }) which allowed any website to
	// read API responses. Same-origin by default; foreign Origin rejected;
	// Host validated against DNS rebinding; VIBE_TAVERN_ALLOWED_ORIGINS for
	// intentional split frontend/API deployments. See request-origin-guard.ts.
	// The env-backed configuration lives in ONE helper (SU-11/A) shared with
	// the recovery app.
	app.use("*", createConfiguredOriginGuardMiddleware());

	// ─── Mobile auth ────────────────────────────────────────────────────
	const authMiddleware = createMobileAuthMiddleware({
		token: deps.mobileAccessToken,
		enforceWhenTokenMissing: deps.enforceMobileAuth,
	});
	app.use("*", authMiddleware);

	// ─── Restore hold's grace window (RV-6) ─────────────────────────────
	// While a restore is STAGED and the process is within its exit grace,
	// every data-changing request answers the named 503
	// `restore_staged_awaiting_restart` — a write accepted in that window
	// would land in no library at all (the swap replaces or re-copies the
	// live database at the next start). Reads, the health check and the
	// backup staging/upload routes pass (see restore-hold-middleware.ts).
	// During `preparing` this middleware does nothing.
	app.use("*", createRestoreHoldMiddleware());

	app.onError((err, c) => {
		if (err instanceof AgentRunActiveError) return c.json({ error: err.message, code: err.code }, 409);
		const url = c.req.url;
		const method = c.req.method;
		if (url.includes("/messages")) {
			logSendDebug("api.route.error", {
				method,
				url,
				message: err instanceof Error ? err.message : String(err),
				stack: err instanceof Error ? err.stack : null,
			});
		}
		if (err instanceof ProviderExecutionError) {
			// Execution-boundary failure (see provider-error-categorization-reanimation.md).
			// Not a DomainError, so it would otherwise fall through to the generic 500;
			// map it to the same 502 the old providerError() DomainError yielded, and
			// surface the category in error.details so the UI can react to it.
			return c.json(
				{ error: { kind: "Provider" as const, message: err.message, details: { category: err.category }, ...userMessageSavedFlag(err) } },
				502,
			);
		}
		if (err instanceof DiceBindError || err instanceof ExperienceBindError || err instanceof StoryCardBindError) {
			// Send-path bind conflicts (DICE-B11 / IR-70H): the atomic-send bind
			// step throws DiceBindError (a plain Error, NOT a DomainError) when the
			// send-time dice commit has a stale lane revision or an unresolved
			// choose, and ExperienceBindError when an experience-attachment bind
			// fails (not_found / already_bound / stale_queue / stale_session). Both
			// are plain Errors rather than DomainErrors, so unmapped they fell
			// through to the generic 500 below and the frontend could never
			// distinguish a retryable conflict (refresh pending + keep the draft)
			// from a real server/provider error. Map each to the 409 Conflict the
			// contract promises, carrying the structured typed code the client keys
			// on. The two instanceof checks keep both vocabularies explicit; the
			// JSON shape is identical for either kind.
			return c.json(
				{ error: { kind: "Conflict" as const, message: err.message, details: { code: err.code } } },
				409,
			);
		}
		if (
			err instanceof OpenAiCompatTtsError ||
			err instanceof GeminiTtsError ||
			err instanceof ElevenLabsTtsError
		) {
			// TTS upstream failure (any server-side backend): the request itself was
			// fine — the provider refused or failed (bad key → 401, dead endpoint,
			// bad model → 4xx from upstream). Unmapped these fell through to the
			// generic 500 "Internal", which hid the upstream status (an edge-tts
			// 401 on a wrong key read as our own crash). Map to the same 502
			// "Provider" shape as ProviderExecutionError, carrying the captured
			// upstream status when the failure came from an HTTP response.
			return c.json(
				{
					error: {
						kind: "Provider" as const,
						message: err.message,
						details: { ...(err.status !== undefined ? { upstreamStatus: err.status } : {}) },
					},
				},
				502,
			);
		}
		if (err instanceof OpenAiCompatTtsConfigError) {
			// TTS profile config problem (missing/empty endpoint after
			// normalization): the caller's config is incomplete, not a server
			// fault — 400 with the Validation kind, matching
			// httpStatusForDomainError's mapping for the same vocabulary.
			return c.json({ error: { kind: "Validation" as const, message: err.message } }, 400);
		}
		if (isDomainError(err)) {
			const json = domainErrorToJson(err);
			return c.json({ ...json, error: { ...json.error, ...userMessageSavedFlag(err) } }, httpStatusForDomainError(err) as 400 | 401 | 404 | 409 | 422 | 500 | 502 | 503 | 507);
		}
		if (err instanceof HTTPException) {
			// Framework-raised client errors (e.g. the json validator's
			// "Malformed JSON in request body") carry their own status.
			return err.getResponse();
		}
		console.error("[unhandled]", err);
		return c.json(
			{ error: { kind: "Internal" as const, message: err instanceof Error ? err.message : "Unknown server error", ...userMessageSavedFlag(err) } },
			500,
		);
	});

	// ─── Routes ─────────────────────────────────────────────────────────

	app.get("/health", (c) => {
		return c.json({
			ok: true,
			service: "vibe-tavern-api",
			time: new Date().toISOString(),
		});
	});

	app.route("/", apiRouter);

	// Feature routes must be mounted before static fallback and the final 404.
	deps.configureFeatures?.(app);

	// ─── Static frontend ─────────────────────────────────────────────────
	// Mounted by mountStaticFrontend (static-frontend.ts) — moved there
	// VERBATIM at SU-11/A so the recovery app serves the SAME bundle with the
	// SAME caching behavior (one source, two callers, no second copy).
	await mountStaticFrontend(app, deps);

	app.all("*", (c) => {
		const url = new URL(c.req.url);
		return c.json({ error: `Route not found: ${c.req.method} ${url.pathname}` }, 404);
	});

	return app;
}
