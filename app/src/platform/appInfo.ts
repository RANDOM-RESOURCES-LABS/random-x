// What the start screen shows about this build. In the desktop app it comes from the Rust shell; in a plain browser
// (the phone web build, H5) from the build itself.

import { isTauri } from "@tauri-apps/api/core";
import { invoke } from "./ipc";

export interface AppInfo {
  name: string;
  version: string;
  os: string;
}

export async function getAppInfo(): Promise<AppInfo> {
  if (isTauri()) return invoke<AppInfo>("app_info");
  return { name: "random", version: __APP_VERSION__, os: "Web" };
}
