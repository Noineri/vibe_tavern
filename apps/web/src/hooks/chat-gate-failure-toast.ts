/**
 * The RP chat controller's typed send-gate toasts (extracted from
 * hooks/use-chat-controller.ts — the file-size ratchet): one derivation for the
 * stream and the non-stream path of what a `vision_not_supported` or
 * `voice_transcribe_unavailable` failure shows — title, description and the one
 * action that fixes it.
 */
import { toast } from "sonner";
import type { TFunc } from "../i18n/locale-helpers.js";
import { useModalStore } from "../stores/modal-store.js";
import { SETTINGS_SECTION } from "../lib/settings-section-registry.js";
import type { gateErrorCode } from "./chat-controller-error-codes.js";

/** The typed gate failures the server answers with — the classifier's own return type, never a second list. */
export type GateFailureCode = NonNullable<ReturnType<typeof gateErrorCode>>;

/** What the toast for one gate failure shows. Pure: the caller decides when to raise it. */
export function gateFailureToast(code: GateFailureCode, t: TFunc): { title: string; description: string; action: { label: string; onClick: () => void } } {
  if (code === "vision_not_supported") {
    return {
      title: t("vision_not_supported"),
      description: t("vision_not_supported_desc"),
      // The per-profile vision editor left the provider modal (NI-42): the remedy is the Images section.
      action: { label: t("open_images_settings"), onClick: () => useModalStore.getState().openSettings(SETTINGS_SECTION.images) },
    };
  }
  return {
    title: t("voice_transcribe_unavailable"),
    description: t("voice_transcribe_unavailable_desc"),
    action: { label: t("open_provider_settings"), onClick: () => useModalStore.getState().setIsProviderModalOpen(true) },
  };
}

export function showGateFailureToast(code: GateFailureCode, t: TFunc): void {
  const failure = gateFailureToast(code, t);
  toast.error(failure.title, { description: failure.description, action: failure.action });
}
