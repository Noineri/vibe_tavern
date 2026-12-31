import * as Popover from "@radix-ui/react-popover";
import { useSidebarDisplayStore } from "../../../stores/sidebar-display-store.js";
import { Icons } from "../../shared/icons.js";
import { SegmentedControl } from "../../shared/SegmentedControl.js";
import { Toggle } from "../../shared/Toggle.js";
import type { TFn } from "./section-types.js";

export function SidebarCharacterDisplayControls({ t }: { t: TFn }) {
  const tileSize = useSidebarDisplayStore((state) => state.tileSize);
  const setTileSize = useSidebarDisplayStore((state) => state.setTileSize);
  const density = useSidebarDisplayStore((state) => state.density);
  const setDensity = useSidebarDisplayStore((state) => state.setDensity);

  return <Popover.Root>
    <Popover.Trigger asChild>
      <button type="button" aria-label={t("sidebar_display_options")} className="iBtn shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
        <Icons.settings />
      </button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content side="top" align="end" sideOffset={6} collisionPadding={12} aria-label={t("sidebar_display_options")}
        className="glass-blur z-[200] flex w-[min(260px,calc(100vw-24px))] flex-col gap-3 rounded-md border border-border2 bg-glass-bg p-3 shadow-[0_8px_24px_rgba(0,0,0,0.4)]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[calc(var(--ui-fs)-2px)] text-t2">{t("sidebar_tile_size")}</span>
          <SegmentedControl compact wrap ariaLabel={t("sidebar_tile_size")} value={tileSize} onChange={setTileSize}
            options={[{ value: "small", label: "S" }, { value: "medium", label: "M" }, { value: "large", label: "L" }]} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[calc(var(--ui-fs)-2px)] text-t2">{t("sidebar_roomy_rows")}</span>
          <Toggle aria-label={t("sidebar_roomy_rows")} checked={density === "roomy"} onChange={(checked) => setDensity(checked ? "roomy" : "normal")} />
        </div>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
