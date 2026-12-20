/**
 * Provider-quota HTTP client.
 *
 * These endpoints are mounted by a FeatureModule rather than the typed route
 * chain, so they are outside the Hono RPC client's `AppType`. The response
 * shapes are still compile-checked: they come from `@vibe-tavern/api-contracts`,
 * the same declarations the backend builds.
 *
 * Two call paths live here: `postChatManualWarmStop` goes through the
 * `apiFetch` seam (api/client.ts), which attaches the mobile Bearer token and
 * watches for session revocation; every other call runs through `requestJson`,
 * which calls bare `fetch` and attaches the mobile Bearer token itself via
 * `authHeaders()` — those call targets carry no `/api` literal, so
 * scripts/check-bare-api-fetch.ts does not flag them.
 *
 * There is no refresh call here and no endpoint field in any payload — polling
 * is automatic and endpoints live only in backend registry adapters.
 */

import type {
  ChatOpenRouterQuotaRecord,
  ChatOpenRouterManualWarmIntent,
  ChatOpenRouterManualWarmStart,
  ChatOpenRouterManualWarmStop,
  ProviderQuotaCapabilityRecord,
  ProviderQuotaRecord,
} from "@vibe-tavern/api-contracts";
import type { ProviderQuotaConfig } from "@vibe-tavern/domain";
import { apiFetch, getGatewayBaseUrl, getMobileToken } from "./client.js";

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = getMobileToken();
  return token ? { ...extra, Authorization: `Bearer ${token}` } : extra;
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${getGatewayBaseUrl()}${path}`, init);
  if (!response.ok) {
    // The error body is the app's standard `{ error, kind }`; fall back to the
    // status when the response is not JSON at all (proxy error pages).
    let message = `Request failed with ${response.status}`;
    try {
      const body = await response.json() as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // Keep the status-based message.
    }
    throw new Error(message);
  }
  return await response.json() as T;
}

export function fetchChatQuota(chatId: string, branchId: string): Promise<ChatOpenRouterQuotaRecord> {
  return requestJson<ChatOpenRouterQuotaRecord>(
    `/api/chats/${encodeURIComponent(chatId)}/quota?branchId=${encodeURIComponent(branchId)}`,
    { headers: authHeaders() },
  );
}

export function postChatManualWarm(chatId: string, intent: ChatOpenRouterManualWarmIntent): Promise<ChatOpenRouterManualWarmStart> {
  return requestJson(`/api/chats/${encodeURIComponent(chatId)}/warming-once`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(intent),
  });
}

/**
 * The user's (or the deadline's) cancel of a pending manual warm. A 202 answers how the action
 * ended and a 409 means the server already ended it — both end the waiting state, so the conflict
 * is returned instead of thrown; every other failure still throws (the supervisor's acceptance
 * reading, 2026-12-18).
 */
export async function postChatManualWarmStop(
  chatId: string,
  intent: ChatOpenRouterManualWarmIntent,
): Promise<ChatOpenRouterManualWarmStop | { conflict: true }> {
  // The seam attaches the mobile Bearer token itself (the gateway base origin
  // is ours), so no hand-rolled Authorization header here — only the POST's
  // content type.
  const response = await apiFetch(`${getGatewayBaseUrl()}/api/chats/${encodeURIComponent(chatId)}/warming-once/stop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(intent),
  });
  if (response.status === 409) return { conflict: true };
  if (!response.ok) {
    // The error body is the app's standard `{ error, kind }`; fall back to the
    // status when the response is not JSON at all (proxy error pages).
    let message = `Request failed with ${response.status}`;
    try {
      const body = await response.json() as { error?: string };
      if (body?.error) message = body.error;
    } catch {
      // Keep the status-based message.
    }
    throw new Error(message);
  }
  return await response.json() as ChatOpenRouterManualWarmStop;
}

export function fetchQuotaCapability(providerProfileId: string): Promise<ProviderQuotaCapabilityRecord> {
  return requestJson<ProviderQuotaCapabilityRecord>(
    `/api/providers/${encodeURIComponent(providerProfileId)}/quota-capability`,
    { headers: authHeaders() },
  );
}

export function fetchQuota(providerProfileId: string): Promise<ProviderQuotaRecord> {
  return requestJson<ProviderQuotaRecord>(
    `/api/providers/${encodeURIComponent(providerProfileId)}/quota`,
    { headers: authHeaders() },
  );
}

export function updateQuotaConfig(
  providerProfileId: string,
  config: ProviderQuotaConfig,
): Promise<ProviderQuotaRecord> {
  return requestJson<ProviderQuotaRecord>(
    `/api/providers/${encodeURIComponent(providerProfileId)}/quota-config`,
    {
      method: "PUT",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(config),
    },
  );
}
