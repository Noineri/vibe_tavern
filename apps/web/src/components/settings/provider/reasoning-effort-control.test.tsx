import { afterAll, afterEach, expect, mock, test } from "bun:test";
import React from "react";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv();

const { fireEvent, render, within } = await import("@testing-library/react");
const { LocaleProvider } = await import("../../../i18n/context.js");
const { i18next, initI18n } = await import("../../../i18n/i18n.js");
const { ReasoningEffortControl } = await import("./reasoning-effort-control.js");

const initialLanguage = i18next.language;
const originalMatchMedia = window.matchMedia;
afterEach(() => { window.matchMedia = originalMatchMedia; });
afterAll(async () => {
  window.matchMedia = originalMatchMedia;
  if (i18next.isInitialized) await i18next.changeLanguage(initialLanguage || "en");
});

function viewport(width: number): void {
  window.matchMedia = (query) => Object.assign(new EventTarget(), {
    matches: width <= 768 && query === "(max-width: 768px)",
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
  });
}

test("desktop renders the ordered scale, and the selection follows the controlled value", async () => {
  viewport(1024);
  initI18n();
  await i18next.changeLanguage("en");
  const onChange = mock();
  const control = (value: string) => (
    <LocaleProvider initialLocale="en"><ReasoningEffortControl value={value} onChange={onChange} /></LocaleProvider>
  );
  const { getByRole, rerender } = render(control("medium"));
  const group = getByRole("radiogroup", { name: "Reasoning Effort" });
  expect(group.classList.contains("flex-wrap")).toBe(true);
  expect(within(group).getAllByRole("radio").map((item) => item.textContent)).toEqual([
    "Auto", "Off", "Lowest", "Low", "Medium", "High", "Maximum",
  ]);
  const medium = within(group).getByRole("radio", { name: "Medium" });
  const off = within(group).getByRole("radio", { name: "Off" });
  expect(medium.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(off);
  expect(onChange).toHaveBeenCalledWith("off");
  expect(medium.getAttribute("aria-checked")).toBe("true");
  rerender(control("off"));
  expect(off.getAttribute("aria-checked")).toBe("true");
  rerender(control("legacy-custom"));
  expect(within(group).queryAllByRole("radio", { checked: true })).toHaveLength(0);
});

test.each([
  { locale: "en", trigger: "Maximum", labels: ["Auto", "Off", "Lowest", "Low", "Medium", "High", "Maximum"] },
  { locale: "ru", trigger: "Максимум", labels: ["Авто", "Выкл", "Самое низкое", "Низкое", "Среднее", "Высокое", "Максимум"] },
] as const)("mobile uses the shared dropdown with complete $locale option labels", async ({ locale, trigger, labels }) => {
  viewport(320);
  initI18n();
  await i18next.changeLanguage(locale);
  const onChange = mock();
  const view = render(<LocaleProvider initialLocale={locale}><ReasoningEffortControl value="max" onChange={onChange} /></LocaleProvider>);
  expect(view.queryByRole("radiogroup")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: trigger }));
  expect(view.queryByRole("textbox")).toBeNull();
  const options = view.getAllByRole("option");
  for (const label of labels) expect(view.getByRole("option", { name: label })).toBeDefined();
  expect(options).toHaveLength(7);
  fireEvent.click(view.getByRole("option", { name: labels[2] }));
  expect(onChange).toHaveBeenCalledWith("lowest");
});
