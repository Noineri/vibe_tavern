/**
 * The restore-return mark (RV-12, the supervisor's S-4 observation): after a
 * staged restore the page reloads by itself once Vibe Tavern is back — and
 * used to land on the main screen, so the recorded outcome was seen only
 * after Settings → Data was opened again. The Data section sets a
 * sessionStorage mark the moment the staged restore's restart notice appears
 * (both staging paths — the upload flow and the archives list — funnel
 * through that notice); the boot consume below opens the settings window
 * directly on Data, where the outcome notice stands at the top.
 *
 * sessionStorage, NOT localStorage (the navigation-persistence mechanism, its
 * owner-approved reasoning applies verbatim): the mark must survive the
 * reload in the SAME tab, while a fresh start of Vibe Tavern opens clean —
 * a leftover mark of a closed tab must not deep-link a session the user
 * started for another reason. Key prefix matches `lib/local-storage.ts`.
 * Storage-unavailable environments (private mode / quota) skip the mark
 * silently: the reload then just lands on the main screen, as before.
 */

import { SETTINGS_SECTION } from "../../../lib/settings-section-registry.js";
import { useModalStore } from "../../../stores/modal-store.js";

/** The one sessionStorage key; the value is never read, only its presence. */
export const RESTORE_RETURN_KEY = "vibe-tavern.restore-return-to-data";

/** Mark this tab: a staged restore is waiting for the restart. */
export function markRestoreReturn(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(RESTORE_RETURN_KEY, "1");
  } catch {
    // Storage unavailable — the reload lands on the main screen, as before.
  }
}

/**
 * The boot consume (main.tsx, before React mounts): when the mark is
 * present, remove it and open the settings window on Data — where the
 * recorded outcome notice shows what the restart did. Consumed ONCE: a
 * later reload without a new staging opens nothing. Answers whether the
 * mark was consumed (the boot's own bookkeeping; the tests pin it).
 */
export function consumeRestoreReturnToData(): boolean {
  let present = false;
  if (typeof window !== "undefined") {
    try {
      present = window.sessionStorage.getItem(RESTORE_RETURN_KEY) !== null;
      if (present) window.sessionStorage.removeItem(RESTORE_RETURN_KEY);
    } catch {
      present = false;
    }
  }
  if (present) useModalStore.getState().openSettings(SETTINGS_SECTION.data);
  return present;
}
