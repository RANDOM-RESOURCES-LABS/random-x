import { describe, expect, it } from "vitest";
import { isSendKey, sendHint } from "./keys";

const key = (over: Partial<Parameters<typeof isSendKey>[0]> = {}) => ({
  key: "Enter",
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  isComposing: false,
  ...over,
});

describe("send key", () => {
  it("with Enter sends: Enter sends, Shift+Enter adds a line", () => {
    expect(isSendKey(key(), true)).toBe(true);
    expect(isSendKey(key({ metaKey: true }), true)).toBe(true);
    expect(isSendKey(key({ shiftKey: true }), true)).toBe(false);
  });
  it("otherwise only Ctrl/Cmd+Enter sends", () => {
    expect(isSendKey(key(), false)).toBe(false);
    expect(isSendKey(key({ ctrlKey: true }), false)).toBe(true);
    expect(isSendKey(key({ metaKey: true }), false)).toBe(true);
  });
  it("never sends while an input method is composing, or on other keys", () => {
    expect(isSendKey(key({ isComposing: true }), true)).toBe(false);
    expect(isSendKey(key({ key: "a" }), true)).toBe(false);
  });
  it("names the keys for this computer", () => {
    expect(sendHint(true, true)).toBe("Enter sends, Shift+Enter adds a line");
    expect(sendHint(false, true)).toBe("Cmd+Enter sends, Enter adds a line");
    expect(sendHint(false, false)).toBe("Ctrl+Enter sends, Enter adds a line");
  });
});
