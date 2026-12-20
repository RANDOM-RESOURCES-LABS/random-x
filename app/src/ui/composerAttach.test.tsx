import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenCodeClient } from "../engine/types";
import { AttachButton, AttachmentChips, prepareAttachmentsForPrompt, type ComposerAttachment } from "./ComposerAttach";

describe("ComposerAttach", () => {
  afterEach(() => cleanup());

  it("opens the attach menu with upload, workspace file, and clipboard options", () => {
    render(() => (
      <AttachButton hasDirectory onFiles={vi.fn()} onToggleWorkspacePicker={vi.fn()} onPasteText={vi.fn()} />
    ));
    fireEvent.click(screen.getByRole("button", { name: "Add files, images, or context" }));
    expect(screen.getByRole("menuitem", { name: "Upload files or images…" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Attach workspace file…" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Paste from clipboard" })).toBeTruthy();
  });

  it("renders attachment chips with image thumbnail and removes on click", () => {
    const onRemove = vi.fn();
    const items: ComposerAttachment[] = [
      { id: "1", kind: "workspace", name: "src/App.tsx", path: "src/App.tsx" },
      {
        id: "2",
        kind: "image",
        name: "shot.png",
        mime: "image/png",
        previewUrl: "data:image/png;base64,AA==",
        size: 2048,
      },
    ];
    render(() => <AttachmentChips items={items} onRemove={onRemove} />);
    expect(screen.getByText("src/App.tsx")).toBeTruthy();
    expect(screen.getByText("shot.png")).toBeTruthy();
    expect(screen.getByText("2 KB")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove shot.png" }));
    expect(onRemove).toHaveBeenCalledWith("2");
  });

  it("prepares workspace context blocks and inline file attachments for prompt", async () => {
    const enc = new TextEncoder();
    const client = {
      file: {
        read: async () => enc.encode("const x = 1;"),
      },
    } as unknown as OpenCodeClient;
    const res = await prepareAttachmentsForPrompt(
      [
        { id: "1", kind: "workspace", name: "src/a.ts", path: "src/a.ts" },
        { id: "2", kind: "image", name: "pic.png", mime: "image/png", dataUrl: "data:image/png;base64,QUJD" },
      ],
      client,
      "/repo",
    );
    expect(res.prefixText).toContain('<context path="src/a.ts">\nconst x = 1;\n</context>');
    expect(res.files).toEqual([{ uri: "data:image/png;base64,QUJD", source: { type: "inline" }, name: "pic.png" }]);
  });
});
