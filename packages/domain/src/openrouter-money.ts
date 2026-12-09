const DECIMAL = /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/;

export function isOpenRouterMoney(value: unknown): value is string {
  return typeof value === "string" && DECIMAL.test(value);
}

export function isPositiveOpenRouterDecimal(value: unknown): value is string {
  return isOpenRouterMoney(value) && /[1-9]/.test(value);
}

/** OpenRouter monetary values are non-negative, plain decimal strings. */
export function normalizeOpenRouterMoney(value: string): string {
  if (!DECIMAL.test(value)) throw new Error("Invalid OpenRouter money");
  const [whole, fraction = ""] = value.split(".");
  const trimmed = fraction.replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : whole!;
}

function parts(value: string): { digits: bigint; scale: number } {
  const [whole, fraction = ""] = normalizeOpenRouterMoney(value).split(".");
  return { digits: BigInt(`${whole}${fraction}`), scale: fraction.length };
}

function format(digits: bigint, scale: number): string {
  const padded = digits.toString().padStart(scale + 1, "0");
  return normalizeOpenRouterMoney(scale ? `${padded.slice(0, -scale)}.${padded.slice(-scale)}` : padded);
}

export function compareOpenRouterMoney(left: string, right: string): number {
  const a = parts(left); const b = parts(right);
  const scale = Math.max(a.scale, b.scale);
  const x = a.digits * 10n ** BigInt(scale - a.scale);
  const y = b.digits * 10n ** BigInt(scale - b.scale);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function sumOpenRouterMoney(values: readonly string[]): string {
  const entries = values.map(parts);
  const scale = entries.reduce((max, entry) => Math.max(max, entry.scale), 0);
  return format(entries.reduce((sum, entry) => sum + entry.digits * 10n ** BigInt(scale - entry.scale), 0n), scale);
}

export function multiplyOpenRouterMoney(value: string, units: number): string {
  if (!Number.isSafeInteger(units) || units < 0) throw new Error("Invalid OpenRouter money multiplier");
  const { digits, scale } = parts(value);
  return format(digits * BigInt(units), scale);
}

/** Subtract without introducing signed money into the non-negative decimal contract. */
export function subtractOpenRouterMoney(left: string, right: string): string {
  const a = parts(left); const b = parts(right);
  const scale = Math.max(a.scale, b.scale);
  const digits = a.digits * 10n ** BigInt(scale - a.scale) - b.digits * 10n ** BigInt(scale - b.scale);
  if (digits < 0n) throw new Error("Negative OpenRouter money difference");
  return format(digits, scale);
}

export function openRouterPricePerMillion(value: string): string {
  const { digits, scale } = parts(value);
  return scale >= 6 ? format(digits, scale - 6) : format(digits * 10n ** BigInt(6 - scale), 0);
}
