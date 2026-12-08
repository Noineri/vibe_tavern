import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Command } from "cmdk";
import { cn } from "../../lib/cn.js";
import { useT } from "../../i18n/context.js";
import { Ic } from "./icons.js";
import { useOverlayPortalSession } from "./modal-helpers.js";
import { ScrollArea } from "./scroll-area.js";

// cmdk (and Radix Select before it) cannot represent an empty-string value as a
// real selectable item: an empty value is treated as "no value". The sentinel
// stands in for the empty choice; handleSelect() maps it back to "".
const EMPTY_VALUE = "__dropdown_select_empty__";

export interface DropdownOption {
  id: string;
  /** Plain string for searchable use; may be any ReactNode when the label
   *  carries an icon (ReactNode labels simply never match a search query —
   *  they stay visible instead of silently disappearing). Passed through
   *  unchanged by SegmentedControl's mobileSelect mode. */
  label: ReactNode;
  detail?: ReactNode;
  /** Optional plain-text search target when `label` is a ReactNode or when
   *  filtering should also match metadata beyond the visible label. */
  searchText?: string;
  /** Optional trailing action node rendered at the item's right edge inside
   *  the dropdown (e.g. per-version rename/delete icons). Pointer events on it
   *  are stopped so tapping the action does NOT also select the option. */
  trailing?: ReactNode;
}

export interface DropdownSelectProps {
  value: string;
  options: DropdownOption[];
  /** Optional grouped rendering (e.g. "Favorites" above "All models"). When
 *  provided, the list renders one section per group with an optional label
 *  header; `options` continues to drive the trigger's display value. Search
 *  filters within every group and hides empty groups. */
  groups?: Array<{ id: string; label?: string; options: DropdownOption[] }>;
  placeholder?: string;
  searchPlaceholder?: string;
  defaultOption?: string;
  /** Optional secondary line for `defaultOption` inside the list and inside
 *  the collapsed trigger when `triggerDetail` is enabled and `placeholder` is
 *  not overriding it. */
  defaultOptionDetail?: ReactNode;
  onChange: (value: string) => void;
  className?: string;
  disabled?: boolean;
  searchable?: boolean;
  /** When provided, REPLACES the default trigger chrome entirely (the caller
 *  owns the full class string — cn is a plain join, so conflicting utilities
 *  cannot be "overridden"; a full replacement avoids that fight). */
  triggerClassName?: string;
  /** Optional data-testid for the trigger button (matching ToolbarSelect's
 *  caller-owned trigger testid convention). */
  triggerTestId?: string;
  /** Optional node rendered before the display label (e.g. a leading icon). */
  triggerLeading?: ReactNode;
  /** Popover side relative to the trigger. Defaults to "bottom"; sites whose
 *  trigger sits at the bottom of a panel (chat input bars) pass "top". */
  side?: "top" | "bottom";
  /** Fixed popup width in px. Decouples the dropdown from the trigger's width
 *  (mirrors ToolbarSelect's `contentWidth`): a trigger clamped narrow for
 *  layout stability (e.g. w-[240px] in a chat input bar) can still open a
 *  wide popup when the options need more room (long model ids + trailing
 *  star + context length). Default: follow the trigger width. */
  contentWidth?: number;
  /** Whether the selected option's `detail` renders inside the COLLAPSED
 *  trigger. Default true (historical behavior — form-field dropdowns like
 *  the TTS narration picker show it inline). Inline/footer controls pass
 *  false: an arbitrary-length description inside a nowrap trigger
 *  guarantees an oversized control (inline-row gotcha, AGENTS.md — the
 *  STT dictation footer shipped exactly that defect). The detail always
 *  renders IN FULL inside the opened list, wrapping, never truncated. */
  triggerDetail?: boolean;
  /** Opt-in stacked, wrapping presentation for the collapsed trigger value and
 *  detail (e.g. OpenRouter route names and multi-price rows on narrow screens).
 *  Switches the trigger value branch directly without keeping nowrap/ellipsis
 *  classes; defaults to false so existing single-line fields stay unchanged. */
  triggerWrap?: boolean;
  id?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}

// Built on cmdk (Command) + Radix Popover: a real searchable combobox.
// cmdk keeps the search input focused while arrow keys move the active item
// (roving via aria-activedescendant), so typing ↔ arrow ↔ typing just works.
// The previous implementation nested a free-text <input> inside Radix Select;
// Radix Select's keyboard model is focus-roving over its own items, so blurring
// the input to "hand off" to item nav landed focus on <body> and ArrowUp/Down
// were no-ops. cmdk's single focus scope fixes that.
export function DropdownSelect({
  value,
  options,
  groups,
  placeholder,
  searchPlaceholder,
  defaultOption,
  defaultOptionDetail,
  onChange,
  className,
  disabled,
  searchable = true,
  triggerClassName,
  triggerDetail = true,
  triggerWrap = false,
  triggerTestId,
  triggerLeading,
  side = "bottom",
  contentWidth,
  id,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": ariaDescribedBy,
}: DropdownSelectProps) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const commandRef = useRef<HTMLDivElement>(null);

  // Popup portal container, frozen per popup-open session — the shared
  // `useOverlayPortalSession` (modal-helpers; see the SHEET_PORTAL_SELF_TARGETING
  // rationale there). The rising edge of `open` always goes through
  // handleOpenChange, so the container is captured in the same event/batch
  // as the open flip.
  const { portalContainer, capturePortalSession } = useOverlayPortalSession();

  const selected = (groups ? groups.flatMap((g) => g.options) : options).find((o) => o.id === value);
  // Empty value: a caller's own placeholder wins (sites that pass both a
  // prompt like «Choose a script…» and a «None» row show the prompt); without
  // one, the empty value IS the default choice — name it like the list's
  // empty-id row does. The last resort is translated, never a hardcoded
  // English default in a RU UI.
  const display =
    selected?.label || value || placeholder || defaultOption || t("dropdown_select_placeholder");
  const selectedDetail = selected
    ? selected.detail
    : !value && !placeholder && defaultOption
      ? defaultOptionDetail
      : undefined;

  const matches = (o: DropdownOption) =>
    // ReactNode labels have no searchable text — keep them visible rather
    // than filtering them out of existence on every query unless `searchText`
    // is explicitly provided.
    !searchable ||
    (o.searchText !== undefined
      ? o.searchText.toLowerCase().includes(search.toLowerCase())
      : typeof o.label === "string"
        ? o.label.toLowerCase().includes(search.toLowerCase())
        : true);

  // The default row is first in the list and cmdk highlights the first item, so
  // while a search is typed it must match like any other row — otherwise Enter
  // after a search picks the (empty) default instead of the first match.
  const showDefaultRow =
    !searchable || !search || (defaultOption ?? "").toLowerCase().includes(search.toLowerCase());

  const filtered = options
    .filter((o) => o.id !== "") // empty-id options rendered as defaultOption below
    .filter(matches);

  const filteredGroups = groups?.map((g) => ({
    ...g,
    options: g.options.filter((o) => o.id !== "").filter(matches),
  }));
  const flatGroupedCount = filteredGroups?.reduce((n, g) => n + g.options.length, 0) ?? 0;

  function handleSelect(id: string) {
    onChange(id);
    setOpen(false);
  }

  function handleOpenChange(isOpen: boolean) {
    if (isOpen) capturePortalSession();
    setOpen(isOpen);
    if (isOpen && searchable) setSearch("");
  }

  // cmdk auto-focuses its Command.Input when present (searchable mode). In
  // non-searchable mode there is no input, so move focus onto the Command root
  // — its keydown handler drives arrow/enter navigation over the items.
  function handleOpenAutoFocus(e: Event) {
    if (!searchable) {
      e.preventDefault();
      commandRef.current?.focus();
    }
  }

  function handleTriggerKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (!disabled && !open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      handleOpenChange(true);
    }
  }

  // When inside an overlay (Modal, BottomSheet), `portalContainer` is the
  // topmost overlay's anchor so the content stays within that overlay's
  // focus scope AND paints above it; outside any overlay it is `undefined`
  // (portal to body). Resolved ONCE per popup-open session by the hook.

  function renderOptionContent(label: ReactNode, detail?: ReactNode) {
    return (
      <div className="flex min-w-0 flex-col gap-[1px]">
        <span className="min-w-0 break-words">{label}</span>
        {detail && (
          <span
            className={cn(
              "min-w-0 break-words text-[calc(var(--ui-fs)-3px)] text-t2",
              triggerWrap && "tabular-nums",
            )}
          >
            {detail}
          </span>
        )}
      </div>
    );
  }

  function renderOption(o: DropdownOption) {
    return (
      <Command.Item
        key={o.id}
        value={o.id}
        onSelect={() => handleSelect(o.id)}
        className={cn(
          "flex cursor-pointer items-center rounded px-2.5 py-1.5 font-ui text-[calc(var(--ui-fs)-2px)] outline-none transition-colors",
          // cmdk sets data-selected="true"|"false" on every item, so the
          // selector must pin the value (=true) — bare data-[selected]
          // (presence) matches both and hides the active highlight.
          o.id === value
            ? "bg-accent-dim font-medium text-accent-t"
            : "text-t1 hover:bg-s2 data-[selected=true]:bg-s2",
        )}
      >
        {/* Popup rows grow DOWN, never sideways (the STT footer incident,
         * 2026-09-05): both the label and the description wrap in full —
         * authored setting text is never ellipsized (owner rule), and
         * user-data labels don't truncate here either because this list IS
         * the place the full value lives. Vertical scroll handles length;
         * horizontal scroll must never appear. */}
        {renderOptionContent(o.label, o.detail)}
        {o.trailing && (
          // Stop pointer events so clicking a trailing action (rename /
          // delete) does NOT fire the cmdk item's onSelect.
          <span
            className="ml-auto flex shrink-0 items-center gap-0.5"
            onPointerDown={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            {o.trailing}
          </span>
        )}
      </Command.Item>
    );
  }

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger asChild>
        <button
          id={id}
          type="button"
          data-testid={triggerTestId}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={ariaDescribedBy}
          onKeyDown={handleTriggerKeyDown}
          className={cn(
            "flex items-center justify-between gap-2 font-ui transition-colors duration-150",
            triggerClassName ??
              cn(
                "w-full rounded-[6px] border border-border bg-s2 px-[13px] py-[7px] text-[calc(var(--ui-fs)-1px)] text-t1 hover:border-accent",
                triggerWrap && "min-w-0 text-left",
                open && "border-accent",
              ),
            disabled && "pointer-events-none opacity-40",
            className,
          )}
        >
          <span className={cn("flex min-w-0 items-center gap-1.5", triggerWrap && "flex-1")}>
            {triggerLeading}
            {triggerWrap ? (
              <span className="flex min-w-0 flex-1 flex-col gap-[1px] text-left">
                <span className="min-w-0 whitespace-normal break-words leading-snug">{display}</span>
                {triggerDetail && selectedDetail ? (
                  <span className="min-w-0 whitespace-normal break-words text-[calc(var(--ui-fs)-3px)] font-medium leading-snug text-t2 tabular-nums">
                    {selectedDetail}
                  </span>
                ) : null}
              </span>
            ) : (
              <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-left">
                {display}
                {triggerDetail && selectedDetail ? (
                  <span className="ml-2 text-[calc(var(--ui-fs)-3px)] font-medium text-t2">
                    {selectedDetail}
                  </span>
                ) : null}
              </span>
            )}
          </span>
          <span aria-hidden="true" className="ml-2 shrink-0 text-t3">{Ic.caret("d")}</span>
        </button>
      </Popover.Trigger>

      <Popover.Portal container={portalContainer}>
        <Popover.Content
          side={side}
          sideOffset={4}
          align="start"
          onOpenAutoFocus={handleOpenAutoFocus}
          onCloseAutoFocus={(e) => e.preventDefault()}
          className="glass-blur z-[400] overflow-hidden rounded-md border border-border bg-glass-bg shadow-[0_8px_30px_rgba(0,0,0,0.6)] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
          style={{
            width: contentWidth ?? "var(--radix-popover-trigger-width)",
            maxHeight: 260,
          }}
        >
          <Command
            ref={commandRef}
            shouldFilter={false}
            loop
            className="flex flex-col outline-none"
          >
            {searchable && (
              <div className="border-b border-border2 bg-s2 p-2">
                <Command.Input
                  placeholder={searchPlaceholder ?? t("dropdown_search_placeholder")}
                  value={search}
                  onValueChange={setSearch}
                  className="w-full rounded border border-border bg-surface px-2 py-[5px] font-ui text-[calc(var(--ui-fs)-2px)] text-t1 outline-none focus:border-accent"
                />
              </div>
            )}
            {/* CNR-8d: the list body scrolls on the shared thin ScrollArea
             *  lane (3px rest / 5px hover) instead of the native 8px fallback;
             *  the height cap moves onto the ScrollArea root so it still limits
             *  the popup (the primitive is flex-col, its viewport takes the
             *  remaining space). cmdk scrolls the active item with element-level
             *  scrollIntoView, which rides the ScrollArea viewport unchanged. */}
            <ScrollArea
              scrollbarSize="thin"
              className={searchable ? "max-h-[190px]" : "max-h-[240px]"}
            >
              <Command.List label={ariaLabel} className="p-1">
                {defaultOption && showDefaultRow && (
                  <Command.Item
                    value={EMPTY_VALUE}
                    onSelect={() => handleSelect("")}
                    className={cn(
                      "flex cursor-pointer items-center rounded px-2.5 py-1.5 font-ui text-[calc(var(--ui-fs)-2px)] outline-none transition-colors",
                      !value
                        ? "bg-accent-dim font-medium text-accent-t"
                        : "text-t1 hover:bg-s2 data-[selected=true]:bg-s2",
                    )}
                  >
                    {defaultOptionDetail || triggerWrap
                      ? renderOptionContent(defaultOption, defaultOptionDetail)
                      : defaultOption}
                  </Command.Item>
                )}
                {filteredGroups
                  ? filteredGroups.map((g) =>
                      g.options.length > 0 ? (
                        <div key={g.id}>
                          {g.label && (
                            <div className="px-2.5 pb-0.5 pt-1.5 font-ui text-[calc(var(--ui-fs)-3px)] font-medium uppercase tracking-wide text-t3">
                              {g.label}
                            </div>
                          )}
                          {g.options.map(renderOption)}
                        </div>
                      ) : null,
                    )
                  : filtered.map(renderOption)}
                {(filteredGroups ? flatGroupedCount === 0 : filtered.length === 0) && (
                  <div className="px-2.5 py-1.5 text-center font-ui text-[calc(var(--ui-fs)-3px)] text-t4">
                    —
                  </div>
                )}
              </Command.List>
            </ScrollArea>
          </Command>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
