// Periodic app update check (D35/D36): reads optional private-repo GitHub token from keychain (`random-x.updates`).

import { invoke } from "./ipc";
import { desktop, getSecret } from "../engine/platform";

export const UPDATE_SECRET_ID = "random-x.updates";
export const UPDATE_CHECK_INTERVAL_MS = 6 * 3600 * 1000;

export interface UpdateCheckResult {
  currentVersion: string;
  opencodeInstalled: string;
  platform: string;
  channel: string;
  statusText: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
}

function parseSemverParts(raw: string): number[] {
  const cleaned = raw
    .trim()
    .replace(/^app-v/, "")
    .replace(/^v/, "");
  const core = cleaned.split(/[-+]/)[0] ?? "";
  if (!core) return [];
  return core.split(".").map((p) => Number.parseInt(p, 10) || 0);
}

export function isNewerVersion(current: string, latestTag: string): boolean {
  const cur = parseSemverParts(current);
  const lat = parseSemverParts(latestTag);
  if (cur.length === 0 || lat.length === 0) return false;
  const len = Math.max(cur.length, lat.length);
  for (let i = 0; i < len; i++) {
    const c = cur[i] ?? 0;
    const l = lat[i] ?? 0;
    if (l > c) return true;
    if (l < c) return false;
  }
  return false;
}

export async function checkForAppUpdate(): Promise<UpdateCheckResult> {
  if (desktop()) {
    const githubToken = (await getSecret(UPDATE_SECRET_ID).catch(() => null)) ?? null;
    return invoke<UpdateCheckResult>("app_check_updates", { githubToken });
  }
  return {
    currentVersion: "0.2.0",
    opencodeInstalled: "web",
    platform: "web",
    channel: "stable",
    statusText: "Web preview — desktop app checks GitHub releases.",
    latestVersion: null,
    updateAvailable: false,
    releaseUrl: null,
  };
}
