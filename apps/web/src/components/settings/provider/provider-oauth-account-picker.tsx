import { useId } from "react";
import type { ProviderOAuthStatus } from "@vibe-tavern/api-contracts";
import type { ProviderPlanBinding } from "@vibe-tavern/domain";
import { useT } from "../../../i18n/context.js";
import { lblCls } from "../../../lib/field-tokens.js";
import { DropdownSelect } from "../../shared/DropdownSelect.js";

export function ProviderOAuthAccountPicker({ status, binding, onChange, disabled }: {
  status: ProviderOAuthStatus;
  binding: ProviderPlanBinding | null;
  onChange: (binding: ProviderPlanBinding) => void;
  disabled?: boolean;
}) {
  const { t } = useT();
  const labelId = useId();
  const helper = status.capabilities.headlessPairing;
  const sources = helper
    ? status.links.map((link) => ({ id: link.linkId, label: link.displayLabel }))
    : status.accounts.map((account) => ({ id: account.accountId, label: account.displayLabel, detail: account.email ?? undefined }));
  if (sources.length === 0) return null;
  const value = helper ? binding?.linkId : binding?.accountId;
  const options = sources.map((source) => sources.some((other) => other.id !== source.id && other.label === source.label)
    ? { ...source, label: `${source.label} · ${source.id.slice(-8)}` }
    : source);
  return (
    <section aria-labelledby={labelId} className="min-w-0">
      <div id={labelId} className={lblCls}>{helper ? t("provider_plan_helper") : t("provider_plan_account")}</div>
      <DropdownSelect
        value={value ?? ""}
        options={options}
        placeholder={t("provider_plan_choose")}
        disabled={disabled}
        searchable={options.length > 6}
        triggerDetail={false}
        onChange={(id) => {
          if (options.some((option) => option.id === id)) onChange(helper ? { kind: "helper", linkId: id } : { kind: "local", accountId: id });
        }}
      />
    </section>
  );
}
