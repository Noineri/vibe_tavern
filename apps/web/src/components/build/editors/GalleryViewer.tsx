// fork #1 of AvatarPanel (../../settings/popovers/AvatarPanel.tsx)
// Correspondence: DesktopGalleryPanel / MobileLightbox mirror the avatar panel's desktop / mobile paths.
// Deviations: gallery asset adapter and shared src viewer, larger fit dimensions, frameless styling, themed frame and mobile-close hints.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useKeyDown } from "../../../hooks/use-key-down.js";
import { Icons } from "../../shared/icons.js";
import { useT } from "../../../i18n/context.js";
import { CustomTooltip } from "../../shared/Tooltip.js";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import {
  useImageZoomPan,
  useMediaAnchorBounds,
  type MediaAnchorBounds,
  clamp,
  MIN_ZOOM,
  TOPBAR_HEIGHT,
  getSidebarWidth,
  getAttachedPosition,
} from "../../../hooks/use-image-zoom-pan.js";
import { serveCharacterAssetUrl } from "../../../api/gallery-api.js";
import type { CharacterAsset } from "@vibe-tavern/domain";

interface GalleryViewerProps {
  characterId: string;
  asset: CharacterAsset;
  onClose: () => void;
}

/**
 * Floating frameless image viewer — one per open gallery tile (multiple may be
 * on screen at once). A direct copy of the AvatarPanel floating-window pattern:
 * bare image (no border/background), whole-frame zoom via CSS transform,
 * attached next to the sidebar, drag to move, wheel to zoom, double-click to
 * fit/100%, mobile pinch-zoom. This is the "quick inspect" surface; the fuller
 * description-edit experience lives in GalleryLightbox.
 */

function getFitZoom(naturalWidth: number, naturalHeight: number, bounds: MediaAnchorBounds | null): number {
  const maxVisualWidth = Math.min(560, Math.max(300, (bounds ? bounds.right - bounds.left : window.innerWidth - getSidebarWidth()) - 56));
  const maxVisualHeight = Math.min(640, Math.max(300, (bounds ? bounds.bottom - bounds.top : window.innerHeight - TOPBAR_HEIGHT) - 56));
  return Math.min(1, maxVisualWidth / naturalWidth, maxVisualHeight / naturalHeight);
}

/** Src-based floating zoom/pan viewer (IG-18 seam): the zoom/pan machinery
 *  shared by the character gallery (`GalleryViewer`) and the chat image-gen
 *  slot tile. Zero behavior change for the gallery — the adapter below
 *  delegates. */
export function FloatingImageViewer({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const isMobile = useIsMobile();

  if (isMobile) {
    return <MobileLightbox src={src} alt={alt} onClose={onClose} />;
  }
  return <DesktopGalleryPanel src={src} alt={alt} onClose={onClose} />;
}

/** Gallery adapter over {@link FloatingImageViewer}: resolves the gallery
 *  row's served URL + caption and delegates to the shared viewer. */
export function GalleryViewer({ characterId, asset, onClose }: GalleryViewerProps) {
  const src = serveCharacterAssetUrl(characterId, asset.id as string);
  const alt = asset.caption || "Gallery image";
  return <FloatingImageViewer src={src} alt={alt} onClose={onClose} />;
}

// ── Desktop: draggable floating panel (copy of AvatarPanel's DesktopAvatarPanel) ──

function DesktopGalleryPanel({
  src,
  alt,
  onClose,
}: {
  src: string;
  alt: string;
  onClose: () => void;
}) {
  const { t } = useT();
  const [pos, setPos] = useState(() => getAttachedPosition());
  const [zoom, setZoom] = useState(1);
  const [isReady, setIsReady] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const dragging = useRef(false);
  const attachedRef = useRef(true);
  const wheelRef = useRef<HTMLDivElement>(null);
  const dragStart = useRef({ x: 0, y: 0 });
  const frameRef = useRef<HTMLDivElement>(null);
  const bounds = useMediaAnchorBounds(frameRef);
  const zoomRef = useRef(1);
  const targetZoomRef = useRef(1);
  const fitZoomRef = useRef(1);
  const naturalSizeRef = useRef<{ width: number; height: number } | null>(null);
  const zoomRafRef = useRef<number | null>(null);

  const clampFramePos = useCallback((next: { x: number; y: number }) => {
    const rect = frameRef.current?.getBoundingClientRect();
    const width = rect?.width ?? 420;
    const height = rect?.height ?? 480;
    return {
      x: clamp(next.x, -width + 72, window.innerWidth - 48),
      y: clamp(next.y, -height + 72, window.innerHeight - Math.min(48, height)),
    };
  }, []);

  const setZoomInstant = useCallback((next: number) => {
    const resolved = Math.max(MIN_ZOOM, next);
    if (zoomRafRef.current !== null) {
      window.cancelAnimationFrame(zoomRafRef.current);
      zoomRafRef.current = null;
    }
    zoomRef.current = resolved;
    targetZoomRef.current = resolved;
    setZoom(resolved);
  }, []);

  const animateZoom = useCallback(function tick() {
    const diff = targetZoomRef.current - zoomRef.current;
    if (Math.abs(diff) < 0.001) {
      zoomRef.current = targetZoomRef.current;
      setZoom(targetZoomRef.current);
      zoomRafRef.current = null;
      return;
    }
    zoomRef.current += diff * 0.16;
    setZoom(zoomRef.current);
    zoomRafRef.current = window.requestAnimationFrame(tick);
  }, []);

  const setTargetZoom = useCallback((next: number) => {
    targetZoomRef.current = Math.max(MIN_ZOOM, next);
    if (zoomRafRef.current === null) {
      zoomRafRef.current = window.requestAnimationFrame(animateZoom);
    }
  }, [animateZoom]);

  const recomputeAttached = useCallback(() => {
    const size = naturalSizeRef.current;
    if (size) {
      const fitZoom = getFitZoom(size.width, size.height, bounds);
      fitZoomRef.current = fitZoom;
      setZoomInstant(fitZoom);
    }
    setPos(clampFramePos(bounds ? { x: bounds.left + 22, y: bounds.top + 16 } : getAttachedPosition()));
  }, [bounds, clampFramePos, setZoomInstant]);

  useEffect(() => {
    if (attachedRef.current) recomputeAttached();
  }, [recomputeAttached]);

  useKeyDown("Escape", onClose);

  useEffect(() => {
    return () => { if (zoomRafRef.current !== null) window.cancelAnimationFrame(zoomRafRef.current); };
  }, []);

  useEffect(() => {
    const onResize = () => {
      if (attachedRef.current) recomputeAttached();
      else setPos((current) => clampFramePos(current));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [clampFramePos, recomputeAttached]);

  useEffect(() => {
    const el = wheelRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      setTargetZoom(targetZoomRef.current * (1 - event.deltaY * 0.0011));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [setTargetZoom]);

  const onMouseDown = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    attachedRef.current = false;
    dragging.current = true;
    setIsDragging(true);
    dragStart.current = { x: event.clientX - pos.x, y: event.clientY - pos.y };
  };

  const onMouseMove = useCallback((event: MouseEvent) => {
    if (!dragging.current) return;
    setPos(clampFramePos({ x: event.clientX - dragStart.current.x, y: event.clientY - dragStart.current.y }));
  }, [clampFramePos]);

  const onMouseUp = useCallback(() => { dragging.current = false; setIsDragging(false); }, []);

  useEffect(() => {
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [onMouseMove, onMouseUp]);

  const toggleFit = () => {
    const fit = fitZoomRef.current;
    setTargetZoom(Math.abs(targetZoomRef.current - 1) < 0.04 ? fit : 1);
  };

  // Counter-scale the overlay button so it stays a fixed size regardless of
  // the panel's frame zoom (the whole frame is scaled via transform).
  const closeBtnStyle: React.CSSProperties = {
    transform: `scale(${1 / zoom})`,
    transformOrigin: "top right",
  };

  return (
    <CustomTooltip content={t("drag_scroll_zoom")}>
    <div
      ref={(el) => { frameRef.current = el; wheelRef.current = el; }}
      className={[
        "group fixed z-[600] inline-block select-none overflow-visible rounded-md shadow-[0_10px_35px_rgba(0,0,0,0.35)] opacity-0 transition-opacity duration-150 will-change-transform",
        isReady && "opacity-100",
        isDragging ? "cursor-grabbing" : "cursor-grab",
      ].join(" ")}
      style={{
        left: pos.x,
        top: pos.y,
        transform: `scale(${zoom})`,
        transformOrigin: "top left",
        pointerEvents: isReady ? "auto" : "none",
      }}
      onMouseDown={onMouseDown}
      onDoubleClick={toggleFit}
    >
      <img
        src={src}
        className="block h-auto w-auto max-w-none rounded-[5px] object-contain [-webkit-user-drag:none]"
        draggable={false}
        alt={alt}
        onLoad={(event) => {
          const img = event.currentTarget;
          naturalSizeRef.current = { width: img.naturalWidth, height: img.naturalHeight };
          if (attachedRef.current) recomputeAttached();
          requestAnimationFrame(() => setIsReady(true));
        }}
      />

      <CustomTooltip content={t("close")}>
          <button type="button"
            aria-label={t("close")}
            className="absolute right-2 top-2 flex h-9 w-9 cursor-pointer items-center justify-center rounded-full bg-black/55 text-white opacity-0 shadow transition-opacity duration-150 hover:bg-black/75 group-hover:opacity-100 [&_svg]:h-4 [&_svg]:w-4"
            style={closeBtnStyle}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={onClose}
          >
            <Icons.close />
          </button>
      </CustomTooltip>
    </div>
    </CustomTooltip>
  );
}

// ── Mobile: fullscreen pinch-zoom lightbox (copy of AvatarPanel's MobileLightbox) ──

function MobileLightbox({
  src,
  alt,
  onClose,
}: {
  src: string;
  alt: string;
  onClose: () => void;
}) {
  const { t } = useT();
  const { containerRef, imageRef, imageStyle, touchHandlers, handleTap } = useImageZoomPan();

  useKeyDown("Escape", onClose);

  return (
    <div
      ref={containerRef}
      className="fixed inset-0 z-[600] flex items-center justify-center bg-black/95"
      // touch-action none: see the matching comment in AvatarPanel's lightbox.
      style={{ touchAction: "none" }}
      onClick={onClose}
      onTouchStart={touchHandlers.onTouchStart}
      onTouchMove={touchHandlers.onTouchMove}
      onTouchEnd={touchHandlers.onTouchEnd}
      onTouchCancel={touchHandlers.onTouchCancel}
    >
      <CustomTooltip content={t("close")}>
        <button type="button"
          className="absolute right-3 top-3 z-10 flex h-11 w-11 cursor-pointer items-center justify-center rounded-full bg-black/55 text-white active:bg-black/75"
          onClick={(e) => { e.stopPropagation(); onClose(); }}
          aria-label={t("close")}
        >
          <Icons.close />
        </button>
      </CustomTooltip>
      <img
        ref={imageRef}
        src={src}
        alt={alt}
        className="max-h-full max-w-full select-none object-contain"
        style={imageStyle}
        draggable={false}
        onClick={(e) => { e.stopPropagation(); handleTap(); }}
      />
    </div>
  );
}
