import type { StoryTarotCard } from "@vibe-tavern/api-contracts";
import { findStoryTarotCatalogEntry } from "@vibe-tavern/domain";
import { useT } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import { useStoryCardStyleStore } from "../../../stores/story-card-style-store.js";
import { Ic } from "../icons.js";
import { ScrollArea } from "../scroll-area.js";
import { TextInput } from "../text-input.js";
import { CustomTooltip } from "../Tooltip.js";
import {
  STORY_CARD_SURFACE_CLS,
  TAROT_ART_TINT_CLS,
  resolveTarotGroupLabel,
  resolveTarotPipText,
  storyTarotArtSrc,
} from "./StoryCard.js";
import { ENGRAVED_PALETTE, PLAYING_PALETTE } from "./story-card-dialog-surface.js";

export interface StoryTarotCardSurfaceProps {
  mode: "proposal" | "view" | "new";
  card: StoryTarotCard;
  loading?: boolean;
  dirty: boolean;
  readyToPlay: boolean;
  staged: boolean;
  locked: boolean;
  busy: boolean;
  editingName: boolean;
  onEditingNameChange: (editing: boolean) => void;
  onNameChange: (name: string) => void;
  onSave: () => void;
  onToggleStage: () => void;
  onRequestRemove: () => void;
  onRequestDiscardInline: () => void;
  onRequestClose: () => void;
}

/**
 * Single painted Tarot card surface (Wave 5, DK-22b) sharing `#2` / `#3`
 * cardstock tokens with `StoryCardSurface`: enlarged Gothic-arch engraving
 * acts as the next-reply trigger, name is inline-editable with no suit or body
 * validation, and the canon note reminds that only the card name enters the
 * prompt.
 */
export function StoryTarotCardSurface({
  mode,
  card,
  loading = false,
  dirty,
  readyToPlay,
  staged,
  locked,
  busy,
  editingName,
  onEditingNameChange,
  onNameChange,
  onSave,
  onToggleStage,
  onRequestRemove,
  onRequestDiscardInline,
  onRequestClose,
}: StoryTarotCardSurfaceProps) {
  const { t } = useT();
  const activeStyle = useStoryCardStyleStore((s) => s.style);
  const surface = STORY_CARD_SURFACE_CLS[activeStyle];
  const isPlaying = activeStyle === "playing";
  const palette = isPlaying ? PLAYING_PALETTE : ENGRAVED_PALETTE;
  const accentCls = isPlaying ? "text-[#9f342e]" : "text-[#d6bc86]";
  const entry = findStoryTarotCatalogEntry(card.catalogKey);
  const groupLabel = resolveTarotGroupLabel(entry, t);
  const pip = resolveTarotPipText(entry, t);
  const artSrc = storyTarotArtSrc(card.catalogKey);

  const isProposal = mode === "proposal";
  const isNew = mode === "new";
  const nameEditing = !isProposal && (isNew || editingName);
  const unsavedBlocked = isNew || dirty;
  const playDisabled = unsavedBlocked || !readyToPlay || locked || busy;
  const playLabel = unsavedBlocked
    ? t("story_deck_dialog_save_first")
    : staged
      ? t("story_deck_card_unstage")
      : t("story_deck_play_next_reply");

  const inlinePencilCls = cn(
    "flex h-8 w-8 max-md:h-11 max-md:w-11 shrink-0 cursor-pointer items-center justify-center rounded-md transition-opacity duration-150",
    "opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 focus-visible:opacity-100",
    palette.iconBtn,
  );

  return (
    <article
      data-testid="story-tarot-card-dialog-surface"
      data-card-id={card.id}
      data-card-style={activeStyle}
      className={cn(
        "relative isolate flex max-h-[calc(100dvh-48px)] max-md:max-h-[calc(100dvh-36px)] w-full flex-col overflow-hidden rounded-[14px]",
        surface.shell,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute z-[1]",
          surface.outerFrame,
          isPlaying ? "inset-[9px] rounded-[9px]" : "inset-2 rounded-[9px]",
        )}
      />
      {!isPlaying && (
        <span
          aria-hidden="true"
          className={cn("pointer-events-none absolute inset-[11px] z-[1] rounded-[7px]", surface.innerFrame)}
        />
      )}

      {/* Top bar: arcana label + pip + close */}
      <div className="relative z-[2] flex shrink-0 items-center gap-2 px-5 pb-1 pt-4">
        <div
          data-testid="story-tarot-card-header"
          className={cn(
            "flex min-w-0 items-center gap-1.5 font-semibold uppercase tracking-[0.08em] text-[calc(var(--ui-fs)-3px)]",
            accentCls,
          )}
        >
          <span>✦</span>
          <span className="break-words">{groupLabel}</span>
          <span className="font-body font-normal italic">{pip}</span>
        </div>

        <CustomTooltip content={t("story_deck_dialog_close")} side="bottom">
          <button
            type="button"
            data-testid="story-card-dialog-close"
            aria-label={t("story_deck_dialog_close")}
            onClick={onRequestClose}
            className={cn(
              "ml-auto flex h-8 w-8 max-md:h-11 max-md:w-11 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors",
              palette.iconBtn,
            )}
          >
            <Ic.close />
          </button>
        </CustomTooltip>
      </div>

      {/* Scrollable Tarot content: large Gothic-arch engraving + name + no-meanings note */}
      <ScrollArea
        scrollbarSize="thin"
        className="relative z-[2] min-h-0 flex-1"
        contentClassName="flex flex-col items-center px-6 pb-4 pt-1"
      >
        {loading ? (
          <div
            role="status"
            data-testid="story-card-dialog-loading"
            className={cn("flex min-h-[260px] items-center justify-center text-[calc(var(--ui-fs)-2px)]", palette.muted)}
          >
            {t("story_curtain_loading")}
          </div>
        ) : (
          <>
            {isProposal ? (
              <div className="my-1 flex h-[clamp(240px,40dvh,320px)] w-full shrink-0 items-center justify-center">
                <img
                  src={artSrc}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  className={cn("h-full w-full object-contain select-none", TAROT_ART_TINT_CLS[activeStyle])}
                />
              </div>
            ) : (
              <CustomTooltip content={playLabel}>
                <button
                  type="button"
                  data-testid="story-card-dialog-play"
                  aria-label={playLabel}
                  disabled={playDisabled}
                  onClick={onToggleStage}
                  className={cn(
                    "group my-1 flex w-full shrink-0 cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-0 bg-transparent px-3 py-1 transition-colors disabled:cursor-not-allowed disabled:opacity-55",
                    accentCls,
                    isPlaying ? palette.playGlowPlaying : palette.playGlowEngraved,
                  )}
                >
                  <div className="flex h-[clamp(240px,40dvh,320px)] w-full items-center justify-center">
                    <img
                      src={artSrc}
                      alt=""
                      aria-hidden="true"
                      draggable={false}
                      className={cn(
                        "h-full w-full object-contain select-none transition-transform duration-150 group-enabled:group-hover:scale-[1.03]",
                        TAROT_ART_TINT_CLS[activeStyle],
                      )}
                    />
                  </div>
                  <span className="font-ui text-[calc(var(--ui-fs)-2px)] font-medium">{playLabel}</span>
                  {!unsavedBlocked && !staged && (
                    <span className={cn("font-ui text-[calc(var(--ui-fs)-4px)]", palette.muted)}>
                      {t("story_tarot_play_next_reply_sub")}
                    </span>
                  )}
                </button>
              </CustomTooltip>
            )}

            <div className="mt-2 w-full">
              {nameEditing ? (
                <div className="flex items-center gap-1.5">
                  <TextInput
                    aria-label={t("story_tarot_name_placeholder")}
                    placeholder={t("story_tarot_name_placeholder")}
                    value={card.name}
                    disabled={locked || busy}
                    onChange={(event) => onNameChange(event.target.value)}
                    className={cn("!h-auto !py-2 !font-body !text-[calc(var(--ui-fs)+5px)] leading-tight", palette.input)}
                  />
                  {!isNew && (
                    <CustomTooltip content={t("story_deck_dialog_finish_title_aria")}>
                      <button
                        type="button"
                        data-testid="story-card-finish-title-btn"
                        aria-label={t("story_deck_dialog_finish_title_aria")}
                        onClick={() => onEditingNameChange(false)}
                        className={cn(
                          "flex h-9 w-9 max-md:h-11 max-md:w-11 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors",
                          palette.iconBtn,
                        )}
                      >
                        <Ic.check />
                      </button>
                    </CustomTooltip>
                  )}
                </div>
              ) : (
                <div className={cn("group relative", !isProposal && "px-9 max-md:px-12")}>
                  <h3
                    data-testid="story-card-dialog-title"
                    translate="yes"
                    className={cn(
                      "whitespace-pre-wrap break-words text-center font-body text-[calc(var(--ui-fs)+7px)] font-medium leading-tight",
                      surface.title,
                    )}
                  >
                    {card.name}
                  </h3>
                  {!isProposal && (
                    <CustomTooltip content={t("story_deck_dialog_edit_title_aria")}>
                      <button
                        type="button"
                        data-testid="story-card-edit-title-btn"
                        aria-label={t("story_deck_dialog_edit_title_aria")}
                        disabled={locked || busy}
                        onClick={() => onEditingNameChange(true)}
                        className={cn("absolute right-0 top-0", inlinePencilCls)}
                      >
                        <Ic.edit />
                      </button>
                    </CustomTooltip>
                  )}
                </div>
              )}
            </div>

            <p className={cn("mt-3 max-w-[340px] text-center font-ui text-[calc(var(--ui-fs)-3px)] leading-relaxed", palette.muted)}>
              {t("story_tarot_no_meanings_note")}
            </p>
          </>
        )}
      </ScrollArea>

      {isProposal ? (
        <div className={cn("relative z-[2] mx-5 shrink-0 border-t pb-5 pt-3", palette.divider)}>
          <p
            data-testid="story-card-proposal-note"
            className={cn("font-ui text-[calc(var(--ui-fs)-3px)] leading-relaxed", palette.muted)}
          >
            {t("story_deck_proposal_read_only_note")}
          </p>
        </div>
      ) : (
        <div className={cn("relative z-[2] mx-5 flex shrink-0 items-center justify-between gap-2 border-t pb-5 pt-3", palette.divider)}>
          <div className="flex items-center gap-1">
            {mode === "view" && (
              <CustomTooltip content={t("story_deck_dialog_remove")}>
                <button
                  type="button"
                  data-testid="story-card-dialog-remove"
                  aria-label={t("story_deck_dialog_remove")}
                  disabled={loading || !readyToPlay || locked || busy}
                  onClick={onRequestRemove}
                  className={cn(
                    "flex h-9 w-9 max-md:h-11 max-md:w-11 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors [&_svg]:h-4 [&_svg]:w-4",
                    palette.dangerBtn,
                  )}
                >
                  <Ic.del />
                </button>
              </CustomTooltip>
            )}
          </div>

          {(isNew || dirty) && (
            <div className="flex items-center gap-1.5">
              {!isNew && dirty && (
                <CustomTooltip content={t("story_deck_dialog_discard_tooltip")}>
                  <button
                    type="button"
                    data-testid="story-card-dialog-discard"
                    aria-label={t("story_deck_dialog_discard_tooltip")}
                    disabled={locked || busy}
                    onClick={onRequestDiscardInline}
                    className={cn(
                      "flex h-9 w-9 max-md:h-11 max-md:w-11 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors [&_svg]:h-4 [&_svg]:w-4",
                      palette.iconBtn,
                    )}
                  >
                    <Ic.undo />
                  </button>
                </CustomTooltip>
              )}
              <button
                type="button"
                data-testid="story-card-dialog-save"
                disabled={card.name.trim() === "" || loading || locked || busy}
                onClick={onSave}
                className="flex h-9 max-md:h-11 cursor-pointer items-center justify-center rounded-md bg-accent px-4 font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-on-accent transition-[filter] duration-150 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t("story_deck_dialog_save")}
              </button>
            </div>
          )}
        </div>
      )}
    </article>
  );
}
