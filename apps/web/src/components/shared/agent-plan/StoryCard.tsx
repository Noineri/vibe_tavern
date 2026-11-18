import type { ReactElement } from "react";
import type { StoryCard as StoryCardData } from "@vibe-tavern/api-contracts";
import { useT } from "../../../i18n/context.js";
import type Resources from "../../../i18n/resources.js";
import { cn } from "../../../lib/cn.js";
import { useStoryCardStyleStore, type StoryCardStyle } from "../../../stores/story-card-style-store.js";
import { Ic } from "../icons.js";
import {
  STORY_CARD_SUIT_ARTWORK,
  StoryCardArtwork,
  StoryCardSuitSilhouette,
} from "./story-card-artwork.js";

/**
 * StoryCard (DIRECTOR_DECK_CALENDAR_PLAN DK-16) — shared face & back across
 * the deck grid (`grid`), sidechat proposal fan (`sm`), and opened card view
 * (`big`), supporting the `#2` Playing-card default and `#3` Engraved card
 * appearance:
 * - Opaque cardstock materials across Coffee, Milk Coffee, dark-lava, and
 *   light-lava themes so glass backdrops never bleed behind card copy.
 * - Suit header & card title centered; card body prose left-aligned across
 *   all sizes.
 * - Grid faces fill their CSS Grid tracks and scale height/artwork cleanly with
 *   `--ui-fs`, keeping 2-line title / 3-line body clamps, while `big` opened
 *   faces stay unclipped.
 */

/** Suit → { i18n label key, glyph, tone classes, Roman index, #2 high-contrast ink }. */
export const STORY_CARD_SUIT_META = {
  threat: {
    labelKey: "story_deck_suit_threat",
    Glyph: Ic.flame,
    textCls: "text-danger-text",
    dimBgCls: "bg-danger-dim",
    dimBorderCls: "border-danger-dim",
    playingInkCls: "text-[#9f342e]",
    roman: STORY_CARD_SUIT_ARTWORK.threat.roman,
  },
  encounter: {
    labelKey: "story_deck_suit_encounter",
    Glyph: Ic.users,
    textCls: "text-info-text",
    dimBgCls: "bg-info-dim",
    dimBorderCls: "border-info-dim",
    playingInkCls: "text-[#1f568e]",
    roman: STORY_CARD_SUIT_ARTWORK.encounter.roman,
  },
  discovery: {
    labelKey: "story_deck_suit_discovery",
    Glyph: Ic.key,
    textCls: "text-success-text",
    dimBgCls: "bg-success-dim",
    dimBorderCls: "border-success-dim",
    playingInkCls: "text-[#246340]",
    roman: STORY_CARD_SUIT_ARTWORK.discovery.roman,
  },
  mystery: {
    labelKey: "story_deck_suit_mystery",
    Glyph: Ic.eye,
    textCls: "text-warning-text",
    dimBgCls: "bg-warning-dim",
    dimBorderCls: "border-warning-dim",
    playingInkCls: "text-[#855b17]",
    roman: STORY_CARD_SUIT_ARTWORK.mystery.roman,
  },
  change: {
    labelKey: "story_deck_suit_change",
    Glyph: Ic.cloudStorm,
    textCls: "text-accent-t",
    dimBgCls: "bg-accent-dim",
    dimBorderCls: "border-accent-dim",
    playingInkCls: "text-[#a34927]",
    roman: STORY_CARD_SUIT_ARTWORK.change.roman,
  },
} as const satisfies Record<
  StoryCardData["suit"],
  {
    labelKey: keyof Resources["en"];
    Glyph: (props?: { className?: string }) => ReactElement;
    textCls: string;
    dimBgCls: string;
    dimBorderCls: string;
    playingInkCls: string;
    roman: string;
  }
>;

export type StoryCardSuitName = StoryCardData["suit"];

export type StoryCardSize = "grid" | "sm" | "big";

interface SizeGeometryCls {
  card: string;
  outerFrame: string;
  innerFrame: string;
  pip: string;
  pipTop: string;
  pipBottom: string;
  pipGlyph: string;
  header: string;
  headerGlyph: string;
  artWrap: string;
  playingArt: string;
  engravingArt: string;
  scrollWrap: string;
  title: string;
  body: string;
  footer: string;
}

const SIZE_CLS: Record<StoryCardSize, SizeGeometryCls> = {
  grid: {
    card: "h-[calc(var(--ui-fs)*18)] min-h-[calc(var(--ui-fs)*18)] w-full min-w-0 rounded-[12px] px-3.5 pt-3.5 pb-3",
    outerFrame: "inset-[6px] rounded-[7px]",
    innerFrame: "inset-[9px] rounded-[5px]",
    pip: "gap-0.5 text-[calc(var(--ui-fs)-5px)] leading-none",
    pipTop: "top-2.5 left-2.5",
    pipBottom: "bottom-2.5 right-2.5",
    pipGlyph: "h-2.5 w-2.5",
    header: "text-[calc(var(--ui-fs)-5px)] leading-tight max-md:tracking-[0.04em]",
    headerGlyph: "h-3.5 w-3.5",
    artWrap: "mt-2 h-[calc(var(--ui-fs)*3)]",
    playingArt: "h-[calc(var(--ui-fs)*2)] w-[calc(var(--ui-fs)*2)]",
    engravingArt: "h-[calc(var(--ui-fs)*3)] w-[calc(var(--ui-fs)*4)]",
    scrollWrap: "min-h-0 flex-1 overflow-hidden",
    title: "mt-2 text-[calc(var(--ui-fs)+1px)] leading-snug line-clamp-2",
    body: "mt-2 pt-2 text-[calc(var(--ui-fs)-3px)] leading-snug line-clamp-3",
    footer: "mt-auto px-6 pt-1.5 text-[calc(var(--ui-fs)-5px)] leading-none",
  },
  sm: {
    card: "h-[134px] w-24 rounded-[10px] px-2 pt-2.5 pb-2",
    outerFrame: "inset-1 rounded-[6px]",
    innerFrame: "inset-1.5 rounded-[4px]",
    pip: "gap-px text-[calc(var(--ui-fs)-5px)] leading-none",
    pipTop: "top-1.5 left-1.5",
    pipBottom: "bottom-1.5 right-1.5",
    pipGlyph: "h-2 w-2",
    header: "px-3.5 text-[calc(var(--ui-fs)-5px)] leading-tight",
    headerGlyph: "h-3 w-3",
    artWrap: "mt-1 h-6",
    playingArt: "h-4 w-4",
    engravingArt: "h-6 w-8",
    scrollWrap: "min-h-0 flex-1 overflow-hidden",
    title: "mt-1 text-[calc(var(--ui-fs)-3px)] leading-tight line-clamp-2",
    body: "mt-1 pt-1 text-[calc(var(--ui-fs)-5px)] leading-snug line-clamp-2",
    footer: "hidden",
  },
  big: {
    card: "min-h-[420px] w-[300px] rounded-[14px] px-5 pt-5 pb-4",
    outerFrame: "inset-2 rounded-[9px]",
    innerFrame: "inset-[11px] rounded-[7px]",
    pip: "gap-0.5 text-[calc(var(--ui-fs)-3px)] leading-none",
    pipTop: "top-3.5 left-3.5",
    pipBottom: "bottom-3.5 right-3.5",
    pipGlyph: "h-3 w-3",
    header: "px-8 text-[calc(var(--ui-fs)-3px)] leading-tight",
    headerGlyph: "h-4 w-4",
    artWrap: "mt-3 h-24",
    playingArt: "h-12 w-12",
    engravingArt: "h-[88px] w-[118px]",
    scrollWrap: "min-h-0 flex-1 overflow-y-auto pr-0.5",
    title: "mt-3 text-[calc(var(--ui-fs)+7px)] leading-tight",
    body: "mt-3 pt-3 text-[calc(var(--ui-fs)-1px)] leading-relaxed",
    footer: "mt-auto px-8 pt-3 text-[calc(var(--ui-fs)-5px)] leading-none",
  },
};

export const STORY_CARD_SURFACE_CLS: Record<
  StoryCardStyle,
  {
    shell: string;
    outerFrame: string;
    innerFrame: string;
    title: string;
    body: string;
    footer: string;
  }
> = {
  // #2 Playing card — warm opaque ivory stock with crisp ink hierarchy.
  playing: {
    shell: "border border-[#d6c5ab] bg-[#f4efe2] text-[#2c2421] shadow-[0_6px_18px_rgba(0,0,0,0.22)]",
    outerFrame: "border border-[#d6c5ab]",
    innerFrame: "hidden",
    title: "text-[#2c2421]",
    body: "border-t border-[#d6c5ab] text-[#5f5349]",
    footer: "text-[#6b5e53]",
  },
  // #3 Engraved — opaque dark slate stock with antique gold ink & double hairline frame.
  engraved: {
    shell:
      "border border-[#78715d] bg-[#1c252b] text-[#e4d6b6] shadow-[0_8px_22px_rgba(0,0,0,0.34)] [background-image:radial-gradient(ellipse_at_50%_18%,rgba(53,67,75,0.55),transparent_68%)]",
    outerFrame: "border border-[#7f765f]/70",
    innerFrame: "border border-[#7f765f]/35",
    title: "text-[#e4d6b6]",
    body: "border-t border-[#7f765f]/55 text-[#c0b397]",
    footer: "text-[#cbb07b]/85",
  },
};

export function StoryCardFace({
  card,
  size = "grid",
  style,
  className,
}: {
  card: StoryCardData;
  size?: StoryCardSize;
  /** Optional override used in tests/previews; defaults to the persisted device style. */
  style?: StoryCardStyle;
  className?: string;
}) {
  const { t } = useT();
  const storeStyle = useStoryCardStyleStore((s) => s.style);
  const activeStyle = style ?? storeStyle;
  const meta = STORY_CARD_SUIT_META[card.suit];
  const cls = SIZE_CLS[size];
  const surface = STORY_CARD_SURFACE_CLS[activeStyle];
  const isPlaying = activeStyle === "playing";
  const suitAccentCls = isPlaying ? meta.playingInkCls : "text-[#d6bc86]";

  return (
    <div
      data-testid="story-card"
      data-suit={card.suit}
      data-card-id={card.id}
      data-card-style={activeStyle}
      className={cn(
        "relative isolate flex shrink-0 flex-col overflow-hidden text-left",
        surface.shell,
        cls.card,
        className,
      )}
    >
      <span aria-hidden="true" className={cn("pointer-events-none absolute", surface.outerFrame, cls.outerFrame)} />
      {!isPlaying && size !== "sm" && (
        <span aria-hidden="true" className={cn("pointer-events-none absolute", surface.innerFrame, cls.innerFrame)} />
      )}

      {isPlaying && (
        <>
          <span
            aria-hidden="true"
            data-testid="story-card-pip"
            className={cn(
              "pointer-events-none absolute z-[2] flex flex-col items-center font-body",
              suitAccentCls,
              cls.pipTop,
              cls.pip,
            )}
          >
            <span>{meta.roman}</span>
            <StoryCardSuitSilhouette suit={card.suit} variant="pip" className={cls.pipGlyph} />
          </span>
          <span
            aria-hidden="true"
            data-testid="story-card-pip"
            className={cn(
              "pointer-events-none absolute z-[2] flex rotate-180 flex-col items-center font-body",
              suitAccentCls,
              cls.pipBottom,
              cls.pip,
            )}
          >
            <span>{meta.roman}</span>
            <StoryCardSuitSilhouette suit={card.suit} variant="pip" className={cls.pipGlyph} />
          </span>
        </>
      )}

      {/* Centered suit header across grid, fan, and opened card. */}
      <div
        data-testid="story-card-header"
        className={cn(
          "flex shrink-0 items-center justify-center gap-1 text-center font-semibold uppercase tracking-[0.1em]",
          suitAccentCls,
          cls.header,
          isPlaying ? (size === "grid" && "px-3") : (size === "grid" && "px-1"),
        )}
      >
        {!isPlaying && <meta.Glyph className={cn("shrink-0", cls.headerGlyph)} />}
        <span className={size === "sm" ? "truncate" : "break-words"}>{t(meta.labelKey)}</span>
        {!isPlaying && size !== "sm" && (
          <span className="shrink-0 font-body font-normal italic tracking-normal">{meta.roman}</span>
        )}
      </div>

      {/* Suit artwork — #2 clean suit silhouette or #3 thin-line SVG engraving. */}
      <div className={cn("flex shrink-0 items-center justify-center", suitAccentCls, cls.artWrap)}>
        <StoryCardArtwork
          suit={card.suit}
          style={activeStyle}
          className={isPlaying ? cls.playingArt : cls.engravingArt}
        />
      </div>

      {/* Title (centered) + body prose (left-aligned); unclipped on big opened view. */}
      <div className={cn("flex flex-col", cls.scrollWrap)}>
        <div
          translate="yes"
          className={cn(
            "shrink-0 whitespace-pre-wrap break-words text-center font-body font-medium",
            surface.title,
            cls.title,
          )}
        >
          {card.title}
        </div>
        {card.body !== "" && (
          <p
            translate="yes"
            className={cn(
              "whitespace-pre-wrap break-words text-left",
              surface.body,
              cls.body,
            )}
          >
            {card.body}
          </p>
        )}
      </div>

      <div
        aria-hidden="true"
        data-testid="story-card-footer"
        className={cn(
          "flex shrink-0 items-center justify-center text-center uppercase tracking-[0.12em]",
          surface.footer,
          cls.footer,
        )}
      >
        {isPlaying ? t("story_deck_card_footer_playing") : "✦ · ✦"}
      </div>
    </div>
  );
}

/** Opaque card BACK for `#2` Playing card (printed crimson diamond weave) and
 *  `#3` Engraved (dark slate radial seal) across empty-deck and draw flip. */
export function StoryCardBack({
  size = "sm",
  style,
  className,
}: {
  size?: "sm" | "big";
  style?: StoryCardStyle;
  className?: string;
}) {
  const storeStyle = useStoryCardStyleStore((s) => s.style);
  const activeStyle = style ?? storeStyle;
  const isPlaying = activeStyle === "playing";

  return (
    <div
      data-testid="story-card-back"
      data-card-style={activeStyle}
      aria-hidden="true"
      className={cn(
        "relative flex shrink-0 items-center justify-center overflow-hidden shadow-sm",
        isPlaying
          ? "border-[4px] border-[#eee4d1] bg-[#66312b] text-[#e5c9a2] [background-image:repeating-linear-gradient(45deg,#87382f_0_2px,#66312b_2px_7px)]"
          : "border border-[#78715d] bg-[#1c252b] text-[#cbb07b] [background-image:repeating-radial-gradient(circle_at_center,#1c252b_0_6px,rgba(203,176,123,0.14)_6px_7px,#1c252b_7px_14px)]",
        size === "sm" ? "h-[134px] w-24 rounded-[10px]" : "h-[420px] w-[300px] rounded-[14px]",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-1.5 rounded-[6px] border",
          isPlaying ? "border-[#e5c9a2]/65" : "border-[#7f765f]/70",
          size === "big" && "inset-2 rounded-[9px]",
        )}
      />
      <span
        className={cn(
          "flex items-center justify-center rounded-full border-[1.5px]",
          isPlaying ? "border-[#e5c9a2]/75 bg-[#66312b]" : "border-[#cbb07b]/70 bg-[#1c252b]",
          size === "sm" ? "h-10 w-10" : "h-[58px] w-[58px]",
        )}
      >
        <Ic.cards className={size === "sm" ? "h-[18px] w-[18px]" : "h-[26px] w-[26px]"} />
      </span>
    </div>
  );
}
