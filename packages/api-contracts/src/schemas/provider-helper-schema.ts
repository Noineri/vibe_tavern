import { isProviderPlanBindingId } from "@vibe-tavern/domain";
import { z } from "zod";

export const SIWC_HELPER_PROTOCOL_VERSION = 1;
export const SIWC_HELPER_SOCKET_PATH = "/siwc-helper/v1";
export const SIWC_HELPER_MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const siwcHelperPortSchema = z.number().int().min(1).max(65_535);
export const siwcHelperCodeSchema = z.uuidv4();
const id = z.string().refine(isProviderPlanBindingId);
const label = z.string().trim().min(1).max(256);
const until = z.number().int().nonnegative();
const binding = { linkId: id, epoch: id };
const request = { ...binding, requestId: id };
const version = { v: z.literal(SIWC_HELPER_PROTOCOL_VERSION) };

export const siwcHeadlessPairingRequestSchema = z.strictObject({ linkId: id.optional() });
export const siwcHelperLinkParamsSchema = z.strictObject({ linkId: id });
export const siwcHelperRevokedSchema = z.strictObject({ revoked: z.literal(true) });
export const siwcHeadlessPairingSchema = z.strictObject({
  linkId: id, code: siwcHelperCodeSchema, expiresAt: until,
  helperPort: siwcHelperPortSchema, instanceId: id, displayLabel: label,
});
export type SiwcHeadlessPairing = z.infer<typeof siwcHeadlessPairingSchema>;

export const siwcLocalHelperConnectSchema = z.strictObject({
  accountId: id, code: siwcHelperCodeSchema, forwardPort: siwcHelperPortSchema, linkId: id.optional(),
});
export const siwcHelperAttemptParamsSchema = z.strictObject({ attemptId: id });
export const siwcLocalHelperOfferSchema = siwcHelperAttemptParamsSchema.extend({
  linkId: id, instanceId: id, displayLabel: label, expiresAt: until,
});
export const siwcLocalHelperApprovalSchema = z.strictObject({
  accountId: id, instanceId: id, allowPromptTransfer: z.literal(true),
});
export const siwcLocalHelperConnectedSchema = z.strictObject({ linkId: id, connected: z.literal(true) });
export const siwcLocalHelperCancelledSchema = z.strictObject({ cancelled: z.literal(true) });
export type SiwcLocalHelperConnect = z.infer<typeof siwcLocalHelperConnectSchema>;
export type SiwcLocalHelperOffer = z.infer<typeof siwcLocalHelperOfferSchema>;
export type SiwcLocalHelperApproval = z.infer<typeof siwcLocalHelperApprovalSchema>;
export type SiwcLocalHelperConnected = z.infer<typeof siwcLocalHelperConnectedSchema>;

const text = z.string();
const jsonObject = z.record(z.string(), z.json());
const model = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
const format = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text") }),
  z.strictObject({ type: z.literal("json_object") }),
  z.strictObject({ type: z.literal("json_schema"), name: id, description: text.optional(), schema: jsonObject, strict: z.boolean().optional() }),
]);
const toolFormat = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text") }),
  z.strictObject({ type: z.literal("grammar"), syntax: z.enum(["lark", "regex"]), definition: text }),
]);
const tools = z.array(z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("function"), name: id, description: text.optional(), parameters: jsonObject.nullable(), strict: z.boolean().nullable().optional() }),
  z.strictObject({ type: z.literal("custom"), name: id, description: text.optional(), format: toolFormat.optional() }),
])).max(256);
const toolSelection = z.strictObject({ type: z.enum(["function", "custom", "tool"]), name: id });
const toolChoice = z.union([
  z.enum(["auto", "none", "required"]), toolSelection,
  z.strictObject({ type: z.literal("allowed_tools"), mode: z.enum(["auto", "required"]), tools: z.array(toolSelection).max(256) }),
]);
const inputText = z.strictObject({ type: z.literal("input_text"), text });
const messagePart = z.discriminatedUnion("type", [
  inputText,
  z.strictObject({ type: z.literal("output_text"), text, annotations: z.array(jsonObject).optional() }),
  z.strictObject({ type: z.literal("input_image"), image_url: text.regex(/^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/), detail: z.enum(["auto", "low", "high", "original"]).optional() }),
]);
const status = z.enum(["in_progress", "completed", "incomplete"]).optional();
const inputItem = z.union([
  z.strictObject({ type: z.literal("message").optional(), id: id.optional(), status, role: z.enum(["developer", "user", "assistant"]), content: z.union([text, z.array(messagePart).max(4096)]) }),
  z.strictObject({ type: z.literal("function_call"), id: id.optional(), call_id: id, name: id, arguments: text, status }),
  z.strictObject({ type: z.literal("custom_tool_call"), id: id.optional(), call_id: id, name: id, input: text, status }),
  z.strictObject({ type: z.enum(["function_call_output", "custom_tool_call_output"]), id: id.optional(), call_id: id, output: z.union([text, z.array(inputText).max(4096)]), status }),
  z.strictObject({ type: z.literal("reasoning"), id: id.optional(), summary: z.array(z.strictObject({ type: z.literal("summary_text"), text })), encrypted_content: text.nullish(), status }),
  z.strictObject({ type: z.literal("additional_tools"), role: z.literal("developer"), tools }),
]);

/** The helper accepts only the assembled Responses subset, never a URL, key, HTTP request, or tool executor. */
export const siwcHelperResponsesBodySchema = z.strictObject({
  model, input: z.array(inputItem).max(8192), store: z.literal(false), stream: z.literal(true),
  instructions: text.optional(), tools: tools.optional(), tool_choice: toolChoice.optional(), parallel_tool_calls: z.boolean().optional(),
  include: z.array(z.literal("reasoning.encrypted_content")).max(1).optional(),
  reasoning: z.strictObject({ effort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(), summary: z.enum(["auto", "concise", "detailed"]).optional() }).optional(),
  text: z.strictObject({ format: format.optional(), verbosity: z.enum(["low", "medium", "high"]).optional() }).optional(),
});

export const siwcHelperCommandSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...version, kind: z.literal("offer"), ...binding, instanceId: id, displayLabel: label, expiresAt: until, reconnect: z.boolean() }),
  z.strictObject({ ...version, kind: z.literal("ready"), ...binding }),
  z.strictObject({ ...version, kind: z.literal("check"), ...request }),
  z.strictObject({ ...version, kind: z.literal("list_models"), ...request }),
  z.strictObject({ ...version, kind: z.literal("generate"), ...request, body: siwcHelperResponsesBodySchema }),
  z.strictObject({ ...version, kind: z.literal("cancel"), ...request }),
]);

const responseEventType = z.enum([
  "response.created", "response.in_progress", "response.completed",
  "response.output_item.added", "response.output_item.done", "response.content_part.added", "response.content_part.done",
  "response.output_text.delta", "response.output_text.done", "response.refusal.delta", "response.refusal.done",
  "response.reasoning_summary_part.added", "response.reasoning_summary_part.done",
  "response.reasoning_summary_text.delta", "response.reasoning_summary_text.done",
  "response.function_call_arguments.delta", "response.function_call_arguments.done",
  "response.custom_tool_call_input.delta", "response.custom_tool_call_input.done",
]);

/** Provider events are projected on the helper before serialization; failures have their own typed frame. */
export const siwcHelperResponseEventSchema = z.strictObject({
  type: responseEventType,
  sequence_number: until.optional(), output_index: until.optional(), content_index: until.optional(), summary_index: until.optional(),
  item_id: id.optional(), delta: text.optional(), text: text.optional(), arguments: text.optional(), input: text.optional(), refusal: text.optional(),
  part: jsonObject.optional(), item: jsonObject.optional(), response: jsonObject.optional(),
});

export const siwcHelperFailureSchema = z.enum([
  "needs_sign_in", "permission_required", "plan_usage_limit", "plan_ineligible", "unsupported_request",
  "provider_unavailable", "helper_unavailable", "cancelled",
]);
export const siwcHelperEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...version, kind: z.literal("pair"), code: siwcHelperCodeSchema, sourceId: id, displayLabel: label }),
  z.strictObject({ ...version, kind: z.literal("approve"), ...binding, instanceId: id }),
  z.strictObject({ ...version, kind: z.literal("checked"), ...request }),
  z.strictObject({ ...version, kind: z.literal("models"), ...request, models: z.array(z.strictObject({ id: model, label })).max(1024) }),
  z.strictObject({ ...version, kind: z.literal("response_event"), ...request, sequence: until, event: siwcHelperResponseEventSchema }),
  z.strictObject({ ...version, kind: z.literal("failed"), ...request, reason: siwcHelperFailureSchema }),
]);

export type SiwcHelperCommand = z.infer<typeof siwcHelperCommandSchema>;
export type SiwcHelperEvent = z.infer<typeof siwcHelperEventSchema>;
export type SiwcHelperFailure = z.infer<typeof siwcHelperFailureSchema>;
export type SiwcHelperResponsesBody = z.infer<typeof siwcHelperResponsesBodySchema>;
export type SiwcHelperResponseEvent = z.infer<typeof siwcHelperResponseEventSchema>;

const encoder = new TextEncoder();

function boundedDepth(value: unknown, depth: number): boolean {
  if (value === null || typeof value !== "object") return true;
  if (depth >= 32) return false;
  return Object.values(value).every((child: unknown) => boundedDepth(child, depth + 1));
}

/** Socket input is untrusted even on loopback. Bound bytes and nesting before schema recursion. */
export function decodeSiwcHelperFrame<T>(schema: z.ZodType<T>, message: unknown): T | null {
  if (typeof message !== "string" || message.length > SIWC_HELPER_MAX_FRAME_BYTES || encoder.encode(message).length > SIWC_HELPER_MAX_FRAME_BYTES) return null;
  try {
    const value: unknown = JSON.parse(message);
    if (!boundedDepth(value, 0)) return null;
    const frame = schema.safeParse(value);
    return frame.success ? frame.data : null;
  } catch {
    return null;
  }
}
