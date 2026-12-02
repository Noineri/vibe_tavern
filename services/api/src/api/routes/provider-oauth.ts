import { Hono, type Context, type MiddlewareHandler } from "hono";
import { zValidator } from "@hono/zod-validator";
import { getCookie, setCookie } from "hono/cookie";
import * as schemas from "@vibe-tavern/api-contracts";
import type { ProviderOAuthRuntimeApi } from "../contract/provider-oauth-api.js";
import { hasForwardedHeaders } from "../../domain/providers/siwc/helper-headless-runtime.js";

/**
 * The ChatGPT-plan sign-in routes (plan SO-24, wave 2 items 11–12) over the
 * `providerOAuth` runtime slice.
 *
 * Two policies, per the wave: the safe status reads ride the ordinary VT
 * auth/origin policy the app mounts globally (origin guard + mobile token);
 * every credential operation additionally passes the LOCAL-ADMIN gate below.
 *
 * The gate decides from the request's ACTUAL SOCKET only — it is deliberately
 * NOT a fork of mobile-auth's `isTrustedClient`, which honors the
 * `VIBE_TAVERN_TRUST_PRIVATE` escape hatch: trusting a private subnet or a
 * forwarding header would let a remote browser that merely reaches a local
 * URL obtain an OpenAI redirect, and the SIWC plan forbids inferring
 * authentication from `Host`, a trusted subnet, or a forwarding header. A
 * LAN or forwarded admin session therefore cannot start, launch, cancel, or
 * operate accounts; it receives the refusal the SPA presents as "complete
 * sign-in on the VT device".
 *
 * Flow ownership rides a server-issued browser-session cookie (`HttpOnly`,
 * `SameSite=Lax`, scoped to this route tree). It is the only carrier that
 * works for the launch step, which is a top-level browser navigation —
 * custom headers do not ride navigations, and the launch path the SO-13
 * contract pins carries no owner segment. The SO-22 flow manager refuses any
 * status read, cancel, or launch whose owner differs from the session that
 * started the flow.
 *
 * Every response of this module carries `Cache-Control: no-store` (errors
 * included — the middleware wraps `next()` in try/finally), and the launch
 * redirect adds `Referrer-Policy: no-referrer` so the VT origin never leaks
 * into the loopback-listener → OpenAI navigation chain. No response ever
 * contains an OpenAI authorize URL, a launch ticket, or a token: the browser
 * reaches OpenAI only through the one-use 302 chain the SO-22 listener owns.
 */
const OAUTH_ROOT = "/api/providers/oauth/openai";
const OAUTH_SESSION_COOKIE = "vt_oauth_session";
const OAUTH_SESSION_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LOOPBACK_SOCKETS: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOCAL_ADMIN_MESSAGE = "Sign-in and ChatGPT account operations must be started on the device running Vibe Tavern.";

/** Reads the browser-session owner without issuing one. */
function readSessionOwner(c: Context): string | null {
  const value = getCookie(c, OAUTH_SESSION_COOKIE);
  return value !== undefined && OAUTH_SESSION_PATTERN.test(value) ? value : null;
}

/** The session owner for a credential or flow operation: the existing cookie,
 * or a freshly issued one when this is the browser's first contact with the
 * sign-in routes. The issued id is set on whatever response this request
 * produces, so the SPA's very next top-level launch navigation carries it. */
function requireSessionOwner(c: Context): string {
  const existing = readSessionOwner(c);
  if (existing !== null) return existing;
  const issued = crypto.randomUUID();
  setCookie(c, OAUTH_SESSION_COOKIE, issued, {
    path: OAUTH_ROOT,
    httpOnly: true,
    sameSite: "Lax",
  });
  return issued;
}

/** Strict loopback-socket gate for credential operations (see module comment). */
const requireLocalAdmin: MiddlewareHandler = async (c, next) => {
  if (!isPrivateAdmin(c)) {
    return c.json({ error: { kind: "Forbidden", message: LOCAL_ADMIN_MESSAGE } }, 403);
  }
  await next();
};

function isPrivateAdmin(c: Context): boolean {
  const url = new URL(c.req.url);
  const origin = c.req.header("Origin");
  return LOOPBACK_SOCKETS.has(c.get("remoteIp")) && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
    !hasForwardedHeaders(c.req.raw.headers) && (origin === undefined || origin === url.origin);
}

/** An SSH-forwarded admin page sees a loopback URL on a loopback socket. Ordinary reverse proxies are not an admin path. */
const requirePrivateHelperAdmin: MiddlewareHandler = async (c, next) => {
  if (!isPrivateAdmin(c)) {
    return c.json({ error: { kind: "Forbidden", message: "Manage the ChatGPT helper from a private local admin page." } }, 403);
  }
  await next();
};

/** no-store on every response of the module, error responses included. */
const noStore: MiddlewareHandler = async (c, next) => {
  try {
    await next();
  } finally {
    c.header("Cache-Control", "no-store");
  }
};

export function createProviderOAuthRoutes(runtime: ProviderOAuthRuntimeApi) {
  const requireConsentAdmin: MiddlewareHandler = (c, next) =>
    (runtime.helperHeadless ? requirePrivateHelperAdmin : requireLocalAdmin)(c, next);
  return new Hono()
    .use(`${OAUTH_ROOT}/*`, noStore)
    // ── Safe status reads: ordinary VT auth/origin policy only ──
    .get(`${OAUTH_ROOT}/status`, async (c) => {
      return c.json({ ...await runtime.status(), localAdmin: isPrivateAdmin(c) });
    })
    .get(`${OAUTH_ROOT}/login/:flowId/status`, zValidator("param", schemas.providerOAuthFlowParamsSchema), async (c) => {
      return c.json(await runtime.flowStatus(c.req.valid("param").flowId, requireSessionOwner(c)));
    })
    // The composed plan catalog enforces exact owner admission (not the
    // generic mobile token query or trusted-subnet rules).
    .post(`${OAUTH_ROOT}/models`, zValidator("json", schemas.providerPlanBindingSchema), async (c) => {
      return c.json({ models: await runtime.listDraftModels(c.req.valid("json")) });
    })
    // ── Credential operations: local-admin gate + session ownership ──
    .post(`${OAUTH_ROOT}/login`, requireLocalAdmin, zValidator("json", schemas.providerOAuthLoginRequestSchema), async (c) => {
      const { accountId } = c.req.valid("json");
      return c.json(await runtime.startLogin(requireSessionOwner(c), accountId));
    })
    .get(`${OAUTH_ROOT}/login/:flowId/launch`, requireLocalAdmin, zValidator("param", schemas.providerOAuthFlowParamsSchema), async (c) => {
      const target = await runtime.launchTarget(c.req.valid("param").flowId, requireSessionOwner(c));
      c.header("Referrer-Policy", "no-referrer");
      return c.redirect(target, 302);
    })
    .post(`${OAUTH_ROOT}/login/:flowId/cancel`, requireLocalAdmin, zValidator("param", schemas.providerOAuthFlowParamsSchema), zValidator("json", schemas.providerOAuthEmptyRequestSchema), async (c) => {
      return c.json(await runtime.cancelLogin(c.req.valid("param").flowId, requireSessionOwner(c)));
    })
    .post(`${OAUTH_ROOT}/accounts/:accountId/sign-out`, requireLocalAdmin, zValidator("param", schemas.providerOAuthAccountParamsSchema), zValidator("json", schemas.providerOAuthEmptyRequestSchema), async (c) => {
      return c.json(await runtime.signOut(c.req.valid("param").accountId));
    })
    .post(`${OAUTH_ROOT}/accounts/:accountId/acknowledge-welcome`, requireLocalAdmin, zValidator("param", schemas.providerOAuthAccountParamsSchema), zValidator("json", schemas.providerOAuthEmptyRequestSchema), async (c) => {
      return c.json(await runtime.acknowledgeWelcome(c.req.valid("param").accountId));
    })
    .post(`${OAUTH_ROOT}/background-consent`, requireConsentAdmin, zValidator("json", schemas.providerOAuthBackgroundConsentSchema), async (c) => {
      const body = c.req.valid("json");
      return c.json(await runtime.setBackgroundConsent(body.planBinding, body.allowed));
    })
    .post(`${OAUTH_ROOT}/helper/pairing`, requirePrivateHelperAdmin, zValidator("json", schemas.siwcHeadlessPairingRequestSchema), async (c) => {
      if (!runtime.helperHeadless) return c.notFound();
      return c.json(await runtime.helperHeadless.issuePairing(c.req.valid("json").linkId));
    })
    .post(`${OAUTH_ROOT}/helper/links/:linkId/revoke`, requirePrivateHelperAdmin, zValidator("param", schemas.siwcHelperLinkParamsSchema), zValidator("json", schemas.providerOAuthEmptyRequestSchema), async (c) => {
      const helper = runtime.helperHeadless ?? runtime.helperLocal;
      if (!helper) return c.notFound();
      await helper.revokeLink(c.req.valid("param").linkId);
      return c.json(schemas.siwcHelperRevokedSchema.parse({ revoked: true }));
    })
    .post(`${OAUTH_ROOT}/helper/connect`, requirePrivateHelperAdmin, zValidator("json", schemas.siwcLocalHelperConnectSchema), async (c) => {
      if (!runtime.helperLocal) return c.notFound();
      return c.json(await runtime.helperLocal.connect(requireSessionOwner(c), c.req.valid("json"), c.req.raw.signal));
    })
    .post(`${OAUTH_ROOT}/helper/attempts/:attemptId/approve`, requirePrivateHelperAdmin, zValidator("param", schemas.siwcHelperAttemptParamsSchema), zValidator("json", schemas.siwcLocalHelperApprovalSchema), async (c) => {
      if (!runtime.helperLocal) return c.notFound();
      return c.json(await runtime.helperLocal.approve(requireSessionOwner(c), c.req.valid("param").attemptId, c.req.valid("json")));
    })
    .post(`${OAUTH_ROOT}/helper/attempts/:attemptId/cancel`, requirePrivateHelperAdmin, zValidator("param", schemas.siwcHelperAttemptParamsSchema), zValidator("json", schemas.providerOAuthEmptyRequestSchema), async (c) => {
      if (!runtime.helperLocal) return c.notFound();
      await runtime.helperLocal.cancel(requireSessionOwner(c), c.req.valid("param").attemptId);
      return c.json(schemas.siwcLocalHelperCancelledSchema.parse({ cancelled: true }));
    });
}
