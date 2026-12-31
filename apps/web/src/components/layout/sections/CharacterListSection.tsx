import { useT } from "../../../i18n/context.js";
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
import { Component, createRef, useLayoutEffect, useRef, type ReactNode } from "react";
import { SidebarCharacterDisplayControls } from "./sidebar-character-display-controls.js";
import { SegmentedControl } from "../../shared/SegmentedControl.js";
import { useSidebarDisplayStore } from "../../../stores/sidebar-display-store.js";
import { SidebarCharacterTiles } from "./sidebar-character-tiles.js";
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

interface CharacterRowsProps {
  layout: string;
  children: ReactNode;
}

interface CharacterAnchor {
  id: string;
  offset: number;
}

// Read the old geometry before React replaces the grid. A layout effect alone
// sees only the new rows, and by then the browser may have clamped scrollTop.
class CharacterRows extends Component<CharacterRowsProps> {
  private readonly root = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(previous: CharacterRowsProps): CharacterAnchor | null {
    if (previous.layout === this.props.layout) return null;
    const root = this.root.current;
    const viewport = root?.closest<HTMLElement>("[data-scroll-viewport]");
    if (!root || !viewport || !viewport.scrollTop) return null;
    const bounds = viewport.getBoundingClientRect();
    for (const card of root.querySelectorAll<HTMLElement>("[data-character-id]")) {
      const rect = card.getBoundingClientRect();
      if (rect.bottom > bounds.top && rect.top < bounds.bottom && card.dataset.characterId) {
        return { id: card.dataset.characterId, offset: rect.top - bounds.top };
      }
    }
    return null;
  }

  componentDidUpdate(_previous: CharacterRowsProps, _state: unknown, anchor: CharacterAnchor | null): void {
    if (!anchor) return;
    const root = this.root.current;
    const viewport = root?.closest<HTMLElement>("[data-scroll-viewport]");
    const row = Array.from(root?.querySelectorAll<HTMLElement>("[data-character-id]") ?? [])
      .find((element) => element.dataset.characterId === anchor.id);
    if (!row || !viewport) return;
    viewport.scrollTop += row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.offset;
  }

  render(): ReactNode {
    return <div ref={this.root}>{this.props.children}</div>;
  }
}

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
  onOpenLibrary,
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
  onOpenLibrary?: (trigger: HTMLButtonElement, characterId?: string) => void;
}) {
  const { locale } = useT();
  const wideView = useSidebarDisplayStore((state) => state.wideView);
  const density = useSidebarDisplayStore((state) => state.density);
  const setWideView = useSidebarDisplayStore((state) => state.setWideView);
  const tileSize = useSidebarDisplayStore((state) => state.tileSize);
  const renderer = framedWide && wideView === "tiles" ? "tiles" : "list";
  const sectionRef = useRef<HTMLDivElement>(null);
  const focusedCharacterId = useRef<string | null>(null);
  const previousRenderer = useRef(renderer);
  useLayoutEffect(() => {
    if (previousRenderer.current !== renderer && focusedCharacterId.current && document.activeElement === document.body) {
      const target = Array.from(sectionRef.current?.querySelectorAll<HTMLElement>("[data-character-select]") ?? [])
        .find((element) => element.dataset.characterSelect === focusedCharacterId.current);
      target?.focus();
    }
    previousRenderer.current = renderer;
  }, [renderer]);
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
        onOpenLibrary={onOpenLibrary}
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
      ) : renderer === "tiles" ? (
        <SidebarCharacterTiles tabs={visibleCharacterTabs} isActive={isCharacterTabActive} onSelect={onSelectCharacter}
          t={t} character={character} setConfirmDestroy={setConfirmDestroy} charMenuId={charMenuId}
          setCharMenuId={setCharMenuId} onCloseOtherMenus={onCloseOtherMenus} onOpenLibrary={onOpenLibrary} />
      ) : (
        visibleCharacterTabs.map((tab) => {
          const isActive = isCharacterTabActive(tab);
          const when = framedWide ? formatRelativeTime(tab.chatSummary.newestUpdatedAt, locale) : "";
          const menuOpen = charMenuId === tab.id;
          return (
            <div
              key={tab.id}
              data-character-id={tab.id}
              className={cn(
                'group relative mx-1 rounded text-[calc(var(--ui-fs)-1px)] transition-colors duration-100',
                isActive ? 'bg-accent-dim text-accent-t hover:bg-accent-dim hover:text-accent-t' : 'text-t2 hover:bg-s2 hover:text-t1'
              )}
              style={{ zIndex: menuOpen ? 100 : 1 }}
            >
              <button type="button" data-character-select={tab.id} aria-pressed={isActive}
                onClick={() => onSelectCharacter(tab)}
                className={cn("flex w-full cursor-pointer items-center gap-[9px] rounded px-2.5 [@media(pointer:coarse)]:pr-14 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent", framedWide && density === "roomy" ? "py-3" : "py-1.5")}>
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
                    {when && ` · ${when}`}
                  </span>
                </span>
              ) : (
                <span className="flex-1 overflow-hidden text-ellipsis whitespace-nowrap">{tab.name}</span>
              )}

              </button>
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
    return <SidebarSectionFrame wide={framedWide} toolsInHeader className="max-h-[50%] flex-[0_1_auto] border-b border-border" header={header}
      displayControls={<div className="flex flex-wrap items-center gap-1"><SegmentedControl compact wrap ariaLabel={t("sidebar_character_view")} value={wideView}
        options={[{ value: "list", label: t("sidebar_view_list") }, { value: "tiles", label: t("sidebar_view_tiles") }]} onChange={setWideView} /><SidebarCharacterDisplayControls t={t} /></div>}>
      <div ref={sectionRef} onFocusCapture={(event) => { focusedCharacterId.current = (event.target as HTMLElement).closest<HTMLElement>("[data-character-id]")?.dataset.characterId ?? null; }}
        onBlurCapture={(event) => { if (event.relatedTarget) focusedCharacterId.current = null; }}>
        <CharacterRows layout={renderer === "tiles" ? tileSize : framedWide ? density : "compact"}>{rows}</CharacterRows>
      </div>
    </SidebarSectionFrame>;
  }
  return <ScrollArea render={<section />} scrollbarSize="thin" className="max-h-[50%] border-b border-border" contentClassName="pb-1.5">{header}{rows}</ScrollArea>;
}
