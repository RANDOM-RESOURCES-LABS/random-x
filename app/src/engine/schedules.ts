// Scheduled agent tasks (G7). A schedule describes a fresh session that should run on a
// cron, on a chosen machine. Running a schedule queues a background task (see
// engine/backgroundTasks.ts) so it keeps going when this computer sleeps. Schedules
// themselves are device-local settings (settings.schedules); this module parses them and
// turns one into a background task run.

import type { BackgroundTasks } from "./backgroundTasks";
import type { Schedule } from "../settings/settings";
import { nextRun as cronNext } from "./cron";

export interface ScheduledRun {
  scheduleId: string;
  taskId: string;
  startedAt: number;
}

export function createScheduleRunner(backgroundTasks: BackgroundTasks) {
  const runs = new Map<string, ScheduledRun>(); // scheduleId -> most recent run

  /** Queue this schedule as a background task (a fresh session on its machine). */
  const run = async (schedule: Schedule): Promise<ScheduledRun | null> => {
    if (!schedule.enabled) return null;
    const task = backgroundTasks.queue({
      machineId: schedule.machineId,
      directory: schedule.directory,
      prompt: schedule.prompt,
      agent: schedule.agent,
      model: schedule.model,
    });
    const scheduledRun: ScheduledRun = {
      scheduleId: schedule.id,
      taskId: task.id,
      startedAt: Date.now(),
    };
    runs.set(schedule.id, scheduledRun);
    return scheduledRun;
  };

  /** The most recent run for a schedule, if any. */
  const lastRun = (scheduleId: string): ScheduledRun | undefined => runs.get(scheduleId);

  return { run, lastRun };
}

export type ScheduleRunner = ReturnType<typeof createScheduleRunner>;

/** Fill in nextRun for schedules that have none (new, edited, or turned back on). */
export function withNextRuns(list: Schedule[], now: number): Schedule[] {
  return list.map((s) => {
    if (!s.enabled || s.nextRun !== undefined) return s;
    if (s.cron.trim() === "once") return { ...s, nextRun: now };
    try {
      return { ...s, nextRun: cronNext(s.cron, now) ?? undefined };
    } catch {
      return s;
    }
  });
}

/** Schedules whose time has come. A run missed while the app was closed runs once, not once per missed slot. */
export function dueSchedules(list: Schedule[], now: number): Schedule[] {
  return list.filter((s) => s.enabled && s.nextRun !== undefined && s.nextRun <= now);
}

/** After a run: record it and move to the next slot ("once" turns itself off). */
export function afterRun(s: Schedule, now: number): Schedule {
  if (s.cron.trim() === "once") return { ...s, lastRun: now, nextRun: undefined, enabled: false };
  let next: number | undefined;
  try {
    next = cronNext(s.cron, now) ?? undefined;
  } catch {
    next = undefined;
  }
  return { ...s, lastRun: now, nextRun: next };
}

/**
 * Runs schedules on time while the app is open (every 30 s). The GitHub Action covers runs while it is closed.
 * `read` / `write` are the settings list; `run` queues the background session.
 */
export function createScheduleTicker(opts: {
  read: () => Schedule[];
  write: (next: Schedule[]) => void;
  run: (s: Schedule) => Promise<unknown>;
  now?: () => number;
  intervalMs?: number;
}) {
  const now = opts.now ?? Date.now;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const t = now();
      let list = withNextRuns(opts.read(), t);
      const due = dueSchedules(list, t);
      for (const s of due) {
        await opts.run(s).catch(() => undefined);
        list = list.map((x) => (x.id === s.id ? afterRun(x, t) : x));
      }
      const before = JSON.stringify(opts.read());
      if (JSON.stringify(list) !== before) opts.write(list);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), opts.intervalMs ?? 30_000);
  void tick();
  return { tick, dispose: () => clearInterval(timer) };
}
