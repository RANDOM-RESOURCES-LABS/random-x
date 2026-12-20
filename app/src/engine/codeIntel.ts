// AST-level symbol indexing layer combining definitions, references, call graphs, and indexed project memory
// (git churn, Architecture Decision Records, and failure patterns) to retrieve targeted context instead of raw file dumps.

import ts from "typescript";

export type SymbolKind = "function" | "class" | "interface" | "type" | "const" | "method" | "command" | "struct";

export interface SymbolNode {
  id: string;
  name: string;
  kind: SymbolKind;
  file: string;
  startLine: number;
  endLine: number;
  exported: boolean;
  signature: string;
}

export interface SymbolReference {
  symbolName: string;
  file: string;
  line: number;
  kind: "import" | "call" | "type-ref";
}

export interface CallGraphEdge {
  callerId: string;
  calleeName: string;
  file: string;
  line: number;
}

export interface FileSymbolIndex {
  file: string;
  symbols: SymbolNode[];
  references: SymbolReference[];
  calls: CallGraphEdge[];
}

export interface AdrRecord {
  id: string;
  title: string;
  summary: string;
  source: string;
}

export interface FailurePatternRecord {
  id: string;
  file?: string;
  phase: string;
  summary: string;
  timestamp: number;
}

export interface ProjectMemoryIndex {
  /** Relative file path -> commit modification count. */
  gitChurn: Record<string, number>;
  adrs: AdrRecord[];
  failures: FailurePatternRecord[];
}

export interface TargetedContextSlice {
  kind: "symbol" | "call-neighbor" | "adr" | "failure-pattern";
  title: string;
  file?: string;
  lineRange?: [number, number];
  score: number;
  excerpt: string;
}

export interface TargetedContextResult {
  query: string;
  estimatedTokens: number;
  slices: TargetedContextSlice[];
}

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

function compactSignature(text: string): string {
  return text.split("\n")[0].replace(/\s+/g, " ").trim().slice(0, 160);
}

/** Parse TypeScript/JavaScript/TSX/JSX files via the TypeScript compiler AST for definitions, references, and call graph. */
export function indexTypeScriptAst(file: string, content: string): FileSymbolIndex {
  const kind = file.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : file.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : file.endsWith(".js") || file.endsWith(".mjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, kind);
  const symbols: SymbolNode[] = [];
  const references: SymbolReference[] = [];
  const calls: CallGraphEdge[] = [];

  const visit = (node: ts.Node, currentFnId: string | null) => {
    let nextFnId = currentFnId;

    if (ts.isFunctionDeclaration(node) && node.name) {
      const name = node.name.text;
      const id = `${file}#${name}`;
      symbols.push({
        id,
        name,
        kind: "function",
        file,
        startLine: lineOf(sf, node.getStart(sf)),
        endLine: lineOf(sf, node.getEnd()),
        exported: hasExportModifier(node),
        signature: compactSignature(node.getText(sf)),
      });
      nextFnId = id;
    } else if (ts.isClassDeclaration(node) && node.name) {
      const name = node.name.text;
      symbols.push({
        id: `${file}#${name}`,
        name,
        kind: "class",
        file,
        startLine: lineOf(sf, node.getStart(sf)),
        endLine: lineOf(sf, node.getEnd()),
        exported: hasExportModifier(node),
        signature: compactSignature(node.getText(sf)),
      });
    } else if (ts.isInterfaceDeclaration(node)) {
      const name = node.name.text;
      symbols.push({
        id: `${file}#${name}`,
        name,
        kind: "interface",
        file,
        startLine: lineOf(sf, node.getStart(sf)),
        endLine: lineOf(sf, node.getEnd()),
        exported: hasExportModifier(node),
        signature: compactSignature(node.getText(sf)),
      });
    } else if (ts.isTypeAliasDeclaration(node)) {
      const name = node.name.text;
      symbols.push({
        id: `${file}#${name}`,
        name,
        kind: "type",
        file,
        startLine: lineOf(sf, node.getStart(sf)),
        endLine: lineOf(sf, node.getEnd()),
        exported: hasExportModifier(node),
        signature: compactSignature(node.getText(sf)),
      });
    } else if (ts.isVariableStatement(node)) {
      const exp = hasExportModifier(node);
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const isFn =
          !!decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer));
        if (exp || isFn) {
          const id = `${file}#${name}`;
          symbols.push({
            id,
            name,
            kind: isFn ? "function" : "const",
            file,
            startLine: lineOf(sf, decl.getStart(sf)),
            endLine: lineOf(sf, decl.getEnd()),
            exported: exp,
            signature: compactSignature(decl.getText(sf)),
          });
          if (isFn) nextFnId = id;
        }
      }
    } else if (ts.isImportDeclaration(node) && node.importClause) {
      const line = lineOf(sf, node.getStart(sf));
      const named = node.importClause.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const el of named.elements) {
          references.push({ symbolName: el.name.text, file, line, kind: "import" });
        }
      }
      if (node.importClause.name) {
        references.push({ symbolName: node.importClause.name.text, file, line, kind: "import" });
      }
    } else if (ts.isCallExpression(node)) {
      const calleeName = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : null;
      if (calleeName) {
        const line = lineOf(sf, node.getStart(sf));
        references.push({ symbolName: calleeName, file, line, kind: "call" });
        if (currentFnId) {
          calls.push({ callerId: currentFnId, calleeName, file, line });
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextFnId));
  };

  visit(sf, null);
  return { file, symbols, references, calls };
}

/** Structural symbol extractor for Rust files (`pub fn`, `#[tauri::command]`, `pub struct`). */
export function indexRustSource(file: string, content: string): FileSymbolIndex {
  const symbols: SymbolNode[] = [];
  const references: SymbolReference[] = [];
  const calls: CallGraphEdge[] = [];
  const lines = content.split(/\r?\n/);
  let pendingCommand = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.includes("#[tauri::command]")) {
      pendingCommand = true;
      continue;
    }
    const fnMatch = /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-zA-Z0-9_]+)/.exec(line);
    if (fnMatch) {
      symbols.push({
        id: `${file}#${fnMatch[2]}`,
        name: fnMatch[2],
        kind: pendingCommand ? "command" : "function",
        file,
        startLine: i + 1,
        endLine: i + 1,
        exported: !!fnMatch[1] || pendingCommand,
        signature: line.slice(0, 160),
      });
      pendingCommand = false;
      continue;
    }
    const structMatch = /^(pub(?:\([^)]*\))?\s+)?struct\s+([A-Z][a-zA-Z0-9_]*)/.exec(line);
    if (structMatch) {
      symbols.push({
        id: `${file}#${structMatch[2]}`,
        name: structMatch[2],
        kind: "struct",
        file,
        startLine: i + 1,
        endLine: i + 1,
        exported: !!structMatch[1],
        signature: line.slice(0, 160),
      });
    }
    pendingCommand = false;
  }
  return { file, symbols, references, calls };
}

const PY_NOT_CALLS = new Set([
  "if",
  "elif",
  "while",
  "for",
  "return",
  "and",
  "or",
  "not",
  "in",
  "is",
  "with",
  "assert",
  "del",
  "print",
  "lambda",
  "yield",
  "await",
  "except",
  "raise",
  "def",
  "class",
  "super",
  "isinstance",
  "len",
  "str",
  "int",
  "float",
  "bool",
  "list",
  "dict",
  "set",
  "tuple",
  "range",
  "enumerate",
  "zip",
  "type",
]);

/**
 * Python by its layout: classes, functions, methods (a def inside a class), module constants (UPPER_CASE), imports
 * and the calls each function makes. A block ends at the last code line before the next line indented no deeper than
 * its own `def`/`class`; lines inside triple-quoted strings are skipped. Names starting with `_` are not exported.
 */
export function indexPythonSource(file: string, content: string): FileSymbolIndex {
  const symbols: SymbolNode[] = [];
  const references: SymbolReference[] = [];
  const calls: CallGraphEdge[] = [];
  const lines = content.split(/\r?\n/);
  // Open blocks, innermost last: the symbol and the indent of its header line.
  const open: { node: SymbolNode; indent: number }[] = [];
  let inString: string | null = null;
  let lastCode = 0;
  const close = (indent: number) => {
    while (open.length > 0 && open[open.length - 1].indent >= indent) open.pop()!.node.endLine = lastCode;
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    const lineNo = i + 1;
    if (inString) {
      if (line.includes(inString)) inString = null;
      lastCode = lineNo;
      continue;
    }
    if (!line || line.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    close(indent);
    lastCode = lineNo;
    // A triple-quoted string that does not close on this line hides the lines after it.
    const quote = /("""|''')/.exec(line);
    if (quote && line.split(quote[1]).length === 2) inString = quote[1];

    const def = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(line);
    const cls = /^class\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
    if (def || cls) {
      const name = def ? def[1] : cls![1];
      const parent = open[open.length - 1]?.node;
      const kind: SymbolKind = cls ? "class" : parent?.kind === "class" ? "method" : "function";
      const node: SymbolNode = {
        id: parent ? `${parent.id}.${name}` : `${file}#${name}`,
        name,
        kind,
        file,
        startLine: lineNo,
        endLine: lineNo,
        exported: !name.startsWith("_") && !parent?.name.startsWith("_"),
        signature: line.slice(0, 160),
      };
      symbols.push(node);
      open.push({ node, indent });
      continue;
    }
    if (indent === 0) {
      const constant = /^([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=(?!=)/.exec(line);
      if (constant) {
        symbols.push({
          id: `${file}#${constant[1]}`,
          name: constant[1],
          kind: "const",
          file,
          startLine: lineNo,
          endLine: lineNo,
          exported: true,
          signature: line.slice(0, 160),
        });
      }
      const from = /^from\s+[\w.]+\s+import\s+(.+)$/.exec(line);
      const imp = /^import\s+(.+)$/.exec(line);
      const imported = (from?.[1] ?? imp?.[1] ?? "").replace(/[()]/g, "").split(",");
      for (const part of imported) {
        const nm = part
          .trim()
          .split(/\s+as\s+/)
          .pop()
          ?.trim();
        if (nm && nm !== "*" && /^[\w.]+$/.test(nm))
          references.push({ symbolName: nm, file, line: lineNo, kind: "import" });
      }
    }
    // Calls made inside the innermost function or method.
    const fn = [...open].reverse().find((o) => o.node.kind === "function" || o.node.kind === "method")?.node;
    if (fn) {
      const callRe = /(?:^|[^\w.])([A-Za-z_][A-Za-z0-9_]*)\s*\(|\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
      let m: RegExpExecArray | null;
      while ((m = callRe.exec(line)) !== null) {
        const callee = m[1] ?? m[2];
        if (!callee || PY_NOT_CALLS.has(callee)) continue;
        calls.push({ callerId: fn.id, calleeName: callee, file, line: lineNo });
        references.push({ symbolName: callee, file, line: lineNo, kind: "call" });
      }
    }
  }
  close(-1);
  return { file, symbols, references, calls };
}

/** Dispatch AST/structural indexing by file extension. */
export function indexSourceFile(file: string, content: string): FileSymbolIndex {
  if (/\.(tsx?|jsx?|mjs|cjs)$/.test(file)) return indexTypeScriptAst(file, content);
  if (file.endsWith(".rs")) return indexRustSource(file, content);
  if (/\.pyi?$/.test(file)) return indexPythonSource(file, content);
  return { file, symbols: [], references: [], calls: [] };
}

/** Parse Architecture Decision Records (D1..D99) from docs/BUILD_PLAN.md. */
export function parseAdrsFromMarkdown(markdown: string, source = "docs/BUILD_PLAN.md"): AdrRecord[] {
  const out: AdrRecord[] = [];
  const re = /^-\s+(D\d+)\s+\(([^)]+)\):\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    out.push({
      id: m[1],
      title: `${m[1]} (${m[2]})`,
      summary: m[3].trim().slice(0, 260),
      source,
    });
  }
  return out;
}

/** Retrieve targeted symbol, call-graph neighbor, ADR, and failure-pattern slices within a token budget. */
export function retrieveTargetedContext(input: {
  query: string;
  files: FileSymbolIndex[];
  memory?: ProjectMemoryIndex;
  budgetTokens?: number;
}): TargetedContextResult {
  const budgetTokens = Math.max(200, input.budgetTokens ?? 2400);
  const terms = input.query
    .toLowerCase()
    .split(/[^a-z0-9_./-]+/)
    .filter((t) => t.length >= 2);
  const memory = input.memory ?? { gitChurn: {}, adrs: [], failures: [] };
  const candidates: TargetedContextSlice[] = [];

  const scoreText = (haystack: string): number => {
    const low = haystack.toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (low === t) score += 10;
      else if (low.includes(t)) score += 4;
    }
    return score;
  };

  const allSymbols = input.files.flatMap((f) => f.symbols);
  const allCalls = input.files.flatMap((f) => f.calls);
  const matchedIds = new Set<string>();

  for (const sym of allSymbols) {
    const churnBoost = Math.min(3, (memory.gitChurn[sym.file] ?? 0) * 0.25);
    const base = scoreText(`${sym.name} ${sym.file} ${sym.signature}`) + (sym.exported ? 1 : 0) + churnBoost;
    if (base > churnBoost + (sym.exported ? 1 : 0)) {
      matchedIds.add(sym.id);
      candidates.push({
        kind: "symbol",
        title: `${sym.kind} ${sym.name}`,
        file: sym.file,
        lineRange: [sym.startLine, sym.endLine],
        score: base,
        excerpt: `${sym.file}:${sym.startLine}-${sym.endLine} · ${sym.signature}`,
      });
    }
  }

  // Pull 1-hop call-graph neighbors for matched symbols.
  for (const edge of allCalls) {
    if (!matchedIds.has(edge.callerId)) continue;
    const target = allSymbols.find((s) => s.name === edge.calleeName);
    if (!target || matchedIds.has(target.id)) continue;
    matchedIds.add(target.id);
    candidates.push({
      kind: "call-neighbor",
      title: `calls ${target.name}`,
      file: target.file,
      lineRange: [target.startLine, target.endLine],
      score: 3.5,
      excerpt: `${target.file}:${target.startLine} · ${target.signature}`,
    });
  }

  for (const adr of memory.adrs) {
    const s = scoreText(`${adr.id} ${adr.title} ${adr.summary}`);
    if (s > 0) {
      candidates.push({
        kind: "adr",
        title: adr.title,
        file: adr.source,
        score: s + 1.5,
        excerpt: adr.summary,
      });
    }
  }

  for (const fail of memory.failures) {
    const s = scoreText(`${fail.phase} ${fail.file ?? ""} ${fail.summary}`);
    if (s > 0) {
      candidates.push({
        kind: "failure-pattern",
        title: `Prior failure (${fail.phase})`,
        file: fail.file,
        score: s + 2,
        excerpt: fail.summary,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const slices: TargetedContextSlice[] = [];
  let estimatedTokens = 0;
  for (const c of candidates) {
    const est = Math.ceil((c.title.length + c.excerpt.length + 24) / 4);
    if (estimatedTokens + est > budgetTokens && slices.length > 0) break;
    slices.push(c);
    estimatedTokens += est;
  }

  return { query: input.query, estimatedTokens, slices };
}
