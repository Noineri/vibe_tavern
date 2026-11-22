import type { StoryCard as StoryCardData } from "@vibe-tavern/api-contracts";
import { useT } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import { useStoryCardStyleStore } from "../../../stores/story-card-style-store.js";
import { AutoTextarea } from "../auto-textarea.js";
import { DropdownSelect } from "../DropdownSelect.js";
import { Ic } from "../icons.js";
import { ScrollArea } from "../scroll-area.js";
import { TextInput } from "../text-input.js";
import { CustomTooltip } from "../Tooltip.js";
import {
  STORY_CARD_SUIT_META,
  STORY_CARD_SURFACE_CLS,
  StoryCardBack,
  type StoryCardSuitName,
} from "./StoryCard.js";
import { StoryCardArtwork } from "./story-card-artwork.js";

export type StoryCardDialogMode = "proposal" | "view" | "new" | "draw";
export type StoryCardEditField = "title" | "body" | null;

const SUIT_KEYS = Object.keys(STORY_CARD_SUIT_META) as StoryCardSuitName[];

function isSuitName(value: string): value is StoryCardSuitName {
  return value in STORY_CARD_SUIT_META;
}

export interface CardTonePalette {
  iconBtn: string;
  dangerBtn: string;
  input: string;
  divider: string;
  muted: string;
  emptyBody: string;
  suitTrigger: string;
  playGlowPlaying: string;
  playGlowEngraved: string;
}

export const PLAYING_PALETTE: CardTonePalette = {
  iconBtn:
    "text-[#6b5e53] hover:bg-black/[0.06] hover:text-[#2c2421] disabled:cursor-not-allowed disabled:opacity-40",
  dangerBtn:
    "text-[#9f342e] hover:bg-[#9f342e]/10 hover:text-[#7d241f] disabled:cursor-not-allowed disabled:opacity-40",
  input:
    "!border-[#cbb99d] !bg-[#fbf8f1] !text-[#2c2421] placeholder:!text-[#8c7d6d] focus:!border-[#8f6c47]",
  divider: "border-[#d6c5ab]",
  muted: "text-[#6b5e53]",
  emptyBody: "text-[#7a6d60] italic",
  suitTrigger:
    "flex h-8 max-md:h-10 items-center gap-1.5 rounded-md border border-transparent bg-transparent px-2 py-1 text-[calc(var(--ui-fs)-3px)] font-semibold uppercase tracking-[0.06em] transition-colors hover:border-[#cbb99d] hover:bg-black/[0.04] focus-visible:border-[#8f6c47]",
  playGlowPlaying:
    "enabled:hover:bg-[radial-gradient(ellipse_at_50%_50%,rgba(0,0,0,0.06),transparent_72%)]",
  playGlowEngraved: "",
};

export const ENGRAVED_PALETTE: CardTonePalette = {
  iconBtn:
    "text-[#c0b397] hover:bg-white/[0.08] hover:text-[#e4d6b6] disabled:cursor-not-allowed disabled:opacity-40",
  dangerBtn:
    "text-[#e58c84] hover:bg-[#e58c84]/15 hover:text-[#f3aba4] disabled:cursor-not-allowed disabled:opacity-40",
  input:
    "!border-[#7f765f] !bg-[#12191e] !text-[#e4d6b6] placeholder:!text-[#8a806b] focus:!border-[#d6bc86]",
  divider: "border-[#7f765f]/55",
  muted: "text-[#c0b397]",
  emptyBody: "text-[#a99b7c] italic",
  suitTrigger:
    "flex h-8 max-md:h-10 items-center gap-1.5 rounded-md border border-transparent bg-transparent px-2 py-1 text-[calc(var(--ui-fs)-3px)] font-semibold uppercase tracking-[0.06em] transition-colors hover:border-[#7f765f]/70 hover:bg-white/[0.06] focus-visible:border-[#d6bc86]",
  playGlowPlaying: "",
  playGlowEngraved:
    "enabled:hover:bg-[radial-gradient(ellipse_at_50%_50%,rgba(214,188,134,0.14),transparent_72%)]",
};

export interface StoryCardSurfaceProps {
  mode: StoryCardDialogMode;
  card: StoryCardData;
  /** True while an existing deck card or drawn card is still loading (`!ready`). */
  loading?: boolean;
  /** True while edits diverge from the persisted baseline (or when `mode === "new"` has input). */
  dirty: boolean;
  /** True when the card can immediately execute `onPlay` (persisted, clean, loaded). */
  readyToPlay: boolean;
  /** True when this card is already staged for the next RP reply (Wave 5). */
  staged?: boolean;
  locked: boolean;
  busy: boolean;
  editField: StoryCardEditField;
  onEditFieldChange: (field: StoryCardEditField) => void;
  onSuitChange: (suit: StoryCardSuitName) => void;
  onTitleChange: (title: string) => void;
  onBodyChange: (body: string) => void;
  onSave: () => void;
  /** Primary big-emblem action: stage/unstage for next RP reply (Wave 5). */
  onPlay: () => void;
  /** Secondary bottom-bar action: promote into the Story Plan as current event. */
  onPlayToPlan?: () => void;
  onRequestRemove: () => void;
  onRequestDiscardInline: () => void;
  onRequestClose: () => void;
}

/**
 * Single painted card surface shared across `proposal`, `view`, `new`, and `draw`.
 * Renders `#2` (warm ivory) or `#3` (dark slate + gold) cardstock directly as the
 * dialog panel — no secondary `modalPanelCls` wrapper, external heading, or outer
 * modal footer.
 */
export function StoryCardSurface({
  mode,
  card,
  loading = false,
  dirty,
  readyToPlay,
  staged = false,
  locked,
  busy,
  editField,
  onEditFieldChange,
  onSuitChange,
  onTitleChange,
  onBodyChange,
  onSave,
  onPlay,
  onPlayToPlan,
  onRequestRemove,
  onRequestDiscardInline,
  onRequestClose,
}: StoryCardSurfaceProps) {
  const { t } = useT();
  const activeStyle = useStoryCardStyleStore((s) => s.style);
  const surface = STORY_CARD_SURFACE_CLS[activeStyle];
  const isPlaying = activeStyle === "playing";
  const palette = isPlaying ? PLAYING_PALETTE : ENGRAVED_PALETTE;
  const meta = STORY_CARD_SUIT_META[card.suit];
  const suitAccentCls = isPlaying ? meta.playingInkCls : "text-[#d6bc86]";

  const isProposal = mode === "proposal";
  const isNew = mode === "new";
  const isDraw = mode === "draw";
  const titleEditing = !isProposal && (isNew || editField === "title");
  const bodyEditing = !isProposal && (isNew || editField === "body");
  const canMutate = !isProposal && !loading && !locked && !busy;

  const unsavedPlayBlocked = isNew || dirty;
  const playLabel = unsavedPlayBlocked
    ? t("story_deck_dialog_save_first")
    : staged
      ? t("story_deck_card_unstage")
      : t("story_deck_play_next_reply");
  const playDisabled = unsavedPlayBlocked || !readyToPlay || locked || busy;

  const suitOptions = SUIT_KEYS.map((suitKey) => {
    const suitMeta = STORY_CARD_SUIT_META[suitKey];
    return {
      id: suitKey,
      label: (
        <span className="flex items-center gap-1.5">
          <suitMeta.Glyph className="h-3.5 w-3.5 shrink-0" />
          <span>{t(suitMeta.labelKey)}</span>
          {!isPlaying && (
            <span className="font-body text-[calc(var(--ui-fs)-4px)] font-normal italic opacity-80">
              {suitMeta.roman}
            </span>
          )}
        </span>
      ),
    };
  });

  // Pencil buttons stay always visible on touch viewports (`max-md`) and
  // reveal cleanly on hover or keyboard focus-within on desktop (`md+`).
  const inlinePencilCls = cn(
    "flex h-8 w-8 max-md:h-11 max-md:w-11 shrink-0 cursor-pointer items-center justify-center rounded-md transition-opacity duration-150",
    "opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 focus-visible:opacity-100",
    palette.iconBtn,
  );

  return (
    <article
      data-testid="story-card"
      data-card-id={card.id}
      data-suit={card.suit}
      data-card-style={activeStyle}
      className={cn(
        "relative isolate flex max-h-[calc(100dvh-48px)] max-md:max-h-[calc(100dvh-36px)] w-full flex-col overflow-hidden rounded-[14px]",
        surface.shell,
      )}
    >
      {/* Decorative perimeter card hairlines matching #2 / #3 StoryCardFace */}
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

      {/* Top card header: compact suit selector (or static badge in proposal) + corner close */}
      <div className="relative z-[2] flex shrink-0 items-center gap-2 px-5 pb-2 pt-4">
        {isProposal ? (
          <div
            data-testid="story-card-header"
            className={cn(
              "flex min-w-0 items-center gap-1.5 font-semibold uppercase tracking-[0.08em] text-[calc(var(--ui-fs)-3px)]",
              suitAccentCls,
            )}
          >
            <meta.Glyph className="h-4 w-4 shrink-0" />
            <span className="break-words">{t(meta.labelKey)}</span>
            {!isPlaying && <span className="font-body font-normal italic">{meta.roman}</span>}
          </div>
        ) : (
          <DropdownSelect
            value={card.suit}
            options={suitOptions}
            searchable={false}
            contentWidth={196}
            disabled={!canMutate}
            triggerTestId="story-card-suit-select"
            triggerLeading={<span className="sr-only">{t("story_deck_dialog_suit_aria")}: </span>}
            triggerClassName={cn(palette.suitTrigger, suitAccentCls)}
            onChange={(next) => {
              if (isSuitName(next)) onSuitChange(next);
            }}
          />
        )}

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

      {/* Scrollable full-content region inside the card */}
      <ScrollArea
        scrollbarSize="thin"
        className="relative z-[2] min-h-0 flex-1"
        contentClassName="flex flex-col px-6 pb-4 pt-1"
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
            {/* Illustration zone: decorative in `proposal`, borderless Play trigger otherwise */}
            {isProposal ? (
              <div className={cn("my-2 flex min-h-[112px] shrink-0 items-center justify-center", suitAccentCls)}>
                <StoryCardArtwork
                  suit={card.suit}
                  style={activeStyle}
                  className={isPlaying ? "h-14 w-14" : "h-[92px] w-[124px]"}
                />
              </div>
            ) : (
              <CustomTooltip content={unsavedPlayBlocked ? t("story_deck_dialog_save_first") : t("story_deck_dialog_play_aria")}>
                <button
                  type="button"
                  data-testid="story-card-dialog-play"
                  aria-label={unsavedPlayBlocked ? t("story_deck_dialog_save_first") : t("story_deck_dialog_play_aria")}
                  disabled={playDisabled}
                  onClick={onPlay}
                  className={cn(
                    "group my-1 flex min-h-[112px] w-full shrink-0 cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-0 bg-transparent px-3 py-2 transition-colors disabled:cursor-not-allowed disabled:opacity-55",
                    suitAccentCls,
                    isPlaying ? palette.playGlowPlaying : palette.playGlowEngraved,
                  )}
                >
                  <StoryCardArtwork
                    suit={card.suit}
                    style={activeStyle}
                    className={cn(
                      "transition-transform duration-150 group-enabled:group-hover:scale-105",
                      isPlaying ? "h-14 w-14" : "h-[92px] w-[124px]",
                    )}
                  />
                  <span className="font-ui text-[calc(var(--ui-fs)-3px)] font-medium">
                    {playLabel}
                  </span>
                  {!unsavedPlayBlocked && !staged && (
                    <span className={cn("font-ui text-[calc(var(--ui-fs)-4px)]", palette.muted)}>
                      {t("story_deck_play_next_reply_sub")}
                    </span>
                  )}
                </button>
              </CustomTooltip>
            )}

            {/* Title block: centered with symmetric right-pencil clearance when static */}
            <div className="mt-2">
              {titleEditing ? (
                <div className="flex items-center gap-1.5">
                  <TextInput
                    aria-label={t("story_deck_field_title")}
                    placeholder={t("story_deck_dialog_title_placeholder")}
                    value={card.title}
                    disabled={locked || busy}
                    onChange={(event) => onTitleChange(event.target.value)}
                    className={cn("!h-auto !py-2 !font-body !text-[calc(var(--ui-fs)+5px)] leading-tight", palette.input)}
                  />
                  {!isNew && (
                    <CustomTooltip content={t("story_deck_dialog_finish_title_aria")}>
                      <button
                        type="button"
                        data-testid="story-card-finish-title-btn"
                        aria-label={t("story_deck_dialog_finish_title_aria")}
                        onClick={() => onEditFieldChange(null)}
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
                    {card.title}
                  </h3>
                  {!isProposal && (
                    <CustomTooltip content={t("story_deck_dialog_edit_title_aria")}>
                      <button
                        type="button"
                        data-testid="story-card-edit-title-btn"
                        aria-label={t("story_deck_dialog_edit_title_aria")}
                        disabled={locked || busy}
                        onClick={() => onEditFieldChange("title")}
                        className={cn("absolute right-0 top-0", inlinePencilCls)}
                      >
                        <Ic.edit />
                      </button>
                    </CustomTooltip>
                  )}
                </div>
              )}
            </div>

            {/* Body prose block: left-aligned prose, inline AutoTextarea when editing */}
            {(bodyEditing || !isProposal || card.body !== "") && (
              <div className={cn("mt-3.5 border-t pt-3.5", palette.divider)}>
                {bodyEditing ? (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-start gap-1.5">
                      <AutoTextarea
                        aria-label={t("story_deck_field_body")}
                        placeholder={t("story_deck_dialog_body_placeholder")}
                        value={card.body}
                        disabled={locked || busy}
                        minRows={4}
                        maxRows={10}
                        containerClassName="min-w-0 flex-1"
                        onChange={(event) => onBodyChange(event.target.value)}
                        className={cn("!text-[calc(var(--ui-fs)-1px)] leading-relaxed", palette.input)}
                      />
                      {!isNew && (
                        <CustomTooltip content={t("story_deck_dialog_finish_body_aria")}>
                          <button
                            type="button"
                            data-testid="story-card-finish-body-btn"
                            aria-label={t("story_deck_dialog_finish_body_aria")}
                            onClick={() => onEditFieldChange(null)}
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
                    {isNew && (
                      <p className={cn("font-ui text-[calc(var(--ui-fs)-4px)] leading-relaxed", palette.muted)}>
                        {t("story_deck_field_body_hint")}
                      </p>
                    )}
                  </div>
                ) : (
                  <div className={cn("group relative", !isProposal && "pr-9 max-md:pr-12")}>
                    <p
                      data-testid="story-card-dialog-body"
                      translate="yes"
                      className={cn(
                        "whitespace-pre-wrap break-words text-left text-[calc(var(--ui-fs)-1px)] leading-relaxed",
                        card.body === "" ? palette.emptyBody : isPlaying ? "text-[#5f5349]" : "text-[#c0b397]",
                      )}
                    >
                      {card.body || t("story_deck_dialog_body_empty")}
                    </p>
                    {!isProposal && (
                      <CustomTooltip content={t("story_deck_dialog_edit_body_aria")}>
                        <button
                          type="button"
                          data-testid="story-card-edit-body-btn"
                          aria-label={t("story_deck_dialog_edit_body_aria")}
                          disabled={locked || busy}
                          onClick={() => onEditFieldChange("body")}
                          className={cn("absolute right-0 top-0", inlinePencilCls)}
                        >
                          <Ic.edit />
                        </button>
                      </CustomTooltip>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </ScrollArea>

      {/* Bottom bar pinned inside the single card frame */}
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
            {isDraw && (
              <CustomTooltip content={t("story_deck_dialog_return")}>
                <button
                  type="button"
                  data-testid="story-card-dialog-return"
                  aria-label={t("story_deck_dialog_return")}
                  onClick={onRequestClose}
                  className={cn(
                    "flex h-9 w-9 max-md:h-11 max-md:w-11 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors [&_svg]:h-4 [&_svg]:w-4",
                    palette.iconBtn,
                  )}
                >
                  <Ic.cards className="h-4 w-4" />
                </button>
              </CustomTooltip>
            )}
            {(mode === "view" || isDraw) && onPlayToPlan !== undefined && (
              <CustomTooltip content={t("story_deck_play_to_plan_tip")}>
                <button
                  type="button"
                  data-testid="story-card-dialog-play-to-plan"
                  aria-label={t("story_deck_play_to_plan")}
                  disabled={playDisabled}
                  onClick={onPlayToPlan}
                  className={cn(
                    "flex h-9 max-md:h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 font-ui text-[calc(var(--ui-fs)-3px)] font-medium transition-colors",
                    palette.iconBtn,
                  )}
                >
                  <Ic.listCheck />
                  <span>{t("story_deck_play_to_plan")}</span>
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
                disabled={card.title.trim() === "" || loading || locked || busy}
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

/**
 * Random-draw flip stage: mounts the card face-down (`StoryCardBack`) with a
 * corner close control until the deck is resolved and the 450ms flip lands,
 * then turns into the editable/playable `StoryCardSurface`.
 */
export function StoryCardDrawStage({
  flipped,
  drawnCard,
  surfaceProps,
}: {
  flipped: boolean;
  drawnCard: StoryCardData | null;
  surfaceProps: Omit<StoryCardSurfaceProps, "mode" | "card" | "loading">;
}) {
  const { t } = useT();
  const activeStyle = useStoryCardStyleStore((s) => s.style);
  const backCloseCls =
    activeStyle === "playing"
      ? "text-[#eee4d1] hover:bg-black/25 hover:text-white"
      : "text-[#cbb07b] hover:bg-white/10 hover:text-[#e4d6b6]";

  return (
    <div data-testid="story-card-draw-stage" className="flex w-full justify-center [perspective:900px]">
      <div
        data-testid="story-card-draw-flip"
        data-flipped={flipped ? "true" : "false"}
        className={cn(
          "relative flex w-full justify-center transition-transform duration-[450ms] motion-reduce:transition-none [transform-style:preserve-3d]",
          flipped && "[transform:rotateY(180deg)]",
        )}
      >
        <div
          className={cn(
            "relative h-[420px] w-[300px] shrink-0 [backface-visibility:hidden]",
            flipped && "pointer-events-none absolute inset-0 m-auto",
          )}
        >
          <StoryCardBack size="big" />
          {!flipped && (
            <CustomTooltip content={t("story_deck_dialog_close")} side="bottom">
              <button
                type="button"
                data-testid="story-card-dialog-close"
                aria-label={t("story_deck_dialog_close")}
                onClick={surfaceProps.onRequestClose}
                className={cn(
                  "absolute right-3 top-3 z-[2] flex h-8 w-8 max-md:h-11 max-md:w-11 cursor-pointer items-center justify-center rounded-md transition-colors",
                  backCloseCls,
                )}
              >
                <Ic.close />
              </button>
            </CustomTooltip>
          )}
        </div>
        {flipped && drawnCard !== null && (
          <div className="w-full [backface-visibility:hidden] [transform:rotateY(180deg)]">
            <StoryCardSurface {...surfaceProps} mode="draw" card={drawnCard} />
          </div>
        )}
      </div>
    </div>
  );
}
