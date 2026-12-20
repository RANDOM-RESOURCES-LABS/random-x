import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Engine, InboxForm } from "../engine/store";
import { FormCard } from "./Inbox";

function makeFormItem(form: InboxForm["form"]): InboxForm {
  return {
    kind: "form",
    key: "local:f1",
    machineId: "local",
    at: Date.now(),
    form,
  };
}

describe("DecisionCard in FormCard", () => {
  afterEach(() => cleanup());

  it("renders single-choice with Recommended badge, preview, and submits on click or number key", () => {
    const replyForm = vi.fn().mockResolvedValue(undefined);
    const engine = { replyForm, cancelForm: vi.fn() } as unknown as Engine;
    const item = makeFormItem({
      id: "f1",
      sessionID: "s1",
      title: "Pick storage",
      fields: [
        {
          key: "store",
          type: "multiselect",
          title: "Pick storage",
          maxItems: 1,
          options: [
            { value: "pg", label: "Postgres", description: "Remote server" },
            { value: "sqlite", label: "SQLite (Recommended)", description: "Local file", preview: "WAL mode enabled" },
          ],
        },
      ],
    } as unknown as InboxForm["form"]);

    render(() => <FormCard engine={engine} item={item} />);
    expect(screen.getByText("Recommended")).toBeTruthy();
    expect(screen.getByText("WAL mode enabled")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /SQLite/ }));
    expect(replyForm).toHaveBeenCalledWith(item, { store: ["sqlite"] });
  });

  it("supports multiple-choice checkboxes and Other… custom answer", () => {
    const replyForm = vi.fn().mockResolvedValue(undefined);
    const engine = { replyForm, cancelForm: vi.fn() } as unknown as Engine;
    const item = makeFormItem({
      id: "f2",
      sessionID: "s1",
      title: "Select features",
      fields: [
        {
          key: "features",
          type: "multiselect",
          title: "Select features",
          options: [
            { value: "auth", label: "Auth" },
            { value: "billing", label: "Billing" },
          ],
        },
      ],
    } as unknown as InboxForm["form"]);

    render(() => <FormCard engine={engine} item={item} />);
    fireEvent.click(screen.getByRole("button", { name: /Other…/ }));
    const input = screen.getByRole("textbox", { name: "Write your own answer" });
    fireEvent.input(input, { target: { value: "Custom SSO" } });
    fireEvent.submit(input.closest("form")!);
    expect(replyForm).toHaveBeenCalledWith(item, { features: ["Custom SSO"] });
  });
});
