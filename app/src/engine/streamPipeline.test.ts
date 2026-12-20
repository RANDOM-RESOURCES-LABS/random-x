import { createRoot } from "solid-js";
import { describe, expect, it } from "vitest";
import {
  computeToolOpenState,
  createSessionOverrides,
  formatAssistantStream,
  inferUiTaskDefault,
} from "./streamPipeline";
import type { SessionMessageAssistant } from "./types";

describe("stream formatter, tool visibility, and ephemeral session overrides", () => {
  const sampleContent = [
    { type: "reasoning", text: "First check the AST graph.\nThen verify types." },
    { type: "text", text: "Done updating." },
  ] as unknown as SessionMessageAssistant["content"];

  it("suppresses reasoning inline when Hidden, folds to single-line when Folded, and streams full trace when Verbose", () => {
    const hidden = formatAssistantStream(sampleContent, "Hidden");
    expect(hidden).toHaveLength(1);
    expect(hidden[0].kind).toBe("text");

    const folded = formatAssistantStream(sampleContent, "Folded");
    expect(folded[0]).toMatchObject({
      kind: "reasoning",
      mode: "Folded",
      preview: "First check the AST graph.",
      wordCount: 8,
    });

    const verbose = formatAssistantStream(sampleContent, "Verbose");
    expect(verbose[0]).toMatchObject({
      kind: "reasoning",
      mode: "Verbose",
      fullText: "First check the AST graph.\nThen verify types.",
    });
  });

  it("auto-expands streaming or failed tools during an active run and collapses resolved tools back to baseline", () => {
    expect(computeToolOpenState({ status: "running", activeRun: true, toolStream: "auto" })).toBe(true);
    expect(computeToolOpenState({ status: "error", activeRun: false, toolStream: "auto" })).toBe(true);
    expect(computeToolOpenState({ status: "completed", activeRun: true, toolStream: "auto" })).toBe(false);
    expect(computeToolOpenState({ status: "completed", activeRun: false, toolStream: "expanded" })).toBe(true);
    expect(computeToolOpenState({ status: "completed", activeRun: false, toolStream: "auto", userPinned: true })).toBe(
      true,
    );
  });

  it("injects ephemeral per-thread overrides without modifying global settings", () => {
    createRoot((dispose) => {
      const overrides = createSessionOverrides();
      const defaults = { thinking: "Verbose" as const, verboseTools: false };

      expect(overrides.resolve("m:s1", defaults)).toMatchObject({
        thinking: "Verbose",
        toolStream: "auto",
        visual_breadcrumbs: true,
        hasOverrides: false,
      });

      overrides.setOverride("m:s1", { thinking: "Hidden", toolStream: "expanded", visual_breadcrumbs: false });
      expect(overrides.resolve("m:s1", defaults)).toMatchObject({
        thinking: "Hidden",
        toolStream: "expanded",
        visual_breadcrumbs: false,
        hasOverrides: true,
      });
      // Other threads remain unaffected
      expect(overrides.resolve("m:s2", defaults).thinking).toBe("Verbose");
      expect(inferUiTaskDefault({ title: "Fix CSS table layout" })).toBe(true);
      dispose();
    });
  });
});
