import { useId } from "react";
import { PROVIDER_TYPE } from "@vibe-tavern/domain";
import { useT } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import type { ProviderSamplerOnChange, ProviderSamplerValues } from "../../../lib/provider-sampler-values.js";
import { Toggle } from "../../shared/Toggle.js";
import { CustomTooltip } from "../../shared/Tooltip.js";
import { InlineNumField } from "./ProviderSamplerNumberField.js";
import { ReasoningEffortControl } from "./reasoning-effort-control.js";

type TuningValues = Pick<ProviderSamplerValues, "providerPreset" | "contextBudget" | "pinContextBudget" | "reasoningEffort" | "showReasoning" | "streamResponse">;

interface ContextBudgetFieldProps {
  values: Pick<TuningValues, "providerPreset" | "contextBudget" | "pinContextBudget">;
  onChange: ProviderSamplerOnChange;
}

export function ProviderContextBudgetField({ values, onChange }: ContextBudgetFieldProps) {
  const { t } = useT();
  return (
    <div>
      <label className="mb-[7px] block font-ui text-[calc(var(--ui-fs)-3px)] font-medium uppercase tracking-[0.06em] text-t3">
        {t("context_length")}
      </label>
      <div className="flex items-center gap-1.5">
        <InlineNumField
          value={values.contextBudget}
          placeholder={t("context_auto")}
          onBlur={(v) => onChange('contextBudget', v)}
        />
        <CustomTooltip content={values.pinContextBudget ? t("context_pin_locked") : t("context_pin_unlocked")}>
          <button type="button"
            className={cn(
              "flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-md border transition-colors",
              values.pinContextBudget
                ? "border-accent bg-accent/15 text-accent"
                : "border-border bg-s2 text-t3 hover:border-border2 hover:text-t2",
            )}
            aria-label={values.pinContextBudget ? t("context_pin_locked") : t("context_pin_unlocked")}
            aria-pressed={values.pinContextBudget}
            onClick={() => onChange('pinContextBudget', !values.pinContextBudget)}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              {values.pinContextBudget
                ? <><path d="M9.828 1.172a2.828 2.828 0 1 1 4 4L12.5 6.5l-4-4 1.328-1.328z"/><path d="M5 14l-3 1 1-3 7.5-7.5 2 2L5 14z"/></>
                : <><path d="M9.828 1.172a2.828 2.828 0 1 1 4 4L12.5 6.5l-4-4 1.328-1.328z"/><path d="M8 6.5 5 14l-3 1 1-3 7.5-7.5" strokeLinecap="round"/><line x1="4" y1="4" x2="12" y2="12"/></>
              }
            </svg>
          </button>
        </CustomTooltip>
      </div>
      {values.providerPreset === PROVIDER_TYPE.koboldCpp && (
        <div className="mt-1 font-ui text-[calc(var(--ui-fs)-3px)] text-t3 italic">{t("context_kobold_hint")}</div>
      )}
    </div>
  );
}

/** Supported plan tuning and app-side delivery, without the dormant sampler form. */
export function ProviderPlanTuning({ values, onChange }: { values: TuningValues; onChange: ProviderSamplerOnChange }) {
  const { t } = useT();
  const streamId = useId();
  return (
    <section className="mb-4 mt-5 grid min-w-0 gap-4">
      <p className="border-b border-border2 pb-2 font-ui text-[calc(var(--ui-fs)-2px)] text-t3">
        {t("provider_plan_configuration_hint")}
      </p>
      <ProviderContextBudgetField values={values} onChange={onChange} />
      <ReasoningEffortControl value={values.reasoningEffort} onChange={(effort) => onChange("reasoningEffort", effort)} />
      <div className="flex min-w-0 items-center gap-3 rounded-lg border border-border bg-s2 px-4 py-3">
        <Toggle id={streamId} checked={values.streamResponse} onChange={(value) => onChange("streamResponse", value)} />
        <div className="min-w-0">
          <label htmlFor={streamId} className="font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t1">{t("stream_response")}</label>
          <p className="mt-0.5 font-ui text-[calc(var(--ui-fs)-3px)] leading-[1.5] text-t3">{t("provider_plan_stream_response_hint")}</p>
        </div>
      </div>
      <div className="flex min-w-0 items-center gap-3 rounded-lg border border-border bg-s2 px-4 py-3">
        <Toggle checked={values.showReasoning} onChange={(value) => onChange("showReasoning", value)} aria-label={t("show_reasoning")} />
        <span className="font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-t1">{t("show_reasoning")}</span>
      </div>
    </section>
  );
}
