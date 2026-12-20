import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Engine } from "../engine/store";
import type { FileDiffInfo } from "../engine/types";

vi.mock("../engine/git", async (orig) => {
  const real = await orig<typeof import("../engine/git")>();
  return {
    ...real,
    fetchGitStatus: vi.fn(async () => {
      throw new Error("fatal: not a git repository (or any of the parent directories): .git");
    }),
    fetchGitLog: vi.fn(async () => {
      throw new Error("fatal: not a git repository (or any of the parent directories): .git");
    }),
  };
});

const { GitReviewPanel } = await import("./GitReviewPanel");

afterEach(cleanup);

const engine = { sync: { gitRev: () => 0, filesRev: () => 0 } } as unknown as Engine;
const change = (file: string, patch: string, additions = 1) =>
  ({ file, additions, deletions: 0, status: "added", patch }) as unknown as FileDiffInfo;

describe("Changes in a chat without a git repository (it crashed the chat)", () => {
  it("shows the chat's own changes live instead of failing", async () => {
    const [diff, setDiff] = createSignal<FileDiffInfo[] | null>([]);
    render(() => <GitReviewPanel engine={engine} machineId="local" directory="/scratch/x" sessionDiff={diff()} />);
    expect(await screen.findByText(/not tracked by git/)).toBeTruthy();
    expect(screen.getByText("This chat has not changed any files yet.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Track with git" })).toBeTruthy();

    // The agent writes a file: the list and its diff appear without reopening anything.
    setDiff([
      change(
        "index.html",
        "diff --git a/index.html b/index.html\n--- /dev/null\n+++ b/index.html\n@@ -0,0 +1 @@\n+<h1>Hi</h1>\n",
      ),
    ]);
    await waitFor(() => expect(screen.getByText("index.html")).toBeTruthy());
    expect(screen.getByText("+1")).toBeTruthy();
    await waitFor(() => expect(document.body.textContent).toContain("<h1>Hi</h1>"));

    setDiff([
      change("index.html", "diff --git a/index.html b/index.html\n@@ -0,0 +1 @@\n+<h1>Hi</h1>\n"),
      change("app.js", "diff --git a/app.js b/app.js\n@@ -0,0 +1 @@\n+console.log(1)\n"),
    ]);
    fireEvent.click(await screen.findByText("app.js"));
    await waitFor(() => expect(document.body.textContent).toContain("console.log(1)"));
  });
});
