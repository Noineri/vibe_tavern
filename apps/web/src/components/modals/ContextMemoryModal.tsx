import { useState } from "react";
import { MasterDetailModal } from "../shared/MasterDetailModal.js";
import { ScrollArea } from "../shared/scroll-area.js";
import { useIsMobile } from "../../hooks/use-mobile.js";
import { useT } from "../../i18n/context.js";
import { useSummaryTab, type ContextMemoryModalProps } from "../context/SummaryTab.js";

export type ContextMemoryTabId = "summary" | "settings";

/** One overlay and one editor state; tabs swap only the visible pane. */
export function ContextMemoryModal(props: ContextMemoryModalProps) {
  const { t } = useT();
  const isMobile = useIsMobile();
  const [activeTab, setActiveTab] = useState<ContextMemoryTabId>("summary");
  const [focusBudgetOnEntry, setFocusBudgetOnEntry] = useState(false);
  const summary = useSummaryTab(props, {
    focusOnEntry: focusBudgetOnEntry,
    openSettings: () => { setFocusBudgetOnEntry(true); setActiveTab("settings"); },
  });
  const settings = activeTab === "settings";

  // Keep the controller mounted, but do not open the overlay while closed.
  if (!props.isOpen) return null;

  return (
    <MasterDetailModal<ContextMemoryTabId>
      isOpen
      onClose={() => { setFocusBudgetOnEntry(false); props.onClose(); }}
      title={t("context_memory_title")}
      subtitle={t("context_memory_sub")}
      detailTitle={summary.detailTitle}
      dirty={summary.dirty}
      masterClassName="flex w-[240px] shrink-0 flex-col border-r border-border"
      detailClassName="p-5"
      tabs={{
        active: activeTab,
        onChange: (tab) => { setFocusBudgetOnEntry(false); setActiveTab(tab); },
        items: [
          { value: "summary", label: t("memory_tab_summary") },
          { value: "settings", label: t("tweaks_title") },
        ],
      }}
      showMobileMaster={settings}
      masterContent={isMobile && settings ? (
        <ScrollArea scrollbarSize="thin" className="flex-1" contentClassName="p-4">
          {summary.settingsContent}
        </ScrollArea>
      ) : summary.masterContent}
      detailContent={settings ? summary.settingsContent : summary.detailEditor}
      detailFooter={settings ? undefined : summary.generateAction}
      footer={summary.footer}
    />
  );
}
