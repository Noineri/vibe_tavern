import { createRoot } from "react-dom/client";
import { LocaleProvider } from "../src/i18n/context.js";
import { initI18n } from "../src/i18n/i18n.js";
import { useInterfaceTheme } from "../src/hooks/use-interface-theme.js";
import { UserThemeLibraryControls } from "../src/components/settings/user-theme-library-controls.js";
import { TooltipProvider } from "../src/components/shared/Tooltip.js";
import { useInterfaceSettingsStore } from "../src/stores/interface-settings-store.js";
import "../src/styles.css";

function Content() {
  return <><span data-content style={{ opacity: 0.88 }}>Message text</span><a href="#link">Link</a><button type="button">Action</button><span data-attachment>Attachment</span><span data-avatar>Avatar</span><progress value={0.5} max={1} /></>;
}

function WorkflowControls() {
  useInterfaceTheme();
  return <TooltipProvider><UserThemeLibraryControls /><button data-workflow-coffee type="button" onClick={() => useInterfaceSettingsStore.getState().setSetting("theme", "coffee")}>Coffee</button><button data-workflow-user type="button" onClick={() => useInterfaceSettingsStore.getState().setSetting("theme", "user:sample")}>Custom theme</button></TooltipProvider>;
}

function Fixture() {
  return <>
    {location.search === "?workflow" && <WorkflowControls />}
    <div data-surface="rp" className="bg-user-bg user-message-fill rp-user-message-fill"><Content /></div>
    <div data-surface="coauthor" className="bg-user-bg user-message-fill coauthor-user-message-fill"><Content /></div>
    <div className="sidechat-user-message-scope"><div data-surface="sidechat" className="bg-user-bg"><Content /></div></div>
    <div data-surface="other-agent" className="bg-user-bg"><Content /></div>
    <div data-surface="assistant" className="bg-s2"><Content /></div>
    <div data-surface="original" style={{ backgroundColor: "var(--user-bg)" }} />
  </>;
}

if (location.search === "?workflow") {
  initI18n("en");
  Object.defineProperty(window, "fetch", { configurable: true, value: async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const stored = localStorage.getItem("vt-opacity-fixture-theme");
    const saved: { id: string; name: string; css: string } | null = stored ? JSON.parse(stored) : null;
    if (method === "POST" && requestUrl.endsWith("/api/user-themes")) {
      const body = typeof init?.body === "string" ? init.body : input instanceof Request ? await input.text() : "";
      const submitted: { name: string; css: string } = JSON.parse(body);
      const theme = { id: "sample", name: submitted.name, css: submitted.css };
      localStorage.setItem("vt-opacity-fixture-theme", JSON.stringify(theme));
      return Response.json(theme);
    }
    if (requestUrl.endsWith("/api/user-themes/sample")) return saved ? Response.json(saved) : Response.json({}, { status: 404 });
    if (requestUrl.endsWith("/api/user-themes")) return Response.json(saved ? [{ id: saved.id, name: saved.name }] : []);
    throw new Error(`Unexpected fixture request: ${method} ${requestUrl}`);
  } });
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<LocaleProvider initialLocale="en"><Fixture /></LocaleProvider>);
