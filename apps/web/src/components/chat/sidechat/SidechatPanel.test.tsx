/**
 * Sidechat desktop panel — behavioral tests (SIDECHAT_PLAN, Wave 4 / SC-14).
 *
 * Mounts the REAL `SidechatPanel` (which mounts the REAL generic AgentShell
 * through the sidechat host's module-load registration) with a fetch-level
 * router — no mock.module on the api modules, so this file coexists with any
 * other test file sharing the bun worker (the script-agent-host.test.tsx
 * reliability contract). The router/seed/reset/drain scaffolding comes from
 * the shared harness (apps/web/test/agent-shell-harness.ts — ASHU-4, fork #3
 * of 7); file-specific extras (viewport override, isolated i18n, the
 * slide-transition dispatcher, the sidechat open/call-director stores) stay
 * here. Fetch is swapped per test and restored after each; every
 * process-global store touched here is re-seeded in beforeEach.
 *
 * Pins (the four named SC-14 steps, plus the served-modes gate):
 *   - the closed handle opens the panel; the chevron flips `<` → `>`;
 *   - (SC-16b adaptation, SC-16e slide rework) closing keeps the pane mounted
 *     at full width while the slider glides out, then unmounts at the
 *     slider's own transform `transitionend` — the assertions below pin the
 *     slide frame and the post-transition unmount, same intent as before;
 *   - per-chat open state is restored (seeded open renders open);
 *   - switching chat A (open) → chat B (stored closed) shows B closed and
 *     leaves B's stored value untouched (never a cross-write);
 *   - width is restored and clamped (default 400, min 320, max 50% of the
 *     live viewport — the clamp source);
 *   - a co-author chat (or a missing bootstrap map) renders no panel at all;
 *   - the left-border drag resizes the panel and persists the width.
 *
 * Runner: bun:test with scoped happy-dom.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { ReactNode } from "react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { CHAT_MODE, brandId, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import type { AgentKindSettingsWire } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../../../test/dom-env.js";
import {
  chatThread,
  flushSessionLoad,
  resetShellStores,
  seedShellStores,
  shellRouter,
  type AgentChatsRouterState,
} from "../../../../test/agent-shell-harness.js";
import { wireBranch, wireChat, wireProviderProfile } from "../../../../test/wire-fixtures.js";
import type { ProviderProfileRecord } from "../../../api/types.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";
import { SIDECHAT_AGENT_KIND } from "../../../api/agent-kind-served-modes.js";
import { SIDECHAT_WIDTH_KEY } from "./SidechatPanel.js";
import { useSidechatOpen, useSidechatOpenStore } from "../../../stores/sidechat-open-store.js";
import { useSidebarDisplayStore } from "../../../stores/sidebar-display-store.js";
import { DesktopSidebarLayoutProvider, useDesktopSidebarLayout } from "../../layout/rp-sidebar-layout.js";
import { ResizableSidePane } from "../../shared/resizable-side-pane.js";
import { useSidechatCallDirectorStore } from "../../../stores/sidechat-call-director-store.js";

useDomEnv();

// ── Mutable viewport override (mock `use-mobile` reads this) ────────────────
let mobileOverride = false;

// ── Viewport width control (the panel's 50% max reads window.innerWidth) ────
const innerWidthDescriptor = Object.getOwnPropertyDescriptor(window, "innerWidth");
function setViewportWidth(value: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value });
}

// ── Fetch-level API router ───────────────────────────────────────────────
// The shared harness router (agent-shell-harness.ts, fork #3 of 7 migrated):
// agent-chats triple over live routerState + the copilot family + bootstrap
// quartet + fail-loud tail. Same rationale as script-agent-host.test.tsx: the
// transport seam is faked at the FETCH level so the REAL hono clients run
// against canned payloads. The harness `mock()` wrapper keeps call recording
// for the DR-12 stream-body assertions below.
const routerState: AgentChatsRouterState = {
  activeThread: null,
  sessions: [],
  newSession: {},
  messages: [],
};

const fetchRouter = mock(shellRouter({ agentChats: routerState }));

// Radix Tooltip needs a global Provider the isolated render here doesn't mount.
// R15: load-time COPY of the real namespace — never spread the live binding.
const realTooltip = { ...(await import("../../shared/Tooltip.js")) };
mock.module("../../shared/Tooltip.js", () => ({
  ...realTooltip,
  CustomTooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

// The panel reads isMobile through the hook — override it with the same
// mutable cell so the suite stays on desktop unless a test opts out.
// R15: load-time COPY of the real namespace — never spread the live binding.
const realMobile = { ...(await import("../../../hooks/use-mobile.js")) };
mock.module("../../../hooks/use-mobile.js", () => ({
  ...realMobile,
  useIsMobile: () => mobileOverride,
}));

let render: typeof import("@testing-library/react").render;
let act: typeof import("@testing-library/react").act;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let waitFor: typeof import("@testing-library/react").waitFor;
let SidechatPanel: typeof import("./SidechatPanel.js").SidechatPanel;

const realFetch = globalThis.fetch;

beforeAll(async () => {
  ({ render, act, fireEvent, waitFor } = await import("@testing-library/react"));
  ({ SidechatPanel } = await import("./SidechatPanel.js"));
});

afterAll(() => {
  globalThis.fetch = realFetch;
  if (innerWidthDescriptor) Object.defineProperty(window, "innerWidth", innerWidthDescriptor);
});

// ── Fixtures ────────────────────────────────────────────────────────────────

type ActiveChat = NonNullable<ReturnType<typeof useSnapshotStore.getState>["activeChat"]>;
type ActiveBranch = NonNullable<ReturnType<typeof useSnapshotStore.getState>["activeBranch"]>;

const CHAT_A = wireChat({ id: brandId<ChatId>("chat-a"), mode: "rp" });
const BRANCH_A = wireBranch({ id: brandId<ChatBranchId>("branch-a"), chatId: brandId<ChatId>("chat-a") });
const CHAT_B = wireChat({ id: brandId<ChatId>("chat-b"), mode: "rp" });
const BRANCH_B = wireBranch({ id: brandId<ChatBranchId>("branch-b"), chatId: brandId<ChatId>("chat-b") });

// p1 is the ACTIVE provider profile; each profile carries one tool-capable
// cached model so the REAL `useProviderModels` hook serves the model list
// from cache (no fetch). The rows ride the wire factory — the erased literals
// also hid the required `cachedAt` on `cachedModels`.
const PROFILES: ProviderProfileRecord[] = [
  wireProviderProfile({
    id: "p1",
    name: "Active RP provider",
    isActive: true,
    defaultModel: "m1",
    cachedModels: { models: [{ id: "m1", label: "Model One", contextLength: 128000, capabilities: { tools: true } }], cachedAt: "2026-01-01T00:00:00.000Z" },
  }),
  wireProviderProfile({
    id: "p2",
    name: "Other provider",
    isActive: false,
    defaultModel: "m2",
    cachedModels: { models: [{ id: "m2", label: "Model Two", contextLength: 200000, capabilities: { tools: true } }], cachedAt: "2026-01-01T00:00:00.000Z" },
  }),
];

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

/** File-local seeding delta on the harness seedShellStores (the shared agent-kind map + this suite's profiles). */
function seedStores(map: Record<string, AgentKindSettingsWire>): void {
  seedShellStores({ agentKinds: map, profiles: PROFILES });
}

function seedChat(chat: ActiveChat, branch: ActiveBranch): void {
  useSnapshotStore.setState({ activeChat: chat, activeBranch: branch });
}

beforeEach(() => {
  mobileOverride = false;
  globalThis.fetch = testFetch(fetchRouter);
  resetShellStores();
  localStorage.clear();
  // The open flag is shared process state now (SC-18a) — reset it alongside
  // localStorage so no test reads the previous test's in-memory entry.
  useSidechatOpenStore.setState({ openByChat: {} });
  setViewportWidth(1024);
  seedStores({ [SIDECHAT_AGENT_KIND]: kindEntry(SIDECHAT_AGENT_KIND, [CHAT_MODE.rp]) });
  seedChat(CHAT_A, BRANCH_A);
  routerState.activeThread = chatThread({ id: "sidechat-thread-a" });
  routerState.sessions = [];
  routerState.newSession = chatThread({ id: "sidechat-thread-new" });
  fetchRouter.mockClear();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

// Per-test isolated i18next instance (empty resources ⇒ t() returns the key
// verbatim). Never touches the process-global i18n singleton (R13).
function makeIsolatedI18n() {
  const instance = createInstance();
  void instance.init({
    lng: "en",
    fallbackLng: "en",
    resources: {},
    ns: ["translation"],
    defaultNS: "translation",
    keySeparator: false,
    nsSeparator: false,
    interpolation: { prefix: "{", suffix: "}", escapeValue: false },
  });
  return instance;
}

function withIsolatedI18n(node: ReactNode) {
  return <I18nextProvider i18n={makeIsolatedI18n()}>{node}</I18nextProvider>;
}

/**
 * Dispatch the slider's own transform `transitionend` (SC-16e: the close
 * path moved from the pane's width transition to the slider's transform
 * transition). happy-dom 20.14.5 ships `TransitionEvent` but drops
 * `propertyName` from its init dict, and RTL forwards init straight into
 * the constructor — so `fireEvent.transitionEnd(el, { propertyName })` can
 * never satisfy the slider's property filter. A plain bubbling Event with
 * the expando assigned is what real browsers deliver; dispatch ON the
 * slider (`target === currentTarget`) inside `act` so React flushes.
 */
function endSlideTransition(el: HTMLElement): void {
  const end = new Event("transitionend", { bubbles: true, cancelable: true }) as Event & {
    propertyName?: string;
  };
  end.propertyName = "transform";
  act(() => {
    el.dispatchEvent(end);
  });
}

/** The chevron svg inside the toggle (Icons.Caret rotates via inline style). */
function toggleChevronStyle(toggle: HTMLElement): string {
  return toggle.querySelector("svg")?.getAttribute("style") ?? "";
}

// ── Handle open/close ───────────────────────────────────────────────────────

describe("sidechat-panel — handle opens/closes (SC-14)", () => {
  it("reserves shared shell space until the real panel finishes closing", async () => {
    const previousWidth = useSidebarDisplayStore.getState().preferredWidth;
    useSidebarDisplayStore.setState({ preferredWidth: 430 });
    function LeftPane() {
      const layout = useDesktopSidebarLayout();
      if (!layout) throw new Error("Missing sidebar layout");
      return <ResizableSidePane open defaultWidth={430} minWidth={220} resizeEdge="right" managedWidth={layout.left} panelTestId="left-pane">left</ResizableSidePane>;
    }
    function Shell() {
      const [open] = useSidechatOpen("chat-a");
      return <DesktopSidebarLayoutProvider shellWidth={1000} viewportWidth={1000} themeWidth={430} rightOpen={open}>
        <LeftPane /><SidechatPanel />
      </DesktopSidebarLayoutProvider>;
    }
    try {
      const view = render(withIsolatedI18n(<Shell />));
      expect(view.getByTestId("left-pane").style.width).toBe("430px");
      fireEvent.click(view.getByTestId("sidechat-toggle"));
      await flushSessionLoad();
      expect(view.getByTestId("left-pane").style.width).toBe("360px");
      expect(view.getByTestId("sidechat-panel").style.width).toBe("320px");
      fireEvent.click(view.getByTestId("sidechat-toggle"));
      expect(view.getByTestId("left-pane").style.width).toBe("360px");
      endSlideTransition(view.getByTestId("sidechat-slide"));
      expect(view.getByTestId("left-pane").style.width).toBe("430px");
    } finally {
      useSidebarDisplayStore.setState({ preferredWidth: previousWidth });
    }
  });

  it("closed by default: the `<` tab shows, no panel and no shell mount", () => {
    const { getByTestId, queryByTestId } = render(withIsolatedI18n(<SidechatPanel />));

    expect(getByTestId("sidechat-closed")).toBeDefined();
    const toggle = getByTestId("sidechat-toggle");
    expect(toggle.getAttribute("aria-label")).toBe("sidechat_toggle_label");
    // Closed chevron points left (the caret's rotate-180 inline style).
    expect(toggleChevronStyle(toggle)).toContain("rotate(180deg)");
    expect(queryByTestId("sidechat-panel")).toBeNull();
    // The shell is not mounted while closed (no empty hint, no composer).
    expect(queryByTestId("copilot-send-btn")).toBeNull();
  });

  it("closed shows a half-opacity capsule; open shows a line that the panel's hover grows into the capsule", async () => {
    const { getByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();

    const closed = getByTestId("sidechat-toggle");
    expect(closed.classList.contains("opacity-50")).toBe(true);
    expect(closed.classList.contains("hover:opacity-100")).toBe(true);
    expect(closed.classList.contains("focus-visible:opacity-100")).toBe(true);
    expect(closed.querySelector(".rounded-full.w-3\\.5.h-12")).not.toBeNull();

    fireEvent.click(closed);
    await flushSessionLoad();
    const panel = getByTestId("sidechat-panel");
    expect(panel.classList.contains("group/edge-pane")).toBe(true);
    const open = getByTestId("sidechat-toggle");
    expect(open.classList.contains("opacity-50")).toBe(false);
    const line = open.firstElementChild as HTMLElement;
    expect(line.classList.contains("w-1")).toBe(true);
    expect(line.classList.contains("group-hover/edge-pane:w-3.5")).toBe(true);
    expect(line.classList.contains("group-focus-visible/handle:w-3.5")).toBe(true);
    // The open-pane line stays inside the panel's clip frame.
    const anchor = open.closest(".absolute.left-0");
    expect(anchor).not.toBeNull();
    expect(panel.contains(anchor)).toBe(true);
  });

  it("clicking the handle opens the panel; the chevron flips to `>`; clicking closes", async () => {
    const { getByTestId, queryByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();

    fireEvent.click(getByTestId("sidechat-toggle"));
    await flushSessionLoad();
    const panel = getByTestId("sidechat-panel");
    expect(panel.style.width).toBe("400px");
    // The open chevron points right (no caret rotation).
    expect(toggleChevronStyle(getByTestId("sidechat-toggle"))).not.toContain("rotate");
    // The panel content is the mini-app chat pane: the shell's composer mounts.
    await waitFor(() => expect(queryByTestId("copilot-send-btn")).toBeDefined());
    expect(localStorage.getItem("vt.sidechat.open.chat-a")).toBe("true");

    fireEvent.click(getByTestId("sidechat-toggle"));
    // The close slide (SC-16e) keeps the pane mounted at full width while
    // the slider glides out — then it unmounts at the slider's own
    // transform transition end and the handle returns.
    const closing = getByTestId("sidechat-panel");
    expect(closing.style.width).toBe("400px");
    expect(getByTestId("sidechat-slide").style.transform).toBe("translateX(100%)");
    expect(queryByTestId("sidechat-closed")).toBeNull();
    endSlideTransition(getByTestId("sidechat-slide"));
    expect(queryByTestId("sidechat-panel")).toBeNull();
    expect(getByTestId("sidechat-closed")).toBeDefined();
    expect(localStorage.getItem("vt.sidechat.open.chat-a")).toBe("false");
  });
});

// ── Per-chat open state ─────────────────────────────────────────────────────

describe("sidechat-panel — per-chat open state (SC-14)", () => {
  it("restores the stored open state for the active chat", async () => {
    localStorage.setItem("vt.sidechat.open.chat-a", "true");
    const { getByTestId, queryByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();

    expect(getByTestId("sidechat-panel")).toBeDefined();
    await waitFor(() => expect(queryByTestId("copilot-send-btn")).toBeDefined());
  });

  it("an outside store write opens the closed panel (SC-18a)", async () => {
    const { getByTestId, queryByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();
    expect(queryByTestId("sidechat-panel")).toBeNull();

    // SC-18's future entry opens through the store, not through the panel.
    act(() => {
      useSidechatOpenStore.getState().setOpen("chat-a", true);
    });
    await flushSessionLoad();
    expect(getByTestId("sidechat-panel")).toBeDefined();
    await waitFor(() => expect(queryByTestId("copilot-send-btn")).toBeDefined());
    expect(localStorage.getItem("vt.sidechat.open.chat-a")).toBe("true");
  });

  it("switching chat A (open) → chat B (stored closed) shows B closed and leaves B's stored value untouched", async () => {
    localStorage.setItem("vt.sidechat.open.chat-a", "true");
    localStorage.setItem("vt.sidechat.open.chat-b", "false");
    const { getByTestId, queryByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();
    expect(getByTestId("sidechat-panel")).toBeDefined();

    // Chat switch WITHOUT a remount (the panel stays mounted — the hook's
    // key-change path is what must re-read instead of cross-writing).
    act(() => {
      seedChat(CHAT_B, BRANCH_B);
    });

    // B starts its close slide immediately (full width held, still mounted),
    // and B's stored value is untouched — the pane unmounts at the slider's
    // transform transition end.
    expect(getByTestId("sidechat-panel").style.width).toBe("400px");
    endSlideTransition(getByTestId("sidechat-slide"));
    expect(getByTestId("sidechat-closed")).toBeDefined();
    expect(queryByTestId("sidechat-panel")).toBeNull();
    expect(localStorage.getItem("vt.sidechat.open.chat-b")).toBe("false");
    expect(localStorage.getItem("vt.sidechat.open.chat-a")).toBe("true");
  });
});

// ── Width: restore + clamp ──────────────────────────────────────────────────

describe("sidechat-panel — width restore + clamp (SC-14)", () => {
  it("restores the stored width (default 400 when absent)", async () => {
    localStorage.setItem("vt.sidechat.open.chat-a", "true");
    localStorage.setItem(SIDECHAT_WIDTH_KEY, "450");
    const first = render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();
    expect(first.getByTestId("sidechat-panel").style.width).toBe("450px");
    first.unmount();

    localStorage.removeItem(SIDECHAT_WIDTH_KEY);
    const second = render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();
    expect(second.getByTestId("sidechat-panel").style.width).toBe("400px");
    second.unmount();
  });

  it("clamps a stored width below the 320 min", async () => {
    localStorage.setItem("vt.sidechat.open.chat-a", "true");
    localStorage.setItem(SIDECHAT_WIDTH_KEY, "100");
    const { getByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();
    expect(getByTestId("sidechat-panel").style.width).toBe("320px");
  });

  it("clamps a stored width above 50% of the live viewport", async () => {
    localStorage.setItem("vt.sidechat.open.chat-a", "true");
    localStorage.setItem(SIDECHAT_WIDTH_KEY, "5000");
    setViewportWidth(1024);
    const { getByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();
    // 50% of 1024 = 512 — the clamp source is the live window width.
    expect(getByTestId("sidechat-panel").style.width).toBe("512px");
  });

  it("a window resize re-clamps the rendered width without touching the stored intent", async () => {
    localStorage.setItem("vt.sidechat.open.chat-a", "true");
    localStorage.setItem(SIDECHAT_WIDTH_KEY, "500");
    setViewportWidth(1200);
    const { getByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();
    expect(getByTestId("sidechat-panel").style.width).toBe("500px");

    setViewportWidth(800);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(getByTestId("sidechat-panel").style.width).toBe("400px");
    expect(localStorage.getItem(SIDECHAT_WIDTH_KEY)).toBe("500");
  });
});

// ── Drag ────────────────────────────────────────────────────────────────────

describe("sidechat-panel — left-border drag (SC-14)", () => {
  function startDrag(handle: HTMLElement): void {
    let captured = false;
    handle.setPointerCapture = () => { captured = true; };
    handle.hasPointerCapture = () => captured;
    handle.releasePointerCapture = () => { captured = false; };
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 600 });
  }

  it("drags the width and persists it", async () => {
    localStorage.setItem("vt.sidechat.open.chat-a", "true");
    const { getByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();
    const panel = getByTestId("sidechat-panel");
    expect(panel.style.width).toBe("400px");

    // Drag left: clientX 600 → 500 grows the panel by 100.
    const handle = getByTestId("sidechat-resize");
    startDrag(handle);
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 500 });
    expect(panel.style.width).toBe("500px");
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(localStorage.getItem(SIDECHAT_WIDTH_KEY)).toBe("500");
  });

  it("the drag clamps at the live 50% max", async () => {
    localStorage.setItem("vt.sidechat.open.chat-a", "true");
    setViewportWidth(1024);
    const { getByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();
    const panel = getByTestId("sidechat-panel");

    const handle = getByTestId("sidechat-resize");
    startDrag(handle);
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 0 });
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(panel.style.width).toBe("512px");
    expect(localStorage.getItem(SIDECHAT_WIDTH_KEY)).toBe("512");
  });
});

// ── Served-modes gate ───────────────────────────────────────────────────────

describe("sidechat-panel — served-modes gate (SC-14)", () => {
  it("renders nothing on a co-author chat (not served)", () => {
    seedChat(
      wireChat({ id: brandId<ChatId>("chat-co"), mode: "coauthor" }),
      wireBranch({ id: brandId<ChatBranchId>("branch-co"), chatId: brandId<ChatId>("chat-co") }),
    );
    const { queryByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    expect(queryByTestId("sidechat-closed")).toBeNull();
    expect(queryByTestId("sidechat-panel")).toBeNull();
    expect(queryByTestId("sidechat-toggle")).toBeNull();
  });

  it("renders nothing before the bootstrap kind-settings map arrives", () => {
    seedStores({});
    const { queryByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    expect(queryByTestId("sidechat-closed")).toBeNull();
    expect(queryByTestId("sidechat-panel")).toBeNull();
  });

  it("renders nothing while no chat is active", () => {
    useSnapshotStore.setState({ activeChat: null, activeBranch: null });
    const { queryByTestId } = render(withIsolatedI18n(<SidechatPanel />));
    expect(queryByTestId("sidechat-closed")).toBeNull();
    expect(queryByTestId("sidechat-panel")).toBeNull();
  });
});

// ── The pending director call (DR-12) ───────────────────────────────────────

describe("sidechat-panel — the pending director call (DR-12)", () => {
  /** The (chat, branch, kind) owner key the shell and the call queue share. */
  const CALL_KEY = `chat:${CHAT_A.id}:${BRANCH_A.id}:${SIDECHAT_AGENT_KIND}`;

  /** The stream POST bodies captured by the router (JSON-parsed). */
  function streamBodies(): Array<Record<string, unknown>> {
    return fetchRouter.mock.calls
      .filter(([input, init]) => {
        const path = new URL(String(input), "http://gateway.test").pathname;
        return (init?.method ?? "GET").toUpperCase() === "POST" && /\/api\/experience-copilot\/[^/]+\/stream/.test(path);
      })
      .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
  }

  it("a queued call with NO active session: the bootstrap creates one, then sends the message once", async () => {
    // The kind carries a provider binding (the send guard requires one).
    seedStores({
      [SIDECHAT_AGENT_KIND]: {
        ...kindEntry(SIDECHAT_AGENT_KIND, [CHAT_MODE.rp]),
        providerProfileId: "d12-provider",
        modelName: "d12-model",
      },
    });
    routerState.activeThread = null;
    // What `callDirector` leaves behind: an open surface + a queued call.
    useSidechatOpenStore.getState().setOpen(CHAT_A.id, true);
    useSidechatCallDirectorStore.getState().enqueue(CALL_KEY);

    render(withIsolatedI18n(<SidechatPanel />));
    await flushSessionLoad();

    // The shell's bootstrap created a session (none was active)…
    const sessionPosts = fetchRouter.mock.calls.filter(([input, init]) => {
      const path = new URL(String(input), "http://gateway.test").pathname;
      return (init?.method ?? "GET").toUpperCase() === "POST" && /\/session$/.test(path);
    });
    expect(sessionPosts).toHaveLength(1);

    // …and the queued call sent EXACTLY ONE message through it — the content
    // is the call's i18n key (the isolated i18n echoes keys verbatim).
    await waitFor(() => expect(streamBodies()).toHaveLength(1));
    expect(streamBodies()[0]!.content).toBe("story_plan_call_director_message");
    // The queue entry is consumed — no second send ever fires.
    expect(useSidechatCallDirectorStore.getState().pending[CALL_KEY]).toBeUndefined();
  });
});
