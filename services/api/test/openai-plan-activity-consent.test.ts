/**
 * SO-36 (wave 3 item 4) — binding-level background consent at admission.
 *
 * Background callers (automatic summaries, automatic compaction) ride a
 * ChatGPT plan binding only with the binding's CURRENT explicit background
 * consent; a manual summary or compaction is an activity cause (the user asked
 * for this run) and is admitted without it. A denied automatic operation is
 * MARKED in the debug log and performs ZERO provider calls — never a fallback
 * to an API key, another account, or another provider. Revoking the consent
 * stops the next automatic run at once: every admission reads the current
 * store row, not a cached copy.
 *
 * Boundaries: the provider is doubled at the injected
 * `nonstreamingProviderExecute` seam (the transport these two services own —
 * a zero-attempt pin on it is the no-provider-call assertion); the consent
 * rows live in the REAL `ProviderOAuthStore` over the template-backed
 * `:memory:` DB; the profile service is the REAL `createProviderProfileService`
 * with that store as its oauth metadata. Correspondence: the fixture constants
 * follow provider-profile-auth.test.ts's LOCAL/HELPER shapes.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createStoreContainer, ProviderOAuthStore, type CopilotContextMetrics, type ExperienceCopilotMessage, type ExperienceCopilotThread, type StoreContainer } from "@vibe-tavern/db";
import { brandId, CHATGPT_PLAN_ENDPOINT, type ChatNotification, type ExperienceCopilotMessageId, type ExperienceCopilotThreadId, EventBus } from "@vibe-tavern/domain";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { ChatSummaryService } from "../src/domain/chat/chat-summary-service.js";
import { createProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import type { nonstreamingProviderExecute } from "../src/infrastructure/ai/nonstreaming-provider-executor.js";
import type { ProviderExecutionInput } from "../src/infrastructure/ai/provider-execution-types.js";
import { configureLogDir, getSendDebugLogDir } from "../src/shared/send-debug-log.js";
import { ExperienceCopilotCompactionService } from "../src/domain/interactive/copilot/experience-copilot-compaction.js";
import { SidechatOocCompactionService } from "../src/domain/sidechat/sidechat-compaction.js";
import { admitOpenAiPlanActivity, readOpenAiPlanBackgroundConsent, OpenAiPlanBackgroundDeniedError, type OpenAiPlanBackgroundConsentReader } from "../src/domain/providers/siwc/openai-plan-invocation.js";
import { makeExperienceCopilotStore } from "./copilot-test-builders.js";
import { setTokenCountFn } from "@vibe-tavern/prompt-pipeline";
import { guardModelDiscovery } from "./model-discovery-guard.js";

guardModelDiscovery("api.openai.com");

const LOCAL = { authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: "reg_1" } } as const;
const HELPER = { authKind: "chatgpt_plan", planBinding: { kind: "helper", linkId: "link_1" } } as const;
const ACCOUNT = {
  id: "reg_1", displayLabel: "Private account", email: "owner@example.test",
  clientId: "internal-client-do-not-serialize", subject: "internal-subject-do-not-serialize", issuer: "https://issuer.example.test",
};
const PLAN_MODEL = "gpt-plan-model";

// ─── Debug-log capture (the denial mark) ─────────────────────────────────────

const originalLogDir = getSendDebugLogDir();
let logDir: string | null = null;
let scratch: string[] = [];

/** Poll until the log file contains `marker` (logSendDebug appends
 *  fire-and-forget; the marker is a terminal event on disk). */
async function waitForLogMarker(marker: string): Promise<void> {
  if (logDir === null) throw new Error("Debug log dir not configured");
  const path = join(logDir, "send-debug.log");
  const deadline = Date.now() + 2000;
  for (;;) {
    const content = await readFile(path, "utf8").catch(() => "");
    if (content.includes(marker)) return;
    if (Date.now() > deadline) throw new Error(`Log marker not found: ${marker}\n--- log ---\n${content}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(() => {
  setTokenCountFn((text: string) => text.length);
});

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

afterAll(async () => {
  setTokenCountFn(() => 0);
  if (logDir !== null) {
    await rm(logDir, { recursive: true, force: true }).catch(() => undefined);
    configureLogDir(originalLogDir);
  }
});

async function captureDebugLog(): Promise<void> {
  logDir = await mkdtemp(join(tmpdir(), "vt-plan-consent-log-"));
  scratch.push(logDir);
  configureLogDir(logDir);
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

type Execute = typeof nonstreamingProviderExecute;

function executeDouble(text = "Consented summary."): { execute: Execute; calls: ProviderExecutionInput[] } {
  const calls: ProviderExecutionInput[] = [];
  const execute: Execute = async (input) => {
    calls.push(input);
    return { text, providerResponse: { mode: "nonstream", steps: [] } };
  };
  return { execute, calls };
}

interface SummaryEnv {
  stores: StoreContainer;
  oauth: ProviderOAuthStore;
  profiles: ReturnType<typeof createProviderProfileService>;
  service: ChatSummaryService;
  chat: NonNullable<Awaited<ReturnType<StoreContainer["chats"]["getById"]>>>;
  planProfileId: string;
  notifications: ChatNotification[];
  calls: ProviderExecutionInput[];
}

/** The summary fixture: a real store + real profile service over a real
 *  consent store, the provider doubled at the execute seam. Creates a signed-in
 *  registration and a plan-bound profile; callers arrange consent and config. */
async function makeSummaryEnv(): Promise<SummaryEnv & { runtime: SessionRuntime }> {
  const root = await mkdtemp(join(tmpdir(), "vt-plan-consent-summary-"));
  scratch.push(root);
  const stores = await createStoreContainer(":memory:", root);
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
  const created = await runtime.character.createFromScratch({ name: "Consent probe", firstMessage: "Hello" });
  const chat = await stores.chats.getById(created.activeChatId);
  if (!chat) throw new Error("Missing seed chat");
  await stores.messages.addMessage({ chatId: chat.id, branchId: chat.activeBranchId, role: "user", authorType: "user", content: "Remember this." });
  await stores.messages.addMessage({ chatId: chat.id, branchId: chat.activeBranchId, role: "assistant", authorType: "character", content: "I will." });

  const oauth = new ProviderOAuthStore(stores.db);
  await oauth.saveRegistration(ACCOUNT);
  await oauth.markRegistrationSignedIn(ACCOUNT.id);
  const plan = await stores.providers.create({
    name: "Plan profile", providerPreset: "openai", endpoint: CHATGPT_PLAN_ENDPOINT,
    authorization: LOCAL, coauthorTransport: "responses", defaultModel: PLAN_MODEL,
  });
  const events = new EventBus();
  const notifications: ChatNotification[] = [];
  events.on("chat.notification", (notification) => { notifications.push(notification); });
  const profiles = createProviderProfileService(stores.providers, stores.proxies, undefined, oauth);
  const { execute, calls } = executeDouble();
  const service = new ChatSummaryService(stores, runtime, profiles, events, execute);
  return { stores, oauth, profiles, runtime, service, chat, planProfileId: plan.id, notifications, calls };
}

// ─── Compaction fixtures (minimal inline literals; the store rides the shared
// ─── makeExperienceCopilotStore builder, the service the real profile service).

function makeCompactionThread(profileId: string): ExperienceCopilotThread {
  const metrics: CopilotContextMetrics = {
    systemTokens: 100, digestTokens: 0, historyTokens: 800, totalTokens: 900,
    budgetTokens: 1000, reserveTokens: 100, source: "estimate",
    measuredAt: "2026-01-01T00:00:00.000Z", attachedTokens: 0,
  };
  return {
    id: brandId<ExperienceCopilotThreadId>("thread_1"),
    scriptId: "script_1", draftSessionId: null, chatId: null, branchId: null, agentKind: null,
    contextLinks: [], todo: [], title: "Consent thread",
    archivedAt: null, contextMetrics: metrics,
    lastProviderProfileId: profileId, lastModel: PLAN_MODEL, autoCompact: true,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeCompactionMessage(id: string, role: string): ExperienceCopilotMessage {
  return {
    id: brandId<ExperienceCopilotMessageId>(id), threadId: brandId<ExperienceCopilotThreadId>("thread_1"),
    role, content: `${role} ${id}`, toolCallsJson: null, toolCallId: null,
    reasoning: null, reasoningDurationMs: null, seq: null, createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function compactionStore(profileId: string, autoCompact = true) {
  const messages: ExperienceCopilotMessage[] = Array.from({ length: 20 }, (_, index) =>
    makeCompactionMessage(`m${index + 1}`, index % 2 === 0 ? "user" : "assistant"));
  const appended: ExperienceCopilotMessage[] = [];
  const store = makeExperienceCopilotStore({
    async getById() { return { ...makeCompactionThread(profileId), autoCompact }; },
    async listMessages() { return [...messages]; },
    async listTimeline() { return []; },
    async appendMessage(_threadId, input) {
      const m = makeCompactionMessage(`digest_${appended.length + 1}`, input.role);
      const row = { ...m, content: input.content ?? "", toolCallId: input.toolCallId ?? null };
      appended.push(row);
      return row;
    },
    async updateContextMetrics() {},
  }, "ExperienceCopilotStore (activity-consent)");
  return { store, appended };
}

async function makeCompactionEnv(oauth: ProviderOAuthStore, profiles: ReturnType<typeof createProviderProfileService>, planProfileId: string, autoCompact = true) {
  const { store, appended } = compactionStore(planProfileId, autoCompact);
  const { execute, calls } = executeDouble("Compacted digest.");
  const service = new ExperienceCopilotCompactionService(store, profiles, execute);
  return { service, appended, calls };
}

// ─── Service-level pins ──────────────────────────────────────────────────────

describe("background consent admission — summaries", () => {
  test("a manual summary on a plan binding is admitted as an activity cause", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    const result = await env.service.generateChatSummary({
      chatId: env.chat.id, providerProfileId: env.planProfileId,
      summarizedFrom: 1, summarizedTo: 2, label: "Manual memory",
    });
    expect(env.calls).toHaveLength(1);
    expect(result.summary).toBe("Consented summary.");
    expect(env.notifications.map((n) => n.kind)).toEqual(["summary.started", "summary.generated"]);
  });

  test("an enabled automatic summary can follow an explicitly activated plan profile without a second switch", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    await env.stores.chats.updateMemorySettings(env.chat.id, {
      autoSummaryConfig: { ...env.chat.autoSummaryConfig, enabled: true, everyN: 1, useChatModel: true },
    });
    await env.stores.providers.activate(env.planProfileId);
    await env.service.triggerAutoSummary(env.chat.id);
    expect(env.calls).toHaveLength(1);
    expect(env.calls[0]?.profile).toMatchObject({ id: env.planProfileId, authorization: LOCAL });
    const saved = await env.stores.chatSummaries.listByChatBranch(env.chat.id, env.chat.activeBranchId);
    expect(saved).toHaveLength(1);
    expect(env.notifications.map((n) => n.kind)).toEqual(["summary.started", "summary.generated"]);
  });

  test("an enabled automatic summary does not infer a profile from the account or the first saved row", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    await env.oauth.setRegistrationBackgroundConsent(ACCOUNT.id, true);
    await env.stores.chats.updateMemorySettings(env.chat.id, {
      autoSummaryConfig: { ...env.chat.autoSummaryConfig, enabled: true, everyN: 1, useChatModel: true },
    });
    await env.service.triggerAutoSummary(env.chat.id);
    expect(env.calls).toHaveLength(0);
    expect(await env.stores.chatSummaries.listByChatBranch(env.chat.id, env.chat.activeBranchId)).toEqual([]);
    expect(env.notifications).toEqual([]);
  });

  test("selecting a plan profile does not enable the automatic summary", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    await env.stores.providers.activate(env.planProfileId);
    await env.service.triggerAutoSummary(env.chat.id);
    expect(env.calls).toHaveLength(0);
    expect(env.notifications).toEqual([]);
  });

  test("a pinned automatic summary uses only the profile saved for that feature", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    const sibling = await env.stores.providers.duplicate(env.planProfileId);
    await env.stores.providers.activate(sibling.id);
    await env.stores.chats.updateMemorySettings(env.chat.id, {
      autoSummaryConfig: { ...env.chat.autoSummaryConfig, enabled: true, everyN: 1, useChatModel: false, providerProfileId: env.planProfileId },
    });
    await env.service.triggerAutoSummary(env.chat.id);
    expect(env.calls).toHaveLength(1);
    expect(env.calls[0]?.profile).toMatchObject({ id: env.planProfileId, authorization: LOCAL });
  });

  test("sign-out stops the next automatic run without falling back to the active key profile", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    const key = await env.stores.providers.create({ name: "Key", providerPreset: "openai", endpoint: "https://provider.example.test/v1", defaultModel: "key-model" });
    await env.stores.providers.activate(key.id);
    await env.stores.chats.updateMemorySettings(env.chat.id, {
      autoSummaryConfig: { ...env.chat.autoSummaryConfig, enabled: true, everyN: 1, useChatModel: false, providerProfileId: env.planProfileId },
    });
    await env.service.triggerAutoSummary(env.chat.id);
    expect(env.calls).toHaveLength(1);
    const first = await env.stores.chatSummaries.listByChatBranch(env.chat.id, env.chat.activeBranchId);
    await env.oauth.markRegistrationSignedOut(ACCOUNT.id);
    await env.stores.chatSummaries.delete(first[0]!.id);
    await env.service.triggerAutoSummary(env.chat.id);
    expect(env.calls).toHaveLength(1);
    expect(env.notifications.map((n) => n.kind)).toEqual(["summary.started", "summary.generated"]);
    await waitForLogMarker("plan_background_not_permitted");
  });

  test("an enabled automatic summary can use its exact incoming helper without a link-wide permission", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    await env.oauth.saveLink({ id: "link_1", alias: "Private VT", remoteInstanceId: "owner_instance", localAccountId: null });
    const helper = await env.stores.providers.create({
      name: "Helper profile", providerPreset: "openai", endpoint: CHATGPT_PLAN_ENDPOINT,
      authorization: HELPER, coauthorTransport: "responses", defaultModel: PLAN_MODEL,
    });
    await env.stores.chats.updateMemorySettings(env.chat.id, {
      autoSummaryConfig: { ...env.chat.autoSummaryConfig, enabled: true, everyN: 1, useChatModel: false, providerProfileId: helper.id },
    });
    await env.service.triggerAutoSummary(env.chat.id);
    expect(env.calls).toHaveLength(1);
    expect(env.calls[0]?.profile).toMatchObject({ id: helper.id, authorization: HELPER });
  });

  for (const change of ["disabled", "deactivated", "removed", "rebound", "signed out"] as const) {
    test(`a ${change} plan route cannot dispatch after prompt assembly starts`, async () => {
      await captureDebugLog();
      const env = await makeSummaryEnv();
      const config = { ...env.chat.autoSummaryConfig, enabled: true, everyN: 1, useChatModel: true };
      await env.stores.chats.updateMemorySettings(env.chat.id, { autoSummaryConfig: config });
      await env.stores.providers.activate(env.planProfileId);
      const lifecycle = env.runtime.chatLifecycle;
      const assemble = lifecycle.assembleRangedSummaryPrompt.bind(lifecycle);
      lifecycle.assembleRangedSummaryPrompt = async (input) => {
        const result = await assemble(input);
        if (change === "disabled") {
          await env.stores.chats.updateMemorySettings(env.chat.id, { autoSummaryConfig: { ...config, enabled: false } });
        } else if (change === "deactivated") {
          const sibling = await env.stores.providers.duplicate(env.planProfileId);
          await env.stores.providers.activate(sibling.id);
        } else if (change === "removed") {
          await env.stores.providers.delete(env.planProfileId);
        } else if (change === "rebound") {
          const account = { ...ACCOUNT, id: "reg_2", subject: "replacement-account-subject" };
          await env.oauth.saveRegistration(account);
          await env.oauth.markRegistrationSignedIn(account.id);
          await env.profiles.updateProviderProfile(env.planProfileId, {
            authorization: { authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: account.id } },
          });
        } else {
          await env.oauth.markRegistrationSignedOut(ACCOUNT.id);
        }
        return result;
      };
      await env.service.triggerAutoSummary(env.chat.id);
      expect(env.calls).toHaveLength(0);
      expect(env.notifications.map((n) => n.kind)).toEqual(["summary.started", "summary.failed"]);
      expect(await env.stores.chatSummaries.listByChatBranch(env.chat.id, env.chat.activeBranchId)).toEqual([]);
    });
  }
});

describe("background consent admission — compaction", () => {
  const selected = (providerProfileId: string, stillSelected: (() => Promise<boolean>) | null = async () => true) => ({
    providerProfileId, model: PLAN_MODEL, plan: { binding: LOCAL.planBinding, stillSelected },
  });

  test("a manual compaction on a plan binding is admitted as an activity cause", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    const compaction = await makeCompactionEnv(env.oauth, env.profiles, env.planProfileId);
    const result = await compaction.service.compact({ threadId: "thread_1" });
    expect(compaction.calls).toHaveLength(1);
    expect(result.digest.content).toBe("Compacted digest.");
    expect(compaction.appended).toHaveLength(1);
  });

  test("a completed, explicitly selected plan turn admits automatic compaction without a second switch", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    const compaction = await makeCompactionEnv(env.oauth, env.profiles, env.planProfileId);
    await compaction.service.autoCompactAfterTurn("thread_1", selected(env.planProfileId));
    expect(compaction.calls).toHaveLength(1);
    expect(compaction.calls[0]?.profile).toMatchObject({ id: env.planProfileId, authorization: LOCAL });
    expect(compaction.appended).toHaveLength(1);
  });

  test("a stale last-used plan ID or inferred choice is not consent, even with a legacy flag", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    await env.oauth.setRegistrationBackgroundConsent(ACCOUNT.id, true);
    const compaction = await makeCompactionEnv(env.oauth, env.profiles, env.planProfileId);
    await compaction.service.autoCompactAfterTurn("thread_1");
    await compaction.service.autoCompactAfterTurn("thread_1", selected(env.planProfileId, null));
    expect(compaction.calls).toHaveLength(0);
    expect(compaction.appended).toHaveLength(0);
    await waitForLogMarker("auto-compact.denied");
  });

  test("sign-out during the selection recheck stops compaction before execution", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    const compaction = await makeCompactionEnv(env.oauth, env.profiles, env.planProfileId);
    await compaction.service.autoCompactAfterTurn("thread_1", selected(env.planProfileId, async () => {
      await env.oauth.markRegistrationSignedOut(ACCOUNT.id);
      return true;
    }));
    expect(compaction.calls).toHaveLength(0);
    expect(compaction.appended).toHaveLength(0);
    await waitForLogMarker("auto-compact.denied");
  });

  test("disabled, superseded and rebound choices never dispatch a digest", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    const disabled = await makeCompactionEnv(env.oauth, env.profiles, env.planProfileId, false);
    const compaction = await makeCompactionEnv(env.oauth, env.profiles, env.planProfileId);
    await disabled.service.autoCompactAfterTurn("thread_1", selected(env.planProfileId));
    await compaction.service.autoCompactAfterTurn("thread_1", selected("other-profile"));
    await compaction.service.autoCompactAfterTurn("thread_1", selected(env.planProfileId, async () => false));
    await compaction.service.autoCompactAfterTurn("thread_1", selected(env.planProfileId, async () => {
      const account = { ...ACCOUNT, id: "reg_2", subject: "rebound-compaction-account" };
      await env.oauth.saveRegistration(account);
      await env.oauth.markRegistrationSignedIn(account.id);
      await env.profiles.updateProviderProfile(env.planProfileId, {
        authorization: { authKind: "chatgpt_plan", planBinding: { kind: "local", accountId: account.id } },
      });
      return true;
    }));
    expect(disabled.calls).toHaveLength(0);
    expect(compaction.calls).toHaveLength(0);
  });

  test("Sidechat requires the saved completed route as well as sufficient discussion pressure", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    const { store, appended } = compactionStore(env.planProfileId);
    const { execute, calls } = executeDouble();
    const service = new SidechatOocCompactionService(store, env.profiles, execute);
    const above = { discussionTokens: 80, roomTokens: 100 };
    await env.oauth.setRegistrationBackgroundConsent(ACCOUNT.id, true);
    await service.autoCompactAfterSidechatTurn("thread_1", above);
    await service.autoCompactAfterSidechatTurn("thread_1", above, selected(env.planProfileId, async () => false));
    await service.autoCompactAfterSidechatTurn("thread_1", { ...above, discussionTokens: 79 }, selected(env.planProfileId));
    expect(calls).toHaveLength(0);
    await env.oauth.setRegistrationBackgroundConsent(ACCOUNT.id, false);
    await service.autoCompactAfterSidechatTurn("thread_1", above, selected(env.planProfileId));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.profile).toMatchObject({ id: env.planProfileId, authorization: LOCAL });
    expect(appended).toHaveLength(1);
  });
});

describe("background consent admission — profile resolution members", () => {
  test("the activity members admit a plan binding for an activity cause without consent", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    const resolved = await env.profiles.getProviderProfileForActivity(env.planProfileId, "activity");
    expect(resolved?.id).toBe(env.planProfileId);
    expect(resolved?.authorization).toEqual(LOCAL);
    const admitted = await env.profiles.admitProfileActivity(resolved!, "activity");
    expect(admitted.id).toBe(env.planProfileId);
  });

  test("the activity members deny background use without current consent", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    await expect(env.profiles.getProviderProfileForActivity(env.planProfileId, "background")).rejects.toMatchObject({ name: "OpenAiPlanBackgroundDeniedError" });
    const resolved = await env.profiles.getProviderProfileForActivity(env.planProfileId, "activity");
    await expect(env.profiles.admitProfileActivity(resolved!, "background")).rejects.toMatchObject({ name: "OpenAiPlanBackgroundDeniedError" });
  });

  test("the background admission reads the CURRENT record every time", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    const resolved = await env.profiles.getProviderProfileForActivity(env.planProfileId, "activity");
    await env.oauth.setRegistrationBackgroundConsent(ACCOUNT.id, true);
    await expect(env.profiles.admitProfileActivity(resolved!, "background")).resolves.toMatchObject({ id: env.planProfileId });
    await env.oauth.setRegistrationBackgroundConsent(ACCOUNT.id, false);
    await expect(env.profiles.admitProfileActivity(resolved!, "background")).rejects.toMatchObject({ name: "OpenAiPlanBackgroundDeniedError" });
    await env.oauth.setRegistrationBackgroundConsent(ACCOUNT.id, true);
    await expect(env.profiles.admitProfileActivity(resolved!, "background")).resolves.toMatchObject({ id: env.planProfileId });
  });

  test("a signed-out account loses background use even with a stale consent marker", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    await env.oauth.setRegistrationBackgroundConsent(ACCOUNT.id, true);
    await env.oauth.markRegistrationSignedOut(ACCOUNT.id);
    const resolved = await env.profiles.getProviderProfileForActivity(env.planProfileId, "activity");
    await expect(env.profiles.admitProfileActivity(resolved!, "background")).rejects.toMatchObject({ name: "OpenAiPlanBackgroundDeniedError" });
  });

  test("API-key profiles resolve unchanged through the activity members", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    const key = await env.stores.providers.create({ name: "Key profile", providerPreset: "openai", endpoint: "http://localhost", apiKey: "sk-fixture", defaultModel: "key-model" });
    await expect(env.profiles.getProviderProfileForActivity(key.id, "background")).resolves.toMatchObject({ id: key.id });
    await expect(env.profiles.getProviderProfileForActivity(key.id, "activity")).resolves.toMatchObject({ id: key.id });
  });

  test("the blanket key-transport guard stays on getProviderProfile for every other caller", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    await expect(env.profiles.getProviderProfile(env.planProfileId)).rejects.toMatchObject({ kind: "Validation" });
    await expect(env.profiles.getProviderProfile(env.planProfileId)).rejects.toThrow("not available without an authorized plan transport");
  });
});

describe("background consent admission — the one admission decision", () => {
  const planAuthorization = { authKind: "chatgpt_plan" as const, planBinding: LOCAL.planBinding };
  const keyAuthorization = { authKind: "api_key" as const };

  function recordingReader(granted: boolean, failure?: Error): { reader: OpenAiPlanBackgroundConsentReader; reads: { count: number } } {
    const reads = { count: 0 };
    const reader: OpenAiPlanBackgroundConsentReader = async () => {
      reads.count += 1;
      if (failure) throw failure;
      return granted;
    };
    return { reader, reads };
  }

  test("an API-key or unbound authorization is not this route's concern", async () => {
    await expect(admitOpenAiPlanActivity(undefined, "background")).resolves.toBeUndefined();
    await expect(admitOpenAiPlanActivity(keyAuthorization, "background")).resolves.toBeUndefined();
    await expect(admitOpenAiPlanActivity(keyAuthorization, "activity")).resolves.toBeUndefined();
  });

  test("an activity cause is admitted without consulting any consent record", async () => {
    const { reader, reads } = recordingReader(false);
    await expect(admitOpenAiPlanActivity(planAuthorization, "activity", reader)).resolves.toBeUndefined();
    await expect(admitOpenAiPlanActivity(planAuthorization, "activity")).resolves.toBeUndefined();
    expect(reads.count).toBe(0);
  });

  test("background use without a consent reader fails closed", async () => {
    await expect(admitOpenAiPlanActivity(planAuthorization, "background")).rejects.toMatchObject({ name: "OpenAiPlanBackgroundDeniedError" });
  });

  test("background use is decided solely by the reader's CURRENT answer", async () => {
    const { reader, reads } = recordingReader(true);
    await expect(admitOpenAiPlanActivity(planAuthorization, "background", reader)).resolves.toBeUndefined();
    expect(reads.count).toBe(1);
    const denied = recordingReader(false);
    await expect(admitOpenAiPlanActivity(planAuthorization, "background", denied.reader)).rejects.toBeInstanceOf(OpenAiPlanBackgroundDeniedError);
    expect(denied.reads.count).toBe(1);
  });

  test("a reader failure denies background use (fail closed)", async () => {
    const failure = new Error("Consent storage unavailable");
    const { reader, reads } = recordingReader(true, failure);
    await expect(admitOpenAiPlanActivity(planAuthorization, "background", reader)).rejects.toMatchObject({ name: "OpenAiPlanBackgroundDeniedError" });
    expect(reads.count).toBe(1);
  });

  test("the reader composes the CURRENT store rows into consent answers", async () => {
    await captureDebugLog();
    const env = await makeSummaryEnv();
    const reader = readOpenAiPlanBackgroundConsent(env.oauth);
    // No registration row → not consented.
    await expect(reader(LOCAL.planBinding)).resolves.toBe(false);
    await env.oauth.saveRegistration(ACCOUNT);
    await expect(reader(LOCAL.planBinding)).resolves.toBe(false);
    await env.oauth.setRegistrationBackgroundConsent(ACCOUNT.id, true);
    await expect(reader(LOCAL.planBinding)).resolves.toBe(true);
    await env.oauth.markRegistrationSignedOut(ACCOUNT.id);
    await expect(reader(LOCAL.planBinding)).resolves.toBe(false);
    // A helper binding reads the link's own record.
    await env.oauth.saveLink({ id: "link_1", alias: "Private VT", remoteInstanceId: "owner_instance", localAccountId: null });
    await expect(reader(HELPER.planBinding)).resolves.toBe(false);
    await env.oauth.setLinkBackgroundConsent("link_1", true);
    await expect(reader(HELPER.planBinding)).resolves.toBe(true);
    await env.oauth.revokeLink("link_1");
    await expect(reader(HELPER.planBinding)).resolves.toBe(false);
  });
});
