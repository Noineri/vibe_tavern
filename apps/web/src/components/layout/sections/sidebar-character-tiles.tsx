import { useSidebarDisplayStore } from "../../../stores/sidebar-display-store.js";
import { initials } from "../app-shell-helpers.js";
import { tabAvatarSrc } from "../sidebar-utils.js";
import type { SidebarCharacter } from "../hooks/use-sidebar-characters.js";
import type { CharacterTab } from "../app-shell-types.js";
import type { CharacterControllerActions } from "../../../hooks/use-character-controller.js";
import type { ConfirmDestroyDialog } from "../../../stores/character-store.js";
import { cn } from "../../../lib/cn.js";
import { Ic, Icons } from "../../shared/icons.js";
import { CustomTooltip } from "../../shared/Tooltip.js";
import { CharacterActivityBadge } from "./character-activity-badge.js";
import { SidebarCharacterActions } from "./sidebar-character-actions.js";
import type { TFn } from "./section-types.js";

export function SidebarCharacterTiles({ tabs, isActive, onSelect, t, character, setConfirmDestroy, charMenuId, setCharMenuId, onCloseOtherMenus, onOpenLibrary }: {
  tabs: readonly SidebarCharacter[];
  isActive: (tab: SidebarCharacter) => boolean;
  onSelect: (tab: CharacterTab) => void;
  t: TFn;
  character: CharacterControllerActions;
  setConfirmDestroy: (dialog: ConfirmDestroyDialog | null) => void;
  charMenuId: string | null;
  setCharMenuId: (id: string | null) => void;
  onCloseOtherMenus?: () => void;
  onOpenLibrary?: (trigger: HTMLButtonElement, characterId?: string) => void;
}) {
  const tileSize = useSidebarDisplayStore((state) => state.tileSize);
  const gridSize = {
    small: "grid-cols-[repeat(auto-fill,minmax(88px,1fr))] [@media(pointer:coarse)]:grid-cols-[repeat(auto-fill,minmax(108px,1fr))]",
    medium: "grid-cols-[repeat(auto-fill,minmax(104px,1fr))] [@media(pointer:coarse)]:grid-cols-[repeat(auto-fill,minmax(128px,1fr))]",
    large: "grid-cols-[repeat(auto-fill,minmax(128px,1fr))] [@media(pointer:coarse)]:grid-cols-[repeat(auto-fill,minmax(152px,1fr))]",
  }[tileSize];
  return <div className={cn("grid gap-2.5 px-2.5 py-2", gridSize)}>
    {tabs.map((tab) => {
      const active = isActive(tab);
      const avatar = tabAvatarSrc(tab);
      return <div key={tab.id} data-character-id={tab.id} className={cn("group relative flex min-w-0 flex-col overflow-hidden rounded-lg border bg-s3/30 transition-all", active ? "border-accent ring-1 ring-accent" : "border-border/50 hover:border-accent hover:shadow-md")}>
        <button type="button" data-character-select={tab.id} aria-label={tab.name} aria-pressed={active} onClick={() => onSelect(tab)} className="min-w-0 cursor-pointer text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
          <span className="relative flex aspect-square w-full items-center justify-center overflow-hidden bg-s3 text-t2 avatar-fallback initials crop-framing">
            {avatar ? <img src={avatar} alt="" className="h-full w-full object-cover" /> : initials(tab.name)}
            <span className="absolute left-1.5 top-1.5 rounded-full bg-black/60 px-1.5 py-0.5 text-[calc(var(--ui-fs)-5px)] text-white">{tab.chatSummary.count}</span>
            {active && <span className="absolute right-1.5 top-1.5 rounded-full bg-accent p-1 text-on-accent"><Icons.check className="h-3 w-3" /></span>}
            <CharacterActivityBadge characterId={tab.id} />
          </span>
          <CustomTooltip content={tab.name}>
            <span className="block truncate px-2 py-1.5 text-[calc(var(--ui-fs)-2px)]">{tab.name}</span>
          </CustomTooltip>
        </button>
        <div className="pointer-events-none absolute inset-x-0 top-0 aspect-square"><SidebarCharacterActions tile t={t} characterId={tab.id} characterName={tab.name} character={character} setConfirmDestroy={setConfirmDestroy} menuOpen={charMenuId === tab.id} setCharMenuId={setCharMenuId} onCloseOtherMenus={onCloseOtherMenus} />
        {onOpenLibrary && <div className="pointer-events-auto absolute bottom-1.5 left-1.5 z-20 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100 motion-reduce:transition-none">
          <CustomTooltip content={t("character_library")}>
            <button type="button" aria-label={t("character_library")} onClick={(event) => onOpenLibrary(event.currentTarget, tab.id)} className="flex h-8 w-8 items-center justify-center rounded-md bg-black/55 text-white backdrop-blur-sm hover:bg-accent hover:text-on-accent [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"><Ic.book /></button>
          </CustomTooltip>
        </div>}</div>
      </div>;
    })}
  </div>;
}
