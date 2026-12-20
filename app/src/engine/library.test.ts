import { describe, expect, it } from "vitest";
import { EXTENSION_LIBRARY, isRuntimePlugin, withMcpServer, withoutMcpServer } from "./library";

describe("extension library", () => {
  it("contains valid connectors, skills, and plugins with unique ids", () => {
    const ids = EXTENSION_LIBRARY.map((i) => `${i.kind}:${i.id}`);
    expect(new Set(ids).size).toBe(ids.length);
    expect(EXTENSION_LIBRARY.some((i) => i.kind === "connector" && i.id === "context7")).toBe(true);
    expect(EXTENSION_LIBRARY.some((i) => i.kind === "skill" && i.skillMarkdown)).toBe(true);
    expect(EXTENSION_LIBRARY.some((i) => i.kind === "plugin")).toBe(true);
  });

  it("filters out runtime and bundled plugins by id or source path", () => {
    expect(isRuntimePlugin({ id: "eg-harness", source: { path: "/cfg/plugins/eg-harness" } })).toBe(true);
    expect(isRuntimePlugin({ id: "custom", source: { path: "/cfg/plugins/design-shots/index.ts" } })).toBe(true);
    expect(isRuntimePlugin({ id: "core", source: "bundled" })).toBe(true);
    expect(isRuntimePlugin({ id: "builtin:foo" })).toBe(true);
    expect(isRuntimePlugin({ id: "opencode.tool.input.repair" })).toBe(true);
    expect(isRuntimePlugin({ id: "my-user-plugin", source: { path: "/cfg/plugins/my-user-plugin" } })).toBe(false);
  });

  it("adds and removes mcp.servers entries cleanly", () => {
    const base = { model: "a/b", mcp: { servers: { existing: { command: ["x"] } } } };
    const added = withMcpServer(base, "context7", { command: ["npx", "-y", "@upstash/context7-mcp"] });
    expect((added.mcp as { servers: Record<string, unknown> }).servers).toHaveProperty("context7");
    expect((added.mcp as { servers: Record<string, unknown> }).servers).toHaveProperty("existing");

    const removed = withoutMcpServer(added, "context7");
    expect((removed.mcp as { servers: Record<string, unknown> }).servers).not.toHaveProperty("context7");
    expect((removed.mcp as { servers: Record<string, unknown> }).servers).toHaveProperty("existing");
  });
});
