import { Ic } from "../../shared/icons.js";
import type { TFunc } from "../../../i18n/locale-helpers.js";

interface LorebookSingleDeleteModalProps {
  lorebookId: string;
  onConfirm: (id: string) => void;
  onCancel: () => void;
  t: TFunc;
}

/** Confirmation dialog for deleting a single lorebook (unchanged existing chrome). */
export function LorebookSingleDeleteModal({
  lorebookId,
  onConfirm,
  onCancel,
  t,
}: LorebookSingleDeleteModalProps) {
  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60"
      onClick={onCancel}
    >
      <div
        className="flex w-[400px] max-w-[90vw] flex-col overflow-hidden rounded-xl border border-border bg-surface"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center justify-between border-b border-border"
          style={{ padding: "16px 20px" }}
        >
          <span className="text-[var(--ui-fs)] leading-5 font-semibold text-t1">
            {t("delete_lorebook_confirm")}
          </span>
          <div
            className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-t3 transition-all hover:bg-s2 hover:text-t1"
            onClick={onCancel}
          >
            <Ic.close />
          </div>
        </div>
        <div className="p-5 text-[calc(var(--ui-fs)-1px)] text-t2">
          {t("delete_lorebook_msg")}
        </div>
        <div
          className="flex justify-end gap-2 border-t border-border"
          style={{ padding: "12px 20px" }}
        >
          <button
            type="button"
            className="h-9 cursor-pointer rounded-md border-0 bg-s3 px-4 font-ui text-[calc(var(--ui-fs)-2px)] leading-4 font-medium text-t2 transition-all hover:bg-border2 hover:text-t1"
            onClick={onCancel}
          >
            {t("lore_cancel_edit")}
          </button>
          <button
            type="button"
            className="h-9 cursor-pointer rounded-md border-0 bg-danger px-4 font-ui text-[calc(var(--ui-fs)-2px)] leading-4 font-medium text-on-danger transition-all"
            onClick={() => onConfirm(lorebookId)}
          >
            {t("delete_lorebook_confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
