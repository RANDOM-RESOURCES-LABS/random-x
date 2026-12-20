// Per-project isolated browser profiles (H2 / G2 / D20): URL normalization, site policy checks,
// native WebviewWindow launcher (for external sites like google.com), and "Forget this project's browser".

import { invoke } from "../platform/ipc";
import type { Settings } from "../settings/settings";
import { desktop } from "./platform";

export interface BrowserProfileInfo {
  profileId: string;
  projectDir: string;
  profilePath: string;
  exists: boolean;
  sizeBytes: number;
}

export function normalizeBrowserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

function hostMatches(hostname: string, pattern: string): boolean {
  const h = hostname.toLowerCase();
  const p = pattern.trim().toLowerCase().replace(/^\*\./, "");
  if (!p) return false;
  return h === p || h.endsWith(`.${p}`);
}

export function checkSitePolicy(rawUrl: string, policy?: Settings["browser"]): { allowed: boolean; reason?: string } {
  if (!policy) return { allowed: true };
  let hostname = "";
  try {
    hostname = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return { allowed: false, reason: "Invalid URL." };
  }
  if (policy.blockedSites.some((s) => hostMatches(hostname, s))) {
    return { allowed: false, reason: `${hostname} is in your blocked sites list.` };
  }
  if (policy.sitePolicy === "listed") {
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(hostname);
    if (!isLocal && !policy.allowedSites.some((s) => hostMatches(hostname, s))) {
      return { allowed: false, reason: `${hostname} is not in your allowed sites list.` };
    }
  }
  return { allowed: true };
}

export async function getProjectBrowserProfile(projectDir: string): Promise<BrowserProfileInfo | null> {
  if (!desktop()) return null;
  return invoke<BrowserProfileInfo>("browser_profile_info", { projectDir });
}

export async function openIsolatedBrowser(projectDir: string, url: string): Promise<BrowserProfileInfo | null> {
  const clean = normalizeBrowserUrl(url);
  if (!clean) return null;
  if (desktop()) {
    return invoke<BrowserProfileInfo>("browser_open_window", { projectDir: projectDir || "default", url: clean });
  }
  window.open(clean, "_blank", "noopener,noreferrer");
  return null;
}

export async function forgetProjectBrowser(projectDir: string): Promise<boolean> {
  const dir = projectDir || "default";
  try {
    for (const key of Object.keys(globalThis.localStorage ?? {})) {
      if (key.startsWith(`random-x.browser.${dir}`)) {
        globalThis.localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore storage errors.
  }
  if (!desktop()) return true;
  return invoke<boolean>("browser_forget_project", { projectDir: dir });
}
