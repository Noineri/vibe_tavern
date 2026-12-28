import { createRoot } from "react-dom/client";
import "../src/styles.css";

function Content() {
  return <><span data-content style={{ opacity: 0.88 }}>Message text</span><a href="#link">Link</a><button type="button">Action</button><span data-attachment>Attachment</span></>;
}

function Fixture() {
  return <>
    <div data-surface="rp" className="bg-user-bg user-message-fill rp-user-message-fill"><Content /></div>
    <div data-surface="coauthor" className="bg-user-bg user-message-fill coauthor-user-message-fill"><Content /></div>
    <div className="sidechat-user-message-scope"><div data-surface="sidechat" className="bg-user-bg"><Content /></div></div>
    <div data-surface="other-agent" className="bg-user-bg"><Content /></div>
    <div data-surface="assistant" className="bg-s2"><Content /></div>
    <div data-surface="original" style={{ backgroundColor: "var(--user-bg)" }} />
  </>;
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
createRoot(root).render(<Fixture />);
