// Stream formatter bound to Thinking state ('Verbose', 'Folded', 'Hidden'), reactive tool invocation visibility,
// and the ephemeral session-override injection pipeline (takes precedence over global Settings for the active thread
// without modifying core application state or localStorage).

import { createStore, produce } from "solid-js/store";
import type { ThinkingDisplay } from "../settings/settings";
import type { SessionMessageAssistant, SessionMessageAssistantTool } from "./types";

export type ToolStreamMode = "auto" | "expanded" | "collapsed";

export interface SessionThreadOverrides {
  thinking?: ThinkingDisplay;
  toolStream?: ToolStreamMode;
  visual_breadcrumbs?: boolean;
}

export interface ResolvedThreadConfig {
  thinking: ThinkingDisplay;
  toolStream: ToolStreamMode;
  visual_breadcrumbs: boolean;
  hasOverrides: boolean;
}

export type FormattedStreamPart =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; mode: "Verbose" | "Folded"; preview: string; fullText: string; wordCount: number }
  | { kind: "tool"; tool: SessionMessageAssistantTool };

/** Detect whether a session/task is UI-oriented so `visual_breadcrumbs` defaults to true for UI tasks. */
export function inferUiTaskDefault(hints: { directory?: string; title?: string; changedFiles?: string[] }): boolean {
  const joined = [hints.title ?? "", ...(hints.changedFiles ?? [])].join(" ").toLowerCase();
  if (/\.(tsx|jsx|css|scss|html|svg|vue|svelte)\b/.test(joined)) return true;
  if (/\b(ui|screen|layout|theme|button|table|modal|canvas|browser|composer|sidebar|design|visual)\b/.test(joined))
    return true;
  return true; // Default on for workbench UI sessions unless explicitly overridden mid-session.
}

/**
 * Format assistant stream parts directly according to the active thinking state ('Verbose', 'Folded', 'Hidden').
 * - 'Hidden': suppresses reasoning tokens inline before DOM nodes are ever created.
 * - 'Folded': collapses reasoning into a single-line summary accordion preview.
 * - 'Verbose': streams the full reasoning trace.
 */
export function formatAssistantStream(
  content: SessionMessageAssistant["content"],
  thinking: ThinkingDisplay,
): FormattedStreamPart[] {
  const out: FormattedStreamPart[] = [];
  for (const part of content) {
    if (part.type === "text") {
      const text = (part as { text: string }).text;
      if (text.trim()) out.push({ kind: "text", text });
    } else if (part.type === "reasoning") {
      if (thinking === "Hidden") continue; // Swallowed inline before DOM bloat
      const fullText = (part as { text: string }).text.trim();
      if (!fullText) continue;
      const words = fullText.split(/\s+/).filter(Boolean);
      const firstLine =
        fullText
          .split(/\r?\n/)
          .find((l) => l.trim())
          ?.trim() ?? "";
      const preview = firstLine.length > 96 ? `${firstLine.slice(0, 93)}…` : firstLine;
      out.push({
        kind: "reasoning",
        mode: thinking,
        preview: preview || `${words.length} words`,
        fullText,
        wordCount: words.length,
      });
    } else if (part.type === "tool") {
      out.push({ kind: "tool", tool: part as SessionMessageAssistantTool });
    }
  }
  return out;
}

/**
 * Compute deterministic tool node open/closed state:
 * - During an active run, auto-expand streaming (`pending`/`running`) or `error` tool nodes.
 * - Once resolved (`completed`), collapse back to baseline (`expanded` => true, `auto`/`collapsed` => false)
 *   unless the user manually toggled this specific tool node.
 */
export function computeToolOpenState(input: {
  status: string;
  activeRun: boolean;
  toolStream: ToolStreamMode;
  userPinned?: boolean | null;
}): boolean {
  if (typeof input.userPinned === "boolean") return input.userPinned;
  if (input.toolStream === "expanded") return true;
  if (input.toolStream === "collapsed") return input.status === "error";
  // "auto" baseline: auto-expand streaming or failed tool nodes during active run, collapse back to baseline when resolved.
  if (input.status === "error") return true;
  if (input.activeRun && (input.status === "running" || input.status === "pending")) return true;
  return false;
}

/**
 * Ephemeral session-override injection pipeline.
 * Any UI override (thinking mode, tool stream visibility, visual_breadcrumbs)
 * applies strictly to the active thread key (`machineId:sessionID`) without mutating global Settings or localStorage.
 */
export function createSessionOverrides() {
  const [map, setMap] = createStore<Record<string, SessionThreadOverrides>>({});

  const getRaw = (threadKey: string): SessionThreadOverrides => map[threadKey] ?? {};

  const setOverride = (threadKey: string, patch: Partial<SessionThreadOverrides>) => {
    setMap(
      produce((draft) => {
        draft[threadKey] = { ...(draft[threadKey] ?? {}), ...patch };
      }),
    );
  };

  const clearOverrides = (threadKey: string) => {
    setMap(
      produce((draft) => {
        delete draft[threadKey];
      }),
    );
  };

  const resolve = (
    threadKey: string,
    globalDefaults: {
      thinking: ThinkingDisplay;
      verboseTools: boolean;
      uiTaskDefault?: boolean;
    },
  ): ResolvedThreadConfig => {
    const ov = getRaw(threadKey);
    const baselineToolStream: ToolStreamMode = globalDefaults.verboseTools ? "expanded" : "auto";
    const hasOverrides =
      ov.thinking !== undefined || ov.toolStream !== undefined || ov.visual_breadcrumbs !== undefined;
    return {
      thinking: ov.thinking ?? globalDefaults.thinking,
      toolStream: ov.toolStream ?? baselineToolStream,
      visual_breadcrumbs: ov.visual_breadcrumbs ?? globalDefaults.uiTaskDefault ?? true,
      hasOverrides,
    };
  };

  return {
    getRaw,
    setOverride,
    clearOverrides,
    resolve,
  };
}

export type SessionOverridesApi = ReturnType<typeof createSessionOverrides>;
