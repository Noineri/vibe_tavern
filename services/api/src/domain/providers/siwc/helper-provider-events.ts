import {
  SIWC_HELPER_MAX_FRAME_BYTES, siwcHelperResponseEventSchema,
  type SiwcHelperFailure, type SiwcHelperResponseEvent, type SiwcHelperResponsesBody,
} from "@vibe-tavern/api-contracts";
import { CHATGPT_PLAN_ENDPOINT } from "@vibe-tavern/domain";
import { EventSourceParserStream } from "eventsource-parser/stream";
import type { ProviderFetch } from "../provider-fetch-factory.js";
import type { OpenAiPlanCatalog, OpenAiPlanCatalogFailure } from "./openai-plan-models.js";
import type { OpenAiPlanInvocation } from "./openai-plan-invocation.js";
import { classifyProviderError } from "../../../infrastructure/ai/provider-error-classifier.js";

export interface SiwcHelperProviderOperations {
  check(accountId: string): Promise<SiwcHelperFailure | null>;
  list(accountId: string, signal: AbortSignal): Promise<{ models: { id: string; label: string }[] } | SiwcHelperFailure>;
  generate(accountId: string, body: SiwcHelperResponsesBody, signal: AbortSignal, emit: (event: SiwcHelperResponseEvent) => void): Promise<SiwcHelperFailure | null>;
}

function catalogFailure(reason: OpenAiPlanCatalogFailure): SiwcHelperFailure {
  if (reason === "needs_sign_in" || reason === "terminal_grant") return "needs_sign_in";
  if (reason === "permission_required") return reason;
  return "provider_unavailable";
}

function providerFailure(error: unknown): SiwcHelperFailure {
  switch (classifyProviderError(error)) {
    case "plan_authorization": case "authentication": return "needs_sign_in";
    case "plan_consent_required": return "permission_required";
    case "plan_usage_limit": return "plan_usage_limit";
    case "plan_ineligible": return "plan_ineligible";
    case "plan_unsupported": case "invalid_request": return "unsupported_request";
    default: return "provider_unavailable";
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : undefined;
}

function pick(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  const obj = record(value);
  if (obj === undefined) return undefined;
  return Object.fromEntries(keys.map((key) => [key, obj[key]] as const).filter(([, field]) =>
    field === null || typeof field === "string" || typeof field === "number" || typeof field === "boolean"));
}

function projectUsage(value: unknown): Record<string, unknown> | undefined {
  const counts = pick(value, ["input_tokens", "output_tokens", "total_tokens"]);
  if (!counts) return undefined;
  const raw = record(value);
  return { ...counts, input_tokens_details: pick(raw?.input_tokens_details, ["cached_tokens", "cache_write_tokens"]),
    output_tokens_details: pick(raw?.output_tokens_details, ["reasoning_tokens"]) };
}

/** Project only fields consumed by VT's text/tool stream. Drop request echoes and raw provider diagnostics. */
function project(value: Record<string, unknown>): SiwcHelperResponseEvent | null {
  const fields = pick(value, ["type", "sequence_number", "output_index", "content_index", "summary_index", "item_id", "delta", "text", "arguments", "input", "refusal"]);
  const rawItem = record(value.item);
  if (rawItem && !["message", "reasoning", "function_call", "custom_tool_call"].includes(String(rawItem.type))) return null;
  const item = pick(rawItem, ["id", "type", "phase", "name", "call_id", "arguments", "input", "encrypted_content", "status"]);
  if (item?.type === "message" && value.type === "response.output_item.done") item.content = [];
  const response = pick(value.response, ["id", "created_at", "model"]);
  const usage = projectUsage(record(value.response)?.usage);
  const clean = JSON.parse(JSON.stringify({ ...fields, item, response: response && { ...response, usage } }));
  const parsed = siwcHelperResponseEventSchema.safeParse(clean);
  return parsed.success ? parsed.data : null;
}

export function createSiwcHelperProviderOperations(deps: {
  invocation: OpenAiPlanInvocation; catalog: OpenAiPlanCatalog; fetch: ProviderFetch;
}): SiwcHelperProviderOperations {
  const binding = (accountId: string) => ({ kind: "local" as const, accountId });
  return {
    async check(accountId) {
      const result = await deps.catalog.checkBinding(binding(accountId));
      return result.ready ? null : catalogFailure(result.reason);
    },
    async list(accountId, signal) {
      signal.throwIfAborted();
      // Pass the socket's lifetime into the actual fetch as well as the existing account-cancel lease.
      const fetch: ProviderFetch = Object.assign((url: Parameters<ProviderFetch>[0], init?: RequestInit) => {
        signal.throwIfAborted();
        return deps.fetch(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
      }, { preconnect: deps.fetch.preconnect });
      const result = await deps.catalog.listModels(binding(accountId), fetch);
      signal.throwIfAborted();
      return result.ok ? { models: result.models.map(({ id, label }) => ({ id, label })) } : catalogFailure(result.reason);
    },
    async generate(accountId, body, signal, emit) {
      try {
        const send = deps.invocation.transportFetch(accountId, deps.fetch);
        const response = await send(`${CHATGPT_PLAN_ENDPOINT}/responses`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
        });
        if (!response.ok) {
          let data: unknown;
          try { data = await response.json(); } catch { data = undefined; }
          return providerFailure({ data, statusCode: response.status });
        }
        if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
          await response.body?.cancel();
          return "provider_unavailable";
        }
        const stream = response.body.pipeThrough(new TextDecoderStream())
          .pipeThrough(new EventSourceParserStream({ maxBufferSize: SIWC_HELPER_MAX_FRAME_BYTES, onError: "terminate" }));
        for await (const { data } of stream) {
          signal.throwIfAborted();
          if (data === "[DONE]") break;
          const value = record(JSON.parse(data));
          if (!value) return "provider_unavailable";
          if (value.type === "response.failed" || value.type === "error") return providerFailure({ data: value });
          if (value.type === "response.incomplete") return "provider_unavailable";
          const event = project(value);
          if (event) emit(event);
          if (event?.type === "response.completed") return null;
        }
        return "provider_unavailable";
      } catch (error) {
        return signal.aborted ? "cancelled" : providerFailure(error);
      }
    },
  };
}
