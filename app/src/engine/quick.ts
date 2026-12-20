// Quick helper-model jobs (Settings → Engine & safety → Helper model): next-prompt suggestions after a turn and
// commit messages for staged changes. The desktop app's built-in engine runs them (`native_engine_quick`), with the
// helper model when one is set and the default model otherwise.

import { invoke } from "../platform/ipc";
import { desktop } from "./platform";
import type { SessionMessageInfo } from "./types";

/** How much of the conversation's end the helper sees. */
export const TAIL_CHARS = 6000;
export const MAX_SUGGESTIONS = 3;
export const MAX_SUGGESTION_CHARS = 90;

type QuickKind = "suggest" | "commit" | "complete";

export function quickAvailable(): boolean {
  return desktop();
}

export async function runQuick(kind: QuickKind, input: string): Promise<string> {
  if (!quickAvailable()) throw new Error("Helper model jobs run in the desktop app.");
  return invoke<string>("native_engine_quick", { kind, input });
}

/** The conversation's end as plain text ("Person: …" / "Agent: …"), newest last, at most `max` characters. */
export function conversationTail(messages: readonly SessionMessageInfo[], max = TAIL_CHARS): string {
  const lines: string[] = [];
  let size = 0;
  for (let i = messages.length - 1; i >= 0 && size < max; i--) {
    const m = messages[i];
    let line = "";
    if (m.type === "user") {
      const t = m.text.trim();
      if (t) line = `Person: ${t}`;
    } else if (m.type === "assistant") {
      const t = m.content
        .filter((c) => c.type === "text")
        .map((c) => (c as { text: string }).text.trim())
        .filter(Boolean)
        .join("\n");
      if (t) line = `Agent: ${t}`;
    }
    if (!line) continue;
    lines.unshift(line);
    size += line.length + 2;
  }
  const text = lines.join("\n\n");
  return text.length > max ? text.slice(text.length - max) : text;
}

/** The id of the newest assistant message, so one finished turn is asked about once. */
export function lastAssistantId(messages: readonly SessionMessageInfo[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type === "assistant") return m.id;
  }
  return undefined;
}

/** Clean the helper's reply into at most three short prompts: no numbering, bullets, quotes or duplicates. */
export function parseSuggestions(raw: string): string[] {
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const clean = line
      .trim()
      .replace(/^(?:[-*•]|\d+[.)])\s*/, "")
      .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "")
      .trim();
    if (!clean || clean.length > MAX_SUGGESTION_CHARS * 2) continue;
    const short =
      clean.length > MAX_SUGGESTION_CHARS ? `${clean.slice(0, MAX_SUGGESTION_CHARS - 1).trimEnd()}…` : clean;
    if (out.some((s) => s.toLowerCase() === short.toLowerCase())) continue;
    out.push(short);
    if (out.length === MAX_SUGGESTIONS) break;
  }
  return out;
}

export async function suggestNextPrompts(messages: readonly SessionMessageInfo[]): Promise<string[]> {
  const tail = conversationTail(messages);
  if (!tail) return [];
  return parseSuggestions(await runQuick("suggest", tail));
}

/** Strip code fences the model may wrap the message in. */
export function cleanCommitMessage(raw: string): string {
  return raw
    .trim()
    .replace(/^```[a-z]*\n?/i, "")
    .replace(/\n?```$/, "")
    .trim();
}

/** Draft a commit message for the staged changes of a folder on this computer. */
export async function draftCommitMessage(directory: string): Promise<string> {
  if (!quickAvailable()) throw new Error("Drafting commit messages works in the desktop app.");
  const diff = await invoke<string>("git_diff_staged", { directory });
  const msg = cleanCommitMessage(await runQuick("commit", diff));
  if (!msg) throw new Error("The helper model sent no message. Try again or write one yourself.");
  return msg;
}
