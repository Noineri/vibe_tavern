import { useT } from "../../../i18n/context.js";
import { codeQuoteCls } from "../../../lib/field-tokens.js";

// Example ports only. The issued pairing supplies the real VPS helper port.
const webPortExample = 17887;
const helperListenerExample = 17890;
export const HELPER_TUNNEL_PORT_EXAMPLE = "17889";

export function helperSshForward(localPort: string | number, remotePort: string | number): string {
  return `ssh -N -L 127.0.0.1:${localPort}:127.0.0.1:${remotePort} USER@SSH_HOST`;
}

const stepTitleCls = "font-medium text-t1";

export function LocalHelperSetupGuide() {
  const { t } = useT();
  return (
    <>
      <p className="text-t1">{t("provider_helper_two_tabs")}</p>
      <p>{t("provider_helper_hosted_when")}</p>
      <div className="flex min-w-0 flex-col gap-1.5">
        <p>{t("provider_helper_listener_intro")}</p>
        <pre className={codeQuoteCls}>{`VIBE_TAVERN_SIWC_HELPER_PORT=${helperListenerExample}`}</pre>
        <p>{t("provider_helper_listener_hint")}</p>
      </div>
      <ol className="flex min-w-0 list-decimal flex-col gap-3 pl-5">
        <li><strong className={stepTitleCls}>{t("provider_helper_local_tab")}</strong>{" "}{t("provider_helper_local_start")}</li>
        <li>
          <div className="flex min-w-0 flex-col gap-1.5">
            <p><strong className={stepTitleCls}>{t("provider_helper_vps_tab")}</strong>{" "}{t("provider_helper_web_forward_intro")}</p>
            <pre className={codeQuoteCls}>{helperSshForward(webPortExample, "VT_WEB_PORT")}</pre>
            <p>{t("provider_helper_web_forward_replace")}</p>
            <p>{t("provider_helper_open_web_tab")}{" "}<code className="text-t1">{`http://127.0.0.1:${webPortExample}`}</code>{" — "}{t("provider_helper_web_address_hint")}</p>
            <p>{t("provider_helper_get_hosted_code", { setup: t("provider_helper_hosted_setup"), plan: t("provider_plan_chatgpt") })}</p>
          </div>
        </li>
        <li>
          <strong className={stepTitleCls}>{t("provider_helper_second_forward")}</strong>{" "}
          {t("provider_helper_open_second_forward")}{" "}<code className="text-t1">{HELPER_TUNNEL_PORT_EXAMPLE}</code>.
          {" "}{t("provider_helper_port_not_address")}
        </li>
        <li>
          <strong className={stepTitleCls}>{t("provider_helper_local_tab")}</strong>{" "}
          {t("provider_helper_check_local", { review: t("provider_helper_review") })}
        </li>
      </ol>
    </>
  );
}

export function LocalHelperSetupAftercare() {
  const { t } = useT();
  return (
    <>
      <p>{t("provider_helper_finish_on_vps", { use: t("provider_helper_use_link") })}</p>
      <p>{t("provider_helper_keep_online")}</p>
    </>
  );
}

export function HostedHelperSetupGuide() {
  const { t } = useT();
  return (
    <>
      <p className="text-t1">{t("provider_helper_hosted_intro")}</p>
      <p>{t("provider_helper_hosted_next", { setup: t("provider_helper_hosted_title") })}</p>
    </>
  );
}
