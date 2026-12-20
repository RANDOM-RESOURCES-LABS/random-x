import { describe, expect, it, vi } from "vitest";
import { formatPeerEnvelope, sameCanonicalProject, sendCrossSessionEnvelope } from "./sessionMesh";
import type { Engine } from "./store";

describe("sessionMesh (D20 same-project isolation)", () => {
  it("normalizes trailing slashes and enforces exact same project folder", () => {
    expect(sameCanonicalProject("/repo/app/", "/repo/app")).toBe(true);
    expect(sameCanonicalProject("/repo/app", "/repo/other")).toBe(false);
    expect(sameCanonicalProject("", "/repo/app")).toBe(false);
  });

  it("formats instruction envelopes with report-back instructions", () => {
    const out = formatPeerEnvelope({
      kind: "instruction",
      fromSessionId: "ses_a",
      fromTitle: "Main",
      text: "Run typecheck and report errors",
    });
    expect(out).toContain('Peer Session Instruction from "Main" (ses_a)');
    expect(out).toContain("session_report_back");
  });

  it("refuses cross-project messaging and allows same-project messaging", async () => {
    const prompt = vi.fn().mockResolvedValue(undefined);
    const write = vi.fn().mockResolvedValue(undefined);
    const engine = {
      state: {
        sessions: {
          local: {
            ses_a: { id: "ses_a", title: "Alpha", location: { directory: "/work/proj-1" } },
            ses_b: { id: "ses_b", title: "Beta", location: { directory: "/work/proj-1/" } },
            ses_other: { id: "ses_other", title: "Other", location: { directory: "/work/proj-2" } },
          },
        },
      },
      client: () => ({
        session: { prompt },
        experimental: { file: { write } },
      }),
    } as unknown as Engine;

    await expect(
      sendCrossSessionEnvelope(engine, {
        machineId: "local",
        fromSessionId: "ses_a",
        toSessionId: "ses_other",
        projectDir: "/work/proj-1",
        kind: "instruction",
        text: "Should be blocked",
      }),
    ).rejects.toThrow(/same project folder/i);

    const ev = await sendCrossSessionEnvelope(engine, {
      machineId: "local",
      fromSessionId: "ses_a",
      toSessionId: "ses_b",
      projectDir: "/work/proj-1",
      kind: "report",
      text: "Tests green",
    });
    expect(ev.toSessionId).toBe("ses_b");
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt.mock.calls[0][0].sessionID).toBe("ses_b");
  });
});
