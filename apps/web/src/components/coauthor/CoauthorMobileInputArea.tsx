// Mobile co-author input — a compact two-row surface (toolbar row with module
// switch + favorites pill, then the textarea + send row). Extracted from
// CoauthorInputArea.tsx so the viewport fork is a presentational split
// mirroring the RP MobileInputArea (b4e0aa5f): this file owns only
// mobile-specific UI state (the auto-grow textarea ref); the module / favorites
// pickers are the mobile half of `QuickSwitchPopover` (module switch, with a
// "Manage Modules" footer) and `ToolbarSelect` (favorites) — both BottomSheet, vaul.

import { useEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { cn } from "../../lib/cn.js";
import { composerCls } from "../../lib/field-tokens.js";
import { Icons } from "../shared/icons.js";
import { ScrollArea } from "../shared/scroll-area.js";
import { ToolbarSelect } from "../shared/ToolbarSelect.js";
import { QuickSwitchPopover } from "../shared/QuickSwitchPopover.js";
import { TokenCounterPopover } from "../shared/TokenCounterPopover.js";
import { useModalStore } from "../../stores/modal-store.js";
import { useModuleSwitch, type CoauthorInputAreaData } from "./use-coauthor-input-area.js";
import { AttachmentPreview } from "../chat/AttachmentPreview.js";
import { AttachmentOverflowWarning } from "../chat/attachment-overflow-warning.js";
import { AttachmentVisionWarning } from "../chat/attachment-vision-warning.js";
import { PlanUsageStatusForProfile } from "../chat/plan-usage-status.js";

export function CoauthorMobileInputArea({ data }: { data: CoauthorInputAreaData }) {
	const {
		t, chat,
		draft, setDraft, isSending, activeChatId, canSend, canUseLiveApi,
		activeModelId, favorites, handleSelectModel,
		fileInputRef, accept, draftAttachments, onFileInputChange, handlePaste,
		buckets, inputTokens, permanent, contextSize, maxTokens, availableBudget, tokenState,
	} = data;

	const moduleSwitch = useModuleSwitch();
	const [moduleSwitchOpen, setModuleSwitchOpen] = useState(false);

	// Auto-expand textarea within 40vh, shrink back when the draft clears.
	const mobileTextareaRef = useRef<HTMLTextAreaElement>(null);
	const adjustTextareaHeight = () => {
		const ta = mobileTextareaRef.current;
		if (ta) {
			ta.style.height = "auto";
			ta.style.height = `${Math.min(ta.scrollHeight, window.innerHeight * 0.4)}px`;
		}
	};
	// E4 (MOBILE_DEFECTS_ROUND_2): NO Enter-to-send on mobile — the on-screen
	// enter key is the newline key; sending happens via the send button only.
	// Mirrors the RP MobileInputArea (no keydown handler at all); the desktop
	// CoauthorInputArea keeps Enter-to-send.
	const mobileOnChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
		setDraft(e.target.value);
		adjustTextareaHeight();
	};
	useEffect(() => {
		if (!draft) adjustTextareaHeight();
	}, [draft]);

	return (
		<div
			className={cn(
				"relative z-10 shrink-0 border-t border-border bg-surface px-1.5 pb-[calc(env(safe-area-inset-bottom,0px)+8px)] pt-2",
				!activeChatId && "pointer-events-none opacity-45",
			)}
		>
			{data.attachmentVisionWarning && <AttachmentVisionWarning />}
			{data.attachmentOverflow?.overflow && <AttachmentOverflowWarning {...data.attachmentOverflow} />}
			<PlanUsageStatusForProfile profileId={data.activeProfileId} modelId={activeModelId} stacked className="mx-2 mb-1.5" />
			<div className="flex flex-col gap-1.5 rounded-xl bg-s2 p-1.5">
				{/* Toolbar row: module switch + attach + favorites (mobile BottomSheet) */}
				<div className="flex items-center gap-2">
					<QuickSwitchPopover
						mobile
						open={moduleSwitchOpen}
						onOpenChange={setModuleSwitchOpen}
						title={t("coauthor.input.module_switch")}
						items={moduleSwitch.modules.map((m) => ({ value: m.id, label: m.name }))}
						value={moduleSwitch.activeModuleId}
						onSelect={(v) => void moduleSwitch.handleSelect(v)}
						itemTestId={(v) => `coauthor-module-option-${v}`}
						footer={
							<button
								type="button"
								data-testid="coauthor-manage-modules"
								className="flex w-full min-h-[52px] items-center gap-3 px-5 font-ui text-[calc(var(--ui-fs)-1px)] text-t3 active:bg-s3"
								onClick={() => {
									setModuleSwitchOpen(false);
									useModalStore.getState().setCoauthorModuleModalOpen(true);
								}}
							>
								<Icons.Edit className="h-4 w-4" /> {t("coauthor.module.manage")}
							</button>
						}
						trigger={
							<button
								type="button"
								data-testid="coauthor-module-switch"
								className="flex h-9 min-w-0 items-center gap-1.5 rounded-md bg-s3 px-2 font-ui text-[calc(var(--ui-fs)-3px)] text-t3 active:bg-s2"
							>
								<Icons.Sparkles className="h-3.5 w-3.5 shrink-0 text-accent-t" />
								<span className="max-w-[130px] min-w-0 truncate">{moduleSwitch.activeLabel}</span>
								<Icons.Caret direction="d" className="h-3 w-3 shrink-0" />
							</button>
						}
					/>

					<button
						type="button"
						aria-label={t("attach_image")}
						className="ml-auto flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-s3 text-t3 transition-colors active:bg-s2 disabled:opacity-45"
						onClick={() => fileInputRef.current?.click()}
						disabled={draftAttachments.length >= 5}
					>
						<Icons.paperclip />
					</button>

					<ToolbarSelect
						mobile
						title={t("starred_models")}
						emptyText={t("coauthor.input.no_tool_favorites")}
						items={favorites.map((m) => ({ value: m.modelId, label: m.label || m.modelId, ...(m.toolSupport === "unsupported" ? { leading: <span className="font-bold text-warning-text">!</span> } : {}) }))}
						value={activeModelId}
						onSelect={handleSelectModel}
						itemTestId={(v) => `coauthor-fav-model-${v}`}
						trigger={
							<button
								type="button"
								aria-label={t("starred_models")}
								disabled={!canUseLiveApi}
								data-testid="coauthor-favorites-pill"
								className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-s3 text-warning-text active:bg-s2"
							>
								<Icons.StarFilled />
							</button>
						}
					/>
				</div>

				{/* Input row */}
				{draftAttachments.length > 0 && <AttachmentPreview attachments={draftAttachments} onRemove={data.remove} />}
				<div className="flex items-end gap-2">
					<input type="file" ref={fileInputRef} className="hidden" accept={accept} multiple onChange={onFileInputChange} />
					{/* CNR-7e: the textarea itself composes as the Base UI viewport
						(ScrollArea viewportRender — same seam as the desktop
						composers) for the 3px custom thumb; the element, its ref,
						the 40vh growth cap and touch input stay native. The root
						takes the row's flex-1 role the textarea held as a direct
						child. `data-scroll-composer` marks this lane as the one
						phone-visible exception (CNR-8n rider on CNR-8o). */}
					<ScrollArea scrollbarSize="thin" className="flex-1" data-scroll-composer viewportRender={
						<textarea
							ref={mobileTextareaRef}
							data-testid="coauthor-input-textarea"
							className={composerCls}
							placeholder={canUseLiveApi ? t("coauthor.input.placeholder") : t("coauthor.input.choose_model")}
							value={draft}
							onChange={mobileOnChange}
							onPaste={handlePaste}
							rows={1}
						/>
					} />
					<div className="flex shrink-0 items-center">
						<TokenCounterPopover
							mobile
							triggerTestId="coauthor-context-ring"
							permanent={permanent}
							history={buckets.history}
							inputTokens={inputTokens}
							contextSize={contextSize}
							maxTokens={maxTokens}
							availableBudget={availableBudget}
							tokenState={tokenState}
							permanentItems={[
								{ label: t("coauthor.module.title"), value: buckets.moduleTokens },
								{ label: t("coauthor.module.skills"), value: buckets.skillTokens },
								{ label: t("character_profile"), value: buckets.profileTokens },
								{ label: t("coauthor.context.label"), value: buckets.context },
								{ label: t("context_memory"), value: buckets.memory },
							]}
						/>
						{isSending ? (
							<button
								type="button"
								className="flex h-9 w-9 items-center justify-center rounded-lg border border-danger text-danger-text active:bg-danger/10"
								onClick={chat.handleCancelGeneration}
							>
								<span className="text-[calc(var(--ui-fs)-3px)] font-bold">✕</span>
							</button>
						) : (
							<button
								type="button"
								aria-label={t("send")}
								data-testid="coauthor-send-btn"
								className="flex h-9 w-9 items-center justify-center rounded-lg bg-accent text-on-accent disabled:opacity-45 active:scale-95"
								disabled={!canSend}
								onClick={() => void chat.handleSend()}
							>
								<Icons.Caret direction="r" />
							</button>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
