/**
 * forks: 1 — RecoveryRestoreDialog (components/layout/RecoveryRestoreDialog.tsx):
 * the dual-mode overlay shell (one overlayBody on the shared ScrollArea lane,
 * <BottomSheet> on a phone and <Modal> + modalPanelCls on a desktop).
 */
import { useEffect, useId, useRef, useState } from "react";
import type { ProviderOAuthAccountSummary, ProviderOAuthStatus } from "@vibe-tavern/api-contracts";
import { siwcLocalHelperConnectSchema } from "@vibe-tavern/api-contracts";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import { useProviderHelperSetup } from "../../../hooks/use-provider-helper-setup.js";
import { useT } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import { codeQuoteCls, lblCls } from "../../../lib/field-tokens.js";
import { providerPlanReadinessText } from "../../../lib/provider-plan-presentation.js";
import { AnimatedDisclosure } from "../../shared/AnimatedDisclosure.js";
import { BottomSheet } from "../../shared/BottomSheet.js";
import { DropdownSelect } from "../../shared/DropdownSelect.js";
import { Icons } from "../../shared/icons.js";
import { Modal } from "../../shared/Modal.js";
import { modalPanelCls } from "../../shared/modal-helpers.js";
import { ScrollArea } from "../../shared/scroll-area.js";
import { TextInput } from "../../shared/text-input.js";
import { Toggle } from "../../shared/Toggle.js";
import {
  HELPER_TUNNEL_PORT_EXAMPLE, helperSshForward, HostedHelperSetupGuide, LocalHelperSetupAftercare, LocalHelperSetupGuide,
} from "./provider-helper-setup-guide.js";

type Target = { kind: "headless"; linkId: string | null } | { kind: "local"; account: ProviderOAuthAccountSummary };
type Props = {
  target: Target;
  status: ProviderOAuthStatus;
  refresh: () => Promise<void>;
  useLink: (linkId: string) => void;
  disabled: boolean;
  actionClassName: string;
  settingsAppearance: boolean;
};

type BodyProps = Pick<Props, "target" | "status" | "refresh" | "useLink" | "settingsAppearance" | "actionClassName"> & { close: () => void };

const dialogActionCls = "min-h-11 w-fit max-w-full cursor-pointer rounded-md border border-border bg-s2 px-3.5 py-2 text-left font-ui text-[calc(var(--ui-fs)-1px)] text-t2 transition-colors hover:border-border2 hover:text-t1 disabled:opacity-50";
const dangerCls = "min-h-11 w-fit max-w-full cursor-pointer rounded-md bg-danger px-[18px] py-2 text-left font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-on-danger transition-[filter] hover:brightness-110 disabled:opacity-50";

function HelperSetupBody({ target, status, refresh, useLink, close, settingsAppearance, actionClassName }: BodyProps) {
  const { t } = useT();
  const actionCls = settingsAppearance ? cn(actionClassName, "w-fit text-left") : dialogActionCls;
  const controller = useProviderHelperSetup(refresh);
  const { stage, busy, completePairing } = controller;
  const [code, setCode] = useState("");
  const [forwardPort, setForwardPort] = useState("");
  const [selectedLink, selectLink] = useState("");
  const [allowedAttempt, setAllowedAttempt] = useState<string | null>(null);
  const [disconnect, setDisconnect] = useState<ProviderOAuthStatus["links"][number] | null>(null);
  const codeId = useId();
  const portId = useId();
  const pairing = stage.kind === "pairing" ? stage.pairing : null;
  const offered = stage.kind === "offer" ? stage.offer : null;
  const headless = target.kind === "headless";
  const targetId = headless ? target.linkId : selectedLink;
  const activeLinkId = pairing?.linkId ?? (stage.kind === "connected" ? stage.linkId : targetId);
  const link = status.links.find(({ linkId }) => linkId === activeLinkId);
  const connected = link?.readiness === "ready";
  const revoke = link && link.readiness !== "helper_revoked";
  const waiting = pairing && !connected;

  useEffect(() => {
    if (!pairing) return;
    if (connected) {
      completePairing(pairing.linkId);
      return;
    }
    let reading = false;
    const timer = setInterval(() => {
      if (reading || document.visibilityState === "hidden" || pairing.expiresAt <= Date.now()) return;
      reading = true;
      void refresh().finally(() => { reading = false; });
    }, 2_000);
    return () => clearInterval(timer);
  }, [pairing, connected, completePairing, refresh]);

  const input = target.kind === "local" ? siwcLocalHelperConnectSchema.safeParse({
    accountId: target.account.accountId, code: code.trim(), forwardPort: Number(forwardPort.trim()),
    ...(selectedLink && { linkId: selectedLink }),
  }) : null;

  return (
    <div className="flex min-w-0 flex-col gap-3 font-ui text-[calc(var(--ui-fs)-2px)] text-t2 [overflow-wrap:anywhere]">
      {!settingsAppearance ? <p>{t(headless ? "provider_helper_server_instructions" : "provider_helper_device_instructions")}</p>
        : !headless ? <LocalHelperSetupGuide /> : connected ? <p>{t("provider_plan_headless_hint")}</p> : <HostedHelperSetupGuide />}
      {target.kind === "local" && <p className="font-medium text-t1">{target.account.displayLabel}{target.account.email ? ` · ${target.account.email}` : ""}</p>}
      {link && <p role="status">{link.displayLabel} · <span>{providerPlanReadinessText(t, link.readiness)}</span></p>}
      {waiting && (
        <>
          <p role="status">{t("provider_helper_waiting")}</p>
          <div><div className={lblCls}>{t("provider_helper_code")}</div><pre className={cn(codeQuoteCls, "select-all")}>{pairing.code}</pre></div>
          <p>{t("provider_helper_forward_instructions")}</p>
          <pre className={codeQuoteCls}>{helperSshForward("LOCAL_PORT", pairing.helperPort)}</pre>
          {settingsAppearance && <p>{t("provider_helper_hosted_port_example")}{" "}<code>{HELPER_TUNNEL_PORT_EXAMPLE}</code>.</p>}
          <dl className="flex min-w-0 flex-col gap-1">
            <dt className="font-medium text-t1">{t("provider_helper_instance")}</dt><dd>{pairing.displayLabel} · <code>{pairing.instanceId}</code></dd>
            <dt className="font-medium text-t1">{t("provider_helper_link_id")}</dt><dd><code>{pairing.linkId}</code></dd>
          </dl>
        </>
      )}
      {headless && !waiting && !connected && !disconnect && (
        <button className={actionCls} type="button" disabled={busy} onClick={() => void controller.issue(link?.readiness === "helper_offline" ? link.linkId : undefined)}>
          {t("provider_helper_issue_code")}
        </button>
      )}
      {headless && connected && link && link.linkId !== targetId && (
        <button className={actionCls} type="button" disabled={busy} onClick={() => useLink(link.linkId)}>{t("provider_helper_use_link")}</button>
      )}
      {!headless && !offered && !disconnect && stage.kind !== "connected" && (
        <>
          {status.links.length > 0 && (
            <div>
              <div className={lblCls}>{t("provider_helper_existing_link")}</div>
              <DropdownSelect value={selectedLink} onChange={selectLink} disabled={busy}
                defaultOption={t("provider_helper_new_link")} options={status.links.filter(({ readiness }) => readiness !== "helper_revoked")
                  .map(({ linkId, displayLabel }) => ({ id: linkId, label: `${displayLabel} · ${linkId.slice(-8)}`, detail: linkId }))} triggerDetail={false} />
            </div>
          )}
          {!connected && <>
            <div><label htmlFor={codeId} className={lblCls}>{t("provider_helper_code")}</label>
              <TextInput id={codeId} mono value={code} spellCheck={false} autoComplete="off" disabled={busy} maxLength={36}
                onChange={(event) => setCode(event.target.value)} />
            </div>
            <div><label htmlFor={portId} className={lblCls}>{t(settingsAppearance ? "provider_helper_tunnel_port" : "provider_helper_forward_port")}</label>
              <TextInput id={portId} mono value={forwardPort} inputMode="numeric" autoComplete="off" disabled={busy} maxLength={5}
                placeholder={settingsAppearance ? HELPER_TUNNEL_PORT_EXAMPLE : undefined} onChange={(event) => setForwardPort(event.target.value)} />
            </div>
            <button className={actionCls} type="button" disabled={busy || !input?.success || !/^\d+$/.test(forwardPort.trim())}
              onClick={() => { if (input?.success) { setCode(""); void controller.connect(input.data); } }}>{t("provider_helper_review")}</button>
          </>}
        </>
      )}
      {offered && (
        <>
          <p role="status">{t("provider_helper_verify_instance")}</p>
          <p className="font-medium text-t1">{offered.displayLabel}</p>
          <div className={codeQuoteCls}>{offered.instanceId}</div>
          <p>{t("provider_helper_transfer_disclosure")}</p>
          <div className="flex min-w-0 items-start gap-3">
            <Toggle checked={allowedAttempt === offered.attemptId} aria-label={t("provider_helper_allow_transfer")} disabled={busy}
              onChange={(value) => setAllowedAttempt(value ? offered.attemptId : null)} />
            <span className="min-w-0">{t("provider_helper_allow_transfer")}</span>
          </div>
          <button className={actionCls} type="button" disabled={busy || allowedAttempt !== offered.attemptId} onClick={() => void controller.approve()}>{t("provider_helper_approve")}</button>
        </>
      )}
      {revoke && !waiting && !offered && !disconnect && (
        <button type="button" className={actionCls} disabled={busy} onClick={() => setDisconnect(link)}>{t("provider_helper_disconnect")}</button>
      )}
      {disconnect && <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-s2 p-3">
        <p className="font-medium text-t1">{disconnect.displayLabel}</p>
        <p>{t("provider_helper_disconnect_hint")}</p>
        <button type="button" className={cn(dangerCls, settingsAppearance && "sm:min-h-8 sm:py-1.5")} disabled={busy} onClick={() => {
          setDisconnect(null);
          void controller.disconnect(disconnect.linkId);
        }}>{t("provider_helper_disconnect_confirm")}</button>
        <button type="button" className={actionCls} onClick={() => setDisconnect(null)}>{t("cancel")}</button>
      </div>}
      {stage.kind === "expired" && <p role="alert">{t("provider_helper_expired")}</p>}
      {stage.kind === "failed" && <p role="alert">{t("provider_helper_failed")}</p>}
      {busy && <p role="status">{t("provider_plan_working")}</p>}
      {settingsAppearance && !headless && <LocalHelperSetupAftercare />}
      <div className="flex flex-wrap items-start gap-2">
        <button type="button" className={actionCls} disabled={busy} onClick={() => void refresh()}>{t("provider_plan_refresh_status")}</button>
        <button type="button" className={actionCls} onClick={close}>{t(offered ? "cancel" : "close")}</button>
      </div>
    </div>
  );
}

export function ProviderHelperSetup({ target, status, refresh, useLink, disabled, actionClassName, settingsAppearance }: Props) {
  const { t } = useT();
  const mobile = useIsMobile();
  const [title, setTitle] = useState<string | null>(null);
  const triggerId = useId();
  const contentId = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (title || !restoreFocus.current) return;
    restoreFocus.current = false;
    const frame = requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [title]);
  const close = () => { restoreFocus.current = true; setTitle(null); };
  const state = target.kind === "headless" ? status.links.find(({ linkId }) => linkId === target.linkId)?.readiness : null;
  const label = target.kind === "local" ? t(settingsAppearance ? "provider_helper_hosted_title" : "provider_helper_link_server") : state === "helper_offline"
    ? t("provider_helper_reconnect") : state === "ready" ? t("provider_helper_manage") : t(settingsAppearance ? "provider_helper_hosted_setup" : "provider_helper_setup");
  const body = title && <HelperSetupBody target={target} status={status} refresh={refresh}
    useLink={(linkId) => { close(); useLink(linkId); }} close={close} settingsAppearance={settingsAppearance} actionClassName={actionClassName} />;
  if (settingsAppearance) {
    return (
      <div className="min-w-0 rounded-lg border border-border">
        <button ref={opener} id={triggerId} type="button" disabled={disabled} aria-controls={contentId} aria-expanded={title !== null}
          className="flex min-h-11 w-full cursor-pointer items-center gap-2 px-3 py-2 text-left font-ui text-[calc(var(--ui-fs)-2px)] font-medium leading-snug text-t1 hover:text-accent-t disabled:opacity-50 sm:min-h-8"
          onClick={() => { if (title) close(); else setTitle(label); }}>
          <span aria-hidden="true" className="shrink-0"><Icons.Caret direction={title ? "d" : "r"} /></span>
          <span className="min-w-0 [overflow-wrap:anywhere]">{title ?? label}</span>
        </button>
        <div id={contentId}>
          <AnimatedDisclosure open={title !== null} keepMounted>
            {/* The region owns one pairing lease. Drop the body immediately rather than animating a live offer out. */}
            {body && <div role="region" aria-labelledby={triggerId} className="min-w-0 px-3 pb-3">{body}</div>}
          </AnimatedDisclosure>
        </div>
      </div>
    );
  }
  const overlayBody = title && (
    <ScrollArea scrollbarSize="thin" className="max-h-[70dvh]" contentClassName="p-4 sm:p-5">{body}</ScrollArea>
  );
  return (
    <>
      <button ref={opener} type="button" disabled={disabled} className={actionClassName} onClick={() => setTitle(label)}>{label}</button>
      {title && (mobile ? (
        <BottomSheet open onClose={close} title={title}>{overlayBody}</BottomSheet>
      ) : (
        <Modal open onClose={close} title={title} description={t("provider_plan_headless_hint")}>
          <div className={cn(modalPanelCls, "flex w-[min(520px,calc(100vw-32px))] flex-col")}>
            <h2 className="px-5 pt-4 font-ui font-semibold text-t1">{title}</h2>
            {overlayBody}
          </div>
        </Modal>
      ))}
    </>
  );
}
