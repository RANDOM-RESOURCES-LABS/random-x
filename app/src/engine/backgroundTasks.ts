// Background tasks: sessions started on a remote machine that keep running when
// this computer sleeps. At most `maxConcurrent` run at once per machine (the home
// server runs 2); the rest queue. When the remote machine is full or offline, tasks
// wait here — or overflow to GitHub Actions (see .github/workflows/background.yml).
//
// A task is a session created on the remote machine through the engine, watched until
// its turn finishes (session.execution.succeeded / failed / interrupted). Completed
// tasks free their slot so the next queued task starts.

import type { Engine } from "./store";

export interface BackgroundTask {
  id: string;
  machineId: string;
  directory: string;
  prompt: string;
  agent?: string;
  model?: { id: string; providerID: string; variant?: string };
  status: "queued" | "running" | "done" | "failed";
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  sessionID?: string;
}

export interface BackgroundTaskOptions {
  /** Max concurrent background tasks per machine. The home server runs 2 at once; default 2. */
  maxConcurrent: number;
}

const DEFAULT_OPTIONS: BackgroundTaskOptions = { maxConcurrent: 2 };

const createId = () => `bg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export function createBackgroundTasks(engine: Engine, options: BackgroundTaskOptions = DEFAULT_OPTIONS) {
  const maxConcurrent = Math.max(1, Math.min(8, options.maxConcurrent));
  const tasks = new Map<string, BackgroundTask>();
  const runningByMachine = new Map<string, Set<string>>(); // machineId -> task ids running
  const orderOf = new Map<string, number>(); // task id -> insertion order
  let disposed = false;
  let seq = 0; // insertion order, breaks createdAt ties

  const runningCount = (machineId: string) => runningByMachine.get(machineId)?.size ?? 0;

  /** Add a task to the queue. It starts when a slot is free on its machine. */
  const queue = (input: {
    machineId: string;
    directory: string;
    prompt: string;
    agent?: string;
    model?: { id: string; providerID: string; variant?: string };
  }): BackgroundTask => {
    const task: BackgroundTask = {
      id: createId(),
      machineId: input.machineId,
      directory: input.directory,
      prompt: input.prompt,
      agent: input.agent,
      model: input.model,
      status: "queued",
      createdAt: Date.now(),
    };
    tasks.set(task.id, task);
    orderOf.set(task.id, seq++);
    void processQueue();
    return task;
  };

  /** All tasks, newest first. */
  const all = (): BackgroundTask[] =>
    [...tasks.values()].sort(
      (a, b) => b.createdAt - a.createdAt || (orderOf.get(b.id) ?? 0) - (orderOf.get(a.id) ?? 0),
    );

  /** Tasks for one machine, newest first. */
  const forMachine = (machineId: string): BackgroundTask[] =>
    [...tasks.values()]
      .filter((t) => t.machineId === machineId)
      .sort((a, b) => b.createdAt - a.createdAt || (orderOf.get(b.id) ?? 0) - (orderOf.get(a.id) ?? 0));

  /** Queue status per machine: running and queued counts. */
  const status = (): Record<string, { running: number; queued: number }> => {
    const out: Record<string, { running: number; queued: number }> = {};
    for (const machineId of runningByMachine.keys()) {
      out[machineId] = { running: runningCount(machineId), queued: 0 };
    }
    for (const t of tasks.values()) {
      if (t.status === "queued") {
        if (!out[t.machineId]) out[t.machineId] = { running: runningCount(t.machineId), queued: 0 };
        out[t.machineId].queued++;
      }
    }
    return out;
  };

  const finishTask = (taskId: string, outcome: "done" | "failed", error?: string) => {
    const task = tasks.get(taskId);
    if (!task) return;
    task.status = outcome;
    task.finishedAt = Date.now();
    if (error) task.error = error;
    const running = runningByMachine.get(task.machineId);
    if (running) {
      running.delete(taskId);
      if (running.size === 0) runningByMachine.delete(task.machineId);
    }
    void processQueue();
  };

  const startTask = async (task: BackgroundTask): Promise<void> => {
    task.status = "running";
    task.startedAt = Date.now();
    let running = runningByMachine.get(task.machineId);
    if (!running) {
      running = new Set();
      runningByMachine.set(task.machineId, running);
    }
    running.add(task.id);

    try {
      const s = await engine.createSession(task.machineId, {
        directory: task.directory,
        text: task.prompt,
        ...(task.agent ? { agent: task.agent } : {}),
        ...(task.model ? { model: task.model } : {}),
      });
      task.sessionID = s.id;

      // Watch this session until its turn finishes, then free the slot.
      const unlisten = engine.onSession(task.machineId, s.id, (e) => {
        if (
          e.type === "session.execution.succeeded" ||
          e.type === "session.execution.failed" ||
          e.type === "session.execution.interrupted"
        ) {
          unlisten();
          finishTask(task.id, e.type === "session.execution.succeeded" ? "done" : "failed");
        }
      });
    } catch (err) {
      finishTask(task.id, "failed", err instanceof Error ? err.message : String(err));
    }
  };

  const processQueue = async (): Promise<void> => {
    if (disposed) return;
    const machines = new Set([...tasks.values()].map((t) => t.machineId));
    for (const machineId of machines) {
      while (runningCount(machineId) < maxConcurrent) {
        const next = [...tasks.values()].find((t) => t.machineId === machineId && t.status === "queued");
        if (!next) break;
        void startTask(next);
      }
    }
  };

  /** Start processing the queue (call once after setup). */
  const start = (): void => {
    void processQueue();
  };

  const dispose = (): void => {
    disposed = true;
  };

  return { queue, all, forMachine, status, start, dispose };
}

export type BackgroundTasks = ReturnType<typeof createBackgroundTasks>;
