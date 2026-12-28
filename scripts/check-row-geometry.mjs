import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import tailwindPlugin from "bun-plugin-tailwind";
import { chromium } from "playwright";

const repositoryRoot = resolve(import.meta.dir, "..");
const failures = [];
const requestedSurfaces = process.argv.slice(2);
const supportedSurfaces = ["lore-before", "lore-after", "summaries", "bias"];
const unknownSurfaces = requestedSurfaces.filter((surface) => !supportedSurfaces.includes(surface));
if (unknownSurfaces.length > 0) throw new Error(`Unknown surfaces: ${unknownSurfaces.join(", ")}`);
const temporaryDirectory = await mkdtemp(join(tmpdir(), "vt-row-geometry-"));

try {
  const build = await Bun.build({
    entrypoints: [join(repositoryRoot, "apps/web/test/row-geometry-fixture.tsx")],
    outdir: temporaryDirectory,
    target: "browser",
    format: "iife",
    external: ["/fonts/*"],
    plugins: [tailwindPlugin],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  if (!build.success) throw new Error(build.logs.map(String).join("\n"));

  const cssPath = join(temporaryDirectory, "row-geometry-fixture.css");
  const fontBase = `${pathToFileURL(join(repositoryRoot, "apps/web/public/fonts")).href}/`;
  const css = (await readFile(cssPath, "utf8")).replaceAll("/fonts/", fontBase);
  await writeFile(cssPath, css);
  await writeFile(join(temporaryDirectory, "index.html"), `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="row-geometry-fixture.css"></head><body><div id="root"></div><script>window.process={env:{}}</script><script src="row-geometry-fixture.js"></script></body></html>`);

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on("pageerror", (error) => failures.push(`Browser error: ${error.message}`));
    for (const locale of ["en", "ru"]) {
      await page.goto(`${pathToFileURL(join(temporaryDirectory, "index.html")).href}?${locale}`);
      await page.locator("#lore-before button").first().waitFor();
      const manualLabel = locale === "ru" ? "\u0432\u0440\u0443\u0447\u043d\u0443\u044e" : "manual";
      if (await page.locator("#summaries").getByText(manualLabel, { exact: true }).count() === 0) {
        failures.push(`${locale}: expected translated summary source; actual ${await page.locator("#summaries button").first().innerText()}; query ${await page.evaluate(() => location.search)}`);
      }
      await page.evaluate(() => document.fonts.ready);
      for (const fontSize of [15, 20]) {
        for (const width of [280, 320, 383, 384, 385, 688]) {
          const geometry = await page.evaluate(({ width, fontSize }) => {
            document.documentElement.style.setProperty("--ui-fs", `${fontSize}px`);
            const surfaces = ["lore-before", "lore-after", "summaries", "bias"];
            return Object.fromEntries(surfaces.map((surface) => {
              const root = document.getElementById(surface);
              if (!root) throw new Error(`Missing surface ${surface}`);
              root.style.width = `${width}px`;
              const rootBounds = root.getBoundingClientRect();
              const arrows = Array.from(root.querySelectorAll("button > span[aria-hidden=true], button > span > span[aria-hidden=true]"))
                .map((arrow) => {
                  const arrowBounds = arrow.getBoundingClientRect();
                  return rootBounds.right - (arrowBounds.left + arrowBounds.width / 2);
                });
              const clippedContent = Array.from(root.querySelectorAll("button > span:not([aria-hidden])"))
                .some((content) => content.scrollWidth > content.clientWidth + 1 || content.scrollHeight > content.clientHeight + 1);
              const controlsOutOfBounds = Array.from(root.querySelectorAll("button, input, [role=slider]"))
                .some((control) => {
                  const bounds = control.getBoundingClientRect();
                  return bounds.width > 0 && (bounds.left < rootBounds.left - 1 || bounds.right > rootBounds.right + 1);
                });
              return [surface, { arrows, clippedContent, controlsOutOfBounds, overflow: root.scrollWidth - root.clientWidth }];
            }));
          }, { width, fontSize });
          for (const surface of ["lore-before", "lore-after", "summaries"]) {
            if (requestedSurfaces.length > 0 && !requestedSurfaces.includes(surface)) continue;
            const arrows = geometry[surface].arrows;
            if (geometry[surface].clippedContent) failures.push(`${locale} ${fontSize}px ${width}px ${surface}: clipped row content`);
            if (arrows.length === 0 || Math.max(...arrows) - Math.min(...arrows) > 1 || arrows.some((inset) => inset < 0)) {
              failures.push(`${locale} ${fontSize}px ${width}px ${surface}: arrow insets ${arrows.join(", ")}`);
            }
          }
          if (requestedSurfaces.length === 0 || requestedSurfaces.includes("bias")) {
            if (geometry.bias.overflow > 0) failures.push(`${locale} ${fontSize}px ${width}px bias overflow: ${geometry.bias.overflow}px`);
            if (geometry.bias.controlsOutOfBounds) failures.push(`${locale} ${fontSize}px ${width}px bias: control outside row`);
          }
        }
      }
      if (requestedSurfaces.length === 0 || requestedSurfaces.includes("bias")) {
        const translations = JSON.parse(await readFile(join(repositoryRoot, `apps/web/src/i18n/locales/${locale}.json`), "utf8"));
        const label = (key, tokenId) => (translations[key] ?? key).replace("{id}", String(tokenId));
        const biasRoot = page.locator("#bias");
        await biasRoot.evaluate((element) => { element.style.width = "280px"; });
        const actionNames = ["decrease", "increase", "ban", "remove"];
        const actions = Object.fromEntries(actionNames.map((action) => [action, biasRoot.getByRole("button", { name: label(`logit_bias_${action}_token`, 12345), exact: true })]));
        for (const entry of [
          { tokenId: 12346, value: "-100", disabled: false },
          { tokenId: 67890, value: "10", disabled: true },
          { tokenId: 67891, value: "-100", disabled: true },
        ]) {
          const entrySlider = biasRoot.getByRole("slider", { name: new RegExp(`#${entry.tokenId}$`) });
          if (await entrySlider.count() !== 1 || await entrySlider.getAttribute("aria-valuenow") !== entry.value || await entrySlider.isDisabled() !== entry.disabled) {
            failures.push(`${locale} bias: unexpected state for token ${entry.tokenId}`);
          }
        }
        const missingActions = [];
        for (const action of actionNames) {
          if (await actions[action].count() !== 1) missingActions.push(action);
        }
        if (missingActions.length > 0) {
          failures.push(`${locale} bias: missing accessible actions ${missingActions.join(", ")}`);
        } else {
          const removeOpacity = await actions.remove.evaluate((button) => Number(getComputedStyle(button).opacity));
          if (removeOpacity === 0) failures.push(`${locale} bias: removal hidden without hover`);
          await actions.remove.focus();
          if (!await actions.remove.evaluate((button) => document.activeElement === button)) failures.push(`${locale} bias: removal is not keyboard focusable`);
          const slider = biasRoot.getByRole("slider", { name: /#12345/ });
          await actions.increase.click();
          if (await slider.getAttribute("aria-valuenow") !== "20") failures.push(`${locale} bias: increase failed`);
          await slider.focus();
          await page.keyboard.press("ArrowRight");
          if (await slider.getAttribute("aria-valuenow") !== "21") failures.push(`${locale} bias: keyboard slider failed`);
          await actions.decrease.click();
          if (await slider.getAttribute("aria-valuenow") !== "11") failures.push(`${locale} bias: decrease failed`);
          const sliderField = slider.locator("xpath=ancestor::*[@data-slider-field-shell]").locator("[data-slider-field]");
          const sliderBounds = await sliderField.boundingBox();
          if (!sliderBounds) throw new Error("Missing visible bias slider bounds");
          await sliderField.click({ position: { x: sliderBounds.width * 0.75, y: sliderBounds.height / 2 } });
          if (await slider.getAttribute("aria-valuenow") === "11") failures.push(`${locale} bias: pointer slider failed`);
          await actions.ban.click();
          if (await slider.getAttribute("aria-valuenow") !== "-100") failures.push(`${locale} bias: ban failed`);
          const staleDecrease = biasRoot.getByRole("button", { name: label("logit_bias_decrease_token", 67890), exact: true });
          const staleBan = biasRoot.getByRole("button", { name: label("logit_bias_ban_token", 67890), exact: true });
          if (!await staleDecrease.isDisabled() || !await staleBan.isDisabled()) failures.push(`${locale} bias: stale controls must remain disabled`);
          if (await biasRoot.getByRole("button", { name: label("logit_bias_ban_token", 12346), exact: true }).count() !== 0) {
            failures.push(`${locale} bias: already banned token still offers ban`);
          }
          await actions.remove.click();
          if (await biasRoot.getByText("#12345", { exact: true }).count() !== 0) failures.push(`${locale} bias: removal failed`);
          const touchBiasPage = await browser.newPage({ viewport: { width: 360, height: 900 }, hasTouch: true });
          try {
            await touchBiasPage.goto(`${pathToFileURL(join(temporaryDirectory, "index.html")).href}?${locale}`);
            const touchSlider = touchBiasPage.getByRole("slider", { name: /#12345/ });
            const touchSliderField = touchSlider.locator("xpath=ancestor::*[@data-slider-field-shell]").locator("[data-slider-field]");
            const touchSliderBounds = await touchSliderField.boundingBox();
            if (!touchSliderBounds) throw new Error("Missing touch bias slider bounds");
            await touchSliderField.tap({ position: { x: touchSliderBounds.width * 0.2, y: touchSliderBounds.height / 2 } });
            if (await touchSlider.getAttribute("aria-valuenow") === "10") failures.push(`${locale} bias: touch slider failed`);
            const staleRemove = touchBiasPage.getByRole("button", { name: label("logit_bias_remove_token", 67890), exact: true });
            await staleRemove.tap();
            if (await touchBiasPage.getByText("#67890", { exact: true }).count() !== 0) failures.push(`${locale} bias: touch removal failed`);
          } finally {
            await touchBiasPage.close();
          }
        }
      }
      if (requestedSurfaces.length === 0 || requestedSurfaces.includes("summaries")) {
        const summaryRoot = page.locator("#summaries");
        await summaryRoot.evaluate((element) => { element.style.width = "320px"; });
        const summaryRows = summaryRoot.locator("button");
        for (let index = 0; index < await summaryRows.count(); index += 1) {
          const row = summaryRows.nth(index);
          await row.click();
          await row.locator("..").getByText("Summary content").waitFor({ state: "visible" });
          const arrowCenters = await summaryRoot.locator("button [aria-hidden=true]").evaluateAll((arrows) => arrows.map((arrow) => {
            const bounds = arrow.getBoundingClientRect();
            return bounds.left + bounds.width / 2;
          }));
          if (Math.max(...arrowCenters) - Math.min(...arrowCenters) > 1) {
            failures.push(`${locale} summaries: open-row arrow centers ${arrowCenters.join(", ")}`);
          }
          await row.click();
        }
      }
      for (const surface of ["lore-before", "lore-after"]) {
        if (requestedSurfaces.length > 0 && !requestedSurfaces.includes(surface)) continue;
        await page.locator(`#${surface}`).evaluate((element) => { element.style.width = "280px"; });
        const rows = page.locator(`#${surface} button`);
        if (!(await rows.last().isDisabled())) failures.push(`${locale} ${surface}: missing-detail row must remain disabled`);
        const firstRow = rows.first();
        await firstRow.focus();
        await page.keyboard.press("Enter");
        if (await firstRow.getAttribute("aria-expanded") !== "true") failures.push(`${locale} ${surface}: keyboard expansion failed`);
        await firstRow.locator("..").getByText("Details").waitFor({ state: "visible" });
        await page.keyboard.press("Enter");
        await firstRow.click();
        if (await firstRow.getAttribute("aria-expanded") !== "true") failures.push(`${locale} ${surface}: pointer expansion failed`);
        await firstRow.click();
        const clippedLabels = await rows.evaluateAll((buttons) => buttons.flatMap((button) =>
          Array.from(button.querySelectorAll(":scope > span:not([aria-hidden])"))
            .filter((label) => label.scrollWidth > label.clientWidth + 1 || label.scrollHeight > label.clientHeight + 1)
            .map((label) => label.textContent),
        ));
        if (clippedLabels.length > 0) failures.push(`${locale} ${surface}: clipped labels ${clippedLabels.join(", ")}`);
      }
      if (requestedSurfaces.length === 0 || requestedSurfaces.some((surface) => surface.startsWith("lore-"))) {
        const touchPage = await browser.newPage({ viewport: { width: 360, height: 900 }, hasTouch: true });
        touchPage.on("pageerror", (error) => failures.push(`Touch browser error: ${error.message}`));
        try {
          await touchPage.goto(`${pathToFileURL(join(temporaryDirectory, "index.html")).href}?${locale}`);
          for (const surface of ["lore-before", "lore-after"]) {
            if (requestedSurfaces.length > 0 && !requestedSurfaces.includes(surface)) continue;
            const firstRow = touchPage.locator(`#${surface} button`).first();
            await firstRow.tap();
            if (await firstRow.getAttribute("aria-expanded") !== "true") failures.push(`${locale} ${surface}: touch expansion failed`);
          }
        } finally {
          await touchPage.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}

if (failures.length > 0) throw new Error(failures.join("\n"));
console.log("Row geometry checks passed.");
