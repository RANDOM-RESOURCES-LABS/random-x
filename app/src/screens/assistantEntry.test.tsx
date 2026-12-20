import { cleanup, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../settings/settings";
import { toMessages } from "../engine/drivers/native";
import { AssistantEntry } from "./Session";

describe("AssistantEntry", () => {
  afterEach(() => cleanup());

  // 0.3.0 desktop: "undefined is not an object (evaluating 'e.message.model.id')" on the first reply, because the
  // desktop engine does not record a model per message.
  it("shows a desktop-engine reply that has no model", () => {
    const [reply] = toMessages([{ id: "m1", sessionId: "s1", role: "assistant", text: "Hello there", createdAt: 1 }]);
    const noop = () => {};
    render(() => (
      <AssistantEntry
        message={reply as Parameters<typeof AssistantEntry>[0]["message"]}
        settings={DEFAULT_SETTINGS}
        activeRun={false}
        thinkingMode={DEFAULT_SETTINGS.sessions.thinking}
        toolStreamMode="auto"
        visualBreadcrumbs={false}
        onRun={noop}
        onQuote={noop}
        onPin={noop}
        onSideQuestion={noop}
      />
    ));
    expect(screen.getByText("Hello there")).toBeTruthy();
    expect(document.querySelector(".msg-model")).toBeNull();
  });
});
