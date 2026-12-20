// Lexical Wake-Word Scoping:
// Enforces a discrete command boundary requiring an explicit `@random` or `/random` prefix
// (NEVER triggering on plain "random" in prose or code). Intercepts commands in-place without
// interrupting an active primary LLM stream.

export type WakeCommandAction =
  | { kind: "thinking"; mode: "Verbose" | "Folded" | "Hidden" }
  | { kind: "tools"; mode: "auto" | "expanded" | "collapsed" }
  | { kind: "breadcrumbs"; enabled: boolean }
  | { kind: "review" }
  | { kind: "artifact"; title?: string }
  | { kind: "goal"; title: string }
  | { kind: "verify" }
  | { kind: "snapshot"; label?: string }
  | { kind: "point"; label: string }
  | { kind: "borrow"; url?: string }
  | { kind: "ast"; query?: string }
  | { kind: "peers" }
  | { kind: "unknown"; raw: string };

export interface WakeWordMatch {
  prefix: "@random" | "/random";
  rawCommand: string;
  action: WakeCommandAction;
  /** Remaining non-command text, if any. */
  remainder: string;
}

/**
 * Strictly match `@random` or `/random` at a lexical token boundary (start of string or preceded by whitespace).
 * Plain "random" without `@` or `/` prefix is NEVER matched.
 */
const WAKE_RE = /(?:^|\s)(@random|\/random)(?:\s+([^\n]+))?$/i;

export function parseWakeWordCommand(input: string): WakeWordMatch | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const m = WAKE_RE.exec(trimmed);
  if (!m) return null;

  const prefix = m[1].toLowerCase() as "@random" | "/random";
  const body = (m[2] ?? "").trim();
  const remainder = trimmed.slice(0, m.index).trim();
  if (!body) return null;

  const [cmdRaw, ...rest] = body.split(/\s+/);
  const cmd = cmdRaw.toLowerCase();
  const arg = rest.join(" ").trim();

  let action: WakeCommandAction = { kind: "unknown", raw: body };

  if (cmd === "thinking") {
    const low = arg.toLowerCase();
    if (low === "verbose" || low === "expanded") action = { kind: "thinking", mode: "Verbose" };
    else if (low === "folded" || low === "collapsed") action = { kind: "thinking", mode: "Folded" };
    else if (low === "hidden" || low === "off") action = { kind: "thinking", mode: "Hidden" };
  } else if (cmd === "tools") {
    const low = arg.toLowerCase();
    if (low === "auto") action = { kind: "tools", mode: "auto" };
    else if (low === "expanded" || low === "open" || low === "verbose") action = { kind: "tools", mode: "expanded" };
    else if (low === "collapsed" || low === "compact") action = { kind: "tools", mode: "collapsed" };
  } else if (cmd === "breadcrumbs" || cmd === "visual_breadcrumbs") {
    const low = arg.toLowerCase();
    if (low === "on" || low === "true" || low === "1") action = { kind: "breadcrumbs", enabled: true };
    else if (low === "off" || low === "false" || low === "0") action = { kind: "breadcrumbs", enabled: false };
  } else if (cmd === "review" || cmd === "git") {
    action = { kind: "review" };
  } else if (cmd === "artifact" || cmd === "artifacts") {
    action = { kind: "artifact", title: arg || undefined };
  } else if (cmd === "goal" && arg) {
    action = { kind: "goal", title: arg };
  } else if (cmd === "verify" || cmd === "gate") {
    action = { kind: "verify" };
  } else if (cmd === "snapshot") {
    action = { kind: "snapshot", label: arg || undefined };
  } else if (cmd === "point" && arg) {
    action = { kind: "point", label: arg };
  } else if (cmd === "borrow") {
    action = { kind: "borrow", url: arg || undefined };
  } else if (cmd === "ast" || cmd === "symbols") {
    action = { kind: "ast", query: arg || undefined };
  } else if (cmd === "peers" || cmd === "mesh") {
    action = { kind: "peers" };
  }

  return { prefix, rawCommand: body, action, remainder };
}
