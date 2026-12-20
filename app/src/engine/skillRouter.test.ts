import { describe, expect, it } from "vitest";
import { isSkillAutoConnected, matchPromptSkills } from "./skillRouter";

const SKILLS = [
  { id: "remotion-studio", name: "remotion-studio" },
  { id: "gsap-scrolltrigger", name: "gsap-scrolltrigger" },
  { id: "ui-tokens", name: "ui-tokens" },
  { id: "frontend-design", name: "frontend-design" },
];

describe("skillRouter (auto-connected skills)", () => {
  it("reports skills auto-connected by default unless disabled or turned off globally", () => {
    expect(isSkillAutoConnected("ui-tokens", { autoConnect: true, disabledIds: [] })).toBe(true);
    expect(isSkillAutoConnected("ui-tokens", { autoConnect: true, disabledIds: ["ui-tokens"] })).toBe(false);
    expect(isSkillAutoConnected("ui-tokens", { autoConnect: false, disabledIds: [] })).toBe(false);
  });

  it("matches high-confidence domain prompts without false-triggering on plain backend tasks", () => {
    const cfg = { autoConnect: true, disabledIds: [] };
    expect(matchPromptSkills("Fix the bug in timer.py and run pytest", SKILLS, cfg)).toEqual([]);
    expect(matchPromptSkills("Open remotion studio and preview our video", SKILLS, cfg)).toContain("remotion-studio");
    expect(matchPromptSkills("Check WCAG color contrast with design tokens", SKILLS, cfg)).toContain("ui-tokens");
    expect(
      matchPromptSkills("Open remotion studio", SKILLS, { autoConnect: true, disabledIds: ["remotion-studio"] }),
    ).toEqual([]);
  });
});
