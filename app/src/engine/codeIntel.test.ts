import { describe, expect, it } from "vitest";
import { indexSourceFile, parseAdrsFromMarkdown, retrieveTargetedContext } from "./codeIntel";

describe("AST symbol indexing and targeted context retrieval", () => {
  it("indexes Python classes, methods, functions, constants, imports and calls", () => {
    const py = indexSourceFile(
      "app/scanner.py",
      `"""Network scanner.

def not_a_function(): this line is inside the module docstring
"""
from app.config import load_config, Settings as S
import socket

MAX_HOSTS = 254
timeout = 2


class Scanner:
    """Pings hosts."""

    def __init__(self, cfg):
        self.cfg = cfg

    def scan(self, subnet):
        hosts = expand(subnet)
        return [self._ping(h) for h in hosts]

    def _ping(self, host):
        return socket.create_connection((host, 80), timeout)


async def run():
    cfg = load_config()
    await Scanner(cfg).scan("10.0.0.0/24")
`,
    );
    const byName = Object.fromEntries(py.symbols.map((s) => [s.name, s]));
    expect(py.symbols.map((s) => s.name)).toEqual(["MAX_HOSTS", "Scanner", "__init__", "scan", "_ping", "run"]);
    expect(byName.Scanner.kind).toBe("class");
    expect(byName.scan.kind).toBe("method");
    expect(byName.scan.id).toBe("app/scanner.py#Scanner.scan");
    expect(byName.run.kind).toBe("function");
    expect(byName.MAX_HOSTS.kind).toBe("const");
    expect(byName._ping.exported).toBe(false);
    // The class ends at its last method's last line, not at the next top-level def.
    expect(byName.Scanner.endLine).toBe(23);
    expect(byName.scan.startLine).toBe(18);
    expect(byName.scan.endLine).toBe(20);
    expect(py.references.filter((r) => r.kind === "import").map((r) => r.symbolName)).toEqual([
      "load_config",
      "S",
      "socket",
    ]);
    const callsOf = (id: string) => py.calls.filter((c) => c.callerId === id).map((c) => c.calleeName);
    expect(callsOf("app/scanner.py#Scanner.scan")).toEqual(["expand", "_ping"]);
    expect(callsOf("app/scanner.py#run")).toEqual(["load_config", "Scanner", "scan"]);
  });
  it("extracts TypeScript definitions, imports, call graphs, and Rust Tauri commands", () => {
    const tsFile = indexSourceFile(
      "src/engine/auth.ts",
      `import { helper } from "./util";
export interface AuthState { ok: boolean; }
export function verifyToken(raw: string): boolean {
  return helper(raw);
}`,
    );
    expect(tsFile.symbols.map((s) => s.name)).toEqual(["AuthState", "verifyToken"]);
    expect(tsFile.calls.some((c) => c.callerId === "src/engine/auth.ts#verifyToken" && c.calleeName === "helper")).toBe(
      true,
    );

    const utilFile = indexSourceFile(
      "src/engine/util.ts",
      `export function helper(v: string) { return v.length > 0; }`,
    );
    const rustFile = indexSourceFile(
      "src-tauri/src/git.rs",
      `#[tauri::command]\npub fn git_status() -> String { String::new() }`,
    );
    expect(rustFile.symbols[0]).toMatchObject({ name: "git_status", kind: "command", exported: true });

    const adrs = parseAdrsFromMarkdown("- D28 (2026-12-12, owner): Typed JSON agent contracts and token scopes.");
    expect(adrs[0].id).toBe("D28");

    const ctx = retrieveTargetedContext({
      query: "verifyToken D28",
      files: [tsFile, utilFile, rustFile],
      memory: {
        gitChurn: { "src/engine/auth.ts": 10 },
        adrs,
        failures: [
          {
            id: "f1",
            file: "src/engine/auth.ts",
            phase: "verification.gate",
            summary: "verifyToken timeout",
            timestamp: 1,
          },
        ],
      },
      budgetTokens: 1200,
    });

    expect(ctx.slices.some((s) => s.kind === "symbol" && s.title.includes("verifyToken"))).toBe(true);
    expect(ctx.slices.some((s) => s.kind === "call-neighbor" && s.title.includes("helper"))).toBe(true);
    expect(ctx.slices.some((s) => s.kind === "adr" && s.title.includes("D28"))).toBe(true);
    expect(ctx.slices.some((s) => s.kind === "failure-pattern")).toBe(true);
  });
});
