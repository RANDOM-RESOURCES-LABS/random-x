import { describe, expect, it } from "vitest";
import { modelValue, parseModelValue } from "./choices";
import { lastAgent } from "./sessionView";
import { answersToSend, checkAnswers, fieldVisible, initialAnswers } from "./forms";
import {
  filterSessions,
  latestPlan,
  patchLines,
  pinnedPlan,
  planFromMarkdown,
  planFromTodoInput,
  projectTime,
  shellOutcome,
  toolSummary,
  uniqueProjects,
  type SessionRow,
} from "./sessions";
import type { FormInfo, SessionInfo } from "./types";

const session = (id: string, updated: number): SessionInfo =>
  ({
    id,
    time: { created: 0, updated },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }) as unknown as SessionInfo;

const row = (
  id: string,
  updated: number,
  state: SessionRow["state"],
  machineId = "local",
  directory = "/a",
): SessionRow => ({
  machineId,
  session: session(id, updated),
  state,
  directory,
});

describe("filterSessions", () => {
  const rows = [
    row("old-done", 1, "done"),
    row("new-done", 9, "done"),
    row("working", 2, "working"),
    row("waiting", 3, "waiting", "forge", "/b"),
  ];
  it("puts sessions that need the person first, then working ones, then newest", () => {
    expect(filterSessions([...rows], "all", null).map((r) => r.session.id)).toEqual([
      "waiting",
      "working",
      "new-done",
      "old-done",
    ]);
  });
  it("keeps only waiting sessions for Needs you", () => {
    expect(filterSessions([...rows], "waiting", null).map((r) => r.session.id)).toEqual(["waiting"]);
  });
  it("keeps only the chosen machine and folder for This project", () => {
    expect(
      filterSessions([...rows], "project", { machineId: "forge", directory: "/b" }).map((r) => r.session.id),
    ).toEqual(["waiting"]);
    expect(filterSessions([...rows], "project", { machineId: "local", directory: "/b" })).toEqual([]);
    expect(filterSessions([...rows], "project", null)).toEqual([]);
  });
});

describe("toolSummary", () => {
  it("names the tool and its main input", () => {
    expect(toolSummary("bash", { command: "npm test\nnpm run lint" })).toBe("bash: npm test");
    expect(toolSummary("edit", { filePath: "src/app.ts", oldString: "x" })).toBe("edit: src/app.ts");
    expect(toolSummary("todo", { items: [] })).toBe("todo");
    expect(toolSummary("read", null)).toBe("read");
  });
  it("cuts long lines", () => {
    const s = toolSummary("bash", { command: "x".repeat(300) }, 40);
    expect(s).toHaveLength(40);
    expect(s.endsWith("…")).toBe(true);
  });
});

describe("patchLines", () => {
  it("marks added, removed, hunk, header and context lines", () => {
    const kinds = patchLines("--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n same\n-old\n+new\n").map((l) => l.kind);
    expect(kinds).toEqual(["meta", "meta", "hunk", "ctx", "del", "add"]);
  });
});

describe("shellOutcome", () => {
  it("says how a command ended in plain words", () => {
    expect(shellOutcome("running", undefined)).toBe("Running…");
    expect(shellOutcome("exited", 0)).toBe("Finished (exit code 0)");
    expect(shellOutcome("exited", 2)).toBe("Failed (exit code 2)");
    expect(shellOutcome("timeout", undefined)).toBe("Stopped: took too long");
    expect(shellOutcome("killed", 137)).toBe("Stopped");
  });
});

describe("projectTime", () => {
  it("prefers last use, then update, then creation", () => {
    expect(projectTime({ time: { active: 5, updated: 4, created: 1 } })).toBe(5);
    expect(projectTime({ time: { active: 0, updated: 4, created: 1 } })).toBe(4);
    expect(projectTime({ time: {} })).toBe(0);
  });
});

describe("model values", () => {
  it("round-trips provider and model, including model ids with slashes", () => {
    expect(modelValue({ providerID: "eg", id: "auto" })).toBe("eg/auto");
    expect(parseModelValue("openrouter/meta/llama")).toEqual({ providerID: "openrouter", id: "meta/llama" });
    expect(parseModelValue("")).toBeUndefined();
    expect(parseModelValue("/x")).toBeUndefined();
    expect(parseModelValue("x/")).toBeUndefined();
  });
});

describe("forms", () => {
  const form = {
    id: "f1",
    sessionID: "s1",
    title: "Deploy where?",
    fields: [
      {
        key: "target",
        type: "string",
        required: true,
        options: [
          { value: "staging", label: "Staging" },
          { value: "prod", label: "Production" },
        ],
      },
      {
        key: "reason",
        type: "string",
        required: true,
        minLength: 5,
        when: [{ key: "target", op: "eq", value: "prod" }],
      },
      { key: "replicas", type: "integer", minimum: 1, maximum: 5, default: 2 },
      { key: "notify", type: "boolean" },
      {
        key: "teams",
        type: "multiselect",
        options: [
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ],
        maxItems: 1,
      },
      { key: "secret", type: "string", hidden: true, default: "kept" },
      { key: "docs", type: "external", url: "https://example.com" },
    ],
  } as unknown as FormInfo;

  it("starts from the defaults", () => {
    expect(initialAnswers(form)).toEqual({ replicas: 2, notify: false, teams: [], secret: "kept" });
  });

  it("shows a field only when its rule holds", () => {
    const reason = form.fields[1];
    expect(fieldVisible(reason, { target: "staging" })).toBe(false);
    expect(fieldVisible(reason, { target: "prod" })).toBe(true);
    expect(fieldVisible(form.fields[5], {})).toBe(false);
  });

  it("checks required, choices, lengths, whole numbers, ranges and counts", () => {
    expect(checkAnswers(form, initialAnswers(form))).toEqual({ target: "Please answer this." });
    expect(checkAnswers(form, { target: "dev" }).target).toBe("Pick one of the choices.");
    expect(checkAnswers(form, { target: "prod" }).reason).toBe("Please answer this.");
    expect(checkAnswers(form, { target: "prod", reason: "abc" }).reason).toBe("Use at least 5 characters.");
    expect(checkAnswers(form, { target: "staging", replicas: 2.5 }).replicas).toBe("Enter a whole number.");
    expect(checkAnswers(form, { target: "staging", replicas: 9 }).replicas).toBe("Enter 5 or less.");
    expect(checkAnswers(form, { target: "staging", replicas: Number.NaN }).replicas).toBe("Enter a number.");
    expect(checkAnswers(form, { target: "staging", teams: ["a", "b"] }).teams).toBe("Pick at most 1.");
    expect(checkAnswers(form, { target: "staging", replicas: 3, teams: ["a"] })).toEqual({});
  });

  it("sends only answers of fields that show, plus hidden defaults", () => {
    const a = { ...initialAnswers(form), target: "staging", reason: "left over" };
    expect(answersToSend(form, a)).toEqual({
      target: "staging",
      replicas: 2,
      notify: false,
      teams: [],
      secret: "kept",
    });
  });
});

describe("lastAgent", () => {
  it("takes the newest agent switch or reply", () => {
    const msgs = [
      { type: "user", text: "x" },
      { type: "assistant", agent: "build" },
      { type: "agent-switched", agent: "plan" },
      { type: "shell" },
    ] as unknown as Parameters<typeof lastAgent>[0];
    expect(lastAgent(msgs)).toBe("plan");
    expect(lastAgent(msgs.slice(0, 2))).toBe("build");
    expect(lastAgent([])).toBeUndefined();
  });
});

describe("uniqueProjects", () => {
  it("keeps one entry per folder, preferring a named and then the newest record, and drops archived ones", () => {
    const list = [
      { id: "1", canonical: "/a", time: { created: 1 } },
      { id: "2", canonical: "/a", name: "A", time: { created: 0 } },
      { id: "3", canonical: "/b", time: { created: 1 } },
      { id: "4", canonical: "/b", time: { created: 5 } },
      { id: "5", canonical: "/c", time: { created: 1, archived: 2 } },
    ];
    expect(uniqueProjects(list).map((p) => p.id)).toEqual(["2", "4"]);
  });
});

describe("the agent's plan", () => {
  it("reads a todo tool's list with its statuses", () => {
    expect(
      planFromTodoInput({
        todos: [
          { content: "Read the code", status: "completed" },
          { content: "Fix the bug", status: "in_progress" },
          { title: "Test", status: "pending" },
          { content: "  ", status: "pending" },
        ],
      }),
    ).toEqual([
      { text: "Read the code", status: "completed" },
      { text: "Fix the bug", status: "in_progress" },
      { text: "Test", status: "pending" },
    ]);
    expect(planFromTodoInput({})).toBeNull();
  });
  it("reads a markdown task list but not a single stray checkbox", () => {
    expect(planFromMarkdown("Plan:\n- [x] one\n- [ ] two\n* [~] three")).toEqual([
      { text: "one", status: "completed" },
      { text: "two", status: "pending" },
      { text: "three", status: "in_progress" },
    ]);
    expect(planFromMarkdown("- [ ] only one")).toBeNull();
  });
  it("takes the newest plan in the conversation", () => {
    const msgs = [
      { type: "assistant", content: [{ type: "text", text: "- [ ] a\n- [ ] b" }] },
      { type: "user" },
      {
        type: "assistant",
        content: [{ type: "tool", name: "todowrite", state: { input: { todos: [{ content: "a", status: "done" }] } } }],
      },
      { type: "assistant", content: [{ type: "text", text: "Working on it." }] },
    ];
    expect(latestPlan(msgs)).toEqual([{ text: "a", status: "completed" }]);
    expect(latestPlan(msgs.slice(0, 2))).toHaveLength(2);
    expect(latestPlan([])).toBeNull();
  });
  it("pins only an open plan of the current turn", () => {
    const open = { type: "assistant", content: [{ type: "text", text: "- [x] a\n- [ ] b" }] };
    const done = { type: "assistant", content: [{ type: "text", text: "- [x] a\n- [x] b" }] };
    expect(pinnedPlan([{ type: "user" }, open])).toHaveLength(2);
    // Finished: it leaves the dock and stays in the chat.
    expect(pinnedPlan([{ type: "user" }, open, done])).toBeNull();
    // From an earlier turn: the next request starts clean.
    expect(pinnedPlan([open, { type: "user" }])).toBeNull();
    expect(pinnedPlan([])).toBeNull();
  });
});
