import { validation } from "../../shared/errors.js";

/** Shared transport mechanics only; each service owns its payload contract. */
export function encodeCursorToken(payload: object): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/** Preserve legacy feed/detail decoding; stricter transports validate first. */
export function decodeCursorToken(raw: string, what: string): unknown {
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw validation(`${what} is not a valid cursor token.`);
  }
}
