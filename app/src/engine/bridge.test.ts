import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetRemote, invoke, listen, pairRemote, remoteMode, remoteToken, sseEvents } from "./bridge";

function markRemote(on: boolean) {
  document.head.querySelector('meta[name="random-remote"]')?.remove();
  if (on) {
    const m = document.createElement("meta");
    m.name = "random-remote";
    m.content = "1";
    document.head.append(m);
  }
}

describe("remote control bridge", () => {
  beforeEach(() => markRemote(true));
  afterEach(() => {
    markRemote(false);
    forgetRemote();
    vi.unstubAllGlobals();
  });

  it("knows it was opened from a phone only when the computer marked the page", () => {
    expect(remoteMode()).toBe(true);
    markRemote(false);
    expect(remoteMode()).toBe(false);
  });

  it("pairs with the code (digits only) and keeps the token", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ token: "t0k" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await pairRemote("123 456", "My phone");
    expect(remoteToken()).toBe("t0k");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/pair");
    expect(JSON.parse(init.body as string)).toEqual({ code: "123456", name: "My phone" });
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "That code is wrong." }), { status: 401 }));
    await expect(pairRemote("000000", "x")).rejects.toThrow("That code is wrong.");
  });

  it("sends commands with the token and forgets it when the computer removed this device", async () => {
    globalThis.localStorage.setItem("random.remote.token", "abc");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify([{ id: "s1" }]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await invoke("native_engine_session_list", { archived: false })).toEqual([{ id: "s1" }]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/invoke/native_engine_session_list");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer abc");
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "Not shared." }), { status: 403 }));
    await expect(invoke("native_engine_messages", { sessionId: "s2" })).rejects.toThrow("Not shared.");
    const unpaired = vi.fn();
    globalThis.addEventListener("random-remote-unpaired", unpaired);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "Removed." }), { status: 401 }));
    await expect(invoke("native_engine_status")).rejects.toThrow("Removed.");
    expect(remoteToken()).toBeNull();
    expect(unpaired).toHaveBeenCalled();
    globalThis.removeEventListener("random-remote-unpaired", unpaired);
  });

  it("reads whole server-sent events and keeps the unfinished rest", () => {
    expect(sseEvents('data: {"a":1}\n\ndata: {"b"')).toEqual({ events: ['{"a":1}'], rest: 'data: {"b"' });
    expect(sseEvents(": keep-alive\n\ndata: x\r\n\r\n").events).toEqual(["x"]);
  });

  it("streams engine events to the handler", async () => {
    globalThis.localStorage.setItem("random.remote.token", "abc");
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        const enc = new TextEncoder();
        c.enqueue(enc.encode('data: {"kind":"session.idle",'));
        c.enqueue(enc.encode('"sessionId":"s1","data":{}}\n\n'));
        c.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status: 200 })),
    );
    const got: unknown[] = [];
    const off = await listen<{ kind: string }>("native-engine-event", (e) => got.push(e.payload));
    await vi.waitFor(() => expect(got).toEqual([{ kind: "session.idle", sessionId: "s1", data: {} }]));
    off();
  });
});
