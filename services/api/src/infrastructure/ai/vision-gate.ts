/**
 * Vision gate — converts image/video attachments into AI SDK content parts.
 *
 * Routing is decided by the PRIMARY model's vision capability, NOT by whether
 * a description exists (the description is only consulted on the non-vision
 * path). This asymmetry is what makes vision/non-vision model switching safe:
 *
 *  • Vision primary  → images are sent as ImageParts (pixels). Under the
 *    Always mode (or the legacy unset setting) a description is ALSO generated
 *    in parallel for a future non-vision reroll, but on the vision path the
 *    description is intentionally ignored — the vision model wants pixels.
 *  • Non-vision primary → the image must have been described first (by the
 *    configured description target — the profile's own visionModel while the
 *    global setting is unset, or the adopted global target since NI-31); this
 *    gate sends only the textual description. A raw undescribed image reaching
 *    the non-vision path means no route could deliver it →
 *    VisionNotSupportedError on the current turn (with the policy's honest
 *    reason when the gate config carries one), or a text note for an earlier
 *    message (CA-1g).
 *
 * The catalog's image capability badge stays an IMAGE fact: videos follow the
 * established image route unchanged, and nothing here infers video support
 * from that badge (NI-31).
 *
 * `describeAttachments` (the parallel/first describe step) lives here too; the
 * executor calls it and persists descriptions before/assembling each turn.
  * forks: 1 — infrastructure/ai/stt-gate.ts.
*/

import type { Attachment, ProviderAuthorization } from "@vibe-tavern/domain";
import { COAUTHOR_TRANSPORT, PROVIDER_AUTH_KIND, isTextMime, log, resolveProviderAuthorization } from "@vibe-tavern/domain";
import type { ImagePart, TextPart } from "ai";
import type { SdkMessage } from "./provider-executor-utils.js";
import type { ProviderFetch } from "../../domain/providers/provider-fetch-factory.js";
import type { ImageUnavailableReason } from "../../domain/providers/image-description-target.js";
import { prepareImageForVision } from "../../shared/image-compress.js";
import { VoiceTranscribeUnavailableError } from "./stt-gate.js";
import type { AppDb } from "@vibe-tavern/db";
import { resolveSystemPrompt } from "../../domain/ai-assistant/ai-assistant-prompts.js";
import { splitReasoningFromText, type ReasoningSplitState } from "../../domain/ai-assistant/reasoning-split.js";

// ---------------------------------------------------------------------------
// Vision describe prompt resolution
// ---------------------------------------------------------------------------

// `vision_describe` is a real AiAssistantMode, so its prompt resolves through
// the SAME fallback chain as the other modes (preset override → default .md),
// via the shared `resolveSystemPrompt`. This kills the duplicate candidate-path
// list + cache that used to live here, leaving a single source of truth for
// where prompt .md files are loaded from.

/**
 * Resolve the vision describe system prompt via the service-prompt profile
 * chain (active profile `vision_describe` override → default
 * `vision-describe-ai-prompt.md`).
 */
export async function resolveVisionDescribePrompt(db: AppDb): Promise<string> {
  const { prompt } = await resolveSystemPrompt(db, "vision_describe");
  return prompt;
}

/**
 * Strip model reasoning (<think>…</think>, reasoning markers) from a complete
 * (non-streaming) generated description. Reuses the assistant's splitter so the
 * describe path benefits from the same reasoning hygiene as the assistant modal.
 */
function stripReasoning(fullText: string): string {
  const state: ReasoningSplitState = {
    buffer: "",
    insideThinkTag: false,
  };
  let text = "";
  for (const chunk of splitReasoningFromText(state, fullText)) {
    if (chunk.type === "text" && chunk.text) text += chunk.text;
  }
  for (const chunk of splitReasoningFromText(state, "", { flush: true })) {
    if (chunk.type === "text" && chunk.text) text += chunk.text;
  }
  return text;
}

// ---------------------------------------------------------------------------
// Vision gate config
// ---------------------------------------------------------------------------

export interface VisionGateConfig {
  /** Whether the primary model supports vision natively. */
  hasVision: boolean;
  /** Vision model slug from the same provider profile (or null if not configured). */
  visionModel: string | null;
  /** NI-31 policy context, set only for adopted image-description settings:
   *  why a raw image cannot be delivered by an allowed route. The current-turn
   *  raw-image error then explains the real reason instead of the legacy
   *  configuration claim; the established history-note text is unaffected.
   *  Absent (the legacy unset setting) keeps the exact legacy message. */
  unavailableReason?: ImageUnavailableReason;
}

/** The policy reasons' honest copy (NI-31) — rendered next to the error class
 *  that has always owned this message. Each explains before anything drops. */
const UNAVAILABLE_REASON_TEXT: Record<ImageUnavailableReason["kind"], string> = {
  manual_only: "Image descriptions are set to Manual only, so the attachment was not described automatically.",
  no_target: "No image-description model is available, so the attachment was not described automatically.",
  unknown_capability: "The active model's image support is unknown, so the attachment was not described automatically.",
};

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

/**
 * Thrown when image/video attachments are present but the model cannot process
 * them and no description could be generated for them.
 *
 * Caught by the route handler and returned as HTTP 422. The `reason` variant
 * (NI-31) carries the image-description policy's honest explanation; without
 * one the legacy message stays byte-identical.
 */
export class VisionNotSupportedError extends Error {
  constructor(
    public readonly attachmentNames: string[],
    reason?: ImageUnavailableReason,
  ) {
    super(
      reason
        ? `Cannot process images: ${UNAVAILABLE_REASON_TEXT[reason.kind]} ` +
          `Describe it manually or exclude it from the prompt. ` +
          `Attached: ${attachmentNames.join(", ")}`
        : `Cannot process images: the active model does not support vision ` +
          `and no vision model is configured in this provider profile. ` +
          `Attached: ${attachmentNames.join(", ")}`,
    );
    this.name = "VisionNotSupportedError";
  }
}

// ---------------------------------------------------------------------------
// resolveMultimodalContent
// ---------------------------------------------------------------------------

export type AttachmentAssetLoader = (assetId: string) => Promise<Buffer | null>;

export type UnseenImagePolicy = "error" | "note";

/** Decide on INPUT messages, before provider reorder, continuation or prefill.
 * The last user message is the current turn; earlier messages cannot block it. */
export function unseenImagePolicy(messages: readonly { role: string }[], index: number): UnseenImagePolicy {
  for (let current = messages.length - 1; current >= 0; current--) {
    if (messages[current].role === "user") return index === current ? "error" : "note";
  }
  return "note";
}

/** Render already-visible attachments for a text-only consumer such as summary
 *  memory. Never describes images or transcribes audio; old untranscribed voice
 *  notes are omitted rather than failing the summary. Only text files load bytes.
 *  Visibility belongs to filterPromptVisibleAttachments upstream. */
export async function renderAttachmentsAsText(
  attachments: ReadonlyArray<Attachment>,
  assetLoader: AttachmentAssetLoader = async () => null,
): Promise<string[]> {
  const blocks: string[] = [];
  for (const att of attachments) {
    if (att.type === "audio") {
      if ((att.purpose ?? "voice") === "voice" && att.description?.trim()) {
        blocks.push(`[Voice message: ${att.name}]\nTranscript: ${att.description}`);
      }
    } else if (att.type === "image" || att.type === "video") {
      blocks.push(`[Attached ${att.type}: ${att.name}]${att.description?.trim() ? `\n${att.description}` : ""}`);
    } else if (isTextMime(att.mimeType)) {
      if (att.description?.trim()) {
        blocks.push(`[Attached file: ${att.name}]\n${att.description}`);
      } else {
        const buffer = await assetLoader(att.assetId);
        if (buffer === null) {
          log.tag("attachments").warn("Text attachment asset missing: assetId=%s name=%s", att.assetId, att.name);
          blocks.push(`[Attached file: ${att.name} — file is no longer available]`);
        } else {
          blocks.push(`[Attached file: ${att.name}]\n${new TextDecoder().decode(buffer)}`);
        }
      }
    } else if (att.description?.trim()) {
      blocks.push(`[Attached ${att.type}: ${att.name}]\n${att.description}`);
    }
  }
  return blocks;
}

/**
 * Convert a message + its attachments into AI SDK ContentPart[].
 *
 * Image/video attachments that have already been described (type changed to
 * "file" with a description field) are handled as text — no further vision
 * processing needed.
 *
 * For raw image/video attachments:
 * - If hasVision → load asset and create ImagePart
 * - If no hasVision → throw VisionNotSupportedError by default; the explicit
 *   history policy "note" emits a short unavailable-image note instead
 *   (the executor should have already described them if a visionModel was set)
 */
export async function resolveMultimodalContent(
  message: SdkMessage,
  gate: VisionGateConfig,
  assetLoader: (assetId: string) => Promise<Buffer | null>,
  options: { unseenImagePolicy?: UnseenImagePolicy } = {},
): Promise<Array<TextPart | ImagePart>> {
  const parts: Array<TextPart | ImagePart> = [];

  // Always include text content. Vision resolution only ever runs on USER
  // messages (see prepareSdkMessages: attachments live only on user msgs),
  // so content is a string here — narrow the union explicitly for clarity.
  if (message.role === "user" && message.content) {
    parts.push({ type: "text", text: message.content });
  }

  if (!message.attachments?.length) return parts;

  // ── Audio routing (STT_PLAN ST-6 — capability-independent, single path) ─
  // Voice notes (`purpose === "voice"`, the default) are ALWAYS transcribed
  // first (the executor runs transcribeAttachments before calling us — the
  // describeAttachments mirror) and arrive here as text. Music/ambient clips
  // are playback-only media: never transcribed, never prompt-visible — they
  // exist for the bubble UI alone. No `hasAudio` routing, no AudioPart — the
  // transcript is computed regardless of the primary model's capabilities.
  const audioAttachments = message.attachments.filter((a) => a.type === "audio");

  for (const att of audioAttachments) {
    if ((att.purpose ?? "voice") !== "voice") continue; // playback-only
    if (!att.description?.trim()) {
      // The executor should have transcribed this (STT profile configured).
      // Reaching here means no profile was set OR transcription failed —
      // the honest configuration error, the VisionNotSupportedError mirror.
      throw new VoiceTranscribeUnavailableError([att.name]);
    }
  }
  for (const text of await renderAttachmentsAsText(audioAttachments, assetLoader)) {
    parts.push({ type: "text", text });
  }

  // ── Vision routing (ASYMMETRIC by design) ───────────────────────────────
  // The primary model's vision capability decides how image/video attachments
  // are rendered. `description` presence matters ONLY on the non-vision path.
  //
  //  • Vision primary  → images are sent as ImageParts (pixels) directly.
  //    The fallback-vision model describes them IN PARALLEL (executor path 2)
  //    purely so a FUTURE non-vision reroll can ingest them as text. The
  //    description is intentionally ignored for THIS send — the vision model
  //    wants the pixels. (Even a DB-loaded image with a persisted description
  //    is re-sent as an ImagePart when the active model has vision.)
  //
  //  • Non-vision primary → the fallback-vision model MUST have described the
  //    image first (executor runs describeAttachments before calling us). We
  //    send only the textual description — no pixels. A raw undescribed image
  //    reaching here means no fallback was configured (or the describe step
    //    failed) → VisionNotSupportedError for the current turn (the default),
    //    or one text note per image/video in an earlier message (CA-1g).
  //
  // Routing invariant: the DB persists `type: "image"` + `description`; only
  // the executor's in-memory copy flips `type` to `"file"`. So we route by
  // `hasVision` first, then by `description` only on the non-vision path.
  const imageVideoAttachments = message.attachments.filter(
    (a) => a.type === "image" || a.type === "video",
  );
  const otherAttachments = message.attachments.filter(
    (a) => a.type !== "image" && a.type !== "video" && a.type !== "audio",
  );

  // Text files use their summary when present, otherwise the full stored text.
  // Other non-media attachments keep their described-only behavior. Match text
  // by MIME, not type: described images can arrive flipped to "file" in memory.
  // Same on both paths — these never need vision. Audio is EXCLUDED: it is fully
  // handled by the audio branch above (double-emitting a described voice
  // note here would duplicate the transcript in the prompt).
  for (const text of await renderAttachmentsAsText(otherAttachments, assetLoader)) {
    parts.push({ type: "text", text });
  }

  if (imageVideoAttachments.length === 0) return parts;

  if (gate.hasVision) {
    // Vision primary: always pixels, regardless of whether a description
    // exists (description is a parallel artifact for future non-vision rerolls).
    for (const att of imageVideoAttachments) {
      let buffer = await assetLoader(att.assetId);
      if (!buffer) {
        throw new Error(`Asset file not found for attachment: ${att.name}`);
      }
      let mimeType = att.mimeType;

      // Compress large images (JPEG/PNG/WEBP) to JPEG for provider size limits.
      // Centralized in prepareImageForVision so describeAttachments (gallery /
      // non-vision fallback) stays in sync — a prior drift left it sending raw images.
      const prepared = await prepareImageForVision(buffer, mimeType);
      buffer = prepared.buffer;
      mimeType = prepared.mimeType;

      parts.push({
        type: "image",
        image: buffer,
        mediaType: mimeType,
      });
    }
    return parts;
  }

  // Non-vision primary: described images → description; raw → error or note.
  const describedImages = imageVideoAttachments.filter((a) => a.description?.trim());
  const rawImages = imageVideoAttachments.filter((a) => !a.description?.trim());

  for (const att of describedImages) {
    parts.push({
      type: "text",
      text: `[Image attachment: ${att.name}]\nImage description: ${att.description}`,
    });
  }

  if (rawImages.length > 0) {
    if (options.unseenImagePolicy !== "note") {
      // The current turn gets the honest error: the policy's real reason when
      // one is configured, the legacy configuration claim otherwise.
      throw new VisionNotSupportedError(rawImages.map((a) => a.name), gate.unavailableReason);
    }
    log.tag("vision-gate").warn("Undescribed history media replaced with notes: %s", rawImages.map((a) => a.name).join(", "));
    for (const att of rawImages) {
      parts.push({ type: "text", text: `[Image attachment: ${att.name}]\nThe current model cannot see this attachment and no description is available.` });
    }
  }

  return parts;
}

// ---------------------------------------------------------------------------
// describeAttachments — vision fallback path
// ---------------------------------------------------------------------------

/**
 * Describe image/video attachments using the resolved description model.
 * Returns a map of attachmentId → description text.
 *
 * Called by the executor when the image-description policy allows a describe
 * and uncaptioned attachments are present. `profile` is the RESOLVED target
 * profile — the sending profile's own visionModel while the global setting is
 * unset, or the adopted global target's profile since NI-31 — so the model
 * resolves through the target's own protocol and credentials, and `fetch`
 * (already resolved for that same profile by the caller) carries the target's
 * own proxy.
 *
 * SO-34: a ChatGPT-plan target rides the pinned Responses route through the
 * shared executor seam (the invocation fills from the process composition;
 * the caller's abort signal composes with the account cancel registry as on
 * every plan call) — an eligible image input follows the plan and model
 * capability, video never rides the route, and an API-key target keeps the
 * protocol adapter byte-identically.
 */
export async function describeAttachments(
  attachments: Attachment[],
  visionModel: string,
  profile: { providerPreset: string; endpoint: string; apiKey: string | null; authorization?: ProviderAuthorization },
  assetLoader: (assetId: string) => Promise<Buffer | null>,
  systemPrompt?: string,
  signal?: AbortSignal,
  fetch?: ProviderFetch,
): Promise<Map<string, string>> {
  const results = new Map<string, string>();

  // Lazy import to avoid circular deps at module level (provider-executor-utils
  // imports this module for the multimodal gate, so the shared resolveModel
  // joins the same lazy block as resolveProtocol).
  const { resolveProtocol } = await import("../../domain/providers/protocol-registry.js");
  const { normalizeProviderType } = await import("@vibe-tavern/domain");
  const { generateText } = await import("ai");
  const { resolveModel: resolveExecutorModel } = await import("../../infrastructure/ai/provider-executor-utils.js");

  const planRoute = resolveProviderAuthorization(profile.authorization).authKind === PROVIDER_AUTH_KIND.chatgptPlan;
  const model = planRoute
    ? resolveExecutorModel(profile, visionModel, COAUTHOR_TRANSPORT.responses, fetch)
    : resolveProtocol(normalizeProviderType(profile.providerPreset)).resolveModel(profile, visionModel, fetch);
  const resolvedPrompt = systemPrompt?.trim() || "Describe this image in detail.";

  for (const att of attachments) {
    if (att.type !== "image" && att.type !== "video") continue;
    if (planRoute && att.type === "video") {
      // The plan route admits text, image and file inputs only — video never
      // rides it. Skip the attachment (staying undescribed; the gate's raw-
      // media policy explains it downstream) instead of redirecting the
      // describe onto another billing path.
      log.tag("vision-gate").warn("Video attachment does not ride the ChatGPT plan route; left undescribed: %s", att.name);
      continue;
    }
    const loaded = await assetLoader(att.assetId);
    console.log(`[DESCRIBE] vision-gate.load attId=${att.id} assetId=${att.assetId} mimeType=${att.mimeType} loadedNull=${loaded === null} loadedLen=${loaded?.length ?? -1}`);
    if (!loaded) throw new Error(`Asset not found: ${att.name}`);

    // Compress before sending — providers reject large uncompressed images as
    // "too large". Gallery rows can be up to the 20MB upload cap, and this same
    // path serves the chat non-vision fallback, so the shared
    // prepareImageForVision seam (same one resolveMultimodalContent uses) is
    // mandatory here. Never throws — falls back to original bytes on failure.
    const { buffer, mimeType } = await prepareImageForVision(loaded, att.mimeType);

    // Abort early if a cancellation arrived between images. generateText
    // itself takes abortSignal, but checking here avoids the per-image load
    // + compression work for images queued after the user cancelled.
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

    const response = await generateText({
      model,
      system: resolvedPrompt,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "Describe this image." },
          { type: "image", image: buffer, mediaType: mimeType },
        ],
      }],
      maxOutputTokens: 1500,
      abortSignal: signal,
    });
    console.log(`[DESCRIBE] vision-gate.sent attId=${att.id} model=${visionModel} sentBufferLen=${buffer.length} sentMime=${mimeType} responseLen=${response.text?.length ?? -1} responseHead=${JSON.stringify((response.text ?? "").slice(0, 80))}`);

    // Strip reasoning (<think>…, markers) so chain-of-thought never leaks into
    // the persisted description. Vision models frequently emit reasoning when
    // describing images; without this it floods the lightbox caption and the
    // model's context on subsequent turns.
    const cleaned = stripReasoning(response.text).trim();
    results.set(att.id, cleaned || response.text.trim());
  }

  return results;
}
