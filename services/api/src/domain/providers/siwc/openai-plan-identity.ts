/**
 * ID-token and granted-scope validation for the OpenAI "Sign in with ChatGPT"
 * plan flow (plan SO-22, wave 2 item 3).
 *
 * Validates, in this order: compact JWT structure, the algorithm allowlist,
 * the signature against the discovery JWKS (`node:crypto` — no new production
 * dependency; the plan forbids one), then the claims: issuer, audience equal
 * to the issued client id, expiry with a small clock-skew allowance, the
 * attempt's nonce, and — for a returning account — the verified `sub` against
 * the stored registration ("confirm the new ID token's verified identity
 * matches the selected account before replacing credentials").
 *
 * A verified identity alone is NOT authorization for inference: the granted
 * `chatgpt.tokens.use.direct` scope decides plan readiness elsewhere. This
 * module only reports what the token proves.
 *
 * @module providers/siwc/openai-plan-identity
 */

import { createPublicKey, verify as verifySignature, type KeyObject } from "node:crypto";
import { z } from "zod";
import type { JsonWebKeyRecord } from "./oidc-discovery.js";

/** Allowance for signer/consumer clock drift; OpenAI-issued tokens are short-lived. */
const EXPIRY_LEEWAY_MS = 60_000;

const SIGNATURE_ALGORITHM_KEY_TYPES = {
  ES256: "EC",
  RS256: "RSA",
} as const;

const ERROR_MESSAGES = {
  malformed: "The ID token could not be parsed or verified.",
} as const;

/** Fixed, credential-free messages only — token contents are never surfaced. */
export class OpenAiPlanIdentityError extends Error {
  constructor(readonly code: keyof typeof ERROR_MESSAGES = "malformed") {
    super(ERROR_MESSAGES[code]);
    this.name = "OpenAiPlanIdentityError";
  }
}

// Non-strict on purpose: ID tokens carry additional claims (iat, at_hash,
// org claims, …) that must not fail validation.
const headerSchema = z.object({
  alg: z.string(),
  kid: z.string().min(1),
});
const claimsSchema = z.object({
  iss: z.string().min(1),
  aud: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  sub: z.string().min(1).max(1024),
  exp: z.number().int(),
  azp: z.string().min(1).optional(),
  nonce: z.string().min(1).optional(),
  email: z.string().min(1).max(320).optional(),
});

export interface PlanSignInIdentityInput {
  /** The compact JWS from the token response. */
  readonly idToken: string;
  /** Keys fetched from the discovery-validated JWKS. */
  readonly keys: readonly JsonWebKeyRecord[];
  readonly expectedIssuer: string;
  /** The issued client id this attempt authenticated with. */
  readonly expectedClientId: string;
  readonly expectedNonce: string;
  readonly nowMs: number;
  /** Stored registration subject for a returning sign-in; null for a new one. */
  readonly existingSubject: string | null;
}

export type PlanSignInIdentity =
  | { readonly ok: true; readonly subject: string; readonly email: string | null }
  | { readonly ok: false; readonly reason: "invalid_identity" | "account_mismatch" };

interface ParsedToken {
  readonly alg: string;
  readonly kid: string;
  readonly claims: z.infer<typeof claimsSchema>;
  readonly signingInput: string;
  readonly signature: Buffer;
}

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function decodeSegment(segment: string): unknown {
  if (!BASE64URL_PATTERN.test(segment)) throw new OpenAiPlanIdentityError();
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    throw new OpenAiPlanIdentityError();
  }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    throw new OpenAiPlanIdentityError();
  }
  return decoded;
}

function parseCompactToken(idToken: string): ParsedToken {
  const parts = idToken.split(".");
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) throw new OpenAiPlanIdentityError();
  const [encodedHeader, encodedClaims, encodedSignature] = parts as [string, string, string];
  if (!BASE64URL_PATTERN.test(encodedSignature)) throw new OpenAiPlanIdentityError();
  const header = headerSchema.safeParse(decodeSegment(encodedHeader));
  const claims = claimsSchema.safeParse(decodeSegment(encodedClaims));
  if (!header.success || !claims.success) throw new OpenAiPlanIdentityError();
  return {
    alg: header.data.alg,
    kid: header.data.kid,
    claims: claims.data,
    signingInput: `${encodedHeader}.${encodedClaims}`,
    signature: Buffer.from(encodedSignature, "base64url"),
  };
}

function importVerificationKey(key: JsonWebKeyRecord): KeyObject | null {
  try {
    if (key.kty === "EC" && key.crv === "P-256" && key.x !== null && key.y !== null) {
      return createPublicKey({ key: { kty: "EC", crv: "P-256", x: key.x, y: key.y }, format: "jwk" });
    }
    if (key.kty === "RSA" && key.n !== null && key.e !== null) {
      return createPublicKey({ key: { kty: "RSA", n: key.n, e: key.e }, format: "jwk" });
    }
  } catch {
    // A malformed key must not crash the flow; signature check just fails.
    return null;
  }
  return null;
}

function selectVerificationKey(parsed: ParsedToken, keys: readonly JsonWebKeyRecord[]): KeyObject | null {
  const expectedKeyType = SIGNATURE_ALGORITHM_KEY_TYPES[parsed.alg as keyof typeof SIGNATURE_ALGORITHM_KEY_TYPES];
  if (expectedKeyType === undefined) return null;
  for (const key of keys) {
    if (key.kid !== parsed.kid || key.kty !== expectedKeyType) continue;
    if (key.alg !== null && key.alg !== parsed.alg) continue;
    if (key.use !== null && key.use !== "sig") continue;
    const imported = importVerificationKey(key);
    if (imported !== null) return imported;
  }
  return null;
}

/** Verify the signature over `header.payload`. ES256 JWS signatures are raw
 * `r||s` (64 bytes); the runtime's `dsaEncoding: "ieee-p1363"` accepts that
 * form directly (verified against the installed Bun version). RS256 signatures
 * verify as-is. */
function verifyTokenSignature(parsed: ParsedToken, key: KeyObject): boolean {
  if (parsed.alg === "ES256") {
    if (parsed.signature.length !== 64) return false;
    return verifySignature("sha256", Buffer.from(parsed.signingInput, "utf8"), { key, dsaEncoding: "ieee-p1363" }, parsed.signature);
  }
  return verifySignature("sha256", Buffer.from(parsed.signingInput, "utf8"), key, parsed.signature);
}

function audienceMatches(claims: z.infer<typeof claimsSchema>, expectedClientId: string): boolean {
  const { aud, azp } = claims;
  if (typeof aud === "string") return aud === expectedClientId;
  if (!aud.includes(expectedClientId)) return false;
  // OIDC: a multi-audience token must bind the client explicitly via azp.
  return aud.length === 1 || azp === expectedClientId;
}

/** Validate one sign-in's ID token end to end. Never throws for a bad token —
 * a typed result lets the flow settle the exact contract failure reason. */
export function validatePlanSignInIdentity(input: PlanSignInIdentityInput): PlanSignInIdentity {
  const invalid: PlanSignInIdentity = { ok: false, reason: "invalid_identity" };
  let parsed: ParsedToken;
  try {
    parsed = parseCompactToken(input.idToken);
  } catch {
    return invalid;
  }
  const key = selectVerificationKey(parsed, input.keys);
  if (key === null || !verifyTokenSignature(parsed, key)) return invalid;
  const { claims } = parsed;
  if (claims.iss !== input.expectedIssuer) return invalid;
  if (!audienceMatches(claims, input.expectedClientId)) return invalid;
  if (claims.exp * 1000 <= input.nowMs - EXPIRY_LEEWAY_MS) return invalid;
  if (claims.nonce !== input.expectedNonce) return invalid;
  if (input.existingSubject !== null && claims.sub !== input.existingSubject) {
    return { ok: false, reason: "account_mismatch" };
  }
  return { ok: true, subject: claims.sub, email: claims.email ?? null };
}
