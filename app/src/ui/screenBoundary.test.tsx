import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionMarks, sessionSettings } from "../engine/sessions";
import { ScreenBoundary } from "./ScreenBoundary";

afterEach(cleanup);

describe("deleting an open chat (the window froze until restart)", () => {
  it("reads no marks or settings from a session that is gone", () => {
    expect(sessionSettings(undefined)).toEqual({});
    expect(sessionMarks(undefined).pinned).toBe(false);
    expect(sessionMarks(undefined).section).toBe("");
  });

  it("shows a way back when a screen fails, and draws again on the next screen", () => {
    const [where, setWhere] = createSignal("session:a");
    const [broken, setBroken] = createSignal(true);
    const home = vi.fn();
    const Screen = () => {
      if (broken()) throw new Error("undefined is not an object (evaluating 'e.metadata')");
      return <p>Chat list</p>;
    };
    render(() => (
      <ScreenBoundary where={where()} onHome={home}>
        <Screen />
      </ScreenBoundary>
    ));
    expect(screen.getByRole("alert").textContent).toMatch(/hit a problem/);
    fireEvent.click(screen.getByRole("button", { name: "Go to Home" }));
    expect(home).toHaveBeenCalled();
    // Still broken: the message stays; fixed and moved on: the screen draws.
    setBroken(false);
    setWhere("home:");
    expect(screen.getByText("Chat list")).toBeTruthy();
  });
});
