// How models read in pickers: a short name without the notes people put in brackets ("(paid, cheaper)"), raw ids
// made readable ("nvidia-minimax" -> "Nvidia Minimax"), a couple of facts as chips (context size, reads images), and
// one row per model when the same model is offered by several providers.

export interface ModelFacts {
  /** "providerID/modelID", what the engine takes. */
  value: string;
  providerID: string;
  /** The engine's model id within the provider. */
  id: string;
  /** The engine's display name (may carry notes in brackets). */
  name: string;
  /** Context window in tokens (0 when unknown). */
  context: number;
  /** Reads images. */
  vision: boolean;
  variants: string[];
}

/** The display name without trailing bracket notes; a bare id becomes words. */
export function cleanModelName(name: string, id: string): string {
  let n = (name || id).trim();
  for (let i = 0; i < 3; i++) {
    const next = n.replace(/\s*[([][^()[\]]*[)\]]\s*$/, "").trim();
    if (next === n || !next) break;
    n = next;
  }
  if (n === id && /^[a-z0-9][a-z0-9._-]*$/.test(n)) {
    n = n
      .split(/[-_]+/)
      .filter(Boolean)
      .map((w) => (/^v?\d/.test(w) ? w : w[0].toUpperCase() + w.slice(1)))
      .join(" ");
  }
  return n;
}

/** Human label for a model's thinking/effort variant (minimal → Minimal, xhigh → Extra, etc.). */
const THINKING_LABELS: Record<string, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

/** Human label for a model's thinking/effort variant. */
export function thinkingLabel(variant: string): string {
  const key = variant.toLowerCase();
  if (key in THINKING_LABELS) return THINKING_LABELS[key];
  return variant[0].toUpperCase() + variant.slice(1);
}

/** "400K", "1M", "8K" for a context window. */
export function contextLabel(tokens: number): string {
  if (!tokens || tokens <= 0) return "";
  // Binary sizes read as people say them (131072 -> 128K, 1048576 -> 1M); round numbers stay round (400000 -> 400K).
  const binary = tokens % 1024 === 0;
  const mega = binary ? 1_048_576 : 1_000_000;
  const kilo = binary ? 1024 : 1000;
  if (tokens >= mega) return `${Math.round((tokens / mega) * 10) / 10}M`.replace(".0M", "M");
  return `${Math.round(tokens / kilo)}K`;
}

export interface ModelRow {
  /** Key for the merged row: the clean name, lower case. */
  key: string;
  label: string;
  /** Every provider offering it, in provider order; the first is the default pick. */
  options: ModelFacts[];
}

/**
 * One row per clean model name, keeping each provider that offers it as an option. Providers come in the order
 * given (the person's provider order); rows sort by name.
 */
export function mergeModels(models: readonly ModelFacts[], providerOrder: readonly string[] = []): ModelRow[] {
  const rank = (p: string) => {
    const i = providerOrder.indexOf(p);
    return i === -1 ? providerOrder.length : i;
  };
  const rows = new Map<string, ModelRow>();
  for (const m of [...models].sort((a, b) => rank(a.providerID) - rank(b.providerID))) {
    const label = cleanModelName(m.name, m.id);
    const key = label.toLowerCase();
    const row = rows.get(key);
    if (row) row.options.push(m);
    else rows.set(key, { key, label, options: [m] });
  }
  return [...rows.values()].sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}

/** Rows whose name, provider or id contains every word of the query. */
export function filterRows(rows: readonly ModelRow[], query: string, providerName: (id: string) => string): ModelRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...rows];
  return rows.filter((r) => {
    const hay = [r.label, ...r.options.flatMap((o) => [o.id, o.providerID, providerName(o.providerID)])]
      .join(" ")
      .toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
