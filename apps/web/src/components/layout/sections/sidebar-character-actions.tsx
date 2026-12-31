import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Icons } from "../../shared/icons.js";
import { CustomTooltip } from "../../shared/Tooltip.js";
import type { CharacterControllerActions } from "../../../hooks/use-character-controller.js";
import type { ConfirmDestroyDialog } from "../../../stores/character-store.js";
import type { TFn } from "./section-types.js";

export function SidebarCharacterActions({ t, characterId, characterName, character, setConfirmDestroy, menuOpen, setCharMenuId, onCloseOtherMenus, tile = false }: {
  t: TFn;
  characterId: string;
  characterName: string;
  character: CharacterControllerActions;
  setConfirmDestroy: (dialog: ConfirmDestroyDialog | null) => void;
  menuOpen: boolean;
  setCharMenuId: (id: string | null) => void;
  onCloseOtherMenus?: () => void;
  tile?: boolean;
}) {
  return (
    <DropdownMenu.Root
      modal={false}
      open={menuOpen}
      onOpenChange={(open) => {
        if (open) { setCharMenuId(characterId); onCloseOtherMenus?.(); }
        else setCharMenuId(null);
      }}
    >
      <div className={tile ? "pointer-events-auto absolute bottom-1.5 right-1.5 z-20 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100 motion-reduce:transition-none" : "absolute right-1 top-1/2 flex -translate-y-1/2 gap-0.5 rounded pl-1.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100 motion-reduce:transition-none"}>
        <CustomTooltip content={t("sidebar_character_actions")}>
          <DropdownMenu.Trigger asChild>
            <button type="button"
              className={tile ? "flex h-8 w-8 items-center justify-center rounded-md bg-black/55 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 text-white backdrop-blur-sm hover:bg-accent hover:text-on-accent" : "flex h-[22px] w-[22px] scale-90 [@media(pointer:coarse)]:size-11 [@media(pointer:coarse)]:scale-100 items-center justify-center rounded text-t3 transition-colors duration-100 hover:text-t1 data-[state=open]:text-t1"}
              aria-label={t("sidebar_character_actions")}
              onClick={(event) => event.stopPropagation()}
            >
              <Icons.Ellipsis />
            </button>
          </DropdownMenu.Trigger>
        </CustomTooltip>
      </div>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          side="bottom"
          align="end"
          sideOffset={4}
          onClick={(event) => event.stopPropagation()}
          className="glass-blur z-[200] w-[190px] rounded-md border border-border2 bg-glass-bg py-1 shadow-[0_8px_24px_rgba(0,0,0,0.4)]"
        >
          <DropdownMenu.Item
            className="flex cursor-pointer items-center gap-2 px-3 py-[7px] text-[calc(var(--ui-fs)-2px)] text-t2 outline-none transition-colors duration-100 hover:bg-s2 hover:text-t1 data-[highlighted]:bg-s2 data-[highlighted]:text-t1 [&_svg]:h-3.5 [&_svg]:w-3.5 [&_svg]:shrink-0"
            onSelect={() => character.handleExportCharacter(characterId)}
          >
            <Icons.Download /> {t("sidebar_export")}
          </DropdownMenu.Item>
          <DropdownMenu.Item
            className="flex cursor-pointer items-center gap-2 px-3 py-[7px] text-[calc(var(--ui-fs)-2px)] text-t2 outline-none transition-colors duration-100 hover:bg-s2 hover:text-t1 data-[highlighted]:bg-s2 data-[highlighted]:text-t1 [&_svg]:h-3.5 [&_svg]:w-3.5 [&_svg]:shrink-0"
            onSelect={() => character.handleDuplicateCharacter(characterId)}
          >
            <Icons.Copy /> {t("duplicate")}
          </DropdownMenu.Item>
          <DropdownMenu.Item
            className="flex cursor-pointer items-center gap-2 px-3 py-[7px] text-[calc(var(--ui-fs)-2px)] text-danger-text outline-none transition-colors duration-100 hover:bg-danger-dim hover:text-danger-text data-[highlighted]:bg-danger-dim data-[highlighted]:text-danger-text [&_svg]:h-3.5 [&_svg]:w-3.5 [&_svg]:shrink-0"
            onSelect={() => setConfirmDestroy({
              title: t("sidebar_delete_character"),
              body: <>{t("sidebar_are_you_sure")} <b>{characterName}</b></>,
              confirmLabel: t("delete"),
              onConfirm: () => character.handleDeleteCharacter(characterId),
            })}
          >
            <Icons.Trash /> {t("delete")}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
