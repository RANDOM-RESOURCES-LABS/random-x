// Keys and tokens in chat (pasted by the person or printed by a model) show only their first 6 characters; a toggle
// shows the rest and a button copies it, as in Claude Code. Everything else in the text is shown as it is.

import { createSignal, For, Show, type JSX } from "solid-js";
import { Glyph } from "./glyphs";

/** Shapes of real keys: provider prefixes, JWTs, private-key headers, and long secrets after "key"/"token" words. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];

export interface TextPart {
  text: string;
  secret: boolean;
}

/** Split text into plain parts and secret parts (in order, nothing lost). */
export function splitSecrets(text: string): TextPart[] {
  const hits: Array<[number, number]> = [];
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) hits.push([m.index, m.index + m[0].length]);
  }
  // `key = <long value>` / `token: <long value>` without a known prefix.
  const labelled =
    /\b(?:api[_-]?key|secret|token|password|passwd|bearer)\b["']?\s*[:=]\s*["']?([A-Za-z0-9_\-./+]{24,})/gi;
  for (let m = labelled.exec(text); m; m = labelled.exec(text)) {
    const start = m.index + m[0].length - m[1].length;
    hits.push([start, start + m[1].length]);
  }
  if (!hits.length) return [{ text, secret: false }];
  hits.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const h of hits) {
    const last = merged[merged.length - 1];
    if (last && h[0] <= last[1]) last[1] = Math.max(last[1], h[1]);
    else merged.push([h[0], h[1]]);
  }
  const out: TextPart[] = [];
  let at = 0;
  for (const [s, e] of merged) {
    if (s > at) out.push({ text: text.slice(at, s), secret: false });
    out.push({ text: text.slice(s, e), secret: true });
    at = e;
  }
  if (at < text.length) out.push({ text: text.slice(at), secret: false });
  return out;
}

export function SecretChip(props: { value: string }): JSX.Element {
  const [shown, setShown] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked: the person can still reveal and select it.
    }
  };
  return (
    <span class="secret-chip" data-shown={shown() ? "" : undefined}>
      <code class="secret-value">{shown() ? props.value : `${props.value.slice(0, 6)}••••••`}</code>
      <button
        type="button"
        class="secret-btn"
        aria-pressed={shown()}
        aria-label={shown() ? "Hide the key" : "Show the whole key"}
        title={shown() ? "Hide" : "Show"}
        onClick={() => setShown((v) => !v)}
      >
        <Glyph name="eye" size={12} />
      </button>
      <button type="button" class="secret-btn" aria-label="Copy the key" title="Copy" onClick={() => void copy()}>
        <Glyph name={copied() ? "check" : "copy"} size={12} />
      </button>
    </span>
  );
}

/** Text with any keys in it masked. */
export function SecretText(props: { text: string }): JSX.Element {
  return (
    <For each={splitSecrets(props.text)}>
      {(p) => (
        <Show when={p.secret} fallback={<>{p.text}</>}>
          <SecretChip value={p.text} />
        </Show>
      )}
    </For>
  );
}
