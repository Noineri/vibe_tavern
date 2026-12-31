import { beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";
import { DesktopSidebarLayoutProvider } from "./rp-sidebar-layout.js";
import { useNavigationStore } from "../../stores/index.js";
import { useSidebarDisplayStore } from "../../stores/sidebar-display-store.js";

useDomEnv();
installI18nContextSeam();

let render: typeof import("@testing-library/react").render;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let act: typeof import("@testing-library/react").act;
let AvatarPanel: typeof import("../settings/popovers/AvatarPanel.js").AvatarPanel;
let FloatingImageViewer: typeof import("../build/editors/GalleryViewer.js").FloatingImageViewer;
let TooltipProvider: typeof import("../shared/Tooltip.js").TooltipProvider;

beforeAll(async () => {
  ({ render, fireEvent, act } = await import("@testing-library/react"));
  ({ AvatarPanel } = await import("../settings/popovers/AvatarPanel.js"));
  ({ FloatingImageViewer } = await import("../build/editors/GalleryViewer.js"));
  ({ TooltipProvider } = await import("../shared/Tooltip.js"));
});

beforeEach(() => {
  useNavigationStore.setState({ sidebarCollapsed: false });
  useSidebarDisplayStore.setState({ preferredWidth: 430 });
});

describe("RP media anchors", () => {
  it("moves attached panels with the shell while preserving a dragged panel", () => {
    let left = 430;
    const view = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={248} rightOpen={false}>
      <div className="chat-shell">
        <main ref={(element) => { if (element) element.getBoundingClientRect = () => ({ left, right: 1100, top: 0, bottom: 800, width: 1100 - left, height: 800, x: left, y: 0, toJSON: () => ({}) }); }}>
          <header ref={(element) => { if (element) element.getBoundingClientRect = () => ({ left, right: 1100, top: 0, bottom: 80, width: 1100 - left, height: 80, x: left, y: 0, toJSON: () => ({}) }); }} />
        </main>
        <TooltipProvider><AvatarPanel src="avatar.png" onClose={() => {}} /><FloatingImageViewer src="gallery.png" alt="gallery" onClose={() => {}} /></TooltipProvider>
      </div>
    </DesktopSidebarLayoutProvider>);
    const avatar = view.getByAltText("character_avatar_alt").parentElement!;
    const gallery = view.getByAltText("gallery").parentElement!;
    expect(avatar.style.left).toBe("452px");
    expect(gallery.style.top).toBe("96px");
    fireEvent.mouseDown(avatar, { button: 0, clientX: 460, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 500, clientY: 120 });
    fireEvent.mouseUp(window);
    const draggedLeft = avatar.style.left;
    left = 54;
    act(() => useNavigationStore.setState({ sidebarCollapsed: true }));
    expect(avatar.style.left).toBe(draggedLeft);
    expect(gallery.style.left).toBe("76px");
    view.unmount();
    const reopened = render(<DesktopSidebarLayoutProvider shellWidth={1200} viewportWidth={1200} themeWidth={248} rightOpen={false} enabled={false}>
      <TooltipProvider><FloatingImageViewer src="gallery.png" alt="gallery" onClose={() => {}} /></TooltipProvider>
    </DesktopSidebarLayoutProvider>);
    expect(reopened.getByAltText("gallery").parentElement!.style.left).toBe("270px");
  });
});
