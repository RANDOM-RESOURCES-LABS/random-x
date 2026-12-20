// Calls into the desktop shell. The shell rejects with the engine's message as a plain string; screens read
// `e.message` and show a generic sentence when there is none, which hid the real reason (the terminal said only
// "Could not start terminal." for weeks). Every call goes through here so a failure always carries its words.

import { invoke as tauriInvoke, type InvokeArgs } from "@tauri-apps/api/core";

/** Whatever a call rejected with, as an Error that keeps its message. */
export function asError(e: unknown, what = "That"): Error {
  if (e instanceof Error) return e;
  if (typeof e === "string" && e.trim()) return new Error(e);
  if (e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string")
    return new Error((e as { message: string }).message);
  return new Error(`${what} did not work.`);
}

export async function invoke<T>(cmd: string, args?: InvokeArgs): Promise<T> {
  try {
    return await tauriInvoke<T>(cmd, args);
  } catch (e) {
    throw asError(e, cmd);
  }
}
