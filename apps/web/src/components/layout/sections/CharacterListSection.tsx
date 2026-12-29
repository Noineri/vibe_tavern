/**
 * CharacterListSection — the expanded character list (title + sort/search/
 * import/create toolbar + tag-search panel + the character rows with their
 * export/duplicate/delete context menu). Shared by the RP `Sidebar` and
 * `CoauthorSidebar` (E3, post-SF-4 dedup). Structurally identical JSX between
 * the two; the only divergence is that the RP sidebar additionally closes the
 * chat/branch menus when a character menu opens (passed via the optional
 * `onCloseOtherMenus` callback — absent in coauthor, which has no chat/branch
 * menus).
 *
 * Local UI state (search toggle, query, selected tags, the char menu open/pos/
 * ref) is owned by the parent and passed in — both sidebars declare it
 * identically. A future `useCharacterSectionState` hook could consolidate it;
 * for now the JSX extraction is the priority (it removes ~115 lines × 2).
 */
import { initials } from "../app-shell-helpers.js";
import { formatRelativeTime, tabAvatarSrc } from "../sidebar-utils.js";
import type { SidebarCharacter } from "../hooks/use-sidebar-characters.js";
import { SidebarCharacterActions } from "./sidebar-character-actions.js";
import { cn } from "../../../lib/cn.js";
import { ListSectionHeader } from "./ListSectionHeader.js";
import { useModalStore } from "../../../stores/index.js";
import type { ListSortMode } from "../../../stores/navigation-store.js";
import type { CharacterControllerActions } from "../../../hooks/use-character-controller.js";
import type { ConfirmDestroyDialog } from "../../../stores/character-store.js";
import type { CharacterTab } from "../app-shell-types.js";
import type { TFn } from "./section-types.js";
import { CharacterActivityBadge } from "./character-activity-badge.js";
import { ScrollArea } from "../../shared/scroll-area.js";
import { SidebarSectionFrame } from "./sidebar-section-frame.js";

export function CharacterListSection({
  t,
  characterSortMode,
  setCharacterSortMode,
  charSearchOpen,
  setCharSearchOpen,
  charQuery,
  setCharQuery,
  charSelectedTags,
  setCharSelectedTags,
  charTagPool,
  characterTabs,
  visibleCharacterTabs,
  isCharacterTabActive,
  onSelectCharacter,
  onImportCharacter,
  character,
  setConfirmDestroy,
  charMenuId,
  setCharMenuId,
  onCloseOtherMenus,
  framedWide,
}: {
  t: TFn;
  characterSortMode: ListSortMode;
  setCharacterSortMode: (v: ListSortMode) => void;
  charSearchOpen: boolean;
  setCharSearchOpen: (updater: (v: boolean) => boolean) => void;
  charQuery: string;
  setCharQuery: (v: string) => void;
  charSelectedTags: string[];
  setCharSelectedTags: (v: string[]) => void;
  charTagPool: readonly string[];
  characterTabs: readonly CharacterTab[];
  visibleCharacterTabs: readonly SidebarCharacter[];
  isCharacterTabActive: (tab: { id: string; chatId?: string | null }) => boolean;
  onSelectCharacter: (tab: CharacterTab) => void;
  onImportCharacter: () => void;
  character: CharacterControllerActions;
  setConfirmDestroy: (dialog: ConfirmDestroyDialog | null) => void;
  charMenuId: string | null;
  setCharMenuId: (v: string | null) => void;
  onCloseOtherMenus?: () => void;
  framedWide?: boolean;
}) {
  const header = (
      <ListSectionHeader
        framedWide={framedWide}
        total={characterTabs.length}
        titleKey="sidebar_characters"
        sortMode={characterSortMode}
        onSortChange={setCharacterSortMode}
        searchOpen={charSearchOpen}
        onToggleSearch={() => setCharSearchOpen((v) => !v)}
        searchQuery={charQuery}
        onSearchQueryChange={setCharQuery}
        importTooltipKey="sidebar_import_character"
        onImport={onImportCharacter}
        createTooltipKey="sidebar_create_character"
        onCreate={() => useModalStore.getState().setCreateCharacterModalOpen(true)}
        selectedTags={charSelectedTags}
        onSelectedTagsChange={setCharSelectedTags}
        availableTags={charTagPool}
      />
  );
  const rows = (
      <>{characterTabs.length === 0 ? (
        <div className="px-[14px] py-5 text-center text-[calc(var(--ui-fs)-2px)] leading-relaxed text-t3">
          {t("sidebar_no_characters")}
        </div>
      ) : visibleCharacterTabs.length === 0 ? (
        <div className="px-[14px] py-5 text-center text-[calc(var(--ui-fs)-2px)] leading-relaxed text-t3">
          {t("search_no_results")}
        </div>
      ) : (
        visibleCharacterTabs.map((tab) => {
          const isActive = isCharacterTabActive(tab);
          const menuOpen = charMenuId === tab.id;
          return (
            <div
              key={tab.id}
              className={cn(
                'group relative mx-1 flex cursor-pointer items-center gap-[9px] rounded px-2.5 py-1.5 text-[calc(var(--ui-fs)-1px)] transition-colors duration-100',
                isActive ? 'bg-accent-dim text-accent-t hover:bg-accent-dim hover:text-accent-t' : 'text-t2 hover:bg-s2 hover:text-t1'
              )}
              style={{ zIndex: menuOpen ? 100 : 1 }}
              onClick={() => onSelectCharacter(tab)}
            >
              <span className="relative h-8 w-8 shrink-0">
                <span className={cn(
                  'flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full font-ui text-[calc(var(--ui-fs)-2px)] not-italic avatar-fallback initials crop-framing',
                  isActive ? 'bg-accent text-on-accent' : 'bg-s3 text-t2'
                )}>{tabAvatarSrc(tab) ? <img src={tabAvatarSrc(tab)!} alt={tab.name} className="h-full w-full object-cover" /> : initials(tab.name)}</span>
                <CharacterActivityBadge characterId={tab.id} />
              </span>
              {framedWide ? (
                <span className="min-w-0 flex-1">
                  <span className="block overflow-hidden text-ellipsis whitespace-nowrap">{tab.name}</span>
                  <span className="block text-[calc(var(--ui-fs)-3px)] text-t3">
                    {tab.chatSummary.count === 0 ? t("rail_no_chats") : t("chat_count", { count: tab.chatSummary.count })}
                    {formatRelativeTime(tab.chatSummary.newestUpdatedAt) && ` · ${formatRelativeTime(tab.chatSummary.newestUpdatedAt)}`}
                  </span>
                </span>
              ) : (
                <span className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap">{tab.name}</span>
              )}

              <SidebarCharacterActions
                t={t}
                characterId={tab.id}
                characterName={tab.name}
                character={character}
                setConfirmDestroy={setConfirmDestroy}
                menuOpen={menuOpen}
                setCharMenuId={setCharMenuId}
                onCloseOtherMenus={onCloseOtherMenus}
              />
            </div>
          );
        })
      )}</>
  );
  if (framedWide !== undefined) {
    return <SidebarSectionFrame wide={framedWide} className="flex-[2_1_0%] border-b border-border" header={header}>{rows}</SidebarSectionFrame>;
  }
  return <ScrollArea render={<section />} scrollbarSize="thin" className="max-h-[50%] border-b border-border" contentClassName="pb-1.5">{header}{rows}</ScrollArea>;
}
