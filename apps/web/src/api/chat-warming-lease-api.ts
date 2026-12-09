/**
 * Chat warming-lease HTTP client (ORR-66).
 *
 * This endpoint is mounted by a FeatureModule rather than the typed route
 * chain, so it sits outside the Hono RPC client's `AppType` and is called
 * with plain `fetch` — the same pattern as `quota-api.ts` (auth header via
 * the stored mobile token, `getGatewayBaseUrl()` for the origin). It lives
 * in its own module (not `chat-api.ts`) because that file sits at 793 lines
 * against the 800-line arch-gate ratchet — appending here would breach it.
 */

import { getGatewayBaseUrl, getMobileToken } from "./client.js";

export interface PostWarmingLeaseInput {
  readonly clientId: string;
  readonly branchId: string;
  readonly profileId: string;
  readonly model: string;
  readonly route: string;
  readonly visible: boolean;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

/**
 * Renew the short warming lease for the currently visible RP chat (ORR-66).
 * The ONLY new request the visible-chat lease hook makes — no quota reads,
 * no catalogue reads, no provider calls. The body carries identity facts
 * only (chat/branch/profile/model/route + the window); NO prompt text and
 * NO credential payload ever cross here (ORR-63).
 *
 * Best-effort by contract: the server rejects stale, replayed, or
 * out-of-scope leases with 400 (and unauthenticated ones with 401 via the
 * app's global auth middleware), so a rejection is the safe state, not an
 * error — the hook simply retries with fresh facts on the next tick. This
 * function therefore never throws: it resolves true only on an explicit
 * server ack and false otherwise, keeping the invisible renewal timer free
 * of error UI.
 */
export async function postWarmingLease(chatId: string, lease: PostWarmingLeaseInput): Promise<boolean> {
  const token = getMobileToken();
  try {
    const response = await fetch(
      `${getGatewayBaseUrl()}/api/chats/${encodeURIComponent(chatId)}/warming-lease`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(lease),
      },
    );
    return response.ok;
  } catch {
    // Fail-closed renewal: a network failure leaves the server without a
    // lease, which is exactly the safe state — the next tick retries with
    // fresh facts. Nothing is surfaced; the hook is invisible by contract.
    return false;
  }
}
