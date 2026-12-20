import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it } from "vitest";
import type { Engine } from "../engine/store";
import { AstPanel } from "./AstPanel";

function stubEngine(counter?: { lists: number }): Engine {
  const enc = new TextEncoder();
  const files: Record<string, string> = {
    "src/app.ts": "export function startApp() {\n  return helperRun();\n}\nfunction helperRun() { return 1; }\n",
    "docs/BUILD_PLAN.md": "# Build Plan\n- D41: resizable panes and AST fix\n",
  };
  const client = {
    file: {
      list: async (opts: { path?: string }) => {
        if (!opts.path) {
          if (counter) counter.lists++;
          return {
            data: [
              { path: "src", name: "src", type: "directory" },
              { path: "docs", name: "docs", type: "directory" },
              { path: "node_modules", name: "node_modules", type: "directory" },
            ],
          };
        }
        if (opts.path === "src") return { data: [{ path: "src/app.ts", name: "app.ts", type: "file" }] };
        if (opts.path === "docs")
          return { data: [{ path: "docs/BUILD_PLAN.md", name: "BUILD_PLAN.md", type: "file" }] };
        return { data: [] };
      },
      read: async (opts: { path: string }) => enc.encode(files[opts.path] ?? ""),
    },
  };
  return {
    client: () => client,
    sync: { filesRev: () => 0 },
  } as unknown as Engine;
}

describe("AstPanel", () => {
  afterEach(() => cleanup());

  it("indexes files from { data: [...] } responses and searches symbols", async () => {
    render(() => <AstPanel engine={stubEngine()} machineId="local" directory="/repo/app" />);
    await waitFor(() => {
      expect(screen.getByText(/2 files/i)).toBeTruthy();
    });
    expect(screen.getByText(/startApp/)).toBeTruthy();
    const input = screen.getByRole("searchbox");
    fireEvent.input(input, { target: { value: "helperRun" } });
    await waitFor(() => {
      expect(screen.getByText(/helperRun/)).toBeTruthy();
    });
  });
  it("builds once and stops: a finished build does not start the next one", async () => {
    const counter = { lists: 0 };
    render(() => <AstPanel engine={stubEngine(counter)} machineId="local" directory="/repo/app" />);
    await waitFor(() => expect(screen.getByText(/2 files/i)).toBeTruthy());
    await new Promise((r) => setTimeout(r, 100));
    expect(counter.lists).toBe(1);
    expect(screen.queryByText(/Building AST index/)).toBeNull();
  });
});
