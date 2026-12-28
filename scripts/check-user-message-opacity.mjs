import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import tailwindPlugin from "bun-plugin-tailwind";
import { chromium } from "playwright";

const repositoryRoot = resolve(import.meta.dir, "..");
const temporaryDirectory = await mkdtemp(join(tmpdir(), "vt-user-opacity-"));
const failures = [];
try {
  const build = await Bun.build({ entrypoints: [join(repositoryRoot, "apps/web/test/user-message-opacity-fixture.tsx")], outdir: temporaryDirectory,
    target: "browser", format: "iife", external: ["/fonts/*"], plugins: [tailwindPlugin], define: { "process.env.NODE_ENV": JSON.stringify("production") } });
  if (!build.success) throw new Error(build.logs.map(String).join("\n"));
  const cssPath = join(temporaryDirectory, "user-message-opacity-fixture.css");
  const fontBase = `${pathToFileURL(join(repositoryRoot, "apps/web/public/fonts")).href}/`;
  await writeFile(cssPath, (await readFile(cssPath, "utf8")).replaceAll("/fonts/", fontBase));
  await writeFile(join(temporaryDirectory, "index.html"), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="user-message-opacity-fixture.css"></head><body><div id="root"></div><script src="user-message-opacity-fixture.js"></script></body></html>');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  try {
    const page = await browser.newPage();
    page.on("pageerror", (error) => failures.push(`Browser error: ${error.message}`));
    await page.goto(pathToFileURL(join(temporaryDirectory, "index.html")).href);
    await page.locator('[data-surface="rp"]').waitFor();
    const inspect = async () => page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Missing canvas context");
      const pixel = (element) => { context.clearRect(0, 0, 1, 1); context.fillStyle = getComputedStyle(element).backgroundColor; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data]; };
      return Object.fromEntries([...document.querySelectorAll("[data-surface]")].map((element) => [element.dataset.surface, {
        pixel: pixel(element), css: getComputedStyle(element).backgroundColor, opacity: getComputedStyle(element).opacity,
        contentStyles: [...element.querySelectorAll("[data-content], a, button, [data-attachment]")].map((child) => ({
          opacity: getComputedStyle(child).opacity, color: getComputedStyle(child).color,
        })),
      }]));
    });
    const setOverrides = async (values) => page.evaluate((values) => {
      const root = document.documentElement;
      for (const name of ["--user-message-bg-opacity", "--rp-user-message-bg-opacity", "--sidechat-user-message-bg-opacity", "--coauthor-user-message-bg-opacity"]) root.style.removeProperty(name);
      for (const [name, value] of Object.entries(values)) root.style.setProperty(name, value);
    }, values);
    for (const theme of ["coffee", "milk-coffee", "mystic-night", "mystic-dawn", "light-lava", "dark-lava"]) {
      await page.evaluate((theme) => { document.documentElement.className = theme; }, theme);
      await setOverrides({});
      const original = await inspect();
      for (const surface of ["rp", "coauthor", "sidechat", "other-agent"]) {
        if (original[surface].css !== original.original.css) failures.push(`${theme} ${surface}: default fill ${original[surface].pixel} (${original[surface].css}) differs from ${original.original.pixel} (${original.original.css})`);
      }
      for (const alpha of [0, 0.5, 1]) {
        await setOverrides({ "--user-message-bg-opacity": String(alpha) });
        const actual = await inspect();
        for (const surface of ["rp", "coauthor", "sidechat"]) {
          if (Math.abs(actual[surface].pixel[3] - Math.round(alpha * 255)) > 1) failures.push(`${theme} ${surface}: shared alpha ${alpha} yielded ${actual[surface].pixel[3]}`);
          if (actual[surface].opacity !== original[surface].opacity || JSON.stringify(actual[surface].contentStyles) !== JSON.stringify(original[surface].contentStyles)) failures.push(`${theme} ${surface}: content style changed`);
        }
        if (actual["other-agent"].css !== original["other-agent"].css || actual.assistant.css !== original.assistant.css) failures.push(`${theme}: unrelated fill changed`);
      }
      await setOverrides({ "--user-message-bg-opacity": "0.2", "--rp-user-message-bg-opacity": "0", "--sidechat-user-message-bg-opacity": "0.5", "--coauthor-user-message-bg-opacity": "1" });
      const overrides = await inspect();
      for (const [surface, alpha] of [["rp", 0], ["sidechat", 0.5], ["coauthor", 1]]) {
        if (Math.abs(overrides[surface].pixel[3] - Math.round(alpha * 255)) > 1) failures.push(`${theme} ${surface}: override alpha ${alpha} yielded ${overrides[surface].pixel[3]}`);
      }
      await setOverrides({});
      const reset = await inspect();
      if (reset.rp.css !== original.rp.css) failures.push(`${theme}: reset did not restore original fill`);
    }
  } finally { await browser.close(); }
} finally { await rm(temporaryDirectory, { recursive: true, force: true }); }
if (failures.length) throw new Error(failures.join("\n"));
console.log("User message opacity checks passed.");
