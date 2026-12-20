import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { keepUnchanged, sameData } from "../engine/sessionView";
import type { SessionMessageInfo } from "../engine/types";
import { SaveFileButton } from "./SaveFile";
import { VirtualList } from "./VirtualTimeline";

afterEach(cleanup);

const msg = (id: string, created: number, text = id) =>
  ({ id, type: "user", text, time: { created }, files: [] }) as unknown as SessionMessageInfo;

describe("chat rows stay mounted (pictures vanished while scrolling)", () => {
  it("keeps the earlier object for messages that did not change", () => {
    const prev = [msg("a", 1), msg("b", 2)];
    const sameAgain = [msg("a", 1), msg("b", 2)];
    expect(keepUnchanged(prev, sameAgain)).toBe(prev);

    const edited = [msg("a", 1), msg("b", 2, "changed"), msg("c", 3)];
    const out = keepUnchanged(prev, edited);
    expect(out[0]).toBe(prev[0]);
    expect(out[1]).toBe(edited[1]);
    expect(out[2]).toBe(edited[2]);

    const olderAdded = [msg("z", 0), ...sameAgain];
    const out2 = keepUnchanged(prev, olderAdded);
    expect(out2[1]).toBe(prev[0]);
    expect(out2[2]).toBe(prev[1]);
  });

  it("compares message data deeply", () => {
    expect(sameData({ a: [1, { b: "x" }] }, { a: [1, { b: "x" }] })).toBe(true);
    expect(sameData({ a: [1, { b: "x" }] }, { a: [1, { b: "y" }] })).toBe(false);
    expect(sameData({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(sameData([1], { 0: 1 })).toBe(false);
    expect(sameData(null, {})).toBe(false);
  });

  it("does not rebuild a row on scroll or when older messages are added above it", () => {
    const items = Array.from({ length: 120 }, (_, i) => msg(`m${i}`, i + 1));
    const [list, setList] = createSignal(items);
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "clientHeight", { value: 600, configurable: true });
    document.body.append(scroller);
    let mounts = 0;
    render(() => (
      <VirtualList
        items={list()}
        scroller={() => scroller}
        renderItem={(m, idx) => {
          if (m.id === "m2") mounts++;
          return <p data-testid={m.id}>{`${m.id}@${idx()}`}</p>;
        }}
      />
    ));
    expect(screen.getByTestId("m2").textContent).toBe("m2@2");
    expect(mounts).toBe(1);

    // A small scroll that moves the window's end but keeps m2 inside it.
    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);
    expect(screen.getByTestId("m2")).toBeTruthy();
    expect(mounts).toBe(1);

    // An older page arrives: m2 keeps its row and its index follows.
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    setList([
      msg("old", 0),
      ...keepUnchanged(
        items,
        items.map((m) => ({ ...m }) as SessionMessageInfo),
      ),
    ]);
    expect(screen.getByTestId("m2").textContent).toBe("m2@3");
    expect(mounts).toBe(1);
    scroller.remove();
  });

  it("mounts only the bottom slice when opening a big chat at the bottom (no top→bottom double mount)", () => {
    const items = Array.from({ length: 80 }, (_, i) => msg(`b${i}`, i + 1));
    const scroller = document.createElement("div");
    Object.defineProperty(scroller, "clientHeight", { value: 600, configurable: true });
    document.body.append(scroller);
    const mountedIds: string[] = [];
    render(() => (
      <VirtualList
        items={items}
        scroller={() => scroller}
        startAtBottom={true}
        renderItem={(m, idx) => {
          mountedIds.push(m.id);
          return <p data-testid={m.id}>{`${m.id}@${idx()}`}</p>;
        }}
      />
    ));
    expect(screen.getByTestId("b79").textContent).toBe("b79@79");
    expect(mountedIds.includes("b0")).toBe(false);
    expect(mountedIds.includes("b10")).toBe(false);
    scroller.remove();
  });
});

describe("saving a picture from the chat", () => {
  it("lets the browser download it outside the desktop app", () => {
    const clicked: string[] = [];
    const orig = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      clicked.push(`${this.download}|${this.href.slice(0, 22)}`);
    };
    try {
      render(() => <SaveFileButton uri="data:image/png;base64,aGVsbG8=" name="shot.png" />);
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(clicked).toEqual(["shot.png|data:image/png;base64,"]);
    } finally {
      HTMLAnchorElement.prototype.click = orig;
    }
  });
});
