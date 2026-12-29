import type { ReactNode } from "react";
import { ScrollArea } from "../../shared/scroll-area.js";
import { cn } from "../../../lib/cn.js";

interface SidebarSectionFrameProps {
  wide: boolean;
  className: string;
  header: ReactNode;
  children: ReactNode;
}

export function SidebarSectionFrame({ wide, className, header, children }: SidebarSectionFrameProps) {
  return (
    <section data-sidebar-wide={wide} className={cn("grid min-h-0 overflow-hidden", className)}
      style={{
        minHeight: "min-content",
        gridTemplateColumns: "minmax(0, 1fr) auto",
        gridTemplateRows: wide ? "auto minmax(44px, 1fr) auto auto" : "auto auto minmax(44px, 1fr)",
        gridTemplateAreas: wide
          ? '"title title" "list list" "search search" "tools tools"'
          : '"title tools" "search search" "list list"',
      }}>
      {header}
      <ScrollArea scrollbarSize="thin" className="min-h-0" style={{ gridArea: "list" }} contentClassName="pb-1.5">
        {children}
      </ScrollArea>
    </section>
  );
}
