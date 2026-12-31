import { useState, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { LocaleProvider } from "../src/i18n/context.js";
import { initI18n } from "../src/i18n/i18n.js";
import { TooltipProvider } from "../src/components/shared/Tooltip.js";
import { LoreAnchorList } from "../src/components/settings/prompt/LoreAnchorList.js";
import { SummaryList } from "../src/components/settings/prompt/SummaryList.js";
import { LogitBiasPanel } from "../src/components/settings/provider/LogitBiasPanel.js";
import type { CanvasLoreAnchorPosition, CanvasLoreEntrySummary } from "../src/lib/prompt-canvas-lore.js";
import type { CanvasSummaryEntry } from "../src/lib/prompt-canvas-summary.js";
import "../src/styles.css";

const labels = ["Short", "A longer lorebook name with several words", "x".repeat(90), "\u0414\u043b\u0438\u043d\u043d\u043e\u0435 \u043d\u0430\u0437\u0432\u0430\u043d\u0438\u0435 \u043a\u043d\u0438\u0433\u0438", ""];

function makeLoreEntries(position: CanvasLoreAnchorPosition): CanvasLoreEntrySummary[] {
  return labels.map((label, index) => ({
    id: `${position}-${index}`,
    lorebookId: `book-${index}`,
    lorebookName: label,
    title: index === 4 ? "" : `Entry ${index}`,
    position,
    priority: 0,
    sortOrder: index,
    ...(index === 4 ? {} : { content: "Details" }),
  }));
}

const summaryEntries: CanvasSummaryEntry[] = [...labels, "No range"].map((label, index) => ({
  id: `summary-${index}`,
  label,
  content: "Summary content",
  source: (["manual", "auto", "legacy"] as const)[index % 3],
  summarizedFrom: index % 2 === 0 ? 101 : null,
  summarizedTo: index % 2 === 0 ? 150 : null,
  includeInContext: true,
}));

const locale = location.search === "?ru" ? "ru" : "en";
initI18n(locale);

function Fixture() {
  const [biasEntries, setBiasEntries] = useState<ComponentProps<typeof LogitBiasPanel>["entries"]>([
    { tokenId: 12345, text: "---------------", bias: 10, model: "active" },
    { tokenId: 12346, text: "active", bias: -100, model: "active" },
    { tokenId: 67890, text: "function", bias: 10, model: "stale" },
    { tokenId: 67891, text: "stale", bias: -100, model: "stale" },
  ]);
  return (
    <LocaleProvider initialLocale={locale}>
      <TooltipProvider>
        <section id="lore-before" className="canvas-card"><LoreAnchorList entries={makeLoreEntries("before_char")} position="before_char" loadState="ready" /></section>
        <section id="lore-after" className="canvas-card"><LoreAnchorList entries={makeLoreEntries("after_char")} position="after_char" loadState="ready" /></section>
        <section id="summaries" className="canvas-card"><SummaryList entries={summaryEntries} loadState="ready" /></section>
        <section id="bias"><LogitBiasPanel entries={biasEntries} onChange={setBiasEntries} supported model="active" /></section>
      </TooltipProvider>
    </LocaleProvider>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<Fixture />);
