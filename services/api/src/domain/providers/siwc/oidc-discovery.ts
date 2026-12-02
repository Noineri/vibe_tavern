/**
 * OIDC discovery and JWKS retrieval for the OpenAI "Sign in with ChatGPT"
 * plan flow (plan SO-22, wave 2 item 3).
 *
 * The authorize/token endpoints are pinned wire facts (plan constraint:
 * "Local OAuth only" — the OpenAI SIWC documented endpoints). Discovery is
 * fetched through the injected `fetch` on every completion and VALIDATED
 * against those pins: any drift stops the flow (`provider_unavailable`)
 * instead of relaxing the guard. Only `jwks_uri` is taken live from the
 * document, so ID-token signatures are always checked against the issuer's
 * current keys.
 *
 * Every fetch is bounded by a timeout so a hung provider request can never
 * wedge a completing sign-in (a completing flow would otherwise block
 * `cancel` indefinitely).
 *
 * @module providers/siwc/oidc-discovery
 */

import { z } from "zod";

/** The SIWC OIDC issuer; also the discovery base URL. */
export const SIWC_ISSUER = "https://auth.openai.com";
export const SIWC_DISCOVERY_PATH = "/.well-known/openid-configuration";
/** Pinned wire facts (plan constraint + official sign-in page). */
export const SIWC_AUTHORIZATION_ENDPOINT = "https://auth.openai.com/api/accounts/authorize";
export const SIWC_TOKEN_ENDPOINT = "https://auth.openai.com/api/accounts/oauth/token";

/** Bound for each provider metadata fetch; also used by the code exchange. */
export const PROVIDER_FETCH_TIMEOUT_MS = 15_000;

const ERROR_MESSAGES = {
  incompatible: "The OpenAI OIDC discovery document no longer matches the pinned SIWC endpoints.",
  unavailable: "The OpenAI OIDC discovery or JWKS document could not be fetched.",
} as const;

/** Fixed, credential-free messages only — provider response bodies are never
 * surfaced (plan constraint: no raw OpenAI responses). */
export class OidcDiscoveryError extends Error {
  constructor(readonly code: keyof typeof ERROR_MESSAGES) {
    super(ERROR_MESSAGES[code]);
    this.name = "OidcDiscoveryError";
  }
}

export interface OpenIdConfiguration {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  /** Taken live from the document (SO-23): the revocation target for
   * sign-out. Absent or non-issuer values yield `null` — sign-in
   * must not break over non-authentication metadata, and revocation then
   * reports unconfirmed instead of aiming tokens anywhere unpinned. */
  readonly revocationEndpoint: string | null;
}

/** One signing key from the issuer's JWKS, narrowed to what verification uses.
 * The document may carry unrelated keys; they are filtered, not stored. */
export type JsonWebKeyRecord = {
  readonly kty: "EC" | "RSA";
  readonly kid: string;
  readonly alg: string | null;
  readonly use: string | null;
  readonly crv: string | null;
  readonly n: string | null;
  readonly e: string | null;
  readonly x: string | null;
  readonly y: string | null;
};

// Non-strict on purpose: OpenAI's documents carry additional metadata fields
// (and JWKS keys carry their own extras) that must not fail the flow.
const openIdConfigurationSchema = z.object({
  issuer: z.string().min(1).max(2048),
  authorization_endpoint: z.string().min(1).max(2048),
  token_endpoint: z.string().min(1).max(2048),
  jwks_uri: z.string().min(1).max(2048),
  revocation_endpoint: z.string().min(1).max(2048).optional(),
});

const jsonWebKeySchema = z.object({
  kty: z.string(),
  kid: z.string().min(1).max(2048),
  alg: z.string().min(1).max(64).nullish(),
  use: z.string().min(1).max(64).nullish(),
  crv: z.string().min(1).max(64).nullish(),
  n: z.string().min(1).max(8192).nullish(),
  e: z.string().min(1).max(1024).nullish(),
  x: z.string().min(1).max(8192).nullish(),
  y: z.string().min(1).max(8192).nullish(),
});

const jsonWebKeySetSchema = z.object({ keys: z.array(jsonWebKeySchema) });

/** Only algorithms this module can verify (see openai-plan-identity.ts). */
const SIGNING_KEY_ALGORITHMS = new Set(["ES256", "RS256"]);

async function fetchJsonDocument(fetchFn: typeof fetch, url: string, ownerSignal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(PROVIDER_FETCH_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchFn(url, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: ownerSignal ? AbortSignal.any([ownerSignal, timeout]) : timeout,
    });
  } catch {
    // Network/timeout failures carry no provider content worth surfacing.
    throw new OidcDiscoveryError("unavailable");
  }
  if (!response.ok) throw new OidcDiscoveryError("unavailable");
  try {
    return await response.json();
  } catch {
    throw new OidcDiscoveryError("unavailable");
  }
}

/** Fetch discovery and validate the pinned SIWC endpoints against it. */
export async function fetchOpenIdConfiguration(fetchFn: typeof fetch, signal?: AbortSignal): Promise<OpenIdConfiguration> {
  const document = await fetchJsonDocument(fetchFn, SIWC_ISSUER + SIWC_DISCOVERY_PATH, signal);
  const parsed = openIdConfigurationSchema.safeParse(document);
  if (!parsed.success
    || parsed.data.issuer !== SIWC_ISSUER
    || parsed.data.authorization_endpoint !== SIWC_AUTHORIZATION_ENDPOINT
    || parsed.data.token_endpoint !== SIWC_TOKEN_ENDPOINT) {
    throw new OidcDiscoveryError("incompatible");
  }
  const jwksUri = issuerEndpoint(parsed.data.jwks_uri);
  if (jwksUri === null) throw new OidcDiscoveryError("incompatible");
  return {
    issuer: parsed.data.issuer,
    authorizationEndpoint: parsed.data.authorization_endpoint,
    tokenEndpoint: parsed.data.token_endpoint,
    jwksUri,
    revocationEndpoint: issuerEndpoint(parsed.data.revocation_endpoint),
  };
}

/** Discovery chooses paths within the pinned HTTPS issuer, not new trust roots. */
function issuerEndpoint(value: string | undefined): string | null {
  if (value === undefined) return null;
  try {
    const url = new URL(value);
    return url.origin === SIWC_ISSUER && !url.username && !url.password && !url.hash ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Fetch the JWKS from the discovery-validated `jwks_uri` and keep only the
 * signing keys the identity module can verify. */
export async function fetchJsonWebKeySet(fetchFn: typeof fetch, jwksUri: string, signal?: AbortSignal): Promise<JsonWebKeyRecord[]> {
  const trustedUrl = issuerEndpoint(jwksUri);
  if (trustedUrl === null) throw new OidcDiscoveryError("incompatible");
  const document = await fetchJsonDocument(fetchFn, trustedUrl, signal);
  const parsed = jsonWebKeySetSchema.safeParse(document);
  if (!parsed.success) throw new OidcDiscoveryError("unavailable");
  const keys: JsonWebKeyRecord[] = [];
  for (const key of parsed.data.keys) {
    if (key.kty !== "EC" && key.kty !== "RSA") continue;
    if (key.use !== null && key.use !== undefined && key.use !== "sig") continue;
    if (key.alg !== null && key.alg !== undefined && !SIGNING_KEY_ALGORITHMS.has(key.alg)) continue;
    keys.push({
      kty: key.kty,
      kid: key.kid,
      alg: key.alg ?? null,
      use: key.use ?? null,
      crv: key.crv ?? null,
      n: key.n ?? null,
      e: key.e ?? null,
      x: key.x ?? null,
      y: key.y ?? null,
    });
  }
  return keys;
}
