import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import { createDevServers } from "../engine/devServers";
import { ServersPanel } from "./ServersPanel";

const g = globalThis as { isTauri?: boolean };

function setup(handler: (cmd: string, args: Record<string, unknown>) => unknown) {
  g.isTauri = true;
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  mockIPC(
    (cmd, args) => {
      calls.push({ cmd, args: args as Record<string, unknown> });
      return handler(cmd, args as Record<string, unknown>);
    },
    { shouldMockEvents: true },
  );
  const opened: string[] = [];
  render(() => (
    <ServersPanel
      project="/repo"
      store={createDevServers(() => "/repo")}
      onOpen={(u) => opened.push(u)}
      onOpenTerminal={() => undefined}
    />
  ));
  return { calls, opened };
}

const web = {
  name: "web",
  command: "npm run dev",
  status: "running",
  port: 5173,
  url: "http://localhost:5173/",
  message: "Running on port 5173.",
};

describe("ServersPanel", () => {
  afterEach(() => {
    cleanup();
    clearMocks();
    delete g.isTauri;
  });

  it("shows saved servers with their state, opens a running one and stops it", async () => {
    const { calls, opened } = setup((cmd) => {
      if (cmd === "dev_servers_view")
        return { servers: [web], configs: [], detected: [], file: "/repo/.claude/launch.json" };
      if (cmd === "dev_server_stop") return { ...web, status: "exited", message: "Stopped." };
      return null;
    });
    await waitFor(() => expect(screen.getByText("Running on port 5173.")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Open/ }));
    expect(opened).toEqual(["http://localhost:5173/"]);
    fireEvent.click(screen.getByRole("button", { name: /Stop/ }));
    await waitFor(() => expect(calls.some((c) => c.cmd === "dev_server_stop" && c.args.name === "web")).toBe(true));
  });

  it("saves and starts a server found in the project", async () => {
    let saved = false;
    const { calls } = setup((cmd) => {
      if (cmd === "dev_servers_view")
        return {
          servers: saved ? [{ ...web, status: "starting", message: "Starting on port 8000…" }] : [],
          configs: [],
          detected: saved
            ? []
            : [
                {
                  config: { name: "api", runtimeExecutable: "python3", runtimeArgs: ["-m", "uvicorn", "main:app"] },
                  source: "FastAPI app in main.py",
                },
              ],
          file: "/repo/.claude/launch.json",
        };
      if (cmd === "dev_server_save") {
        saved = true;
        return [];
      }
      if (cmd === "dev_server_start") return { ...web, status: "starting" };
      if (cmd === "dev_server_logs") return ["$ python3 -m uvicorn main:app"];
      return null;
    });
    await waitFor(() => expect(screen.getByText("python3 -m uvicorn main:app")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Start/ }));
    await waitFor(() => expect(calls.some((c) => c.cmd === "dev_server_start")).toBe(true));
    const save = calls.find((c) => c.cmd === "dev_server_save")!;
    expect((save.args.config as { name: string }).name).toBe("api");
  });

  it("says why a start failed, in the engine's words", async () => {
    setup((cmd) => {
      if (cmd === "dev_servers_view")
        return {
          servers: [{ ...web, status: "exited", message: "Not running.", url: null }],
          configs: [],
          detected: [],
          file: "/repo/.claude/launch.json",
        };
      if (cmd === "dev_server_start") throw "The server's folder /repo/web does not exist.";
      return null;
    });
    await waitFor(() => expect(screen.getByText("Not running.")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Start/ }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe("The server's folder /repo/web does not exist."),
    );
  });

  it("checks the add form before saving", async () => {
    const { calls } = setup((cmd) =>
      cmd === "dev_servers_view" ? { servers: [], configs: [], detected: [], file: "/repo/.claude/launch.json" } : [],
    );
    await waitFor(() => expect(screen.getByText(/No servers yet/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Add server/ }));
    fireEvent.input(screen.getByPlaceholderText(/Name/), { target: { value: "web" } });
    fireEvent.input(screen.getByPlaceholderText(/Command/), { target: { value: "npm run dev" } });
    fireEvent.input(screen.getByPlaceholderText(/Port/), { target: { value: "99999" } });
    fireEvent.click(screen.getByRole("button", { name: "Save server" }));
    expect(screen.getByRole("alert").textContent).toMatch(/1 to 65535/);
    fireEvent.input(screen.getByPlaceholderText(/Port/), { target: { value: "3000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save server" }));
    await waitFor(() => expect(calls.some((c) => c.cmd === "dev_server_save")).toBe(true));
    const cfg = calls.find((c) => c.cmd === "dev_server_save")!.args.config as Record<string, unknown>;
    expect(cfg).toEqual({ name: "web", runtimeExecutable: "npm run dev", port: 3000 });
  });
});
