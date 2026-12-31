import { useSidebarChatPreviews } from "./hooks/use-sidebar-chat-previews.js";
import { useSidebarDisplayStore } from "../../stores/sidebar-display-store.js";
import { useEffect, useMemo, useRef, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useActivePersonaDisplay } from "./hooks/use-active-persona-display.js";
import { useSidebarChats } from "./hooks/use-sidebar-chats.js";
import { useSidebarCharacters } from "./hooks/use-sidebar-characters.js";
import { SidebarHeader } from "./sections/SidebarHeader.js";
import { SidebarImportModals } from "./sections/SidebarImportModals.js";
import { CollapsedCharacterStrip } from "./sections/CollapsedCharacterStrip.js";
import { CharacterListSection } from "./sections/CharacterListSection.js";
import { SidebarFlyout } from "./sections/SidebarFlyout.js";
import { BuildCharacterSwitcher } from "./sections/BuildCharacterSwitcher.js";
import { SidebarFooter, type FooterLauncherItem } from "./sections/SidebarFooter.js";
import { SidebarBranchRename } from "./sections/SidebarBranchRename.js";
import { RichChatRow } from "./sections/RichChatRow.js";
import { ChatListSection } from "./sections/ChatListSection.js";
import { Icons } from "../shared/icons.js";

import { cn } from "../../lib/cn.js";
import { resolveEntityAvatarUrl } from "../../lib/avatar.js";
import { useT } from "../../i18n/context.js";
import { useChatController } from "../../hooks/use-chat-controller.js";
import { useCharacterController } from "../../hooks/use-character-controller.js";
import { useBootstrapStore } from "../../stores/api-actions/bootstrap-actions.js";
import { useChatMeta } from "../../stores/chat-selectors.js";
import { useChatList } from "../../stores/snapshot-store.js";
import { useNavigationStore, useChatStore, useCharacterStore, useModalStore } from "../../stores/index.js";
import { ListSectionHeader } from "./sections/ListSectionHeader.js";
import { CustomTooltip } from "../shared/Tooltip.js";
import { OverflowTooltip } from "../shared/OverflowTooltip.js";
import { useBuildPanels } from "../../hooks/use-build-panels.js";
import { ScrollArea } from "../shared/scroll-area.js";
import { ResizableSidePane } from "../shared/resizable-side-pane.js";
import { SIDEBAR_MIN_WIDTH, SIDEBAR_WIDE_THRESHOLD } from "../../lib/desktop-sidebar-geometry.js";
import { useDesktopSidebarLayout } from "./rp-sidebar-layout.js";
import { CharacterLibraryDialog } from "../modals/character-library-dialog.js";
import type { CharacterTab } from "./app-shell-types.js";

export function Sidebar() {
  const { t, tDynamic } = useT();

  // --- Sub-hooks ---
  const chat = useChatController();
  const character = useCharacterController();

  // --- Store subscriptions ---
  const manualCollapsed = useNavigationStore((s) => s.sidebarCollapsed);
  const layout = useDesktopSidebarLayout();
  const sidebarCollapsed = layout?.collapsed ?? manualCollapsed;
  const previewsVisible = useSidebarDisplayStore((state) => state.previewsVisible);
  const setPreviewsVisible = useSidebarDisplayStore((state) => state.setPreviewsVisible);
  const sidebarDensity = useSidebarDisplayStore((state) => state.density);
  const framedWide = layout ? layout.left.width >= SIDEBAR_WIDE_THRESHOLD : undefined;
  const mode = useNavigationStore((s) => s.mode);
  const buildTab = useCharacterStore((s) => s.buildTab);
  const setBuildTab = useCharacterStore((s) => s.setBuildTab);
  const activeChatId = useChatStore((s) => s.activeChatId);
  const selectedCharacterId = useChatStore((s) => s.selectedCharacterId);
  const chatMeta = useChatMeta();
  const snapshot = chatMeta;
  const buildPanelItems = useBuildPanels();

  // --- Derived from bootstrap ---
  const allCharacters = useBootstrapStore((s) => s.data)?.allCharacters ?? snapshot?.allCharacters ?? [];

  // --- Derived from stores ---
  // The chat list is the sidebar list, independent of any active chat. NOT
  // `snapshot?.chats`: `useChatMeta()` is null without an active chat (the sidebar
  // renders then, e.g. after the current chat is deleted), which would blank the
  // chats section, the collapsed-mode flyout and the characters' recency sort.
  const allChats = useChatList();
  const activeChatCharacterId = snapshot?.activeChat?.characterId;
  const currentCharacterId = selectedCharacterId ?? activeChatCharacterId;
  const isCharacterTabActive = (tab: { id: string; chatId?: string | null }): boolean => {
    if (selectedCharacterId) return tab.id === selectedCharacterId;
    return tab.id === activeChatCharacterId || tab.chatId === activeChatId;
  };

  const branches = snapshot?.branches ?? [];
  const activeBranchId = snapshot?.activeBranch?.id ?? null;
  const persona = useActivePersonaDisplay();
  const activeCharAvatarSrc = snapshot?.character
    ? resolveEntityAvatarUrl({ kind: "characters", id: snapshot.character.id, avatarExt: snapshot.character.avatarExt, avatarAssetId: snapshot.character.avatarAssetId, updatedAt: snapshot.character.updatedAt })
    : null;

  // --- Character list: sort + search state ---
  const characterSortMode = useNavigationStore((s) => s.characterSortMode);
  const setCharacterSortMode = useNavigationStore((s) => s.setCharacterSortMode);
  const [charQuery, setCharQuery] = useState("");
  const [charSelectedTags, setCharSelectedTags] = useState<string[]>([]);
  const [charSearchOpen, setCharSearchOpen] = useState(false);

  const { characterTabs, charTagPool, visibleCharacterTabs } = useSidebarCharacters({
    allCharacters,
    allChats,
    query: charQuery,
    selectedTags: charSelectedTags,
  });

  // --- Chat list: sort + search state ---
  const chatSortMode = useNavigationStore((s) => s.chatSortMode);
  const setChatSortMode = useNavigationStore((s) => s.setChatSortMode);
  const [chatListQuery, setChatListQuery] = useState("");
  const [chatSearchOpen, setChatSearchOpen] = useState(false);

  const { chats, sectionChats } = useSidebarChats({
    allChats,
    characterId: currentCharacterId ?? null,
    query: chatListQuery,
  });

  const canShowChatPreviews = mode === "play" && !sidebarCollapsed && framedWide === true;
  const previews = useSidebarChatPreviews({
    enabled: canShowChatPreviews && previewsVisible,
    chatIds: sectionChats.filter((chatItem) => chatItem.mode !== "coauthor").map((chatItem) => chatItem.id),
    characterId: currentCharacterId,
  });

  // --- Store actions ---
  const setSidebarCollapsed = useNavigationStore((s) => s.setSidebarCollapsed);
  const setConfirmDestroy = useCharacterStore((s) => s.setConfirmDestroy);

  // --- Local UI state ---
  const [charMenuId, setCharMenuId] = useState<string | null>(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryCharacterId, setLibraryCharacterId] = useState<string | null>(null);
  const libraryTrigger = useRef<HTMLButtonElement | null>(null);
  const [importModal, setImportModal] = useState<"character" | "chat" | null>(null);
  const [charSwitcherOpen, setCharSwitcherOpen] = useState(false);
  const [flyoutCharId, setFlyoutCharId] = useState<string | null>(null);
  const [chatQuery, setChatQuery] = useState("");
  const flyoutAvatarRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [flyoutAvatarPos, setFlyoutAvatarPos] = useState<{ top: number; bottom: number } | null>(null);

  const flyoutChats = useMemo(
    () => flyoutCharId ? allChats.filter(c => c.characterId === flyoutCharId && c.mode !== "coauthor") : [],
    [allChats, flyoutCharId],
  );

  useEffect(() => { if (!flyoutCharId) setChatQuery(""); }, [flyoutCharId]);

  const rpFooterItems: FooterLauncherItem[] = [
    { key: "prompt-manager", label: t("sidebar_prompt_manager"), onClick: () => useModalStore.getState().setIsPromptManagerOpen(true), icon: <Icons.Terminal /> },
    { key: "persona", label: persona.name, onClick: () => useModalStore.getState().setIsPersonaModalOpen(true), avatar: { src: persona.avatarSrc, fallback: persona.fallback }, expandedSuffix: t("sidebar_your_persona") },
  ];

  const selectCharacter = (tab: CharacterTab) => {
    useChatStore.getState().setSelectedCharacterId(tab.id);
    if (tab.chatId) { void chat.handleSwitchChat(tab.chatId); }
  };

  return (
    <SidebarFrame layout={layout} sidebarCollapsed={sidebarCollapsed}>
        <SidebarHeader sidebarCollapsed={sidebarCollapsed} setSidebarCollapsed={setSidebarCollapsed} expansionUnavailable={layout?.forcedStrip} t={t} />

        {sidebarCollapsed && mode === 'play' && (
          <div className="flex min-h-0 flex-1 flex-col items-center">
            <CollapsedCharacterStrip
              characterTabs={characterTabs}
              activeChatCharacterId={activeChatCharacterId}
              activeChatId={activeChatId}
              flyoutCharId={flyoutCharId}
              flyoutAvatarRefs={flyoutAvatarRefs}
              setFlyoutAvatarPos={setFlyoutAvatarPos}
              setFlyoutCharId={setFlyoutCharId}
            />

            <div className="h-px w-8 shrink-0 bg-border" />

            <div className="flex shrink-0 flex-col items-center gap-1 py-2">
              <SidebarFooter collapsed items={rpFooterItems} />
            </div>
          </div>
        )}

        <SidebarFlyout
          flyoutCharId={flyoutCharId}
          sidebarCollapsed={sidebarCollapsed}
          characterTabs={characterTabs}
          flyoutChats={flyoutChats}
          chatQuery={chatQuery}
          setChatQuery={setChatQuery}
          activeChatId={activeChatId}
          chat={chat}
          character={character}
          setConfirmDestroy={setConfirmDestroy}
          branches={branches}
          activeBranchId={activeBranchId}
          setFlyoutCharId={setFlyoutCharId}
          flyoutAvatarPos={flyoutAvatarPos}
          t={t}
        />
        {sidebarCollapsed && mode === 'build' && (
          <ScrollArea scrollbarSize="thin" className="w-full flex-1" contentClassName="flex min-h-full flex-col items-center gap-1 py-2">
            <BuildCharacterSwitcher
              variant="collapsed"
              open={charSwitcherOpen}
              onOpenChange={setCharSwitcherOpen}
              characterTabs={characterTabs}
              activeCharacterId={snapshot?.character?.id ?? null}
              activeCharacterName={snapshot?.character?.name ?? null}
              activeAvatarSrc={activeCharAvatarSrc}
              onPick={(tab) => {
                if (tab.chatId) { void chat.handleSwitchChat(tab.chatId); }
                else { void character.handleCreateChat(tab.id); }
                setCharSwitcherOpen(false);
              }}
              t={t}
            />

            <div className="my-1 h-px w-8 shrink-0 bg-border" />

            {buildPanelItems.map((item) => (
              <CustomTooltip key={item.id} content={tDynamic(item.labelKey)} side="right">
                <div
                  className={cn(
                    'flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center transition-all duration-150',
                    buildTab === item.id 
                      ? 'rounded-xl bg-accent-dim text-accent-t'
                      : 'rounded-full hover:rounded-xl hover:bg-s2'
                  )}
                  onClick={() => setBuildTab(item.id)}
                >
                  {item.icon}
                </div>
              </CustomTooltip>
            ))}

            <div className="mt-auto flex shrink-0 flex-col items-center gap-1">
              <SidebarFooter collapsed items={rpFooterItems} />
            </div>
          </ScrollArea>
        )}

        {!sidebarCollapsed && mode === 'play' && (
          <>
          <SidebarSectionsViewport>
            <CharacterListSection
              framedWide={framedWide}
              t={t}
              characterSortMode={characterSortMode}
              setCharacterSortMode={setCharacterSortMode}
              charSearchOpen={charSearchOpen}
              setCharSearchOpen={setCharSearchOpen}
              charQuery={charQuery}
              setCharQuery={setCharQuery}
              charSelectedTags={charSelectedTags}
              setCharSelectedTags={setCharSelectedTags}
              charTagPool={charTagPool}
              characterTabs={characterTabs}
              visibleCharacterTabs={visibleCharacterTabs}
              isCharacterTabActive={isCharacterTabActive}
              onSelectCharacter={selectCharacter}
              onOpenLibrary={(trigger, characterId) => {
                libraryTrigger.current = trigger;
                setLibraryCharacterId(characterId ?? null);
                setLibraryOpen(true);
              }}
              onImportCharacter={() => setImportModal("character")}
              character={character}
              setConfirmDestroy={setConfirmDestroy}
              charMenuId={charMenuId}
              setCharMenuId={setCharMenuId}
            />

            <ChatListSection
              framedWide={framedWide}
              toolsInHeader
              sectionClassName={framedWide === undefined ? "flex-1 border-b-0" : "flex-[1_1_0%] border-b-0"}
              header={
                <ListSectionHeader
                  titleKey="sidebar_chats"
                  framedWide={framedWide}
                  total={chats.filter((chatItem) => chatItem.mode !== "coauthor").length}
                  sortMode={chatSortMode}
                  onSortChange={setChatSortMode}
                  searchOpen={chatSearchOpen}
                  onToggleSearch={() => setChatSearchOpen((v) => !v)}
                  searchQuery={chatListQuery}
                  onSearchQueryChange={setChatListQuery}
                  afterSearchAction={canShowChatPreviews && (
                    <CustomTooltip content={t("sidebar_chat_previews")}>
                      <button
                        type="button"
                        aria-label={t("sidebar_chat_previews")}
                        aria-pressed={previewsVisible}
                        className={cn("iBtn size-5", previewsVisible && "bg-accent-dim ring-1 ring-inset ring-accent")}
                        onClick={() => setPreviewsVisible(!previewsVisible)}
                      >
                        {previewsVisible ? <Icons.Eye /> : <Icons.EyeOff />}
                      </button>
                    </CustomTooltip>
                  )}
                  importTooltipKey="sidebar_import_chat"
                  onImport={() => setImportModal("chat")}
                  createTooltipKey="sidebar_new_chat_active_char"
                  onCreate={() => { void character.handleCreateChat(currentCharacterId ?? undefined); }}
                />
              }
              chats={chats}
              sectionChats={sectionChats}
              activeChatId={activeChatId}
              emptyAllKey="sidebar_send_a_message"
              emptyFilteredKey="search_no_results"
              renderRow={(chatItem, isActive) => (
                <RichChatRow
                  key={chatItem.id}
                  roomy={framedWide === true && sidebarDensity === "roomy"}
                  preview={previews[chatItem.id]?.text}
                  chatItem={chatItem}
                  isActive={isActive}
                  branches={branches}
                  activeBranchId={activeBranchId}
                  chat={chat}
                  character={character}
                  setConfirmDestroy={setConfirmDestroy}
                />
              )}
            />
            </SidebarSectionsViewport>

            <SidebarFooter items={rpFooterItems} />
          </>
        )}

        {!sidebarCollapsed && mode === 'build' && (
          <>
            {/* Character switcher */}
            <div className="shrink-0 border-b border-border" style={{ padding: '10px 12px' }}>
              <BuildCharacterSwitcher
                variant="expanded"
                open={charSwitcherOpen}
                onOpenChange={setCharSwitcherOpen}
                characterTabs={characterTabs}
                activeCharacterId={snapshot?.character?.id ?? null}
                activeCharacterName={snapshot?.character?.name ?? null}
                activeAvatarSrc={activeCharAvatarSrc}
                onPick={(tab) => {
                  if (tab.chatId) { void chat.handleSwitchChat(tab.chatId); }
                  else { void character.handleCreateChat(tab.id); }
                  setCharSwitcherOpen(false);
                }}
                t={t}
              />
            </div>

            {/* Build sections navigation */}
            <ScrollArea scrollbarSize="thin" className="flex-1" contentClassName="py-1">
              <div className="font-ui text-[calc(var(--ui-fs)-5px)] font-medium uppercase tracking-[0.08em] text-t3" style={{ padding: '9px 15px 7px' }}>{t('sidebar_build_editor')}</div>
              {buildPanelItems.map((item) => (
                <div
                  key={item.id}
                  className={cn(
                    'mx-1 flex cursor-pointer items-center gap-2.5 rounded px-3.5 py-2 font-ui text-[calc(var(--ui-fs)-1px)] transition-all',
                    buildTab === item.id 
                      ? 'bg-accent-dim text-accent-t'
                      : 'text-t2 hover:bg-s2 hover:text-t1'
                  )}
                  onClick={() => setBuildTab(item.id)}
                >
                  {item.icon}
                  <span>{tDynamic(item.labelKey)}</span>
                </div>
              ))}
            </ScrollArea>

            <SidebarFooter items={rpFooterItems} />
          </>
        )}
        <SidebarImportModals importModal={importModal} setImportModal={setImportModal} character={character} activeChatId={activeChatId} />
        <CharacterLibraryDialog open={libraryOpen} touch={false} characters={allCharacters} chats={allChats} initialCharacterId={libraryCharacterId}
          onClose={() => setLibraryOpen(false)} onSelect={(tab) => { selectCharacter(tab); setLibraryOpen(false); }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const target = libraryTrigger.current?.isConnected ? libraryTrigger.current : document.querySelector<HTMLButtonElement>("[data-library-launcher]");
            target?.focus();
          }} />
      </SidebarFrame>
  );
}

function SidebarFrame({ children, layout, sidebarCollapsed }: {
  children: React.ReactNode;
  layout: ReturnType<typeof useDesktopSidebarLayout>;
  sidebarCollapsed: boolean;
}) {
  if (!layout) return <div className={cn(
    sidebarCollapsed ? 'w-[54px] min-w-[54px]' : 'w-[var(--sw)] min-w-[var(--sw)]',
    'shrink-0 overflow-hidden border-r border-border bg-surface flex flex-col backdrop-blur-md transition-all duration-[180ms] ease-out',
  )}>{children}</div>;
  return <ResizableSidePane open defaultWidth={SIDEBAR_MIN_WIDTH} minWidth={SIDEBAR_MIN_WIDTH} resizeEdge="right"
    managedWidth={layout.left} panelTestId="rp-sidebar-panel" resizeHandleTestId="rp-sidebar-resize" outsetResizeHitArea
    className="z-10 border-r border-border bg-surface backdrop-blur-md">
    {children}
  </ResizableSidePane>;
}

function SidebarSectionsViewport({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>;
}
