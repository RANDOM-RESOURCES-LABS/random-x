import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentPicker, ModelPicker, normalizeAgentChoices } from "./Pickers";

describe("Pickers consolidation", () => {
  afterEach(() => cleanup());

  it("removes Default agent, merges into Auto first, and hides internal and helper agents", () => {
    const normalized = normalizeAgentChoices([
      { id: "build", name: "Build" },
      { id: "title", name: "Title" },
      { id: "designer", name: "Designer" },
      { id: "auto", name: "Auto" },
      { id: "plan", name: "Plan" },
    ]);
    expect(normalized.map((a) => a.id)).toEqual(["auto", "build", "plan"]);

    const onChange = vi.fn();
    render(() => <AgentPicker compact agents={normalized} value="" onChange={onChange} />);
    const btn = screen.getByRole("button", { name: "Agent: Auto" });
    fireEvent.click(btn);
    expect(screen.queryByText("Default agent")).toBeNull();
    expect(screen.getByRole("menuitemradio", { name: "Auto" })).toBeTruthy();
  });

  it("searches models by short name, merges one model offered twice, and picks a provider", () => {
    const onChange = vi.fn();
    const m = (providerID: string, id: string, name: string, context = 0, vision = false) => ({
      value: `${providerID}/${id}`,
      providerID,
      id,
      name,
      context,
      vision,
      variants: [],
    });
    render(() => (
      <ModelPicker
        compact
        models={[
          m("gateway", "groq-fast", "groq-fast", 7168),
          m("local", "groq-fast", "groq-fast", 32768),
          m("deepseek", "deepseek-flash", "DeepSeek Flash (paid, cheaper)", 1048576, true),
        ]}
        providers={[
          { id: "gateway", name: "Model gateway" },
          { id: "local", name: "Local server" },
        ]}
        value="deepseek/deepseek-flash"
        onChange={onChange}
      />
    ));
    const pill = screen.getByRole("button", { name: "Model: DeepSeek Flash" });
    fireEvent.click(pill);
    expect(screen.queryByText(/paid, cheaper/)).toBeNull();
    fireEvent.input(screen.getByRole("textbox", { name: "Search models" }), { target: { value: "groq" } });
    expect(screen.getAllByRole("option").length).toBe(1);
    const viaLocal = screen.getAllByRole("button").find((b) => b.textContent?.startsWith("Local server ·"));
    expect(viaLocal).toBeTruthy();
    fireEvent.click(viaLocal!);
    expect(onChange).toHaveBeenCalledWith("local/groq-fast");
  });

  it("calls onChange with empty string when Auto model (engine default) is clicked", () => {
    const onChange = vi.fn();
    render(() => (
      <ModelPicker
        compact
        models={[
          {
            value: "deepseek/deepseek-flash",
            providerID: "deepseek",
            id: "deepseek-flash",
            name: "DeepSeek Flash",
            context: 128000,
            vision: false,
            variants: [],
          },
        ]}
        providers={[{ id: "deepseek", name: "DeepSeek" }]}
        value="deepseek/deepseek-flash"
        onChange={onChange}
      />
    ));
    fireEvent.click(screen.getByRole("button", { name: "Model: DeepSeek Flash" }));
    fireEvent.click(screen.getByRole("option", { name: /Auto model/i }));
    expect(onChange).toHaveBeenCalledWith("");
  });
});
