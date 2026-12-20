// design_shots (OpenCode v2 plugin): screenshot a page at phone, tablet and desktop widths and run quick layout
// checks. Screenshots come back as image content the model sees. Used by the designer and design-critic agents.
// Files go to <project>/.design-shots/<label>/ (self-ignored by git).
import { chromium } from "playwright-core"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"

const MAX_HEIGHT = 2400 // taller pages are cut here; the report says so. Kept low: every image is resent with each later model call

// Playwright's browser cache on each system (PLAYWRIGHT_BROWSERS_PATH wins, as in Playwright itself).
function playwrightCache(): string {
  const env = process.env.PLAYWRIGHT_BROWSERS_PATH
  if (env && env !== "0") return env
  if (process.platform === "darwin") return join(homedir(), "Library", "Caches", "ms-playwright")
  if (process.platform === "win32")
    return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "ms-playwright")
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ms-playwright")
}

function findChromium(): string {
  const env = process.env.DESIGN_SHOTS_CHROMIUM
  if (env && existsSync(env)) return env
  const cache = playwrightCache()
  // [folder prefix, path inside it] for macOS (x64, arm64), Linux and Windows builds, headless shell first.
  const candidates: [string, string][] = [
    ["chromium_headless_shell-", "chrome-headless-shell-mac-x64/chrome-headless-shell"],
    ["chromium_headless_shell-", "chrome-headless-shell-mac-arm64/chrome-headless-shell"],
    ["chromium_headless_shell-", "chrome-headless-shell-linux64/chrome-headless-shell"],
    ["chromium_headless_shell-", "chrome-headless-shell-linux-arm64/chrome-headless-shell"],
    ["chromium_headless_shell-", "chrome-headless-shell-win64/chrome-headless-shell.exe"],
    ["chromium-", "chrome-mac/Chromium.app/Contents/MacOS/Chromium"],
    ["chromium-", "chrome-mac-x64/Chromium.app/Contents/MacOS/Chromium"],
    ["chromium-", "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium"],
    ["chromium-", "chrome-linux64/chrome"],
    ["chromium-", "chrome-linux/chrome"],
    ["chromium-", "chrome-win64/chrome.exe"],
    ["chromium-", "chrome-win/chrome.exe"],
  ]
  if (existsSync(cache)) {
    const dirs = readdirSync(cache).sort((a, b) => Number(b.split("-").pop()) - Number(a.split("-").pop()))
    for (const [prefix, rel] of candidates) {
      for (const d of dirs.filter((x) => x.startsWith(prefix))) {
        const p = join(cache, d, rel)
        if (existsSync(p)) return p
      }
    }
  }
  throw new Error(
    "No Chromium found for screenshots. Run once: npx -y playwright@1.65.2 install chromium-headless-shell",
  )
}

function safeLabel(s: string): string {
  return (s || "shots").replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 60) || "shots"
}

type Args = {
  url: string
  project?: string
  label?: string
  widths?: number[]
  colorScheme?: "light" | "dark"
  reducedMotion?: boolean
}

const input = {
  type: "object",
  properties: {
    url: { type: "string", description: "Page to capture, e.g. http://localhost:5173/ or file:///abs/path.html" },
    project: { type: "string", description: "Absolute path of the project folder (screenshots go in <project>/.design-shots). Defaults to the session folder." },
    label: { type: "string", description: "Folder name for this set, e.g. round-1 or critic-1" },
    widths: { type: "array", items: { type: "integer", minimum: 320, maximum: 2560 }, description: "Viewport widths; default [375, 768, 1440]" },
    colorScheme: { type: "string", enum: ["light", "dark"], description: "Emulate light or dark mode" },
    reducedMotion: { type: "boolean", description: "Emulate prefers-reduced-motion: reduce" },
  },
  required: ["url"],
  additionalProperties: false,
} as const

export default {
  id: "eg.design-shots",
  async setup(ctx: any) {
    const sessionDir: string | undefined = ctx?.location?.directory
    await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "design_shots",
        description:
          "Screenshot a web page at phone (375), tablet (768) and desktop (1440) widths and return the images, plus " +
          "automatic checks: sideways scrolling, console errors, failed requests, images without alt text, and tap " +
          "targets smaller than 44px on phone. Use it to look at your own work after every build or fix round. " +
          "Works with http(s) URLs (start the dev server first) and file:// paths.",
        input,
        options: { codemode: false },
        async execute(raw: unknown, context: any) {
          const args = raw as Args
          if (!/^(https?|file):\/\//i.test(args.url)) {
            return { content: "The address must start with http://, https:// or file://." }
          }
          let project = args.project && isAbsolute(args.project) ? args.project : sessionDir
          if (!project && args.url.startsWith("file://")) project = decodeURIComponent(new URL(args.url).pathname).replace(/\/[^/]*$/, "")
          if (!project) return { content: "Give the absolute project folder in `project`." }
    const widths = args.widths?.length ? args.widths : [375, 768, 1440]
          const label = safeLabel(args.label ?? new Date().toISOString().replace(/[:.]/g, "-"))
          const root = join(project, ".design-shots")
          const outDir = join(root, label)
          mkdirSync(outDir, { recursive: true })
          if (!existsSync(join(root, ".gitignore"))) writeFileSync(join(root, ".gitignore"), "*\n")

          const browser = await chromium.launch({ executablePath: findChromium(), headless: true })
          const images: { type: "file"; uri: string; mime: string; name: string }[] = []
          const lines: string[] = [`Screenshots saved in ${outDir}`]
          try {
            for (const width of widths) {
              if (context.signal.aborted) break
              const height = width < 600 ? 812 : width < 1100 ? 1024 : 900
              const page = await browser.newPage({
                viewport: { width, height },
                deviceScaleFactor: 1,
                colorScheme: args.colorScheme ?? "light",
                reducedMotion: args.reducedMotion ? "reduce" : "no-preference",
                isMobile: width < 600,
                hasTouch: width < 600,
              })
              const consoleErrors: string[] = []
              const failed: string[] = []
              page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 200)) })
              page.on("pageerror", (e) => consoleErrors.push(String(e).slice(0, 200)))
              page.on("requestfailed", (r) => failed.push(r.url().slice(0, 150)))
              page.on("response", (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url().slice(0, 150)}`) })

              try {
                await page.goto(args.url, { waitUntil: "networkidle", timeout: 30000 })
              } catch {
                await page.goto(args.url, { waitUntil: "load", timeout: 30000 })
              }
              // Scroll down and back so lazy images and scroll-triggered entrances render before the shot.
              await page.evaluate(async () => {
                const step = Math.max(200, Math.floor(window.innerHeight * 0.8))
                for (let y = 0; y < document.documentElement.scrollHeight; y += step) {
                  window.scrollTo(0, y)
                  await new Promise((r) => setTimeout(r, 120))
                }
                window.scrollTo(0, 0)
              })
              await page.waitForTimeout(800)

              const checks = await page.evaluate((phone: boolean) => {
                const doc = document.documentElement
                const overflow = doc.scrollWidth > window.innerWidth + 1
                const wide: string[] = []
                if (overflow) {
                  for (const el of Array.from(document.body.querySelectorAll("*"))) {
                    const r = el.getBoundingClientRect()
                    if (r.right > window.innerWidth + 1 && r.width > 0) {
                      const id = el.id ? `#${el.id}` : ""
                      const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/)[0]}` : ""
                      wide.push(`${el.tagName.toLowerCase()}${id}${cls}`)
                      if (wide.length >= 5) break
                    }
                  }
                }
                const noAlt = Array.from(document.images).filter((i) => !i.hasAttribute("alt")).length
                let small = 0
                const smallList: string[] = []
                if (phone) {
                  for (const el of Array.from(document.querySelectorAll("a, button, input, select, textarea, [role=button]"))) {
                    const r = el.getBoundingClientRect()
                    if (r.width === 0 || r.height === 0) continue
                    if (r.width < 44 || r.height < 44) {
                      small++
                      if (smallList.length < 5) smallList.push(((el as HTMLElement).innerText || el.getAttribute("aria-label") || el.tagName).trim().slice(0, 30))
                    }
                  }
                }
                const noViewport = !document.querySelector("meta[name=viewport]")
                return { overflow, wide, noAlt, small, smallList, noViewport, height: doc.scrollHeight, title: document.title }
              }, width < 600)

              const clipH = Math.min(checks.height, MAX_HEIGHT)
              const buf = await page.screenshot({ type: "jpeg", quality: 70, fullPage: true, clip: { x: 0, y: 0, width, height: clipH } })
              const file = join(outDir, `${width}.jpg`)
              writeFileSync(file, buf)
              images.push({ type: "file", uri: `data:image/jpeg;base64,${buf.toString("base64")}`, mime: "image/jpeg", name: `${label}-${width}.jpg` })

              const notes: string[] = []
              if (checks.noViewport && width < 600) notes.push("no <meta name=viewport> tag: phones show a zoomed-out desktop page")
              if (checks.overflow) notes.push(`scrolls sideways (wider than ${width}px: ${checks.wide.join(", ") || "unknown"})`)
              if (checks.small) notes.push(`${checks.small} tap targets under 44px (${checks.smallList.join(" | ")})`)
              if (checks.noAlt) notes.push(`${checks.noAlt} images without alt`)
              if (consoleErrors.length) notes.push(`console errors: ${consoleErrors.slice(0, 3).join(" | ")}`)
              if (failed.length) notes.push(`failed requests: ${failed.slice(0, 3).join(" | ")}`)
              if (checks.height > MAX_HEIGHT) notes.push(`page is ${checks.height}px tall; image cut at ${MAX_HEIGHT}px`)
              lines.push(`${width}px (${file}): ${notes.length ? notes.join("; ") : "no automatic problems found"}`)
              await page.close()
            }
          } finally {
            await browser.close()
          }
          lines.push("Automatic checks cover only the basics. Judge hierarchy, spacing, type, colour and contrast from the images.")
          return { content: [{ type: "text", text: lines.join("\n") }, ...images], metadata: { title: `design shots: ${label}` } }
        },
      })
    })
  },
}
