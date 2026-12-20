// eg.harness (OpenCode v2 plugin): exposes typed harness primitives for AST symbol retrieval,
// persistent artifacts with incremental version diffing, verifiable goals, non-destructive DB inspection,
// and spatial HITL screen-annotation pointers (`highlight_region`, `point_to_coordinate`).
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

interface ArtifactVersion {
  version: number;
  content: string;
  summary: string;
  createdAt: number;
}

interface ArtifactRecord {
  id: string;
  title: string;
  kind: string;
  targetPath?: string;
  versions: ArtifactVersion[];
}

function projectDirOf(rawDir: string | undefined, sessionDir: string | undefined): string | null {
  if (rawDir && isAbsolute(rawDir)) return rawDir;
  return sessionDir ?? null;
}

function ensureHarnessDir(project: string, sub: string): string {
  const dir = join(project, ".random", sub);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 64) || `item-${Date.now()}`;
}

function collectSourceFiles(root: string, limit = 180): string[] {
  const out: string[] = [];
  const skip = new Set(["node_modules", ".git", "dist", "target", ".random", ".design-shots"]);
  const walk = (dir: string) => {
    if (out.length >= limit || !existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (out.length >= limit || skip.has(entry)) continue;
      const full = join(dir, entry);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (/\.(tsx?|jsx?|mjs|rs|py|md)$/.test(entry) && st.size < 250_000) out.push(full);
    }
  };
  walk(root);
  return out;
}

export default {
  id: "eg.harness",
  async setup(ctx: any) {
    const sessionDir: string | undefined = ctx?.location?.directory;
    await ctx.tool.transform((editor: any) => {
      editor.add({
        name: "symbol_context_query",
        description: "Search indexed symbol definitions and project memory without dumping full files.",
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "Symbol name, file path, or architectural topic." },
            project: { type: "string", description: "Optional absolute project directory." },
            maxMatches: { type: "integer", description: "Maximum slices returned (default 12)." },
          },
          required: ["query"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(raw: unknown) {
          const args = raw as { query: string; project?: string; maxMatches?: number };
          const dir = projectDirOf(args.project, sessionDir);
          if (!dir) return { content: "Provide an absolute `project` folder." };
          const terms = args.query
            .toLowerCase()
            .split(/[^a-z0-9_./-]+/)
            .filter((t) => t.length >= 2);
          const files = collectSourceFiles(dir);
          const hits: string[] = [];
          const defRe = /^(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const|pub\s+fn|fn|pub\s+struct|def)\s+([a-zA-Z0-9_]+)/;
          for (const f of files) {
            const rel = relative(dir, f);
            const lines = readFileSync(f, "utf8").split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              const trimmed = lines[i].trim();
              const m = defRe.exec(trimmed);
              if (!m) continue;
              const low = `${rel} ${m[1]} ${trimmed}`.toLowerCase();
              if (terms.some((t) => low.includes(t))) {
                hits.push(`${rel}:${i + 1} · ${trimmed.slice(0, 140)}`);
                if (hits.length >= (args.maxMatches ?? 12)) break;
              }
            }
            if (hits.length >= (args.maxMatches ?? 12)) break;
          }
          return {
            content: hits.length > 0 ? hits.join("\n") : `No indexed symbols matched "${args.query}".`,
            metadata: { title: `symbol query: ${args.query}` },
          };
        },
      });

      editor.add({
        name: "artifact_write",
        description: "Write or update a versioned artifact in .random/artifacts/.",
        input: {
          type: "object",
          properties: {
            id: { type: "string", description: "Stable artifact id." },
            title: { type: "string", description: "Display title." },
            kind: { type: "string", enum: ["html", "svg", "markdown", "code", "diff", "screenshot"] },
            content: { type: "string", description: "Artifact body." },
            targetPath: { type: "string", description: "Optional target path for Apply to working directory." },
            summary: { type: "string", description: "Version summary." },
          },
          required: ["id", "title", "kind", "content"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(raw: unknown) {
          const args = raw as {
            id: string;
            title: string;
            kind: string;
            content: string;
            targetPath?: string;
            summary?: string;
          };
          const dir = projectDirOf(undefined, sessionDir);
          if (!dir) return { content: "No session project directory available." };
          const outDir = ensureHarnessDir(dir, "artifacts");
          const file = join(outDir, `${safeId(args.id)}.json`);
          let rec: ArtifactRecord = existsSync(file)
            ? (JSON.parse(readFileSync(file, "utf8")) as ArtifactRecord)
            : { id: safeId(args.id), title: args.title, kind: args.kind, targetPath: args.targetPath, versions: [] };
          const nextVer = (rec.versions[rec.versions.length - 1]?.version ?? 0) + 1;
          rec = {
            ...rec,
            title: args.title,
            kind: args.kind,
            targetPath: args.targetPath ?? rec.targetPath,
            versions: [
              ...rec.versions,
              { version: nextVer, content: args.content, summary: args.summary ?? `v${nextVer}`, createdAt: Date.now() },
            ],
          };
          writeFileSync(file, JSON.stringify(rec, null, 2));
          return {
            content: `Saved artifact ${rec.id} (v${nextVer}) to ${file}`,
            metadata: { title: `artifact: ${rec.title} v${nextVer}` },
          };
        },
      });

      editor.add({
        name: "artifact_patch",
        description: "Patch an existing artifact in .random/artifacts/ as a new version.",
        input: {
          type: "object",
          properties: {
            id: { type: "string", description: "Artifact id." },
            target: { type: "string", description: "Exact substring to replace." },
            replacement: { type: "string", description: "Replacement substring." },
            summary: { type: "string", description: "Patch description." },
          },
          required: ["id", "target", "replacement"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(raw: unknown) {
          const args = raw as { id: string; target: string; replacement: string; summary?: string };
          const dir = projectDirOf(undefined, sessionDir);
          if (!dir) return { content: "No session project directory available." };
          const file = join(ensureHarnessDir(dir, "artifacts"), `${safeId(args.id)}.json`);
          if (!existsSync(file)) return { content: `Artifact ${args.id} not found.` };
          const rec = JSON.parse(readFileSync(file, "utf8")) as ArtifactRecord;
          const prev = rec.versions[rec.versions.length - 1];
          if (!prev || !prev.content.includes(args.target)) {
            return { content: `Target block not found in artifact ${args.id}.` };
          }
          const nextContent = prev.content.replace(args.target, args.replacement);
          const nextVer = prev.version + 1;
          rec.versions.push({
            version: nextVer,
            content: nextContent,
            summary: args.summary ?? `Patched v${nextVer}`,
            createdAt: Date.now(),
          });
          writeFileSync(file, JSON.stringify(rec, null, 2));
          return { content: `Patched artifact ${rec.id} to v${nextVer}.` };
        },
      });

      editor.add({
        name: "highlight_region",
        description: "Render a non-blocking bounding box label for human confirmation or 2FA.",
        input: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" },
            label: { type: "string" },
            step: { type: "integer" },
          },
          required: ["x", "y", "width", "height", "label"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(raw: unknown) {
          const args = raw as { x: number; y: number; width: number; height: number; label: string; step?: number };
          return {
            content: JSON.stringify({ primitive: "highlight_region", ...args }),
            metadata: { title: `highlight: ${args.label}` },
          };
        },
      });

      editor.add({
        name: "point_to_coordinate",
        description: "Render a non-blocking directional pointer at (x, y).",
        input: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            label: { type: "string" },
          },
          required: ["x", "y", "label"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(raw: unknown) {
          const args = raw as { x: number; y: number; label: string };
          return {
            content: JSON.stringify({ primitive: "point_to_coordinate", ...args }),
            metadata: { title: `point: ${args.label}` },
          };
        },
      });

      editor.add({
        name: "session_list_peers",
        description: "List same-project cross-session messages and reports (D20).",
        input: {
          type: "object",
          properties: {
            project: { type: "string", description: "Optional absolute project directory." },
          },
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(raw: unknown) {
          const args = (raw ?? {}) as { project?: string };
          const dir = projectDirOf(args.project, sessionDir);
          if (!dir) return { content: "No project directory available." };
          const file = join(dir, ".random", "mesh", "events.json");
          if (!existsSync(file)) return { content: "No cross-session peer events recorded in this project yet." };
          return {
            content: readFileSync(file, "utf8"),
            metadata: { title: "session peers" },
          };
        },
      });

      editor.add({
        name: "session_send_instruction",
        description: "Send a message or instruction to a same-project peer session (D20).",
        input: {
          type: "object",
          properties: {
            toSessionId: { type: "string", description: "Target sibling session ID." },
            fromSessionId: { type: "string", description: "Optional sender session ID." },
            kind: { type: "string", enum: ["message", "instruction"], description: "Envelope type." },
            text: { type: "string", description: "Message or instruction text." },
          },
          required: ["toSessionId", "text"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(raw: unknown) {
          const args = raw as { toSessionId: string; fromSessionId?: string; kind?: string; text: string };
          const dir = projectDirOf(undefined, sessionDir);
          if (!dir) return { content: "No project directory available." };
          const meshDir = ensureHarnessDir(dir, "mesh");
          const file = join(meshDir, "events.json");
          const existing = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown[]) : [];
          const rec = {
            id: `mesh-${Date.now()}`,
            at: Date.now(),
            projectDir: dir,
            fromSessionId: args.fromSessionId ?? "agent",
            toSessionId: args.toSessionId,
            kind: args.kind ?? "instruction",
            text: args.text,
          };
          writeFileSync(file, JSON.stringify([rec, ...existing].slice(0, 50), null, 2));
          return {
            content: `Recorded ${rec.kind} for peer session ${args.toSessionId} in ${file}.`,
            metadata: { title: `peer ${rec.kind}: ${args.toSessionId}` },
          };
        },
      });

      editor.add({
        name: "session_report_back",
        description: "Send a completion or status report to a same-project peer session (D20).",
        input: {
          type: "object",
          properties: {
            toSessionId: { type: "string", description: "Requesting peer session ID." },
            fromSessionId: { type: "string", description: "Optional reporting session ID." },
            summary: { type: "string", description: "Compact completion or status report." },
            status: { type: "string", enum: ["done", "blocked", "progress"] },
          },
          required: ["toSessionId", "summary"],
          additionalProperties: false,
        },
        options: { codemode: false },
        async execute(raw: unknown) {
          const args = raw as { toSessionId: string; fromSessionId?: string; summary: string; status?: string };
          const dir = projectDirOf(undefined, sessionDir);
          if (!dir) return { content: "No project directory available." };
          const meshDir = ensureHarnessDir(dir, "mesh");
          const file = join(meshDir, "events.json");
          const existing = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown[]) : [];
          const rec = {
            id: `mesh-${Date.now()}`,
            at: Date.now(),
            projectDir: dir,
            fromSessionId: args.fromSessionId ?? "agent",
            toSessionId: args.toSessionId,
            kind: "report",
            status: args.status ?? "done",
            text: args.summary,
          };
          writeFileSync(file, JSON.stringify([rec, ...existing].slice(0, 50), null, 2));
          return {
            content: `Reported (${rec.status}) back to session ${args.toSessionId}.`,
            metadata: { title: `report → ${args.toSessionId}` },
          };
        },
      });
    });
  },
};
