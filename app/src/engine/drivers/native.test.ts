import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentModel, createNativeClientAdapter, createNativeDriver, toMessages, toPermissionRequest } from "./native";

const g = globalThis as { isTauri?: boolean };

describe("NativeDriver (D38 N1/N2)", () => {
  beforeEach(() => {
    g.isTauri = true;
  });

  afterEach(() => {
    clearMocks();
    delete g.isTauri;
  });

  it("shows a tool call cut off by a restart as stopped, and the last one as still running", () => {
    const call = (id: string) => [{ id, function: { name: "shell", arguments: "{}" } }];
    const msgs = toMessages([
      { id: "a1", sessionId: "s", role: "assistant", text: "", toolCalls: call("c1"), createdAt: 1 },
      { id: "u2", sessionId: "s", role: "user", text: "again", createdAt: 2 },
      { id: "a2", sessionId: "s", role: "assistant", text: "", toolCalls: call("c2"), createdAt: 3 },
    ]) as unknown as Array<{ time: { completed?: number }; content: Array<{ state: { status: string } }> }>;
    expect(msgs[0].content[0].state.status).toBe("error");
    expect(msgs[0].time.completed).toBe(1);
    expect(msgs[2].content[0].state.status).toBe("running");
  });

  it("turns the engine's permission request into the card's shape", () => {
    expect(
      toPermissionRequest({ id: "p1", sessionId: "s1", action: "computer", resource: "click", message: "Allow?" }),
    ).toEqual({
      id: "p1",
      sessionID: "s1",
      action: "computer",
      resources: ["click"],
      save: ["click"],
      message: "Allow?",
    });
    expect(toPermissionRequest({ id: "p2", sessionId: "s1", action: "shell", resource: "*" })).toMatchObject({
      resources: [],
      save: ["shell"],
    });
  });

  it("loads a session from its end, page by page", async () => {
    const calls: unknown[] = [];
    mockIPC((cmd, args) => {
      if (cmd === "native_engine_messages_page") {
        calls.push(args);
        return (args as { before: string | null }).before
          ? { messages: [{ id: "u1", sessionId: "s", role: "user", text: "first", createdAt: 1 }], next: null }
          : { messages: [{ id: "u9", sessionId: "s", role: "user", text: "latest", createdAt: 9 }], next: "u9" };
      }
      return null;
    });
    const client = createNativeClientAdapter() as unknown as {
      message: {
        list: (i: { sessionID: string; limit?: number; cursor?: string | null }) => Promise<{
          data: Array<{ id: string }>;
          cursor: { next: string | null };
        }>;
      };
    };
    const first = await client.message.list({ sessionID: "s", limit: 80 });
    expect(first.data.map((m) => m.id)).toEqual(["u9"]);
    expect(first.cursor.next).toBe("u9");
    const older = await client.message.list({ sessionID: "s", limit: 80, cursor: first.cursor.next });
    expect(older.data.map((m) => m.id)).toEqual(["u1"]);
    expect(older.cursor.next).toBeNull();
    expect(calls).toEqual([
      { sessionId: "s", limit: 80, before: null },
      { sessionId: "s", limit: 80, before: "u9" },
    ]);
  });

  it("reports only sessions with a running turn as active", async () => {
    const dto = (id: string) => ({
      id,
      title: id,
      directory: "/repo",
      agent: "build",
      archived: false,
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    });
    mockIPC((cmd) => {
      if (cmd === "native_engine_active") return ["b"];
      if (cmd === "native_engine_session_list") return [dto("a"), dto("b"), dto("c")];
      return null;
    });
    const client = createNativeClientAdapter() as unknown as {
      session: { active: () => Promise<Record<string, unknown>> };
    };
    expect(Object.keys(await client.session.active())).toEqual(["b"]);
  });

  it("saves provider keys in the keychain and shows them as the engine's key store", async () => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "native_engine_providers")
        return [
          { id: "anthropic", name: "Claude", configured: true, keySaved: true },
          { id: "gateway", name: "Gateway", configured: true, keySaved: false },
        ];
      if (cmd === "native_engine_provider_key_set") return 4;
      return null;
    });
    const client = createNativeClientAdapter() as unknown as {
      integration: {
        list: () => Promise<{ data: Array<{ id: string; connections: Array<{ type: string; id: string }> }> }>;
        connect: { key: (i: { integrationID: string; key: string }) => Promise<unknown> };
      };
      credential: { remove: (i: { credentialID: string }) => Promise<unknown> };
    };
    const list = await client.integration.list();
    expect(list.data[0].connections).toEqual([
      expect.objectContaining({ type: "credential", id: "keychain:anthropic" }),
    ]);
    expect(list.data[1].connections).toEqual([]);
    await client.integration.connect.key({ integrationID: "anthropic", key: "sk-test-key-123" });
    await client.credential.remove({ credentialID: "keychain:anthropic" });
    expect(calls.filter((c) => c.cmd.startsWith("native_engine_provider_key"))).toEqual([
      { cmd: "native_engine_provider_key_set", args: { providerId: "anthropic", key: "sk-test-key-123" } },
      { cmd: "native_engine_provider_key_remove", args: { providerId: "anthropic" } },
    ]);
  });

  it("lists each agent's model so a routing change can be seen to take effect", async () => {
    mockIPC((cmd) => {
      if (cmd === "native_engine_agents")
        return [
          { id: "build", description: "", mode: "primary", model: "gateway/nvidia/coder-large" },
          { id: "explore", description: "", mode: "subagent" },
        ];
      return null;
    });
    const res = await createNativeDriver().agent.list({ location: { directory: "/repo" } });
    const [build, explore] = res.data as unknown as Array<{ model?: { providerID: string; id: string } }>;
    expect(build.model).toEqual({ providerID: "gateway", id: "nvidia/coder-large" });
    expect(explore.model).toBeUndefined();
    expect(agentModel("nope")).toBeNull();
    expect(agentModel("/x")).toBeNull();
  });

  it("executes session CRUD, prompt, permission reply, and file operations via Tauri IPC", async () => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "native_engine_session_create") {
        return {
          id: "nat_1",
          title: "New session",
          directory: "/repo",
          agent: "auto",
          archived: false,
          metadata: {},
          createdAt: 1000,
          updatedAt: 1000,
        };
      }
      if (cmd === "native_engine_session_list") {
        return [
          {
            id: "nat_1",
            title: "New session",
            directory: "/repo",
            agent: "auto",
            archived: false,
            metadata: {},
            createdAt: 1000,
            updatedAt: 1000,
          },
        ];
      }
      if (cmd === "native_engine_file_read") return [104, 105];
      if (cmd === "native_engine_permission_reply") return true;
      if (cmd === "native_engine_providers") return [{ id: "anthropic", name: "Anthropic", configured: true }];
      if (cmd === "native_engine_models")
        return [{ id: "claude-sonnet-4-5", providerID: "anthropic", name: "Claude Sonnet 4.5" }];
      if (cmd === "native_engine_model_default") return { id: "claude-sonnet-4-5", providerID: "anthropic" };
      if (cmd === "native_engine_session_diff") return [{ file: "src/app.ts", additions: 4, deletions: 1 }];
      if (cmd === "native_engine_session_get")
        return {
          id: "nat_1",
          title: "x",
          directory: "/repo",
          agent: "auto",
          archived: false,
          metadata: {},
          createdAt: 1,
          updatedAt: 1,
        };
      if (cmd === "native_engine_mcp_status") return [];
      if (cmd === "native_engine_messages" || cmd === "native_engine_messages_page") {
        const list = [
          { id: "m1", sessionId: "nat_1", role: "user", text: "Hi", createdAt: 1000 },
          {
            id: "m2",
            sessionId: "nat_1",
            role: "tool",
            text: "ok",
            toolName: "write",
            toolCallId: "c1",
            createdAt: 1001,
          },
          {
            id: "m3",
            sessionId: "nat_1",
            role: "assistant",
            text: "",
            toolCalls: [
              {
                id: "c2",
                function: { name: "todo_write", arguments: '{"todos":[{"content":"a","status":"pending"}]}' },
              },
            ],
            createdAt: 1002,
          },
          {
            id: "m4",
            sessionId: "nat_1",
            role: "tool",
            text: "Error: boom",
            toolName: "todo_write",
            toolCallId: "c2",
            status: "error",
            createdAt: 1003,
          },
          { id: "m5", sessionId: "nat_1", role: "summary", text: "## Objective", keepFrom: "m3", createdAt: 1004 },
        ];
        return cmd === "native_engine_messages_page" ? { messages: list, next: null } : list;
      }
      return undefined;
    });

    const driver = createNativeDriver();
    expect(driver.kind).toBe("native");

    const s = await driver.session.create({ location: { directory: "/repo" }, agent: "auto" });
    expect(s.id).toBe("nat_1");

    const listed = await driver.session.list();
    expect(listed.data.map((x) => x.id)).toEqual(["nat_1"]);

    await driver.session.prompt({ sessionID: "nat_1", text: "Hello native" });
    expect(calls.some((c) => c.cmd === "native_engine_prompt")).toBe(true);

    const bytes = await driver.file.read({ location: { directory: "/repo" }, path: "a.txt" });
    expect(new TextDecoder().decode(bytes)).toBe("hi");

    const ok = await driver.permission.reply({ requestID: "perm_1", decision: "once" });
    expect(ok).toBe(true);

    const providers = await driver.provider.list({ location: { directory: "/repo" } });
    expect(providers.data).toEqual([{ id: "anthropic", name: "Anthropic", configured: true }]);

    const models = await driver.model.list({ location: { directory: "/repo" } });
    expect(models.data).toHaveLength(1);
    expect(models.data[0]).toMatchObject({ id: "claude-sonnet-4-5", enabled: true, status: "active" });

    const def = await driver.model.default({ location: { directory: "/repo" } });
    expect(def.data).toEqual({ id: "claude-sonnet-4-5", providerID: "anthropic" });

    const diff = await driver.session.diff({ sessionID: "nat_1" });
    expect(diff).toHaveLength(1);

    const msgs = await driver.session.messages({ sessionID: "nat_1" });
    expect(msgs.data).toHaveLength(4);
    const folded = msgs.data[2] as unknown as {
      content: Array<{
        type: string;
        name: string;
        state: { status: string; input: unknown; error?: { message: string } };
      }>;
    };
    expect(folded.content[0]).toMatchObject({
      type: "tool",
      name: "todo_write",
      state: { status: "error", input: { todos: [{ content: "a", status: "pending" }] }, error: { message: "boom" } },
    });
    expect(msgs.data[3]).toMatchObject({ type: "compaction", status: "completed", summary: "## Objective" });
    expect(msgs.data[0]).toMatchObject({ type: "user", text: "Hi" });
    expect(
      (msgs.data[1] as unknown as { type: string; content: Array<{ type: string; name?: string }> }).content[0],
    ).toMatchObject({
      type: "tool",
      name: "write",
    });

    const adapter = createNativeClientAdapter(driver, "/Users/demo");
    expect(await adapter.location.get()).toEqual({ directory: "/Users/demo" });
    const page = await adapter.message.list({ sessionID: "nat_1", limit: 80, order: "desc" });
    expect(page.cursor.next).toBeNull();
    expect(new TextDecoder().decode(await adapter.file.read({ location: { directory: "/repo" }, path: "a.txt" }))).toBe(
      "hi",
    );
    expect(await adapter.mcp.list({ location: { directory: "/repo" } })).toEqual({ data: [] });
    expect(await (adapter as unknown as { stats: { get: (x: unknown) => Promise<unknown> } }).stats.get({})).toBeNull();

    expect(vi.isMockFunction(mockIPC)).toBe(false);
  });

  it("tracks shell runs, combines stdout/stderr in shell.output, and records failures", async () => {
    mockIPC((cmd, args) => {
      if (cmd === "native_engine_shell") {
        const { command } = args as { directory: string; command: string };
        if (command === "fail") throw new Error("Workspace folder does not exist.");
        return { stdout: "line 1", stderr: "warn 2", exitCode: 0 };
      }
      return undefined;
    });

    const adapter = createNativeClientAdapter(createNativeDriver(), "/Users/demo");
    const created = await adapter.shell.create({ location: { directory: "/repo" }, command: "echo ok" });
    expect(created.data.id).toBe("native-sh-1");
    expect(created.data.status).toBe("exited");
    expect(created.data.exit).toBe(0);

    const listed = await adapter.shell.list({ location: { directory: "/repo" } });
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]).toMatchObject({ id: "native-sh-1", command: "echo ok", cwd: "/repo", status: "exited" });

    const got = await adapter.shell.get({ id: "native-sh-1", location: { directory: "/repo" } });
    expect(got.data).toMatchObject({ id: "native-sh-1", status: "exited", exit: 0 });

    const out = await adapter.shell.output({ id: "native-sh-1", location: { directory: "/repo" } });
    expect(out).toEqual({ data: { output: "line 1\nwarn 2" } });

    await expect(adapter.shell.create({ location: { directory: "/repo" }, command: "fail" })).rejects.toThrow(
      "Workspace folder does not exist.",
    );
    const failedOut = await adapter.shell.output({ id: "native-sh-2", location: { directory: "/repo" } });
    expect(failedOut).toEqual({ data: { output: "Workspace folder does not exist." } });

    await adapter.shell.remove({ id: "native-sh-1", location: { directory: "/repo" } });
    const afterRemove = await adapter.shell.list({ location: { directory: "/repo" } });
    expect(afterRemove.data.map((s) => s.id)).toEqual(["native-sh-2"]);
  });
});
