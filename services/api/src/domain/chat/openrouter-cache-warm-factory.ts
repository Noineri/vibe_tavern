import type { StoreContainer } from "@vibe-tavern/db";
import { IMAGE_INPUT_CAPABILITY, log, modelImageCapability, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import { refreshOpenRouterEndpoints, resolveManualWarmCatalogue } from "../providers/openrouter-endpoints-lookup.js";
import type { OpenRouterEndpointsMirror } from "../providers/openrouter-endpoints-mirror.js";
import { resolveProviderFetchForProfile } from "../providers/provider-fetch-factory.js";
import { OpenRouterCacheWarmService, type WarmDeps } from "./openrouter-cache-warm-service.js";
import { branchHistoryStamp, type OpenRouterManualActionsDeps } from "./openrouter-manual-actions.js";
import type { OpenRouterMetering } from "./openrouter-metering.js";
import { readOpenRouterSharedKeyBudget, type OpenRouterKeyReading } from "./openrouter-key-budget.js";
import { snapshotOpenRouterWarmAuthority } from "./openrouter-warm-authority.js";

/** Production admission uses observed receipt facts; absent or contradictory proof never opens a paid
 * transport. Extracted from the service module when the file hit the 800-line ratchet — this is the
 * composition root alone; the class owns the lanes. */
export function createOpenRouterCacheWarmService(meter: OpenRouterMetering, endpoints: OpenRouterEndpointsMirror,
  stores: Pick<StoreContainer, "chats" | "quota" | "providers" | "characters" | "presets" | "personas" | "lorebooks" | "messages" | "chatSummaries" | "scripts">, resolveActive: () => Promise<StoredProviderProfileWithAuthorization | null>,
  options: { clock?: WarmDeps["clock"]; resolveFetch?: WarmDeps["resolveFetch"]; chatRuntime?: OpenRouterManualActionsDeps["chatRuntime"];
    /** The application's attachment asset loader (AssetService.loadBuffer), so the warm's
     * serialization carries an image the generation carries (ORR-107). */
    assetLoader?: (assetId: string) => Promise<Buffer | null>;
    /** Validity of the local route catalogue for a manual warm; required — no hidden default that could differ from the application. */
    manualCatalogueValidMs: number } ) {
  // The scope read's two views of the same facts (ORR-108): the manual lane's names the absence it
  // sees so the page can say why no action is offered; the automatic lanes' keeps the bare null
  // their call sites already guard, so their admission logic is untouched. One derivation, two
  // shapes — the naming view answers the absence only for what it verified: a missing chat row or
  // a moved active branch is a race no user-facing sentence can claim, so it stays a bare null.
  const resolveCurrentNamed: OpenRouterManualActionsDeps["resolveCurrent"] = async ({ chatId, branchId }) => {
    const [chat, profile] = await Promise.all([stores.chats.getById(chatId), resolveActive()]);
    if (!chat || chat.activeBranchId !== branchId) return null;
    if (chat.mode !== "rp") return { unavailable: "non-rp-chat" };
    if (!profile) return { unavailable: "no-profile" };
    return { profile };
  };
  const resolveCurrentNarrowed: WarmDeps["resolveCurrent"] = async (scope) => {
    const resolved = await resolveCurrentNamed(scope);
    return resolved && "profile" in resolved ? resolved : null;
  };
  return new OpenRouterCacheWarmService({
    meter, clock: options.clock, authority: (chatId) => snapshotOpenRouterWarmAuthority(stores, chatId),
    // The automatic lanes' staleness half (owner ruling 2026-12-18): the same branchHistoryStamp
    // derivation the manual binding reads, over all rows and over a sliding capture's covered
    // prefix, from one store read per capture — the light stamp read (exactly the three hashed
    // columns, no message content; the supervisor's acceptance, 2026-12-18 batch report).
    historyStamp: async (branchId) => {
      const rows = await stores.messages.getBranchHistoryStamps(branchId);
      if (!rows.length) return undefined;
      return { allRows: branchHistoryStamp(rows), prefixRows: branchHistoryStamp(rows.slice(0, -1)), prefixRowsCount: rows.length - 1 };
    },
    historyStampThrough: async (branchId, rows) => branchHistoryStamp((await stores.messages.getBranchHistoryStamps(branchId)).slice(0, Math.max(0, rows))),
    manualCatalogueValidMs: options.manualCatalogueValidMs,
    manualCatalogue: (model, transport, signal, now) => resolveManualWarmCatalogue(
      { mirror: endpoints, model, validMs: options.manualCatalogueValidMs, now, transport, signal }),
    manual: options.chatRuntime ? { chatRuntime: options.chatRuntime, lastMessage: (branchId) => stores.messages.getLastMessage(branchId),
      selectedVariant: (messageId) => stores.messages.getSelectedVariant(messageId),
      historyStamp: (branchId) => stores.messages.getBranchHistoryStamps(branchId).then(branchHistoryStamp),
      // ORR-107 (owner ruling 2026-12-23: the warm is the request the generation sends, attachments
      // included): the model's image-input capability reads the profile's own cached catalogue facts
      // — the same tri-state fact the send path reads, a pure cache read with no model discovery —
      // and the bytes come from the application's asset loader, both resolved once per click's
      // scope profile. Absent loader: the gate's asset error leaves the warm unsent.
      media: async (profile) => ({
        hasVision: modelImageCapability(await stores.providers.getCachedModels(profile.id), profile.defaultModel ?? "") === IMAGE_INPUT_CAPABILITY.native,
        assetLoader: options.assetLoader ?? (async () => null),
      }),
      // The manual lane's scope read names its own two absences (ORR-108): a non-RP chat, then no
      // active provider profile — the first conditions of the packet's order. A missing chat row or
      // a moved active branch is a race no user-facing sentence can claim, so it answers null (no
      // offer, no name).
      resolveCurrent: resolveCurrentNamed,
      notify: (chatId) => {
        void Promise.all([stores.chats.getById(chatId), resolveActive()]).then(([chat, profile]) => {
          if (chat?.activeBranchId && profile) meter.notifyManualWarmState(chatId, chat.activeBranchId, profile.id);
        }).catch((error: unknown) => log.tag("openrouter-warm").error("Failed to notify manual state: %s", String(error)));
      } } : undefined,
    resolveFetch: options.resolveFetch ?? resolveProviderFetchForProfile,
    refresh: (model, transport, signal) => refreshOpenRouterEndpoints(endpoints, model, transport, signal),
    // The cheap scope read every lane and every Quota readiness read runs: the chat/profile check
    // alone. The shared key budget never rides it — the manual lane has no money gate, and the
    // automatic lanes resolve the budget only where they admit an attempt, through the
    // resolveKeyBudget dependency below. The automatic lanes keep the bare null (the named absence
    // is theirs to ignore), the manual lane reads the naming view above.
    resolveCurrent: (scope) => resolveCurrentNarrowed(scope),
    // The shared key budget (owner ruling 2026-12-18): one credential, one budget. The limit rides
    // the freshest reading among the profiles sharing the key material (the supervisor's
    // acceptance reading, 2026-12-18 batch report), and the key's own settled warm spend since
    // that reading; with no reading at all nothing is read.
    resolveKeyBudget: (profile) => readOpenRouterSharedKeyBudget({
      listProfiles: async () => (await stores.providers.listAll()).map((row) => ({ id: row.id, apiKey: row.apiKey ?? null, keyRevision: row.keyRevision ?? "rev_legacy" })),
      readKeyReading: async (row) => {
        const rowStored = await stores.quota.getSnapshot(row.id);
        const rowSnapshot = rowStored?.snapshot;
        return rowStored?.transitionState?.keyRevision === row.keyRevision && rowSnapshot?.kind === "windowed" && rowSnapshot.capabilityId === "openrouter" && rowSnapshot.openRouterKey
          ? { observedAtMs: Date.parse(rowSnapshot.observedAt), spendLimit: rowSnapshot.openRouterKey.spendLimit } satisfies OpenRouterKeyReading : null;
      },
      warmCharges: async (keyRevisions, unreflectedSinceMs) => meter.warmCharges(keyRevisions, unreflectedSinceMs),
    }, { apiKey: profile.apiKey ?? null }),
  });
}
