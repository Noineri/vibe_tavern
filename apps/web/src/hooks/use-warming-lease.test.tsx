/**
 * ORR-66 — the visible-chat warming lease hook.
 *
 * Pins the unit outcome: while the open, visible RP chat is eligible (saved
 * warming ON with valid limits + saved route) the hook POSTs the strict
 * lease body immediately and on a short interval with a fresh issuedAt per
 * post (the server replay guard); each hook instance mints its own clientId
 * so concurrent tabs coexist. Renewal stops entirely — no interval, never a
 * post with visible:false — on hide, unmount, chat/branch/model/profile/
 * route switch, and warming OFF. A warning-only preference never leases.
 * Server rejections and network failures resolve false in the client and
 * stay silent: fail-closed, no error UI (the hook is invisible).
 *
 * Harness: fake clock + fake visibility (visibleOverride), real stores
 * re-seeded per test, fetch stubbed — the cache-expiry hook test style.
 * Chat/Sidechat tab switches never reach the lease (same open RP chat),
 * the LAN case hides native randomUUID to prove the uuid fallback
 * keeps mount alive, and the retarget cases prove the effective-route
 * gate: dormant saved prefs on a non-OpenRouter binding lease nothing.
 * Quiescence probes are short sleeps under the 200 ms R5 budget at a
 * 25 ms renewal tick, so a silent stub pins that no timer is scheduled.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { brandId, PROVIDER_AUTH_KIND, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import { useDomEnv } from "../../test/dom-env.js";
import { wireBranch, wireChat, wireProviderProfile } from "../../test/wire-fixtures.js";
import type { ProviderProfileRecord } from "../api/types.js";

useDomEnv();

const { act, cleanup, render, waitFor } = await import("@testing-library/react");
const { postWarmingLease } = await import("../api/chat-warming-lease-api.js");
const { useWarmingLease } = await import("./use-warming-lease.js");
const { useChatStore } = await import("../stores/chat-store.js");
const { useSnapshotStore } = await import("../stores/snapshot-store.js");
const { useProviderDataStore } = await import("../stores/provider-data-store.js");
const { clearMobileToken, saveMobileToken } = await import("../lib/mobile-token.js");
const { useSidechatMobileStore } = await import("../stores/sidechat-mobile-store.js");

const originalFetch = globalThis.fetch;
const originalRandomUUID = crypto.randomUUID;
const originalSetInterval = globalThis.setInterval;
const chatState = useChatStore.getState();
const snapshotState = useSnapshotStore.getState();
const providerState = useProviderDataStore.getState();
const mobileTabState = useSidechatMobileStore.getState();

interface PostedLease {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}
const posted: PostedLease[] = [];
let fetchStatus = 200;
let fetchThrows = false;

function restore() {
  cleanup();
  posted.length = 0;
  fetchStatus = 200;
  fetchThrows = false;
  clearMobileToken();
  Object.defineProperty(crypto, "randomUUID", { value: originalRandomUUID, configurable: true });
  globalThis.setInterval = originalSetInterval;
  globalThis.fetch = originalFetch;
  useChatStore.setState(chatState, true);
  useSnapshotStore.setState(snapshotState, true);
  useProviderDataStore.setState(providerState, true);
  useSidechatMobileStore.setState(mobileTabState, true);
}

function installFetchStub(): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (fetchThrows) throw new Error("network down");
    posted.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return Response.json({ ok: true }, { status: fetchStatus });
  }) as typeof fetch;
}

beforeEach(() => {
  restore();
  installFetchStub();
});
afterEach(restore);
afterAll(restore);

function eligibleProfile(overrides: Partial<ProviderProfileRecord> = {}): ProviderProfileRecord {
  return wireProviderProfile({
    id: "p",
    isActive: true,
    providerPreset: "openrouter",
    defaultModel: "model",
    endpoint: "https://openrouter.ai/api/v1",
    openRouterModelPreferences: {
      model: { routeTag: "route", warmingEnabled: true, warmingLimitUsd: "0.10", warmingLimitMinutes: "30" },
    },
    ...overrides,
  });
}

function seedStores(input: {
  chatId?: string;
  branchId?: string;
  mode?: "rp" | "coauthor";
  snapshotChatId?: string | null;
  profile?: ProviderProfileRecord | null;
} = {}): void {
  const chatId = input.chatId ?? "chat-1";
  const branchId = input.branchId ?? "b1";
  useChatStore.setState({ activeChatId: brandId<ChatId>(chatId) });
  useSnapshotStore.setState({
    activeChat: input.snapshotChatId === null
      ? null
      : wireChat({
        id: brandId<ChatId>(input.snapshotChatId ?? chatId),
        mode: input.mode ?? "rp",
        activeBranchId: brandId<ChatBranchId>(branchId),
      }),
    activeBranch: wireBranch({ id: brandId<ChatBranchId>(branchId), chatId: brandId<ChatId>(chatId) }),
  });
  useProviderDataStore.getState().setProfiles(input.profile === null ? [] : [input.profile ?? eligibleProfile()]);
}

/** Quiescence probe for absence pins: at a 25 ms tick several renewals
 *  would fire inside 90 ms, so a silent stub pins that no timer runs. */
const settle = (ms = 90): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function Harness({ visible, renewMs = 25, box }: {
  visible: boolean;
  renewMs?: number;
  box: { now: number; step: number; shown: boolean };
}) {
  useWarmingLease({
    clock: { now: () => (box.now += box.step), visible: () => box.shown },
    renewMs,
    visibleOverride: visible,
  });
  return null;
}

const box = (step = 0): { now: number; step: number; shown: boolean } => ({ now: 1_700_000_000_000, step, shown: true });

describe("postWarmingLease", () => {
  const lease = {
    clientId: "client-1",
    branchId: "b1",
    profileId: "p",
    model: "model",
    route: "route",
    visible: true,
    issuedAt: 1_700_000_000_000,
    expiresAt: 1_700_000_030_000,
  };
  test("posts the strict lease body to the chat lease route", async () => {
    expect(await postWarmingLease("chat-1", lease)).toBe(true);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.url).toBe(`${window.location.origin}/api/chats/chat-1/warming-lease`);
    expect(posted[0]?.method).toBe("POST");
    expect(posted[0]?.headers.Authorization).toBeUndefined();
    expect(posted[0]?.body).toEqual(lease);
    expect(Object.keys(posted[0]?.body ?? {}).sort()).toEqual(
      ["branchId", "clientId", "expiresAt", "issuedAt", "model", "profileId", "route", "visible"],
    );
  });
  test("encodes the chat id and sends the mobile bearer token", async () => {
    saveMobileToken("tok");
    expect(await postWarmingLease("chat/1", lease)).toBe(true);
    expect(posted[0]?.url).toContain("/api/chats/chat%2F1/warming-lease");
    expect(posted[0]?.headers.Authorization).toBe("Bearer tok");
  });
  test("a server rejection or network failure resolves false without throwing", async () => {
    fetchStatus = 400;
    expect(await postWarmingLease("chat-1", lease)).toBe(false);
    fetchThrows = true;
    expect(await postWarmingLease("chat-1", lease)).toBe(false);
  });
});

describe("useWarmingLease", () => {
  test("mounts without native randomUUID (plain-HTTP LAN) via the uuid fallback", async () => {
    // Insecure contexts have getRandomValues but no crypto.randomUUID — the
    // bare call threw TypeError at mount, killing renewal before any I/O.
    Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
    expect(typeof crypto.randomUUID).toBe("undefined");
    // Ineligible mount still mounts (no throw, no posts).
    seedStores({ profile: null });
    render(<Harness visible box={box()} />);
    await settle();
    expect(posted).toHaveLength(0);
    cleanup();
    // Eligible mount renews with a stable fallback id.
    seedStores();
    render(<Harness visible box={box(1000)} />);
    await waitFor(() => expect(posted.length).toBeGreaterThanOrEqual(2));
    const clients = new Set(posted.map((entry) => entry.body.clientId as string));
    expect(clients.size).toBe(1);
    const [clientId] = [...clients];
    expect(clientId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  test("renews immediately with the strict lease body while visible and eligible", async () => {
    seedStores();
    render(<Harness visible box={box()} />);
    await waitFor(() => expect(posted.length).toBeGreaterThan(0));
    const first = posted[0]?.body;
    expect(first).toMatchObject({
      branchId: "b1",
      profileId: "p",
      model: "model",
      route: "route",
      visible: true,
    });
    expect(typeof first?.clientId).toBe("string");
    expect((first?.clientId as string).length).toBeGreaterThan(0);
    expect(first?.expiresAt).toBe((first?.issuedAt as number) + 30_000);
  });
  test.each([{ usd: null, attempts: null }, { usd: "0.2", attempts: null }, { usd: null, attempts: 5 }])(
    "renews for saved time and canonical caps %j without legacy placeholders", async (warmingCaps) => {
      seedStores({ profile: eligibleProfile({ openRouterModelPreferences: {
        model: { routeTag: "route", warmingEnabled: true, warmingLimitMinutes: "30", warmingCaps },
      } }) });
      render(<Harness visible box={box()} renewMs={20_000} />);
      await waitFor(() => expect(posted[0]?.body).toMatchObject({ model: "model", route: "route" }));
    },
  );
  test.each([{ routeTag: null }, { warmingLimitMinutes: "0" }, { warmingCaps: { usd: "", attempts: null } }])(
    "does not arm a visible lease with invalid canonical settings %j", (patch) => {
      seedStores({ profile: eligibleProfile({ openRouterModelPreferences: { model: {
        routeTag: "route", warmingEnabled: true, warmingLimitMinutes: "30", warmingCaps: { usd: null, attempts: null }, ...patch,
      } } }) });
      render(<Harness visible box={box()} renewMs={20_000} />);
      expect(posted).toHaveLength(0);
    },
  );
  test("keeps renewing with a fresh issuedAt per post under a stable clientId", async () => {
    seedStores();
    render(<Harness visible box={box(1000)} />);
    await waitFor(() => expect(posted.length).toBeGreaterThanOrEqual(3));
    const issued = posted.map((entry) => entry.body.issuedAt as number);
    for (let index = 1; index < issued.length; index++) {
      expect(issued[index]).toBeGreaterThan(issued[index - 1]!);
    }
    const clients = new Set(posted.map((entry) => entry.body.clientId as string));
    expect(clients.size).toBe(1);
    for (const entry of posted) {
      expect(entry.body.expiresAt).toBe((entry.body.issuedAt as number) + 30_000);
    }
  });
  test("two mounted tabs use distinct clientIds and coexist", async () => {
    seedStores();
    const clockBox = box();
    render(<><Harness visible box={clockBox} /><Harness visible box={clockBox} /></>);
    await waitFor(() => expect(posted.length).toBeGreaterThanOrEqual(2));
    const clients = new Set(posted.map((entry) => entry.body.clientId as string));
    expect(clients.size).toBe(2);
  });
  test("a hidden tab posts nothing; hiding stops renewal and reshowing resumes", async () => {
    seedStores();
    const clockBox = box();
    const view = render(<Harness visible={false} box={clockBox} />);
    await settle();
    expect(posted).toHaveLength(0);
    view.rerender(<Harness visible box={clockBox} />);
    await waitFor(() => expect(posted.length).toBeGreaterThan(0));
    const resumed = posted.length;
    view.rerender(<Harness visible={false} box={clockBox} />);
    await settle();
    expect(posted).toHaveLength(resumed);
    view.rerender(<Harness visible box={clockBox} />);
    await waitFor(() => expect(posted.length).toBeGreaterThan(resumed));
  });
  test("Chat/Sidechat tab switches leave the lease cadence untouched", async () => {
    seedStores();
    // Same open RP chat — internal tab switches are not scope, visibility,
    // or preference changes, so renewal continues with the same clientId.
    seedStores();
    render(<Harness visible box={box(1000)} />);
    await waitFor(() => expect(posted.length).toBeGreaterThanOrEqual(2));
    const clientsBefore = new Set(posted.map((entry) => entry.body.clientId as string));
    expect(clientsBefore.size).toBe(1);
    act(() => {
      useSidechatMobileStore.getState().setTab("sidechat");
    });
    await waitFor(() => expect(posted.length).toBeGreaterThanOrEqual(4));
    act(() => {
      useSidechatMobileStore.getState().setTab("chat");
    });
    await waitFor(() => expect(posted.length).toBeGreaterThanOrEqual(6));
    expect(new Set(posted.map((entry) => entry.body.clientId as string))).toEqual(clientsBefore);
    const issued = posted.map((entry) => entry.body.issuedAt as number);
    for (let index = 1; index < issued.length; index++) {
      expect(issued[index]).toBeGreaterThan(issued[index - 1]!);
    }
  });
  test("retargeting the binding stops an already running lease with prefs intact", async () => {
    seedStores();
    render(<Harness visible box={box()} />);
    await waitFor(() => expect(posted.length).toBeGreaterThan(0));
    act(() => {
      // PATCH-independent preserve path: only the binding moves, the
      // saved preference (and its limits/route) stays byte-identical.
      useProviderDataStore.getState().setProfiles([eligibleProfile({
        endpoint: "https://api.example.invalid/v1",
        providerPreset: "openaiCompat",
      })]);
    });
    const count = posted.length;
    await settle(120);
    expect(posted).toHaveLength(count);
    expect(useProviderDataStore.getState().profiles[0]?.openRouterModelPreferences?.model).toEqual({
      routeTag: "route", warmingEnabled: true, warmingLimitUsd: "0.10", warmingLimitMinutes: "30",
    });
  });
  test("a queued renew from a superseded identity sends nothing; the new effect owns the first POST", async () => {
    seedStores();
    const seen: Array<{ callback: () => void; ms: number }> = [];
    globalThis.setInterval = ((callback: () => void, ms?: number) => {
      seen.push({ callback, ms: ms ?? 0 });
      return originalSetInterval(callback, ms);
    }) as typeof setInterval;
    try {
      render(<Harness visible box={box()} />);
      await waitFor(() => expect(posted.length).toBeGreaterThan(0));
      const owned = seen.filter((entry) => entry.ms === 25);
      expect(owned.length).toBeGreaterThan(0);
      const staleRenew = owned[owned.length - 1]!.callback;
      const count = posted.length;
      // Scope change WITHOUT flushing effects: React has scheduled the
      // re-render but passive cleanup has not run, so the old timer is
      // still queued when its callback fires.
      useChatStore.setState({ activeChatId: brandId<ChatId>("chat-2") });
      useSnapshotStore.setState({
        activeChat: wireChat({ id: brandId<ChatId>("chat-2"), activeBranchId: brandId<ChatBranchId>("b2") }),
        activeBranch: wireBranch({ id: brandId<ChatBranchId>("b2"), chatId: brandId<ChatId>("chat-2") }),
      });
      staleRenew();
      expect(posted).toHaveLength(count);
      // The new eligible effect owns its own immediate first POST.
      await waitFor(() => expect(posted.some((entry) => entry.url.includes("/api/chats/chat-2/"))).toBe(true));
    } finally {
      globalThis.setInterval = originalSetInterval;
    }
  });
  test("a queued tick after the document flips but before cleanup cannot post", async () => {
    seedStores();
    const clockBox = box();
    // visibleOverride arms the effect; the tick still re-reads the live
    // document visibility, so flipping the clock without re-rendering
    // (cleanup not yet run, interval still queued) must send nothing.
    const view = render(<Harness visible box={clockBox} />);
    await waitFor(() => expect(posted.length).toBeGreaterThan(0));
    const count = posted.length;
    clockBox.shown = false;
    await settle();
    expect(posted).toHaveLength(count);
    view.rerender(<Harness visible={false} box={clockBox} />);
    await settle();
    expect(posted).toHaveLength(count);
  });
  test("unmount stops renewal", async () => {
    seedStores();
    const view = render(<Harness visible box={box()} />);
    await waitFor(() => expect(posted.length).toBeGreaterThan(0));
    const count = posted.length;
    view.unmount();
    await settle();
    expect(posted).toHaveLength(count);
  });
  test("a chat switch moves the lease to the new chat", async () => {
    seedStores();
    render(<Harness visible box={box()} />);
    await waitFor(() => expect(posted.length).toBeGreaterThan(0));
    act(() => {
      seedStores({ chatId: "chat-2", branchId: "b2" });
    });
    await waitFor(() => expect(posted.some((entry) => entry.url.includes("/api/chats/chat-2/"))).toBe(true));
    const switchIndex = posted.findIndex((entry) => entry.url.includes("/api/chats/chat-2/"));
    expect(switchIndex).toBeGreaterThanOrEqual(0);
    expect(posted.slice(switchIndex).every((entry) => entry.url.includes("/api/chats/chat-2/"))).toBe(true);
    expect(posted.slice(switchIndex).every((entry) => entry.body.branchId === "b2")).toBe(true);
  });
  test("branch, model, route, and profile switches move or stop the lease", async () => {
    seedStores();
    render(<Harness visible box={box()} />);
    await waitFor(() => expect(posted.length).toBeGreaterThan(0));
    act(() => {
      seedStores({ branchId: "b2" });
    });
    await waitFor(() => expect(posted.some((entry) => entry.body.branchId === "b2")).toBe(true));
    act(() => {
      useProviderDataStore.getState().setProfiles([eligibleProfile({
        defaultModel: "model2",
        openRouterModelPreferences: {
          model2: { routeTag: "route", warmingEnabled: true, warmingLimitUsd: "0.10", warmingLimitMinutes: "30" },
        },
      })]);
    });
    await waitFor(() => expect(posted.some((entry) => entry.body.model === "model2")).toBe(true));
    act(() => {
      useProviderDataStore.getState().setProfiles([eligibleProfile({
        openRouterModelPreferences: {
          model: { routeTag: "route2", warmingEnabled: true, warmingLimitUsd: "0.10", warmingLimitMinutes: "30" },
        },
      })]);
    });
    await waitFor(() => expect(posted.some((entry) => entry.body.route === "route2")).toBe(true));
    act(() => {
      useProviderDataStore.getState().setProfiles([eligibleProfile({ id: "p2" })]);
    });
    await waitFor(() => expect(posted.some((entry) => entry.body.profileId === "p2")).toBe(true));
  });
  test("warming OFF stops renewal", async () => {
    seedStores();
    render(<Harness visible box={box()} />);
    await waitFor(() => expect(posted.length).toBeGreaterThan(0));
    act(() => {
      useProviderDataStore.getState().setProfiles([eligibleProfile({
        openRouterModelPreferences: {
          model: { routeTag: "route", warmingEnabled: false, warmingLimitUsd: "0.10", warmingLimitMinutes: "30" },
        },
      })]);
    });
    const count = posted.length;
    await settle(120);
    expect(posted).toHaveLength(count);
  });
  test("missing facts send nothing — including a warning-only preference", async () => {
    const warningOnly = eligibleProfile({
      openRouterModelPreferences: {
        model: { routeTag: "route", expiryWarningEnabled: true, warmingEnabled: false, warmingLimitUsd: "0.10", warmingLimitMinutes: "30" },
      },
    });
    const planProfile = eligibleProfile({
      authorization: {
        authKind: PROVIDER_AUTH_KIND.chatgptPlan,
        planBinding: { kind: "local", accountId: "a" },
        readiness: "ready",
        displayLabel: null,
        email: null,
      },
    });
    const cases: Array<{ name: string; seed: () => void }> = [
      { name: "no active chat", seed: () => seedStores({ snapshotChatId: null }) },
      { name: "snapshot mismatch", seed: () => seedStores({ snapshotChatId: "other" }) },
      { name: "coauthor chat", seed: () => seedStores({ mode: "coauthor" }) },
      { name: "no provider profile", seed: () => seedStores({ profile: null }) },
      { name: "plan authorization", seed: () => seedStores({ profile: planProfile }) },
      { name: "empty model", seed: () => seedStores({ profile: eligibleProfile({ defaultModel: null }) }) },
      { name: "warming off", seed: () => seedStores({ profile: eligibleProfile({ openRouterModelPreferences: { model: { routeTag: "route", warmingEnabled: false } } }) }) },
      { name: "missing limits", seed: () => seedStores({ profile: eligibleProfile({ openRouterModelPreferences: { model: { routeTag: "route", warmingEnabled: true } } }) }) },
      { name: "missing route", seed: () => seedStores({ profile: eligibleProfile({ openRouterModelPreferences: { model: { warmingEnabled: true, warmingLimitUsd: "0.10", warmingLimitMinutes: "30" } } }) }) },
      { name: "invalid attempt limit", seed: () => seedStores({ profile: eligibleProfile({ openRouterModelPreferences: { model: { routeTag: "route", warmingEnabled: true, warmingLimitUsd: "0.10", warmingLimitMinutes: "30", warmingLimitAttempts: 100 } } }) }) },
      { name: "retargeted endpoint with dormant prefs", seed: () => seedStores({ profile: eligibleProfile({ endpoint: "https://api.example.invalid/v1", providerPreset: "openaiCompat" }) }) },
      { name: "completion mode with dormant prefs", seed: () => seedStores({ profile: eligibleProfile({ generationMode: "completion" }) }) },
      { name: "warning only", seed: () => seedStores({ profile: warningOnly }) },
    ];
    for (const entry of cases) {
      cleanup();
      posted.length = 0;
      entry.seed();
      render(<Harness visible box={box()} />);
      await settle();
      expect(posted).toEqual([]);
    }
  });
});
