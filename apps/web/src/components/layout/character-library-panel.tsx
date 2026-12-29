import { useLayoutEffect, useRef, useState } from "react";
import type { ChatListItem } from "../../api/types.js";
import { useT } from "../../i18n/context.js";
import { SearchInput } from "../shared/SearchInput.js";
import { ToggleChips } from "../shared/ToggleChips.js";
import { ScrollArea } from "../shared/scroll-area.js";
import { initials } from "./app-shell-helpers.js";
import type { CharacterTab } from "./app-shell-types.js";
import { useSidebarCharacters, type UseSidebarCharactersArgs } from "./hooks/use-sidebar-characters.js";
import { tabAvatarSrc } from "./sidebar-utils.js";

export interface CharacterLibraryPanelProps {
  characters: UseSidebarCharactersArgs["allCharacters"];
  chats: readonly ChatListItem[];
  initialCharacterId?: string | null;
  onSelect: (character: CharacterTab) => void;
  onClose?: () => void;
}

export function CharacterLibraryPanel({ characters, chats, initialCharacterId, onSelect, onClose }: CharacterLibraryPanelProps) {
  const { t } = useT();
  const [query, setQuery] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const focusedCard = useRef<HTMLButtonElement>(null);
  const { visibleCharacterTabs, charTagPool } = useSidebarCharacters({ allCharacters: characters, allChats: chats, query, selectedTags });

  useLayoutEffect(() => {
    if (!initialCharacterId || !focusedCard.current) return;
    focusedCard.current.focus();
    focusedCard.current.scrollIntoView?.({ block: "nearest" });
  }, [initialCharacterId]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        {onClose && <h2 className="font-ui text-[calc(var(--ui-fs)+1px)] font-semibold text-t1">{t("character_library")}</h2>}
        <SearchInput className="min-w-[160px] flex-1" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("search_name_placeholder")} aria-label={t("search_name_placeholder")} />
        {onClose && <button type="button" onClick={onClose} className="cursor-pointer rounded-md px-3 py-2 font-ui text-[calc(var(--ui-fs)-2px)] text-t2 hover:bg-s3">{t("close")}</button>}
      </div>
      {charTagPool.length > 0 && <ScrollArea className="max-h-[25vh] shrink-0" scrollbarSize="thin"><div role="group" aria-label={t("filter_by_tags")}><ToggleChips selected={selectedTags} onChange={setSelectedTags} options={charTagPool.map((tag) => ({ value: tag, label: tag }))} /></div></ScrollArea>}
      <ScrollArea className="min-h-0 flex-1" scrollbarSize="thin">
        {visibleCharacterTabs.length === 0 ? (
          <div className="py-6 text-center font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{t(characters.length === 0 ? "sidebar_no_characters" : "search_no_results")}</div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,140px),1fr))] gap-3">
            {visibleCharacterTabs.map((character) => {
              const avatar = tabAvatarSrc(character);
              return (
                <button key={character.id} ref={character.id === initialCharacterId ? focusedCard : undefined} type="button" aria-label={character.name} onClick={() => onSelect(character)} className="flex min-w-0 cursor-pointer flex-col overflow-hidden rounded-lg border border-border bg-s3 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
                  <span className="relative flex aspect-square w-full items-center justify-center overflow-hidden bg-s2 text-t2 avatar-fallback initials crop-framing">
                    {avatar ? <img src={avatar} alt="" className="h-full w-full object-cover" /> : initials(character.name)}
                    <span className="absolute left-2 top-2 rounded-full bg-black/60 px-2 py-1 text-[calc(var(--ui-fs)-3px)] text-white">{t("chat_count", { count: character.chatSummary.count })}</span>
                  </span>
                  <span className="flex min-w-0 flex-col gap-1 p-2 font-ui">
                    <span className="break-words text-[calc(var(--ui-fs)-1px)] font-medium text-t1">{character.name}</span>
                    {character.subtitle && <span className="break-words text-[calc(var(--ui-fs)-2px)] text-t2">{character.subtitle}</span>}
                    {character.tags.length > 0 && <span className="break-words text-[calc(var(--ui-fs)-3px)] text-t3">{character.tags.join(" · ")}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </ScrollArea>
    </div>
  );
}
