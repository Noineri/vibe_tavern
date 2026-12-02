import {
  siwcHelperResponsesBodySchema,
  type ProviderErrorCategory, type SiwcHelperFailure, type SiwcHelperResponseEvent, type SiwcHelperResponsesBody,
} from "@vibe-tavern/api-contracts";
import { CHATGPT_PLAN_ENDPOINT, normalizeProviderType } from "@vibe-tavern/domain";
import { cancelled } from "../../shared/errors.js";
import { assertSiwcOwnerAdmission } from "../../domain/mobile-access/mobile-auth.js";
import type { ProviderFetch } from "../../domain/providers/provider-fetch-factory.js";
import { OpenAiPlanInvocationError, sanitizeOpenAiPlanResponsesRequest } from "../../domain/providers/siwc/openai-plan-invocation.js";
import { ProviderExecutionError } from "./provider-execution-types.js";
import { createOpenAiPlanResponsesModel } from "./openai-plan-model-wrapper.js";

export type SiwcHelperGenerate = (
  linkId: string, body: SiwcHelperResponsesBody, emit: (frame: SiwcHelperResponseEvent) => void, fail: (reason: SiwcHelperFailure) => void,
) => () => void;

const FAILURE: Record<Exclude<SiwcHelperFailure, "cancelled">, [ProviderErrorCategory, string]> = {
  needs_sign_in: ["plan_authorization", "Sign in again on the device running the ChatGPT helper."],
  permission_required: ["plan_consent_required", "The ChatGPT helper account has not granted plan use."],
  plan_usage_limit: ["plan_usage_limit", "The ChatGPT plan usage limit was reached."],
  plan_ineligible: ["plan_ineligible", "This account is not eligible for ChatGPT plan use."],
  unsupported_request: ["plan_unsupported", "This request is not supported via the ChatGPT plan route."],
  provider_unavailable: ["plan_provider_unavailable", "The provider did not finish the ChatGPT plan request."],
  helper_unavailable: ["plan_helper_unavailable", "The ChatGPT helper is not connected. Reconnect the helper before trying again."],
};
const encoder = new TextEncoder();
const STREAM_BUFFER_BYTES = 512 * 1024;

function helperFailure(reason: SiwcHelperFailure): Error {
  if (reason === "cancelled") return cancelled("The ChatGPT helper request was cancelled.");
  const [category, message] = FAILURE[reason];
  return new ProviderExecutionError(message, category, normalizeProviderType("openai"));
}

/** A virtual fetch boundary for the SAME SDK model. No request URL, header, or HTTP envelope crosses the socket. */
export function createSiwcHelperTransportFetch(linkId: string, generate: SiwcHelperGenerate): ProviderFetch {
  return Object.assign(async (input: Parameters<ProviderFetch>[0], init?: RequestInit) => {
    assertSiwcOwnerAdmission();
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== `${CHATGPT_PLAN_ENDPOINT}/responses` || init?.method !== "POST" || typeof init.body !== "string") {
      throw new OpenAiPlanInvocationError("unsupported_request");
    }
    const parsed = siwcHelperResponsesBodySchema.safeParse(JSON.parse(sanitizeOpenAiPlanResponsesRequest(init.body)));
    if (!parsed.success) throw helperFailure("unsupported_request");
    const signal = init.signal;
    signal?.throwIfAborted();
    let closed = false;
    let stop: (() => void) | undefined;
    let release: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const finish = () => {
          if (closed) return false;
          closed = true;
          signal?.removeEventListener("abort", abort);
          return true;
        };
        const abort = () => {
          if (!finish()) return;
          stop?.();
          controller.error(signal?.reason ?? helperFailure("cancelled"));
        };
        release = () => { if (finish()) stop?.(); };
        signal?.addEventListener("abort", abort, { once: true });
        stop = generate(linkId, parsed.data, (event) => {
          if (closed) return;
          const chunk = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
          if (chunk.byteLength > (controller.desiredSize ?? 0)) {
            finish();
            stop?.();
            controller.error(helperFailure("helper_unavailable"));
            return;
          }
          controller.enqueue(chunk);
          if (event.type === "response.completed" && finish()) controller.close();
        }, (reason) => { if (finish()) controller.error(helperFailure(reason)); });
      },
      cancel() { release?.(); },
    }, { highWaterMark: STREAM_BUFFER_BYTES, size: (chunk) => chunk?.byteLength ?? 0 });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }, { preconnect: (_url: Parameters<ProviderFetch["preconnect"]>[0]) => undefined });
}

export function createSiwcHelperPlanModel(model: string, linkId: string, generate: SiwcHelperGenerate) {
  return createOpenAiPlanResponsesModel({ model, transportFetch: createSiwcHelperTransportFetch(linkId, generate) });
}
