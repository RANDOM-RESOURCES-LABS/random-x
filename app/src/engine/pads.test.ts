import { describe, expect, it, vi } from "vitest";
import { createScratchAndCrashPads } from "./pads";

describe("Scratch Pad and Crash Pad dead-letter isolation", () => {
  it("validates clean TypeScript edits and purges dirty AST mutations into Crash Pad on failure", async () => {
    const persisted = vi.fn();
    const pads = createScratchAndCrashPads({ onPersistCrash: persisted });

    pads.stage("src/ok.ts", "export const answer: number = 42;\n");
    const ok = await pads.validateOrPurge();
    expect(ok.passed).toBe(true);
    expect(ok.purged).toBe(false);
    expect(pads.listStaged()).toHaveLength(1);

    pads.stage("src/broken.ts", "export const x = {{{;\n");
    const bad = await pads.validateOrPurge("container stderr");
    expect(bad.passed).toBe(false);
    expect(bad.purged).toBe(true);
    expect(pads.listStaged()).toHaveLength(0);
    expect(bad.crashPadRecord?.id).toMatch(/^cp_/);
    expect(pads.crashRecords()).toHaveLength(1);
    expect(persisted).toHaveBeenCalledTimes(1);
  });
});
