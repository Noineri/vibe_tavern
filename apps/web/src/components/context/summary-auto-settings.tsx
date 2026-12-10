import type { AutoSummaryConfig } from "../../api/types.js";
import { useT } from "../../i18n/context.js";
import { NumberInput } from "../shared/NumberInput.js";
import { Toggle } from "../shared/Toggle.js";

export function SummaryAutoSettings({ config, onChange }: {
  config: AutoSummaryConfig;
  onChange: (config: AutoSummaryConfig) => void;
}) {
  const { t } = useT();
  return (
    <section className="mt-4 rounded-lg border border-border bg-input-bg p-4">
      <label className="flex items-center gap-2 font-ui text-[calc(var(--ui-fs)-1px)] text-t2">
        <Toggle checked={config.enabled} onChange={(enabled) => onChange({ ...config, enabled })} />
        {t("summary_auto_toggle")}
      </label>
      <div className="mt-3 flex flex-wrap items-center gap-2 font-ui text-[calc(var(--ui-fs)-2px)] text-t3">
        <span>{t("summary_auto_every")}</span>
        <NumberInput className="w-[80px] shrink-0" inputClassName="!text-center" hideControls min={1} max={500}
          value={config.everyN} onChange={(everyN) => onChange({ ...config, everyN })} />
        <span>{t("summary_auto_messages")}</span>
      </div>
      <label className="mt-3 flex items-center gap-2 font-ui text-[calc(var(--ui-fs)-1px)] text-t2">
        <Toggle checked={config.excludeSummarized} onChange={(excludeSummarized) => onChange({ ...config, excludeSummarized })} />
        {t("summary_auto_exclude_toggle")}
      </label>
      <label className="mt-3 flex items-center gap-2 font-ui text-[calc(var(--ui-fs)-1px)] text-t2">
        <Toggle checked={config.includePriorSummaries} onChange={(includePriorSummaries) => onChange({ ...config, includePriorSummaries })} />
        {t("summary_prior_toggle")}
      </label>
      {config.includePriorSummaries && (
        <div className="mt-1.5 flex items-center gap-2 pl-6 font-ui text-[calc(var(--ui-fs)-2px)] text-t3">
          <span>{t("summary_prior_max")}</span>
          <NumberInput className="w-[80px] shrink-0" inputClassName="!text-center" hideControls min={0} max={100}
            value={config.maxPriorSummaries} onChange={(maxPriorSummaries) => onChange({ ...config, maxPriorSummaries })} />
        </div>
      )}
    </section>
  );
}
