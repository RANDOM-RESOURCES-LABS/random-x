import { describe, expect, it } from "vitest";
import { parseWakeWordCommand } from "./wakeWord";

describe("lexical wake-word scoping", () => {
  it("never triggers on plain 'random' in prose or code", () => {
    expect(parseWakeWordCommand("pick a random number")).toBeNull();
    expect(parseWakeWordCommand("random review")).toBeNull();
    expect(parseWakeWordCommand("foo@random review")).toBeNull();
  });

  it("intercepts explicit @random and /random prefixes at token boundaries", () => {
    expect(parseWakeWordCommand("@random thinking hidden")).toEqual({
      prefix: "@random",
      rawCommand: "thinking hidden",
      action: { kind: "thinking", mode: "Hidden" },
      remainder: "",
    });
    expect(parseWakeWordCommand("/random breadcrumbs off")).toEqual({
      prefix: "/random",
      rawCommand: "breadcrumbs off",
      action: { kind: "breadcrumbs", enabled: false },
      remainder: "",
    });
    expect(parseWakeWordCommand("keep working @random review")).toEqual({
      prefix: "@random",
      rawCommand: "review",
      action: { kind: "review" },
      remainder: "keep working",
    });
    expect(parseWakeWordCommand("/random goal Ship artifact surface")).toEqual({
      prefix: "/random",
      rawCommand: "goal Ship artifact surface",
      action: { kind: "goal", title: "Ship artifact surface" },
      remainder: "",
    });
  });
});
