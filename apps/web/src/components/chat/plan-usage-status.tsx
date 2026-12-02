import { PROVIDER_AUTH_KIND, type ProviderPlanBinding } from "@vibe-tavern/domain";
import type { ProviderProfileRecord } from "../../api/types.js";
import { useProviderOAuthStatus } from "../../hooks/use-provider-oauth.js";
import { useT } from "../../i18n/context.js";
import { cn } from "../../lib/cn.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";
import { useModalStore } from "../../stores/modal-store.js";
import { CHATGPT_PLAN_USAGE_URL, providerPlanBindingKey, providerPlanReadinessText, resolveProviderPlanSource } from "../../lib/provider-plan-presentation.js";

interface PlanUsageStatusProps {
  /** The credential source of the next turn, not the most recently edited profile. */
  profile: Pick<ProviderProfileRecord, "id" | "authorization"> | null;
  modelId: string | null | undefined;
  stacked?: boolean;
  className?: string;
  onRecoveryOpen?: () => void;
}

/** For composers that already own the effective profile ID and model. */
export function PlanUsageStatusForProfile({ profileId, ...props }: Omit<PlanUsageStatusProps, "profile"> & { profileId: string | null }) {
  const profile = useProviderDataStore((state) => state.profiles.find(({ id }) => id === profileId) ?? null);
  return <PlanUsageStatus profile={profile} {...props} />;
}

export function PlanUsageStatus({ profile, modelId, ...layout }: PlanUsageStatusProps) {
  const authorization = profile?.authorization;
  if (!profile || authorization?.authKind !== PROVIDER_AUTH_KIND.chatgptPlan || !modelId?.trim()) return null;
  const binding = authorization.planBinding;
  return <BoundPlanUsageStatus key={providerPlanBindingKey(binding)} profileId={profile.id} binding={binding} {...layout} />;
}

function BoundPlanUsageStatus({ profileId, binding, stacked, className, onRecoveryOpen }: Omit<PlanUsageStatusProps, "profile" | "modelId"> & { profileId: string; binding: ProviderPlanBinding }) {
  const { t } = useT();
  const { status, readError, refresh } = useProviderOAuthStatus(true);
  const readiness = readError ? undefined : resolveProviderPlanSource(status, binding)?.readiness;
  const ready = readiness === "ready";
  const checking = !status && !readError;
  const recoveryLabel = status?.localAdmin && (binding.kind === "local" && status.capabilities.directSignIn
    ? readiness === "needs_sign_in" ? "provider_plan_sign_in_again" : readiness === "permission_required" ? "provider_plan_enable" : null
    : binding.kind === "helper" && readiness === "helper_offline" ? "provider_helper_reconnect" : null);
  const actionClassName = cn("max-w-full text-left text-accent-t underline underline-offset-2", stacked && "flex min-h-11 w-fit items-center");

  return (
    <div className={cn("flex min-w-0 font-ui text-[calc(var(--ui-fs)-2px)] text-t2 [overflow-wrap:anywhere]",
      stacked ? "flex-col items-start" : "flex-wrap items-baseline gap-x-3 gap-y-1", className)}>
      <span role="status">
        {ready ? t("provider_plan_using") : <>{t("provider_plan_chatgpt")} · <span>{checking ? t("provider_plan_loading") : providerPlanReadinessText(t, readiness)}</span></>}
      </span>
      {recoveryLabel && (
        <button type="button" className={actionClassName} onClick={() => {
          if (useModalStore.getState().openProviderPlanRecovery({ profileId, binding })) onRecoveryOpen?.();
        }}>{t(recoveryLabel)}</button>
      )}
      {ready ? (
        <a className={actionClassName} href={CHATGPT_PLAN_USAGE_URL} target="_blank" rel="noopener noreferrer">{t("provider_plan_manage_usage")}</a>
      ) : !checking && (
        <button type="button" className={actionClassName} onClick={() => void refresh()}>{t("provider_plan_refresh_status")}</button>
      )}
    </div>
  );
}
