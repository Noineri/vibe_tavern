/** Shared media step (CA-4b0), moved from the two chat executors.
 * Callers: stream-provider-executor.ts, nonstreaming-provider-executor.ts;
 * the agent core will be the third. Describe -> persist -> downgrade ->
 * transcribe -> persist -> patch; the caller then runs the multimodal gate.
 * NI-31: the describe target and policy resolve ONCE per call through the
 * shared image-description-target boundary — an unset global setting keeps
 * the profile's own visionModel behavior byte-identical, an adopted setting
 * routes automatic describes through its exact frozen target (its own
 * protocol, credentials and proxy via the existing provider transport) with
 * the mode x capability matrix deciding; existing descriptions are never
 * overwritten, and audio below is untouched by any of it. */
import type { ProviderFetch } from '../../domain/providers/provider-fetch-factory.js';
import { resolveProviderFetchForProfile } from '../../domain/providers/provider-fetch-factory.js';
import {
  imageUnavailableReason,
  primaryTakesNativeImages,
  resolveImageDescriptionOperation,
  shouldAutoDescribe,
} from '../../domain/providers/image-description-target.js';
import type { ProviderExecutionInput } from './provider-execution-types.js';
import type { SdkMessage } from './provider-executor-utils.js';
import type { VisionGateConfig } from './vision-gate.js';

export type AttachmentMediaInput = Pick<ProviderExecutionInput,
  'profile' | 'model' | 'cachedModels' | 'visionModel' | 'assetLoader' |
  'visionDescribePrompt' | 'voiceTranscriber' | 'signal' | 'onAttachmentDescriptions' |
  'imageDescriptionSetting' | 'imageDescriptionProfiles'>;

export async function prepareAttachmentMedia(messages: SdkMessage[], input: AttachmentMediaInput, providerFetch?: ProviderFetch) {
  // --- Vision attachment handling ---
  // One frozen operation per call: exact target pair, policy mode and the
  // primary model's tri-state capability. `null` setting = legacy sentinel.
  const operation = await resolveImageDescriptionOperation({
    setting: input.imageDescriptionSetting ?? null,
    primaryProfile: input.profile,
    primaryModel: input.model,
    legacyVisionModel: input.visionModel ?? null,
    cachedModels: input.cachedModels,
    profiles: input.imageDescriptionProfiles,
  });
  const hasVision = primaryTakesNativeImages(operation);
  const visionModelSlug = operation.describeTarget?.model ?? null;
  const hasAttachments = messages.some((m) => m.attachments?.length);

  let visionDescriptions: Array<{ attachmentId: string; name: string; type: "image" | "video"; description: string }> | undefined;
  const shouldDescribe = hasAttachments && shouldAutoDescribe(operation);

  if (shouldDescribe) {
    // Collect all image/video attachments from user messages
    const allAttachments = messages
      .filter((m) => m.role === "user")
      .flatMap((m) => m.attachments ?? [])
      .filter((a) => (a.type === "image" || a.type === "video") && !a.description?.trim());
    const describeTarget = operation.describeTarget;
    if (allAttachments.length > 0 && input.assetLoader && describeTarget) {
      const { describeAttachments } = await import("./vision-gate.js");
      // The target's own transport: a same-profile target (identity — the
      // legacy state and an adopted self-target alike) reuses the caller's
      // resolved fetch; an external target resolves its own protocol,
      // credentials and proxy through the same active fetch factory every
      // outbound provider request uses — no second fetch path.
      const describeFetch: ProviderFetch | undefined = describeTarget.profile === input.profile
        ? providerFetch
        : await resolveProviderFetchForProfile(describeTarget.profile);
      const descriptions = await describeAttachments(
        allAttachments,
        describeTarget.model,
        describeTarget.profile,
        input.assetLoader,
        input.visionDescribePrompt,
        input.signal,
        describeFetch,
      );
      visionDescriptions = allAttachments
        .map((att) => {
          const description = descriptions.get(att.id);
          return description
            ? { attachmentId: att.id, name: att.name, type: att.type, description }
            : null;
        })
        .filter((item): item is { attachmentId: string; name: string; type: "image" | "video"; description: string } => item !== null);

      // Always persist descriptions back to the message
      if (input.onAttachmentDescriptions && visionDescriptions.length > 0) {
        await input.onAttachmentDescriptions(visionDescriptions.map(d => ({ attachmentId: d.attachmentId, description: d.description })));
      }

      // Only replace image attachments with text when the model lacks native vision
      if (!hasVision) {
        messages = messages.map((m) => ({
          ...m,
          attachments: m.attachments?.map((att) => {
            const desc = descriptions.get(att.id);
            if (desc) {
              return { ...att, type: "file" as const, description: desc };
            }
            return att;
          }),
        }));
      }
    }
  }

  // NI-31: adopted settings carry the policy context so the gate's
  // current-turn raw-image error explains the real reason (manual-only mode,
  // missing target, unverified capability) instead of the legacy claim; the
  // legacy state keeps the exact two-field gate object it always had.
  const visionGate: VisionGateConfig = {
    hasVision,
    visionModel: visionModelSlug,
    ...(input.imageDescriptionSetting != null ? { unavailableReason: imageUnavailableReason(operation) } : {}),
  };

  // --- Voice-note transcription (STT_PLAN ST-6) ---
  // Mirror of the describe step above: voice notes are ALWAYS transcribed
  // before assembly (no capability routing — the transcript is prompt input
  // for every model). Music/ambient clips are skipped inside
  // transcribeAttachments (playback-only). Absent voiceTranscriber = no STT
  // profile configured — the undescribed note then fails at assembly with
  // VoiceTranscribeUnavailableError (the honest configuration error).
  const voiceNotes = messages
    .filter((m) => m.role === "user")
    .flatMap((m) => m.attachments ?? [])
    .filter((a) => a.type === "audio" && (a.purpose ?? "voice") === "voice" && !a.description?.trim());

  if (voiceNotes.length > 0 && input.voiceTranscriber && input.assetLoader) {
    const { transcribeAttachments } = await import("./stt-gate.js");
    const transcripts = await transcribeAttachments(voiceNotes, input.voiceTranscriber, input.assetLoader, input.signal);
    const audioDescriptions = voiceNotes
      .map((att) => {
        const transcript = transcripts.get(att.id);
        return transcript !== undefined && transcript !== ""
          ? { attachmentId: att.id, name: att.name, type: "audio" as const, description: transcript }
          : null;
      })
      .filter((item): item is { attachmentId: string; name: string; type: "audio"; description: string } => item !== null);

    // Persist transcripts through the SAME seam image descriptions use.
    if (input.onAttachmentDescriptions && audioDescriptions.length > 0) {
      await input.onAttachmentDescriptions(audioDescriptions.map((d) => ({ attachmentId: d.attachmentId, description: d.description })));
    }

    // Patch the in-memory copies so this turn's assembly sees the
    // transcripts (the DB row was written above via the callback).
    messages = messages.map((m) => ({
      ...m,
      attachments: m.attachments?.map((att) => {
        const transcript = transcripts.get(att.id);
        return transcript !== undefined ? { ...att, description: transcript } : att;
      }),
    }));
  }

  return { messages, visionGate, hasAttachments, visionDescriptions };
}
