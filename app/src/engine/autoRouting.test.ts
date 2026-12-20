import { describe, expect, it } from "vitest";
import {
  type AttachmentLike,
  detectTaskType,
  emptyConfig,
  parseModelId,
  pickModelForTask,
  shouldSwitch,
  type TaskType,
} from "./autoRouting";

describe("detectTaskType", () => {
  const t = (text: string, attachments: AttachmentLike[] = []): TaskType => detectTaskType(text, attachments);

  it("returns chat for plain conversation", () => {
    expect(t("Hello, how are you?")).toBe("chat");
    expect(t("What is the capital of France?")).toBe("chat");
  });

  it("returns reasoning for planning and architecture", () => {
    expect(t("Plan a refactor of the auth module")).toBe("reasoning");
    expect(t("Design the database schema for users")).toBe("reasoning");
    expect(t("Review this architecture decision")).toBe("reasoning");
    expect(t("Evaluate the strategy for migration")).toBe("reasoning");
  });

  it("returns coding for implementation work", () => {
    expect(t("Implement a login endpoint")).toBe("coding");
    expect(t("Write a React component for the dashboard")).toBe("coding");
    expect(t("Refactor this function to be cleaner")).toBe("coding");
    expect(t("Debug the failing unit test")).toBe("coding");
    expect(t("Create a REST API endpoint")).toBe("coding");
  });

  it("returns hybrid for multi-part requests", () => {
    expect(t("Build the login page and then add tests for it")).toBe("hybrid");
    expect(t("Create the component and refactor the utils")).toBe("hybrid");
    expect(t("One. Two. Three.")).toBe("hybrid");
  });

  it("returns edits for small changes", () => {
    expect(t("Fix the typo in the README")).toBe("edits");
    expect(t("Rename the variable to be clearer")).toBe("edits");
    expect(t("Update the config file")).toBe("edits");
    expect(t("Delete the unused import")).toBe("edits");
  });

  it("returns multimodal for image attachments", () => {
    expect(t("Describe this", [{ kind: "image", mime: "image/png" }])).toBe("multimodal");
    expect(t("What is in this video", [{ mime: "video/mp4" }])).toBe("multimodal");
  });

  it("prefers multimodal over reasoning when an image is attached", () => {
    expect(t("Plan the UI layout", [{ kind: "image", mime: "image/png" }])).toBe("multimodal");
  });

  it("prefers reasoning over coding for planning words", () => {
    expect(t("Plan the refactor of the login endpoint")).toBe("reasoning");
  });

  it("is case-insensitive", () => {
    expect(t("PLAN THE MIGRATION")).toBe("reasoning");
    expect(t("Implement The Endpoint")).toBe("coding");
  });
});

describe("pickModelForTask", () => {
  const tiers = { cheap: "groq/haiku", best: "anthropic/opus", vision: "anthropic/claude-vision" };

  it("maps reasoning to best", () => {
    expect(pickModelForTask("reasoning", tiers)).toBe("anthropic/opus");
  });
  it("maps coding to best", () => {
    expect(pickModelForTask("coding", tiers)).toBe("anthropic/opus");
  });
  it("maps hybrid to best", () => {
    expect(pickModelForTask("hybrid", tiers)).toBe("anthropic/opus");
  });
  it("maps edits to cheap", () => {
    expect(pickModelForTask("edits", tiers)).toBe("groq/haiku");
  });
  it("maps chat to cheap", () => {
    expect(pickModelForTask("chat", tiers)).toBe("groq/haiku");
  });
  it("maps multimodal to vision, falling back to best", () => {
    expect(pickModelForTask("multimodal", tiers)).toBe("anthropic/claude-vision");
    expect(pickModelForTask("multimodal", { cheap: "", best: "anthropic/opus", vision: "" })).toBe("anthropic/opus");
  });

  it("returns null when the tier is not configured", () => {
    expect(pickModelForTask("reasoning", { cheap: "", best: "", vision: "" })).toBeNull();
    expect(pickModelForTask("edits", { cheap: "", best: "anthropic/opus", vision: "" })).toBeNull();
  });
});

describe("shouldSwitch", () => {
  it("returns true when picked differs from current", () => {
    expect(shouldSwitch("groq/haiku", "anthropic/opus")).toBe(true);
  });
  it("returns false when they are the same", () => {
    expect(shouldSwitch("anthropic/opus", "anthropic/opus")).toBe(false);
  });
  it("returns false when picked is null", () => {
    expect(shouldSwitch("groq/haiku", null)).toBe(false);
  });
});

describe("parseModelId", () => {
  it("parses providerID/modelID", () => {
    expect(parseModelId("anthropic/claude-3-opus")).toEqual({ providerID: "anthropic", id: "claude-3-opus" });
  });
  it("returns null for malformed values", () => {
    expect(parseModelId("")).toBeNull();
    expect(parseModelId("anthropic")).toBeNull();
    expect(parseModelId("/model")).toBeNull();
    expect(parseModelId("provider/")).toBeNull();
  });
});

describe("defaults", () => {
  it("emptyConfig is disabled with empty tiers", () => {
    expect(emptyConfig.enabled).toBe(false);
    expect(emptyConfig.tiers).toEqual({ cheap: "", best: "", vision: "" });
  });
});
