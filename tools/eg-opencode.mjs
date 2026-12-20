#!/usr/bin/env node
// OpenCode setup installer & checker for macOS, Windows and Linux.
//   install  pull this repo (if clean), install the OpenCode CLI if missing, copy the setup into OpenCode's
//            config folder (backing up what it replaces), merge optional ~/.random/opencode-private.json,
//            build the plugins, then run `check`.
//   check    prove the setup loads: config, agents, skills, plugins, MCP servers, keys, instructions (+ a live model call
//            with --live).
//   capture  copy live public edits from the config folder back into this repo (private overrides stay excluded).
//   set-key  store a key from the clipboard (never printed), then test it.
//   upstream (CI) compare the newest OpenCode release with the tested version and report tracked issues.
// Node is used (not Python) because OpenCode's plugins and MCP servers already need Node on every machine.

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  statSync, writeFileSync,
} from "node:fs"
import os from "node:os"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { cliOwner } from "./cli-owner.mjs"
import { buildModels, CACHE_FILE, discover, keyFileOf, OVERRIDES_FILE, referencedModels } from "./models.mjs"

const REPO = dirname(dirname(fileURLToPath(import.meta.url)))
const IS_WIN = process.platform === "win32"
const HOME = os.homedir()
const HOME_FWD = HOME.split(sep).join("/")
const PIN = readFileSync(join(REPO, "OPENCODE_VERSION"), "utf8").trim()
const LIVE_MODEL = "opencode/deepseek-v4.1-flash-free" // OpenCode's free model: needs no key, so CI can use it

// Default local OpenAI-compatible endpoints. Per-machine LAN / VPN endpoints live in ~/.random/opencode-private.json.
const DEFAULT_ENDPOINTS = {
  cloud: ["http://127.0.0.1:4000/v1"],
  local: ["http://127.0.0.1:8080/v1"],
}

// Keys: where each lives and how to test it. Values are never printed.
const DEFAULT_KEYS = {
  gateway: { file: "~/.config/opencode/gateway.key", what: "Model gateway API key", test: "cloud" },
  "local-model": { file: "~/.config/opencode/local-model.key", what: "Local model server key", test: "local" },
  deepseek: { file: "~/.config/opencode/deepseek.key", what: "DeepSeek API key", test: "deepseek" },
  github: { env: "GITHUB_PAT", what: "GitHub token for the GitHub connector", test: "github" },
}

const PRIVATE_SETUP_FILE = process.env.RANDOM_PRIVATE_SETUP || join(HOME, ".random", "opencode-private.json")
const PRIVATE_CONFIG_DIR = process.env.RANDOM_PRIVATE_CONFIG || join(HOME, ".random", "private-config")

function privateSetup() {
  return existsSync(PRIVATE_SETUP_FILE) ? JSON.parse(readFileSync(PRIVATE_SETUP_FILE, "utf8")) : {}
}

function endpointsFor(kind) {
  const priv = privateSetup()
  return Array.isArray(priv.endpoints?.[kind]) && priv.endpoints[kind].length ? priv.endpoints[kind] : DEFAULT_ENDPOINTS[kind]
}

function keysTable() {
  return { ...DEFAULT_KEYS, ...(privateSetup().keys || {}) }
}

function mergedTemplate() {
  const tpl = JSON.parse(readFileSync(join(REPO, "config", "opencode.json"), "utf8"))
  const priv = privateSetup()
  if (priv.model) tpl.model = priv.model
  if (priv.providers && typeof priv.providers === "object") {
    tpl.providers = { ...(tpl.providers || {}), ...priv.providers }
  }
  if (Array.isArray(priv.policies)) {
    const cur = tpl.policies || []
    for (const pol of priv.policies) {
      if (!cur.some((p) => p.action === pol.action && p.resource === pol.resource)) cur.push(pol)
    }
    tpl.policies = cur
  }
  if (Array.isArray(priv.instructions)) {
    const cur = tpl.instructions || []
    tpl.instructions = [...new Set([...priv.instructions, ...cur])]
  }
  if (priv.agents && typeof priv.agents === "object") {
    tpl.agents = tpl.agents || {}
    for (const [id, patch] of Object.entries(priv.agents)) {
      tpl.agents[id] = { ...(tpl.agents[id] || {}), ...patch }
    }
  }
  return tpl
}

// ---------- small helpers ----------

const out = (s = "") => process.stdout.write(s + "\n")
const expand = (p) => (p.startsWith("~/") ? join(HOME, p.slice(2)) : p)
const sha = (buf) => createHash("sha256").update(buf).digest("hex")
const readJson = (p, fallback) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : fallback)
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)

function quoteWin(a) {
  return /[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a
}

// Run a command. Windows needs a shell for npm/npx/opencode shims; arguments are quoted for cmd.exe.
function run(cmd, args = [], opts = {}) {
  const o = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts }
  const r = IS_WIN
    ? spawnSync([cmd, ...args].map(quoteWin).join(" "), { ...o, shell: true })
    : spawnSync(cmd, args, o)
  return { code: r.status ?? (r.error ? 127 : 1), stdout: r.stdout || "", stderr: r.stderr || "", error: r.error }
}

function must(cmd, args, opts = {}) {
  const r = run(cmd, args, { stdio: "inherit", ...opts })
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (exit ${r.code})`)
}

function parseVersion(s) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(s || "")
  return m ? m.slice(1, 4).map(Number) : null
}
function cmpVersion(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

function walk(dir, skip = new Set(["node_modules", ".DS_Store", "dist"])) {
  const files = []
  if (!existsSync(dir)) return files
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) files.push(...walk(p, skip))
    else files.push(p)
  }
  return files
}

function writeAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.eg-tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, path)
}

async function reachable(url, ms = 2500) {
  try {
    const ctl = AbortSignal.timeout(ms)
    await fetch(url, { signal: ctl })
    return true // any HTTP answer (even 401) means the service is there
  } catch {
    return false
  }
}

function parseArgs(argv) {
  const opts = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith("--")) opts._.push(a)
    else if (["--proxy-url", "--local-url", "--version", "--notes-file", "--json-file"].includes(a)) opts[a.slice(2)] = argv[++i]
    else opts[a.slice(2)] = true
  }
  return opts
}

// ---------- OpenCode itself ----------

function opencodeVersion() {
  const r = run("opencode", ["--version"])
  return r.code === 0 ? parseVersion(r.stdout + r.stderr) : null
}

function opencodeConfigDir() {
  const r = run("opencode", ["debug", "paths"])
  const m = /^config\s+(.+)$/m.exec(r.stdout)
  return m ? m[1].trim() : join(HOME, ".config", "opencode")
}

function opencodeRealPath() {
  const r = IS_WIN ? run("where", ["opencode"]) : run("sh", ["-c", "command -v opencode"])
  const first = r.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean)
  if (!first) return ""
  try {
    return realpathSync(first)
  } catch {
    return first
  }
}

function upgradeCli(have) {
  if (cliOwner(opencodeRealPath()) !== "desktop-app") {
    out(`OpenCode ${have.join(".")} is older than the tested ${PIN}: upgrading.`)
    must("opencode", ["upgrade", PIN])
    return
  }
  const cask = process.platform === "darwin" && run("brew", ["list", "--cask", "opencode-desktop"]).code === 0
  if (cask) {
    out(`OpenCode ${have.join(".")} (the desktop app's command) is older than the tested ${PIN}: updating the app with Homebrew.`)
    must("brew", ["upgrade", "--cask", "opencode-desktop"])
    return
  }
  out(`! OpenCode ${have.join(".")} comes with the OpenCode desktop app and is older than the tested ${PIN}.`)
  out("  Update the app (its menu: Check for Updates), then run this again.")
}

function ensureCli(opts) {
  const want = parseVersion(PIN)
  let have = opencodeVersion()
  if (!have) {
    if (opts["no-cli"]) throw new Error("OpenCode is not installed (and --no-cli was given).")
    out(`OpenCode is not installed: installing the tested version ${PIN} with npm.`)
    must("npm", ["install", "-g", `@opencode/cli@${PIN}`])
    have = opencodeVersion()
    if (!have) throw new Error("OpenCode still does not run after installing. Open a new terminal and run this again.")
  }
  const c = cmpVersion(have, want)
  if (c < 0) {
    if (opts["no-cli"]) out(`! OpenCode ${have.join(".")} is older than the tested ${PIN}. Update OpenCode.`)
    else {
      upgradeCli(have)
      have = opencodeVersion()
    }
  } else if (c > 0) {
    out(`Note: OpenCode ${have.join(".")} is newer than the tested ${PIN}; the daily upgrade check tests new releases.`)
  }
  return have
}

// ---------- rendering the config for this machine ----------

function renderJson(text, vars) {
  const fill = (s) =>
    s.replaceAll("@@CLOUD_URL@@", vars.cloud).replaceAll("@@LOCAL_URL@@", vars.local)
      .replaceAll("@@EG_CLOUD_URL@@", vars.cloud).replaceAll("@@EG_LOCAL_URL@@", vars.local)
      .replaceAll("@@HOME@@", HOME_FWD)
  const walkJ = (x) =>
    Array.isArray(x) ? x.map(walkJ)
      : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, walkJ(v)]))
        : typeof x === "string" ? fill(x) : x
  const cfg = walkJ(JSON.parse(text))
  // Auto-detected providers get the models found on their server (tools/models.mjs).
  for (const [p, models] of Object.entries(vars.models || {})) if (cfg.providers?.[p]) cfg.providers[p].models = models
  return JSON.stringify(cfg, null, 2) + "\n"
}

function unrenderJson(text, vars) {
  const fill = (s) =>
    s === vars.cloud ? "@@CLOUD_URL@@" : s === vars.local ? "@@LOCAL_URL@@" : s.replaceAll(HOME_FWD, "@@HOME@@")
  const walkJ = (x) =>
    Array.isArray(x) ? x.map(walkJ)
      : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, walkJ(v)]))
        : typeof x === "string" ? fill(x) : x
  const cfg = walkJ(JSON.parse(text))
  const priv = privateSetup()
  for (const p of Object.keys(priv.providers || {})) if (cfg.providers?.[p]) delete cfg.providers[p]
  if (Array.isArray(priv.policies) && Array.isArray(cfg.policies)) {
    cfg.policies = cfg.policies.filter((cp) => !priv.policies.some((pp) => pp.action === cp.action && pp.resource === cp.resource))
  }
  if (Array.isArray(priv.instructions) && Array.isArray(cfg.instructions)) {
    cfg.instructions = cfg.instructions.filter((i) => !priv.instructions.includes(i))
  }
  if (priv.model && cfg.model === priv.model) {
    const baseTpl = JSON.parse(readFileSync(join(REPO, "config", "opencode.json"), "utf8"))
    cfg.model = baseTpl.model
  }
  if (priv.agents && cfg.agents) {
    const baseTpl = JSON.parse(readFileSync(join(REPO, "config", "opencode.json"), "utf8"))
    for (const id of Object.keys(priv.agents)) {
      if (baseTpl.agents?.[id]) cfg.agents[id] = baseTpl.agents[id]
      else delete cfg.agents[id]
    }
  }
  // Auto-detected models are not part of the template: names and limits live in models/overrides.json.
  for (const p of Object.keys(modelOverrides())) if (cfg.providers?.[p]) delete cfg.providers[p].models
  return JSON.stringify(cfg, null, 2) + "\n"
}

function render(rel, buf, vars) {
  if (rel === "opencode.json") return Buffer.from(renderJson(vars.templateText || buf.toString("utf8"), vars))
  if (rel.endsWith(".md") && buf.includes("@@HOME@@")) return Buffer.from(buf.toString("utf8").replaceAll("@@HOME@@", HOME_FWD))
  return buf
}

async function pickEndpoint(kind, flag, saved) {
  if (flag) return flag
  const list = endpointsFor(kind)
  for (const url of list) {
    const base = url.replace(/\/v1$/, "")
    if (await reachable(kind === "cloud" ? `${base}/health/liveliness` : `${base}/health`)) return url
  }
  if (saved) return saved
  return process.platform === "darwin" ? list[0] : list[list.length - 1]
}

// ---------- models (auto-detected for OpenAI-compatible providers) ----------

function modelOverrides() {
  const pub = readJson(join(REPO, OVERRIDES_FILE), {})
  const priv = privateSetup().modelOverrides || {}
  const all = { ...pub, ...priv }
  return Object.fromEntries(Object.entries(all).filter(([k, v]) => !k.startsWith("$") && v && typeof v === "object"))
}

// For each auto-detected provider: ask its server, else use the last list that worked, else the overrides.
async function resolveModels(cfgDir, vars, tpl) {
  const overrides = modelOverrides()
  const cacheFile = join(cfgDir, CACHE_FILE)
  const cache = readJson(cacheFile, {})
  const installed = readJson(join(cfgDir, "opencode.json"), {})
  const result = {}
  for (const [p, ov] of Object.entries(overrides)) {
    const prov = tpl.providers?.[p]
    if (!prov) continue
    const url = String(prov.settings?.baseURL ?? "")
      .replaceAll("@@CLOUD_URL@@", vars.cloud).replaceAll("@@LOCAL_URL@@", vars.local)
      .replaceAll("@@EG_CLOUD_URL@@", vars.cloud).replaceAll("@@EG_LOCAL_URL@@", vars.local)
    const keyFile = keyFileOf(prov)
    let found = null, source, reason = ""
    try {
      found = await discover(url, keyFile ? expand(keyFile) : null)
      source = "server"
      cache[p] = { ids: found.ids, info: found.info, fetched: new Date().toISOString() }
    } catch (e) {
      reason = e.message
      if (cache[p]?.ids) {
        found = cache[p]
        source = `last list from ${cache[p].fetched.slice(0, 10)}`
      } else source = "overrides only"
    }
    const previous = Object.keys(installed.providers?.[p]?.models || {})
    const built = buildModels({ served: found?.ids ?? null, info: found?.info ?? {}, overrides: ov, previous })
    result[p] = { ...built, source, reason, url }
  }
  writeAtomic(cacheFile, JSON.stringify(cache, null, 2) + "\n")
  return result
}

function sayModels(resolved) {
  for (const [p, r] of Object.entries(resolved)) {
    const n = Object.keys(r.models).length
    const why = r.reason ? ` (server ${r.url}: ${r.reason})` : ""
    out(`Models for ${p}: ${n} from ${r.source}${why}.`)
    if (r.added.length) out(`  new: ${r.added.join(", ")}`)
    if (r.gone.length) out(`  no longer offered: ${r.gone.join(", ")}`)
  }
}

// ---------- install ----------

function gitPull() {
  if (!existsSync(join(REPO, ".git"))) return
  const st = run("git", ["-C", REPO, "status", "--porcelain"])
  if (st.stdout.trim()) {
    out("This copy has local changes: not pulling (commit or discard them to get updates).")
    return
  }
  const up = run("git", ["-C", REPO, "rev-parse", "--abbrev-ref", "@{u}"])
  if (up.code !== 0) return
  const r = run("git", ["-C", REPO, "pull", "--ff-only", "--quiet"])
  out(r.code === 0 ? "Pulled the latest setup." : `! Could not pull the latest setup: ${r.stderr.trim()}`)
}

function copyTree(srcRoot, dstRoot, vars, managedPrev, backupDir, managedNext, label) {
  let changed = 0
  for (const src of walk(srcRoot)) {
    const rel = relative(srcRoot, src).split(sep).join("/")
    const dst = join(dstRoot, rel)
    const data = render(rel, readFileSync(src), vars)
    const key = `${label}:${rel}`
    managedNext[key] = sha(data)
    if (existsSync(dst)) {
      const cur = readFileSync(dst)
      if (cur.equals(data)) continue
      const bk = join(backupDir, label, rel)
      mkdirSync(dirname(bk), { recursive: true })
      copyFileSync(dst, bk)
    }
    writeAtomic(dst, data)
    changed++
  }
  // Files this setup installed before but no longer ships: moved into the backup, never deleted.
  for (const key of Object.keys(managedPrev)) {
    if (!key.startsWith(`${label}:`) || key in managedNext) continue
    const rel = key.slice(label.length + 1)
    const dst = join(dstRoot, rel)
    if (!existsSync(dst)) continue
    const bk = join(backupDir, label, rel)
    mkdirSync(dirname(bk), { recursive: true })
    renameSync(dst, bk)
    changed++
  }
  return changed
}

function installRules(backupDir, managedPrev, managedNext) {
  const repoRulesDir = join(REPO, "rules", "rules")
  if (!existsSync(repoRulesDir)) return
  const claude = join(HOME, ".claude")
  const rulesDir = join(claude, "rules")
  const marker = join(rulesDir, ".eg-opencode-managed")
  const owned = existsSync(marker) || !existsSync(rulesDir)
  if (!owned) return
  const n = copyTree(repoRulesDir, rulesDir, {}, managedPrev, backupDir, managedNext, "rules")
  writeFileSync(marker, "This folder is installed and updated by random-x.\n")
  const claudeMd = join(claude, "CLAUDE.md")
  const mdKey = "claude:CLAUDE.md"
  const srcFile = join(REPO, "rules", "CLAUDE.md")
  if (existsSync(srcFile)) {
    const src = readFileSync(srcFile)
    if (!existsSync(claudeMd) || mdKey in managedPrev) {
      if (existsSync(claudeMd) && !readFileSync(claudeMd).equals(src)) {
        mkdirSync(join(backupDir, "claude"), { recursive: true })
        copyFileSync(claudeMd, join(backupDir, "claude", "CLAUDE.md"))
      }
      writeAtomic(claudeMd, src)
      managedNext[mdKey] = sha(src)
    }
  }
  if (n) out(`Rules: ${n} file(s) updated in ${rulesDir}.`)
}

function installPluginDeps(cfgDir) {
  for (const name of readdirSync(join(REPO, "config", "plugins"))) {
    const dir = join(cfgDir, "plugins", name)
    if (!existsSync(join(dir, "package-lock.json"))) continue
    const lockSha = sha(readFileSync(join(dir, "package-lock.json")))
    const stampFile = join(dir, "node_modules", ".eg-lock")
    if (existsSync(stampFile) && readFileSync(stampFile, "utf8").trim() === lockSha) continue
    out(`Installing packages for the ${name} plugin...`)
    must("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: dir })
    writeFileSync(stampFile, lockSha + "\n")
  }
}

function installBrowser() {
  const lock = readJson(join(REPO, "config", "plugins", "design-shots", "package-lock.json"), {})
  const v = lock?.packages?.["node_modules/playwright-core"]?.version
  if (!v) return
  out("Making sure the screenshot browser is installed (first time downloads about 100 MB)...")
  const r = run("npx", ["-y", `playwright@${v}`, "install", "chromium-headless-shell"], { stdio: "inherit" })
  if (r.code !== 0) out("! The screenshot browser did not install; design_shots will say how to install it.")
}

async function install(opts) {
  if (!opts["no-pull"]) gitPull()
  ensureCli(opts)
  const cfgDir = opencodeConfigDir()
  const machineFile = join(cfgDir, "eg-machine.json")
  const managedFile = join(cfgDir, "eg-managed.json")
  const machine = readJson(machineFile, {})
  const vars = {
    cloud: await pickEndpoint("cloud", opts["proxy-url"], machine.cloud),
    local: await pickEndpoint("local", opts["local-url"], machine.local),
  }
  const tpl = mergedTemplate()
  const resolved = await resolveModels(cfgDir, vars, tpl)
  const managedPrev = readJson(managedFile, {})
  const managedNext = {}
  const backupDir = join(cfgDir, "eg-backups", stamp())

  const models = Object.fromEntries(Object.entries(resolved).map(([p, r]) => [p, r.models]))
  const templateText = JSON.stringify(tpl, null, 2)
  let n = copyTree(join(REPO, "config"), cfgDir, { ...vars, models, templateText }, managedPrev, backupDir, managedNext, "config")
  if (existsSync(PRIVATE_CONFIG_DIR)) {
    n += copyTree(PRIVATE_CONFIG_DIR, cfgDir, { ...vars, models }, managedPrev, backupDir, managedNext, "private-config")
  }
  installRules(backupDir, managedPrev, managedNext)
  if (installGateway(backupDir)) out(`Network gateway rules updated from gateway/gateway.json (${GATEWAY_LIVE}).`)
  installPluginDeps(cfgDir)
  if (!opts["no-browsers"]) installBrowser()

  const keys = keysTable()
  for (const k of Object.values(keys)) {
    if (!k.file) continue
    const p = expand(k.file)
    if (existsSync(p) && !IS_WIN) chmodSync(p, 0o600)
  }
  writeAtomic(machineFile, JSON.stringify({ ...machine, ...vars, repo: REPO, installed: PIN }, null, 2) + "\n")
  writeAtomic(managedFile, JSON.stringify(managedNext, null, 2) + "\n")
  const appPkgVer = JSON.parse(readFileSync(join(REPO, "app", "package.json"), "utf8")).version || "0.2.0"
  const gitRev = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO, encoding: "utf8" })
  const setupVersion = gitRev.status === 0 && gitRev.stdout.trim() ? `${appPkgVer}+${gitRev.stdout.trim()}` : appPkgVer
  writeAtomic(
    join(cfgDir, ".random-setup.json"),
    JSON.stringify({ version: setupVersion, appVersion: appPkgVer, at: Date.now() }, null, 2) + "\n",
  )
  out(`Setup installed in ${cfgDir} (${n} file(s) changed${existsSync(backupDir) ? `; replaced files saved in ${backupDir}` : ""}).`)
  out(`Model endpoints: gateway ${vars.cloud}, local ${vars.local} (change with --proxy-url / --local-url).`)
  sayModels(resolved)
  out("")
  return check({ ...opts, quiet: false })
}

// ---------- check ----------

function apiList(op) {
  const r = run("opencode", ["api", op, "--param", `directory=${HOME_FWD}`])
  if (r.code !== 0) return null
  try {
    return JSON.parse(r.stdout).data
  } catch {
    return null
  }
}

function frontmatterName(file) {
  const m = /^---[\s\S]*?^name:\s*["']?([^"'\n]+)["']?\s*$/m.exec(readFileSync(file, "utf8"))
  return m ? m[1].trim() : null
}

async function check(opts) {
  const results = []
  const add = (level, what, detail = "") => results.push({ level, what, detail })
  const tpl = mergedTemplate()

  const have = opencodeVersion()
  if (!have) add("FAIL", "OpenCode runs", "opencode is not on PATH")
  else add(cmpVersion(have, parseVersion(PIN)) === 0 ? "PASS" : "WARN", "OpenCode version", `${have.join(".")} (tested ${PIN})`)
  if (!have) return report(results, opts)

  // Config: every provider, agent and MCP server we ship must survive OpenCode's own parsing (a malformed entry
  // is dropped with only a log line, which is how 9 MCP servers went missing before).
  const cfgDir = opencodeConfigDir()
  const dc = run("opencode", ["debug", "config"], { cwd: HOME })
  let resolved = null
  const norm = (p) => (IS_WIN ? p.replaceAll("\\", "/").toLowerCase() : p)
  try {
    resolved = JSON.parse(dc.stdout).find((d) => norm(d.path || "") === norm(join(cfgDir, "opencode.json")))?.info
  } catch { /* reported below */ }
  if (!resolved) add("FAIL", "Config loads", `OpenCode did not report ${join(cfgDir, "opencode.json")}`)
  else {
    const miss = (want, got) => Object.keys(want || {}).filter((k) => !(k in (got || {})))
    const lost = [
      ...miss(tpl.providers, resolved.providers).map((k) => `provider ${k}`),
      ...miss(tpl.agents, resolved.agents).map((k) => `agent ${k}`),
      ...miss(tpl.mcp?.servers, resolved.mcp?.servers).map((k) => `MCP ${k}`),
    ]
    add(lost.length ? "FAIL" : "PASS", "Config loads", lost.length ? `dropped by OpenCode: ${lost.join(", ")}` : "every provider, agent and MCP server kept")
  }

  // Agents from config/agents/*.md plus the ones configured in opencode.json.
  const da = run("opencode", ["debug", "agents"], { cwd: HOME })
  let agentIds = []
  try { agentIds = JSON.parse(da.stdout).map((a) => a.id) } catch { /* below */ }
  const wantAgents = [
    ...readdirSync(join(REPO, "config", "agents")).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)),
    ...Object.keys(tpl.agents || {}),
  ]
  const missingAgents = wantAgents.filter((a) => !agentIds.includes(a))
  add(missingAgents.length ? "FAIL" : "PASS", "Agents", missingAgents.length ? `missing: ${missingAgents.join(", ")}` : `${wantAgents.length} present`)

  // Typed JSON role contracts in config/contracts/roles.json.
  const contractsPath = join(REPO, "config", "contracts", "roles.json")
  if (existsSync(contractsPath)) {
    try {
      const reg = JSON.parse(readFileSync(contractsPath, "utf8"))
      const badRoles = (reg.roles || []).filter(
        (r) => !r || typeof r.id !== "string" || !Array.isArray(r.allowedTools) || !Array.isArray(r.permissions) || !Array.isArray(r.tokenScopes),
      )
      add(
        badRoles.length ? "FAIL" : "PASS",
        "Role contracts",
        badRoles.length ? `${badRoles.length} invalid contract(s)` : `${(reg.roles || []).length} typed contracts valid`,
      )
    } catch (e) {
      add("FAIL", "Role contracts", `invalid JSON: ${e.message}`)
    }
  }

  // Skills and plugins as the running server sees them (it reloads config on change, so give it a moment).
  const wantSkills = readdirSync(join(REPO, "config", "skills"))
    .map((d) => join(REPO, "config", "skills", d, "SKILL.md")).filter(existsSync).map(frontmatterName).filter(Boolean)
  const wantPlugins = readdirSync(join(REPO, "config", "plugins"))
  let skills = null, plugins = null, missingSkills = wantSkills, badPlugins = wantPlugins
  for (let i = 0; i < 10; i++) {
    skills = apiList("skill.list")
    plugins = apiList("plugin.list")
    const ids = new Set((skills || []).map((s) => s.id || s.name))
    missingSkills = wantSkills.filter((s) => !ids.has(s))
    badPlugins = wantPlugins.filter((name) => !(plugins || []).some((p) =>
      (p.source?.path || "").replaceAll("\\", "/").endsWith(`/plugins/${name}`) && p.state?.status === "active"))
    if (!missingSkills.length && !badPlugins.length) break
    await new Promise((r) => setTimeout(r, 3000))
  }
  add(missingSkills.length ? "FAIL" : "PASS", "Skills", missingSkills.length ? `missing: ${missingSkills.join(", ")}` : `${wantSkills.length} loaded`)
  add(badPlugins.length ? "FAIL" : "PASS", "Plugins", badPlugins.length ? `not active: ${badPlugins.join(", ")}` : `${wantPlugins.join(", ")} active`)

  // MCP servers: sign-in needed is normal; "failed" means a wrong address or command.
  // Local servers start with npx/uvx (first start downloads them): wait while any is still pending, up to 4 minutes.
  const enabled = Object.entries(tpl.mcp?.servers || {}).filter(([, s]) => !s.disabled).map(([n]) => n)
  let lines = []
  for (let i = 0; i < 16; i++) {
    const ml = run("opencode", ["mcp", "list"], { cwd: HOME, timeout: 240000 })
    lines = (ml.stdout + ml.stderr).split("\n")
    const listed = lines.map((l) => l.replace(/^\s*\S+\s*/, "").split(/\s+/)[0])
    if (!lines.some((l) => /^\s*○.*\bpending\b/.test(l)) && enabled.every((n) => listed.includes(n))) break
    await new Promise((r) => setTimeout(r, 15000))
  }
  const listedNow = lines.map((l) => l.replace(/^\s*\S+\s*/, "").split(/\s+/)[0])
  const notStarted = [
    ...lines.filter((l) => /^\s*○.*\bpending\b/.test(l)).map((l) => l.replace(/^\s*○\s*/, "").split(/\s+/)[0]),
    ...enabled.filter((n) => !listedNow.includes(n)),
  ]
  if (notStarted.length) add("FAIL", "MCP servers starting", `never connected: ${notStarted.join(", ")}`)
  const failedLines = lines.filter((l) => /^\s*✗/.test(l)).map((l) => l.replace(/^\s*✗\s*/, ""))
  const failed = failedLines.map((l) => l.split(/\s+failed/)[0].trim())
  const why = Object.fromEntries(failedLines.map((l) => [l.split(/\s+failed/)[0].trim(), (l.split(/failed:?/)[1] || "").trim().slice(0, 160)]))
  const auth = lines.filter((l) => /needs authentication/.test(l)).map((l) => l.replace(/^\s*\S+\s*/, "").split(/\s+/)[0])
  const ok = lines.filter((l) => /^\s*✓/.test(l)).length
  // A server whose header needs an unset variable (GITHUB_PAT on a machine without the key) is expected to fail.
  const needsUnsetEnv = (name) => [...JSON.stringify(tpl.mcp?.servers?.[name] || {}).matchAll(/\{env:([A-Z0-9_]+)\}/g)]
    .some((m) => !process.env[m[1]])
  const realFails = failed.filter((n) => !needsUnsetEnv(n))
  const keyFails = failed.filter(needsUnsetEnv)
  add(realFails.length ? "FAIL" : "PASS", "MCP servers", realFails.length ? `failed: ${realFails.map((n) => `${n} (${why[n] || "no reason given"})`).join("; ")}` : `${ok} connected`)
  if (keyFails.length) add("WARN", "MCP without key", `${keyFails.join(", ")} (its key is not set on this machine)`)
  if (auth.length) add("INFO", "MCP sign-in", `not signed in yet: ${auth.join(", ")} (opencode mcp auth <name>)`)

  // Models: auto-detected providers against their servers now, and every model the setup names must exist.
  const installedCfg = readJson(join(cfgDir, "opencode.json"), {})
  for (const p of Object.keys(modelOverrides())) {
    const prov = installedCfg.providers?.[p]
    if (!prov) continue
    const have = Object.keys(prov.models || {})
    try {
      const live = await discover(String(prov.settings?.baseURL ?? ""), keyFileOf(prov) ? expand(keyFileOf(prov)) : null)
      const fresh = buildModels({ served: live.ids, info: live.info, overrides: modelOverrides()[p], previous: have })
      const parts = [
        fresh.added.length ? `new on the server: ${fresh.added.join(", ")}` : "",
        fresh.gone.length ? `no longer offered: ${fresh.gone.join(", ")}` : "",
      ].filter(Boolean)
      add(parts.length ? "WARN" : "PASS", `Models: ${p}`, parts.length ? `${parts.join("; ")} (run install to update)` : `${have.length} match the server`)
    } catch (e) {
      add("INFO", `Models: ${p}`, `${have.length} installed; server not checked (${e.message})`)
    }
  }
  const available = new Set(Object.entries(resolved?.providers || installedCfg.providers || {})
    .flatMap(([p, v]) => Object.entries(v?.models || {}).filter(([, m]) => !m?.disabled).map(([m]) => `${p}/${m}`)))
  const agentTexts = readdirSync(join(REPO, "config", "agents")).filter((f) => f.endsWith(".md"))
    .map((f) => readFileSync(join(REPO, "config", "agents", f), "utf8"))
  const autoProviders = new Set(Object.keys(modelOverrides()))
  const missingRefs = referencedModels(tpl, agentTexts)
    .filter((r) => autoProviders.has(r.split("/")[0]) && !available.has(r))
  add(missingRefs.length ? "WARN" : "PASS", "Models named by the setup",
    missingRefs.length ? `not offered now: ${missingRefs.join(", ")} (agents using them fall back to the default)` : "all offered")

  // Keys and instruction files: missing ones only switch features off, so they warn.
  for (const [name, k] of Object.entries(keysTable())) {
    const present = k.file ? existsSync(expand(k.file)) : !!process.env[k.env]
    if (!present) add("WARN", `Key: ${name}`, `${k.what} not set (node tools/eg-opencode.mjs set-key ${name})`)
  }
  const missingRules = (tpl.instructions || []).filter((p) => !existsSync(expand(p)))
  add(missingRules.length ? "WARN" : "PASS", "Rules", missingRules.length ? `missing: ${missingRules.join(", ")}` : "all instruction files present")

  const legacyFound = legacyPaths(cfgDir).filter((p) => existsSync(p))
  if (legacyFound.length) {
    add("INFO", "Legacy pre-rename copies", `${legacyFound.length} present (run \`node tools/eg-opencode.mjs retire-legacy\` to archive safely)`)
  }

  if (opts.live) {
    const dir = mkTemp()
    const r = run("opencode", ["run", "--agent", "plan", "--archived", "-m", LIVE_MODEL, "Reply with exactly: EG-OK"], { cwd: dir, timeout: 300000 })
    add(/EG-OK/.test(r.stdout) ? "PASS" : "FAIL", "Live model call", /EG-OK/.test(r.stdout) ? LIVE_MODEL : (r.stdout + r.stderr).trim().split("\n").slice(-3).join(" | "))
    rmSync(dir, { recursive: true, force: true })
  }
  return report(results, opts)
}

function mkTemp() {
  const d = join(os.tmpdir(), `eg-opencode-${process.pid}-${Date.now()}`)
  mkdirSync(d, { recursive: true })
  return d
}

function report(results, opts) {
  const fails = results.filter((r) => r.level === "FAIL").length
  if (opts.json) out(JSON.stringify({ ok: fails === 0, results }, null, 2))
  else {
    for (const r of results) out(`${r.level.padEnd(4)}  ${r.what}${r.detail ? `: ${r.detail}` : ""}`)
    out(fails ? `\n${fails} check(s) failed.` : "\nAll checks passed.")
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = results.map((r) => `| ${r.level} | ${r.what} | ${r.detail.replace(/\|/g, "/")} |`).join("\n")
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${os.platform()} checks\n| | Check | Detail |\n|---|---|---|\n${rows}\n\n`, { flag: "a" })
  }
  return fails === 0 ? 0 : 1
}

// ---------- shared egress gateway (~/.random/gateway.json) ----------
// One gateway file for every machine (Mac, Codespaces, Linux): `gateway/gateway.json` in this repo. Per-project
// grants (`projects`, keyed by this machine's folders) stay on each machine.
const GATEWAY_REPO = join(REPO, "gateway", "gateway.json")
const GATEWAY_LIVE = join(HOME, ".random", "gateway.json")

function installGateway(backupDir) {
  if (!existsSync(GATEWAY_REPO)) return false
  const shared = JSON.parse(readFileSync(GATEWAY_REPO, "utf8"))
  const live = readJson(GATEWAY_LIVE, null)
  const text = JSON.stringify({ ...shared, projects: live?.projects ?? {} }, null, 2) + "\n"
  if (existsSync(GATEWAY_LIVE) && readFileSync(GATEWAY_LIVE, "utf8") === text) return false
  if (existsSync(GATEWAY_LIVE)) writeAtomic(join(backupDir, "random-gateway.json"), readFileSync(GATEWAY_LIVE))
  writeAtomic(GATEWAY_LIVE, text)
  return true
}

function captureGateway() {
  const live = readJson(GATEWAY_LIVE, null)
  if (!live) return false
  const text = JSON.stringify({ ...live, projects: {} }, null, 2) + "\n"
  if (existsSync(GATEWAY_REPO) && readFileSync(GATEWAY_REPO, "utf8") === text) return false
  writeAtomic(GATEWAY_REPO, text)
  return true
}

// ---------- capture (live public config → repo) ----------

function capture() {
  const cfgDir = opencodeConfigDir()
  const machine = readJson(join(cfgDir, "eg-machine.json"), null)
  if (!machine) throw new Error("Run install on this machine first, so capture knows its addresses.")
  const changed = []
  const privateFiles = existsSync(PRIVATE_CONFIG_DIR)
    ? new Set(walk(PRIVATE_CONFIG_DIR).map((p) => relative(PRIVATE_CONFIG_DIR, p).split(sep).join("/")))
    : new Set()
  // Every public file this repo ships, plus new public agents, commands, skills and plugins created on this machine.
  const roots = ["agents", "commands", "skills", "plugins"]
  const live = new Set(roots.flatMap((r) => walk(join(cfgDir, r)).map((p) => relative(cfgDir, p).split(sep).join("/"))))
  live.add("opencode.json")
  live.add("EG_AGENTS.md")
  for (const rel of live) {
    if (privateFiles.has(rel)) continue
    if (rel.startsWith("plugins/opencode-eg/") || rel.includes("/node_modules/") || rel.endsWith(".eg-lock")) continue
    const src = join(cfgDir, rel)
    if (!existsSync(src)) continue
    let data = readFileSync(src)
    if (rel === "opencode.json") data = Buffer.from(unrenderJson(data.toString("utf8"), machine))
    // (Auto-detected models are left out: their names and limits live in models/overrides.json.)
    else if (rel.endsWith(".md")) data = Buffer.from(data.toString("utf8").replaceAll(HOME_FWD, "@@HOME@@"))
    const dst = join(REPO, "config", rel)
    if (existsSync(dst) && readFileSync(dst).equals(data)) continue
    writeAtomic(dst, data)
    changed.push(`config/${rel}`)
  }
  const repoRules = join(REPO, "rules", "rules")
  if (existsSync(repoRules)) {
    const claude = join(HOME, ".claude")
    for (const [src, dst] of [[join(claude, "CLAUDE.md"), join(REPO, "rules", "CLAUDE.md")],
      ...readdirSync(join(claude, "rules")).filter((f) => f.endsWith(".md")).map((f) => [join(claude, "rules", f), join(repoRules, f)])]) {
      const data = readFileSync(src)
      if (existsSync(dst) && readFileSync(dst).equals(data)) continue
      writeAtomic(dst, data)
      changed.push(relative(REPO, dst).split(sep).join("/"))
    }
  }
  if (captureGateway()) changed.push("gateway/gateway.json")
  out(changed.length ? `Captured ${changed.length} file(s):\n  ${changed.join("\n  ")}` : "Nothing changed since the last capture.")
  if (changed.length) out("Review with git diff, then commit and push so every machine gets it.")
  return 0
}

// ---------- set-key (clipboard method) ----------

function readClipboard() {
  if (process.platform === "darwin") return run("pbpaste").stdout
  if (IS_WIN) return run("powershell", ["-NoProfile", "-Command", "Get-Clipboard -Raw"]).stdout
  for (const [c, a] of [["wl-paste", ["-n"]], ["xclip", ["-o", "-selection", "clipboard"]], ["xsel", ["-ob"]]]) {
    const r = run(c, a)
    if (r.code === 0) return r.stdout
  }
  throw new Error("No clipboard tool found (install wl-clipboard or xclip).")
}

function clearClipboard() {
  if (process.platform === "darwin") run("pbcopy", [], { input: "" })
  else if (IS_WIN) run("powershell", ["-NoProfile", "-Command", "Set-Clipboard -Value ' '"])
  else run("wl-copy", ["--clear"]).code === 0 || run("xclip", ["-selection", "clipboard"], { input: "" })
}

async function testKey(name, value) {
  const machine = readJson(join(opencodeConfigDir(), "eg-machine.json"), {})
  const keys = keysTable()
  const get = async (url, headers) => {
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(10000) })
      return r.status
    } catch {
      return 0
    }
  }
  const bearer = { Authorization: `Bearer ${value}` }
  switch (keys[name].test) {
    case "cloud": return get(`${machine.cloud || endpointsFor("cloud")[0]}/models`, bearer)
    case "local": return get(`${machine.local || endpointsFor("local")[0]}/models`, bearer)
    case "deepseek": return get("https://api.deepseek.com/models", bearer)
    case "github": return get("https://api.github.com/user", { ...bearer, "User-Agent": "random-opencode" })
  }
  return 0
}

async function setKey(opts) {
  const name = opts._[1]
  const keys = keysTable()
  if (!keys[name]) throw new Error(`Which key? One of: ${Object.keys(keys).join(", ")}`)
  const value = readClipboard().replace(/\s+/g, "")
  if (value.length < 16 || value.length > 512) {
    throw new Error("The clipboard does not hold a key (copy it with the provider's Copy button, then run this again).")
  }
  const k = keys[name]
  if (k.file) {
    writeAtomic(expand(k.file), value + "\n")
    if (!IS_WIN) chmodSync(expand(k.file), 0o600)
  } else if (process.platform === "darwin") {
    // Keychain item github-pat; ~/.zshrc exports it as GITHUB_PAT.
    const r = run("security", ["add-generic-password", "-a", os.userInfo().username, "-s", "github-pat", "-U", "-w", value])
    if (r.code !== 0) throw new Error("Could not save to the Keychain.")
    const zshrc = join(HOME, ".zshrc")
    const line = 'export GITHUB_PAT="$(security find-generic-password -s github-pat -w 2>/dev/null)"'
    if (!existsSync(zshrc) || !readFileSync(zshrc, "utf8").includes("github-pat")) writeFileSync(zshrc, `\n${line}\n`, { flag: "a" })
  } else if (IS_WIN) {
    // User environment variable, value passed on stdin so it never appears in a command line.
    const r = run("powershell", ["-NoProfile", "-Command", "[Environment]::SetEnvironmentVariable('GITHUB_PAT', [Console]::In.ReadToEnd().Trim(), 'User')"], { input: value })
    if (r.code !== 0) throw new Error("Could not save the GITHUB_PAT user variable.")
  } else {
    const f = join(HOME, ".config", "opencode", "github.pat")
    writeAtomic(f, value + "\n")
    chmodSync(f, 0o600)
    const prof = join(HOME, ".profile")
    if (!existsSync(prof) || !readFileSync(prof, "utf8").includes("github.pat")) {
      writeFileSync(prof, '\nexport GITHUB_PAT="$(cat ~/.config/opencode/github.pat 2>/dev/null)"\n', { flag: "a" })
    }
  }
  clearClipboard()
  const status = await testKey(name, value)
  out(status === 200 ? `saved (${k.what} works)` : `saved, but the test call answered ${status || "nothing"}: check the key${status === 0 ? " or whether the service is reachable" : ""}.`)
  if (k.env) out("Open a new terminal (and restart OpenCode) so it sees GITHUB_PAT.")
  return status === 200 ? 0 : 1
}

// ---------- upstream (CI) ----------

async function gh(path) {
  const r = await fetch(`https://api.github.com/${path}`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "eg-opencode",
      ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
  })
  if (!r.ok) throw new Error(`GitHub API ${path}: ${r.status}`)
  return r.json()
}

async function upstream(opts) {
  const rel = opts.version
    ? await gh(`repos/anomalyco/opencode/releases/tags/v${opts.version.replace(/^v/, "")}`)
    : await gh("repos/anomalyco/opencode/releases/latest")
  const latest = rel.tag_name.replace(/^v/, "")
  const newer = !!parseVersion(latest) && cmpVersion(parseVersion(latest), parseVersion(PIN)) > 0
  const tracked = readJson(join(REPO, "upstream.json"), { issues: [] }).issues
  const closed = []
  for (const it of tracked) {
    const i = await gh(`repos/anomalyco/opencode/issues/${it.number}`)
    if (i.state === "closed") closed.push({ ...it, url: i.html_url, closed_at: i.closed_at })
  }
  const notes = (rel.body || "").split("\n").slice(0, 80).join("\n")
  const result = { latest, pin: PIN, newer, url: rel.html_url, published: rel.published_at, closed, notes }
  if (process.env.GITHUB_OUTPUT) {
    writeFileSync(process.env.GITHUB_OUTPUT, `latest=${latest}\nnewer=${newer}\nclosed=${closed.length}\n`, { flag: "a" })
  }
  if (opts["notes-file"]) {
    const lines = [
      `OpenCode **${latest}** was released ${rel.published_at.slice(0, 10)} ([release](${rel.html_url})). Our setup passed every check on it (macOS, Windows, Linux).`,
      "",
      "Merging this sets the tested version; each machine picks it up on its next `install`.",
      "",
      ...(closed.length ? ["### Upstream issues we track that are now closed", ...closed.map((c) => `- [#${c.number}](${c.url}) ${c.title}: remove our workaround (${c.workaround})`), ""] : []),
      "### Release notes (first 80 lines)",
      notes,
    ]
    writeFileSync(opts["notes-file"], lines.join("\n"))
  }
  if (opts["json-file"]) writeFileSync(opts["json-file"], JSON.stringify(result, null, 2))
  out(JSON.stringify({ ...result, notes: undefined }, null, 2))
  return 0
}

// Move the tested OpenCode version.
function bump(opts) {
  const v = (opts._[1] || "").replace(/^v/, "")
  if (!parseVersion(v)) throw new Error("Usage: bump <version>")
  writeFileSync(join(REPO, "OPENCODE_VERSION"), v + "\n")
  out(`Tested version set to ${v}.`)
  return 0
}

function legacyPaths(cfgDir) {
  return [
    join(cfgDir, "plugins", "opencode-eg"),
  ]
}

function retireLegacy(opts) {
  const cfgDir = opencodeConfigDir()
  const targets = opts.all ? legacyPaths(cfgDir) : [join(cfgDir, "plugins", "opencode-eg")]
  const archiveDir = join(cfgDir, "eg-backups", `retired-${stamp()}`)
  let moved = 0
  for (const src of targets) {
    if (!existsSync(src)) continue
    mkdirSync(archiveDir, { recursive: true })
    const name = src.split(sep).filter(Boolean).pop() || `item-${moved}`
    renameSync(src, join(archiveDir, name))
    out(`Archived ${src} -> ${join(archiveDir, name)}`)
    moved++
  }
  out(moved ? `Retired ${moved} legacy item(s) safely into ${archiveDir}.` : "No legacy items found to retire.")
  return 0
}

// ---------- main ----------

const HELP = `random OpenCode setup
  node tools/eg-opencode.mjs install [--proxy-url URL] [--local-url URL] [--no-pull] [--no-cli] [--no-browsers] [--live]
  node tools/eg-opencode.mjs check [--live] [--json]
  node tools/eg-opencode.mjs capture
  node tools/eg-opencode.mjs set-key gateway|local-model|deepseek|github
  node tools/eg-opencode.mjs retire-legacy [--all]
  node tools/eg-opencode.mjs upstream [--version X] [--notes-file FILE] [--json-file FILE]
  node tools/eg-opencode.mjs bump <version>`

const opts = parseArgs(process.argv.slice(2))
const cmd = opts._[0]
const table = { install, update: install, check, capture, "set-key": setKey, "retire-legacy": retireLegacy, upstream, bump }
if (!table[cmd]) {
  out(HELP)
  process.exit(cmd ? 2 : 0)
}
try {
  process.exit(await table[cmd](opts))
} catch (e) {
  process.stderr.write(`Error: ${e.message}\n`)
  process.exit(1)
}
