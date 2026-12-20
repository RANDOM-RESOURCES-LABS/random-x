import { describe, expect, it, vi } from "vitest";
import type { Schedule } from "../settings/settings";
import type { BackgroundTasks } from "./backgroundTasks";
import { createScheduleRunner, type ScheduledRun } from "./schedules";

const makeBackgroundTasks = () => {
  const queued: Array<{
    machineId: string;
    directory: string;
    prompt: string;
    agent?: string;
    model?: { id: string; providerID: string; variant?: string };
  }> = [];
  const queue = vi.fn(
    (input: {
      machineId: string;
      directory: string;
      prompt: string;
      agent?: string;
      model?: { id: string; providerID: string; variant?: string };
    }) => {
      queued.push(input);
      return { id: `bg-${queued.length}`, status: "queued" as const, createdAt: Date.now() };
    },
  );
  return { queue, queued } as unknown as BackgroundTasks & { queued: typeof queued };
};

const schedule = (overrides: Partial<Schedule> = {}): Schedule => ({
  id: "nightly-check",
  machineId: "local",
  name: "Nightly check",
  directory: "/Users/me/project",
  prompt: "Check for stale dependencies and report.",
  cron: "0 9 * * *",
  enabled: true,
  ...overrides,
});

describe("createScheduleRunner", () => {
  it("queues a background task for an enabled schedule", () => {
    const bt = makeBackgroundTasks();
    const runner = createScheduleRunner(bt);

    const s = schedule();
    void runner.run(s);

    expect(bt.queue).toHaveBeenCalledTimes(1);
    expect(bt.queued[0]).toMatchObject({
      machineId: "local",
      directory: "/Users/me/project",
      prompt: "Check for stale dependencies and report.",
      agent: undefined,
      model: undefined,
    });
  });

  it("passes agent and model through to the background task", () => {
    const bt = makeBackgroundTasks();
    const runner = createScheduleRunner(bt);

    const s = schedule({
      agent: "build",
      model: { id: "nvidia-coder", providerID: "gateway" },
    });
    void runner.run(s);

    expect(bt.queued[0]).toMatchObject({
      agent: "build",
      model: { id: "nvidia-coder", providerID: "gateway" },
    });
  });

  it("does not queue when the schedule is disabled", () => {
    const bt = makeBackgroundTasks();
    const runner = createScheduleRunner(bt);

    const s = schedule({ enabled: false });
    void runner.run(s);

    expect(bt.queue).not.toHaveBeenCalled();
  });

  it("records the most recent run per schedule", () => {
    const bt = makeBackgroundTasks();
    const runner = createScheduleRunner(bt);

    const s1 = schedule({ id: "a" });
    const s2 = schedule({ id: "b" });
    void runner.run(s1);
    void runner.run(s2);
    void runner.run(s1);

    expect(runner.lastRun("a")!.taskId).toBe("bg-3");
    expect(runner.lastRun("b")!.taskId).toBe("bg-2");
    expect(runner.lastRun("missing")).toBeUndefined();
  });

  it("exposes the ScheduledRun shape", () => {
    const run: ScheduledRun = { scheduleId: "a", taskId: "bg-1", startedAt: 1000 };
    expect(run.scheduleId).toBe("a");
    expect(run.taskId).toBe("bg-1");
    expect(typeof run.startedAt).toBe("number");
  });
});
