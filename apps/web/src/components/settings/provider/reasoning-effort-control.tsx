import { REASONING_EFFORT, type ReasoningEffort } from "@vibe-tavern/domain";
import { useT } from "../../../i18n/context.js";
import { lblCls } from "../../../lib/field-tokens.js";
import { SegmentedControl } from "../../shared/SegmentedControl.js";

const efforts = Object.values(REASONING_EFFORT);

interface ReasoningEffortControlProps {
  /** Profiles still store free-form strings. An unrecognized value is not Auto. */
  value: string;
  onChange: (value: ReasoningEffort) => void;
}

export function ReasoningEffortControl({ value, onChange }: ReasoningEffortControlProps) {
  const { t } = useT();
  const label = t("reasoning_effort");
  const labels = {
    [REASONING_EFFORT.auto]: t("effort_auto"),
    [REASONING_EFFORT.off]: t("effort_off"),
    [REASONING_EFFORT.lowest]: t("effort_lowest"),
    [REASONING_EFFORT.low]: t("effort_low"),
    [REASONING_EFFORT.medium]: t("effort_medium"),
    [REASONING_EFFORT.high]: t("effort_high"),
    [REASONING_EFFORT.max]: t("effort_max"),
  } satisfies Record<ReasoningEffort, string>;

  return (
    <fieldset className="min-w-0">
      <legend className={lblCls}>{label}</legend>
      <SegmentedControl
        ariaLabel={label}
        value={value}
        options={efforts.map((effort) => ({
          value: effort,
          label: <span className="whitespace-normal">{labels[effort]}</span>,
        }))}
        onChange={(next) => {
          const effort = efforts.find((candidate) => candidate === next);
          if (effort !== undefined) onChange(effort);
        }}
        className="max-w-full"
        wrap
        mobileSelect
      />
    </fieldset>
  );
}
