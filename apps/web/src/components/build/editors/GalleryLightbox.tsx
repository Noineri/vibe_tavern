import React, { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useKeyDown } from "../../../hooks/use-key-down.js";
import { CustomTooltip } from "../../shared/Tooltip.js";
import { Icons } from "../../shared/icons.js";
import { AutoTextarea } from "../../shared/auto-textarea.js";
import { ScrollArea } from "../../shared/scroll-area.js";
import { useT } from "../../../i18n/context.js";
import { serveCharacterAssetUrl } from "../../../api/gallery-api.js";
import type { CharacterAsset } from "@vibe-tavern/domain";
import { useGalleryStore } from "../../../stores/gallery-store.js";

interface GalleryLightboxProps {
  characterId: string;
  assets: CharacterAsset[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
}

/**
 * Fullscreen gallery lightbox — the "description workbench". A direct port of
 * the chat-attachment lightbox (AttachmentGrid.Lightbox) onto the gallery store:
 * shows the full image + its AI description, with inline Edit and cancellable
 * Regenerate (vision re-describe), plus prev/next across the gallery. Distinct
 * from GalleryViewer (the frameless floating quick-inspect panel): this is the
 * modal focused surface for reading/editing the description.
 *
 * Regeneration rides on the gallery store's per-character describe flow:
 * `describing[characterId].has(id)` is the in-flight flag, and cancel calls
 * `cancelDescribe` (aborts the in-flight vision request). Edit persists via
 * `updateDescription` (optimistic).
 *
 * The root mounts through createPortal(document.body) — the chat lightbox's
 * shape. The gallery grid lives inside the shared ScrollArea viewport, whose
 * `isolate` (load-bearing for its overlay lanes) confines every descendant
 * z-index to a stacking context BELOW the `sticky z-50` top bar; an inline
 * fixed z-[100] overlay there fails to dim the top bar (owner defect
 * 2026-12-06). The portal puts the overlay in the root stacking context.
 */
export function GalleryLightbox({ characterId, assets, index, onIndexChange, onClose }: GalleryLightboxProps) {
  const { t } = useT();
  const asset = assets[index];
  if (!asset) return null;

  const id = asset.id as string;
  const src = serveCharacterAssetUrl(characterId, id);
  const alt = asset.caption || "Gallery image";
  const hasNav = assets.length > 1;

  const describingSet = useGalleryStore((s) => s.describing[characterId]);
  const isRegenerating = describingSet?.has(id) ?? false;
  const describe = useGalleryStore((s) => s.describe);
  const cancelDescribe = useGalleryStore((s) => s.cancelDescribe);
  const updateDescription = useGalleryStore((s) => s.updateDescription);

  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState("");
  const [saving, setSaving] = useState(false);
  // Reset edit mode when navigating between images.
  useEffect(() => { setEditing(false); }, [index]);

  const currentDescription = asset.description?.trim() ?? "";

  const goNext = useCallback(() => { setEditing(false); onIndexChange((index + 1) % assets.length); }, [onIndexChange, index, assets.length]);
  const goPrev = useCallback(() => { setEditing(false); onIndexChange((index - 1 + assets.length) % assets.length); }, [onIndexChange, index, assets.length]);

  const startEdit = useCallback(() => { setEditText(currentDescription); setEditing(true); }, [currentDescription]);

  const saveDescription = useCallback(async () => {
    setSaving(true);
    try {
      await updateDescription(characterId, id, editText);
      setEditing(false);
    } finally {
      setSaving(false);
    }
  }, [updateDescription, characterId, id, editText]);

  const regenerate = useCallback(() => { void describe(characterId, [id]); }, [describe, characterId, id]);
  const cancelRegenerate = useCallback(() => { cancelDescribe(characterId); }, [cancelDescribe, characterId]);

  // Keyboard: Escape close, arrows navigate.
  useKeyDown(["Escape", "ArrowRight", "ArrowLeft"], (e) => {
    if (e.key === "Escape") onClose();
    else if (e.key === "ArrowRight" && hasNav) goNext();
    else if (e.key === "ArrowLeft" && hasNav) goPrev();
  });

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex animate-fade-in items-center justify-center bg-black/90 p-4 backdrop-blur-sm"
      onClick={editing ? undefined : onClose}
    >
      {/* Top-right action cluster: edit / regenerate(+cancel) / close. */}
      <div className="absolute right-4 top-4 z-10 flex gap-2">
        {!editing && (
          <>
            <CustomTooltip content={currentDescription ? t("gallery_edit_description") : t("gallery_add_description")}>
              <button
                className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 active:scale-95"
                onClick={(e) => { e.stopPropagation(); startEdit(); }}
                aria-label={currentDescription ? t("gallery_edit_description") : t("gallery_add_description")}
              >
                <Icons.edit className="h-4 w-4" />
              </button>
            </CustomTooltip>
            {isRegenerating ? (
              <CustomTooltip content={t("gallery_describe_regenerate")}>
                <button
                  className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full bg-danger/80 text-on-danger transition-colors hover:bg-danger active:scale-95"
                  onClick={(e) => { e.stopPropagation(); cancelRegenerate(); }}
                  aria-label={t("gallery_describe_regenerate")}
                >
                  <Icons.close className="h-4 w-4" />
                </button>
              </CustomTooltip>
            ) : (
              <CustomTooltip content={t("gallery_regenerate")}>
                <button
                  className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 active:scale-95"
                  onClick={(e) => { e.stopPropagation(); regenerate(); }}
                  aria-label={t("gallery_regenerate")}
                >
                  <Icons.regen />
                </button>
              </CustomTooltip>
            )}
          </>
        )}
        <CustomTooltip content={t("close")}>
          <button
            className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 active:scale-95"
            onClick={(e) => { e.stopPropagation(); onClose(); }}
            aria-label={t("close")}
          >
            <Icons.close className="h-5 w-5" />
          </button>
        </CustomTooltip>
      </div>

      {/* Prev / next nav. */}
      {hasNav && (
        <>
          <button
            aria-label={t("gallery_prev")}
            className="absolute left-4 top-1/2 flex h-12 w-12 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 active:scale-95"
            onClick={(e) => { e.stopPropagation(); goPrev(); }}
          >
            <Icons.Caret direction="l" className="h-6 w-6" />
          </button>
          <button
            aria-label={t("gallery_next")}
            className="absolute right-4 top-1/2 flex h-12 w-12 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 active:scale-95"
            onClick={(e) => { e.stopPropagation(); goNext(); }}
          >
            <Icons.Caret direction="r" className="h-6 w-6" />
          </button>
        </>
      )}

      {/* Image + description stack. CNR-8k: the stack rides the shared thin
          vertical lane — the max-h-full cap and width stay on the ROOT (caps
          as today), the centered stack layout + p-2 padding ride the content
          element (padding scrolls with content, the 8e idiom), and the
          backdrop-close click-guard moves to the root so clicks inside still
          stop propagation. This lightbox has no film strip (paging is the
          prev/next buttons + keyboard nav below), so no strip ref exists to
          repoint; the image is a plain fit-to-view img, not a zoom/pan stage. */}
      <ScrollArea
        scrollbarSize="thin"
        className="max-h-full w-full max-w-2xl"
        contentClassName="flex flex-col items-center gap-3 p-2"
        onClick={(e) => e.stopPropagation()}
      >
        <img
          src={src}
          alt={alt}
          className="max-h-[80vh] w-auto max-w-full shrink-0 rounded-md object-contain shadow-2xl"
          draggable={false}
        />

        {/* Caption (if any) — small label above the description. */}
        {asset.caption?.trim() && !editing && (
          <div className="w-full text-center text-[calc(var(--ui-fs)-2px)] leading-4 text-white/50">{asset.caption}</div>
        )}

        {/* Regenerating status. */}
        {isRegenerating && !editing && (
          <div className="w-full rounded-lg bg-white/10 px-4 py-2.5 text-center text-[var(--ui-fs)] leading-5 text-white/60">
            {t("gallery_regenerating")}
          </div>
        )}

        {/* Description (read). */}
        {currentDescription && !editing && !isRegenerating && (
          <div className="w-full rounded-lg bg-white/10 px-4 py-2.5 text-center text-[var(--ui-fs)] leading-relaxed text-white/80">
            {currentDescription}
          </div>
        )}

        {/* Empty-description hint. */}
        {!currentDescription && !editing && !isRegenerating && (
          <div className="w-full text-center text-[calc(var(--ui-fs)-2px)] leading-4 text-white/30">
            {t("gallery_no_description")}
          </div>
        )}

        {/* Edit mode. */}
        {editing && (
          <div className="flex w-full flex-col gap-2">
            <AutoTextarea
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              style={{}}
              maxRows={20}
              placeholder={t("gallery_add_description") + "…"}
              autoFocus
              onClick={(e) => e.stopPropagation()}
            />
            <div className="flex justify-end gap-2">
              <button
                className="cursor-pointer rounded-md bg-white/10 px-3 py-1.5 text-[var(--ui-fs)] leading-5 text-white/70 transition-colors hover:bg-white/20"
                onClick={(e) => { e.stopPropagation(); setEditing(false); }}
              >
                {t("cancel")}
              </button>
              <button
                className="cursor-pointer rounded-md bg-accent px-3 py-1.5 text-[var(--ui-fs)] leading-5 text-on-accent transition-colors hover:bg-accent/80 disabled:opacity-50"
                onClick={(e) => { e.stopPropagation(); void saveDescription(); }}
                disabled={saving}
              >
                {saving ? t("save") + "…" : t("save")}
              </button>
            </div>
          </div>
        )}
      </ScrollArea>
    </div>,
    document.body,
  );
}
