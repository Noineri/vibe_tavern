import { useMemo, useState } from "react";
import type { EstimateChatSummaryBudgetInput } from "@vibe-tavern/api-contracts";
import type { ChatId } from "@vibe-tavern/domain";
import type { ChatSummaryRecord } from "../../api/types.js";
import { useT } from "../../i18n/context.js";
import { useSnapshotStore } from "../../stores/snapshot-store.js";
import { AiGenParamsRow } from "../shared/ai-assistant/AiGenParamsRow.js";
import { Icons } from "../shared/icons.js";
import { useSummaryBudget } from "./use-summary-budget.js";

/** SUM-2: the analytical task keeps its own per-dialog defaults instead of
 * inheriting the RP profile. Input capacity and reply length are separate. */
export function useSummarySampler() {
  const [temperature, setTemperature] = useState(0.3);
  const [maxOutputTokens, setMaxOutputTokens] = useState(8192);
  const [contextBudget, setContextBudget] = useState(128000);
  return { temperature, maxOutputTokens, contextBudget, setTemperature, setMaxOutputTokens, setContextBudget };
}

export function SummarySamplerSettings({ sampler, focusContextBudgetOnMount }: {
  sampler: ReturnType<typeof useSummarySampler>;
  focusContextBudgetOnMount?: boolean;
}) {
  return (
    <div className="mt-4">
      <AiGenParamsRow
        temperature={sampler.temperature}
        onTemperatureChange={sampler.setTemperature}
        maxTokens={sampler.maxOutputTokens}
        onMaxTokensChange={sampler.setMaxOutputTokens}
        contextBudget={{ value: sampler.contextBudget, onChange: sampler.setContextBudget }}
        focusContextBudgetOnMount={focusContextBudgetOnMount}
      />
    </div>
  );
}

export type ManualSummarySource = Omit<EstimateChatSummaryBudgetInput, "branchId">;

/** Mounted only in the visible Summary editor, not in Settings or the phone archive. */
export function SummaryBudgetWarning({ chatId, messageCount, source, archive, onOpenSettings }: {
  chatId: ChatId;
  messageCount: number;
  source: ManualSummarySource;
  archive: ChatSummaryRecord[];
  onOpenSettings: () => void;
}) {
  const { t, locale } = useT();
  const branch = useSnapshotStore((s) => s.activeBranch);
  const messages = useSnapshotStore((s) => s.messagesById);
  const order = useSnapshotStore((s) => s.messageOrder);
  const chat = useSnapshotStore((s) => s.activeChat);
  const ready = useMemo(() => {
    if (!branch || branch.chatId !== chatId || messageCount < 2 || order.length !== messageCount || (branch.messageCount ?? 0) > messageCount) return false;
    return order.every((id) => messages[id]?.branchId === branch.id && messages[id]?.chatId === chatId);
  }, [branch, chatId, messageCount, messages, order]);
  const request = useMemo(() => {
    if (!branch || !ready || !source.providerProfileId || !source.model || source.summarizedTo >= messageCount) return null;
    if (archive.some((row) => row.branchId !== branch.id || row.chatId !== chatId)) return null;
    // Archive, transcript and chat configuration changes invalidate a result
    // even with the same scalar request. None of those records goes over the wire.
    return { chatId, input: { branchId: branch.id, ...source } };
  }, [archive, branch, chat, chatId, messageCount, messages, order, ready, source]);
  const budget = useSummaryBudget(request);
  if (!budget || budget.inputTokens <= budget.contextBudget) return null;

  const tokens = budget.inputTokens.toLocaleString(locale);
  const limit = budget.contextBudget.toLocaleString(locale);
  return (
    <div role="status" className="mt-2 flex min-w-0 items-start gap-1.5 font-ui text-[calc(var(--ui-fs)-3px)] text-warning-text">
      <span className="shrink-0" aria-hidden="true"><Icons.Alert /></span>
      <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">
        {t("summary_budget_warning_before_limit", { tokens })}{" "}
        <button type="button" className="inline cursor-pointer text-warning-text underline underline-offset-2"
          aria-label={t("summary_budget_edit_limit", { limit })} onClick={onOpenSettings}>
          {t("summary_budget_warning_limit", { limit })}
        </button>.
      </span>
    </div>
  );
}
