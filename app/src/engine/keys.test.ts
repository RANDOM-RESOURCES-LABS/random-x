import { describe, expect, it } from "vitest";
import {
  configApiKey,
  expandHome,
  keySourceLabel,
  parseKeyRef,
  posixQuote,
  splitPath,
  withKeyFile,
  withoutProvider,
  withProviderAllowed,
} from "./keys";

const policies = [
  { action: "provider.use", resource: "*", effect: "deny" },
  { action: "provider.use", resource: "gateway", effect: "allow" },
  { action: "provider.use", resource: "deepseek", effect: "allow" },
];

describe("provider keys", () => {
  it("reads where a config key comes from without keeping literal keys", () => {
    expect(parseKeyRef("{file:~/.config/opencode/gateway.key}")).toEqual({
      kind: "file",
      path: "~/.config/opencode/gateway.key",
    });
    expect(parseKeyRef("{env:DEEPSEEK_API_KEY}")).toEqual({ kind: "env", name: "DEEPSEEK_API_KEY" });
    expect(parseKeyRef("sk-live-123")).toEqual({ kind: "inline" });
    expect(parseKeyRef("")).toBeNull();
    expect(parseKeyRef(undefined)).toBeNull();
    expect(configApiKey({ settings: { apiKey: "{file:/k}" } })).toBe("{file:/k}");
    expect(configApiKey({ options: { apiKey: "{env:X}" } })).toBe("{env:X}");
    expect(configApiKey({ apiKey: "x" })).toBe("x");
  });

  it("describes each source in plain words", () => {
    expect(keySourceLabel({ kind: "file", path: "~/.config/opencode/gateway.key" }, true)).toBe(
      "Key from file ~/.config/opencode/gateway.key",
    );
    expect(keySourceLabel({ kind: "engine", credentialID: "c", label: "x" }, true)).toBe("Key saved in the engine");
    expect(keySourceLabel({ kind: "none" }, true)).toBe("No key saved");
    expect(keySourceLabel({ kind: "none" }, false)).toBe("No key needed");
  });

  it("expands ~ on the engine's machine and splits paths", () => {
    expect(expandHome("~/.config/opencode/gateway.key", "/Users/me/")).toBe("/Users/me/.config/opencode/gateway.key");
    expect(expandHome("/etc/k", "/Users/me")).toBe("/etc/k");
    expect(splitPath("/Users/me/.config/opencode/gateway.key")).toEqual({
      dir: "/Users/me/.config/opencode",
      name: "gateway.key",
    });
    expect(splitPath("C:\\Users\\Alex\\k.key")).toEqual({ dir: "C:\\Users\\Alex", name: "k.key" });
    expect(posixQuote("/a/o'b")).toBe(`'/a/o'\\''b'`);
  });

  it("removes a provider and its policies, leaving the rest", () => {
    const data = { model: "gateway/x", providers: { gateway: {}, deepseek: {} }, policies };
    const next = withoutProvider(data, "deepseek");
    expect(next.providers).toEqual({ gateway: {} });
    expect(next.policies).toEqual(policies.slice(0, 2));
    expect(data.providers).toHaveProperty("deepseek");
  });

  it("allows a new provider only when providers are denied by default", () => {
    expect(withProviderAllowed({ policies }, "ollama").policies).toEqual([
      ...policies,
      { action: "provider.use", resource: "ollama", effect: "allow" },
    ]);
    const already = { policies };
    expect(withProviderAllowed(already, "deepseek")).toBe(already);
    const open = { policies: [] };
    expect(withProviderAllowed(open, "ollama")).toBe(open);
  });

  it("moves a plain-text key into a key file reference", () => {
    const data = { providers: { p: { name: "P", apiKey: "secret", options: { apiKey: "secret", x: 1 } } } };
    const next = withKeyFile(data, "p", "~/.config/opencode/p.key");
    expect(next.providers).toEqual({
      p: { name: "P", settings: { apiKey: "{file:~/.config/opencode/p.key}" }, options: { x: 1 } },
    });
    expect(JSON.stringify(next)).not.toContain("secret");
  });
});
