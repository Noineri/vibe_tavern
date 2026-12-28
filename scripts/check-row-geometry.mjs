import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import tailwindPlugin from "bun-plugin-tailwind";
import { chromium } from "playwright";

const repositoryRoot = resolve(import.meta.dir, "..");
const temporaryDirectory = await mkdtemp(join(tmpdir(), "vt-row-geometry-"));
const failures = [];

try {
  const build = await Bun.build({
    entrypoints: [join(repositoryRoot, "apps/web/test/row-geometry-fixture.tsx")],
    outdir: temporaryDirectory,
    target: "browser",
    external: ["/fonts/*"],
    plugins: [tailwindPlugin],
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  });
  if (!build.success) throw new Error(build.logs.map(String).join("\n"));

  const cssPath = join(temporaryDirectory, "row-geometry-fixture.css");
  const fontBase = `${pathToFileURL(join(repositoryRoot, "apps/web/public/fonts")).href}/`;
  const css = (await readFile(cssPath, "utf8")).replaceAll("/fonts/", fontBase);
  await writeFile(cssPath, css);
  await writeFile(join(temporaryDirectory, "index.html"), `<!doctype html><html><head><link rel="stylesheet" href="row-geometry-fixture.css"></head><body><div id="root"></div><script>window.process={env:{}}</script><script src="row-geometry-fixture.js"></script></body></html>`);

  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    for (const locale of ["en", "ru"]) {
      await page.goto(`${pathToFileURL(join(temporaryDirectory, "index.html")).href}?${locale}`);
      await page.locator("#lore-before button").first().waitFor();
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
                .map((arrow) => rootBounds.right - arrow.getBoundingClientRect().right);
              return [surface, { arrows, overflow: root.scrollWidth - root.clientWidth }];
            }));
          }, { width, fontSize });
          for (const surface of ["lore-before", "lore-after", "summaries"]) {
            const arrows = geometry[surface].arrows;
            if (arrows.length === 0 || Math.max(...arrows) - Math.min(...arrows) > 1 || arrows.some((inset) => inset < 0)) {
              failures.push(`${locale} ${fontSize}px ${width}px ${surface}: arrow insets ${arrows.join(", ")}`);
            }
          }
          if (geometry.bias.overflow > 0) {
            failures.push(`${locale} ${fontSize}px ${width}px bias overflow: ${geometry.bias.overflow}px`);
          }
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
