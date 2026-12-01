import type { ReactNode } from "react";
import type { StoryCard as StoryCardData } from "@vibe-tavern/api-contracts";
import { cn } from "../../../lib/cn.js";
import type { StoryCardStyle } from "../../../stores/story-card-style-store.js";

/**
 * Story card illustrative artwork (DIRECTOR_DECK_CALENDAR_PLAN DK-16) —
 * keyed exhaustively to the five event-deck suits (`StoryCard["suit"]`)
 * without Tarot-specific naming or semantics:
 * - `#2` Playing card: clean center suit silhouettes (soft wash + crisp ink
 *   stroke) and solid corner pip silhouettes paired with Roman indices `I`–`V`.
 * - `#3` Engraved: five bespoke fine-line SVG engravings (`0 0 160 120` viewBox,
 *   hairline + primary stroke hierarchy inheriting `currentColor`).
 */
export type StoryCardSuitKey = StoryCardData["suit"];

interface SuitArtworkSpec {
  readonly roman: string;
  readonly silhouettePaths: ReactNode;
  readonly renderEngraving: () => ReactNode;
}

const HAIRLINE = {
  strokeWidth: 0.85,
  strokeOpacity: 0.9,
} as const;

export const STORY_CARD_SUIT_ARTWORK = {
  threat: {
    roman: "I",
    silhouettePaths: (
      <path d="M12 2.5c1.8 5.2 6.2 6.8 6.2 12.2a6.2 6.2 0 0 1-12.4 0c0-2.4 1.3-4.7 3.2-6.6 0 3.2 1.8 4.6 2.8 3.6 1.4-1.4-.6-3.8.2-9.2Z" />
    ),
    renderEngraving: () => (
      <>
        <path d="M32 104V52a48 48 0 0 1 96 0v52M40 104V54a40 40 0 0 1 80 0v50" {...HAIRLINE} />
        <path d="M80 14v76M68 42h24M74 14l6-6 6 6M73 82l7 14 7-14M58 96h44" />
        <path d="M80 6V2M36 28l-8-5M124 28l8-5M22 60h-10M138 60h10M44 96l-10 6M116 96l10 6" {...HAIRLINE} />
        <circle cx="80" cy="42" r="22" strokeDasharray="2 5" {...HAIRLINE} />
        <path d="M22 105h116M42 111h76" {...HAIRLINE} />
      </>
    ),
  },
  encounter: {
    roman: "II",
    silhouettePaths: (
      <>
        <circle cx="9.2" cy="7.2" r="3" />
        <path d="M3.2 20v-2.6a6 6 0 0 1 12 0V20H3.2Z" />
        <circle cx="16.4" cy="8.2" r="2.3" />
        <path d="M16.2 13.4a4.4 4.4 0 0 1 4.6 4.4V20h-4.6v-2.4c0-1.6-.4-3-1-4.2h1Z" />
      </>
    ),
    renderEngraving: () => (
      <>
        <path d="M28 104V56a52 52 0 0 1 104 0v48" {...HAIRLINE} />
        <circle cx="80" cy="34" r="10" />
        <path d="M80 18v-5M80 54v5M62 34h-6M98 34h6M68 23l-4-4M92 23l4-4" {...HAIRLINE} />
        <circle cx="56" cy="58" r="7" />
        <path d="M40 103c0-15 7-26 16-26s16 11 16 26" />
        <circle cx="104" cy="58" r="7" />
        <path d="M88 103c0-15 7-26 16-26s16 11 16 26" />
        <path d="M62 84l18-10 18 10M80 58v26" {...HAIRLINE} />
        <path d="M24 104h112M46 111h68" {...HAIRLINE} />
      </>
    ),
  },
  discovery: {
    roman: "III",
    silhouettePaths: (
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M8.5 3.8a4.7 4.7 0 1 0 3.3 8l7.4 7.4 2-2-2.1-2.1 1.5-1.5-1.8-1.8-1.5 1.5-4.3-4.3a4.7 4.7 0 0 0-4.5-5.2Zm0 2.9a1.8 1.8 0 1 1 0 3.6 1.8 1.8 0 0 1 0-3.6Z"
      />
    ),
    renderEngraving: () => (
      <>
        <circle cx="80" cy="58" r="44" {...HAIRLINE} />
        <circle cx="80" cy="58" r="36" strokeDasharray="2 4" {...HAIRLINE} />
        <circle cx="80" cy="36" r="13" />
        <circle cx="80" cy="36" r="6" {...HAIRLINE} />
        <path d="M80 49v46M80 78h13M80 88h9M72 95h16" />
        <path d="M80 8v7M80 101v7M26 58h10M124 58h10M42 22l7 7M118 22l-7 7M42 94l7-7M118 94l-7-7" {...HAIRLINE} />
        <path d="M52 109h56" {...HAIRLINE} />
      </>
    ),
  },
  mystery: {
    roman: "IV",
    silhouettePaths: (
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M2.4 12S6 5.6 12 5.6 21.6 12 21.6 12 18 18.4 12 18.4 2.4 12 2.4 12Zm9.6-3.1a3.1 3.1 0 1 0 0 6.2 3.1 3.1 0 0 0 0-6.2Z"
      />
    ),
    renderEngraving: () => (
      <>
        <path d="M 42.051328,56.088759 Q 80,23.256465 117.94867,56.088759 80,88.921051 42.051328,56.088759 Z" strokeWidth={1.35} />
        <circle cx="80" cy="56" r="16" strokeWidth={0.7} strokeOpacity={0.75} />
        <circle cx="80" cy="56" r="12" />
        <circle cx="80" cy="56" r="4.5" fill="currentColor" stroke="none" />
        <g strokeWidth={0.7} strokeOpacity={0.75}>
          <path d="M80 12v14M62 16l5 13M98 16l-5 13M46 25l8 11M114 25l-8 11M80 86v14M64 85l-4 12M96 85l4 12M50 80l-7 10M110 80l7 10M24 56h10M126 56h10" />
          <path d="M 32.071007,35.964497 C 32.047338,38.693336 32.023669,41.365755 32,44 m -4,-4 h 8 m 92,-4 v 8 m -4,-4 h 8" />
          <circle cx="32" cy="72" r="1.5" fill="currentColor" stroke="none" />
          <circle cx="128" cy="72" r="1.5" fill="currentColor" stroke="none" />
          <path d="M46 106h68M62 111h36" />
        </g>
      </>
    ),
  },
  change: {
    roman: "V",
    silhouettePaths: (
      <path d="M13.6 2.5 5.4 13.4h5.3l-1 8.1 8.9-11.1h-5.3l.3-7.9Z" />
    ),
    renderEngraving: () => (
      <>
        <circle cx="80" cy="58" r="42" {...HAIRLINE} />
        <circle cx="80" cy="58" r="31" strokeDasharray="5 4" {...HAIRLINE} />
        <path d="M88 16 62 56h19l-9 48 28-44H81l7-44Z" />
        <path d="M36 28 52 44M124 28l-16 16M24 62h18M118 62h18M40 94l14-14M120 94l-14-14M80 10v9M80 101v9" {...HAIRLINE} />
        <path d="M44 111h72" {...HAIRLINE} />
      </>
    ),
  },
} as const satisfies Record<StoryCardSuitKey, SuitArtworkSpec>;

/** Clean suit silhouette for `#2` Playing card center art or corner pip marks. */
export function StoryCardSuitSilhouette({
  suit,
  variant = "center",
  className,
}: {
  suit: StoryCardSuitKey;
  variant?: "center" | "pip";
  className?: string;
}) {
  const isPip = variant === "pip";
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      data-testid="story-card-suit-silhouette"
      data-suit={suit}
      data-variant={variant}
      fill="currentColor"
      fillOpacity={isPip ? 1 : 0.16}
      stroke={isPip ? "none" : "currentColor"}
      strokeWidth={isPip ? undefined : 1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("shrink-0", className)}
    >
      {STORY_CARD_SUIT_ARTWORK[suit].silhouettePaths}
    </svg>
  );
}

/** Fine-line illustrative SVG engraving for `#3` Engraved cards. */
export function StoryCardSuitEngraving({
  suit,
  className,
}: {
  suit: StoryCardSuitKey;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 160 120"
      aria-hidden="true"
      data-testid="story-card-suit-engraving"
      data-suit={suit}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.25}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("shrink-0", className)}
    >
      {STORY_CARD_SUIT_ARTWORK[suit].renderEngraving()}
    </svg>
  );
}

/** Single artwork dispatcher for `#2` Playing card silhouettes and `#3` Engraved art. */
export function StoryCardArtwork({
  suit,
  style,
  className,
}: {
  suit: StoryCardSuitKey;
  style: StoryCardStyle;
  className?: string;
}) {
  if (style === "engraved") {
    return <StoryCardSuitEngraving suit={suit} className={className} />;
  }
  return <StoryCardSuitSilhouette suit={suit} variant="center" className={className} />;
}
