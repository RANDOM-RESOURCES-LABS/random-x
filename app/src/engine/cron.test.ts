import { describe, expect, it } from "vitest";
import { cronError, describeCron, nextRun, parseCron } from "./cron";
import { afterRun, dueSchedules, withNextRuns } from "./schedules";
import type { Schedule } from "../settings/settings";

const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

describe("cron", () => {
  it("parses fields, names and Sunday as 7", () => {
    const s = parseCron("*/15 9-17 * jan-mar mon,7");
    expect([...s.minute]).toEqual([0, 15, 30, 45]);
    expect(s.hour.has(9) && s.hour.has(17) && !s.hour.has(18)).toBe(true);
    expect([...s.month]).toEqual([1, 2, 3]);
    expect(s.dow.has(1) && s.dow.has(0)).toBe(true);
    expect(cronError("0 9 * *")).toMatch(/five parts/);
    expect(cronError("61 * * * *")).toMatch(/outside/);
    expect(cronError("once")).toBeNull();
  });

  it("finds the next run", () => {
    expect(nextRun("0 9 * * *", at(2026, 12, 16, 8, 30))).toBe(at(2026, 12, 16, 9, 0));
    expect(nextRun("0 9 * * *", at(2026, 12, 16, 9, 0))).toBe(at(2026, 12, 17, 9, 0));
    // Weekdays: Friday 18 Dec 2026 -> Monday 21 Dec.
    expect(nextRun("30 8 * * 1-5", at(2026, 12, 18, 9, 0))).toBe(at(2026, 12, 21, 8, 30));
    expect(nextRun("0 0 1 * *", at(2026, 12, 16))).toBe(at(2027, 1, 1));
    expect(nextRun("0 12 29 2 *", at(2026, 3, 1))).toBe(at(2028, 2, 29, 12, 0));
  });

  it("describes common schedules plainly", () => {
    expect(describeCron("0 9 * * *")).toBe("Every day at 09:00");
    expect(describeCron("15 8 * * 1-5")).toBe("Weekdays at 08:15");
    expect(describeCron("*/30 * * * *")).toBe("Every 30 minutes");
  });
});

describe("schedule timing", () => {
  const base: Schedule = {
    id: "s",
    machineId: "local",
    name: "n",
    directory: "/r",
    prompt: "p",
    cron: "0 9 * * *",
    enabled: true,
  };
  it("fills next runs, finds due ones and advances after a run", () => {
    const now = at(2026, 12, 16, 8, 0);
    const [s] = withNextRuns([base], now);
    expect(s.nextRun).toBe(at(2026, 12, 16, 9, 0));
    expect(dueSchedules([s], now)).toHaveLength(0);
    const later = at(2026, 12, 16, 9, 0);
    expect(dueSchedules([s], later)).toHaveLength(1);
    const ran = afterRun(s, later);
    expect(ran.lastRun).toBe(later);
    expect(ran.nextRun).toBe(at(2026, 12, 17, 9, 0));
    const once = afterRun({ ...base, cron: "once" }, later);
    expect(once.enabled).toBe(false);
    expect(withNextRuns([{ ...base, enabled: false }], now)[0].nextRun).toBeUndefined();
  });
});
