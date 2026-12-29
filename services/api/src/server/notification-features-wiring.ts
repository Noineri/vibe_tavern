/**
 * Composition-root wiring for the notification features (extracted from
 * `server-runtime.ts` to keep that file within the 800-line arch-gate cap).
 *
 * Keeps legacy GET SSE routes mounted for already-open clients during this
 * release while registering the unified `/api/events` + `/api/events/watches`
 * transport over the same producers and shared `ChatSummaryService` instance.
 */
import type { ChatStore, OpenRouterRequestStore, QuotaStore } from "@vibe-tavern/db";
import type { FeatureRegistry } from "../shared/feature-registry.js";
import type { AgentRunOwner } from "@vibe-tavern/domain";
import type { AgentRunRegistry } from "../domain/agent/agent-run-registry.js";
import { createAgentRunEventsFeature } from "../domain/agent/agent-run-events-feature.js";
import type { ChatSummaryService } from "../domain/chat/chat-summary-service.js";
import { createNotificationStreamFeature } from "../domain/events/notification-stream-feature.js";
import type { MobileAccessTokenSource } from "../domain/mobile-access/mobile-auth.js";
import type { ModelOracleService } from "../domain/providers/model-oracle-service.js";
import type { ProviderProfileService } from "../domain/providers/provider-profile-service.js";
import { createQuotaFeature } from "../domain/quota/quota-feature.js";
import type { QuotaService } from "../domain/quota/quota-service.js";
import { ModelOracleAdapter } from "../api/adapters/model-oracle-adapter.js";
import { createModelOracleFeature } from "../api/routes/model-oracle.js";

export interface NotificationFeaturesDeps {
  readonly features: FeatureRegistry;
  readonly addTeardown: (fn: () => void) => void;
  readonly chats: Pick<ChatStore, "getById">;
  readonly chatSummaryService: ChatSummaryService;
  readonly agentRuns: Pick<AgentRunRegistry<AgentRunOwner>, "active" | "onLifecycle">;
  readonly modelOracle: ModelOracleService;
  readonly quota: QuotaStore;
  readonly profiles: ProviderProfileService;
  readonly quotaService: QuotaService;
  readonly openRouterRequests: Pick<OpenRouterRequestStore, "countFreeAttempts">;
  readonly mobileAccessToken: MobileAccessTokenSource;
  readonly heartbeatMs: number;
}

export function registerNotificationFeatures(deps: NotificationFeaturesDeps): void {
  const agentRunEventsFeature = createAgentRunEventsFeature({ registry: deps.agentRuns });
  deps.features.register(agentRunEventsFeature);
  deps.addTeardown(() => agentRunEventsFeature.deactivate());

  const modelOracleAdapter = new ModelOracleAdapter(deps.modelOracle);
  const modelOracleFeature = createModelOracleFeature({
    api: modelOracleAdapter,
    heartbeatMs: deps.heartbeatMs,
  });
  deps.features.register(modelOracleFeature);
  deps.addTeardown(() => modelOracleFeature.deactivate());

  deps.features.register(createQuotaFeature({
    quota: deps.quota,
    profiles: deps.profiles,
    quotaService: deps.quotaService,
    openRouterRequests: deps.openRouterRequests,
  }));

  const notificationStreamFeature = createNotificationStreamFeature({
    chats: deps.chats,
    getActiveSummarySnapshot: (chatIds) => deps.chatSummaryService.getActiveSummarySnapshot(chatIds),
    subscribeModelOracleNotices: (listener) => modelOracleAdapter.subscribeModelOracleNotices(listener),
    mobileAccessToken: deps.mobileAccessToken,
    heartbeatMs: deps.heartbeatMs,
  });
  deps.features.register(notificationStreamFeature);
  deps.addTeardown(() => notificationStreamFeature.deactivate());
}
