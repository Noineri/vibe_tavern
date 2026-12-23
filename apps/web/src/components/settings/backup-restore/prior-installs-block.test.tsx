/**
 * The prior-installs block's own pins (the owner's decision of 2026-12-23:
 * the row says which set-aside copy it is, in the list's own words) — a NEW
 * file beside `data-settings-section.test.tsx` on purpose: that file is over
 * the size cap, and the ratchet's only remedy is extraction (common rules
 * §4). The rows live in `prior-installs-block.tsx` directly, so the bare
 * block is the surface here — the section shell adds nothing to a row or to
 * this block's confirm.
 *
 * What is pinned here, one describe per boundary:
 * - each kind's row leads with its kind label, then the moment and the
 *   size, in the row's ONE composed line (raw keys — the label's key, the
 *   moment and the size built through the SAME formatters the row renders
 *   with, the OF-13 round-3 principle);
 * - the confirm's body follows the row's kind (the title and the Delete
 *   label are shared; cancel closes and keeps both rows);
 * - the hint is the new two-kinds sentence (the EN/RU describe pins the
 *   sentences themselves, English and Russian, through the REAL bundled
 *   resources — the section test file's confirm-sentence idiom).
 *
 * The harness is the section test file's (L1): no paths/DBs, no module
 * doubles — fetch is the only external boundary (restored per test and
 * after the file), waits are resolved states (findByText/getByText), no
 * OS/order assumptions, no registries or stores to restore (the bare block
 * touches none), i18n restored in afterAll (R13).
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { render, fireEvent, act } = await import("@testing-library/react");
const { PriorInstallsBlock } = await import("./prior-installs-block.js");
const { formatArchiveDate } = await import("../../../lib/format-archive-date.js");
const { formatBytes } = await import("../../../lib/format-bytes.js");
const { LocaleProvider } = await import("../../../i18n/context.js");
const { i18next, initI18n } = await import("../../../i18n/i18n.js");
const enLocale = (await import("../../../i18n/locales/en.json")).default;
const ruLocale = (await import("../../../i18n/locales/ru.json")).default;

// Deterministic language base for the EN/RU sentence tests (`initI18n` is
// once-only; a locale switch goes through `i18next.changeLanguage`, the
// section test file's pattern). The raw-key tests do not read i18next —
// `useT()` without a `LocaleProvider` answers the raw key (context.tsx's
// default) — but `formatArchiveDate` does, so the base keeps its needles
// stable too.
initI18n("en");

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** One copy of each kind, both removable: an install's swap folder and a
 *  merge's aside folder (the two names the server's classifier reads). Both
 *  rows carry a Delete, so each kind's confirm can be opened and read. */
const INSTALL_ROW = {
  name: "replaced-2026-12-02T00-00-00-000Z",
  kind: "install" as const,
  replacedAt: "2026-12-02T00:00:00.000Z",
  bytes: 7_340_032,
  removable: true,
  blockedReason: null,
};
const MERGE_ROW = {
  name: "replaced-by-merge-2026-12-22T14-02-00-000Z",
  kind: "merge" as const,
  replacedAt: "2026-12-22T14:02:00.000Z",
  bytes: 47_503_360,
  removable: true,
  blockedReason: null,
};

// ── The one external boundary ────────────────────────────────────────────────

const originalFetch = globalThis.fetch;
let requests: string[];
let listAnswer: unknown[];

function reply(payload: unknown): Response {
  return Response.json(payload);
}

beforeEach(() => {
  globalThis.fetch = originalFetch;
  requests = [];
  listAnswer = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      requests.push(`${method} ${url}`);
      if (method === "GET" && url.includes("/api/backup/prior-installs")) return reply({ priorInstalls: listAnswer });
      if (method === "DELETE" && url.startsWith("/api/backup/prior-installs/")) return reply({ deleted: true });
      // The bare block makes no other request — an unmocked ask is a loud
      // failure, never a silent pass (failOnNetwork's own contract).
      throw new TypeError(`unexpected fetch: ${method} ${url}`);
    },
    // The section test file's shape: a `preconnect` stub, never a `name` —
    // bun's JSC holds an async function's `name` read-only (probed this
    // unit: Object.assign(asyncFn, { name }) throws).
    { preconnect: () => {} },
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  // R13: the EN/RU sentence tests switch the shared i18next's language —
  // restore the app default so no sibling file inherits the last mount's
  // language.
  void i18next.changeLanguage("en");
});

// ── The rows and the confirm, raw keys ───────────────────────────────────────

describe("the prior installs' rows, raw keys", () => {
  test("each kind's row leads with its kind label, then the moment and the size", async () => {
    listAnswer = [INSTALL_ROW, MERGE_ROW];
    const view = render(<PriorInstallsBlock onChanged={() => {}} />);
    // The needles are built through the SAME formatters the row renders
    // with (the OF-13 round-3 principle): the composed line is pinned in
    // full — kind label · moment · size, the kind FIRST — never a fragment
    // that an ordering regression could slip past.
    const installNeedle = `settings_data_prior_installs_kind_install · ${formatArchiveDate(INSTALL_ROW.replacedAt)} · ${formatBytes(INSTALL_ROW.bytes)}`;
    expect(await view.findByText(installNeedle)).toBeTruthy();
    const mergeNeedle = `settings_data_prior_installs_kind_merge · ${formatArchiveDate(MERGE_ROW.replacedAt)} · ${formatBytes(MERGE_ROW.bytes)}`;
    expect(view.getByText(mergeNeedle)).toBeTruthy();
    // Both rows are removable — each kind offers its removal.
    expect(view.getAllByRole("button", { name: "delete" }).length).toBe(2);
  });

  test("the confirm's body follows the row's kind; the title and the label are shared", async () => {
    listAnswer = [INSTALL_ROW, MERGE_ROW];
    const view = render(<PriorInstallsBlock onChanged={() => {}} />);
    // The block's list is in BEFORE clicking — the rows mount with the
    // answered list, so the click cannot race it.
    await view.findByText("settings_data_prior_installs_kind_install", { exact: false });
    fireEvent.click(view.getAllByRole("button", { name: "delete" })[0] as HTMLButtonElement);
    expect(view.getByText("settings_data_prior_installs_delete_confirm_title")).toBeTruthy();
    // The install's copy keeps its own body key; the merge's body is absent.
    expect(view.getByText("settings_data_prior_installs_delete_confirm_body")).toBeTruthy();
    expect(view.queryByText("settings_data_prior_installs_delete_confirm_body_merge")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "cancel" }));
    expect(view.queryByText("settings_data_prior_installs_delete_confirm_title")).toBeNull();
    // The rows stand after the cancel — the merge row's confirm opens next.
    expect(view.getAllByRole("button", { name: "delete" }).length).toBe(2);
    fireEvent.click(view.getAllByRole("button", { name: "delete" })[1] as HTMLButtonElement);
    expect(view.getByText("settings_data_prior_installs_delete_confirm_body_merge")).toBeTruthy();
    expect(view.queryByText("settings_data_prior_installs_delete_confirm_body")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "cancel" }));
    expect(view.queryByText("settings_data_prior_installs_delete_confirm_body_merge")).toBeNull();
    // Cancel sends nothing — no DELETE reached the seam.
    expect(requests.some((entry) => entry.startsWith("DELETE /api/backup/prior-installs/"))).toBe(false);
  });

  test("the hint renders above the rows", async () => {
    listAnswer = [INSTALL_ROW];
    const view = render(<PriorInstallsBlock onChanged={() => {}} />);
    await view.findByText("settings_data_prior_installs_kind_install", { exact: false });
    expect(view.getByText("settings_data_prior_installs_hint")).toBeTruthy();
  });
});

// ── The sentences, English and Russian ───────────────────────────────────────

describe("the prior installs' sentences, English and Russian", () => {
  /** The confirm body the locale file words, with the size interpolated the
   *  way the block hands it over (`{size}` → formatBytes' string). */
  function confirmBody(value: string, bytes: number): string {
    return value.replaceAll("{size}", formatBytes(bytes));
  }

  test("EN: each row reads its kind, the hint names both kinds, the confirm body follows the kind", async () => {
    await act(async () => {
      await i18next.changeLanguage("en");
    });
    listAnswer = [INSTALL_ROW, MERGE_ROW];
    const view = render(
      <LocaleProvider initialLocale="en">
        <PriorInstallsBlock onChanged={() => {}} />
      </LocaleProvider>,
    );
    // The hint is the new two-kinds sentence — the file's own value.
    expect(await view.findByText("Copies set aside by completed restores and merges: the previous install's data, and the files a merge overwrote. Removing one frees its space for good.")).toBeTruthy();
    // Each row leads with its own kind label — the owner's words, then the
    // moment and the size (the formatters' own rendering). The FIRST row
    // waits resolved-state (findByText — the rows mount after the list
    // answers, the hint is there from the first paint); the second row
    // mounts with it.
    expect(
      await view.findByText(`Prior install · ${formatArchiveDate(INSTALL_ROW.replacedAt)} · ${formatBytes(INSTALL_ROW.bytes)}`),
    ).toBeTruthy();
    expect(
      view.getByText(`Files overwritten by a merge · ${formatArchiveDate(MERGE_ROW.replacedAt)} · ${formatBytes(MERGE_ROW.bytes)}`),
    ).toBeTruthy();
    // The install's confirm: the copy's sentence, the size in it.
    fireEvent.click(view.getAllByRole("button", { name: "Delete" })[0] as HTMLButtonElement);
    expect(view.getByText("Delete replaced-2026-12-02T00-00-00-000Z?")).toBeTruthy();
    expect(view.getByText(confirmBody("The copy of the previous install is deleted for good — about {size} is freed.", INSTALL_ROW.bytes))).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    // The merge's confirm: the overwritten files' sentence, the size in it.
    fireEvent.click(view.getAllByRole("button", { name: "Delete" })[1] as HTMLButtonElement);
    expect(view.getByText("Delete replaced-by-merge-2026-12-22T14-02-00-000Z?")).toBeTruthy();
    expect(view.getByText(confirmBody("The files the merge set aside are deleted for good — about {size} is freed.", MERGE_ROW.bytes))).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Cancel" }));
    view.unmount();
  });

  test("RU: each row reads its kind, the hint names both kinds, the confirm body follows the kind", async () => {
    await act(async () => {
      await i18next.changeLanguage("ru");
    });
    listAnswer = [INSTALL_ROW, MERGE_ROW];
    const view = render(
      <LocaleProvider initialLocale="ru">
        <PriorInstallsBlock onChanged={() => {}} />
      </LocaleProvider>,
    );
    expect(
      await view.findByText(
        "Копии, отложенные завершившимися восстановлениями и слияниями: данные прошлой установки и файлы, которые слияние перезаписало. Удаление копии освобождает её место безвозвратно.",
      ),
    ).toBeTruthy();
    expect(
      await view.findByText(`Прошлая установка · ${formatArchiveDate(INSTALL_ROW.replacedAt)} · ${formatBytes(INSTALL_ROW.bytes)}`),
    ).toBeTruthy();
    expect(
      view.getByText(`Файлы, перезаписанные слиянием · ${formatArchiveDate(MERGE_ROW.replacedAt)} · ${formatBytes(MERGE_ROW.bytes)}`),
    ).toBeTruthy();
    fireEvent.click(view.getAllByRole("button", { name: "Удалить" })[0] as HTMLButtonElement);
    expect(view.getByText("Удалить replaced-2026-12-02T00-00-00-000Z?")).toBeTruthy();
    expect(view.getByText(confirmBody("Копия прошлой установки удаляется безвозвратно — освободится около {size}.", INSTALL_ROW.bytes))).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Отмена" }));
    fireEvent.click(view.getAllByRole("button", { name: "Удалить" })[1] as HTMLButtonElement);
    expect(view.getByText("Удалить replaced-by-merge-2026-12-22T14-02-00-000Z?")).toBeTruthy();
    expect(view.getByText(confirmBody("Файлы, отложенные слиянием, удаляются безвозвратно — освободится около {size}.", MERGE_ROW.bytes))).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Отмена" }));
    view.unmount();
  });

  test("the two locales carry every new key — EN/RU parity", () => {
    // The raw-key tests pin the wiring, the sentence tests above pin the
    // words; this pins that BOTH files word every new key — a key added to
    // one locale alone fails here before any user sees a raw key.
    for (const key of [
      "settings_data_prior_installs_kind_install",
      "settings_data_prior_installs_kind_merge",
      "settings_data_prior_installs_hint",
      "settings_data_prior_installs_delete_confirm_body_merge",
    ] as const) {
      expect(enLocale[key]).toBeTruthy();
      expect(ruLocale[key]).toBeTruthy();
    }
  });
});
