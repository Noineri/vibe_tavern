import { testFetch } from "@vibe-tavern/test-fetch";
/**
 * Desktop Sidebar — the chat list does not depend on an active chat
 * (RAIL_DRILL_IN RD-4).
 *
 * `Sidebar` used to take its chat list from `useChatMeta()?.chats`, which is
 * null whenever no chat is active. The desktop sidebar DOES render in that state
 * (`AppShell` replaces only the central surface with the «select a character /
 * chat» placeholder — e.g. right after the current chat is deleted), so with no
 * active chat the chats section showed its empty state, the collapsed-sidebar
 * flyout listed nothing, and the character list's recency sort had no chat data.
 * The list now comes from `useChatList()` — the sidebar list, the same source the
 * phone rails read.
 *
 * Renders the real `<Sidebar />` with real stores (the BuildCharacterSwitcher
 * harness pattern); only the boundaries are doubled: `useT` (keys verbatim), the
 * tooltip provider and the two controllers. The snapshot store is seeded with the
 * chat list and a selected character but WITHOUT an active chat. The Radix
 * flyout popover mounts under happy-dom via a click inside an async act.
 */
import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import type { ReactNode } from "react";
import { brandId, type ChatId, type CharacterId } from "@vibe-tavern/domain";
import type { AppCharacterEntry, ChatListItem } from "../../api/types.js";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";
import { wireUiSettings } from "../../../test/wire-fixtures.js";

useDomEnv({ failOnNetwork: true });

const { act, fireEvent, render, waitFor, within } = await import("@testing-library/react");

// ── Doubles ──────────────────────────────────────────────────────────────

installI18nContextSeam({ custom: { t: (key, options) => key === "chat_count" ? `chat_count:${options?.count}` : key } });

const realTooltip = await import("../shared/Tooltip.js");
mock.module("../shared/Tooltip.js", () => ({
	...realTooltip,
	CustomTooltip: ({ children }: { children: ReactNode }) => children,
	TooltipProvider: ({ children }: { children: ReactNode }) => children,
}));

const NOOP_ASYNC = async () => {};
const CHAT_STUB = {
	handleSwitchChat: mock(async (_chatId: ChatId): Promise<void> => {}),
	handleActivateBranch: NOOP_ASYNC,
	handleRenameBranch: NOOP_ASYNC,
	handleFork: NOOP_ASYNC,
	handleDeleteActiveBranch: NOOP_ASYNC,
};
const CHARACTER_STUB = {
	handleCreateChat: NOOP_ASYNC,
	handleExportCharacter: mock(async (_id: string) => {}),
	handleDuplicateCharacter: mock(async (_id: string) => {}),
	handleDeleteCharacter: mock(async (_id: string) => {}),
	handleExportChat: NOOP_ASYNC,
	handleExportChatJsonl: NOOP_ASYNC,
	handleRemoveChat: NOOP_ASYNC,
	handleRenameChat: NOOP_ASYNC,
	handleImportFiles: NOOP_ASYNC,
	getChatRemovalMode: () => "delete" as const,
	isImporting: false,
};

const realChatController = await import("../../hooks/use-chat-controller.js");
mock.module("../../hooks/use-chat-controller.js", () => ({
	...realChatController,
	useChatController: () => CHAT_STUB,
}));
const realCharacterController = await import("../../hooks/use-character-controller.js");
mock.module("../../hooks/use-character-controller.js", () => ({
	...realCharacterController,
	useCharacterController: () => CHARACTER_STUB,
}));

const { Sidebar } = await import("./Sidebar.js");
const { CoauthorSidebar } = await import("../coauthor/CoauthorSidebar.js");
const { useBootstrapStore } = await import("../../stores/api-actions/bootstrap-actions.js");
const { useChatStore, useNavigationStore, useCharacterStore } = await import("../../stores/index.js");
const { useSnapshotStore } = await import("../../stores/snapshot-store.js");
const { useChatRunActivityStore } = await import("../../stores/chat-run-activity-store.js");
const originalActivity = useChatRunActivityStore.getState();

// ── Fixtures ─────────────────────────────────────────────────────────────

const ARIA = "char-aria";
const BRAM = "char-bram";
const CORA = "char-cora";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function makeEntry(id: string, name: string): AppCharacterEntry {
	return {
		id,
		name,
		subtitle: "",
		tags: [],
		avatarAssetId: null,
		avatarFullAssetId: null,
		avatarCropJson: null,
		avatarExt: null,
		avatarFullExt: null,
		updatedAt: "2026-10-01T00:00:00.000Z",
	};
}

function makeChat(id: string, characterId: string, title: string, updatedAt: string, mode: "rp" | "coauthor" = "rp"): ChatListItem {
	return {
		id: brandId<ChatId>(id),
		title,
		characterId: brandId<CharacterId>(characterId),
		characterName: "",
		subtitle: "",
		activeBranchLabel: "",
		mode,
		messageCount: 4,
		lastMessageAt: updatedAt,
		updatedAt,
	};
}

const CHARACTERS = [makeEntry(ARIA, "Aria"), makeEntry(BRAM, "Bram"), makeEntry(CORA, "Cora")];
/** Aria: two RP chats and a Co-Author draft (never listed in the RP sidebar); Bram: one RP chat (newest); Cora: none. */
const CHATS = [
	makeChat("chat-a1", ARIA, "Moonlit Harbor", ago(5 * MIN)),
	makeChat("chat-a2", ARIA, "Winter Market", ago(2 * DAY)),
	makeChat("chat-a3", ARIA, "Aria Draft", ago(MIN), "coauthor"),
	makeChat("chat-b1", BRAM, "Station Nine", ago(30_000)),
];

/** The chat list is loaded and a character is selected, but NO chat is active. */
function seedNoActiveChat(opts: { collapsed: boolean; selectedCharacterId: string | null }): void {
	useNavigationStore.setState({ mode: "play", sidebarCollapsed: opts.collapsed, characterSortMode: "recent", chatSortMode: "recent" });
	useBootstrapStore.setState({
		data: {
			initialChatId: null,
			snapshot: null,
			isFirstRun: false,
			allCharacters: CHARACTERS,
			promptPresets: [],
			uiSettings: wireUiSettings(),
			agentKindSettings: {},
			isArmServer: false,
		},
	});
	useChatStore.setState({ activeChatId: null, selectedCharacterId: opts.selectedCharacterId });
	useSnapshotStore.setState({
		character: null,
		persona: null,
		activeChat: null,
		activeBranch: null,
		branches: [],
		chatIds: CHATS.map((c) => c.id),
		chatsById: Object.fromEntries(CHATS.map((c) => [c.id, c])),
	});
}

beforeEach(() => {
	useChatRunActivityStore.setState(originalActivity, true);
	CHAT_STUB.handleSwitchChat.mockClear();
	CHARACTER_STUB.handleExportCharacter.mockClear();
	CHARACTER_STUB.handleDuplicateCharacter.mockClear();
	CHARACTER_STUB.handleDeleteCharacter.mockClear();
});
afterAll(() => useChatRunActivityStore.setState(originalActivity, true));

// ── Harness ──────────────────────────────────────────────────────────────

type View = ReturnType<typeof render>;

/** Chat rows' titles in the expanded sidebar's chats section, in document order. */
function chatSectionTitles(view: View): string[] {
	const section = [...view.container.querySelectorAll("section")].find((s) => s.textContent?.includes("sidebar_chats"));
	if (!section) throw new Error("the chats section is not rendered");
	return [...section.querySelectorAll<HTMLElement>("div.truncate")].map((el) => el.textContent ?? "");
}

// ── Tests ────────────────────────────────────────────────────────────────

function expectVerticalContentSizing(area: Element) {
	const content = area.querySelector<HTMLElement>("[data-scroll-content]")!;
	expect(Number.parseFloat(content.style.minWidth)).toBe(0);
	expect(content.style.width).toBe("100%");
}

describe("Sidebar — chats section without an active chat", () => {
	it.each([["RP", Sidebar], ["Co-Author", CoauthorSidebar]] as const)("%s uses narrow custom viewport chrome in both expanded sections without changing global widths", async (_mode, Component) => {
		seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
		const view = render(<Component />);
		const sidebar = view.container.firstElementChild!;
		await act(async () => {});
		expect(sidebar.classList.contains("sidebar-scrollbars")).toBe(false);
		const sections = view.container.querySelectorAll('section[data-scroll-area="thin"]');
		expect(sections.length).toBe(2);
		for (const section of sections) {
			expect(section.querySelector("[data-scroll-viewport]")?.classList.contains("scrollbar-hide")).toBe(true);
			expect(section.querySelector("[data-scroll-viewport]")?.classList.contains("isolate")).toBe(true);
			expect(section.querySelector("[data-scroll-content]")).not.toBeNull();
			expectVerticalContentSizing(section);
		}
		const css = await Bun.file(`${import.meta.dir}/../../styles.css`).text();
		// CNR-8r: the host's global native fallback is gone — the sidebar's own
		// chrome is the shared thin lane system, and no global native scrollbar
		// rule remains to fall back on (the app is custom-chrome-only).
		expect(css).not.toContain("::-webkit-scrollbar{width:8px");
		expect(css).not.toContain("scrollbar-width:thin");
		expect(css).not.toContain(".sidebar-scrollbars");
	});

	it.each([["RP", Sidebar], ["Co-Author", CoauthorSidebar]] as const)("%s keeps the collapsed avatar strip inside a narrow custom scroll area", async (_mode, Component) => {
		seedNoActiveChat({ collapsed: true, selectedCharacterId: ARIA });
		const view = render(<Component />);
		await act(async () => {});
		const area = view.container.querySelector('[data-scroll-area="thin"]')!;
		expect(area).not.toBeNull();
		expect(area.querySelector("[data-scroll-content]")?.textContent).toContain("A");
		expectVerticalContentSizing(area);
		expect(area.querySelector("[data-scroll-viewport]")?.classList.contains("scrollbar-hide")).toBe(true);
	});

	it.each([false, true])("keeps build navigation scrollable with custom chrome (collapsed=%s)", async (collapsed) => {
		seedNoActiveChat({ collapsed, selectedCharacterId: ARIA });
		useNavigationStore.setState({ mode: "build" });
		const view = render(<Sidebar />);
		await act(async () => {});
		expect(view.container.querySelector('[data-scroll-area="thin"]')).not.toBeNull();
		expectVerticalContentSizing(view.container.querySelector('[data-scroll-area="thin"]')!);
		expect(view.container.querySelector("[data-scroll-viewport]")?.classList.contains("scrollbar-hide")).toBe(true);
	});

	it("marks a character's non-first generating chat without intercepting the character actions", async () => {
		seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
		const view = render(<Sidebar />);
		await act(async () => {});
		act(() => {
			useChatRunActivityStore.getState().setRunning("chat-a2", true);
			useChatRunActivityStore.getState().setRunning("chat-b1", true);
		});
		const characterRows = view.getByText("Bram").closest<HTMLElement>(".group")!;
		const characterBadge = within(characterRows).getByRole("status");
		expect(characterBadge.getAttribute("aria-label")).toBe("chat_writing_badge");
		expect(characterBadge.parentElement?.classList.contains("h-8")).toBe(true);
		expect(view.getAllByRole("status")).toHaveLength(2); // Avatars only: Aria and Bram, never Winter Market.
		const chatsSection = [...view.container.querySelectorAll("section")].find((section) => section.textContent?.includes("sidebar_chats"))!;
		expect(within(chatsSection).queryByRole("status")).toBeNull();
		fireEvent.click(within(characterRows).getByRole("button", { name: "sidebar_character_actions" }));
		expect(useChatStore.getState().selectedCharacterId).toBe(ARIA);
		expect(CHAT_STUB.handleSwitchChat).not.toHaveBeenCalled();
		act(() => useChatRunActivityStore.getState().setRunning("chat-a2", false));
		expect(view.getAllByRole("status")).toEqual([characterBadge]);
	});

	it("lists the selected character's RP chats (not another character's, not its Co-Author chat)", async () => {
		seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
		const view = render(<Sidebar />);
		await act(async () => {});
		expect(chatSectionTitles(view)).toEqual(["Moonlit Harbor", "Winter Market"]);
		expect(within(view.container).queryByText("sidebar_send_a_message")).toBeNull();
	});

	it("tapping one of those chats switches to it", async () => {
		seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
		const view = render(<Sidebar />);
		await act(async () => {});
		fireEvent.click(within(view.container).getByText("Winter Market"));
		expect(CHAT_STUB.handleSwitchChat).toHaveBeenCalledWith(brandId<ChatId>("chat-a2"));
	});

	it("a selected character with no chats of its own still shows the empty state", async () => {
		seedNoActiveChat({ collapsed: false, selectedCharacterId: CORA });
		const view = render(<Sidebar />);
		await act(async () => {});
		expect(chatSectionTitles(view)).toEqual([]);
		expect(within(view.container).getByText("sidebar_send_a_message")).toBeTruthy();
	});
});

describe("Sidebar — character list recency without an active chat", () => {
	it("orders the characters by their newest RP chat (Bram, Aria, Cora), not by the unsorted tie", async () => {
		seedNoActiveChat({ collapsed: false, selectedCharacterId: null });
		const view = render(<Sidebar />);
		await act(async () => {});
		const names = ["Aria", "Bram", "Cora"];
		const hits = names.flatMap((name) =>
			[...view.container.querySelectorAll("span")].filter((el) => el.childElementCount === 0 && el.textContent?.trim() === name).map((el) => ({ name, el })),
		);
		hits.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
		expect(hits.map((h) => h.name)).toEqual(["Bram", "Aria", "Cora"]);
	});
});

describe("Sidebar — collapsed flyout without an active chat", () => {
	it.each([["RP", Sidebar], ["Co-Author", CoauthorSidebar]] as const)("%s portal list uses narrow custom chrome independently of the sidebar root", async (_mode, Component) => {
		seedNoActiveChat({ collapsed: true, selectedCharacterId: null });
		const view = render(<Component />);
		await act(async () => {
			const tile = [...view.container.querySelectorAll("span")].find((el) => el.textContent === "A")!;
			fireEvent.click(tile);
		});
		const dialog = view.getByRole("dialog");
		expect(view.container.contains(dialog)).toBe(false);
		const area = dialog.querySelector('[data-scroll-area="thin"]')!;
		expect(area).not.toBeNull();
		expectVerticalContentSizing(area);
		expect(area.querySelector("[data-scroll-viewport]")?.classList.contains("scrollbar-hide")).toBe(true);
	});

	it("keeps the status on the collapsed avatar without adding a chat-row badge", async () => {
		seedNoActiveChat({ collapsed: true, selectedCharacterId: null });
		useChatRunActivityStore.getState().setRunning("chat-a2", true);
		const view = render(<Sidebar />);
		const badge = view.getByRole("status", { name: "chat_writing_badge" });
		expect(badge.parentElement?.classList.contains("relative")).toBe(true);
		await act(async () => fireEvent.click(badge));
		expect(within(document.body).getByText("Winter Market")).toBeTruthy();
		expect(within(document.body).getAllByRole("status")).toEqual([badge]);
	});

	it("opening a character's flyout lists that character's RP chats", async () => {
		seedNoActiveChat({ collapsed: true, selectedCharacterId: null });
		const view = render(<Sidebar />);
		const tile = [...view.container.querySelectorAll("span")].find((el) => el.textContent === "A");
		if (!tile) throw new Error("no collapsed-strip avatar for Aria");
		// Radix Popper positions asynchronously after mount: click inside an async act so those updates settle.
		await act(async () => {
			fireEvent.click(tile);
		});
		const body = within(document.body);
		expect(body.getByText("Moonlit Harbor")).toBeTruthy();
		expect(body.getByText("Winter Market")).toBeTruthy();
		expect(body.queryByText("Aria Draft")).toBeNull();
		expect(body.queryByText("Station Nine")).toBeNull();
		expect(body.queryByText("sidebar_send_a_message")).toBeNull();
	});
});

it("preserves the focused character search and scroll viewport across sidebar width changes", async () => {
	seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
	const { DesktopSidebarLayoutProvider } = await import("./rp-sidebar-layout.js");
	const { useSidebarDisplayStore } = await import("../../stores/sidebar-display-store.js");
	const originalWidth = useSidebarDisplayStore.getState().preferredWidth;
	useSidebarDisplayStore.setState({ preferredWidth: 300 });
	try {
		const data = useBootstrapStore.getState().data!;
		useBootstrapStore.setState({ data: { ...data, allCharacters: data.allCharacters.map((entry) => entry.id === ARIA ? { ...entry, tags: ["fantasy"] } : entry) } });
		const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={300} rightOpen={false}><Sidebar /></DesktopSidebarLayoutProvider>);
		const characterSection = [...view.container.querySelectorAll("section")].find((section) => section.textContent?.includes("sidebar_characters"))!;
		fireEvent.click(within(characterSection).getByRole("button", { name: "search_name_placeholder" }));
		const tagInput = within(characterSection).getByPlaceholderText("search_tags_placeholder");
		fireEvent.change(tagInput, { target: { value: "fantasy" } });
		fireEvent.keyDown(tagInput, { key: "Enter" });
		const search = within(characterSection).getByPlaceholderText("search_name_placeholder") as HTMLInputElement;
		fireEvent.change(search, { target: { value: "Aria" } });
		search.focus();
		const viewport = characterSection.querySelector<HTMLElement>("[data-scroll-viewport]")!;
		viewport.scrollTop = 42;
		const chatSection = [...view.container.querySelectorAll("section")].find((section) => section.textContent?.includes("sidebar_chats"))!;
		const chatViewport = chatSection.querySelector<HTMLElement>("[data-scroll-viewport]")!;
		chatViewport.scrollTop = 17;
		const libraryButton = characterSection.querySelector<HTMLButtonElement>("[data-library-launcher]")!;
		for (const width of [430, 300]) {
			await act(async () => { useSidebarDisplayStore.setState({ preferredWidth: width }); });
			expect(characterSection.getAttribute("data-sidebar-wide")).toBe(width === 430 ? "true" : "false");
			expect(characterSection.style.gridTemplateAreas).toContain('"title tools" "search search" "list list"');
			expect(characterSection.querySelectorAll("[data-library-launcher]")).toHaveLength(1);
			expect(characterSection.querySelector("[data-library-launcher]")).toBe(libraryButton);
			expect(libraryButton.parentElement?.style.gridArea).toBe("tools");
			expect(characterSection.querySelector("[data-scroll-viewport]")).toBe(viewport);
			expect(viewport.scrollTop).toBe(42);
			expect(chatSection.querySelector("[data-scroll-viewport]")).toBe(chatViewport);
			expect(chatViewport.scrollTop).toBe(17);
			expect(within(characterSection).getByText("fantasy")).toBeTruthy();
			expect(within(characterSection).queryByText("Bram")).toBeNull();
			if (width === 430) {
				expect(characterSection.textContent).toContain("sidebar_characters3");
				expect(chatSection.textContent).toContain("sidebar_chats2");
			}
			expect(within(characterSection).getByPlaceholderText("search_name_placeholder")).toBe(search);
			expect(document.activeElement).toBe(search);
			expect(search.value).toBe("Aria");
		}
		view.unmount();
	} finally {
		useSidebarDisplayStore.setState({ preferredWidth: originalWidth });
	}
});

it("keeps an open character action menu when the section changes width", async () => {
	seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
	const { DesktopSidebarLayoutProvider } = await import("./rp-sidebar-layout.js");
	const { useSidebarDisplayStore } = await import("../../stores/sidebar-display-store.js");
	const originalWidth = useSidebarDisplayStore.getState().preferredWidth;
	useSidebarDisplayStore.setState({ preferredWidth: 300 });
	try {
		const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={300} rightOpen={false}><Sidebar /></DesktopSidebarLayoutProvider>);
		const characterSection = [...view.container.querySelectorAll("section")].find((section) => section.textContent?.includes("sidebar_characters"))!;
		const ariaRow = within(characterSection).getByText("Aria").closest<HTMLElement>(".group")!;
		const trigger = within(ariaRow).getByRole("button", { name: "sidebar_character_actions" });
		await act(async () => { fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false }); });
		expect(trigger.getAttribute("data-state")).toBe("open");
		for (const width of [430, 300]) {
			await act(async () => { useSidebarDisplayStore.setState({ preferredWidth: width }); });
			expect(within(ariaRow).getByRole("button", { name: "sidebar_character_actions" })).toBe(trigger);
			expect(trigger.getAttribute("data-state")).toBe("open");
		}
		view.unmount();
	} finally {
		useSidebarDisplayStore.setState({ preferredWidth: originalWidth });
	}
});


it("updates wide character summaries from mode-scoped live chats and selects a character without chats", async () => {
	seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
	const { DesktopSidebarLayoutProvider } = await import("./rp-sidebar-layout.js");
	const { useSidebarDisplayStore } = await import("../../stores/sidebar-display-store.js");
	const originalPreferences = useSidebarDisplayStore.getState();
	useSidebarDisplayStore.setState({ preferredWidth: 430, wideView: "list" });
	try {
		const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={430} rightOpen={false}><Sidebar /></DesktopSidebarLayoutProvider>);
		const ariaRow = view.getByText("Aria").parentElement!;
		expect(ariaRow.textContent).toContain("chat_count:2");
		expect(ariaRow.textContent).toContain(" · ");
		expect(view.getByText("Cora").parentElement?.textContent).toContain("rail_no_chats");
		const newChat = makeChat("chat-a4", ARIA, "New chat", ago(1000));
		act(() => useSnapshotStore.setState((state) => ({ chatIds: [...state.chatIds, newChat.id], chatsById: { ...state.chatsById, [newChat.id]: newChat } })));
		expect(ariaRow.textContent).toContain("chat_count:3");
		fireEvent.click(view.getByText("Cora"));
		expect(useChatStore.getState().selectedCharacterId).toBe(CORA);
		view.unmount();
	} finally {
		useSidebarDisplayStore.setState(originalPreferences, true);
	}
});

it("targets the character whose menu opened for export, duplicate and delete", async () => {
	seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
	for (const label of ["sidebar_export", "duplicate", "delete"]) {
		const view = render(<Sidebar />);
		const row = view.getByText("Bram").closest<HTMLElement>(".group")!;
		const trigger = within(row).getByRole("button", { name: "sidebar_character_actions" });
		await act(async () => fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false }));
		await act(async () => fireEvent.click(within(document.body).getByRole("menuitem", { name: label })));
		view.unmount();
	}
	expect(CHARACTER_STUB.handleExportCharacter).toHaveBeenCalledWith(BRAM);
	expect(CHARACTER_STUB.handleDuplicateCharacter).toHaveBeenCalledWith(BRAM);
	const confirmation = useCharacterStore.getState().confirmDestroy;
	expect(confirmation).not.toBeNull();
	await act(async () => confirmation!.onConfirm());
	expect(CHARACTER_STUB.handleDeleteCharacter).toHaveBeenCalledWith(BRAM);
	expect(useChatStore.getState().selectedCharacterId).toBe(ARIA);
	act(() => useCharacterStore.getState().setConfirmDestroy(null));
});

it("switches wide character views without changing their identities or selection", async () => {
	seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
	const { DesktopSidebarLayoutProvider } = await import("./rp-sidebar-layout.js");
	const { useSidebarDisplayStore } = await import("../../stores/sidebar-display-store.js");
	const original = useSidebarDisplayStore.getState();
	useSidebarDisplayStore.setState({ preferredWidth: 430, wideView: "tiles" });
	try {
		const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={430} rightOpen={false}><Sidebar /></DesktopSidebarLayoutProvider>);
		const section = [...view.container.querySelectorAll("section")].find((item) => item.textContent?.includes("sidebar_characters"))!;
		expect(within(section).getByRole("radio", { name: "sidebar_view_tiles" }).getAttribute("aria-checked")).toBe("true");
		expect(section.querySelector('[data-character-select="char-aria"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(within(section).getAllByText(/^(Aria|Bram|Cora)$/).map((item) => item.textContent)).toEqual(["Bram", "Aria", "Cora"]);
		fireEvent.click(within(section).getByRole("radio", { name: "sidebar_view_list" }));
		expect(section.querySelector('[data-character-select="char-aria"]')?.getAttribute("aria-pressed")).toBe("true");
		expect(within(section).getAllByText(/^(Aria|Bram|Cora)$/).map((item) => item.textContent)).toEqual(["Bram", "Aria", "Cora"]);
		expect(useChatStore.getState().selectedCharacterId).toBe(ARIA);
		view.unmount();
	} finally {
		useSidebarDisplayStore.setState(original, true);
	}
});


it("keeps the first visible character at the same offset when tiles become rows", async () => {
  seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
  const { DesktopSidebarLayoutProvider } = await import("./rp-sidebar-layout.js");
  const { useSidebarDisplayStore } = await import("../../stores/sidebar-display-store.js");
  const original = useSidebarDisplayStore.getState();
  useSidebarDisplayStore.setState({ preferredWidth: 430, wideView: "tiles" });
  const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={430} rightOpen={false}><Sidebar /></DesktopSidebarLayoutProvider>);
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  try {
    const section = view.container.querySelector<HTMLElement>("[data-sidebar-wide]")!;
    const viewport = section.querySelector<HTMLElement>("[data-scroll-viewport]")!;
    const cards = Array.from(section.querySelectorAll<HTMLElement>("[data-character-id]"));
    expect(cards.length).toBeGreaterThan(1);
    const anchorId = cards[1]!.dataset.characterId;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === viewport) return new DOMRect(0, 0, 280, 100);
      if (!this.dataset.characterId) return originalRect.call(this);
      const height = section.dataset.sidebarWide === "true" ? 140 : 44;
      const index = cards.findIndex((card) => card.dataset.characterId === this.dataset.characterId);
      return new DOMRect(0, index * height - viewport.scrollTop, 120, height);
    };
    viewport.scrollTop = 144;
    fireEvent.scroll(viewport);
    await act(async () => { useSidebarDisplayStore.setState({ preferredWidth: 300 }); });
    const row = section.querySelector<HTMLElement>('[data-character-id="' + anchorId + '"]')!;
    expect(row.getBoundingClientRect().top).toBe(-4);
    expect(useChatStore.getState().selectedCharacterId).toBe(ARIA);
  } finally {
    HTMLElement.prototype.getBoundingClientRect = originalRect;
    view.unmount();
    useSidebarDisplayStore.setState(original, true);
  }
});

it("retains character focus and the saved view across width and collapse changes", async () => {
  seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
  const { DesktopSidebarLayoutProvider } = await import("./rp-sidebar-layout.js");
  const { createSidebarDisplayStore, useSidebarDisplayStore } = await import("../../stores/sidebar-display-store.js");
  const original = useSidebarDisplayStore.getState();
  useSidebarDisplayStore.setState({ preferredWidth: 430, wideView: "tiles" });
  const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={430} rightOpen={false}><Sidebar /></DesktopSidebarLayoutProvider>);
  try {
    const tile = view.container.querySelector<HTMLElement>('[data-character-select="char-aria"]')!;
    tile.focus();
    await act(async () => { useSidebarDisplayStore.setState({ preferredWidth: 300 }); });
    expect(document.activeElement?.getAttribute("data-character-select")).toBe(ARIA);
    expect(document.activeElement).not.toBe(tile);
    await act(async () => { useSidebarDisplayStore.setState({ preferredWidth: 430 }); });
    expect(document.activeElement?.getAttribute("data-character-select")).toBe(ARIA);
    const section = [...view.container.querySelectorAll("section")].find((item) => item.textContent?.includes("sidebar_characters"))!;
    fireEvent.click(within(section).getByRole("radio", { name: "sidebar_view_list" }));
    expect(createSidebarDisplayStore().getState().wideView).toBe("list");
    await act(async () => { useNavigationStore.setState({ sidebarCollapsed: true }); });
    await act(async () => { useNavigationStore.setState({ sidebarCollapsed: false }); });
    expect(within(view.container).getByRole("radio", { name: "sidebar_view_list" }).getAttribute("aria-checked")).toBe("true");
  } finally {
    view.unmount();
    useSidebarDisplayStore.setState(original, true);
  }
});


it("opens a tile action without selecting the character", async () => {
  seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
  const { DesktopSidebarLayoutProvider } = await import("./rp-sidebar-layout.js");
  const { useSidebarDisplayStore } = await import("../../stores/sidebar-display-store.js");
  const original = useSidebarDisplayStore.getState();
  useSidebarDisplayStore.setState({ preferredWidth: 430, wideView: "tiles" });
  const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={430} rightOpen={false}><Sidebar /></DesktopSidebarLayoutProvider>);
  try {
    const card = view.container.querySelector('[data-character-id="char-bram"]')!;
    const trigger = within(card as HTMLElement).getByRole("button", { name: "sidebar_character_actions" });
    await act(async () => fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false }));
    await act(async () => fireEvent.click(within(document.body).getByRole("menuitem", { name: "sidebar_export" })));
    expect(CHARACTER_STUB.handleExportCharacter).toHaveBeenCalledWith(BRAM);
    expect(useChatStore.getState().selectedCharacterId).toBe(ARIA);
  } finally {
    view.unmount();
    useSidebarDisplayStore.setState(original, true);
  }
});

it("applies display preferences only to wide sidebar rows and tiles", async () => {
  seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
  const { DesktopSidebarLayoutProvider } = await import("./rp-sidebar-layout.js");
  const { useSidebarDisplayStore } = await import("../../stores/sidebar-display-store.js");
  const original = useSidebarDisplayStore.getState();
  useSidebarDisplayStore.setState({ preferredWidth: 430, wideView: "tiles", tileSize: "small", density: "roomy" });
  const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={430} rightOpen={false}><Sidebar /></DesktopSidebarLayoutProvider>);
  try {
    expect(view.getByRole("button", { name: "sidebar_display_options" })).toBeTruthy();
    const tile = view.container.querySelector('[data-character-id="char-aria"]')!;
    expect(tile.parentElement?.className).toContain("minmax(88px,1fr)");
    expect(tile.parentElement?.className).toContain("minmax(108px,1fr)");
    act(() => useSidebarDisplayStore.setState({ tileSize: "medium" }));
    expect(tile.parentElement?.className).toContain("minmax(104px,1fr)");
    expect(tile.parentElement?.className).toContain("minmax(128px,1fr)");
    act(() => useSidebarDisplayStore.setState({ tileSize: "large" }));
    expect(tile.parentElement?.className).toContain("minmax(152px,1fr)");
    expect(view.getByText("Moonlit Harbor").parentElement?.className).toContain("py-3");
    act(() => useSidebarDisplayStore.setState({ wideView: "list" }));
    expect(view.container.querySelector('[data-character-select="char-aria"]')?.className).toContain("py-3");
    act(() => useSidebarDisplayStore.setState({ preferredWidth: 300 }));
    expect(view.container.querySelector('[data-character-select="char-aria"]')?.className).not.toContain("py-3");
  } finally {
    view.unmount();
    useSidebarDisplayStore.setState(original, true);
  }
});

it("opens the library from compact, wide and tile controls without selecting until a card is picked", async () => {
  seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
  const { DesktopSidebarLayoutProvider } = await import("./rp-sidebar-layout.js");
  const { useSidebarDisplayStore } = await import("../../stores/sidebar-display-store.js");
  const original = useSidebarDisplayStore.getState();
  useSidebarDisplayStore.setState({ preferredWidth: 300, wideView: "tiles" });
  const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={300} rightOpen={false}><Sidebar /></DesktopSidebarLayoutProvider>);
  try {
    for (const [width, anchor] of [[300, "section"], [430, "section"], [430, "tile"]] as const) {
      act(() => useSidebarDisplayStore.setState({ preferredWidth: width }));
      const tile = view.container.querySelector<HTMLElement>('[data-character-id="char-bram"]');
      const trigger = anchor === "tile" && tile
        ? within(tile).getByRole("button", { name: "character_library" })
        : view.container.querySelector<HTMLButtonElement>("[data-library-launcher]")!;
      trigger.focus();
      await act(async () => fireEvent.click(trigger));
      expect(useChatStore.getState().selectedCharacterId).toBe(ARIA);
      expect(CHAT_STUB.handleSwitchChat).not.toHaveBeenCalled();
      const dialog = within(document.body).getByRole("dialog", { name: "character_library" });
      if (anchor === "tile") expect(document.activeElement?.getAttribute("aria-label")).toBe("Bram");
      await act(async () => fireEvent.keyDown(dialog, { key: "Escape" }));
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    }
    await act(async () => fireEvent.click(view.container.querySelector<HTMLButtonElement>("[data-library-launcher]")!));
    const dialog = within(document.body).getByRole("dialog", { name: "character_library" });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Bram" })));
    expect(useChatStore.getState().selectedCharacterId).toBe(BRAM);
    expect(CHAT_STUB.handleSwitchChat).toHaveBeenCalledWith("chat-b1");
    await waitFor(() => expect(document.activeElement).toBe(view.container.querySelector("[data-library-launcher]")));
    CHAT_STUB.handleSwitchChat.mockClear();
    const tile = view.container.querySelector<HTMLElement>('[data-character-id="char-bram"]')!;
    await act(async () => fireEvent.click(within(tile).getByRole("button", { name: "character_library" })));
    act(() => useSidebarDisplayStore.setState({ wideView: "list" }));
    await act(async () => fireEvent.keyDown(within(document.body).getByRole("dialog", { name: "character_library" }), { key: "Escape" }));
    await waitFor(() => expect(document.activeElement).toBe(view.container.querySelector("[data-library-launcher]")));
    await act(async () => fireEvent.click(view.container.querySelector<HTMLButtonElement>("[data-library-launcher]")!));
    await act(async () => fireEvent.click(within(within(document.body).getByRole("dialog", { name: "character_library" })).getByRole("button", { name: "Cora" })));
    expect(useChatStore.getState().selectedCharacterId).toBe(CORA);
    expect(CHAT_STUB.handleSwitchChat).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    useSidebarDisplayStore.setState(original, true);
  }
});

it("opts into wide RP previews and clears them when the panel narrows", async () => {
  seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
  const { DesktopSidebarLayoutProvider } = await import("./rp-sidebar-layout.js");
  const { useSidebarDisplayStore } = await import("../../stores/sidebar-display-store.js");
  const originalPreferences = useSidebarDisplayStore.getState();
  const originalFetch = globalThis.fetch;
  const requests: string[][] = [];
  globalThis.fetch = testFetch(async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as { chatIds: string[]; characterId: string };
    requests.push(request.chatIds);
    expect(request.characterId).toBe(ARIA);
    return Response.json({ previews: [{ chatId: "chat-a1", branchId: "branch", messageId: "message", text: `Excerpt ${requests.length}` }] });
  });
  useSidebarDisplayStore.setState({ preferredWidth: 430, previewsVisible: false });
  const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={430} rightOpen={false}><Sidebar /></DesktopSidebarLayoutProvider>);
  try {
    expect(requests).toEqual([]);
    const toggle = view.getByRole("button", { name: "sidebar_chat_previews" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(view.getByText("Excerpt 1")).toBeTruthy());
    expect(requests).toEqual([["chat-a1", "chat-a2"]]);
    act(() => useSnapshotStore.getState().invalidateChatPreview("chat-a1"));
    await waitFor(() => expect(view.getByText("Excerpt 2")).toBeTruthy());
    fireEvent.click(view.getByText("Excerpt 2"));
    expect(CHAT_STUB.handleSwitchChat).toHaveBeenCalledWith("chat-a1");
    act(() => useSidebarDisplayStore.setState({ preferredWidth: 300 }));
    expect(view.queryByText("Excerpt 2")).toBeNull();
    expect(view.queryByRole("button", { name: "sidebar_chat_previews" })).toBeNull();
    expect(requests.length).toBe(2);
    act(() => useSidebarDisplayStore.setState({ preferredWidth: 430 }));
    await waitFor(() => expect(view.getByText("Excerpt 3")).toBeTruthy());
    const restoredToggle = view.getByRole("button", { name: "sidebar_chat_previews" });
    expect(restoredToggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(restoredToggle);
    expect(restoredToggle.getAttribute("aria-pressed")).toBe("false");
    expect(view.queryByText("Excerpt 3")).toBeNull();
    expect(requests.length).toBe(3);
  } finally {
    view.unmount();
    globalThis.fetch = originalFetch;
    useSidebarDisplayStore.setState(originalPreferences, true);
  }
});

it("places wide chat actions before the chat rows and search immediately after the heading", async () => {
  seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
  const { DesktopSidebarLayoutProvider } = await import("./rp-sidebar-layout.js");
  const { useSidebarDisplayStore } = await import("../../stores/sidebar-display-store.js");
  const original = useSidebarDisplayStore.getState();
  useSidebarDisplayStore.setState({ preferredWidth: 430 });
  const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={430} rightOpen={false}><Sidebar /></DesktopSidebarLayoutProvider>);
  try {
    const section = [...view.container.querySelectorAll("section")].find((item) => item.textContent?.includes("sidebar_chats"))!;
    const search = within(section).getByRole("button", { name: "search_name_placeholder" });
    const preview = within(section).getByRole("button", { name: "sidebar_chat_previews" });
    const rows = section.querySelector("[data-scroll-viewport]")!;
    expect(search.nextElementSibling, "preview control is in the toolbar directly after search").toBe(preview);
    expect(preview.compareDocumentPosition(rows) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(view.queryByRole("switch", { name: "sidebar_chat_previews" }), "no duplicate footer switch").toBeNull();
    fireEvent.click(search);
    expect(within(section).getByPlaceholderText("search_name_placeholder")).toBeTruthy();
    expect(getComputedStyle(section).gridTemplateAreas).toContain('"title tools"');
  } finally {
    view.unmount();
    useSidebarDisplayStore.setState(original, true);
  }
});

it("keeps character and chat scroll positions independent in managed desktop", async () => {
  seedNoActiveChat({ collapsed: false, selectedCharacterId: ARIA });
  const { DesktopSidebarLayoutProvider } = await import("./rp-sidebar-layout.js");
  const { useSidebarDisplayStore } = await import("../../stores/sidebar-display-store.js");
  const original = useSidebarDisplayStore.getState();
  useSidebarDisplayStore.setState({ preferredWidth: 430 });
  const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={430} rightOpen={false}><Sidebar /></DesktopSidebarLayoutProvider>);
  try {
    const sections = [...view.container.querySelectorAll("section")];
    const characters = sections.find((section) => section.textContent?.includes("sidebar_characters"))!;
    const chats = sections.find((section) => section.textContent?.includes("sidebar_chats"))!;
    const characterViewport = characters.querySelector<HTMLElement>("[data-scroll-viewport]")!;
    const chatViewport = chats.querySelector<HTMLElement>("[data-scroll-viewport]")!;
    expect(characterViewport).not.toBe(chatViewport);
    expect(characters.parentElement).toBe(chats.parentElement);
    expect(characters.parentElement?.closest("[data-scroll-viewport]")).toBeNull();
    chatViewport.scrollTop = 13;
    characterViewport.scrollTop = 35;
    fireEvent.scroll(characterViewport);
    expect(chatViewport.scrollTop).toBe(13);
    expect(within(chats).getByRole("button", { name: "sidebar_new_chat_active_char" })).toBeTruthy();
    expect(within(chats).getByText("Moonlit Harbor")).toBeTruthy();
  } finally {
    view.unmount();
    useSidebarDisplayStore.setState(original, true);
  }
});
