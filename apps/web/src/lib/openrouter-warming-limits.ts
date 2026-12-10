/**
 * Client-side helpers for the OpenRouter warming spend/time limits (ORR-64).
 *
 * The stored shape is a plain decimal string (`warmingLimitUsd`) and a whole
 * minutes string (`warmingLimitMinutes`). The SINGLE validation source is the
 * server schema (`openRouterModelPreferenceSchema` in
 * `packages/api-contracts/src/schemas/provider-schema.ts`); these helpers
 * only mirror its positive-value rules on the client so the warming toggle
 * can gate on draft input before anything is sent. Displays follow the active
 * locale (RU uses a comma decimal separator — AD-022); storage is always the
 * canonical dot form.
 */
import { isPositiveOpenRouterDecimal } from "@vibe-tavern/domain";

/** Shown (never saved) until the user commits a limit for the model. */
export const WARMING_DEFAULT_LIMIT_USD = "0.10";
export const WARMING_DEFAULT_LIMIT_MINUTES = "30";

const WHOLE_MINUTES_PATTERN = /^[1-9][0-9]*$/;

/** Client mirror of the server's bounded whole-attempts rule. */
export function isValidWarmingLimitAttempts(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 99;
}

/** Client mirror of the server's positive whole-minutes rule. */
export function isValidWarmingLimitMinutes(value: string): boolean {
  return WHOLE_MINUTES_PATTERN.test(value);
}

/**
 * Accept the user's decimal separator (dot or comma — never both, which
 * reads as a thousands separator) and canonicalize to the stored dot form.
 * Returns null for anything the server schema would reject.
 */
export function parseLocalizedWarmingUsd(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes(",") && trimmed.includes(".")) return null;
  const canonical = trimmed.replace(",", ".");
  return isPositiveOpenRouterDecimal(canonical) ? canonical : null;
}

/** Render a canonical stored amount with the locale's decimal separator. */
export function formatWarmingUsdForLocale(canonical: string, locale: string): string {
  if (locale.toLowerCase().startsWith("ru")) return canonical.replace(".", ",");
  return canonical;
}
