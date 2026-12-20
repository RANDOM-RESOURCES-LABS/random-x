import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { createRoot } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MARKS_KEY } from "../engine/sessions";
import type { Engine } from "../engine/store";
import type { SessionInfo } from "../engine/types";
import { createSessionActions } from "./SessionActions";
import type { MenuEntry } from "./Menu";

function fakeEngine() {
  return {
    setMarks: vi.fn(async () => undefined),
    markViewed: vi.fn(async () => undefined),
    setArchived: vi.fn(async () => undefined),
    deleteSession: vi.fn(async () => undefined),
    renameSession: vi.fn(async () => undefined),
  };
}

const session = (over: Partial<SessionInfo> = {}): SessionInfo =>
  ({
    id: "s1",
    title: "Fix login",
    time: { created: 1, updated: 2 },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...over,
  }) as unknown as SessionInfo;

const labels = (list: MenuEntry[]) => list.flatMap((e) => ("label" in e && e.kind !== "label" ? [e.label] : []));
const pick = (list: MenuEntry[], label: string) => {
  const e = list.find((x) => "label" in x && x.label === label);
  if (!e || !("onSelect" in e)) throw new Error(`no ${label}`);
  e.onSelect();
};
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("session actions", () => {
  afterEach(cleanup);

  it("offers Pin/Star or Unpin/Unstar from the session's marks, and keeps them in the engine", async () => {
    const engine = fakeEngine();
    await createRoot(async (dispose) => {
      const a = createSessionActions(engine as unknown as Engine, {
        onRemoved: () => undefined,
        sections: () => [],
        openSplit: () => undefined,
        closeSplit: () => undefined,
        openStack: () => undefined,
        addToStack: () => undefined,
      });
      const plain = a.entries({ machineId: "m", session: session() }, "done", null);
      expect(labels(plain)).toEqual([
        "Pin",
        "Star",
        "Open in split view",
        "Open in stacked view",
        "Add to stack",
        "Nest under…",
        "Rename…",
        "Mark as unread",
        "Archive",
        "Delete…",
      ]);
      pick(plain, "Pin");
      expect(engine.setMarks).toHaveBeenCalledWith("m", "s1", { pinned: true });

      const marked = a.entries(
        {
          machineId: "m",
          session: session({
            metadata: { [MARKS_KEY]: { pinned: true, starred: true } },
            time: { created: 1, updated: 2, idle: 5 },
          } as Partial<SessionInfo>),
        },
        "failed",
        null,
      );
      expect(labels(marked)).toEqual([
        "Unpin",
        "Unstar",
        "Open in split view",
        "Open in stacked view",
        "Add to stack",
        "Nest under…",
        "Rename…",
        "Mark as read",
        "Mark as completed",
        "Archive",
        "Delete…",
      ]);
      pick(marked, "Mark as read");
      expect(engine.markViewed).toHaveBeenCalledWith("m", "s1");
      pick(marked, "Mark as completed");
      expect(engine.setMarks).toHaveBeenLastCalledWith("m", "s1", expect.objectContaining({ unread: false }));
      dispose();
    });
  });

  it("archives and tells the app the session left the list", async () => {
    const engine = fakeEngine();
    const removed = vi.fn();
    await createRoot(async (dispose) => {
      const a = createSessionActions(engine as unknown as Engine, {
        onRemoved: removed,
        sections: () => [],
        openSplit: () => undefined,
        closeSplit: () => undefined,
        openStack: () => undefined,
        addToStack: () => undefined,
      });
      pick(a.entries({ machineId: "m", session: session() }, "done", null), "Archive");
      await flush();
      expect(engine.setArchived).toHaveBeenCalledWith("m", "s1", true);
      expect(removed).toHaveBeenCalledWith("m", "s1");
      dispose();
    });
  });

  it("asks before deleting, and says so plainly when the engine refuses", async () => {
    const engine = fakeEngine();
    engine.deleteSession.mockRejectedValueOnce(new Error("That machine is not connected right now."));
    let a!: ReturnType<typeof createSessionActions>;
    render(() => {
      a = createSessionActions(engine as unknown as Engine, {
        onRemoved: () => undefined,
        sections: () => [],
        openSplit: () => undefined,
        closeSplit: () => undefined,
        openStack: () => undefined,
        addToStack: () => undefined,
      });
      return <a.Dialogs />;
    });
    pick(a.entries({ machineId: "m", session: session() }, "done", null), "Delete…");
    expect(await screen.findByRole("dialog", { name: "Delete this session?" })).toBeTruthy();
    expect(engine.deleteSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(engine.deleteSession).toHaveBeenCalledWith("m", "s1");
    expect((await screen.findByRole("alert")).textContent).toMatch(/not connected right now/);
  });

  it("moves on as soon as the session is deleted, without waiting for its folder to be tidied", async () => {
    const engine = fakeEngine();
    let failCleanup!: (e: Error) => void;
    const cleanupDone = new Promise<void>((_, reject) => (failCleanup = reject));
    engine.deleteSession.mockResolvedValueOnce({ cleanup: cleanupDone } as never);
    const removed = vi.fn();
    let a!: ReturnType<typeof createSessionActions>;
    render(() => {
      a = createSessionActions(engine as unknown as Engine, {
        onRemoved: removed,
        sections: () => [],
        openSplit: () => undefined,
        closeSplit: () => undefined,
        openStack: () => undefined,
        addToStack: () => undefined,
      });
      return <a.Dialogs />;
    });
    pick(a.entries({ machineId: "m", session: session() }, "done", null), "Delete…");
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await flush();
    expect(removed).toHaveBeenCalledWith("m", "s1");
    // The folder could not be removed: said plainly afterwards.
    failCleanup(new Error("The No folder files in /x could not be removed. Delete that folder by hand."));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Delete that folder by hand/);
  });

  it("will not save an empty name", async () => {
    const engine = fakeEngine();
    let a!: ReturnType<typeof createSessionActions>;
    render(() => {
      a = createSessionActions(engine as unknown as Engine, {
        onRemoved: () => undefined,
        sections: () => [],
        openSplit: () => undefined,
        closeSplit: () => undefined,
        openStack: () => undefined,
        addToStack: () => undefined,
      });
      return <a.Dialogs />;
    });
    pick(a.entries({ machineId: "m", session: session() }, "done", null), "Rename…");
    const input = (await screen.findByRole("textbox", { name: "Name" })) as HTMLInputElement;
    expect(input.value).toBe("Fix login");
    fireEvent.input(input, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert").textContent).toBe("Give the session a name.");
    expect(engine.renameSession).not.toHaveBeenCalled();
    fireEvent.input(input, { target: { value: "Fix the login page" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(engine.renameSession).toHaveBeenCalledWith("m", "s1", "Fix the login page");
  });
});
