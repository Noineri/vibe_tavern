import type { ReactNode } from "react";
import type { LorebookRecord } from "../../../api/types.js";
import type { TFunc } from "../../../i18n/locale-helpers.js";
import type Resources from "../../../i18n/resources.js";
import { Ic } from "../../shared/icons.js";
import { CustomTooltip } from "../../shared/Tooltip.js";

/** The binding icon describes the book's scope, not a legacy owner field. */
export function lorebookBindingIcon(lb: LorebookRecord): { icon: ReactNode; tooltipKey: keyof Resources["en"] } | null {
  if (lb.scopeType === "chat") return { icon: <Ic.chat />, tooltipKey: "scope_chat" };
  if (lb.scopeType === "entity") return { icon: <Ic.book />, tooltipKey: "scope_entity" };
  return null;
}

export function LorebookBindingIndicator({ lorebook, t }: { lorebook: LorebookRecord; t: TFunc }) {
  const binding = lorebookBindingIcon(lorebook);
  if (!binding) return null;
  return (
    <CustomTooltip content={t(binding.tooltipKey)}>
      <span className="mr-1 flex h-4 w-4 shrink-0 items-center justify-center text-t4">{binding.icon}</span>
    </CustomTooltip>
  );
}
