import { useEffect, useSyncExternalStore } from "react";
import type { ChatOpenRouterQuotaRecord, ProviderQuotaRecord } from "@vibe-tavern/api-contracts";
import { PROVIDER_QUOTA_KIND, normalizeOpenRouterMoney, type OpenRouterModelPreference } from "@vibe-tavern/domain";
import { fetchChatQuota, fetchQuota } from "../api/quota-api.js";
import { selectQuotaEntry, useQuotaStore } from "../stores/quota-store.js";
import { useProviderDataStore } from "../stores/provider-data-store.js";

export interface ChatQuotaScope {
  chatId: string;
  branchId: string;
  providerProfileId: string;
  model: string;
  route: string;
}

export type ChatQuotaCharge =
  | { kind: "unknown" }
  | { kind: "known" | "below-precision"; value: string };

/** Rounds exact USD only for display; a sub-precision positive is not zero. */
export function formatChatQuotaCharge(amount: string | null, precision?: number): ChatQuotaCharge {
  const defaultPrecision = precision === undefined;
  precision ??= 4;
  if (amount === null) return { kind: "unknown" };
  const normalized = normalizeOpenRouterMoney(amount);
  const [whole, fraction = ""] = normalized.split(".");
  const kept = fraction.padEnd(precision, "0").slice(0, precision);
  const factor = 10n ** BigInt(precision);
  const units = BigInt(whole!) * factor + BigInt(kept || "0");
  const rounded = units + (fraction[precision] !== undefined && fraction[precision]! >= "5" ? 1n : 0n);
  const format = (n: bigint) => precision === 0 ? n.toString() : `${n / factor}.${(n % factor).toString().padStart(precision, "0")}`;
  if (normalized !== "0" && rounded === 0n) return { kind: "below-precision", value: format(1n) };
  const value = format(rounded);
  return { kind: "known", value: defaultPrecision ? value.replace(/(\.\d{2}.*?)0+$/, "$1") : value };
}

export function formatLocalizedChatQuotaCharge(amount: string | null, locale: string): string | null {
  const result = formatChatQuotaCharge(amount);
  if (result.kind === "unknown") return null;
  const [whole, fraction] = result.value.split(".");
  const number = new Intl.NumberFormat(locale);
  const separator = number.formatToParts(1.1).find((part) => part.type === "decimal")?.value ?? ".";
  const value = `$${number.format(BigInt(whole!))}${fraction ? separator + fraction : ""}`;
  return result.kind === "below-precision" ? `<${value}` : value;
}

interface ChatQuotaState {
  scope: ChatQuotaScope | null;
  chat: ChatOpenRouterQuotaRecord | null;
  key: ProviderQuotaRecord | null;
  chatError: boolean;
  keyError: boolean;
}

function sameScope(a: ChatQuotaScope | null, b: ChatQuotaScope): boolean {
  return a !== null && a.chatId === b.chatId && a.branchId === b.branchId
    && a.providerProfileId === b.providerProfileId && a.model === b.model && a.route === b.route;
}

export function createChatQuotaModel() {
  let state: ChatQuotaState = { scope: null, chat: null, key: null, chatError: false, keyError: false };
  let generation = 0;
  const listeners = new Set<() => void>();
  const publish = (next: ChatQuotaState) => { state = next; listeners.forEach((listener) => listener()); };
  const refresh = async () => {
    const scope = state.scope;
    if (!scope) return;
    const current = ++generation;
    await Promise.all([
      fetchChatQuota(scope.chatId, scope.branchId).then((chat) => {
        if (generation === current && chat.chatId === scope.chatId && chat.branchId === scope.branchId) publish({ ...state, chat, chatError: false });
      }, () => {
        if (generation === current) publish({ ...state, chatError: true });
      }),
      fetchQuota(scope.providerProfileId).then((key) => {
        if (generation === current && key.providerProfileId === scope.providerProfileId) publish({ ...state, key, keyError: false });
      }, () => {
        if (generation === current) publish({ ...state, keyError: true });
      }),
    ]);
  };
  return {
    getState: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    setScope: async (scope: ChatQuotaScope) => {
      if (!sameScope(state.scope, scope)) {
        generation++;
        const sameChat = state.scope?.chatId === scope.chatId;
        const sameBranch = sameChat && state.scope?.branchId === scope.branchId;
        const sameKey = sameChat && state.scope?.providerProfileId === scope.providerProfileId;
        publish({ scope, chat: sameBranch ? state.chat : null, key: sameKey ? state.key : null, chatError: false, keyError: false });
      }
      await refresh();
    },
    invalidate: async (chatId: string) => {
      if (state.scope?.chatId === chatId) await refresh();
    },
    clear: () => { generation++; publish({ scope: null, chat: null, key: null, chatError: false, keyError: false }); },
  };
}

export const chatQuotaModel = createChatQuotaModel();

/** Saved warming preference for the chat's active model — the Quota quick
 *  toggle's read side (ORR-65). The same store record the settings
 *  disclosure edits, so both Quota hosts and the saved settings stay in
 *  sync with no per-host state. */
export function useChatWarmingPreference(providerProfileId: string, model: string): OpenRouterModelPreference | undefined {
  return useProviderDataStore((state) =>
    state.profiles.find((profile) => profile.id === providerProfileId)?.openRouterModelPreferences?.[model]);
}

/** Shared source for both chat quota hosts; the scope check also covers the render before effects run. */
export function useChatQuotaModel(scope: ChatQuotaScope | null) {
  const state = useSyncExternalStore(chatQuotaModel.subscribe, chatQuotaModel.getState, chatQuotaModel.getState);
  const entry = useQuotaStore(selectQuotaEntry(scope?.providerProfileId ?? ""));
  const chatId = scope?.chatId; const branchId = scope?.branchId; const providerProfileId = scope?.providerProfileId;
  const model = scope?.model; const route = scope?.route;
  useEffect(() => {
    if (chatId && branchId && providerProfileId && model !== undefined && route !== undefined) {
      void chatQuotaModel.setScope({ chatId, branchId, providerProfileId, model, route });
    }
  }, [chatId, branchId, providerProfileId, model, route]);
  const current = scope && sameScope(state.scope, scope) ? state : null;
  const config = current?.key?.config ?? entry.config;
  const lastReply = current?.chat?.lastReply ?? null;
  return {
    ...current,
    visible: config != null && config.kind !== PROVIDER_QUOTA_KIND.none && config.displayEnabled,
    chat: current?.chat ?? null,
    key: current?.key ?? null,
    cachedInputTokens: lastReply?.inputTokens != null && lastReply.cacheReadTokens != null
      ? { input: lastReply.inputTokens, cached: lastReply.cacheReadTokens } : null,
  };
}
