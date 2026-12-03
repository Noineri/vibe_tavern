import { useRef, useState, type ReactNode } from "react";
import type { ProviderPlanBinding } from "@vibe-tavern/domain";
import { setProviderOAuthBackgroundConsent, signOutProviderOAuthAccount } from "../../../api/provider-api.js";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import { useT } from "../../../i18n/context.js";
import { CHATGPT_PLAN_USAGE_URL, providerPlanBindingKey, type resolveProviderPlanSource } from "../../../lib/provider-plan-presentation.js";
import { BottomSheet } from "../../shared/BottomSheet.js";
import { DestructiveConfirmModal, SECONDARY_OUTLINE_CORE } from "../../shared/destructive-confirm-modal.js";
import { Toggle } from "../../shared/Toggle.js";

type SignOutImpact = { profiles: number; links: number; label: string };

/** The parent keys this control by the exact binding, not by email or label. */
export function ProviderOAuthAccountActions({ binding, source, canManage, disabled, refresh, actionClassName, settingsAppearance, signInActions, showProfileUsage }: {
  binding: ProviderPlanBinding;
  source: NonNullable<ReturnType<typeof resolveProviderPlanSource>>;
  canManage: boolean;
  disabled: boolean;
  refresh: () => Promise<void>;
  actionClassName: string;
  settingsAppearance: boolean;
  signInActions: ReactNode;
  showProfileUsage: boolean;
}) {
  const { t } = useT();
  const mobile = useIsMobile();
  const [confirm, setConfirm] = useState<SignOutImpact | null>(null);
  const [result, setResult] = useState<"working" | "failed" | "unconfirmed" | null>(null);
  const pending = useRef(false);
  const blocked = result === "working" || disabled || !canManage;
  const impact = "accountId" in source && source.readiness !== "needs_sign_in" ? source.signOutImpact : undefined;

  const submit = async (operation: () => Promise<"unconfirmed" | null>) => {
    if (pending.current || blocked) return;
    pending.current = true;
    setResult("working");
    let next: "failed" | "unconfirmed" | null;
    try {
      next = await operation();
    } catch {
      next = "failed";
    }
    await refresh();
    pending.current = false;
    setResult(next);
  };
  const changeConsent = (allowed: boolean) => void submit(async () => {
    const response = await setProviderOAuthBackgroundConsent({ planBinding: binding, allowed });
    if (response.allowed !== allowed || providerPlanBindingKey(response.planBinding) !== providerPlanBindingKey(binding)) {
      throw new Error("Unexpected ChatGPT plan consent response.");
    }
    return null;
  });
  const hideConfirm = () => setConfirm(null);
  const signOut = () => {
    if (!confirm || binding.kind !== "local" || !impact) return;
    hideConfirm();
    void submit(async () => (await signOutProviderOAuthAccount(binding.accountId)).revocation === "unconfirmed" ? "unconfirmed" : null);
  };

  const confirmBody = confirm && (
    <div className="min-w-0 [overflow-wrap:anywhere]">
      <p className="mb-2 font-medium text-t1">{confirm.label}</p>
      <p>{t("provider_plan_sign_out_effects")}</p>
      <dl className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 text-left">
        <dt>{t("provider_plan_affected_profiles")}</dt><dd>{confirm.profiles}</dd>
        <dt>{t("provider_plan_affected_links")}</dt><dd>{confirm.links}</dd>
      </dl>
    </div>
  );

  const signOutAction = canManage && impact && (
    <button type="button" className={settingsAppearance
      ? "min-h-11 max-w-full cursor-pointer rounded-md px-2.5 py-1.5 font-ui leading-snug text-danger-text transition-colors hover:bg-danger-dim disabled:opacity-50 sm:min-h-8"
      : actionClassName} disabled={blocked}
      onClick={() => setConfirm({ ...impact, label: source.displayLabel })}>{t("provider_plan_sign_out")}</button>
  );
  return (
    <div className="flex min-w-0 flex-col gap-2 font-ui text-[calc(var(--ui-fs)-2px)] text-t2 [overflow-wrap:anywhere]">
      {settingsAppearance && (signInActions || signOutAction) && (
        <div role="group" aria-label={t("provider_plan_account")} className="flex min-w-0 flex-wrap items-center gap-2">
          {signInActions}
          {signOutAction}
        </div>
      )}
      {showProfileUsage && result !== "unconfirmed" && (
        <a className="flex min-h-11 w-fit max-w-full items-center text-accent-t underline underline-offset-2 sm:min-h-0"
          href={CHATGPT_PLAN_USAGE_URL} target="_blank" rel="noopener noreferrer">{t("provider_plan_profile_usage")}</a>
      )}
      {/* 36px switch + 12px gap; the remaining mobile lane wraps the whole label. */}
      {(!settingsAppearance || canManage) && (
        <div className="flex min-w-0 items-start gap-3">
          <Toggle checked={source.backgroundConsent} aria-label={t("provider_plan_background_consent")}
            onChange={changeConsent} disabled={blocked || Boolean(confirm) || (!source.backgroundConsent && source.readiness !== "ready")} />
          <div className="min-w-0">
            <div className="font-medium text-t1">{t("provider_plan_background_consent")}</div>
            <p>{t("provider_plan_background_consent_hint")}</p>
          </div>
        </div>
      )}
      {!settingsAppearance && signOutAction}
      {result === "working" && <p role="status">{t("provider_plan_working")}</p>}
      {result === "failed" && <p role="alert">{t("provider_plan_account_action_failed")}</p>}
      {result === "unconfirmed" && (
        <div role="status" className="flex min-w-0 flex-col gap-1">
          <p>{t("provider_plan_sign_out_unconfirmed")}</p>
          <a className="w-fit max-w-full text-accent-t underline underline-offset-2" href={CHATGPT_PLAN_USAGE_URL} target="_blank" rel="noopener noreferrer">{t("provider_plan_manage_usage")}</a>
        </div>
      )}
      {confirm && (mobile ? (
        <BottomSheet open onClose={hideConfirm} title={t("provider_plan_sign_out")}>
          <div className="max-h-[70dvh] overflow-y-auto p-4 text-[calc(var(--ui-fs)-1px)] text-t2">
            {confirmBody}
            <div className="mt-4 flex flex-col gap-2">
              <button type="button" className={`${SECONDARY_OUTLINE_CORE} min-h-11 px-3.5 py-2 text-t3 hover:text-t1`} onClick={hideConfirm}>{t("cancel")}</button>
              <button type="button" className="min-h-11 cursor-pointer rounded-md bg-danger px-[18px] py-2 font-medium text-on-danger transition-[filter] hover:brightness-110 disabled:opacity-50"
                disabled={blocked || !impact} onClick={signOut}>{t("provider_plan_sign_out_confirm")}</button>
            </div>
          </div>
        </BottomSheet>
      ) : (
        <DestructiveConfirmModal title={t("provider_plan_sign_out")} body={confirmBody}
          confirmLabel={t("provider_plan_sign_out_confirm")} onConfirm={signOut} onCancel={hideConfirm} />
      ))}
    </div>
  );
}
