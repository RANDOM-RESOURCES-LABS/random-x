import { describe, expect, it } from "vitest";
import { parseDecisionCard, parseOptionLabel } from "./decisionCard";
import type { FormInfo } from "./types";

describe("decisionCard", () => {
  it("parses (Recommended) suffix case-insensitively", () => {
    expect(parseOptionLabel("SQLite (Recommended)")).toEqual({ label: "SQLite", recommended: true });
    expect(parseOptionLabel("Postgres (recommended)")).toEqual({ label: "Postgres", recommended: true });
    expect(parseOptionLabel("Redis")).toEqual({ label: "Redis", recommended: false });
  });

  it("extracts a single-choice decision card and puts recommended first", () => {
    const form = {
      id: "f1",
      sessionID: "s1",
      title: "Choose a store",
      fields: [
        {
          key: "choice",
          type: "multiselect",
          title: "Which database should we use?",
          maxItems: 1,
          options: [
            { value: "pg", label: "Postgres", description: "Managed server" },
            {
              value: "sqlite",
              label: "SQLite (Recommended)",
              description: "Zero-config local file",
              preview: "WAL mode",
            },
          ],
        },
      ],
    } as unknown as FormInfo;

    const spec = parseDecisionCard(form)!;
    expect(spec).not.toBeNull();
    expect(spec.multiple).toBe(false);
    expect(spec.question).toBe("Which database should we use?");
    expect(spec.options.map((o) => [o.value, o.label, o.recommended])).toEqual([
      ["sqlite", "SQLite", true],
      ["pg", "Postgres", false],
    ]);
    expect(spec.options[0].preview).toBe("WAL mode");
  });

  it("detects multiple-choice decision cards and returns null for multi-field forms", () => {
    const multi = {
      id: "f2",
      sessionID: "s1",
      title: "Features",
      fields: [
        {
          key: "features",
          type: "multiselect",
          options: [
            { value: "a", label: "Auth" },
            { value: "b", label: "Billing" },
          ],
        },
      ],
    } as unknown as FormInfo;
    expect(parseDecisionCard(multi)?.multiple).toBe(true);

    const generic = {
      id: "f3",
      sessionID: "s1",
      title: "Details",
      fields: [
        { key: "name", type: "string" },
        { key: "port", type: "number" },
      ],
    } as unknown as FormInfo;
    expect(parseDecisionCard(generic)).toBeNull();
  });
});
