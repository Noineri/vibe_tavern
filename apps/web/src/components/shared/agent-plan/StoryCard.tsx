import type { ReactElement } from "react";
import type { StoryCard as StoryCardData, StoryTarotCard } from "@vibe-tavern/api-contracts";
import {
  findStoryTarotCatalogEntry,
  resolveStoryTarotArtKey,
  type StoryTarotCatalogEntry,
} from "@vibe-tavern/domain";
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
 * StoryCard (DIRECTOR_DECK_CALENDAR_PLAN DK-16 + Wave 5 DK-22b) — shared
 * Event and Tarot card faces & bespoke backs across the deck grid (`grid`),
 * sidechat proposal fan (`sm`), and opened card view (`big`), supporting the
 * `#2` Playing-card default and `#3` Engraved card appearance.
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

/** CSS color-tint filters that turn the transparent pitch-black `.webp` Tarot
 *  engravings into `#2` deep crimson ink or `#3` antique gold ink. */
export const TAROT_ART_TINT_CLS: Record<StoryCardStyle, string> = {
  playing:
    "[filter:brightness(0)_saturate(100%)_invert(23%)_sepia(55%)_saturate(1940%)_hue-rotate(339deg)_brightness(86%)_contrast(92%)]",
  engraved:
    "[filter:brightness(0)_saturate(100%)_invert(79%)_sepia(24%)_saturate(510%)_hue-rotate(3deg)_brightness(92%)_contrast(88%)]",
};

export function storyTarotArtSrc(catalogKey: string | undefined): string {
  return `/story-cards/${resolveStoryTarotArtKey(catalogKey)}.webp`;
}

export function storyCardBackSrc(style: StoryCardStyle): string {
  return style === "playing" ? "/story-cards/back-playing.webp" : "/story-cards/back-engraved.webp";
}

/** Localizes lettered minor pips (`A`/`P`/`Kn`/`Q`/`K`) while keeping Roman numerals intact. */
export function resolveTarotPipText(
  entry: StoryTarotCatalogEntry | undefined,
  t: (key: keyof Resources["en"]) => string,
): string {
  if (!entry) return "✦";
  if (entry.arcana === "major") return entry.roman;
  switch (entry.rank) {
    case "ace":
      return t("story_tarot_pip_ace");
    case "page":
      return t("story_tarot_pip_page");
    case "knight":
      return t("story_tarot_pip_knight");
    case "queen":
      return t("story_tarot_pip_queen");
    case "king":
      return t("story_tarot_pip_king");
    default:
      return entry.roman;
  }
}

export function resolveTarotGroupLabel(
  entry: StoryTarotCatalogEntry | undefined,
  t: (key: keyof Resources["en"]) => string,
): string {
  if (!entry) return t("story_tarot_arcana_custom");
  if (entry.arcana === "major") return t("story_tarot_arcana_major");
  switch (entry.suit) {
    case "cups":
      return t("story_tarot_filter_cups");
    case "swords":
      return t("story_tarot_filter_swords");
    case "wands":
      return t("story_tarot_filter_wands");
    case "pentacles":
      return t("story_tarot_filter_pentacles");
    default:
      return t("story_tarot_arcana_custom");
  }
}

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
  staged = false,
  className,
}: {
  card: StoryCardData;
  size?: StoryCardSize;
  /** Optional override used in tests/previews; defaults to the persisted device style. */
  style?: StoryCardStyle;
  /** True when staged onto the active branch's next RP reply. */
  staged?: boolean;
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
      data-staged={staged ? "true" : undefined}
      className={cn(
        "relative isolate flex shrink-0 flex-col overflow-hidden text-left",
        surface.shell,
        staged && "ring-2 ring-accent",
        cls.card,
        className,
      )}
    >
      <span aria-hidden="true" className={cn("pointer-events-none absolute", surface.outerFrame, cls.outerFrame)} />
      {!isPlaying && size !== "sm" && (
        <span aria-hidden="true" className={cn("pointer-events-none absolute", surface.innerFrame, cls.innerFrame)} />
      )}

      {staged && size !== "sm" && (
        <span
          data-testid="story-card-staged-badge"
          className="pointer-events-none absolute right-2 top-2 z-[3] rounded-full bg-accent px-1.5 py-0.5 font-ui text-[calc(var(--ui-fs)-5px)] font-semibold leading-none text-on-accent shadow-sm"
        >
          {t("story_deck_card_staged_badge")}
        </span>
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

/**
 * StoryTarotCardFace (Wave 5, DK-22b) — shared Tarot card face across the
 * Tarot deck grid (`grid`), proposal fan (`sm`), and draw/review cards (`big`),
 * rendering our 27 monochrome Gothic-arch engravings tinted to `#2` crimson or
 * `#3` antique gold without ever overlapping pips or titles.
 */
export function StoryTarotCardFace({
  card,
  size = "grid",
  style,
  staged = false,
  selected = false,
  className,
}: {
  card: StoryTarotCard;
  size?: StoryCardSize;
  style?: StoryCardStyle;
  staged?: boolean;
  selected?: boolean;
  className?: string;
}) {
  const { t } = useT();
  const storeStyle = useStoryCardStyleStore((s) => s.style);
  const activeStyle = style ?? storeStyle;
  const surface = STORY_CARD_SURFACE_CLS[activeStyle];
  const cls = SIZE_CLS[size];
  const isPlaying = activeStyle === "playing";
  const entry = findStoryTarotCatalogEntry(card.catalogKey);
  const pip = resolveTarotPipText(entry, t);
  const accentCls = isPlaying ? "text-[#9f342e]" : "text-[#d6bc86]";
  const artSrc = storyTarotArtSrc(card.catalogKey);

  return (
    <div
      data-testid="story-tarot-card"
      data-card-id={card.id}
      data-catalog-key={card.catalogKey ?? ""}
      data-card-style={activeStyle}
      data-staged={staged ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      className={cn(
        "relative isolate flex shrink-0 flex-col overflow-hidden text-left",
        surface.shell,
        (staged || selected) && "ring-2 ring-accent",
        cls.card,
        size === "grid" && "px-2.5 pb-2.5 pt-2.5",
        size === "sm" && "px-1.5 pb-1.5 pt-2",
        className,
      )}
    >
      <span aria-hidden="true" className={cn("pointer-events-none absolute", surface.outerFrame, cls.outerFrame)} />
      {!isPlaying && size !== "sm" && (
        <span aria-hidden="true" className={cn("pointer-events-none absolute", surface.innerFrame, cls.innerFrame)} />
      )}

      {staged && size !== "sm" && (
        <span
          data-testid="story-tarot-staged-badge"
          className="pointer-events-none absolute right-2 top-2 z-[3] rounded-full bg-accent px-1.5 py-0.5 font-ui text-[calc(var(--ui-fs)-5px)] font-semibold leading-none text-on-accent shadow-sm"
        >
          {t("story_deck_card_staged_badge")}
        </span>
      )}

      {isPlaying ? (
        <>
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute z-[2] flex flex-col items-center font-body font-semibold",
              accentCls,
              cls.pipTop,
              cls.pip,
            )}
          >
            <span>{pip}</span>
          </span>
          <span
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute z-[2] flex rotate-180 flex-col items-center font-body font-semibold",
              accentCls,
              cls.pipBottom,
              cls.pip,
            )}
          >
            <span>{pip}</span>
          </span>
        </>
      ) : (
        <div
          className={cn(
            "relative z-[2] flex shrink-0 items-center justify-center gap-1 text-center font-body uppercase tracking-[0.1em]",
            accentCls,
            size === "sm" ? "text-[calc(var(--ui-fs)-5px)]" : "text-[calc(var(--ui-fs)-4px)]",
          )}
        >
          <span>{pip}</span>
        </div>
      )}

      {/* Gothic-arch Tarot engraving — strictly flex-contained so it never overlaps title. */}
      <div
        className={cn(
          "relative z-[2] flex min-h-0 flex-1 items-center justify-center overflow-hidden",
          size === "sm" ? "px-1 py-0.5" : "px-2 py-1",
        )}
      >
        <img
          src={artSrc}
          alt=""
          aria-hidden="true"
          loading="lazy"
          draggable={false}
          className={cn(
            "h-full w-full max-w-full object-contain select-none",
            TAROT_ART_TINT_CLS[activeStyle],
          )}
        />
      </div>

      {/* Centered Tarot title — names only, zero meanings. */}
      <div
        translate="yes"
        className={cn(
          "relative z-[2] shrink-0 break-words px-3 text-center font-body font-medium leading-tight",
          surface.title,
          size === "sm"
            ? "pt-0.5 text-[calc(var(--ui-fs)-4px)] line-clamp-2 px-1"
            : size === "big"
              ? "pt-2 text-[calc(var(--ui-fs)+3px)]"
              : "pt-1 text-[calc(var(--ui-fs)-1px)] line-clamp-2",
        )}
      >
        {card.name}
      </div>
    </div>
  );
}

/** Opaque card BACK for `#2` Playing card and `#3` Engraved using our bespoke
 *  card-back illustrations (`/story-cards/back-*.webp`). */
export function StoryCardBack({
  size = "sm",
  style,
  className,
}: {
  size?: StoryCardSize;
  style?: StoryCardStyle;
  className?: string;
}) {
  const storeStyle = useStoryCardStyleStore((s) => s.style);
  const activeStyle = style ?? storeStyle;
  const isPlaying = activeStyle === "playing";
  const sizeCls =
    size === "sm"
      ? "h-[134px] w-24 rounded-[10px]"
      : size === "grid"
        ? "h-[calc(var(--ui-fs)*18)] min-h-[calc(var(--ui-fs)*18)] w-full rounded-[12px]"
        : "h-[420px] w-[300px] rounded-[14px]";

  return (
    <div
      data-testid="story-card-back"
      data-card-style={activeStyle}
      aria-hidden="true"
      className={cn(
        "relative flex shrink-0 items-center justify-center overflow-hidden shadow-sm",
        isPlaying
          ? "border-[3px] border-[#eee4d1] bg-[#66312b]"
          : "border border-[#78715d] bg-[#1c252b]",
        sizeCls,
        className,
      )}
    >
      <img
        src={storyCardBackSrc(activeStyle)}
        alt=""
        loading="lazy"
        draggable={false}
        className="h-full w-full object-cover select-none"
      />
    </div>
  );
}
