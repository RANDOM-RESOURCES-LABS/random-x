// Per-step model routing by task type. Before each user turn, RANDOM classifies the
// task (reasoning / coding / edits / chat / multimodal / hybrid) and switches to the
// model best suited for it, then sends the turn.
// No quota thresholds, no "why" banner: the model just follows the tiers the owner
// configured. Disabled by default — no behavior change until opted in.

export type TaskType = "reasoning" | "coding" | "edits" | "chat" | "multimodal" | "hybrid";

export interface AutoRoutingTiers {
  /** Cheap/fast model for small edits and chit-chat. "providerID/modelID", "" = unset. */
  cheap: string;
  /** Strongest model for reasoning, architecture, hard debugging. "providerID/modelID", "" = unset. */
  best: string;
  /** Model that reads images, for visual tasks. "providerID/modelID", "" = unset. */
  vision: string;
}

export interface AutoRoutingConfig {
  enabled: boolean;
  tiers: AutoRoutingTiers;
}

export interface AttachmentLike {
  mime?: string;
  kind?: string;
}

export const DEFAULT_TIERS: AutoRoutingTiers = { cheap: "", best: "", vision: "" };

export const emptyConfig: AutoRoutingConfig = { enabled: false, tiers: { ...DEFAULT_TIERS } };

// Task-type keywords, ordered so more specific signals win first.
const REASONING =
  /\b(plan|planning|architecture|architect|design|strategy|decide|reasoning|analyze|evaluation|compare|review|specification|spec|outline|roadmap)\b/;
const HYBRID =
  /(and|then|also|after that|next|plus|additionally|furthermore).{0,100}(create|build|write|implement|fix|edit|change|refactor|make|add|remove)/;
const CODING =
  /\b(implement|build|create|write|code|function|class|component|refactor|debug|fix|test|unit test|api|endpoint|database|query|script|deploy|pipeline|merge|commit|push|pull request|lint|type|typescript|javascript|react|node|python|rust|go|sql|html|css)\b/;
const EDITS =
  /\b(edit|patch|update|rename|move|delete|remove|format|fix|fix typo|small change|tweak|adjust|correct|replace)\b/;

/** Classify a turn's task type from its text and attachments. Pure, offline, testable. */
export function detectTaskType(text: string, attachments: AttachmentLike[] = []): TaskType {
  // Images/video/audio -> vision task
  if (attachments.some((a) => a.kind === "image" || /^(image\/|video\/|audio\/)/.test(a.mime ?? ""))) {
    return "multimodal";
  }

  const t = text.toLowerCase();

  // Reasoning / architecture / planning
  if (REASONING.test(t)) return "reasoning";

  // Hybrid: substantial multi-part requests
  if (HYBRID.test(t) || t.split(/[.!?]+/).filter(Boolean).length >= 3) return "hybrid";

  // Small edits (checked before coding so "fix a typo" is an edit, not code)
  if (EDITS.test(t)) return "edits";

  // Coding / implementation
  if (CODING.test(t)) return "coding";

  // Default: chat
  return "chat";
}

/** Map a task type to the tier's model ID. Returns null when that tier isn't configured. */
export function pickModelForTask(taskType: TaskType, tiers: AutoRoutingTiers): string | null {
  switch (taskType) {
    case "reasoning":
    case "coding":
    case "hybrid":
      return tiers.best || null;
    case "edits":
    case "chat":
      return tiers.cheap || null;
    case "multimodal":
      return tiers.vision || tiers.best || null;
  }
}

/** Whether the session should switch models before this turn. */
export function shouldSwitch(currentModel: string, pickedModel: string | null): boolean {
  if (!pickedModel) return false;
  return pickedModel !== currentModel;
}

/** Parse "providerID/modelID" -> { id, providerID }, or null when malformed. */
export function parseModelId(value: string): { id: string; providerID: string } | null {
  const i = value.indexOf("/");
  if (i <= 0 || i === value.length - 1) return null;
  return { providerID: value.slice(0, i), id: value.slice(i + 1) };
}
