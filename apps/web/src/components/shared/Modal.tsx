import { useCallback, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
// getModalPortal lives in modal-helpers.ts — import from there directly.
// Do NOT re-export here to keep this file Fast Refresh compatible.
import { registerOverlayPortal } from "./modal-helpers.js";
import { cn } from "../../lib/cn.js";
import { useIsMobile } from "../../hooks/use-mobile.js";

export interface ModalProps {
  /** Controls open state */
  open: boolean;
  /** Called when user requests close (Escape, overlay click) */
  onClose: () => void;
  /** Modal content — the caller provides the styled inner panel */
  children: ReactNode;
  /** Optional extra class on overlay div */
  overlayClassName?: string;
  /** When true, modal stays centered on mobile (for confirm/delete dialogs). Default: fullscreen on mobile. */
  compact?: boolean;
  /** When true, overlay is not rendered (caller provides its own or it's nested). */
  hideOverlay?: boolean;
  /** Accessible title for Radix Dialog. Hidden visually by default. */
  title?: string;
  /** Accessible description for Radix Dialog. Hidden visually by default. */
  description?: string;
  /** Optional Radix Dialog.Content auto-focus hook when caller wants to focus the container instead of the first button. */
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
}

export function Modal({
  open,
  onClose,
  children,
  overlayClassName,
  compact,
  hideOverlay,
  title = "Dialog",
  description = "Application dialog",
  onOpenAutoFocus,
  onCloseAutoFocus,
}: ModalProps) {
  const isMobile = useIsMobile();
  // Stable callback ref; the returned function is React 19's ref-cleanup
  // (unregister on unmount) — the same registration BottomSheet performs.
  // MUI step 3 (2026-09-11): without registration, a DropdownSelect popup in
  // a STACKED modal resolved getModalPortal() via the getElementById
  // fallback, which with two mounted Modals returns DOM-first = the BOTTOM
  // modal's anchor — the popup portaled into the bottom modal's z-context
  // and painted under the top modal (owner's phone: preset-import dropdown).
  // Registering makes the stack resolve the topmost OPEN modal instead.
  const portalAnchorRef = useCallback(
    (node: HTMLDivElement | null): (() => void) | undefined =>
      node === null ? undefined : registerOverlayPortal(node),
    [],
  );
  return (
    <Dialog.Root open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <Dialog.Portal>
        {!hideOverlay && (
        <Dialog.Overlay
          className={cn(
            "fixed inset-0 z-[500] bg-black/55 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
            overlayClassName,
          )}
        />
        )}
        <Dialog.Content
          className={cn(
            "fixed inset-0 z-[501] flex items-center justify-center pointer-events-none",
            !compact && isMobile && "w-full h-full rounded-none",
            compact && "p-4",
          )}
          onPointerDownOutside={(e) => e.preventDefault()}
          onInteractOutside={(e) => e.preventDefault()}
          onOpenAutoFocus={onOpenAutoFocus}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          {/* For hideOverlay callers (the confirm-style modals stacked on top of
              other modals), render the backdrop blur INSIDE Dialog.Content's
              z-[501] stacking context instead of as a separate z-[500] overlay.
              A separate z-500 overlay would be hidden behind a parent modal's
              z-501 content; this in-content layer paints above the parent AND
              (being the first positioned child) stays behind the panel below. */}
          {hideOverlay && (
            <div aria-hidden className="absolute inset-0 bg-black/55 backdrop-blur-[2px]" />
          )}
          <Dialog.Title className="sr-only">{title}</Dialog.Title>
          <Dialog.Description className="sr-only">{description}</Dialog.Description>
          <div className={cn(
            "relative pointer-events-auto",
            compact && "max-w-sm",
            // On mobile fullscreen (non-compact), stretch the wrapper to fill
            // Dialog.Content so children using `h-full` resolve against the
            // viewport instead of collapsing to content height (which broke
            // inner `overflow-y-auto` scrolling). Centering is preserved so
            // small fixed-size panels (e.g. MobileAccessModal) still center.
            !compact && isMobile && "flex h-full w-full items-center justify-center",
          )}>{children}</div>
            {/* Portal anchor for nested Radix components (Select, Popover).
                It must be inside Dialog.Content for Radix focus trapping, but Dialog.Content
                must not use CSS transforms or fixed dropdown coordinates become wrong. */}
            <div
              id="modal-portal"
              data-overlay-portal="modal"
              ref={portalAnchorRef}
              style={{ position: "fixed", top: 0, left: 0, width: 0, height: 0, overflow: "visible", pointerEvents: "auto", zIndex: 1 }}
            />
          </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
