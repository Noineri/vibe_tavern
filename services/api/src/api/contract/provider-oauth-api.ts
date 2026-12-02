import type {
  ProviderOAuthBackgroundConsent, ProviderOAuthFlowStatus, ProviderOAuthLoginResponse,
  ProviderOAuthSignOutResponse, ProviderOAuthStatus, ProviderOAuthWelcomeResponse, SiwcHeadlessPairing,
  SiwcLocalHelperApproval, SiwcLocalHelperConnected, SiwcLocalHelperConnect, SiwcLocalHelperOffer,
} from "@vibe-tavern/api-contracts";
import type { ProviderPlanBinding } from "@vibe-tavern/domain";
import type { ProviderModelOption } from "../../domain/providers/provider-transport.js";

/**
 * The route-facing slice of the ChatGPT-plan sign-in (plan SO-24, wave 2
 * items 11–12) — the narrow contract behind `routes/provider-oauth.ts`,
 * mirroring every other runtime slice: the wire shapes are the SO-13
 * contracts, the flow/custody logic lives in the SO-22/SO-23 domain modules,
 * and this interface is only the typed seam the routes consume.
 *
 * Routes served:
 *
 *   GET  /api/providers/oauth/openai/status                          — safe read
 *   POST /api/providers/oauth/openai/login                           — local admin
 *   GET  /api/providers/oauth/openai/login/:flowId/status            — safe read
 *   POST /api/providers/oauth/openai/login/:flowId/cancel            — local admin
 *   GET  /api/providers/oauth/openai/login/:flowId/launch            — local admin
 *   POST /api/providers/oauth/openai/accounts/:accountId/sign-out    — local admin
 *   POST /api/providers/oauth/openai/accounts/:accountId/acknowledge-welcome — local admin
 *   POST /api/providers/oauth/openai/background-consent              — local admin
 *
 * The caller passes the browser-session owner identity (`owner`) that the
 * route derives from its server-issued session cookie; the SO-22 flow
 * manager refuses any status read, cancel, or launch whose owner differs
 * from the one that started the flow. Safe status reads carry the ordinary
 * VT auth/origin policy only; every credential operation is additionally
 * gated to the machine's own loopback socket by the route.
 *
 * Every method's failure is a DomainError mapped by the app-level handler:
 * an unknown flow or account → 404, a malformed owner → 400, an
 * unavailable listener or local credential storage → 500, and a consent or
 * acknowledgment against a signed-out account or a revoked helper link →
 * 409. No member ever returns or logs a token, an authorize URL, or any
 * other provider material.
 */
export interface ProviderOAuthRuntimeApi {
  /** Only present on a runtime explicitly started with the private headless port. */
  readonly helperHeadless?: {
    issuePairing(linkId?: string): Promise<SiwcHeadlessPairing>;
    revokeLink(linkId: string): Promise<void>;
  };
  /** The sign-in device opens the private forward and asks for separate local consent. */
  readonly helperLocal?: {
    connect(owner: string, input: SiwcLocalHelperConnect, signal?: AbortSignal): Promise<SiwcLocalHelperOffer>;
    approve(owner: string, attemptId: string, input: SiwcLocalHelperApproval): Promise<SiwcLocalHelperConnected>;
    cancel(owner: string, attemptId: string): Promise<void>;
    revokeLink(linkId: string): Promise<void>;
  };
  /** The sanitized overview: fixed capabilities plus the saved accounts and
   * helper links with their non-secret readiness and consent markers. */
  status(): Promise<ProviderOAuthStatus>;
  /** An owner-admitted explicit listing for a draft with no saved profile. */
  listDraftModels(binding: ProviderPlanBinding): Promise<ProviderModelOption[]>;
  /** Start a sign-in flow for this owner — a new registration, or the given
   * saved account's re-login with its retained issued client ID. Returns the
   * one-use VT launch path, never an OpenAI URL. */
  startLogin(owner: string, accountId?: string): Promise<ProviderOAuthLoginResponse>;
  /** The owner's view of one flow: waiting, a terminal result, or expired. */
  flowStatus(flowId: string, owner: string): Promise<ProviderOAuthFlowStatus>;
  /** Cancel the owner's flow; a completion already in flight owns the outcome. */
  cancelLogin(flowId: string, owner: string): Promise<ProviderOAuthFlowStatus>;
  /** The attempt's numeric-loopback listener URL (one-use ticket included)
   * that the launch route 302s the owner's browser to. */
  launchTarget(flowId: string, owner: string): Promise<string>;
  /** The full SO-23 sign-out sequence for one saved account: abort its
   * in-flight plan calls, bounded revocation, local clearing, retained
   * registration. Never touches another account. */
  signOut(accountId: string): Promise<ProviderOAuthSignOutResponse>;
  /** Persist the per-account welcome acknowledgment for a signed-in account. */
  acknowledgeWelcome(accountId: string): Promise<ProviderOAuthWelcomeResponse>;
  /** Set or clear the explicit background-use permission for exactly the
   * given local-account or helper-link plan binding. */
  setBackgroundConsent(
    binding: ProviderOAuthBackgroundConsent["planBinding"],
    allowed: boolean,
  ): Promise<ProviderOAuthBackgroundConsent>;
}
