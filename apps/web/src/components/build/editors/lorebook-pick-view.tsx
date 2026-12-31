import { Ic } from "../../shared/icons.js";
import { cn } from "../../../lib/cn.js";
import type { TFunc } from "../../../i18n/locale-helpers.js";
import type { Tab } from "./use-lorebook-editor-state.js";

interface LorebookPickViewProps {
  isMobile: boolean;
  phase: "idle" | "fading" | "done";
  fadingTab: Tab | null;
  onPick: (target: Tab) => void;
  onFadeOutEnd: () => void;
  t: TFunc;
}

/** Initial World & Lore picker choosing between Lorebooks and Scripts. */
export function LorebookPickView({
  isMobile,
  phase,
  fadingTab,
  onPick,
  onFadeOutEnd,
  t,
}: LorebookPickViewProps) {
  return (
    <div
      className="flex h-full flex-col items-center justify-center"
      style={{ padding: isMobile ? 16 : 40 }}
    >
      <div
        style={{
          display: "grid",
          gridTemplateColumns: isMobile ? "1fr" : "280px 280px",
          gap: 24,
        }}
      >
        <div
          className={cn(
            "flex cursor-pointer flex-col items-center rounded-xl border-2 border-border bg-surface transition-[border-color,box-shadow] hover:border-accent hover:shadow-theme-md",
            phase === "fading" &&
              fadingTab === "lorebooks" &&
              "animate-[lbFadeOut_250ms_ease-in_forwards]",
          )}
          style={{ padding: isMobile ? "28px 24px" : "40px 36px" }}
          onClick={() => phase === "idle" && onPick("lorebooks")}
          onAnimationEnd={onFadeOutEnd}
        >
          <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-accent-dim text-accent-t">
            <Ic.book />
          </div>
          <div className="font-ui text-[calc(var(--ui-fs)+1px)] font-semibold text-t1">
            {t("lorebooks_card_title")}
          </div>
          <div className="mt-2 text-center font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed text-t3">
            {t("lorebooks_card_desc")}
          </div>
        </div>
        <div
          className={cn(
            "flex cursor-pointer flex-col items-center rounded-xl border-2 border-border bg-surface transition-[border-color,box-shadow] hover:border-accent hover:shadow-theme-md",
            phase === "fading" &&
              fadingTab === "scripts" &&
              "animate-[lbFadeOut_250ms_ease-in_forwards]",
          )}
          style={{ padding: isMobile ? "28px 24px" : "40px 36px" }}
          onClick={() => phase === "idle" && onPick("scripts")}
          onAnimationEnd={onFadeOutEnd}
        >
          <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-accent-dim text-accent-t">
            <Ic.terminal />
          </div>
          <div className="font-ui text-[calc(var(--ui-fs)+1px)] font-semibold text-t1">
            {t("scripts_card_title")}
          </div>
          <div className="mt-2 text-center font-ui text-[calc(var(--ui-fs)-2px)] leading-relaxed text-t3">
            {t("scripts_card_desc")}
          </div>
        </div>
      </div>
    </div>
  );
}
