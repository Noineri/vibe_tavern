import { cn } from "../../../lib/cn.js";
import type { TFunc } from "../../../i18n/locale-helpers.js";

/** Enable and disable actions shared by the book and entry selection bars. */
export function LoreBulkActionButtons({ disabled, onEnable, onDisable, t }: {
  disabled: boolean;
  onEnable: () => void;
  onDisable: () => void;
  t: TFunc;
}) {
  const cls = cn(
    "inline-flex min-h-10 flex-1 items-center justify-center rounded-md border-0 bg-transparent px-2 py-1 font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.3] transition-colors sm:min-h-[30px] @[50em]/selection-bar:flex-none @[50em]/selection-bar:whitespace-nowrap",
    disabled ? "cursor-not-allowed text-t3" : "cursor-pointer text-t2 hover:bg-s3 hover:text-t1",
  );
  return <>
    <button type="button" disabled={disabled} onClick={onEnable} className={cls}>{t("bulk_action_enable")}</button>
    <button type="button" disabled={disabled} onClick={onDisable} className={cls}>{t("bulk_action_disable")}</button>
  </>;
}
