/**
 * BC-12 tests: shared Checkbox indeterminate state, `useBulkSelection`,
 * `BulkSelectionBar`, `BulkDeleteConfirmModal`, and typed wire-code maps.
 *
 * Uses the shared `i18n-context-seam` (interpolating the real EN templates
 * with no global i18next mutation) and `useDomEnv()`, querying through
 * `render()`'s returned helpers (`baseElement` for Radix Modal portals).
 */
import { describe, expect, mock, test } from "bun:test";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";

useDomEnv();

const { act, render, fireEvent } = await import("@testing-library/react");
const enLocale = (await import("../../i18n/locales/en.json")).default;
const ruLocale = (await import("../../i18n/locales/ru.json")).default;
const zhLocale = (await import("../../i18n/locales/zh-cn.json")).default;

installI18nContextSeam({
  interpolateKeys: [
    "delete",
    "cancel",
    "bulk_selection_select_all",
    "bulk_selection_deselect_all",
    "bulk_selection_all",
    "bulk_selection_count",
    "bulk_selection_clear",
    "bulk_selection_count_clear_aria",
    "bulk_selection_exit",
    "bulk_confirm_scope_count",
    "bulk_confirm_irreversible",
    "bulk_conflict_scope",
    "bulk_conflict_busy",
    "bulk_failure_busy",
    "bulk_failure_constraint",
    "bulk_failure_internal",
    "bulk_warning_cascaded_children",
    "bulk_warning_dangling_refs_cleaned",
  ],
});

const { Checkbox } = await import("./Checkbox.js");
const { TooltipProvider } = await import("./Tooltip.js");
const {
  BulkSelectionBar,
  BulkDeleteConfirmModal,
  getBulkConflictMessageKey,
  getBulkFailureReasonMessageKey,
  getBulkCleanupWarningMessageKey,
} = await import("./bulk-selection-bar.js");
const { useBulkSelection } = await import("./use-bulk-selection.js");
const { useRef, useState } = await import("react");

interface HarnessProps {
  scopeKey: string;
  visibleIds: readonly string[];
  renderedWindowIds?: readonly string[];
  exitOnScopeChange?: boolean;
  compactLabel?: boolean;
  iconOnlyDelete?: boolean;
  showExit?: boolean;
  deleteDisabled?: boolean;
  busy?: boolean;
  onConfirmed?: (ids: readonly string[], scopeKey: string) => void;
  onRef?: (api: ReturnType<typeof useBulkSelection>) => void;
}

function SelectionHarness({
  scopeKey,
  visibleIds,
  renderedWindowIds,
  exitOnScopeChange,
  compactLabel,
  iconOnlyDelete,
  showExit = true,
  deleteDisabled,
  busy,
  onConfirmed,
  onRef,
}: HarnessProps) {
  const selection = useBulkSelection({ scopeKey, visibleIds, exitOnScopeChange });
  onRef?.(selection);
  const rows = renderedWindowIds ?? visibleIds;
  const lastConfirmedRef = useRef<string>("");
  const [confirmCount, setConfirmCount] = useState(0);

  return (
    <TooltipProvider delayDuration={0}>
      <div>
        {!selection.active && (
          <button type="button" onClick={selection.enter}>
            Enter selection
          </button>
        )}

        {selection.active && (
          <BulkSelectionBar
            ariaLabel="Test items"
            selectedCount={selection.selectedCount}
            totalCount={selection.totalCount}
            allSelected={selection.allSelected}
            isMixed={selection.isMixed}
            onToggleAll={selection.toggleAll}
            onClear={selection.clear}
            onDelete={() => {
              selection.requestConfirm();
            }}
            onExit={showExit ? selection.exit : undefined}
            compactLabel={compactLabel}
            iconOnlyDelete={iconOnlyDelete}
            deleteDisabled={deleteDisabled}
            busy={busy}
            actions={
              <button type="button" disabled={selection.selectedCount === 0 || busy}>
                Enable
              </button>
            }
            warning={deleteDisabled ? "Keep at least one chat." : undefined}
          />
        )}

        <ul>
          {rows.map((id) => (
            <li key={id}>
              {selection.active ? (
                <Checkbox
                  checked={selection.selectedIds.has(id)}
                  onChange={() => selection.toggle(id)}
                  label={id}
                />
              ) : (
                <span>{id}</span>
              )}
            </li>
          ))}
        </ul>

        <output data-testid="confirmed-count">{confirmCount}</output>
        <output data-testid="confirmed-ids">{lastConfirmedRef.current}</output>

        {selection.pendingConfirm && (
          <BulkDeleteConfirmModal
            title={`Delete ${selection.pendingConfirm.count} items?`}
            scopeLabel={`Scope: ${selection.pendingConfirm.scopeKey}`}
            count={selection.pendingConfirm.count}
            consequence="Related links will also be removed."
            details={<p>Preview items</p>}
            onCancel={selection.cancelConfirm}
            onConfirm={() => {
              const snapshot = selection.consumeConfirm();
              if (!snapshot) return;
              lastConfirmedRef.current = snapshot.ids.join(",");
              setConfirmCount((c) => c + 1);
              onConfirmed?.(snapshot.ids, snapshot.scopeKey);
            }}
          />
        )}
      </div>
    </TooltipProvider>
  );
}

describe("Checkbox indeterminate state", () => {
  test("renders aria-checked='mixed' and dash path for labeled and label-less variants", () => {
    const view = render(
      <div>
        <Checkbox checked={false} indeterminate={true} onChange={() => {}} label="Master" />
        <Checkbox checked={false} indeterminate={true} onChange={() => {}} aria-label="Bare master" />
      </div>,
    );
    const boxes = view.getAllByRole("checkbox");
    expect(boxes).toHaveLength(2);
    for (const box of boxes) {
      expect(box.getAttribute("aria-checked")).toBe("mixed");
      expect(box.querySelector("path")?.getAttribute("d")).toBe("M3 6H9");
    }
    view.unmount();
  });

  test("omitting indeterminate preserves boolean aria-checked and checkmark path", () => {
    const view = render(
      <Checkbox checked={true} onChange={() => {}} label="Plain" />,
    );
    const box = view.getByRole("checkbox");
    expect(box.getAttribute("aria-checked")).toBe("true");
    expect(box.querySelector("path")?.getAttribute("d")).toBe("M2.5 6L5 8.5L9.5 3.5");
    view.unmount();
  });

  test("disabled labeled checkbox sets aria-disabled='true' and tabIndex=-1", () => {
    const view = render(
      <Checkbox checked={false} disabled={true} onChange={() => {}} label="Locked" />,
    );
    const box = view.getByRole("checkbox");
    expect(box.getAttribute("aria-disabled")).toBe("true");
    expect(box.getAttribute("tabindex")).toBe("-1");
    view.unmount();
  });
});

describe("useBulkSelection and BulkSelectionBar", () => {
  test("hides selection controls outside selection mode and ignores selection mutations", () => {
    let api!: ReturnType<typeof useBulkSelection>;
    const view = render(
      <SelectionHarness
        scopeKey="books:all:"
        visibleIds={["a", "b", "c"]}
        onRef={(next) => {
          api = next;
        }}
      />,
    );
    expect(view.queryByRole("group", { name: "Test items" })).toBeNull();
    expect(view.queryAllByRole("checkbox")).toHaveLength(0);

    api.toggle("a");
    api.selectAll();
    api.toggleAll();
    expect(api.requestConfirm()).toBeNull();
    expect(api.selectedCount).toBe(0);
    expect(api.active).toBe(false);
    view.unmount();
  });

  test("supports partial selection mixed state, keyboard toggle, and clear without exiting", () => {
    const view = render(
      <SelectionHarness scopeKey="books:all:" visibleIds={["a", "b", "c"]} />,
    );
    fireEvent.click(view.getByRole("button", { name: "Enter selection" }));

    const master = view.getByRole("checkbox", { name: "Select all" });
    const clearBtn = view.getByRole("button", { name: "Selected 0 of 3. Clear selection" });
    const deleteBtn = view.getByRole("button", { name: "Delete" }) as HTMLButtonElement;

    expect(master.getAttribute("aria-checked")).toBe("false");
    expect((clearBtn as HTMLButtonElement).disabled).toBe(true);
    expect(deleteBtn.disabled).toBe(true);
    expect(deleteBtn.className).toContain("border-0");
    expect(clearBtn.getAttribute("aria-live")).toBe("polite");

    // Keyboard toggle on row checkbox.
    const rowA = view.getByRole("checkbox", { name: "a" });
    fireEvent.keyDown(rowA, { key: " " });
    expect(master.getAttribute("aria-checked")).toBe("mixed");

    const activeClear = view.getByRole("button", { name: "Selected 1 of 3. Clear selection" }) as HTMLButtonElement;
    expect(activeClear.disabled).toBe(false);
    expect(activeClear.textContent).toBe("1 of 3");
    expect(deleteBtn.disabled).toBe(false);

    // Clear resets selection without leaving selection mode.
    fireEvent.click(activeClear);
    expect(view.getByRole("group", { name: "Test items" })).toBeTruthy();
    expect(master.getAttribute("aria-checked")).toBe("false");
    expect(view.getByRole("button", { name: "Selected 0 of 3. Clear selection" })).toBeTruthy();

    // Keyboard Space and Enter on master select all and deselect all.
    fireEvent.keyDown(master, { key: "Enter" });
    const deselectMaster = view.getByRole("checkbox", { name: "Deselect all" });
    expect(deselectMaster.getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(deselectMaster, { key: " " });
    expect(view.getByRole("checkbox", { name: "Select all" }).getAttribute("aria-checked")).toBe("false");
    view.unmount();
  });

  test("snapshots full visibleIds (beyond rendered window), survives sorting, and never expands on new rows", () => {
    let api!: ReturnType<typeof useBulkSelection>;
    const view = render(
      <SelectionHarness
        scopeKey="messages:c1:b1"
        visibleIds={["m1", "m2", "m3", "m4"]}
        renderedWindowIds={["m3", "m4"]}
        onRef={(next) => {
          api = next;
        }}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: "Enter selection" }));
    fireEvent.click(view.getByRole("checkbox", { name: "Select all" }));
    expect(api.orderedSelectedIds).toEqual(["m1", "m2", "m3", "m4"]);

    // Sorting keeps selected IDs intact.
    view.rerender(
      <SelectionHarness
        scopeKey="messages:c1:b1"
        visibleIds={["m4", "m2", "m3", "m1"]}
        renderedWindowIds={["m3", "m1"]}
        onRef={(next) => {
          api = next;
        }}
      />,
    );
    expect(api.orderedSelectedIds).toEqual(["m4", "m2", "m3", "m1"]);
    expect(api.allSelected).toBe(true);

    // A newly arrived row does NOT expand selection; master switches to mixed.
    view.rerender(
      <SelectionHarness
        scopeKey="messages:c1:b1"
        visibleIds={["m4", "m2", "m3", "m1", "m5"]}
        renderedWindowIds={["m3", "m1", "m5"]}
        onRef={(next) => {
          api = next;
        }}
      />,
    );
    expect(api.selectedIds.has("m5")).toBe(false);
    expect(api.selectedCount).toBe(4);
    expect(api.totalCount).toBe(5);
    expect(api.allSelected).toBe(false);
    expect(api.isMixed).toBe(true);
    view.unmount();
  });

  test("resets selection and confirmation on scope change without A -> B -> A resurrection", () => {
    let api!: ReturnType<typeof useBulkSelection>;
    const view = render(
      <SelectionHarness
        scopeKey="entries:book1:"
        visibleIds={["e1", "e2"]}
        onRef={(next) => {
          api = next;
        }}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: "Enter selection" }));
    fireEvent.click(view.getByRole("checkbox", { name: "e1" }));
    fireEvent.click(view.getByRole("button", { name: "Delete" }));
    expect(api.pendingConfirm?.ids).toEqual(["e1"]);

    // Switching scope clears selection and drops open confirmation.
    view.rerender(
      <SelectionHarness
        scopeKey="entries:book1:filter"
        visibleIds={["e1", "e2"]}
        onRef={(next) => {
          api = next;
        }}
      />,
    );
    expect(api.active).toBe(true);
    expect(api.selectedCount).toBe(0);
    expect(api.pendingConfirm).toBeNull();
    expect(api.consumeConfirm()).toBeNull();

    // Returning to the original scope key must not resurrect old IDs.
    view.rerender(
      <SelectionHarness
        scopeKey="entries:book1:"
        visibleIds={["e1", "e2"]}
        onRef={(next) => {
          api = next;
        }}
      />,
    );
    expect(api.selectedCount).toBe(0);

    // exitOnScopeChange exits selection mode entirely.
    fireEvent.click(view.getByRole("checkbox", { name: "e2" }));
    view.rerender(
      <SelectionHarness
        scopeKey="entries:book2:"
        visibleIds={["e9"]}
        exitOnScopeChange={true}
        onRef={(next) => {
          api = next;
        }}
      />,
    );
    expect(api.active).toBe(false);
    expect(api.selectedCount).toBe(0);
    view.unmount();
  });

  test("freezes confirmed IDs, cancels without mutation, guards duplicate confirm, and closes on Escape", () => {
    const onConfirmed = mock();
    let api!: ReturnType<typeof useBulkSelection>;
    const view = render(
      <SelectionHarness
        scopeKey="books:global:"
        visibleIds={["b1", "b2"]}
        onConfirmed={onConfirmed}
        onRef={(next) => {
          api = next;
        }}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: "Enter selection" }));
    fireEvent.click(view.getByRole("checkbox", { name: "Select all" }));
    fireEvent.click(view.getByRole("button", { name: "Delete" }));

    const base = view.baseElement as HTMLElement;
    const dialogTitle = Array.from(base.querySelectorAll("div")).find(
      (el) => el.textContent === "Delete 2 items?",
    );
    expect(dialogTitle).toBeTruthy();

    // Verify phone-safe clamp inherited unchanged from DestructiveConfirmModal.
    const scroll = dialogTitle?.closest("[data-scroll-area]");
    const panelCls = scroll?.parentElement?.getAttribute("class") ?? "";
    expect(panelCls).toContain("w-[min(380px,calc(100vw-32px))]");
    expect(panelCls).toContain("max-h-[calc(100dvh-32px)]");
    expect(base.textContent).toContain("Scope: books:global: · 2 selected");
    expect(base.textContent).toContain("Related links will also be removed.");
    expect(base.textContent).toContain("This cannot be undone.");

    // Cancel preserves selection and triggers zero mutations.
    const cancelBtn = Array.from(base.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Cancel",
    ) as HTMLButtonElement;
    fireEvent.click(cancelBtn);
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(api.selectedCount).toBe(2);
    expect(api.active).toBe(true);

    // Re-open, then add a new row: frozen snapshot stays strictly ["b1", "b2"].
    fireEvent.click(view.getByRole("button", { name: "Delete" }));
    const frozenSnapshot = api.pendingConfirm;
    expect(Object.isFrozen(frozenSnapshot?.ids)).toBe(true);
    view.rerender(
      <SelectionHarness
        scopeKey="books:global:"
        visibleIds={["b1", "b2", "b3"]}
        onConfirmed={onConfirmed}
        onRef={(next) => {
          api = next;
        }}
      />,
    );
    expect(api.pendingConfirm?.ids).toEqual(["b1", "b2"]);

    // Escape closes only the confirmation dialog, keeping selection active.
    fireEvent.keyDown(document.activeElement ?? base, { key: "Escape" });
    expect(api.pendingConfirm).toBeNull();
    expect(api.active).toBe(true);
    expect(api.selectedCount).toBe(2);
    expect(onConfirmed).not.toHaveBeenCalled();

    // Double-clicking Confirm submits once only.
    fireEvent.click(view.getByRole("button", { name: "Delete" }));
    const dialog = base.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    const confirmBtn = Array.from(dialog!.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Delete",
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(onConfirmed).toHaveBeenCalledWith(["b1", "b2"], "books:global:");
    expect(view.getByTestId("confirmed-count").textContent).toBe("1");
    expect(view.getByTestId("confirmed-ids").textContent).toBe("b1,b2");
    view.unmount();
  });

  test("replaceSelection deduplicates remaining IDs and keeps selection mode active", () => {
    let api!: ReturnType<typeof useBulkSelection>;
    const view = render(
      <SelectionHarness
        scopeKey="chats:c1:"
        visibleIds={["ch1", "ch2", "ch3"]}
        onRef={(next) => {
          api = next;
        }}
      />,
    );
    act(() => {
      api.replaceSelection(["ch3", "ch1", "ch3"]);
    });
    expect(api.active).toBe(true);
    expect(api.orderedSelectedIds).toEqual(["ch1", "ch3"]);
    expect(api.isMixed).toBe(true);
    view.unmount();
  });

  test("renders compact sidebar mode, icon-only delete, warning alert, no exit button, no bare titles, and busy disable", () => {
    const view = render(
      <SelectionHarness
        scopeKey="chats:char1:"
        visibleIds={["ch1"]}
        compactLabel={true}
        iconOnlyDelete={true}
        showExit={false}
        deleteDisabled={true}
      />,
    );
    fireEvent.click(view.getByRole("button", { name: "Enter selection" }));
    fireEvent.click(view.getByRole("checkbox", { name: "ch1" }));

    const bar = view.getByRole("group", { name: "Test items" });
    expect(bar.className).toContain("@container/selection-bar");
    expect(bar.className).toContain("text-[calc(var(--ui-fs)-3px)]");
    expect(bar.querySelector("[title]")).toBeNull();

    // Compact label shows "All" while retaining full accessible name.
    const master = view.getByRole("checkbox", { name: "Deselect all" });
    expect(master.textContent).toBe("All");

    // Icon-only delete has no text span, stays disabled when blocked, alert visible.
    const deleteBtn = view.getByRole("button", { name: "Delete" }) as HTMLButtonElement;
    expect(deleteBtn.textContent).toBe("");
    expect(deleteBtn.disabled).toBe(true);
    expect(view.getByRole("alert").textContent).toBe("Keep at least one chat.");
    expect(view.queryByRole("button", { name: "Exit selection" })).toBeNull();

    // Busy disables every interactive control.
    view.rerender(
      <SelectionHarness
        scopeKey="chats:char1:"
        visibleIds={["ch1"]}
        compactLabel={true}
        iconOnlyDelete={true}
        showExit={true}
        busy={true}
      />,
    );
    expect(view.getByRole("checkbox", { name: "Deselect all" }).getAttribute("aria-disabled")).toBe("true");
    expect((view.getByRole("button", { name: "Selected 1 of 1. Clear selection" }) as HTMLButtonElement).disabled).toBe(true);
    expect((view.getByRole("button", { name: "Delete" }) as HTMLButtonElement).disabled).toBe(true);
    expect((view.getByRole("button", { name: "Exit selection" }) as HTMLButtonElement).disabled).toBe(true);
    view.unmount();
  });

  test("maps empty visible list cleanly and disables master, clear, and delete", () => {
    const view = render(
      <SelectionHarness scopeKey="books:all:empty" visibleIds={[]} />,
    );
    fireEvent.click(view.getByRole("button", { name: "Enter selection" }));
    expect(view.getByRole("checkbox", { name: "Select all" }).getAttribute("aria-disabled")).toBe("true");
    expect((view.getByRole("button", { name: "Selected 0 of 0. Clear selection" }) as HTMLButtonElement).disabled).toBe(true);
    expect((view.getByRole("button", { name: "Delete" }) as HTMLButtonElement).disabled).toBe(true);
    view.unmount();
  });
});

describe("bulk wire-code message key maps", () => {
  test("every conflict, failure reason, and cleanup warning code resolves in EN, RU, and zh-CN", () => {
    const keys = [
      getBulkConflictMessageKey("scope"),
      getBulkConflictMessageKey("busy"),
      getBulkFailureReasonMessageKey("busy"),
      getBulkFailureReasonMessageKey("constraint"),
      getBulkFailureReasonMessageKey("internal"),
      getBulkCleanupWarningMessageKey("cascaded-children"),
      getBulkCleanupWarningMessageKey("dangling-refs-cleaned"),
    ];
    for (const key of keys) {
      expect(enLocale[key]?.trim().length).toBeGreaterThan(0);
      expect(ruLocale[key]?.trim().length).toBeGreaterThan(0);
      expect(zhLocale[key]?.trim().length).toBeGreaterThan(0);
    }
  });
});
