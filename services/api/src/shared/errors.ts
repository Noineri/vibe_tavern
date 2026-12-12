export type DomainErrorKind =
  | "NotFound"
  | "Validation"
  | "Conflict"
  | "Unprocessable"
  | "Provider"
  | "Cancelled"
  | "Unauthorized"
  | "Storage"
  | "Unavailable"
  | "Internal";

export interface DomainErrorPayload {
  kind: DomainErrorKind;
  message: string;
  resource?: string;
  details?: Record<string, unknown>;
}

export class DomainError extends Error {
  readonly kind: DomainErrorKind;
  readonly resource?: string;
  readonly details?: Record<string, unknown>;

  constructor(payload: DomainErrorPayload) {
    super(payload.message);
    this.name = `DomainError(${payload.kind})`;
    this.kind = payload.kind;
    this.resource = payload.resource;
    this.details = payload.details;
  }
}

export function notFound(resource: string, message?: string): DomainError {
  return new DomainError({
    kind: "NotFound",
    resource,
    message: message ?? `${resource} not found`,
  });
}

export function validation(message: string, details?: Record<string, unknown>): DomainError {
  return new DomainError({ kind: "Validation", message, details });
}

export function conflict(message: string, details?: Record<string, unknown>): DomainError {
  return new DomainError({ kind: "Conflict", message, details });
}

/** Semantically invalid well-formed input (HTTP 422) — e.g. an action that is
 *  not in the legal set, a missing required method, or a denied capability.
 *  Distinct from {@link validation} (HTTP 400), which is for malformed input the
 *  server could not parse. Used by the interactive-runtime contract. */
export function unprocessable(message: string, details?: Record<string, unknown>): DomainError {
  return new DomainError({ kind: "Unprocessable", message, details });
}

export function providerError(message: string, details?: Record<string, unknown>): DomainError {
  return new DomainError({ kind: "Provider", message, details });
}

export function cancelled(message = "Operation was cancelled"): DomainError {
  return new DomainError({ kind: "Cancelled", message });
}

export function unauthorized(message: string): DomainError {
  return new DomainError({ kind: "Unauthorized", message });
}

/** Temporarily not serving this request — HTTP 503. Used by the restore
 *  hold's grace window (RV-6): a staged restore is about to end the
 *  process, so data-changing requests are refused for that window with the
 *  stable reason `restore_staged_awaiting_restart`, never silently lost. */
export function unavailable(message: string, details?: Record<string, unknown>): DomainError {
  return new DomainError({ kind: "Unavailable", message, details });
}

export function internal(message: string, cause?: unknown): DomainError {
  return new DomainError({
    kind: "Internal",
    message,
    details: cause ? { cause: String(cause) } : undefined,
  });
}

export function isDomainError(value: unknown): value is DomainError {
  return value instanceof DomainError;
}

/** The ONE kind→status table — `as const` so the status union is DERIVED from
 *  it, never hand-kept beside it (SU-12/A2: a hand-kept list omitted 499).
 *  `Storage` → 507 (RFC 4918's Insufficient Storage): the request was fine
 *  and the archive was fine — the volume could not hold the work (RV-5b; the
 *  classifier lives in domain/backup/storage-errors.ts). `Unavailable` →
 *  503 (RV-6): a staged restore is about to end the process; the request
 *  must be retried after the restart. */
const STATUS_BY_KIND = {
  NotFound: 404,
  Validation: 400,
  Conflict: 409,
  Unprocessable: 422,
  Provider: 502,
  Cancelled: 499,
  Unauthorized: 401,
  Storage: 507,
  Unavailable: 503,
  Internal: 500,
} as const;

/** Every status the shared mapping can produce — derived, so a new kind
 *  carries its status into the type. */
export type DomainErrorStatus = (typeof STATUS_BY_KIND)[DomainErrorKind];

export function httpStatusForDomainError(error: DomainError): DomainErrorStatus {
  return STATUS_BY_KIND[error.kind];
}

export function domainErrorToJson(error: DomainError): { error: DomainErrorPayload } {
  return {
    error: {
      kind: error.kind,
      message: error.message,
      resource: error.resource,
      details: error.details,
    },
  };
}
