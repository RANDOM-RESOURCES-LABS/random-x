// What's new: the app's release notes, the same files the release workflow publishes on GitHub
// (docs/releases/app-vX.Y.Z.md), built into the app so they read offline.

const files = import.meta.glob("../../../docs/releases/app-v*.md", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

export interface ReleaseNote {
  version: string;
  text: string;
}

/** "1.10.0" > "1.9.2"; anything that is not x.y.z sorts last. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10));
  const pb = b.split(".").map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : -1;
    const y = Number.isFinite(pb[i]) ? pb[i] : -1;
    if (x !== y) return x - y;
  }
  return 0;
}

/** Notes by version, newest first, from file paths ending in app-vX.Y.Z.md. */
export function parseNotes(record: Record<string, string>): ReleaseNote[] {
  const out: ReleaseNote[] = [];
  for (const [path, text] of Object.entries(record)) {
    const m = /app-v(\d+\.\d+\.\d+)\.md$/.exec(path);
    if (m && text.trim()) out.push({ version: m[1], text: text.trim() });
  }
  return out.sort((a, b) => compareVersions(b.version, a.version));
}

export const RELEASE_NOTES: ReleaseNote[] = parseNotes(files);

/** Notes newer than the version the person last read (all of them the first time). */
export function unreadNotes(notes: ReleaseNote[], seen: string): ReleaseNote[] {
  return seen ? notes.filter((n) => compareVersions(n.version, seen) > 0) : notes;
}
