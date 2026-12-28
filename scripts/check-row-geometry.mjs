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
              return [surface, { arrows, clippedContent, overflow: root.scrollWidth - root.clientWidth }];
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
          if ((requestedSurfaces.length === 0 || requestedSurfaces.includes("bias")) && geometry.bias.overflow > 0) {
            failures.push(`${locale} ${fontSize}px ${width}px bias overflow: ${geometry.bias.overflow}px`);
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
