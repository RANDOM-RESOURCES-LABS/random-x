import { describe, expect, it } from "vitest";
import { splitSecrets } from "./SecretText";

describe("splitSecrets", () => {
  it("finds keys by prefix and keeps the rest of the text", () => {
    const parts = splitSecrets("use ghp_abcdefghijklmnopqrstuvwxyz0123456789 then run it");
    expect(parts).toEqual([
      { text: "use ", secret: false },
      { text: "ghp_abcdefghijklmnopqrstuvwxyz0123456789", secret: true },
      { text: " then run it", secret: false },
    ]);
  });
  it("finds labelled long values and Anthropic/OpenAI style keys", () => {
    const parts = splitSecrets('API_KEY="abcdEFGH1234ijklMNOP5678qrst" and sk-ant-api03-ABCDEFGHIJKLMNOPQRST');
    expect(parts.filter((p) => p.secret).map((p) => p.text)).toEqual([
      "abcdEFGH1234ijklMNOP5678qrst",
      "sk-ant-api03-ABCDEFGHIJKLMNOPQRST",
    ]);
  });
  it("leaves ordinary text alone", () => {
    expect(splitSecrets("The token count is 1200 and the key idea is simple.")).toEqual([
      { text: "The token count is 1200 and the key idea is simple.", secret: false },
    ]);
  });
});
