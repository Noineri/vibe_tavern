import type { ProviderErrorCategory } from "@vibe-tavern/api-contracts";

export type RpcResponse = { ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> };

/** Shape of an error response body returned by the API. */
export interface RpcErrorBody {
  error?: string | { message?: string; code?: string; details?: { category?: ProviderErrorCategory; reason?: string } };
}

/** A failed RPC call carrying its HTTP status — callers that branch on the
 *  status (e.g. the instruction-template auto-number retry on 409) can;
 *  everything else keeps treating it as a plain `Error` with a message. */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly providerCategory?: ProviderErrorCategory,
    readonly reason?: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/** Success body of a Hono RPC response: error-status variants are dropped. */
export type RpcBody<R> = R extends { ok: false } ? never : R extends { json(): Promise<infer T> } ? T : never;

/** Success body of an RPC endpoint method, e.g. `RpcData<typeof client.api.scripts.all.$get>`. */
export type RpcData<F extends (...args: never[]) => Promise<RpcResponse>> = RpcBody<Awaited<ReturnType<F>>>;

export async function unwrapRpc<R extends RpcResponse>(response: R): Promise<RpcBody<R>> {
  if (!response.ok) {
    throw await unwrapError(response);
  }
  return response.json() as Promise<RpcBody<R>>;
}

/** Sentinel for a 422 vision_not_supported body (top-level `type` — the
 *  chat message routes' typed-error envelope). use-chat-controller branches
 *  on this instead of showing a raw "Request failed: 422". */
const TYPED_ERROR_SENTINELS: Record<string, string> = {
  vision_not_supported: "VISION_NOT_SUPPORTED",
  voice_transcribe_unavailable: "VOICE_TRANSCRIBE_UNAVAILABLE",
};

export async function unwrapError(response: RpcResponse): Promise<Error> {
  return errorFromBody(await response.json().catch(() => null) as RpcErrorBody | null, response.status);
}

/** The {@link unwrapError} mapping over an already-read body — for callers
 *  that need other fields of the same body (it can be read only once). */
export function errorFromBody(errorBody: RpcErrorBody | null, status: number): Error {
  const error = errorBody?.error;
  if (error && typeof error === "object" && error.code === "VISION_NOT_SUPPORTED") {
    return new Error("VISION_NOT_SUPPORTED");
  }
  // Typed 422 bodies from the chat message routes carry the discriminator in
  // a top-level `type` field ({ type, message, attachments }).
  const typed = (errorBody as { type?: unknown } | null)?.type;
  if (typeof typed === "string" && typed in TYPED_ERROR_SENTINELS) {
    return new Error(TYPED_ERROR_SENTINELS[typed]);
  }
  const message = typeof error === "string" ? error : error?.message || `Request failed: ${status}`;
  const category = typeof error === "object" && typeof error?.details?.category === "string" ? error.details.category : undefined;
  const reason = typeof error === "object" && typeof error?.details?.reason === "string" ? error.details.reason : undefined;
  return new RpcError(message, status, category, reason);
}
