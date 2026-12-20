import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActiveToken, SuggestItem } from "../engine/composerSuggest";
import { ComposerCard } from "./ComposerCard";

function setup(suggest: (t: ActiveToken) => Promise<SuggestItem[]>) {
  const onPick = vi.fn();
  const onKeyDown = vi.fn();
  const [value, setValue] = createSignal("");
  render(() => (
    <ComposerCard
      id="box"
      label="Message"
      value={value()}
      placeholder=""
      onInput={setValue}
      onKeyDown={onKeyDown}
      onSubmit={(e) => e.preventDefault()}
      suggest={suggest}
      onSuggestPick={onPick}
      toolbar={<span />}
    />
  ));
  const box = screen.getByLabelText("Message") as HTMLTextAreaElement;
  const type = (text: string) => {
    box.value = text;
    box.setSelectionRange(text.length, text.length);
    fireEvent.input(box);
  };
  return { box, type, value, onPick, onKeyDown };
}

describe("message box suggestions", () => {
  afterEach(() => cleanup());

  it("offers files after @, picks with the keyboard and keeps Enter from sending", async () => {
    const suggest = vi.fn(async (t: ActiveToken) =>
      t.trigger === "@"
        ? [
            { id: "f:a", label: "src/app.ts", insert: "@src/app.ts" },
            { id: "f:b", label: "src/api.ts", insert: "@src/api.ts" },
          ]
        : [],
    );
    const { box, type, value, onPick, onKeyDown } = setup(suggest);
    type("open @ap");
    await waitFor(() => expect(screen.getByRole("listbox", { name: "Files" })).toBeTruthy());
    expect(suggest).toHaveBeenLastCalledWith(expect.objectContaining({ trigger: "@", query: "ap" }));
    expect(box.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1].getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(value()).toBe("open @src/api.ts ");
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "f:b" }), expect.anything());
    expect(onKeyDown).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
    // With the list closed, keys go to the box's own handler again.
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  it("lists commands after a leading / and closes on Escape", async () => {
    const { box, type } = setup(async () => [{ id: "b:compact", label: "/compact", insert: "/compact" }]);
    type("/co");
    await waitFor(() => expect(screen.getByRole("listbox", { name: "Commands" })).toBeTruthy());
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    type("plain text");
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
