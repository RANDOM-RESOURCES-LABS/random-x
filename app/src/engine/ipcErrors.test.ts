// The desktop shell rejects with plain strings, and screens show `e.message` (or a generic sentence when there is
// none). Every call must go through platform/ipc.ts (or the bridge, which uses it) so the engine's words survive.

import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asError, invoke } from "../platform/ipc";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p);
    return /\.tsx?$/.test(name) && !/\.test\./.test(name) ? [p] : [];
  });
}

describe("shell errors", () => {
  afterEach(() => clearMocks());

  it("keep the engine's own words", async () => {
    mockIPC(() => {
      throw "The server's folder /repo/web does not exist.";
    });
    await expect(invoke("dev_server_start")).rejects.toThrow("The server's folder /repo/web does not exist.");
    expect(asError({ message: "from an object" }).message).toBe("from an object");
    expect(asError(undefined, "git_status").message).toBe("git_status did not work.");
  });

  it("only the wrapper and the bridge call the shell directly", () => {
    const allowed = new Set(["src/platform/ipc.ts", "src/engine/bridge.ts", "src/ui/perfLog.ts"]);
    const direct = files("src").filter(
      (p) =>
        !allowed.has(p) &&
        /import \{[^}]*\binvoke\b[^}]*\} from "@tauri-apps\/api\/core"/.test(readFileSync(p, "utf8")),
    );
    expect(direct).toEqual([]);
  });
});
