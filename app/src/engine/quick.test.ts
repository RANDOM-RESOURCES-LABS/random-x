import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
let replies: Record<string, unknown> = {};

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args });
    const r = replies[cmd];
    return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
  },
}));

import {
  cleanCommitMessage,
  conversationTail,
  draftCommitMessage,
  lastAssistantId,
  parseSuggestions,
  suggestNextPrompts,
} from "./quick";
import type { SessionMessageInfo } from "./types";

const user = (id: string, text: string) => ({ id, type: "user", text, time: { created: 0 } }) as SessionMessageInfo;
const agent = (id: string, ...parts: Array<{ type: string; text?: string }>) =>
  ({ id, type: "assistant", content: parts, time: { created: 0 } }) as unknown as SessionMessageInfo;

beforeEach(() => {
  calls.length = 0;
  replies = {};
});

describe("conversationTail", () => {
  it("keeps person and agent text in order and skips tools and reasoning", () => {
    const tail = conversationTail([
      user("u1", "Fix the login bug"),
      agent("a1", { type: "reasoning", text: "thinking" }, { type: "tool" }, { type: "text", text: "Fixed it." }),
    ]);
    expect(tail).toBe("Person: Fix the login bug\n\nAgent: Fixed it.");
  });

  it("keeps only the newest end within the limit", () => {
    const long = "x".repeat(500);
    const tail = conversationTail([user("u1", "old"), agent("a1", { type: "text", text: long })], 100);
    expect(tail.length).toBe(100);
    expect(tail.endsWith("x")).toBe(true);
    expect(tail).not.toContain("old");
  });

  it("is empty for a conversation without text", () => {
    expect(conversationTail([agent("a1", { type: "tool" })])).toBe("");
  });
});

describe("lastAssistantId", () => {
  it("finds the newest assistant message", () => {
    expect(lastAssistantId([agent("a1"), user("u1", "hi"), agent("a2"), user("u2", "x")])).toBe("a2");
    expect(lastAssistantId([user("u1", "hi")])).toBeUndefined();
  });
});

describe("parseSuggestions", () => {
  it("strips numbering, bullets and quotes, drops duplicates, keeps three", () => {
    expect(parseSuggestions('1. Run the tests\n- "Add a README"\n* run the tests\n\n2) Ship it\n• Fourth')).toEqual([
      "Run the tests",
      "Add a README",
      "Ship it",
    ]);
  });

  it("shortens long lines and drops runaway paragraphs", () => {
    const [one, ...rest] = parseSuggestions(`${"a".repeat(120)}\n${"b".repeat(400)}`);
    expect(one.length).toBe(90);
    expect(one.endsWith("…")).toBe(true);
    expect(rest).toEqual([]);
  });
});

describe("suggestNextPrompts", () => {
  it("sends the tail as a suggest job and parses the reply", async () => {
    replies.native_engine_quick = "Run the tests\nCommit the change";
    const out = await suggestNextPrompts([user("u1", "Fix it"), agent("a1", { type: "text", text: "Done." })]);
    expect(out).toEqual(["Run the tests", "Commit the change"]);
    expect(calls).toEqual([
      { cmd: "native_engine_quick", args: { kind: "suggest", input: "Person: Fix it\n\nAgent: Done." } },
    ]);
  });

  it("asks nothing when there is no text", async () => {
    expect(await suggestNextPrompts([])).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("commit messages", () => {
  it("drafts from the staged diff", async () => {
    replies.git_diff_staged = "a.txt | 1 +\n+hello";
    replies.native_engine_quick = "```\nAdd greeting\n\nSays hello.\n```";
    expect(await draftCommitMessage("/repo")).toBe("Add greeting\n\nSays hello.");
    expect(calls[0]).toEqual({ cmd: "git_diff_staged", args: { directory: "/repo" } });
    expect(calls[1].args).toEqual({ kind: "commit", input: "a.txt | 1 +\n+hello" });
  });

  it("passes the reason through when nothing is staged", async () => {
    replies.git_diff_staged = new Error("Nothing is staged yet.");
    await expect(draftCommitMessage("/repo")).rejects.toThrow("Nothing is staged yet.");
  });

  it("refuses an empty reply", async () => {
    replies.git_diff_staged = "x";
    replies.native_engine_quick = "  ";
    await expect(draftCommitMessage("/repo")).rejects.toThrow(/no message/);
  });

  it("cleans fences", () => {
    expect(cleanCommitMessage("```text\nFix\n```")).toBe("Fix");
    expect(cleanCommitMessage("Fix")).toBe("Fix");
  });
});
