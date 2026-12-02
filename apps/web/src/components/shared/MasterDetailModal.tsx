import { type ReactNode, createContext, useContext, useState, useEffect } from "react";
import { cn } from "../../lib/cn.js";
import { useIsMobile } from "../../hooks/use-mobile.js";
import { useT } from "../../i18n/context.js";
import { Modal } from "./Modal.js";
import { modalPanelCls } from "./modal-helpers.js";
import { Icons } from "./icons.js";
import { CustomTooltip } from "./Tooltip.js";
import { SegmentedControl } from "./SegmentedControl.js";
import { ScrollArea } from "./scroll-area.js";

interface MasterDetailContextValue {
  isMobile: boolean;
  isDetailOpen: boolean;
  openDetail: () => void;
  closeDetail: () => void;
}

const MasterDetailContext = createContext<MasterDetailContextValue | null>(null);

export function useMasterDetail() {
  const ctx = useContext(MasterDetailContext);
  if (!ctx) throw new Error("useMasterDetail must be used within MasterDetailModal");
  return ctx;
}

export function MasterDetailMobileDrillDown({
  onSelect,
  ariaLabel,
  className,
}: {
  onSelect?: () => void;
  /** Overrides the generic mobile drill-down name with the selected item's name. */
  ariaLabel?: string;
  className?: string;
}) {
  const { openDetail } = useMasterDetail();
  const { t } = useT();
  return (
    <button
      type="button"
      aria-label={ariaLabel ?? t("master_detail_open")}
      className={cn("shrink-0 px-2 text-t3 transition-colors hover:text-t1 md:hidden", className)}
      onClick={(e) => { 
        e.stopPropagation(); 
        if (onSelect) onSelect(); 
        openDetail(); 
      }}
    >
      <Icons.Caret direction="r" />
    </button>
  );
}

/** Optional segmented tabs docked at the bottom of the modal header.
 *  Generic over the tab-id union so consumers pass their `Tab` type straight
 *  through with no casts. Rendered as a `SegmentedControl`; on mobile it stays
 *  on the main (non-drill-down) header, exactly like hand-placed header tabs. */
export interface MasterDetailModalTabs<T extends string = string> {
  items: Array<{ value: T; label: ReactNode; disabled?: boolean; tooltip?: ReactNode }>;
  active: T;
  onChange: (value: T) => void;
}

export interface MasterDetailFooterAction {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  /** Prevents the action from being activated. */
  disabled?: boolean;
  /** Applies destructive-action color treatment. */
  destructive?: boolean;
}

export function MasterDetailFooter({
  actions = [],
  onClose,
  right,
  mobileBottomRow,
}: {
  actions?: MasterDetailFooterAction[];
  onClose?: () => void;
  right?: ReactNode;
  /** MOBILE-ONLY second footer row, rendered full-width below the action row
   *  (MUI W7, owner 2026-09-11). The `right` slot is one atomic line next to
   *  the icon actions — whatever must NOT share that line on a phone (the
   *  provider footers' inline settings blocks) goes here instead. Desktop
   *  never renders it; consumers keep their desktop-inline copy inside
   *  `right` behind `!isMobile`. */
  mobileBottomRow?: ReactNode;
}) {
  const isMobile = useIsMobile();
  const { t } = useT();
  return (
    <div
      className={cn(
        "flex shrink-0 items-center gap-2.5 border-t border-border",
        // MUI step 1 (owner 2026-09-11): on phones the modal is h-[100dvh] and
        // the browser's bottom bar / system gesture curtain covers the footer's
        // bottom edge — Save sat behind it and the owner had to switch to
        // desktop view. The footer expands UPWARD via safe-area-aware bottom
        // padding (the house pattern: MediaModal / LorebookEditor /
        // ExperienceModal / BottomSheet), keeping the 10px base padding.
        isMobile
          ? "flex-wrap px-3 pt-2.5 pb-[calc(env(safe-area-inset-bottom,0px)+0.625rem)]"
          : "py-3.5 px-5",
      )}
    >
      {actions.map((a) =>
        isMobile ? (
          <button
            key={a.label}
            type="button"
            className={cn(
              "flex h-9 w-9 items-center justify-center rounded-md bg-s3 text-t3 active:bg-s2",
              a.destructive && "text-danger active:bg-danger/10",
              a.disabled && "cursor-default opacity-50",
            )}
            onClick={a.onClick}
            aria-label={a.label}
            disabled={a.disabled}
          >
            {a.icon}
          </button>
        ) : (
          <span
            key={a.label}
            className={cn(
              "flex cursor-pointer items-center gap-1 font-ui text-[calc(var(--ui-fs)-2px)] text-t3 transition-all hover:text-t1",
              a.destructive && "text-danger hover:text-danger",
              a.disabled && "pointer-events-none cursor-default opacity-50",
            )}
            onClick={a.disabled ? undefined : a.onClick}
            aria-disabled={a.disabled || undefined}
          >
            {a.icon} {a.label}
          </span>
        ),
      )}
      {/* MUI W7 (owner 2026-09-11): the right slot stays ONE atomic line —
          consumers pass only what fits a phone row next to the icon actions
          (Cancel + icon-mode Save). Step 18 wrapped THIS group instead; the
          auto-width group ballooned to its max-content size (~610px) and
          justify-end pushed the settings past the viewport edge. */}
      <div className="ml-auto flex min-w-0 items-center gap-2.5">
        {!isMobile && onClose && (
          <button
            type="button"
            className="h-[37px] cursor-pointer rounded-md border border-border bg-surface py-0 px-[21px] font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-t2 transition-all hover:bg-s2 hover:text-t1"
            onClick={onClose}
          >
            {t("close")}
          </button>
        )}
        {right}
      </div>
      {isMobile && mobileBottomRow ? (
        // Definite-width row: w-full resolves against the flex-wrap FOOTER
        // (336px at a 360px viewport), not against an auto-width group —
        // that resolution difference was the step-18 failure mode.
        <div className="w-full min-w-0">{mobileBottomRow}</div>
      ) : null}
    </div>
  );
}

export interface MasterDetailParentBack {
  /** Parent-screen label rendered next to the back chevron (consumer-owned, no i18n key). */
  label: string;
  onBack: () => void;
}

export interface MasterDetailModalProps<T extends string = string> {
  isOpen: boolean;
  onClose: () => void;

  /** The global modal title. */
  title: ReactNode;
  /** Subtitle below the title (desktop only). */
  subtitle?: ReactNode;
  /** Mobile drill-down header title. Defaults to `title`. */
  detailTitle?: ReactNode;
  /** Extra buttons to place next to the close icon on the desktop header and mobile main header. */
  headerActions?: ReactNode;
  /** Extra content to place at the very bottom of the global header. For plain
   *  segmented tabs prefer the declarative `tabs` prop instead. */
  headerBottom?: ReactNode;
  /** Segmented tabs docked at the bottom of the global header (desktop and
   *  mobile main view). Optional — omit for tab-less master-detail modals. */
  tabs?: MasterDetailModalTabs<T>;
  /** Shows an unsaved orange dot next to the title. */
  dirty?: boolean;

  /** Content for the left column (list). Can be a render prop to access openDetail. */
  masterContent: ReactNode | ((ctx: { openDetail: () => void }) => ReactNode);
  /** Open a deep-linked item directly in the mobile detail pane. */
  openInDetail?: boolean;
  /** Content for the right column (editor). */
  detailContent: ReactNode | ((ctx: { closeDetail: () => void }) => ReactNode);

  /** The global footer. On desktop: spans full width. On mobile: visible only when isDetailOpen = true. */
  footer?: ReactNode;

  /** Hook for when user clicks back on mobile */
  onBack?: () => void;
  /** Optional leave guard: invoke the continuation only after navigation is approved. */
  beforeBack?: (continueBack: () => void) => void;

  /** Optional parent-level back (AP-3): a quiet «‹ {label}» link above the
   *  desktop title and a back chevron before the phone MAIN-header title.
   *  While a detail drill-down is open the drill-down back keeps priority —
   *  the phone chevron shows only on the main header. No consumer yet
   *  (AP-27 wires the assistant-settings summary); absent = no link. */
  parentBack?: MasterDetailParentBack;

  /** CSS classes for the outermost container on desktop. (On mobile, it's always full screen). */
  containerClassName?: string;
  /** CSS classes for the master (left) column wrapper on desktop. */
  masterClassName?: string;
  /** CSS classes for the detail (right) column wrapper on desktop. */
  detailClassName?: string;
  /** CSS classes for the detail column wrapper on mobile. Defaults to "p-4". */
  mobileDetailClassName?: string;
  /** CSS classes for the desktop header wrapper. */
  headerClassName?: string;
}

export function MasterDetailModal<T extends string = string>({
  isOpen,
  onClose,
  title,
  subtitle,
  detailTitle,
  headerActions,
  headerBottom,
  tabs,
  dirty,
  masterContent,
  openInDetail = false,
  detailContent,
  footer,
  onBack,
  beforeBack,
  parentBack,
  // Sizes only — the panel chrome rides modalPanelCls at the composition
  // below, so a custom containerClassName can never drop the canon shape.
  containerClassName = "max-h-[calc(100vh-60px)] max-w-[calc(100vw-32px)] h-[880px] w-[1080px]",
  masterClassName = "flex w-[220px] shrink-0 flex-col border-r border-border",
  detailClassName = "p-6",
  mobileDetailClassName = "p-4",
  headerClassName,
}: MasterDetailModalProps<T>) {
  const isMobile = useIsMobile();
  const { t } = useT();
  const [isDetailOpen, setIsDetailOpen] = useState(isOpen && openInDetail);

  useEffect(() => {
    setIsDetailOpen(isOpen && openInDetail);
  }, [isOpen, openInDetail]);

  if (!isOpen) return null;

  const handleBack = () => {
    const continueBack = () => {
      setIsDetailOpen(false);
      if (onBack) onBack();
    };
    if (beforeBack) beforeBack(continueBack);
    else continueBack();
  };

  const desktopHeader = (
    <div className={cn("shrink-0 border-b border-border", headerClassName || (isMobile ? "px-3 py-2.5" : "px-6 pt-5"))}>
      <div className={cn(isMobile && parentBack ? "flex items-center gap-2" : "flex items-start justify-between", !isMobile && !headerBottom && !tabs && !headerClassName && "pb-4")}>
        {isMobile && parentBack && (
          <button
            type="button"
            aria-label={parentBack.label}
            className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-lg text-t3 active:bg-s2 transition-colors hover:bg-s2 hover:text-t1"
            onClick={parentBack.onBack}
          >
            <Icons.Caret direction="l" />
          </button>
        )}
        <div className={isMobile && parentBack ? "min-w-0 flex-1" : undefined}>
          {!isMobile && parentBack && (
            <button
              type="button"
              onClick={parentBack.onBack}
              className="mb-1 inline-flex cursor-pointer items-center gap-0.5 font-ui text-[calc(var(--ui-fs)-2px)] text-t3 transition-colors hover:text-t1"
            >
              <Icons.Caret direction="l" />
              {parentBack.label}
            </button>
          )}
          <div className={cn("font-body font-semibold text-t1", isMobile ? "text-[calc(var(--ui-fs)+2px)]" : "text-[calc(var(--ui-fs)+4px)] mb-1")}>
            {title}
            {dirty && (
              <CustomTooltip content={t("unsaved_changes_title")}>
                <span className="ml-1.5 inline-block h-[7px] w-[7px] shrink-0 rounded-full bg-accent align-middle" />
              </CustomTooltip>
            )}
          </div>
          {!isMobile && subtitle && (
            <div className="font-ui text-[calc(var(--ui-fs)-1px)] text-t3">{subtitle}</div>
          )}
        </div>
        <div className="flex items-center gap-2">
          {headerActions}
          <button
            type="button"
            aria-label={t("close")}
            className={cn(
              "flex shrink-0 cursor-pointer items-center justify-center text-t3 transition-colors",
              isMobile ? "h-10 w-10 rounded-lg active:bg-s2" : "h-8 w-8 rounded-md hover:bg-s2 hover:text-t1"
            )}
            onClick={onClose}
          >
            <Icons.Close />
          </button>
        </div>
      </div>
      {headerBottom}
      {tabs && (
        <div className="mt-3 max-md:pr-1">
          {/* MUI step 20: on narrow screens the provider tabs (LLM/TTS/STT)
              exceed the row — the control becomes a horizontal drag with no
              scrollbar strip instead of cramming its labels. */}
          <SegmentedControl value={tabs.active} options={tabs.items} onChange={tabs.onChange} mobileScroll />
        </div>
      )}
    </div>
  );

  const mobileDrillHeader = (
    <div className="shrink-0 border-b border-border px-3 py-2.5">
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-label={t("back")}
          className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-lg text-t3 active:bg-s2 transition-colors hover:bg-s2 hover:text-t1"
          onClick={handleBack}
        >
          <Icons.Caret direction="l" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="truncate font-body text-[calc(var(--ui-fs)+2px)] font-medium text-t1">
            {detailTitle ?? title}
          </div>
        </div>
        <button
          type="button"
          aria-label={t("close")}
          className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-lg text-t3 active:bg-s2 transition-colors hover:bg-s2 hover:text-t1"
          onClick={onClose}
        >
          <Icons.Close />
        </button>
      </div>
    </div>
  );

  return (
    <Modal open={isOpen} onClose={onClose}>
      <MasterDetailContext.Provider
        value={{
          isMobile,
          isDetailOpen,
          openDetail: () => setIsDetailOpen(true),
          closeDetail: () => setIsDetailOpen(false),
        }}
      >
        <div
          className={cn(
            // Frost UNDER the content (R-8): any non-none backdrop-filter on
            // the panel — even blur(0) in opaque themes — makes the panel a
            // containing block for position:fixed descendants, so dnd-kit's
            // DragOverlay (fixed, rendered inline in the panel tree) resolved
            // against the panel box and appeared offset right/down of the
            // cursor in every master-detail list. .glass-blur-under moves the
            // fill + frost to a z:-1 ::before underlayer — same frost rect and
            // look, panel itself keeps backdrop-filter: none. Opaque themes
            // remain byte-identical (--glass-bg == --surface, blur 0).
            // The chrome half lives in modalPanelCls (desktop-only); mobile
            // stays a chromeless glass fullscreen.
            "flex flex-col",
            isMobile
              ? "glass-blur-under h-[100dvh] w-[100dvw] overflow-hidden"
              : cn(modalPanelCls, containerClassName),
          )}
          onClick={(e) => e.stopPropagation()}
        >
          {/* HEADER SECTION */}
          {isMobile ? (isDetailOpen ? mobileDrillHeader : desktopHeader) : desktopHeader}

          {/* BODY SECTION */}
          <div className="flex min-h-0 flex-1">
            {(!isMobile || !isDetailOpen) && (
              <div className={cn("flex flex-col min-h-0", isMobile ? "w-full" : masterClassName)}>
                {typeof masterContent === "function" ? masterContent({ openDetail: () => setIsDetailOpen(true) }) : masterContent}
              </div>
            )}
            {(!isMobile || isDetailOpen) && (
              // CNR-8f: the detail pane scrolls on the shared thin ScrollArea
              // lane (3px rest / 5px hover) instead of the native fallback; the
              // pane keeps a scroller SEPARATE from the master list (independent
              // scroll identities). The pane padding classes move onto the
              // content element so padding scrolls with the content, exactly as
              // it did on the native overflow-y-auto pane (the 8c–8e rule).
              // Callers pass padding (+ scrollbar-hide, now inert under the
              // primitive's own chrome hiding) only — no layout-critical extras.
              <ScrollArea
                scrollbarSize="thin"
                className="flex-1"
                contentClassName={isMobile ? mobileDetailClassName : detailClassName}
              >
                {typeof detailContent === "function" ? detailContent({ closeDetail: () => setIsDetailOpen(false) }) : detailContent}
              </ScrollArea>
            )}
          </div>

          {/* FOOTER SECTION */}
          {(!isMobile || isDetailOpen) && footer}
        </div>
      </MasterDetailContext.Provider>
    </Modal>
  );
}
