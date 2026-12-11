/**
 * Chrome shared by the Data section's blocks (BR-10) — cloned from the
 * settings sections' own idiom, not a new dialect:
 *
 * - `DataBlock` — the About section's block wrapper (border-t + pt-6 + the
 *   uppercase block header) with the label as a prop.
 * - `DataToggleRow` — the sound-alerts section's label+hint / Toggle row.
 * - `compactActionCls` — fork #4 of the settings sections' compact action
 *   button (about-settings-section.tsx is the source; diagnostics-settings-block.tsx
 *   and sound-alerts-section.tsx carry inline copies). The third occurrence
 *   already existed un-unified; a fourth inline copy was not added — this
 *   fork is its own module with the count, and the unification proposal goes
 *   to the owner with this unit.
 */
import type { ReactNode } from "react";
import { Toggle } from "../../shared/Toggle.js";

/** Compact canon action button (frontend skill): icon by meaning, one shape. */
export const compactActionCls = "flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-s3 px-2.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-all hover:bg-s2 hover:text-t1 disabled:cursor-default disabled:opacity-60";

/** The About section's block wrapper: header + content under a hairline. */
export function DataBlock({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="border-t border-border2 pt-6">
      <div className="mb-3 font-ui text-[calc(var(--ui-fs)-3px)] font-semibold uppercase tracking-[0.05em] text-t1">{label}</div>
      {children}
    </div>
  );
}

/** The sound-alerts section's toggle row: label + hint left, the Radix switch right. */
export function DataToggleRow({ label, hint, checked, onChange }: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <div className="min-w-0">
        <div className="text-[calc(var(--ui-fs)-2px)] text-t2">{label}</div>
        <div className="mt-0.5 text-[calc(var(--ui-fs)-3px)] text-t3">{hint}</div>
      </div>
      <Toggle checked={checked} onChange={onChange} aria-label={label} />
    </div>
  );
}
