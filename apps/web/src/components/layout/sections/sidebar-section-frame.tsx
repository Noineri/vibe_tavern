import type { ReactNode } from "react";
import { ScrollArea } from "../../shared/scroll-area.js";
import { cn } from "../../../lib/cn.js";

interface SidebarSectionFrameProps {
  wide: boolean;
  className: string;
  header: ReactNode;
  children: ReactNode;
  displayControls?: ReactNode;
  toolsInHeader?: boolean;
}

export function SidebarSectionFrame({ wide, className, header, children, displayControls, toolsInHeader = false }: SidebarSectionFrameProps) {
  return (
    <section data-sidebar-wide={wide} className={cn("grid min-h-0 overflow-hidden", className)}
      style={{
        minHeight: "min-content",
        gridTemplateColumns: "minmax(0, 1fr) auto",
        gridTemplateRows: wide
          ? toolsInHeader ? "auto auto minmax(44px, 1fr) auto" : "auto minmax(44px, 1fr) auto auto auto"
          : "auto auto minmax(44px, 1fr)",
        gridTemplateAreas: wide
          ? toolsInHeader
            ? '"title tools" "search search" "list list" "display display"'
            : '"title title" "list list" "search search" "tools tools" "display display"'
          : '"title tools" "search search" "list list"',
      }}>
      {header}
      <ScrollArea scrollbarSize="thin" className="min-h-0" style={{ gridArea: "list" }} contentClassName="pb-1.5">
        {children}
      </ScrollArea>
      {wide && displayControls && <div style={{ gridArea: "display" }} className="px-2.5 pb-1">{displayControls}</div>}
    </section>
  );
}
