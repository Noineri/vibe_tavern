import { useLayoutEffect, useRef, useState } from "react";
import { acknowledgeProviderOAuthWelcome } from "../../../api/provider-api.js";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import { useT } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import { CHATGPT_PLAN_USAGE_URL } from "../../../lib/provider-plan-presentation.js";
import { BottomSheet } from "../../shared/BottomSheet.js";
import { Modal } from "../../shared/Modal.js";
import { modalPanelCls } from "../../shared/modal-helpers.js";
import { ScrollArea } from "../../shared/scroll-area.js";

/** Informational only: closing the surface never persists an acknowledgment. */
export function ProviderPlanWelcome({ accountId, onClose }: {
  accountId: string;
  onClose: (acknowledged: boolean) => void;
}) {
  const { t } = useT();
  const mobile = useIsMobile();
  const [state, setState] = useState<"idle" | "saving" | "failed">("idle");
  const pending = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const acknowledge = async () => {
    if (pending.current) return;
    pending.current = true;
    setState("saving");
    try {
      await acknowledgeProviderOAuthWelcome(accountId);
      if (mounted.current) onClose(true);
    } catch {
      if (mounted.current) setState("failed");
    } finally {
      pending.current = false;
    }
  };

  const title = t("provider_plan_welcome_title");
  const description = t("provider_plan_welcome_body");
  const dismiss = () => onClose(false);
  const body = (
    <ScrollArea scrollbarSize="thin" className="min-h-0 max-h-[70dvh]" contentClassName="flex min-w-0 flex-col gap-3 p-4 sm:p-5">
      <p className="font-ui text-[calc(var(--ui-fs)-1px)] text-t2">{description}</p>
      <a href={CHATGPT_PLAN_USAGE_URL} target="_blank" rel="noopener noreferrer"
        className={cn("flex w-fit max-w-full items-center text-accent-t underline underline-offset-2", mobile && "min-h-11")}>
        {t("provider_plan_manage_usage")}
      </a>
      {state === "failed" && <p role="alert" className="text-t2">{t("provider_plan_welcome_failed")}</p>}
      <button type="button" disabled={state === "saving"} aria-busy={state === "saving"} onClick={() => void acknowledge()}
        className={cn("cursor-pointer rounded-md bg-accent px-[21px] py-1 font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-on-accent transition-all hover:brightness-110 disabled:opacity-50",
          mobile ? "min-h-11 w-full" : "min-h-[37px] self-end")}>
        {t("provider_plan_welcome_acknowledge")}
      </button>
    </ScrollArea>
  );

  // Each mobile row gets the whole 288px lane at a 320px viewport; no action
  // needs to share a fixed-width footer with the longer translated copy.
  return mobile ? (
    <BottomSheet open onClose={dismiss} title={title}>{body}</BottomSheet>
  ) : (
    <Modal open hideOverlay onClose={dismiss} title={title} description={description}>
      <div className={cn(modalPanelCls, "flex w-[min(440px,calc(100vw-32px))] flex-col")}>
        <h2 className="px-5 pt-4 font-ui font-semibold text-t1">{title}</h2>
        {body}
      </div>
    </Modal>
  );
}
