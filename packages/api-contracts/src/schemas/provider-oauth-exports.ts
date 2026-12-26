/**
 * The provider OAuth / SIWC helper schema re-exports, extracted verbatim
 * from `schemas/index.ts` when the DS-11 data-directory contracts unit
 * pushed that flat barrel over the 800-line ratchet — the gate's only
 * remedy is extraction. Part of the package's public surface through the
 * barrel's `export *`; no import site changes.
 */
export {
  clientProviderAuthorizationSchema, providerAuthorizationSchema, providerPlanBindingSchema,
  providerOAuthAccountParamsSchema, providerOAuthBackgroundConsentSchema, providerOAuthEmptyRequestSchema,
  providerOAuthFlowParamsSchema, providerOAuthFlowStatusSchema, providerOAuthLaunchPath,
  providerOAuthLoginRequestSchema, providerOAuthLoginResponseSchema, providerOAuthSignOutResponseSchema,
  providerOAuthStatusSchema, providerOAuthWelcomeResponseSchema,
  type ClientProviderAuthorization, type ProviderOAuthAccountSummary, type ProviderOAuthBackgroundConsent,
  type ProviderOAuthFlowStatus, type ProviderOAuthLinkSummary, type ProviderOAuthLoginRequest,
  type ProviderOAuthLoginResponse, type ProviderOAuthSignOutResponse, type ProviderOAuthStatus, type ProviderOAuthWelcomeResponse,
} from "./provider-oauth-schema.js";
export {
  SIWC_HELPER_PROTOCOL_VERSION, SIWC_HELPER_SOCKET_PATH, SIWC_HELPER_MAX_FRAME_BYTES,
  decodeSiwcHelperFrame, siwcHelperPortSchema, siwcHelperCodeSchema,
  siwcHeadlessPairingRequestSchema, siwcHeadlessPairingSchema, siwcHelperLinkParamsSchema, siwcHelperRevokedSchema,
  type SiwcHeadlessPairing,
  siwcLocalHelperConnectSchema, siwcHelperAttemptParamsSchema, siwcLocalHelperOfferSchema,
  siwcLocalHelperApprovalSchema, siwcLocalHelperConnectedSchema, siwcLocalHelperCancelledSchema,
  type SiwcLocalHelperConnect, type SiwcLocalHelperOffer, type SiwcLocalHelperApproval, type SiwcLocalHelperConnected,
  siwcHelperCommandSchema, siwcHelperEventSchema, siwcHelperResponsesBodySchema, siwcHelperResponseEventSchema,
  type SiwcHelperCommand, type SiwcHelperEvent, type SiwcHelperResponsesBody, type SiwcHelperFailure, type SiwcHelperResponseEvent,
} from "./provider-helper-schema.js";
