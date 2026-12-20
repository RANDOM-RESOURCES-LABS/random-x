// AST & Symbol Context Explorer Panel:
// Wires `indexSourceFile`, `parseAdrsFromMarkdown`, and `retrieveTargetedContext` (`engine/codeIntel.ts`)
// directly into the live workspace, indexing definitions, references, call-graph edges, and ADRs.

import { createEffect, createMemo, createSignal, For, Show, type JSX, untrack } from "solid-js";
import {
  indexSourceFile,
  parseAdrsFromMarkdown,
  retrieveTargetedContext,
  type AdrRecord,
  type FileSymbolIndex,
  type TargetedContextSlice,
} from "../engine/codeIntel";
import type { Engine } from "../engine/store";

const CODE_EXT_RE = /\.(tsx?|jsx?|mjs|cjs|rs|py|md)$/i;

export function AstPanel(props: {
  engine: Engine;
  machineId: string;
  directory: string | undefined;
  initialQuery?: string;
  onOpenFile?: (path: string) => void;
  onQuote?: (text: string) => void;
}): JSX.Element {
  const [query, setQuery] = createSignal(props.initialQuery ?? "");
  const [indexing, setIndexing] = createSignal(false);
  const [fileIndexes, setFileIndexes] = createSignal<FileSymbolIndex[]>([]);
  const [adrs, setAdrs] = createSignal<AdrRecord[]>([]);
  const [fileCount, setFileCount] = createSignal(0);
  const [error, setError] = createSignal("");

  // A change while an index is being built asks for one more pass when it ends, instead of being dropped.
  let again = false;
  const rebuildIndex = async () => {
    const dir = props.directory;
    if (!dir) return;
    if (indexing()) {
      again = true;
      return;
    }
    again = false;
    setIndexing(true);
    setError("");
    try {
      const c = props.engine.client(props.machineId);
      const normRel = (rawPath: string | undefined, name: string | undefined, parent?: string) => {
        let p = rawPath || (parent ? `${parent}/${name ?? ""}` : (name ?? ""));
        const prefix = dir.endsWith("/") ? dir : `${dir}/`;
        if (p.startsWith(prefix)) p = p.slice(prefix.length);
        p = p.replace(/^\.\//, "");
        return p;
      };
      const baseName = (p: string) => p.split("/").pop() ?? p;
      const skipName = (name: string) =>
        !name ||
        name.startsWith(".") ||
        name === "node_modules" ||
        name === "target" ||
        name === "dist" ||
        name === "build";
      const listDir = async (subpath?: string) => {
        const res = await c.file
          .list({ location: { directory: dir }, ...(subpath ? { path: subpath } : {}) })
          .catch(() => null);
        return (res?.data ?? []) as Array<{ path?: string; name?: string; type?: string }>;
      };

      const queue: string[] = [];
      const rootItems = await listDir();
      const depth1Dirs: string[] = [];
      for (const item of rootItems) {
        const p = normRel(item.path, item.name);
        if (skipName(baseName(p))) continue;
        if (item.type === "directory") depth1Dirs.push(p);
        else if (CODE_EXT_RE.test(p)) queue.push(p);
      }

      const depth2Dirs: string[] = [];
      await Promise.all(
        depth1Dirs.slice(0, 15).map(async (p) => {
          const sub = await listDir(p);
          for (const s of sub) {
            const sp = normRel(s.path, s.name, p);
            if (skipName(baseName(sp))) continue;
            if (s.type === "directory") depth2Dirs.push(sp);
            else if (CODE_EXT_RE.test(sp)) queue.push(sp);
          }
        }),
      );

      await Promise.all(
        depth2Dirs.slice(0, 20).map(async (sp) => {
          const sub2 = await listDir(sp);
          for (const s2 of sub2) {
            const sp2 = normRel(s2.path, s2.name, sp);
            if (!skipName(baseName(sp2)) && s2.type !== "directory" && CODE_EXT_RE.test(sp2)) queue.push(sp2);
          }
        }),
      );

      const uniquePaths = [...new Set(queue)].slice(0, 80);
      const dec = new TextDecoder();
      const indexedFiles: FileSymbolIndex[] = [];
      const foundAdrs: AdrRecord[] = [];
      let readCount = 0;

      await Promise.all(
        uniquePaths.map(async (path) => {
          const bytes = await c.file.read({ location: { directory: dir }, path }).catch(() => null);
          if (!bytes || bytes.byteLength > 200_000) return;
          readCount++;
          const content = dec.decode(bytes);
          if (path.endsWith(".md")) {
            const parsed = parseAdrsFromMarkdown(content, path);
            if (parsed.length > 0) {
              foundAdrs.push(...parsed);
            } else if (/DECISION|ADR|BUILD_PLAN/i.test(path)) {
              const firstHeading = content.split(/\r?\n/).find((l) => l.startsWith("#")) ?? path;
              foundAdrs.push({
                id: path,
                title: firstHeading.replace(/^#+\s*/, ""),
                summary: content.slice(0, 220),
                source: path,
              });
            }
          } else {
            indexedFiles.push(indexSourceFile(path, content));
          }
        }),
      );
      setFileCount(readCount);
      setFileIndexes(indexedFiles);
      setAdrs(foundAdrs);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not index project symbols.");
    } finally {
      setIndexing(false);
    }
    if (again) void rebuildIndex();
  };

  // Rebuild when the folder or its files change. The build itself runs untracked: it reads and sets `indexing`, and
  // tracking that made every finished build start the next one, so the panel said "Building" forever.
  createEffect(() => {
    const dir = props.directory;
    void props.engine.sync.filesRev();
    if (dir) untrack(() => void rebuildIndex());
  });

  createEffect(() => {
    if (props.initialQuery) setQuery(props.initialQuery);
  });

  const totalSymbols = createMemo(() => fileIndexes().reduce((n, f) => n + f.symbols.length, 0));
  const totalCalls = createMemo(() => fileIndexes().reduce((n, f) => n + f.calls.length, 0));

  const slices = createMemo<TargetedContextSlice[]>(() => {
    const files = fileIndexes();
    if (files.length === 0 && adrs().length === 0) return [];
    const q = query().trim();
    if (!q) {
      return files
        .flatMap((f) => f.symbols)
        .slice(0, 24)
        .map((s) => ({
          kind: "symbol",
          title: `${s.kind} ${s.name}`,
          file: s.file,
          lineRange: [s.startLine, s.endLine] as [number, number],
          score: 1,
          excerpt: s.signature,
        }));
    }
    return retrieveTargetedContext({
      query: q,
      files,
      memory: { gitChurn: {}, adrs: adrs(), failures: [] },
    }).slices;
  });

  return (
    <div class="device-panel">
      <div class="inspector-group-head">
        <h3 class="inspector-group-title">Symbols, Call Graph &amp; Project Memory</h3>
        <button type="button" class="btn btn-small" disabled={indexing()} onClick={() => void rebuildIndex()}>
          {indexing() ? "Indexing…" : "Re-index"}
        </button>
      </div>
      <div class="row-wrap">
        <span class="badge-soft">{fileCount()} files indexed</span>
        <span class="badge-soft">{totalSymbols()} symbols</span>
        <span class="badge-soft">{totalCalls()} call edges</span>
      </div>
      <input
        class="search-input"
        type="search"
        aria-label="Search AST symbols and memory"
        placeholder="Search functions, types, call graphs, or ADRs…"
        value={query()}
        onInput={(e) => setQuery(e.currentTarget.value)}
      />
      <Show when={error()}>
        <p class="form-error" role="alert">
          {error()}
        </p>
      </Show>
      <Show
        when={slices().length > 0}
        fallback={
          <p class="empty-note">{indexing() ? "Building AST index…" : "No matching symbols or memory slices."}</p>
        }
      >
        <ul class="git-tree-list">
          <For each={slices()}>
            {(slice) => {
              const line = slice.lineRange?.[0];
              return (
                <li class="git-tree-row">
                  <button
                    type="button"
                    class="git-file-pick"
                    onClick={() => {
                      if (slice.file) props.onOpenFile?.(slice.file);
                    }}
                    title={`${slice.file ?? ""}${line ? `:${line}` : ""}`}
                  >
                    <span class="badge-soft">{slice.kind}</span>
                    <span class="git-file-path">
                      <strong>{slice.title}</strong>
                      {slice.file ? ` · ${slice.file}` : ""}
                      {line ? `:${line}` : ""}
                    </span>
                  </button>
                  <Show when={props.onQuote}>
                    <button
                      type="button"
                      class="btn btn-small"
                      onClick={() =>
                        props.onQuote?.(
                          `Symbol slice \`${slice.title}\` (${slice.file ?? "memory"}${line ? `:${line}` : ""}):\n\`${slice.excerpt}\``,
                        )
                      }
                    >
                      Attach
                    </button>
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </div>
  );
}
