import { describe, expect, it } from "vitest";
import {
  buildIndex,
  fileMemoryStore,
  looksSecret,
  parseEntry,
  serializeEntry,
  slug,
  titleOf,
  validateEntry,
  type MemoryFiles,
} from "./memory";

function memFiles(): MemoryFiles & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    list: async (dir) =>
      [...data.keys()].filter((k) => k.startsWith(`${dir}/`) && data.get(k)).map((k) => k.slice(dir.length + 1)),
    read: async (p) => {
      if (!data.has(p)) throw new Error("missing");
      return data.get(p)!;
    },
    write: async (p, c) => void data.set(p, c),
    remove: async (p) => void data.delete(p),
  };
}

describe("memory format (same as the native engine)", () => {
  it("round-trips an entry and builds the index line", () => {
    const raw = serializeEntry({
      name: "prefers-small-commits",
      description: "Keep commits  small\nand focused",
      type: "feedback",
      body: "One change per commit.\n**Why:** easier review.",
    });
    expect(raw).toContain("description: Keep commits small and focused");
    const e = parseEntry(raw, "prefers-small-commits.md", "project");
    expect(e).toMatchObject({ name: "prefers-small-commits", type: "feedback", scope: "project" });
    expect(e.body).toContain("**Why:**");
    expect(buildIndex([e])).toBe(
      "- [Prefers Small Commits](prefers-small-commits.md) — Keep commits small and focused\n",
    );
  });

  it("tolerates files without front matter and odd types", () => {
    expect(parseEntry("just a note", "note.md", "global")).toMatchObject({
      name: "note",
      body: "just a note",
      type: "project",
    });
    expect(parseEntry("---\nname: x\nmetadata:\n  type: weird\n---\nbody", "x.md", "global").type).toBe("project");
  });

  it("slugs, titles, validation and secret refusal", () => {
    expect(slug("  Prefers Small Commits!  ")).toBe("prefers-small-commits");
    expect(titleOf("api-host")).toBe("Api Host");
    expect(validateEntry({ name: " ", body: "x" })).toMatch(/short name/);
    expect(validateEntry({ name: "a", body: "" })).toMatch(/fact/);
    expect(validateEntry({ name: "k", body: "token: abcdefgh12345678" })).toMatch(/secret/);
    expect(looksSecret("The person likes pnpm.")).toBe(false);
  });
});

describe("file memory store", () => {
  it("saves, lists both scopes, replaces by name, deletes and keeps the index current", async () => {
    const f = memFiles();
    const store = fileMemoryStore(f, "/home/me", "/repo");
    await store.save({
      scope: "project",
      name: "Test Runner",
      description: "Uses vitest",
      type: "project",
      body: "npx vitest run",
    });
    await store.save({
      scope: "global",
      name: "tone",
      description: "Short answers",
      type: "user",
      body: "Keep replies brief.",
    });
    expect(f.data.get("/repo/.random/memory/MEMORY.md")).toBe("- [Test Runner](test-runner.md) — Uses vitest\n");
    let all = await store.list();
    expect(all.map((e) => `${e.scope}:${e.name}`).sort()).toEqual(["global:tone", "project:test-runner"]);
    await store.save({
      scope: "project",
      name: "test-runner",
      description: "Uses vitest 4",
      type: "project",
      body: "npx vitest",
    });
    all = await store.list();
    expect(all.filter((e) => e.scope === "project")).toHaveLength(1);
    expect(await store.remove("project", "test-runner")).toBe(true);
    expect(f.data.get("/repo/.random/memory/MEMORY.md")).toBe("");
    await expect(
      store.save({ scope: "project", name: "k", description: "", type: "project", body: "password=hunter2hunter2" }),
    ).rejects.toThrow(/secret/);
  });
});
