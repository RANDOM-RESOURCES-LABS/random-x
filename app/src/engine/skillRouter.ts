// Auto-Connected Skills Router:
// Skills are auto-connected by default (users never have to click "Use").
// Matches high-confidence domain keywords in a prompt against enabled skills and activates them automatically,
// without injecting unrelated skills into generic coding/benchmark tasks.

import type { Engine } from "./store";

export interface SkillAutoConfig {
  autoConnect: boolean;
  disabledIds: string[];
}

export interface SkillDescriptor {
  id?: string;
  name?: string;
  description?: string;
}

const GENERIC_TOKENS = new Set([
  "best",
  "practices",
  "core",
  "create",
  "creator",
  "docs",
  "elements",
  "frameworks",
  "performance",
  "plugins",
  "react",
  "render",
  "saas",
  "studio",
  "upgrade",
  "utils",
  "design",
  "skill",
  "skills",
  "code",
  "build",
  "app",
]);

/** Returns true when a skill is auto-connected for sessions. */
export function isSkillAutoConnected(skillId: string, cfg: SkillAutoConfig): boolean {
  return cfg.autoConnect && !cfg.disabledIds.includes(skillId);
}

/**
 * Match up to 2 high-confidence enabled skills whose domain/slug explicitly aligns with `prompt`.
 * Avoids false positives on plain backend/Python/CLI prompts.
 */
export function matchPromptSkills(
  prompt: string,
  skills: readonly SkillDescriptor[],
  cfg: SkillAutoConfig,
  alreadyLoadedIds: ReadonlySet<string> = new Set(),
): string[] {
  if (!cfg.autoConnect) return [];
  const low = prompt.toLowerCase();
  if (!low.trim()) return [];

  const scored: Array<{ id: string; score: number }> = [];
  for (const sk of skills) {
    const id = (sk.id || sk.name || "").trim();
    if (!id || cfg.disabledIds.includes(id) || alreadyLoadedIds.has(id)) continue;
    const slug = id.toLowerCase();
    let score = 0;

    // Direct exact slug or "@slug" mention
    if (low.includes(slug) || low.includes(slug.replace(/-/g, " "))) {
      score += 10;
    }

    // Domain-specific multi-token match (e.g. remotion, gsap, scrolltide, impeccable, ui-tokens)
    const parts = slug.split(/[-_]+/).filter((p) => p.length >= 3);
    const distinctive = parts.filter((p) => !GENERIC_TOKENS.has(p));
    if (distinctive.length > 0 && distinctive.every((tok) => new RegExp(`\\b${tok}\\b`, "i").test(low))) {
      score += distinctive.length >= 2 ? 8 : 5;
    }

    // Explicit phrase match for high-value design/token skills
    if (slug === "ui-tokens" && /\b(design tokens?|oklch|wcag|color contrast|colour contrast)\b/i.test(low)) {
      score += 7;
    }
    if (slug === "frontend-design" && /\b(landing page|redesign ui|visual design|design system)\b/i.test(low)) {
      score += 6;
    }

    if (score >= 5) scored.push({ id, score });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)
    .map((s) => s.id);
}

/** Automatically connect high-confidence matching skills to a session before/with a user prompt. */
export async function autoConnectSkillsForPrompt(
  engine: Engine,
  opts: {
    machineId: string;
    sessionID: string;
    directory: string | undefined;
    prompt: string;
    skillsCfg: SkillAutoConfig;
    alreadyLoadedIds?: ReadonlySet<string>;
  },
): Promise<string[]> {
  if (!opts.skillsCfg.autoConnect) return [];
  const c = engine.client(opts.machineId);
  const res = await c.skill
    .list(opts.directory ? { location: { directory: opts.directory } } : undefined)
    .catch(() => ({ data: [] }));
  const matched = matchPromptSkills(opts.prompt, res.data ?? [], opts.skillsCfg, opts.alreadyLoadedIds);
  for (const id of matched) {
    await c.session.skill({ sessionID: opts.sessionID, id }).catch(() => undefined);
  }
  return matched;
}
