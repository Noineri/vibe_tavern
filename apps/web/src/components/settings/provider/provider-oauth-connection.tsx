import { useEffect, useId, useRef, useState } from "react";
import { PROVIDER_AUTH_KIND, type ProviderAuthKind, type ProviderPlanBinding } from "@vibe-tavern/domain";
import { useProviderOAuth, useProviderOAuthStatus, type ProviderOAuthEditorState } from "../../../hooks/use-provider-oauth.js";
import { useT } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import { lblCls } from "../../../lib/field-tokens.js";
import {
  CHATGPT_PLAN_PRIVACY_URL, CHATGPT_PLAN_TERMS_URL, providerPlanBindingKey, providerPlanReadinessText, resolveProviderPlanSource,
} from "../../../lib/provider-plan-presentation.js";
import { AnimatedDisclosure } from "../../shared/AnimatedDisclosure.js";
import { SegmentedControl } from "../../shared/SegmentedControl.js";
import { ProviderOAuthAccountPicker } from "./provider-oauth-account-picker.js";
import { ProviderOAuthAccountActions } from "./provider-oauth-account-actions.js";
import { ProviderHelperSetup } from "./provider-helper-setup.js";
import { ProviderPlanWelcome } from "./provider-plan-welcome.js";

const hintCls = "min-w-0 font-ui text-[calc(var(--ui-fs)-2px)] leading-snug text-t2 [overflow-wrap:anywhere]";
const actionCls = "flex min-h-11 w-fit max-w-full cursor-pointer items-center gap-1.5 rounded-md border border-border bg-s3 px-2.5 py-1.5 text-left font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-all hover:bg-s2 hover:text-t1 disabled:opacity-50";
const settingsActionCls = "min-h-11 max-w-full cursor-pointer rounded-md border border-border bg-s2 px-2.5 py-1.5 font-ui text-[calc(var(--ui-fs)-2px)] leading-snug text-t2 transition-colors hover:border-border2 hover:text-t1 disabled:opacity-50 sm:min-h-8 [overflow-wrap:anywhere]";
const brandCls = "flex min-h-11 max-w-full cursor-pointer items-center gap-2 rounded-full border px-4 py-2 text-left font-ui text-[calc(var(--ui-fs)-2px)] leading-snug transition focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50";
const linkCls = "w-fit max-w-full text-accent-t underline underline-offset-2";

function PlanDataNotice({ settingsAppearance, connected }: { settingsAppearance: boolean; connected: boolean }) {
  const { t } = useT();
  const detailId = useId();
  const [open, setOpen] = useState(false);
  const links = (
    <div className={`flex flex-col gap-1 ${hintCls}`}>
      <a href={CHATGPT_PLAN_TERMS_URL} target="_blank" rel="noopener noreferrer" className={linkCls}>{t("provider_plan_terms")}</a>
      <a href={CHATGPT_PLAN_PRIVACY_URL} target="_blank" rel="noopener noreferrer" className={linkCls}>{t("provider_plan_privacy")}</a>
    </div>
  );
  if (!settingsAppearance) return <><p className={hintCls}>{t("provider_plan_disclosure")}</p>{links}</>;
  return (
    <div className={cn(hintCls, "flex flex-col gap-1")}>
      <p className="text-t1">{t("provider_plan_profile_note")}</p>
      {!connected && <p>{t("provider_plan_data_brief")}</p>}
      <button type="button" aria-expanded={open} aria-controls={detailId} onClick={() => setOpen(!open)}
        className={cn(linkCls, "min-h-11 cursor-pointer text-left sm:min-h-0")}>{t("provider_plan_data_title")}</button>
      <div id={detailId}>
        <AnimatedDisclosure open={open} keepMounted>
          <div className="flex min-w-0 flex-col gap-2 pt-1">
            {connected && <p>{t("provider_plan_data_brief")}</p>}
            <p>{t("provider_plan_data_detail")}</p>
            {links}
          </div>
        </AnimatedDisclosure>
      </div>
    </div>
  );
}

function attemptText(t: ReturnType<typeof useT>["t"], state: ProviderOAuthEditorState): string | null {
  if (state.kind === "starting" || state.kind === "cancelling") return t("provider_plan_working");
  if (state.kind === "waiting") return t("provider_plan_waiting");
  if (state.kind === "error") return state.reason === "local_only" ? t("provider_plan_local_only") : t("provider_plan_attempt_failed");
  if (state.kind !== "terminal") return null;
  switch (state.result.status) {
    case "signed_in": return providerPlanReadinessText(t, state.result.account.readiness);
    case "cancelled": return t("provider_plan_cancelled");
    case "declined": return t("provider_plan_declined");
    case "expired": return t("provider_plan_expired");
    case "failed": return state.result.reason === "vault_unavailable" ? t("provider_plan_vault_unavailable") : t("provider_plan_attempt_failed");
    default: return null;
  }
}

/** Both the saved-profile editor and onboarding own their draft and explicit save. */
export function ProviderOAuthConnection({ scope, authKind, binding, onAuthKindChange, onBindingChange, settingsAppearance = false }: {
  scope: string;
  authKind: ProviderAuthKind;
  binding: ProviderPlanBinding | null;
  onAuthKindChange: (authKind: ProviderAuthKind) => void;
  onBindingChange: (binding: ProviderPlanBinding) => void;
  settingsAppearance?: boolean;
}) {
  const { t } = useT();
  const labelId = useId();
  const plan = authKind === PROVIDER_AUTH_KIND.chatgptPlan;
  const { status, readError, refresh } = useProviderOAuthStatus(plan);
  const [welcome, setWelcome] = useState<{ scope: string; accountId: string } | null>(null);
  const signInButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const oauth = useProviderOAuth(plan ? JSON.stringify([scope, authKind, providerPlanBindingKey(binding)]) : null, (account, newRegistration) => {
    onBindingChange({ kind: "local", accountId: account.accountId });
    setWelcome(newRegistration && account.readiness === "ready" && !account.welcomeAcknowledged
      ? { scope, accountId: account.accountId } : null);
    void refresh();
  });
  const welcomeInScope = plan && welcome?.scope === scope && binding?.kind === "local" && binding.accountId === welcome.accountId ? welcome : null;
  useEffect(() => {
    if (welcome && !welcomeInScope) setWelcome((current) => current === welcome ? null : current);
  }, [welcome, welcomeInScope]);
  useEffect(() => {
    const target = returnFocus.current;
    if (!target || welcome) return;
    returnFocus.current = null;
    const frame = requestAnimationFrame(() => {
      if (target === signInButton.current) target.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [welcome, scope]);
  const start = (accountId?: string) => {
    setWelcome(null);
    void oauth.start(accountId);
  };
  const busy = oauth.state.kind === "starting" || oauth.state.kind === "waiting" || oauth.state.kind === "cancelling";
  const text = attemptText(t, oauth.state);
  const error = oauth.state.kind === "error" || (oauth.state.kind === "terminal" && oauth.state.result.status === "failed");
  const source = resolveProviderPlanSource(status, binding);
  const accountId = binding?.kind === "local" && source ? binding.accountId : undefined;
  const signIn = status?.capabilities.directSignIn && status.localAdmin === true;
  const headless = status?.capabilities.headlessPairing;
  const connected = source?.readiness === "ready" && !readError;
  const readyActions = settingsAppearance && connected && signIn && accountId !== undefined;
  const clientConnected = settingsAppearance && connected && status?.localAdmin === false;
  const signInActions = signIn && (
    <>
      {accountId && <button type="button" className={settingsAppearance ? settingsActionCls : actionCls} disabled={busy} onClick={() => start(accountId)}>
        {source?.readiness === "permission_required" ? t("provider_plan_enable") : t("provider_plan_sign_in_again")}
      </button>}
      <button ref={signInButton} type="button" data-oai-siwc-button="" onClick={() => start()} disabled={busy}
        className={readyActions ? settingsActionCls : cn(brandCls, settingsAppearance
          ? "siwc-settings-sign-in w-full justify-center border-border2 font-medium hover:border-t3 sm:w-fit"
          : "w-fit border-white/30 bg-black text-white hover:brightness-125")}>
        {!readyActions && <img src="/chatgpt-siwc-mark.svg" width={21} height={21} alt="" className="shrink-0" />}
        <span className="min-w-0 [overflow-wrap:anywhere]">{t(readyActions ? "provider_plan_add_account" : "provider_plan_continue")}</span>
      </button>
    </>
  );
  const helperTarget = !status?.localAdmin || readError ? null : headless
    ? { kind: "headless" as const, linkId: binding?.kind === "helper" ? binding.linkId : null }
    : status.capabilities.localHelper && source?.readiness === "ready" && "accountId" in source
      ? { kind: "local" as const, account: source } : null;

  // At 320px the editor lane is <=288px. Auth options can stack; the rest
  // are independent full-width rows, not controls competing beside a label.
  return (
    <section aria-labelledby={labelId} className="min-w-0 w-full">
      <div id={labelId} className={lblCls}>{t("provider_plan_authorization")}</div>
      <SegmentedControl
        value={authKind}
        onChange={onAuthKindChange}
        ariaLabel={t("provider_plan_authorization")}
        options={[
          { value: PROVIDER_AUTH_KIND.apiKey, label: t("provider_plan_api_key") },
          { value: PROVIDER_AUTH_KIND.chatgptPlan, label: t("provider_plan_chatgpt") },
        ]}
        wrap mobileFill mobileSelect
      />
      {plan && (
        <div className="mt-3 flex min-w-0 flex-col gap-3">
          <PlanDataNotice key={scope} settingsAppearance={settingsAppearance} connected={connected} />
          {status && <ProviderOAuthAccountPicker status={status} binding={binding} disabled={oauth.state.kind === "cancelling"} onChange={onBindingChange} />}
          {status && (binding || (settingsAppearance && headless)) && (
            <div role="status" className={cn(hintCls, settingsAppearance && "flex flex-wrap items-baseline gap-x-3 gap-y-1")}>
              {source && <div className="text-t1">{source.displayLabel}</div>}
              {source && "email" in source && source.email && source.email !== source.displayLabel && <div>{source.email}</div>}
              <div className={settingsAppearance && connected ? "text-success-text" : undefined}>{binding ? providerPlanReadinessText(t, source?.readiness) : t("provider_helper_not_connected")}</div>
            </div>
          )}
          {!status && (readError
            ? <div className="flex flex-col gap-1.5"><p role="alert" className={hintCls}>{t("provider_plan_unavailable")}</p><button className={actionCls} type="button" onClick={() => void refresh()}>{t("provider_plan_refresh_status")}</button></div>
            : <p role="status" className={hintCls}>{t("provider_plan_loading")}</p>)}
          {binding && source && (
            <ProviderOAuthAccountActions
              key={providerPlanBindingKey(binding)}
              binding={binding}
              source={source}
              canManage={status?.localAdmin === true && !readError}
              disabled={busy}
              refresh={refresh}
              actionClassName={actionCls}
              settingsAppearance={settingsAppearance}
              showProfileUsage={settingsAppearance && connected}
              signInActions={readyActions ? signInActions : null}
            />
          )}
          {headless && !settingsAppearance && <p className={hintCls}>{t("provider_plan_headless_hint")}</p>}
          {headless && status?.localAdmin === false && !clientConnected && <p className={hintCls}>{t("provider_helper_admin_only")}</p>}
          {status && helperTarget && <ProviderHelperSetup key={JSON.stringify([scope, providerPlanBindingKey(binding)])}
            target={helperTarget} status={status} refresh={refresh} disabled={busy} settingsAppearance={settingsAppearance}
            actionClassName={settingsAppearance ? settingsActionCls : actionCls}
            useLink={(linkId) => onBindingChange({ kind: "helper", linkId })} />}
          {clientConnected ? <p className={hintCls}>{t("provider_plan_client_connected")}</p>
            : status && !headless && !signIn && <p className={hintCls}>{t("provider_plan_local_only")}</p>}
          {signIn && !readyActions && <div className="flex min-w-0 flex-col gap-2">{signInActions}</div>}
          {text && <p className={hintCls} role={error ? "alert" : "status"}>{text}</p>}
          {oauth.state.kind === "waiting" && (
            <a href={oauth.state.launchUrl} target="_blank" rel="noopener noreferrer" data-oai-siwc-button="" className={`${hintCls} ${linkCls}`}>
              {t("provider_plan_open_browser")}
            </a>
          )}
          {(oauth.state.kind === "waiting" || oauth.state.kind === "starting") && (
            <button type="button" className={actionCls} onClick={() => void oauth.cancel()}>{t("cancel")}</button>
          )}
          {welcomeInScope && signIn && !readError && source?.readiness === "ready" && "accountId" in source && !source.welcomeAcknowledged && (
            <ProviderPlanWelcome key={welcomeInScope.accountId} accountId={welcomeInScope.accountId} onClose={(acknowledged) => {
              returnFocus.current = signInButton.current;
              setWelcome((current) => current === welcomeInScope ? null : current);
              if (acknowledged) void refresh();
            }} />
          )}
        </div>
      )}
    </section>
  );
}
