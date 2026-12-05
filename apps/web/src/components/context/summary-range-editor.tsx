import type { ReactNode } from "react";
import { usePersistedNumber } from "../../hooks/use-persisted-boolean.js";
import { useT } from "../../i18n/context.js";
import { lblCls } from "../../lib/field-tokens.js";
import { NumberInput } from "../shared/NumberInput.js";
import { DualRangeSlider } from "./DualRangeSlider.js";

const PRESET_SIZE_BOUNDS = { min: 1, max: Number.MAX_SAFE_INTEGER };

export function useSummaryRangePresets() {
  const [first, setFirst] = usePersistedNumber("vt.memory.range-preset.first", 50, PRESET_SIZE_BOUNDS);
  const [second, setSecond] = usePersistedNumber("vt.memory.range-preset.second", 100, PRESET_SIZE_BOUNDS);
  return {
    sizes: [Math.floor(first), Math.floor(second)] as const,
    setFirst: (size: number) => setFirst(Math.floor(size)),
    setSecond: (size: number) => setSecond(Math.floor(size)),
  };
}

export function SummaryRangePresetSettings({ sizes, setFirst, setSecond }: ReturnType<typeof useSummaryRangePresets>) {
  const { t } = useT();
  return (
    <section className="mt-4">
      <div className={lblCls}>{t("summary_range_presets_title")}</div>
      <p className="mb-2 font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{t("summary_range_presets_hint")}</p>
      <div className="grid grid-cols-2 gap-3">
        <label className="min-w-0">
          <span className={lblCls}>{t("summary_range_preset_first")}</span>
          <NumberInput hideControls {...PRESET_SIZE_BOUNDS} value={sizes[0]} onChange={setFirst} />
        </label>
        <label className="min-w-0">
          <span className={lblCls}>{t("summary_range_preset_second")}</span>
          <NumberInput hideControls {...PRESET_SIZE_BOUNDS} value={sizes[1]} onChange={setSecond} />
        </label>
      </div>
    </section>
  );
}

export function SummaryRangeEditor({ from, to, max, sizes, disabled, onChange, children }: {
  from: number;
  to: number;
  max: number;
  sizes: readonly [number, number];
  disabled: boolean;
  onChange: (from: number, to: number) => void;
  children?: ReactNode;
}) {
  const { t } = useT();
  return (
    <section>
      <div className={lblCls}>{t("summary_range_label")}</div>
      <DualRangeSlider
        min={1} max={max} from={from} to={to}
        disabled={disabled} onChange={onChange}
        label={t("summary_range_field_label")}
        formatValue={(start, end) => t("summary_range_value", { from: start, to: end, count: end - start + 1 })}
      />
      <div className="mt-2 flex flex-wrap gap-2">
        {sizes.map((size, slot) => (
          <button
            key={slot}
            type="button"
            disabled={disabled}
            className="flex min-h-7 min-w-0 max-w-full cursor-pointer items-center rounded-md border border-border bg-s3 px-2.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-all [overflow-wrap:anywhere] hover:bg-s2 hover:text-t1 disabled:opacity-50"
            onClick={() => onChange(from, from + Math.min(size, max - from + 1) - 1)}
          >
            {t("summary_range_preset_count", { count: size })}
          </button>
        ))}
      </div>
      {children}
    </section>
  );
}
