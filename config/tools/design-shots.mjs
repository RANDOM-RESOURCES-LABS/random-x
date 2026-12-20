#!/usr/bin/env node
// design_shots for RANDOM's built-in engine: screenshot a page at several widths and run quick layout checks.
// Usage: node design-shots.mjs '<json args>'   (url, project, label?, widths?, color_scheme?, reduced_motion?)
// Prints one JSON line: { text, images: [dataUrl...] } or { error }.
// Needs playwright-core in $RANDOM_RUNTIME/node_modules (the engine installs it on first use) and Playwright's
// Chromium (headless shell) in the usual browser cache.

import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_HEIGHT = 2400;

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function playwrightCache() {
  const env = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (env && env !== "0") return env;
  if (process.platform === "darwin") return join(homedir(), "Library", "Caches", "ms-playwright");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "ms-playwright");
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ms-playwright");
}

function findChromium() {
  const env = process.env.DESIGN_SHOTS_CHROMIUM;
  if (env && existsSync(env)) return env;
  const cache = playwrightCache();
  const candidates = [
    ["chromium_headless_shell-", "chrome-headless-shell-mac-arm64/chrome-headless-shell"],
    ["chromium_headless_shell-", "chrome-headless-shell-mac-x64/chrome-headless-shell"],
    ["chromium_headless_shell-", "chrome-headless-shell-linux64/chrome-headless-shell"],
    ["chromium_headless_shell-", "chrome-headless-shell-linux-arm64/chrome-headless-shell"],
    ["chromium_headless_shell-", "chrome-headless-shell-win64/chrome-headless-shell.exe"],
    ["chromium-", "chrome-mac/Chromium.app/Contents/MacOS/Chromium"],
    ["chromium-", "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium"],
    ["chromium-", "chrome-mac-x64/Chromium.app/Contents/MacOS/Chromium"],
    ["chromium-", "chrome-linux64/chrome"],
    ["chromium-", "chrome-linux/chrome"],
    ["chromium-", "chrome-win64/chrome.exe"],
  ];
  if (existsSync(cache)) {
    const dirs = readdirSync(cache).sort((a, b) => Number(b.split("-").pop()) - Number(a.split("-").pop()));
    for (const [prefix, rel] of candidates) {
      for (const d of dirs.filter((x) => x.startsWith(prefix))) {
        const p = join(cache, d, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  throw new Error("No Chromium found for screenshots. Run once: npx -y playwright@1.65.2 install chromium-headless-shell");
}

const safeLabel = (s) => (s || "shots").replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 60) || "shots";

async function main() {
  const args = JSON.parse(process.argv[2] || "{}");
  if (!/^(https?|file):\/\//i.test(args.url || "")) return out({ error: "The address must start with http://, https:// or file://." });
  if (!args.project) return out({ error: "No project folder." });
  const runtime = process.env.RANDOM_RUNTIME;
  if (!runtime) return out({ error: "RANDOM_RUNTIME is not set." });
  const { chromium } = createRequire(join(runtime, "package.json"))("playwright-core");
  const widths = Array.isArray(args.widths) && args.widths.length ? args.widths : [375, 768, 1440];
  const label = safeLabel(args.label || new Date().toISOString().replace(/[:.]/g, "-"));
  const root = join(args.project, ".design-shots");
  const outDir = join(root, label);
  mkdirSync(outDir, { recursive: true });
  if (!existsSync(join(root, ".gitignore"))) writeFileSync(join(root, ".gitignore"), "*\n");

  const browser = await chromium.launch({ executablePath: findChromium(), headless: true });
  const images = [];
  const lines = [`Screenshots saved in ${outDir}`];
  try {
    for (const width of widths) {
      const height = width < 600 ? 812 : width < 1100 ? 1024 : 900;
      const page = await browser.newPage({
        viewport: { width, height },
        deviceScaleFactor: 1,
        colorScheme: args.color_scheme === "dark" ? "dark" : "light",
        reducedMotion: args.reduced_motion ? "reduce" : "no-preference",
        isMobile: width < 600,
        hasTouch: width < 600,
      });
      const consoleErrors = [];
      const failed = [];
      page.on("console", (m) => {
        if (m.type() === "error") consoleErrors.push(m.text().slice(0, 200));
      });
      page.on("pageerror", (e) => consoleErrors.push(String(e).slice(0, 200)));
      page.on("requestfailed", (r) => failed.push(r.url().slice(0, 150)));
      page.on("response", (r) => {
        if (r.status() >= 400) failed.push(`${r.status()} ${r.url().slice(0, 150)}`);
      });
      try {
        await page.goto(args.url, { waitUntil: "networkidle", timeout: 30000 });
      } catch {
        await page.goto(args.url, { waitUntil: "load", timeout: 30000 });
      }
      await page.evaluate(async () => {
        const step = Math.max(200, Math.floor(window.innerHeight * 0.8));
        for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
          window.scrollTo(0, y);
          await new Promise((r) => setTimeout(r, 120));
        }
        window.scrollTo(0, 0);
      });
      await page.waitForTimeout(800);
      const checks = await page.evaluate((phone) => {
        const doc = document.documentElement;
        const overflow = doc.scrollWidth > window.innerWidth + 1;
        const wide = [];
        if (overflow) {
          for (const el of Array.from(document.body.querySelectorAll("*"))) {
            const r = el.getBoundingClientRect();
            if (r.right > window.innerWidth + 1 && r.width > 0) {
              const id = el.id ? `#${el.id}` : "";
              const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/)[0]}` : "";
              wide.push(`${el.tagName.toLowerCase()}${id}${cls}`);
              if (wide.length >= 5) break;
            }
          }
        }
        const noAlt = Array.from(document.images).filter((i) => !i.hasAttribute("alt")).length;
        let small = 0;
        const smallList = [];
        if (phone) {
          for (const el of Array.from(document.querySelectorAll("a, button, input, select, textarea, [role=button]"))) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.width < 44 || r.height < 44) {
              small++;
              if (smallList.length < 5) smallList.push((el.innerText || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 30));
            }
          }
        }
        const noViewport = !document.querySelector("meta[name=viewport]");
        return { overflow, wide, noAlt, small, smallList, noViewport, height: doc.scrollHeight };
      }, width < 600);
      const clipH = Math.min(checks.height, MAX_HEIGHT);
      const buf = await page.screenshot({ type: "jpeg", quality: 70, fullPage: true, clip: { x: 0, y: 0, width, height: clipH } });
      const file = join(outDir, `${width}.jpg`);
      writeFileSync(file, buf);
      images.push(`data:image/jpeg;base64,${buf.toString("base64")}`);
      const notes = [];
      if (checks.noViewport && width < 600) notes.push("no <meta name=viewport> tag: phones show a zoomed-out desktop page");
      if (checks.overflow) notes.push(`scrolls sideways (wider than ${width}px: ${checks.wide.join(", ") || "unknown"})`);
      if (checks.small) notes.push(`${checks.small} tap targets under 44px (${checks.smallList.join(" | ")})`);
      if (checks.noAlt) notes.push(`${checks.noAlt} images without alt`);
      if (consoleErrors.length) notes.push(`console errors: ${consoleErrors.slice(0, 3).join(" | ")}`);
      if (failed.length) notes.push(`failed requests: ${failed.slice(0, 3).join(" | ")}`);
      if (checks.height > MAX_HEIGHT) notes.push(`page is ${checks.height}px tall; image cut at ${MAX_HEIGHT}px`);
      lines.push(`${width}px (${file}): ${notes.length ? notes.join("; ") : "no automatic problems found"}`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
  lines.push("Automatic checks cover only the basics. Judge hierarchy, spacing, type, colour and contrast from the images.");
  out({ text: lines.join("\n"), images });
}

main().catch((e) => out({ error: e instanceof Error ? e.message : String(e) }));
