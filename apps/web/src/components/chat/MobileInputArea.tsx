// Mobile chat input — a compact two-row surface (toolbar row with persona /
// impersonate / attach / dictation / preset / model, then the textarea + ONE
// action slot). Extracted from InputArea.tsx so the viewport fork is a
// presentational split: this file owns only mobile-specific UI state (the
// three BottomSheet open-flags, the voice-busy flag and the auto-grow
// textarea ref); all shared data comes from useInputArea().
//
// The action slot (CM-2): cancel while sending; else send when the draft has
// text or there are attachments; else the voice-message button (the
// VoiceMessageButton itself stays mounted — it re-fetches its STT profile on
// mount and must never unmount mid-recording — and is just hidden while the
// slot shows send/cancel).
//
// The context ring is the OUTLINE of the model button (always accent); a red
// dot on that button warns when the context or the provider quota is nearly
// used up (model-button-warning.ts). The three pickers (persona / model /
// preset) are BottomSheets per the project rule that every mobile popover
// surfaces as a bottom sheet. Toolbar tints by group: persona + impersonate
// info, preset + model accent, attach + dictation neutral.

import { useEffect, useRef, useState } from "react";
import { PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import { Icons } from "../shared/icons.js";
import { cn } from "../../lib/cn.js";
import { composerCls } from "../../lib/field-tokens.js";
import { resolveEntityAvatarUrl } from "../../lib/avatar.js";
import { CustomTooltip } from "../shared/Tooltip.js";
import { BottomSheet } from "../shared/BottomSheet.js";
import { ScrollArea } from "../shared/scroll-area.js";
import { ContextRing, getContextUsage } from "../shared/TokenCounterPopover.js";
import { AttachmentPreview } from "./AttachmentPreview.js";
import { AttachmentOverflowWarning } from "./attachment-overflow-warning.js";
import { AttachmentVisionWarning } from "./attachment-vision-warning.js";
import { ChatImpersonateAiPill } from "./ChatImpersonateAiPill.js";
import { DictationButton } from "./DictationButton.js";
import { VoiceMessageButton } from "./VoiceMessageButton.js";
import { MobileModelSheet } from "./mobile-model-sheet.js";
import { useModelButtonWarning } from "./model-button-warning.js";
import { useModalStore } from "../../stores/modal-store.js";
import { PerSendPrefillStrip } from "./PerSendPrefillStrip.js";
import { useInputArea, type InputAreaData } from "./use-input-area.js";

export function MobileInputArea({ data }: { data: InputAreaData }) {
  const {
    t, chat, character, preset,
    draft, setDraft, isSending, activeChatId, chatMeta,
    personas, activePersonaId, promptPresets, activePromptPresetId,
    provider, favoriteModels, activeModelId, handleSelectFavoriteModel,
    fileInputRef, accept, draftAttachments, onFileInputChange, handlePaste, canSend,
    showGenerateMore, handleGenerateMore,
    buckets, inputTokens, permanent, maxTokens, availableBudget, tokenState,
  } = data;

  // The permanent-context rows shown in the model sheet's breakdown.
  const permanentItems = [
    { label: t("context_system"), value: buckets.system },
    { label: t("context_character"), value: buckets.character },
    { label: t("context_persona"), value: buckets.persona },
    { label: t("context_lore"), value: buckets.lore },
    { label: t("context_memory"), value: buckets.memory },
    { label: t("context_tools"), value: buckets.tools },
  ];

  const [mobilePersonaOpen, setMobilePersonaOpen] = useState(false);
  const [modelDropOpen, setModelDropOpen] = useState(false);
  const [presetDropOpen, setPresetDropOpen] = useState(false);
  // True while the voice button records/uploads: it then keeps the slot.
  const [voiceBusy, setVoiceBusy] = useState(false);

  const contextPercent = getContextUsage(permanent, buckets.history, inputTokens, availableBudget).percent;
  const profile = provider.activeProviderProfile;
  const usesPlan = profile?.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan;
  const showWarningDot = useModelButtonWarning(tokenState, usesPlan ? null : profile?.id ?? null);
  const hasContent = Boolean(draft.trim()) || draftAttachments.length > 0;
  const slot: "cancel" | "voice" | "send" = isSending && !voiceBusy
    ? "cancel"
    : voiceBusy || (!hasContent && !isSending) ? "voice" : "send";
  const sendButton = (
    <button type="button" aria-label={t("send")} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent text-on-accent disabled:opacity-45 active:scale-95" disabled={!canSend} onClick={() => void chat.handleSend()}>
      <Icons.Caret direction="r" />
    </button>
  );

  // ── Auto-expand textarea ──
  const mobileTextareaRef = useRef<HTMLTextAreaElement>(null);
  const adjustTextareaHeight = () => {
    const ta = mobileTextareaRef.current;
    if (ta) {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(ta.scrollHeight, window.innerHeight * 0.4)}px`;
    }
  };
  // Shrink textarea back when draft is cleared (after send)
  useEffect(() => {
    if (!draft) adjustTextareaHeight();
  }, [draft]);

  return (
    <div className={cn(
      "relative z-10 shrink-0 border-t border-border bg-surface px-1.5 pb-[calc(env(safe-area-inset-bottom,0px)+8px)] pt-2",
      activeChatId ? '' : 'pointer-events-none opacity-45'
    )}>
      {/* LS-4b: per-send prefill strip — one-shot override over the input
          area; visibility gated on local-backend prefill capability. */}
      <PerSendPrefillStrip supported={data.perSendPrefillSupported} />
      {data.attachmentVisionWarning && <AttachmentVisionWarning />}
      {data.attachmentOverflow?.overflow && <AttachmentOverflowWarning {...data.attachmentOverflow} />}
      <div className="flex flex-col gap-1.5 rounded-xl bg-s2 p-1.5">
        {/* Toolbar row. The persona chip is the flexible element (min-w-0, the
            name ellipsizes); every other control is shrink-0, so the row never
            overflows however long the persona name is. */}
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => setMobilePersonaOpen(true)} className="flex h-9 min-w-0 items-center gap-1.5 rounded-md bg-info-dim px-2 font-ui text-[calc(var(--ui-fs)-3px)] text-info-text active:bg-info/20">
            {activePersonaId ? (
              <PersonaAvatar src={(() => { const p = personas.find(p => p.id === activePersonaId); return p ? resolveEntityAvatarUrl({ kind: "personas", id: p.id, avatarExt: p.avatarExt, avatarAssetId: p.avatarAssetId, updatedAt: p.updatedAt }) : null; })()}  size={20} />
            ) : (
              <Icons.User />
            )}
            <span className="max-w-[120px] min-w-0 truncate">{activePersonaId ? (personas.find(p => p.id === activePersonaId)?.name ?? t("no_persona")) : t("no_persona")}</span>
            <span className="shrink-0"><Icons.Caret direction="d" /></span>
          </button>
          {activeChatId && (
            <div className="shrink-0">
              <ChatImpersonateAiPill
                activeChatId={activeChatId}
                characterId={chatMeta?.character.id ?? null}
                personaId={activePersonaId}
                draft={draft}
                setDraft={setDraft}
                size="lg"
                tone="info"
              />
            </div>
          )}

          <button
            type="button"
            aria-label={t("attach_image")}
            className="ml-auto flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-s3 text-t3 transition-colors active:bg-s2 disabled:opacity-45"
            onClick={() => fileInputRef.current?.click()}
            disabled={draftAttachments.length >= 5}
          >
            <Icons.paperclip />
          </button>

          <DictationButton
            draft={draft}
            setDraft={setDraft}
            send={() => void chat.handleSend()}
            canSend={canSend}
            size="lg"
          />

          <button type="button" aria-label={t("topbar_prompt_preset")} onClick={() => setPresetDropOpen(true)} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-accent-dim text-accent-t active:bg-accent/20 disabled:opacity-45" disabled={promptPresets.length === 0}>
            <Icons.FileText />
          </button>

          {/* The model button: the context ring is its outline (always accent —
              the warning is the dot, not a color), the dot sits on its corner. */}
          <button type="button" aria-label={t("model_label")} onClick={() => setModelDropOpen(true)} className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-accent-dim text-accent-t active:bg-accent/20">
            <span aria-hidden="true" className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <ContextRing percent={contextPercent} size={36} radius={15.5} strokeWidth={2} trackClassName="stroke-accent/20" />
            </span>
            <Icons.StarFilled />
            {showWarningDot && <span aria-hidden="true" className="absolute -right-[3px] -top-[3px] h-3.5 w-3.5 rounded-full border-2 border-s2 bg-danger" />}
          </button>
        </div>
        {draftAttachments.length > 0 && <AttachmentPreview attachments={draftAttachments} onRemove={data.remove} />}
        {/* Input row */}
        <div className="flex items-end gap-2">
          <input type="file" ref={fileInputRef} className="hidden" accept={accept} multiple onChange={onFileInputChange} />
          {/* CNR-7e: the textarea itself composes as the Base UI viewport
              (ScrollArea viewportRender — same seam as the desktop composers)
              for the 3px custom thumb; the element, its ref, the 40vh growth
              cap and touch input stay native. The root takes the row's flex-1
              role the textarea held as a direct child. `data-scroll-composer`
              marks this lane as the one phone-visible exception (CNR-8n rider
              on CNR-8o: on phones only the composer keeps its thumb). */}
          <ScrollArea scrollbarSize="thin" className="flex-1" data-scroll-composer viewportRender={
            <textarea
              ref={mobileTextareaRef}
              className={composerCls}
              placeholder={t("placeholder")}
              value={draft}
              onChange={(event) => { setDraft(event.target.value); adjustTextareaHeight(); }}
              onPaste={handlePaste}
              rows={1}
            />
          } />
          <div className="flex shrink-0 items-center gap-2">
            {showGenerateMore && (
              <CustomTooltip content={t("generate_more_tooltip")}>
                <button type="button"
                  onClick={handleGenerateMore}
                  className="flex h-9 items-center gap-1 whitespace-nowrap rounded-lg border border-border2 bg-s3 px-2.5 font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-t2 active:bg-s2"
                >
                  <Icons.Plus />
                  <span>{t("generate_more_label")}</span>
                </button>
              </CustomTooltip>
            )}
            {/* Always mounted (see the header): hidden while send/cancel own the
                slot. Without a voice profile it renders the disabled send as
                its fallback, so the slot is never an empty hole. */}
            <div className={slot === "voice" ? "contents" : "hidden"}>
              <VoiceMessageButton
                variant="slot"
                onRecorded={data.handleVoiceRecorded}
                onBusyChange={setVoiceBusy}
                fallback={slot === "voice" ? sendButton : null}
              />
            </div>
            {slot === "cancel" && (
              <button type="button" aria-label={t("cancel")} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-danger text-danger-text active:bg-danger/10" onClick={chat.handleCancelGeneration}>
                <span className="text-[calc(var(--ui-fs)-3px)] font-bold">✕</span>
              </button>
            )}
            {slot === "send" && sendButton}
          </div>
        </div>
      </div>
      <BottomSheet open={mobilePersonaOpen} onClose={() => setMobilePersonaOpen(false)} title={t("persona_selection")}>
        <div className="max-h-[50vh] overflow-y-auto">
          {personas.map(p => (
            <button type="button" key={p.id} className="flex w-full min-h-[52px] cursor-pointer items-center gap-3 px-5 text-[calc(var(--ui-fs)+1px)] text-t2 active:bg-s3" onClick={() => { void character.handleSetChatPersona(p.id); setMobilePersonaOpen(false); }}>
              <div className="w-5 shrink-0 flex justify-center text-accent-t">{activePersonaId === p.id && <Icons.Check />}</div>
              <PersonaAvatar src={resolveEntityAvatarUrl({ kind: "personas", id: p.id, avatarExt: p.avatarExt, avatarAssetId: p.avatarAssetId, updatedAt: p.updatedAt })} size={26} />
              <div className="min-w-0 truncate">{p.name}</div>
            </button>
          ))}
        </div>
        <div className="mt-1 border-t border-border px-3 pt-1">
          <button type="button" className="flex w-full min-h-[52px] cursor-pointer items-center gap-4 rounded-md px-2 text-[calc(var(--ui-fs)+1px)] text-t2 active:bg-s3" onClick={() => { setMobilePersonaOpen(false); useModalStore.getState().setIsPersonaModalOpen(true); }}>
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-s2"><Icons.Edit /></span>
            <span className="font-ui">{t("manage_personas")}</span>
          </button>
        </div>
        <div className="mx-4 mt-2 h-px bg-border" />
        <button type="button" className="flex w-full min-h-[52px] cursor-pointer items-center justify-center rounded-b-2xl text-[calc(var(--ui-fs)+1px)] font-medium text-t3 transition-colors active:bg-s3" onClick={() => setMobilePersonaOpen(false)}>
          {t("cancel")}
        </button>
      </BottomSheet>
      <MobileModelSheet
        open={modelDropOpen}
        onClose={() => setModelDropOpen(false)}
        context={{ permanent, history: buckets.history, inputTokens, maxTokens, availableBudget, tokenState, permanentItems }}
        providerProfile={profile}
        favoriteModels={favoriteModels}
        activeModelId={usesPlan ? profile?.defaultModel ?? null : activeModelId}
        onSelectModel={handleSelectFavoriteModel}
      />
      <BottomSheet open={presetDropOpen} onClose={() => setPresetDropOpen(false)} title={t("topbar_prompt_preset")}>
        <div className="max-h-[50vh] overflow-y-auto">
          {promptPresets.map(p => (
            <button type="button" key={p.id} className="flex w-full min-h-[52px] cursor-pointer items-center gap-3 px-5 text-[calc(var(--ui-fs)+1px)] text-t2 active:bg-s3" onClick={() => { void preset.handleSetActivePromptPresetId(p.id); setPresetDropOpen(false); }}>
              <div className="w-5 shrink-0 flex justify-center text-accent-t">{p.id === activePromptPresetId && <Icons.Check />}</div>
              <div className="min-w-0 truncate">{p.name}</div>
            </button>
          ))}
        </div>
        <div className="mx-4 mt-2 h-px bg-border" />
        <button type="button" className="flex w-full min-h-[52px] cursor-pointer items-center justify-center rounded-b-2xl text-[calc(var(--ui-fs)+1px)] font-medium text-t3 transition-colors active:bg-s3" onClick={() => setPresetDropOpen(false)}>
          {t("cancel")}
        </button>
      </BottomSheet>
    </div>
  );
}

function PersonaAvatar({ src, size }: { src: string | null; size: number }) {
  if (!src) {
    return (
      <div className="shrink-0 rounded-full bg-s3 flex items-center justify-center text-[calc(var(--ui-fs)-3px)] text-t2 font-ui" style={{ width: size, height: size }}>
        <Icons.User />
      </div>
    );
  }
  return (
    <img src={src} alt="" className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />
  );
}
