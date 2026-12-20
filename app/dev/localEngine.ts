// Dev server only (`vite`, never in builds): lets the web build in a browser use this computer's engine the way
// the desktop shell does, by reading the engine's registration file. Answers only same-origin requests addressed
// to localhost, so other sites and DNS-rebinding pages cannot read it.

import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import type { Plugin } from "vite";

export const LOCAL_ENGINE_PATH = "/__random/local-engine";
export const PROXY_USAGE_PATH = "/__random/proxy-usage";
export const GIT_API_PATH = "/__random/git";
export const MOBILE_API_PATH = "/__random/mobile";
export const BROWSER_API_PATH = "/__random/browser";
export const BROWSER_PROXY_PATH = "/__random/browser/proxy";
export const TERMINAL_API_PATH = "/__random/terminal";

const PTY_BRIDGE_PY = `
import base64, fcntl, json, os, pty, select, signal, struct, sys, termios

cwd, cols_s, rows_s, shell = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
cols = max(20, min(500, int(cols_s or 80)))
rows = max(5, min(200, int(rows_s or 24)))

master_fd, slave_fd = pty.openpty()
fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

pid = os.fork()
if pid == 0:
    os.close(master_fd)
    os.setsid()
    fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    os.chdir(cwd)
    os.environ["TERM"] = "xterm-256color"
    os.environ["COLORTERM"] = "truecolor"
    os.execvp(shell, [shell, "-l"])

os.close(slave_fd)
stdin_fd = sys.stdin.fileno()
in_buf = b""
alive = True
while alive:
    rlist = [master_fd] + ([stdin_fd] if stdin_fd is not None else [])
    try:
        readable, _, _ = select.select(rlist, [], [], 0.25)
    except Exception:
        break
    if master_fd in readable:
        try:
            chunk = os.read(master_fd, 4096)
        except OSError:
            chunk = b""
        if not chunk:
            break
        sys.stdout.write(json.dumps({"t": "d", "d": base64.b64encode(chunk).decode("ascii")}) + "\\n")
        sys.stdout.flush()
    if stdin_fd is not None and stdin_fd in readable:
        try:
            more = os.read(stdin_fd, 4096)
        except OSError:
            more = b""
        if not more:
            stdin_fd = None
        else:
            in_buf += more
            while b"\\n" in in_buf:
                line, in_buf = in_buf.split(b"\\n", 1)
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                except Exception:
                    continue
                t = msg.get("t")
                if t == "d":
                    os.write(master_fd, base64.b64decode(msg.get("d", "")))
                elif t == "r":
                    c = max(20, min(500, int(msg.get("c", 80))))
                    r = max(5, min(200, int(msg.get("r", 24))))
                    fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
                    try:
                        os.killpg(pid, signal.SIGWINCH)
                    except ProcessLookupError:
                        pass
                elif t == "k":
                    alive = False
                    break
    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else ((status >> 8) & 0xFF)
        sys.stdout.write(json.dumps({"t": "e", "c": code}) + "\\n")
        sys.stdout.flush()
        break
try:
    os.close(master_fd)
except OSError:
    pass
try:
    os.killpg(pid, signal.SIGTERM)
except ProcessLookupError:
    pass
`;

function augmentedDevPath(): string {
  const existing = process.env.PATH ?? "";
  const parts = existing.split(":").filter(Boolean);
  const home = homedir();
  const candidates = ["/opt/homebrew/bin", "/usr/local/bin", join(home, ".local/bin"), join(home, ".npm-global/bin")];
  for (const dir of candidates) {
    if (existsSync(dir) && !parts.includes(dir)) parts.push(dir);
  }
  return parts.join(":");
}

const TELEMETRY_BRIDGE_SCRIPT = `<script>(function(){
if(window.__randomBridgeInstalled)return;window.__randomBridgeInstalled=true;
function post(type,payload){try{window.parent.postMessage({__randomBridge:true,type:type,payload:payload},"*");}catch(e){}}
function sensitiveField(el){if(!el)return false;var t=(el.type||"").toLowerCase();var n=((el.name||"")+" "+(el.id||"")+" "+(el.placeholder||"")).toLowerCase();return t==="password"||/otp|2fa|captcha|turnstile|recaptcha|hcaptcha/.test(n);}
function checkSensitive(){if(document.querySelector('input[type="password"],iframe[src*="captcha"],iframe[src*="turnstile"],[class*="captcha"]')){post("sensitive",{url:location.href,reason:"Password, OTP, or CAPTCHA detected — yielding control to user."});}}
var origLog=console.log,origWarn=console.warn,origErr=console.error;
["log","warn","error"].forEach(function(lvl){var fn=lvl==="log"?origLog:lvl==="warn"?origWarn:origErr;console[lvl]=function(){try{post("console",{level:lvl,text:Array.prototype.slice.call(arguments).map(function(a){return typeof a==="string"?a:JSON.stringify(a);}).join(" ").slice(0,400),at:Date.now()});}catch(e){}return fn.apply(console,arguments);};});
window.addEventListener("error",function(ev){post("console",{level:"error",text:String(ev.message||"Window error"),at:Date.now()});});
var origFetch=window.fetch;
if(origFetch){window.fetch=function(input,init){var t0=Date.now();var u=typeof input==="string"?input:(input&&input.url)||"";return origFetch.apply(this,arguments).then(function(r){post("network",{url:u,method:(init&&init.method)||"GET",status:r.status,ms:Date.now()-t0,at:Date.now()});return r;}).catch(function(err){post("network",{url:u,method:(init&&init.method)||"GET",status:0,ms:Date.now()-t0,error:String(err),at:Date.now()});throw err;});};}
function snapshotDom(){var nodes=[];var all=document.querySelectorAll("h1,h2,h3,button,a,input,textarea,select,form,[role='button'],[data-testid]");for(var i=0;i<Math.min(all.length,60);i++){var el=all[i];var id=el.id?"#"+el.id:"";var cls=typeof el.className==="string"&&el.className.trim()?"."+el.className.trim().split(/\\s+/).slice(0,2).join("."):"";nodes.push({tag:el.tagName.toLowerCase(),selector:el.tagName.toLowerCase()+id+cls,text:(el.innerText||el.value||el.getAttribute("aria-label")||"").trim().slice(0,80),sensitive:sensitiveField(el)});}post("dom",{title:document.title,url:location.href,width:window.innerWidth,height:window.innerHeight,nodes:nodes});checkSensitive();}
window.addEventListener("message",function(ev){var d=ev.data;if(!d||!d.__randomCmd)return;
if(d.action==="snapshot"){snapshotDom();return;}
if(d.action==="click"&&d.selector){var el=document.querySelector(d.selector);if(el&&!sensitiveField(el)){el.click();setTimeout(snapshotDom,120);post("action-ack",{ok:true,detail:"Clicked "+d.selector});}else{post("action-ack",{ok:false,detail:"Blocked or missing selector: "+d.selector});}}
if(d.action==="type"&&d.selector){var inp=document.querySelector(d.selector);if(inp&&!sensitiveField(inp)){inp.focus();inp.value=String(d.text||"");inp.dispatchEvent(new Event("input",{bubbles:true}));inp.dispatchEvent(new Event("change",{bubbles:true}));setTimeout(snapshotDom,120);post("action-ack",{ok:true,detail:"Typed into "+d.selector});}else{post("action-ack",{ok:false,detail:"Refused sensitive or missing input: "+d.selector});}}
});
window.addEventListener("load",function(){setTimeout(snapshotDom,150);});
setTimeout(snapshotDom,250);
})();</script>`;

function isLocalPreviewUrl(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) return null;
    return u;
  } catch {
    return null;
  }
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (c: Buffer) => {
      total += c.length;
      if (total > 1_048_576) {
        rejectBody(new Error("Request body too large."));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolveBody(raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch (e) {
        rejectBody(e);
      }
    });
    req.on("error", rejectBody);
  });
}

function validateRelPath(p: string): void {
  if (!p || p.length > 1024 || p.startsWith("/") || p.startsWith("\\") || p.includes("..") || p.startsWith("-")) {
    throw new Error(`Refused unsafe relative path: ${p}`);
  }
}

function validateCommitRef(sha: string): void {
  if (!sha || sha.length > 64 || sha.startsWith("-") || !/^[a-zA-Z0-9._~^-]+$/.test(sha)) {
    throw new Error("Invalid commit reference.");
  }
}

function validateBranchName(branch: string): void {
  if (!branch || branch.length > 200 || branch.startsWith("-") || branch.startsWith(".") || branch.includes("..")) {
    throw new Error(`Refused unsafe branch name: ${branch}`);
  }
  if (/[\n\r\0]/.test(branch)) throw new Error("Branch name must not contain newlines.");
}

function validateWorktreePath(directory: string, worktreePath: string): void {
  if (!worktreePath || worktreePath.length > 2048 || worktreePath.startsWith("-") || worktreePath.includes("..")) {
    throw new Error(`Refused unsafe worktree path: ${worktreePath}`);
  }
  if (!worktreePath.startsWith("/") && !/^[a-zA-Z]:[\\/]/.test(worktreePath)) {
    throw new Error("Worktree path must be absolute.");
  }
  const base = directory.replace(/[\\/]+$/, "");
  const rel = worktreePath.slice(base.length);
  if (!rel.startsWith("/") && !rel.startsWith("\\")) {
    throw new Error("Worktree path must be inside the project directory.");
  }
}

function runGitSync(directory: string, args: string[]): string {
  if (!directory || !existsSync(directory)) throw new Error("Project directory does not exist.");
  return execFileSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
}

function synthesizeUntrackedPatch(directory: string, relPath: string): string {
  const full = resolve(directory, relPath);
  if (!existsSync(full)) return "";
  const st = statSync(full);
  if (!st.isFile() || st.size > 262_144) return "";
  const buf = readFileSync(full);
  if (buf.includes(0)) {
    return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary file (${buf.length} bytes)\n`;
  }
  const lines = buf.toString("utf8").split(/\r?\n/);
  return [
    `diff --git a/${relPath} b/${relPath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((l) => `+${l}`),
  ].join("\n");
}

/** Same records as the desktop shell's `proxy_usage` (src-tauri/src/usage.rs), for the web build while developing. */
export function proxyCalls(text: string, sinceMs: number) {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
  const out = [];
  for (const line of text.split("\n")) {
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof r.ts !== "number" || !(r.ts > 0) || r.ts * 1000 < sinceMs) continue;
    out.push({
      at: r.ts * 1000,
      model: typeof r.model === "string" ? r.model : "",
      alias: typeof r.alias === "string" && r.alias ? r.alias : null,
      provider: typeof r.provider === "string" && r.provider ? r.provider : null,
      ok: r.ok === true,
      input: n(r.in) ?? 0,
      output: n(r.out) ?? 0,
      requestsLeft: n(r.rl_req),
      tokensLeft: n(r.rl_tok),
    });
  }
  return out;
}

function listLogFiles(base: string): string[] {
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  return readdirSync(base)
    .filter((f) => f === "usage.jsonl" || (f.startsWith("usage-") && f.endsWith(".jsonl")))
    .sort()
    .map((f) => realpathSync(join(base, f)))
    .filter((fileReal) => fileReal.startsWith(prefix) && statSync(fileReal).isFile());
}

const SKIP_DOT_DIRS = new Set([
  ".Trash",
  ".cache",
  ".npm",
  ".cargo",
  ".rustup",
  ".git",
  ".ssh",
  ".gnupg",
  ".local",
  ".config",
]);

export function detectProxyLogDir(home = homedir(), env: NodeJS.ProcessEnv = process.env): string | null {
  for (const name of ["RANDOM_PROXY_LOG_DIR", "PROXY_USAGE_LOG_DIR", "OPENAI_PROXY_LOG_DIR"]) {
    const raw = (env[name] ?? "").trim();
    if (!raw) continue;
    const expanded = /^~[\\/]/.test(raw) ? join(home, raw.slice(2)) : raw;
    try {
      const base = realpathSync(expanded);
      if (statSync(base).isDirectory() && listLogFiles(base).length > 0) return base;
    } catch {
      // skip
    }
  }

  const xdgState = env.XDG_STATE_HOME?.trim() || join(home, ".local", "state");
  const candidates = [
    join(xdgState, "random", "usage"),
    join(xdgState, "opencode", "usage"),
    join(home, ".random", "usage"),
    join(home, ".config", "opencode", "usage"),
  ];
  try {
    for (const entry of readdirSync(home, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(".") || SKIP_DOT_DIRS.has(entry.name)) continue;
      const p = join(home, entry.name);
      candidates.push(p, join(p, "logs"), join(p, "usage"));
    }
  } catch {
    // ignore
  }

  let bestDir: string | null = null;
  let bestMtime = -1;
  for (const cand of candidates) {
    try {
      const base = realpathSync(cand);
      if (!statSync(base).isDirectory()) continue;
      for (const fileReal of listLogFiles(base)) {
        const mtime = statSync(fileReal).mtimeMs;
        if (mtime > bestMtime) {
          bestMtime = mtime;
          bestDir = base;
        }
      }
    } catch {
      // ignore
    }
  }
  return bestDir;
}

export function registrationPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const base = env.XDG_STATE_HOME?.trim() || join(home, ".local", "state");
  return join(base, "opencode", "service.json");
}

export function allowed(headers: Record<string, string | string[] | undefined>): boolean {
  const host = String(headers.host ?? "");
  const site = String(headers["sec-fetch-site"] ?? "");
  const hostOk = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  return hostOk && site === "same-origin";
}

export function localEnginePlugin(): Plugin {
  return {
    name: "random-local-engine",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(LOCAL_ENGINE_PATH, (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        if (req.method !== "GET" || !allowed(req.headers)) {
          res.statusCode = 403;
          res.end();
          return;
        }
        let body = "null";
        try {
          const r = JSON.parse(readFileSync(registrationPath(), "utf8")) as Record<string, unknown>;
          if (typeof r.url === "string" && /^https?:\/\//.test(r.url))
            body = JSON.stringify({
              url: r.url,
              password: typeof r.password === "string" ? r.password : null,
              version: typeof r.version === "string" ? r.version : null,
              pid: typeof r.pid === "number" ? r.pid : null,
            });
        } catch {
          // Not running: null, same as the desktop shell.
        }
        res.setHeader("Content-Type", "application/json");
        res.end(body);
      });
      server.middlewares.use(PROXY_USAGE_PATH, (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        if (req.method !== "GET" || !allowed(req.headers)) {
          res.statusCode = 403;
          res.end();
          return;
        }
        const url = new URL(req.url ?? "", "http://x");
        if (url.searchParams.get("detect") === "1") {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ dir: detectProxyLogDir() }));
          return;
        }
        const since = Number(url.searchParams.get("since") ?? "0") || 0;
        const rawDir = (url.searchParams.get("dir") ?? "").trim();
        let expanded: string;
        if (!rawDir) {
          const detected = detectProxyLogDir();
          if (!detected) {
            res.setHeader("Content-Type", "application/json");
            res.end("[]");
            return;
          }
          expanded = detected;
        } else {
          if (rawDir.length > 500 || !/^(\/|~\/|[A-Za-z]:[\\/])/.test(rawDir)) {
            res.statusCode = 400;
            res.end();
            return;
          }
          expanded = /^~[\\/]/.test(rawDir) ? join(homedir(), rawDir.slice(2)) : rawDir;
        }
        let calls: ReturnType<typeof proxyCalls> = [];
        try {
          const base = realpathSync(expanded);
          if (statSync(base).isDirectory()) {
            for (const fileReal of listLogFiles(base)) {
              calls = calls.concat(proxyCalls(readFileSync(fileReal, "utf8"), since));
            }
          }
        } catch {
          // No logs on this computer.
        }
        calls.sort((a, b) => a.at - b.at);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(calls));
      });
      server.middlewares.use(GIT_API_PATH, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Type", "application/json");
        if (req.method !== "POST" || !allowed(req.headers)) {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: "Forbidden" }));
          return;
        }
        try {
          const body = await readJsonBody(req);
          const action = String(body.action ?? "");
          const directory = String(body.directory ?? "");
          if (!directory) throw new Error("Missing project directory.");

          if (action === "status") {
            const porcelain = runGitSync(directory, ["status", "--porcelain=v1", "-b"]);
            let unstagedNumstat = "";
            let stagedNumstat = "";
            try {
              unstagedNumstat = runGitSync(directory, ["diff", "--numstat"]);
            } catch {
              // ignore
            }
            try {
              stagedNumstat = runGitSync(directory, ["diff", "--cached", "--numstat"]);
            } catch {
              // ignore
            }
            res.end(JSON.stringify({ porcelain, unstagedNumstat, stagedNumstat }));
            return;
          }
          if (action === "diff") {
            const path = String(body.path ?? "");
            const staged = body.staged === true;
            validateRelPath(path);
            let patch = runGitSync(directory, staged ? ["diff", "--cached", "--", path] : ["diff", "--", path]);
            if (!patch.trim() && !staged) {
              const st = runGitSync(directory, ["status", "--porcelain=v1", "--", path]);
              if (st.trimStart().startsWith("??")) {
                patch = synthesizeUntrackedPatch(directory, path);
              }
            }
            res.end(JSON.stringify({ patch }));
            return;
          }
          if (action === "stage") {
            const paths = Array.isArray(body.paths) ? body.paths.map(String) : [];
            for (const p of paths) validateRelPath(p);
            if (paths.length > 0) runGitSync(directory, ["add", "--", ...paths]);
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          if (action === "unstage") {
            const paths = Array.isArray(body.paths) ? body.paths.map(String) : [];
            for (const p of paths) validateRelPath(p);
            if (paths.length > 0) runGitSync(directory, ["reset", "HEAD", "--", ...paths]);
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          if (action === "discard") {
            const path = String(body.path ?? "");
            const untracked = body.untracked === true;
            validateRelPath(path);
            runGitSync(directory, untracked ? ["clean", "-f", "--", path] : ["checkout", "--", path]);
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          if (action === "commit") {
            const message = String(body.message ?? "").trim();
            if (!message) throw new Error("Enter a commit message.");
            const output = runGitSync(directory, ["commit", "-m", message]);
            res.end(JSON.stringify({ output }));
            return;
          }
          if (action === "log") {
            const limit = Math.max(1, Math.min(100, Number(body.limit) || 25));
            const raw = runGitSync(directory, [
              "log",
              "-n",
              String(limit),
              "--pretty=format:%H%x1f%h%x1f%an%x1f%ar%x1f%s",
            ]);
            res.end(JSON.stringify({ raw }));
            return;
          }
          if (action === "show") {
            const sha = String(body.sha ?? "");
            validateCommitRef(sha);
            const patch = runGitSync(directory, ["show", "--patch", "--stat", "--format=medium", sha]);
            res.end(JSON.stringify({ patch }));
            return;
          }
          if (action === "worktree-list") {
            const raw = runGitSync(directory, ["worktree", "list", "--porcelain"]);
            res.end(JSON.stringify({ raw }));
            return;
          }
          if (action === "worktree-add") {
            const branch = String(body.branch ?? "");
            const worktreePath = String(body.worktreePath ?? "");
            validateBranchName(branch);
            validateWorktreePath(directory, worktreePath);
            runGitSync(directory, ["worktree", "add", worktreePath, "-b", branch]);
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          if (action === "worktree-remove") {
            const worktreePath = String(body.worktreePath ?? "");
            const force = body.force === true;
            const branch = String(body.branch ?? "");
            validateWorktreePath(directory, worktreePath);
            const args = force ? ["worktree", "remove", "--force", worktreePath] : ["worktree", "remove", worktreePath];
            runGitSync(directory, args);
            if (force && branch) {
              try {
                runGitSync(directory, ["branch", "-D", branch]);
              } catch {
                // The branch may already be gone or checked out elsewhere; the
                // worktree is already removed, so do not fail the discard for it.
              }
            }
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          if (action === "worktree-merge") {
            const branch = String(body.branch ?? "");
            const worktreePath = String(body.worktreePath ?? "");
            validateBranchName(branch);
            validateWorktreePath(directory, worktreePath);
            runGitSync(directory, ["merge", "--no-ff", branch]);
            runGitSync(directory, ["worktree", "remove", "--force", worktreePath]);
            runGitSync(directory, ["branch", "-D", branch]);
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.statusCode = 400;
          res.end(JSON.stringify({ error: `Unknown git action: ${action}` }));
        } catch (e) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        }
      });

      server.middlewares.use(MOBILE_API_PATH, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Type", "application/json");
        if (req.method !== "POST" || !allowed(req.headers)) {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: "Forbidden" }));
          return;
        }
        try {
          const body = await readJsonBody(req);
          const action = String(body.action ?? "");
          if (action === "list") {
            const devices: Array<{ id: string; name: string; platform: string; state: string; runtime: string }> = [];
            try {
              const adbOut = execFileSync("adb", ["devices", "-l"], { encoding: "utf8", timeout: 4000 });
              for (const line of adbOut.split(/\r?\n/).slice(1)) {
                const parts = line.trim().split(/\s+/);
                if (parts.length >= 2 && parts[0]) {
                  const model =
                    parts
                      .find((p) => p.startsWith("model:"))
                      ?.slice(6)
                      .replace(/_/g, " ") ?? "Android Device";
                  devices.push({ id: parts[0], name: model, platform: "android", state: parts[1], runtime: "ADB" });
                }
              }
            } catch {
              // adb not installed
            }
            if (process.platform === "darwin") {
              try {
                const simRaw = execFileSync("xcrun", ["simctl", "list", "devices", "available", "-j"], {
                  encoding: "utf8",
                  timeout: 6000,
                });
                const parsed = JSON.parse(simRaw) as {
                  devices?: Record<
                    string,
                    Array<{ udid?: string; name?: string; state?: string; isAvailable?: boolean }>
                  >;
                };
                for (const [rt, list] of Object.entries(parsed.devices ?? {})) {
                  const shortRt = (rt.split(".").pop() ?? rt).replace(/-/g, " ");
                  for (const item of list) {
                    if (item.isAvailable === false || !item.udid) continue;
                    devices.push({
                      id: item.udid,
                      name: item.name ?? "iOS Simulator",
                      platform: "ios",
                      state: item.state ?? "Shutdown",
                      runtime: shortRt,
                    });
                  }
                }
              } catch {
                // xcrun not installed
              }
            }
            res.end(JSON.stringify({ devices }));
            return;
          }
          const platform = String(body.platform ?? "");
          const deviceId = String(body.deviceId ?? "");
          const arg = typeof body.arg === "string" ? body.arg : "";
          if (!deviceId) throw new Error("Select a device first.");
          let output = "";
          if (platform === "ios" && action === "boot") {
            output = execFileSync("xcrun", ["simctl", "boot", deviceId], { encoding: "utf8" });
          } else if (platform === "ios" && action === "shutdown") {
            output = execFileSync("xcrun", ["simctl", "shutdown", deviceId], { encoding: "utf8" });
          } else if (platform === "ios" && action === "open-url") {
            output = execFileSync("xcrun", ["simctl", "openurl", deviceId, arg], { encoding: "utf8" });
          } else if (platform === "ios" && action === "screenshot") {
            const tmp = join(homedir(), ".cache", `random-sim-${Date.now()}.png`);
            execFileSync("xcrun", ["simctl", "io", deviceId, "screenshot", tmp]);
            const data = readFileSync(tmp).toString("base64");
            output = `data:image/png;base64,${data}`;
          } else if (platform === "ios" && action === "install") {
            output = execFileSync("xcrun", ["simctl", "install", deviceId, arg], { encoding: "utf8" });
          } else if (platform === "ios" && action === "logs") {
            output = execFileSync(
              "xcrun",
              ["simctl", "spawn", deviceId, "log", "show", "--last", "30s", "--style", "compact"],
              { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
            )
              .split(/\r?\n/)
              .slice(0, 80)
              .join("\n");
          } else if (platform === "android" && action === "tap") {
            const [x, y] = arg.trim().split(/\s+/);
            if (!x || !y) throw new Error("Tap requires `x y` coordinates.");
            output = execFileSync("adb", ["-s", deviceId, "shell", "input", "tap", x, y], { encoding: "utf8" });
          } else if (platform === "android" && action === "open-url") {
            output = execFileSync(
              "adb",
              ["-s", deviceId, "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", arg],
              { encoding: "utf8" },
            );
          } else if (platform === "android" && action === "screenshot") {
            const buf = execFileSync("adb", ["-s", deviceId, "exec-out", "screencap", "-p"], {
              maxBuffer: 8 * 1024 * 1024,
            });
            output = `data:image/png;base64,${buf.toString("base64")}`;
          } else if (platform === "android" && action === "ui-tree") {
            output = execFileSync("adb", ["-s", deviceId, "exec-out", "uiautomator", "dump", "/dev/tty"], {
              encoding: "utf8",
            });
          } else if (platform === "android" && action === "logs") {
            output = execFileSync("adb", ["-s", deviceId, "logcat", "-d", "-t", "80"], { encoding: "utf8" });
          } else if (platform === "android" && action === "install") {
            output = execFileSync("adb", ["-s", deviceId, "install", "-r", arg], { encoding: "utf8" });
          } else {
            throw new Error(`Unsupported action ${platform}/${action}`);
          }
          res.end(JSON.stringify({ output }));
        } catch (e) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        }
      });

      server.middlewares.use(BROWSER_API_PATH, async (req, res, next) => {
        if ((req.url ?? "").startsWith("/proxy")) {
          next();
          return;
        }
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Type", "application/json");
        if (req.method !== "POST" || !allowed(req.headers)) {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: "Forbidden" }));
          return;
        }
        try {
          const body = await readJsonBody(req);
          const action = String(body.action ?? "");
          const rawUrl = String(body.url ?? "");
          const parsed = isLocalPreviewUrl(rawUrl);
          if (!parsed) {
            res.statusCode = 400;
            res.end(
              JSON.stringify({ error: "Browser telemetry proxy only attaches to localhost/127.0.0.1 dev servers." }),
            );
            return;
          }
          if (action === "probe") {
            const t0 = Date.now();
            try {
              const r = await fetch(parsed.href, { method: "GET" });
              res.end(
                JSON.stringify({
                  healthy: r.ok || r.status < 500,
                  status: r.status,
                  latencyMs: Math.max(1, Date.now() - t0),
                  proxyUrl: `${BROWSER_PROXY_PATH}?url=${encodeURIComponent(parsed.href)}`,
                }),
              );
            } catch (err) {
              res.end(
                JSON.stringify({
                  healthy: false,
                  status: 0,
                  latencyMs: Math.max(1, Date.now() - t0),
                  error: err instanceof Error ? err.message : "Server unreachable",
                }),
              );
            }
            return;
          }
          if (action === "visual-diff") {
            const updateBaseline = body.updateBaseline === true;
            const tolerancePct = Number(body.tolerancePct) || 2.0;
            const slug =
              parsed.host.replace(/[^a-zA-Z0-9._-]+/g, "-") +
              (parsed.pathname.replace(/[^a-zA-Z0-9]+/g, "-") || "-root");
            const baseDir = join(homedir(), ".cache", "random-visual-baselines");
            mkdirSync(baseDir, { recursive: true });
            const baseFile = join(baseDir, `${slug}.json`);
            const existing: Record<string, string> = existsSync(baseFile)
              ? (JSON.parse(readFileSync(baseFile, "utf8")) as Record<string, string>)
              : {};
            const upstream = await fetch(parsed.href);
            const html = await upstream.text();
            const normalizedDom = html.replace(/\s+/g, " ").trim().slice(0, 60_000);
            const viewports = [
              { id: "mobile", width: 390, height: 844 },
              { id: "tablet", width: 768, height: 1024 },
              { id: "desktop", width: 1280, height: 800 },
            ] as const;
            const nextBaselines: Record<string, string> = { ...existing };
            const results = viewports.map((vp) => {
              const cur = `${vp.width}x${vp.height}:${normalizedDom}`;
              const prev = existing[vp.id] ?? "";
              let mismatchPct = 0;
              if (prev && !updateBaseline) {
                const maxLen = Math.max(prev.length, cur.length);
                let diff = Math.abs(prev.length - cur.length);
                const minLen = Math.min(prev.length, cur.length);
                for (let i = 0; i < minLen; i++) if (prev[i] !== cur[i]) diff++;
                mismatchPct = maxLen === 0 ? 0 : Math.round((diff / maxLen) * 10000) / 100;
              }
              if (updateBaseline || !prev) nextBaselines[vp.id] = cur;
              return {
                viewport: vp.id,
                width: vp.width,
                height: vp.height,
                mismatchPct,
                passed: updateBaseline || !prev || mismatchPct <= tolerancePct,
                mode: "structural" as const,
                baselineSaved: updateBaseline || !prev,
              };
            });
            writeFileSync(baseFile, JSON.stringify(nextBaselines, null, 2));
            res.end(JSON.stringify({ results }));
            return;
          }
          res.statusCode = 400;
          res.end(JSON.stringify({ error: `Unknown browser action: ${action}` }));
        } catch (e) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        }
      });

      server.middlewares.use(BROWSER_PROXY_PATH, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        const q = new URL(req.url ?? "", "http://localhost").searchParams.get("url") ?? "";
        const target = isLocalPreviewUrl(q);
        if (!target) {
          res.statusCode = 400;
          res.setHeader("Content-Type", "text/plain");
          res.end("Only localhost preview URLs can be proxied.");
          return;
        }
        try {
          const upstream = await fetch(target.href);
          const ctype = upstream.headers.get("content-type") ?? "text/html; charset=utf-8";
          res.statusCode = upstream.status;
          res.setHeader("Content-Type", ctype);
          if (ctype.includes("text/html")) {
            let html = await upstream.text();
            const baseTag = `<base href="${target.origin}/">`;
            if (/<head[^>]*>/i.test(html)) {
              html = html.replace(/<head([^>]*)>/i, `<head$1>${baseTag}${TELEMETRY_BRIDGE_SCRIPT}`);
            } else {
              html = `${baseTag}${TELEMETRY_BRIDGE_SCRIPT}${html}`;
            }
            res.end(html);
          } else {
            const buf = Buffer.from(await upstream.arrayBuffer());
            res.end(buf);
          }
        } catch (e) {
          res.statusCode = 502;
          res.setHeader("Content-Type", "text/plain");
          res.end(`Preview server unreachable: ${e instanceof Error ? e.message : String(e)}`);
        }
      });

      interface DevPtySession {
        id: string;
        shell: string;
        cwd: string;
        proc: ChildProcessWithoutNullStreams;
        buffer: string[];
        bufferBytes: number;
        listeners: Set<ServerResponse>;
        exitedCode: number | null;
      }
      let devTermSeq = 0;
      const devTerms = new Map<string, DevPtySession>();

      const sendSse = (res: ServerResponse, event: string, payload: unknown) => {
        if (res.writableEnded) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
      };

      const closeAllDevTerms = () => {
        for (const sess of devTerms.values()) {
          try {
            sess.proc.kill("SIGTERM");
          } catch {
            // ignore
          }
          for (const listener of sess.listeners) {
            try {
              listener.end();
            } catch {
              // ignore
            }
          }
        }
        devTerms.clear();
      };
      server.httpServer?.on("close", closeAllDevTerms);

      server.middlewares.use(TERMINAL_API_PATH, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        if (!allowed(req.headers)) {
          res.statusCode = 403;
          res.end();
          return;
        }
        const url = new URL(req.url ?? "", "http://localhost");
        const sub = url.pathname.replace(/^\/+/, "");

        if (req.method === "GET" && sub === "stream") {
          const id = url.searchParams.get("id") ?? "";
          const sess = devTerms.get(id);
          if (!sess) {
            res.statusCode = 404;
            res.end("Terminal session not found.");
            return;
          }
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/event-stream");
          res.setHeader("Cache-Control", "no-cache");
          res.setHeader("Connection", "keep-alive");
          for (const chunk of sess.buffer) {
            sendSse(res, "data", { data: chunk });
          }
          if (sess.exitedCode !== null) {
            sendSse(res, "exit", { code: sess.exitedCode });
            res.end();
            return;
          }
          sess.listeners.add(res);
          req.on("close", () => {
            sess.listeners.delete(res);
          });
          return;
        }

        if (req.method !== "POST") {
          res.statusCode = 405;
          res.end();
          return;
        }

        res.setHeader("Content-Type", "application/json");
        try {
          const body = await readJsonBody(req);
          if (sub === "spawn") {
            const rawCwd = String(body.cwd ?? "").trim();
            const cwd = rawCwd && existsSync(rawCwd) ? rawCwd : homedir();
            const cols = Math.max(20, Math.min(500, Number(body.cols) || 80));
            const rows = Math.max(5, Math.min(200, Number(body.rows) || 24));
            const command = typeof body.command === "string" ? body.command.trim() : "";
            const shell = process.env.SHELL || (existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh");
            const shellName = basename(shell);
            const id = `dev-term-${++devTermSeq}`;
            const proc = spawn("python3", ["-u", "-c", PTY_BRIDGE_PY, cwd, String(cols), String(rows), shell], {
              env: { ...process.env, PATH: augmentedDevPath() },
              stdio: ["pipe", "pipe", "pipe"],
            });
            const sess: DevPtySession = {
              id,
              shell: shellName,
              cwd,
              proc,
              buffer: [],
              bufferBytes: 0,
              listeners: new Set(),
              exitedCode: null,
            };
            devTerms.set(id, sess);

            let lineBuf = "";
            proc.stdout.on("data", (chunk: Buffer) => {
              lineBuf += chunk.toString("utf8");
              let idx = lineBuf.indexOf("\n");
              while (idx !== -1) {
                const line = lineBuf.slice(0, idx).trim();
                lineBuf = lineBuf.slice(idx + 1);
                idx = lineBuf.indexOf("\n");
                if (!line) continue;
                try {
                  const msg = JSON.parse(line) as { t: string; d?: string; c?: number };
                  if (msg.t === "d" && msg.d) {
                    const text = Buffer.from(msg.d, "base64").toString("utf8");
                    sess.buffer.push(text);
                    sess.bufferBytes += text.length;
                    while (sess.bufferBytes > 131_072 && sess.buffer.length > 1) {
                      const dropped = sess.buffer.shift() ?? "";
                      sess.bufferBytes -= dropped.length;
                    }
                    for (const listener of sess.listeners) sendSse(listener, "data", { data: text });
                  } else if (msg.t === "e") {
                    sess.exitedCode = typeof msg.c === "number" ? msg.c : 0;
                    for (const listener of sess.listeners) {
                      sendSse(listener, "exit", { code: sess.exitedCode });
                      listener.end();
                    }
                    sess.listeners.clear();
                  }
                } catch {
                  // ignore malformed frame
                }
              }
            });

            proc.on("close", (code) => {
              if (sess.exitedCode === null) {
                sess.exitedCode = code ?? 0;
                for (const listener of sess.listeners) {
                  sendSse(listener, "exit", { code: sess.exitedCode });
                  listener.end();
                }
                sess.listeners.clear();
              }
            });

            if (command) {
              const b64 = Buffer.from(`${command}\n`, "utf8").toString("base64");
              proc.stdin.write(`${JSON.stringify({ t: "d", d: b64 })}\n`);
            }
            res.end(JSON.stringify({ id, shell: shellName, cwd }));
            return;
          }

          if (sub === "write") {
            const id = String(body.id ?? "");
            const data = String(body.data ?? "");
            const sess = devTerms.get(id);
            if (!sess) {
              res.statusCode = 404;
              res.end(JSON.stringify({ error: "Terminal session not found." }));
              return;
            }
            const b64 = Buffer.from(data, "utf8").toString("base64");
            sess.proc.stdin.write(`${JSON.stringify({ t: "d", d: b64 })}\n`);
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          if (sub === "resize") {
            const id = String(body.id ?? "");
            const cols = Math.max(20, Math.min(500, Number(body.cols) || 80));
            const rows = Math.max(5, Math.min(200, Number(body.rows) || 24));
            const sess = devTerms.get(id);
            if (!sess) {
              res.statusCode = 404;
              res.end(JSON.stringify({ error: "Terminal session not found." }));
              return;
            }
            sess.proc.stdin.write(`${JSON.stringify({ t: "r", c: cols, r: rows })}\n`);
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          if (sub === "kill") {
            const id = String(body.id ?? "");
            const sess = devTerms.get(id);
            if (sess) {
              try {
                sess.proc.stdin.write(`${JSON.stringify({ t: "k" })}\n`);
                sess.proc.kill("SIGTERM");
              } catch {
                // ignore
              }
              devTerms.delete(id);
            }
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          if (sub === "open-external") {
            const rawCwd = String(body.cwd ?? "").trim();
            const cwd = rawCwd && existsSync(rawCwd) ? rawCwd : homedir();
            const command = typeof body.command === "string" ? body.command.trim() : "";
            const posixDir = cwd.replace(/'/g, "'\\''");
            const shellCmd = command ? `cd '${posixDir}' && ${command}` : `cd '${posixDir}'`;
            const escaped = shellCmd.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
            execFileSync("osascript", [
              "-e",
              `tell application "Terminal"\nactivate\ndo script "${escaped}"\nend tell`,
            ]);
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          res.statusCode = 400;
          res.end(JSON.stringify({ error: `Unknown terminal action: ${sub}` }));
        } catch (e) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        }
      });
    },
  };
}
