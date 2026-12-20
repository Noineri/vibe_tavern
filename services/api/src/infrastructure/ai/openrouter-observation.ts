import { normalizeOpenRouterMoney } from "@vibe-tavern/domain";
import type { OpenRouterObservation, OpenRouterReceiptSink } from "./provider-execution-types.js";
import type { OpenRouterReceiptExpectation } from "../../domain/providers/openrouter-routing.js";

// ChatUsage: https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion
// The response schema does not expose a catalogue endpoint tag.
function money(value: string): string | undefined {
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match) return undefined;
  const fraction = match[2] ?? "";
  const exponent = Number(match[3] ?? "0");
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1024) return undefined;
  const digits = match[1]! + fraction;
  const point = match[1]!.length + exponent;
  const plain = point <= 0 ? `0.${"0".repeat(-point)}${digits}` : point >= digits.length
    ? digits + "0".repeat(point - digits.length) : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return normalizeOpenRouterMoney(plain.replace(/^0+(?=\d)/, ""));
}

const ARRAY = Symbol("array");
type Segment = string | typeof ARRAY;
type Container = { kind: "object" | "array"; path: Segment[]; state: "key" | "key-or-end" | "colon" | "value" | "value-or-end" | "comma-or-end"; key?: string; seen?: Set<string> };
const paths: Array<[Segment[], string]> = [
  [["id"], "id"], [["provider"], "provider"], [["service_tier"], "service_tier"],
  [["usage", "cost"], "usage.cost"], [["usage", "prompt_tokens"], "usage.prompt_tokens"],
  [["usage", "is_byok"], "usage.is_byok"], [["openrouter_metadata", "is_byok"], "metadata.is_byok"],
  [["usage", "prompt_tokens_details", "cached_tokens"], "usage.prompt_tokens_details.cached_tokens"],
  [["usage", "prompt_tokens_details", "cache_write_tokens"], "usage.prompt_tokens_details.cache_write_tokens"],
  ...["delta", "message"].flatMap((part): Array<[Segment[], string]> => [
    ...["content", "reasoning", "refusal"].map((field): [Segment[], string] => [["choices", ARRAY, part, field], "content"]),
    ...["name", "arguments"].map((field): [Segment[], string] => [["choices", ARRAY, part, "tool_calls", ARRAY, "function", field], "content"]),
  ]),
];

/** Validate incrementally while retaining only bounded receipt scalars and structural state. */
class Projection {
  private stack: Container[] = [];
  private root: "value" | "done" = "value";
  private mode: "normal" | "string" | "scalar" = "normal";
  private value = "";
  private field = "";
  private key = false;
  private overflow = false;
  private escape = false;
  private unicode = 0;
  private unicodeDigits = "";
  private failed = false;
  private firstContentAt: number | undefined;
  private substantiveContentAt: number | undefined;
  constructor(private readonly onValue: (path: string, value: string, quoted: boolean, at?: number) => void) {}
  private path(): Segment[] {
    const parent = this.stack.at(-1);
    if (!parent) return [];
    return [...parent.path, parent.kind === "array" ? ARRAY : parent.key ?? ""];
  }
  private completeValue(): void {
    const parent = this.stack.at(-1);
    if (parent) parent.state = "comma-or-end"; else this.root = "done";
  }
  private emit(quoted: boolean): void {
    if (this.key) {
      const top = this.stack.at(-1);
      if (!top) { this.failed = true; return; }
      if (!this.overflow) {
        try { top.key = JSON.parse(`"${this.value}"`) as string; } catch { this.failed = true; }
        const path = [...top.path, top.key];
        if (paths.some(([parts]) => path.length <= parts.length && path.every((part, index) => part === parts[index]))) {
          top.seen ??= new Set();
          if (top.seen.has(top.key!)) this.failed = true;
          else top.seen.add(top.key!);
        }
      } else top.key = undefined;
      top.state = "colon";
    } else {
      if (!quoted && !/^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)$/.test(this.value)) { this.failed = true; return; }
      if (this.field && !this.overflow) {
        if (quoted) {
          try {
            const decoded = JSON.parse(`"${this.value}"`) as string;
            this.onValue(this.field, decoded, true, this.firstContentAt);
            if (this.field === "content" && decoded.trim()) this.onValue("substantive-content", decoded, true, this.substantiveContentAt);
          } catch { this.failed = true; }
        } else this.onValue(this.field, this.value, false);
      } else if (this.field === "content" && this.firstContentAt !== undefined) {
        this.onValue("content", "content", true, this.firstContentAt);
        this.onValue("content-overflow", "", true);
      }
      this.completeValue();
    }
    this.value = "";
  }
  feed(text: string): void {
    for (let i = 0; i < text.length && !this.failed; i++) {
      const c = text[i]!;
      if (this.mode === "string") {
        if (this.field === "content" && this.substantiveContentAt === undefined) {
          let decoded = "";
          if (this.unicode) {
            this.unicodeDigits += c;
            if (this.unicode === 1 && /^[0-9a-f]{4}$/i.test(this.unicodeDigits)) decoded = String.fromCharCode(parseInt(this.unicodeDigits, 16));
          } else if (this.escape) {
            if (c === "u") this.unicodeDigits = "";
            else decoded = ({ b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" } as Record<string, string>)[c] ?? c;
          } else if (c !== "\\" && c !== '"') decoded = c;
          if (decoded.trim()) this.substantiveContentAt = Date.now();
        }
        if (this.unicode) { if (!/[0-9a-f]/i.test(c)) { this.failed = true; break; } this.unicode--; }
        else if (this.escape) { if (c === "u") this.unicode = 4; else if (!'"\\/bfnrt'.includes(c)) { this.failed = true; break; } this.escape = false; }
        else if (c === "\\") this.escape = true;
        else if (c === '"') { this.emit(true); this.mode = "normal"; continue; }
        else if (c.charCodeAt(0) < 32) { this.failed = true; break; }
        if (this.field === "content" && this.firstContentAt === undefined) this.firstContentAt = Date.now();
        if (this.key || this.field) { if (this.value.length < 4096) this.value += c; else this.overflow = true; }
        continue;
      }
      if (this.mode === "scalar") {
        if (!/[ \t\r\n,}\]]/.test(c)) { if (this.value.length < 4096) this.value += c; else this.overflow = true; continue; }
        if (this.overflow) { this.failed = true; break; }
        this.emit(false); this.mode = "normal"; i--; continue;
      }
      if (/[ \t\r\n]/.test(c)) continue;
      const top = this.stack.at(-1);
      if (top?.state === "colon") { if (c !== ":") this.failed = true; else top.state = "value"; continue; }
      if (top?.state === "comma-or-end") {
        if (c === ",") { top.state = top.kind === "object" ? "key" : "value"; continue; }
        if (c === (top.kind === "object" ? "}" : "]")) { this.stack.pop(); continue; }
        this.failed = true; continue;
      }
      if (top && (top.state === "key" || top.state === "key-or-end")) {
        if (c === "}" && top.state === "key-or-end") { this.stack.pop(); continue; }
        if (c !== '"') { this.failed = true; continue; }
        this.mode = "string"; this.key = true; this.field = ""; this.value = ""; this.overflow = false; this.escape = false; this.unicode = 0; continue;
      }
      if (top?.state === "value-or-end" && c === "]") { this.stack.pop(); continue; }
      if ((!top && this.root !== "value") || (top && top.state !== "value" && top.state !== "value-or-end")) { this.failed = true; continue; }
      const path = this.path();
      if (c === "{" || c === "[") {
        if (this.stack.length >= 64) { this.failed = true; continue; }
        this.completeValue();
        this.stack.push({ kind: c === "{" ? "object" : "array", path, state: c === "{" ? "key-or-end" : "value-or-end" });
        continue;
      }
      this.field = paths.find(([parts]) => parts.length === path.length && parts.every((part, index) => part === path[index]))?.[1] ?? "";
      this.key = false; this.value = ""; this.overflow = false; this.escape = false; this.unicode = 0; this.firstContentAt = undefined; this.substantiveContentAt = undefined;
      if (c === '"') this.mode = "string";
      else { this.mode = "scalar"; this.value = c; }
    }
  }
  finish(): boolean {
    if (this.mode === "scalar" && !this.overflow) { this.emit(false); this.mode = "normal"; }
    return !this.failed && this.mode === "normal" && this.stack.length === 0 && this.root === "done";
  }
}

function mergeReceipt(receipt: OpenRouterObservation, evidence: OpenRouterObservation): void {
  const first = receipt.firstResponseAt;
  const mismatch = receipt.pinMismatch === true || evidence.pinMismatch === true;
  Object.assign(receipt, evidence, { sentAt: receipt.sentAt });
  if (first !== undefined) receipt.firstResponseAt = first;
  if (mismatch) receipt.pinMismatch = true;
}

export function observeOpenRouterResponse(
  response: Response, observations: OpenRouterObservation[], sentAt: number, expectation?: OpenRouterReceiptExpectation,
  meter?: { settle: OpenRouterReceiptSink; signal?: AbortSignal },
  cache?: Pick<OpenRouterObservation, "cachePolicy" | "cacheRequestTtl" | "cachePrefixIdentity" | "cacheRouteTag">,
): Response {
  if (!response.ok || !response.body) return response;
  let receipt: OpenRouterObservation = { sentAt, ...cache };
  observations.push(receipt);
  // The diagnostics array merges IDs across responses; settlement must never
  // borrow receipt fields from another actual dispatch.
  const dispatchReceipt: OpenRouterObservation | undefined = meter ? { sentAt, ...cache } : undefined;
  let candidate: OpenRouterObservation = { sentAt };
  const providers = new Set<string>();
  const tiers = new Set<string>();
  const byok = new Set<boolean>();
  let candidateByok = new Set<boolean>();
  const sse = response.headers.get("content-type")?.toLowerCase().includes("text/event-stream") ?? false;
  let firstStreamContentAt: number | undefined;
  let candidateContentAt: number | undefined;
  let candidateContentOverflow = false;
  let timingUntrustworthy = false;
  let mixedGenerations = false;
  const assign = (path: string, value: string, quoted: boolean, at?: number) => {
    if (path === "id" && quoted && value) candidate.generationId = value;
    else if (path === "provider" && quoted && value) candidate.provider = value;
    else if (path === "service_tier" && quoted && value) { candidate.serviceTier = value; if (expectation?.tier) candidate.pinMismatch = (value === "fast" ? "priority" : value) !== expectation.tier; }
    else if ((path === "usage.is_byok" || path === "metadata.is_byok") && !quoted && (value === "true" || value === "false")) candidateByok.add(value === "true");
    else if (path === "usage.cost" && (quoted || value !== "null")) { const cost = money(value); if (cost !== undefined) candidate.cost = cost; }
    else if (["usage.prompt_tokens", "usage.prompt_tokens_details.cached_tokens", "usage.prompt_tokens_details.cache_write_tokens"].includes(path) && !quoted && /^(0|[1-9]\d*)$/.test(value)) {
      const count = Number(value); if (!Number.isSafeInteger(count)) return;
      if (path === "usage.prompt_tokens") candidate.inputTokens = count;
      else if (path.endsWith("cached_tokens")) candidate.cacheReadTokens = count;
      else candidate.cacheWriteTokens = count;
    } else if (path === "content" && quoted && value && candidate.firstResponseAt === undefined) candidate.firstResponseAt = at ?? Date.now();
    else if (path === "substantive-content" && candidateContentAt === undefined) candidateContentAt = at;
    else if (path === "content-overflow") candidateContentOverflow = true;
  };
  const publish = () => {
    const sameGeneration = !dispatchReceipt || !candidate.generationId || !dispatchReceipt.generationId || candidate.generationId === dispatchReceipt.generationId;
    if (!sameGeneration) mixedGenerations = true;
    if (sameGeneration) {
      for (const value of candidateByok) byok.add(value);
      if (candidate.provider) providers.add(candidate.provider);
      if (candidate.serviceTier) tiers.add(candidate.serviceTier === "fast" ? "priority" : candidate.serviceTier);
      if (sse && firstStreamContentAt === undefined) {
        if (candidateContentOverflow) timingUntrustworthy = true;
        if (candidateContentAt !== undefined) firstStreamContentAt = candidateContentAt;
      }
    }
    if (candidate.provider && expectation?.providerName && expectation.knownProviderNames?.includes(candidate.provider)
      && candidate.provider !== expectation.providerName) candidate.pinMismatch = true;
    if (dispatchReceipt && sameGeneration) {
      mergeReceipt(dispatchReceipt, candidate);
    }
    if (candidate.generationId) {
      const existing = observations.find((entry) => entry !== receipt && entry.generationId === candidate.generationId);
      if (existing) {
        observations.splice(observations.indexOf(receipt), 1);
        mergeReceipt(existing, receipt);
        receipt = existing;
      }
    }
    mergeReceipt(receipt, candidate);
    if (byok.size === 1) {
      const value = byok.has(true);
      receipt.isByok = value;
      if (dispatchReceipt) dispatchReceipt.isByok = value;
    } else if (byok.size > 1) {
      delete receipt.isByok;
      if (dispatchReceipt) delete dispatchReceipt.isByok;
    }
  };
  let settled = false;
  const settle = () => {
    if (!meter || settled) return;
    settled = true;
    meter.signal?.removeEventListener("abort", settle);
    if (dispatchReceipt && Object.keys(dispatchReceipt).length > 1) {
      const routeProven = !mixedGenerations && expectation?.providerTierUnambiguous === true && providers.size === 1 && tiers.size === 1
        && providers.has(expectation.providerName ?? "") && tiers.has(expectation.tier ?? "") && dispatchReceipt.pinMismatch !== true;
      if (cache && routeProven && ((dispatchReceipt.cacheWriteTokens ?? 0) > 0 || (dispatchReceipt.cacheReadTokens ?? 0) > 0)) {
        dispatchReceipt.cacheEventAt = (dispatchReceipt.cacheWriteTokens ?? 0) > 0 && !timingUntrustworthy && firstStreamContentAt !== undefined && firstStreamContentAt >= sentAt
          ? firstStreamContentAt : sentAt;
      }
      // Only an ok response with a body reaches the observation path (the guard at the top), so
      // every receipt settled here answers with a successful HTTP response — even when a stream
      // is aborted before usage arrives.
      meter.settle(dispatchReceipt, { ok: true });
    }
  };
  if (meter?.signal?.aborted) settle();
  else meter?.signal?.addEventListener("abort", settle, { once: true });
  let projection = new Projection(assign);
  let prefix = "";
  let data = false;
  let skipLf = false;
  let disabled = false;
  const decoder = new TextDecoder();
  const lineEnd = () => {
    if (data) projection.feed("\n");
    else if (prefix === "") {
      if (projection.finish()) publish();
      candidate = { sentAt }; candidateByok = new Set(); candidateContentAt = undefined; candidateContentOverflow = false; projection = new Projection(assign);
    }
    prefix = ""; data = false;
  };
  const inspect = (text: string) => {
    if (!sse) { projection.feed(text); return; }
    for (const c of text) {
      if (skipLf) { skipLf = false; if (c === "\n") continue; }
      if (c === "\r") { lineEnd(); skipLf = true; continue; }
      if (c === "\n") { lineEnd(); continue; }
      if (data) projection.feed(c);
      else if (prefix.length < 6) { prefix += c; if (prefix === "data:") data = true; }
    }
  };
  const safelyInspect = (text: string) => {
    if (disabled) return;
    try { inspect(text); } catch { disabled = true; }
  };
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (part.done) {
          safelyInspect(decoder.decode());
          if (!sse && !disabled) { try { if (projection.finish()) publish(); } catch { disabled = true; } }
          settle();
          controller.close(); return;
        }
        safelyInspect(decoder.decode(part.value, { stream: true })); controller.enqueue(part.value);
      } catch (error) { settle(); controller.error(error); }
    },
    async cancel(reason) { settle(); await reader.cancel(reason); },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
