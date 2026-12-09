/**
 * PlayMode mobile sidechat tabs (SIDECHAT_PLAN, Wave 4 / SC-15).
 *
 * Pins the unit's outcome on the mobile branch only:
 * - opening through the shared store (the top-bar button's effect, pinned
 *   in TopBar.test.tsx) shows the tabs with the Sidechat tab active;
 * - the close control on the Sidechat tab closes back to Chat (same
 *   persisted open key as the desktop panel);
 * - no edge handle is rendered anymore (SC-16f removed it — the top-bar
 *   button is the mobile entry now);
 * - both panes stay mounted across tab switches — the chat pane keeps its
 *   DOM identity and state (scroll survival's structural half; happy-dom
 *   has no layout, so scroll offsets themselves are unassertable here);
 * - the served-modes gate (a co-author chat sees no tabs, no handle);
 * - the desktop branch renders exactly the pre-SC-15 surface (no tabs,
 *   no handle, no shell).
 *
 * Harness: the `dice-panel.test.tsx` recipe — heavy children (MessageList,
 * InputArea, AgentShell, …) are stubbed with `...real` spread so the file
 * stays on the PlayMode boundary (the real shell is pinned by SC-14's
 * `SidechatPanel.test.tsx`); the stores are REAL and re-seeded in
 * `beforeEach`. The `MessageList` stub carries a probe `<input>` so the
 * survival test pins an uncontrolled value + DOM identity, not just
 * presence. `useT` is stubbed to the key (no process-global i18n — R13).
 *
 * Runner: bun:test with scoped happy-dom.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import {
  CHAT_MODE,
  CHAT_STATUS,
  createDefaultSceneTrackerConfig,
  defaultObjectiveState,
  normalizeAutoSummaryConfig,
  normalizeInsightsConfig,
} from "@vibe-tavern/domain";
import type { AgentKindSettingsWire } from "@vibe-tavern/api-contracts";
import type { ChatBranchId, ChatId, CharacterId } from "@vibe-tavern/domain";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";
import { wireUiSettings } from "../../../test/wire-fixtures.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { useBootstrapStore } from "../../stores/api-actions/bootstrap-actions.js";
import { useSidechatMobileStore } from "../../stores/sidechat-mobile-store.js";
import { useSidechatOpenStore } from "../../stores/sidechat-open-store.js";
import { SIDECHAT_AGENT_KIND } from "../../api/agent-kind-served-modes.js";

useDomEnv();

// ── Mutable viewport override (mock `use-mobile` reads this) ────────────────
let mobileOverride = true;

const realMobile = await import("../../hooks/use-mobile.js");
mock.module("../../hooks/use-mobile.js", () => ({
  ...realMobile,
  useIsMobile: () => mobileOverride,
}));

installI18nContextSeam();

// ── Heavy children become boundary stubs (the PlayMode surface is the unit) ──
const realMessageList = await import("../chat/MessageList.js");
mock.module("../chat/MessageList.js", () => ({
  ...realMessageList,
  MessageList: ({ topInset }: { topInset?: number }) => (
    <div data-testid="message-list" data-top-inset={topInset}>
      <input data-testid="chat-probe-input" defaultValue="" />
    </div>
  ),
}));
const realInputArea = await import("../chat/InputArea.js");
mock.module("../chat/InputArea.js", () => ({
  ...realInputArea,
  InputArea: () => <div data-testid="input-area" />,
}));
const realQueueManager = await import("../chat/QueueManager.js");
mock.module("../chat/QueueManager.js", () => ({
  ...realQueueManager,
  QueueManager: () => <div data-testid="queue-manager" />,
}));
const realMessageAiEditorModal = await import("../chat/MessageAiEditorModal.js");
mock.module("../chat/MessageAiEditorModal.js", () => ({
  ...realMessageAiEditorModal,
  MessageAiEditorModal: () => null,
}));
const realDicePanel = await import("../chat/DicePanel.js");
mock.module("../chat/DicePanel.js", () => ({
  ...realDicePanel,
  DicePanel: () => <div data-testid="dice-panel" />,
}));
const realNarrationPlaylist = await import("../chat/NarrationPlaylistPanel.js");
mock.module("../chat/NarrationPlaylistPanel.js", () => ({
  ...realNarrationPlaylist,
  NarrationPlaylistPanel: () => null,
}));
const realExperienceLauncher = await import("../experience/ExperienceLauncher.js");
mock.module("../experience/ExperienceLauncher.js", () => ({
  ...realExperienceLauncher,
  ExperienceLauncher: () => null,
}));
const realFineTuningChip = await import("../chat/ImageGenFineTuningChip.js");
mock.module("../chat/ImageGenFineTuningChip.js", () => ({
  ...realFineTuningChip,
  ImageGenFineTuningChip: () => null,
}));
const realProgressRow = await import("../chat/ImageGenProgressRow.js");
mock.module("../chat/ImageGenProgressRow.js", () => ({
  ...realProgressRow,
  ImageGenProgressRow: () => null,
}));
// The shell itself is stubbed: SC-14 pins the real shell; this file pins the
// mobile surface around it (tabs, panes, handle, open key).
let lastAgentShellProps: Record<string, unknown> | null = null;
const realAgentShell = await import("../shared/agent-shell/AgentShell.js");
mock.module("../shared/agent-shell/AgentShell.js", () => ({
  ...realAgentShell,
  AgentShell: (props: Record<string, unknown>) => {
    lastAgentShellProps = props;
    return <div data-testid="sidechat-shell-stub" />;
  },
}));
// Auto-narration is outside this unit's boundary (and its voice-map fetch is
// network-quiet only when no chat is active) — stub the hook, keep the call.
const realAutoNarrate = await import("../../hooks/use-auto-narrate.js");
mock.module("../../hooks/use-auto-narrate.js", () => ({
  ...realAutoNarrate,
  useAutoNarrate: () => {},
}));
// The warming lease renewal is ORR-66's unit (pinned in
// use-warming-lease.test.tsx) — stub the hook, keep the mount call so this
// suite pins that the RP chat host owns it.
const leaseMounts = mock();
const realWarmingLease = { ...(await import("../../hooks/use-warming-lease.js")) };
mock.module("../../hooks/use-warming-lease.js", () => ({
  ...realWarmingLease,
  useWarmingLease: () => {
    leaseMounts();
  },
}));
const realTooltip = await import("../shared/Tooltip.js");
mock.module("../shared/Tooltip.js", () => ({
  ...realTooltip,
  CustomTooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

let render: typeof import("@testing-library/react").render;
let act: typeof import("@testing-library/react").act;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let waitFor: typeof import("@testing-library/react").waitFor;
let PlayMode: typeof import("./PlayMode.js").PlayMode;

beforeAll(async () => {
  ({ render, act, fireEvent, waitFor } = await import("@testing-library/react"));
  ({ PlayMode } = await import("./PlayMode.js"));
});

// ── Fixtures ────────────────────────────────────────────────────────────────

type ActiveChat = NonNullable<ReturnType<typeof useSnapshotStore.getState>["activeChat"]>;
type ActiveBranch = NonNullable<ReturnType<typeof useSnapshotStore.getState>["activeBranch"]>;

// Branded-id cast helpers (the snapshot-store.test.ts convention — the one
// place a plain string may become a branded id; the builder literals below
// stay cast-free so the compiler enumerates every required field).
const asChatId = (id: string): ChatId => id as ChatId;
const asCharacterId = (id: string): CharacterId => id as CharacterId;
const asBranchId = (id: string): ChatBranchId => id as ChatBranchId;

const EPOCH = "2026-01-01T00:00:00.000Z";

/**
 * Compiler-checked ActiveChat fixture (the wire ChatDto). The defaults are the
 * domain's own read normalizers / default creators — the same one derivation
 * the server normalizes a chat row through — so the shape cannot drift from
 * the schema. A previous two-field literal silenced the compiler on the
 * missing required `insightsConfig`, and the DK-9 clock hook's non-optional
 * `insightsConfig.tracker` read crashed on it at runtime.
 */
function makeActiveChat(id: string, over: Partial<ActiveChat> = {}): ActiveChat {
  return {
    id: asChatId(id),
    characterId: asCharacterId(`char-${id}`),
    personaId: null,
    title: `Chat ${id}`,
    status: CHAT_STATUS.active,
    mode: CHAT_MODE.rp,
    activeBranchId: asBranchId(`${id}-branch`),
    promptPresetId: null,
    selectedGreetingIndex: 0,
    coauthorContextLinks: [],
    coauthorModuleId: null,
    dynamicPrompt: "",
    createdAt: EPOCH,
    updatedAt: EPOCH,
    summary: "",
    messageHistoryLimit: 0,
    autoSummaryConfig: normalizeAutoSummaryConfig({}),
    insightsConfig: { ...normalizeInsightsConfig({}), tracker: createDefaultSceneTrackerConfig() },
    insightsObjectiveState: defaultObjectiveState(),
    ...over,
  };
}

/** Compiler-checked ActiveBranch fixture; the id derives from the owner chat id. */
function makeActiveBranch(chatId: string, over: Partial<ActiveBranch> = {}): ActiveBranch {
  return {
    id: asBranchId(`${chatId}-branch`),
    chatId: asChatId(chatId),
    parentBranchId: null,
    forkedFromMessageId: null,
    label: "main",
    createdAt: EPOCH,
    ...over,
  };
}

const CHAT_A = makeActiveChat("chat-a");
const BRANCH_A = makeActiveBranch("chat-a");

function kindEntry(kind: string, servesChatModes: string[]): AgentKindSettingsWire {
  return {
    agentKind: kind,
    providerProfileId: null,
    modelName: null,
    defaultProfileId: null,
    updatedAt: "",
    servesChatModes: servesChatModes as AgentKindSettingsWire["servesChatModes"],
    autoCompactDefault: true,
  };
}

function seedStores(map: Record<string, AgentKindSettingsWire>): void {
  useBootstrapStore.setState({
    data: {
      initialChatId: null,
      snapshot: null,
      isFirstRun: false,
      allCharacters: [],
      promptPresets: [],
      uiSettings: wireUiSettings(),
      agentKindSettings: map,
      isArmServer: false,
    },
  });
}

function seedChat(chat: ActiveChat, branch: ActiveBranch): void {
  useSnapshotStore.setState({ activeChat: chat, activeBranch: branch });
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  mobileOverride = true;
  lastAgentShellProps = null;
  leaseMounts.mockClear();
  globalThis.fetch = originalFetch;
  localStorage.clear();
  // The open flag is shared process state now (SC-18a) — reset it alongside
  // localStorage so no test reads the previous test's in-memory entry.
  useSidechatOpenStore.setState({ openByChat: {} });
  useSidechatMobileStore.setState({ tab: "chat" });
  seedStores({ [SIDECHAT_AGENT_KIND]: kindEntry(SIDECHAT_AGENT_KIND, [CHAT_MODE.rp]) });
  seedChat(CHAT_A, BRANCH_A);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

// ── Handle → tabs → switch ──────────────────────────────────────────────────

describe("PlayMode story overlay", () => {
  it("forwards the measured strip clearance to the message list", () => {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get() { return this.className === "absolute inset-x-0 top-0 z-30" ? 64 : 0; },
    });
    try {
      const view = render(<PlayMode />);
      expect(view.getByTestId("message-list").getAttribute("data-top-inset")).toBe("64");
      view.unmount();
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "offsetHeight", original);
      else Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
    }
  });
  it("places the strip in an absolute overlay within the message pane on desktop and mobile", () => {
    for (const mobile of [true, false]) {
      mobileOverride = mobile;
      const view = render(<PlayMode />);
      const list = view.getByTestId("message-list");
      const pane = list.parentElement;
      expect(pane?.className).toContain("relative");
      expect(pane?.className).toContain("overflow-hidden");
      expect(pane?.lastElementChild?.className).toContain("absolute");
      expect(view.getByTestId("input-area").parentElement).not.toBe(pane);
      view.unmount();
    }
  });
});

describe("PlayMode mobile sidechat — open shows tabs + Sidechat (SC-15/SC-16f)", () => {
  it("closed: no edge handle, no tabs, chat pane visible", () => {
    const { getByTestId, queryByRole, queryByTestId } = render(<PlayMode />);
    // SC-16f: the touch handle is gone — the top bar owns the mobile entry.
    expect(queryByTestId("sidechat-toggle")).toBeNull();
    expect(queryByTestId("sidechat-closed")).toBeNull();
    expect(queryByRole("tablist")).toBeNull();
    expect(queryByTestId("sidechat-shell-stub")).toBeNull();
    const chatPane = getByTestId("sidechat-mobile-pane-chat");
    expect(chatPane.getAttribute("class")).not.toContain("hidden");
    expect(getByTestId("message-list")).toBeDefined();
  });

  it("the top-bar entry (store open + Sidechat tab) shows the tabs with Sidechat active", () => {
    const { getByTestId, getByRole } = render(<PlayMode />);
    // The entry itself is pinned in TopBar.test.tsx — here its effect.
    act(() => {
      useSidechatOpenStore.getState().setOpen("chat-a", true);
      useSidechatMobileStore.getState().setTab("sidechat");
    });

    expect(getByRole("tablist")).toBeDefined();
    const chatTab = getByRole("tab", { name: "coauthor.tabs.chat" });
    const sidechatTab = getByRole("tab", { name: "sidechat_toggle_label" });
    expect(chatTab.getAttribute("aria-selected")).toBe("false");
    expect(sidechatTab.getAttribute("aria-selected")).toBe("true");
    // Same persisted open key as the desktop panel.
    expect(localStorage.getItem("vt.sidechat.open.chat-a")).toBe("true");
    // Chat pane mounted but hidden; sidechat pane mounted and visible.
    expect(getByTestId("sidechat-mobile-pane-chat").getAttribute("class")).toContain("hidden");
    expect(getByTestId("sidechat-mobile-pane-sidechat").getAttribute("class")).not.toContain(
      "hidden",
    );
    expect(getByTestId("sidechat-shell-stub")).toBeDefined();
  });

  it("an outside store write shows the tabs (SC-18a)", () => {
    const { getByTestId, getByRole, queryByRole, queryByTestId } = render(<PlayMode />);
    expect(queryByRole("tablist")).toBeNull();
    expect(queryByTestId("sidechat-shell-stub")).toBeNull();

    // SC-18's future entry opens through the store, not through the handle —
    // the tabs appear (the mobile tab itself stays where it was: switching
    // it is SC-18's entry behavior, not this unit's).
    act(() => {
      useSidechatOpenStore.getState().setOpen("chat-a", true);
    });
    expect(getByRole("tablist")).toBeDefined();
    expect(getByTestId("sidechat-shell-stub")).toBeDefined();
    expect(localStorage.getItem("vt.sidechat.open.chat-a")).toBe("true");
  });

  it("tapping the Chat tab switches back while both panes stay mounted", () => {
    const { getByTestId, getByRole } = render(<PlayMode />);
    act(() => {
      useSidechatOpenStore.getState().setOpen("chat-a", true);
      useSidechatMobileStore.getState().setTab("sidechat");
    });

    fireEvent.click(getByRole("tab", { name: "coauthor.tabs.chat" }));
    expect(getByRole("tab", { name: "coauthor.tabs.chat" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(getByRole("tab", { name: "sidechat_toggle_label" }).getAttribute("aria-selected")).toBe(
      "false",
    );
    expect(getByTestId("sidechat-mobile-pane-chat").getAttribute("class")).not.toContain("hidden");
    expect(getByTestId("sidechat-mobile-pane-sidechat").getAttribute("class")).toContain("hidden");
    // Still mounted (never unmounted across tab switches).
    expect(getByTestId("message-list")).toBeDefined();
    expect(getByTestId("sidechat-shell-stub")).toBeDefined();
    // Still open — tabs remain.
    expect(getByRole("tablist")).toBeDefined();
    expect(localStorage.getItem("vt.sidechat.open.chat-a")).toBe("true");
  });
});

// ── × closes ────────────────────────────────────────────────────────────────

describe("PlayMode mobile sidechat — × closes back to Chat (SC-15)", () => {
  it("× hides the tabs and returns to Chat", () => {
    const { getByTestId, getByRole, queryByRole, queryByTestId } = render(<PlayMode />);
    act(() => {
      useSidechatOpenStore.getState().setOpen("chat-a", true);
      useSidechatMobileStore.getState().setTab("sidechat");
    });
    expect(getByRole("tablist")).toBeDefined();

    fireEvent.click(getByTestId("agent-shell-tab-close"));
    expect(queryByRole("tablist")).toBeNull();
    expect(queryByTestId("sidechat-shell-stub")).toBeNull();
    expect(getByTestId("sidechat-mobile-pane-chat").getAttribute("class")).not.toContain("hidden");
    expect(getByTestId("message-list")).toBeDefined();
    expect(localStorage.getItem("vt.sidechat.open.chat-a")).toBe("false");
    // The shared tab state is back on Chat — reopening through the entry
    // (store + tab, like the top-bar button) lands on Sidechat again.
    expect(useSidechatMobileStore.getState().tab).toBe("chat");
    act(() => {
      useSidechatOpenStore.getState().setOpen("chat-a", true);
      useSidechatMobileStore.getState().setTab("sidechat");
    });
    expect(getByRole("tab", { name: "sidechat_toggle_label" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });
});

// ── State survival ──────────────────────────────────────────────────────────

describe("PlayMode mobile sidechat — pane state survives tab switches (SC-15)", () => {
  it("the chat pane keeps its DOM identity + probe value across switches", () => {
    const { getByTestId, getByRole } = render(<PlayMode />);
    act(() => {
      useSidechatOpenStore.getState().setOpen("chat-a", true);
      useSidechatMobileStore.getState().setTab("sidechat");
    });

    const probe = getByTestId("chat-probe-input") as HTMLInputElement;
    fireEvent.change(probe, { target: { value: "draft in progress" } });
    const chatNode = getByTestId("message-list");
    const shellNode = getByTestId("sidechat-shell-stub");

    fireEvent.click(getByRole("tab", { name: "coauthor.tabs.chat" }));
    fireEvent.click(getByRole("tab", { name: "sidechat_toggle_label" }));
    fireEvent.click(getByRole("tab", { name: "coauthor.tabs.chat" }));

    // Same nodes — no unmount happened on any switch.
    expect(getByTestId("message-list")).toBe(chatNode);
    expect(getByTestId("sidechat-shell-stub")).toBe(shellNode);
    expect((getByTestId("chat-probe-input") as HTMLInputElement).value).toBe("draft in progress");
  });
});

// ── Gates ───────────────────────────────────────────────────────────────────

describe("PlayMode mobile sidechat — gates (SC-15)", () => {
  it("a co-author chat sees no tabs and no handle", () => {
    seedChat(
      makeActiveChat("chat-co", { mode: CHAT_MODE.coauthor }),
      makeActiveBranch("chat-co"),
    );
    const { queryByRole, queryByTestId, getByTestId } = render(<PlayMode />);
    expect(queryByRole("tablist")).toBeNull();
    expect(queryByTestId("sidechat-toggle")).toBeNull();
    expect(queryByTestId("sidechat-shell-stub")).toBeNull();
    expect(getByTestId("message-list")).toBeDefined();
  });

  it("desktop renders the pre-SC-15 surface (no tabs, no handle, no shell)", () => {
    mobileOverride = false;
    const { queryByRole, queryByTestId, getByTestId } = render(<PlayMode />);
    expect(queryByRole("tablist")).toBeNull();
    expect(queryByTestId("sidechat-toggle")).toBeNull();
    expect(queryByTestId("sidechat-mobile-pane-chat")).toBeNull();
    expect(queryByTestId("sidechat-shell-stub")).toBeNull();
    // The chat pane itself is untouched.
    expect(getByTestId("message-list")).toBeDefined();
    expect(getByTestId("input-area")).toBeDefined();
  });
});

// ── Warming lease host ownership (ORR-66) ───────────────────────────────

describe("PlayMode warming lease host (ORR-66)", () => {
  it("mounts the visible-chat warming lease hook in the RP chat pane", () => {
    const view = render(<PlayMode />);
    expect(leaseMounts).toHaveBeenCalled();
    view.unmount();
  });
  it("mounts the lease hook on desktop too (the pane is the shared host)", () => {
    mobileOverride = false;
    const view = render(<PlayMode />);
    expect(leaseMounts).toHaveBeenCalled();
    view.unmount();
  });
  it("Chat/Sidechat switches keep the same chat, lease owner, and transcript — no second renewal loop", () => {
    // Owner decision: Chat and Sidechat are panes of the SAME open RP chat,
    // so tab switches must not pause, restart, or duplicate the lease.
    const view = render(<PlayMode />);
    const mountsBefore = leaseMounts.mock.calls.length;
    expect(mountsBefore).toBeGreaterThan(0);
    act(() => {
      useSidechatOpenStore.getState().setOpen("chat-a", true);
      useSidechatMobileStore.getState().setTab("sidechat");
    });
    const transcript = view.getByTestId("message-list");
    expect(view.getByTestId("sidechat-mobile-pane-chat").getAttribute("class")).toContain("hidden");
    act(() => {
      useSidechatMobileStore.getState().setTab("chat");
    });
    // Same transcript node — the pane never unmounted, so the renewal loop
    // was never torn down and no duplicate loop was created; the host
    // still owns the lease on the same chat.
    expect(view.getByTestId("message-list")).toBe(transcript);
    expect(view.getByTestId("sidechat-mobile-pane-chat").getAttribute("class")).not.toContain("hidden");
    expect(useSidechatOpenStore.getState().openByChat["chat-a"]).toBe(true);
    view.unmount();
  });
});

// ── Story curtain ownership & no mobile sidechat duplication (DK-19) ────────

describe("PlayMode mobile sidechat — story curtain ownership & no duplication (DK-19)", () => {
  it("mounts StoryPlanStrip once in the chat pane only and passes chatBranch+isMobile to AgentShell so mobile sidechat never duplicates it", async () => {
    globalThis.fetch = testFetch(async (input: RequestInfo | URL): Promise<Response> => {
      const path = new URL(String(input), "http://gateway.test").pathname;
      if (/\/plan$/.test(path)) {
        return new Response(
          JSON.stringify({
            plan: {
              goal: "Mobile story premise",
              constraints: [],
              tasks: [{ id: "ev1", title: "Midnight arrival", body: "", status: "active" }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (/\/deck$/.test(path)) {
        return new Response(JSON.stringify({ deck: { cards: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    });

    const enabledChat = makeActiveChat("chat-mobile-plan", {
      insightsConfig: {
        ...normalizeInsightsConfig({ storyPlanEnabled: true }),
        tracker: createDefaultSceneTrackerConfig(),
      },
    });
    const enabledBranch = makeActiveBranch("chat-mobile-plan");
    seedChat(enabledChat, enabledBranch);

    const view = render(<PlayMode />);
    const panel = await waitFor(() => view.getByTestId("agent-plan-panel"));
    expect(panel.textContent).toContain("Midnight arrival");

    act(() => {
      useSidechatOpenStore.getState().setOpen("chat-mobile-plan", true);
      useSidechatMobileStore.getState().setTab("sidechat");
    });

    // Exactly one story curtain exists, mounted only inside the chat pane (never inside sidechat).
    expect(view.getAllByTestId("agent-plan-panel")).toHaveLength(1);
    const chatPane = view.getByTestId("sidechat-mobile-pane-chat");
    const sidechatPane = view.getByTestId("sidechat-mobile-pane-sidechat");
    expect(chatPane.contains(panel)).toBe(true);
    expect(sidechatPane.contains(panel)).toBe(false);
    expect(sidechatPane.querySelector('[data-testid="agent-plan-panel"]')).toBeNull();

    // AgentShell receives the exact chat-thread owner + isMobile seam props (which map to
    // chatBranch planOwner and suppress its duplicate section — pinned in AgentShellPlan.test.tsx).
    expect(lastAgentShellProps).toMatchObject({
      kind: SIDECHAT_AGENT_KIND,
      isMobile: true,
      visible: true,
      owner: {
        kind: "chat",
        agentKind: SIDECHAT_AGENT_KIND,
        chatId: "chat-mobile-plan",
        branchId: "chat-mobile-plan-branch",
      },
    });

    // Switching back to Chat keeps the same panel DOM node without remount or duplication.
    fireEvent.click(view.getByRole("tab", { name: "coauthor.tabs.chat" }));
    expect(view.getAllByTestId("agent-plan-panel")).toHaveLength(1);
    expect(view.getByTestId("agent-plan-panel")).toBe(panel);
    view.unmount();
  });

  it("mounts zero story curtains on mobile and desktop when storyPlanEnabled is false", () => {
    for (const mobile of [true, false]) {
      mobileOverride = mobile;
      const view = render(<PlayMode />);
      expect(view.queryByTestId("agent-plan-panel")).toBeNull();
      view.unmount();
    }
  });
});
