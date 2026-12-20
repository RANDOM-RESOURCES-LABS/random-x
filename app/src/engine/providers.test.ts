import { describe, expect, it } from "vitest";
import { validateEndpointUrl } from "./providers";

describe("provider registry endpoint validation", () => {
  it("accepts clean http/https endpoints and strips trailing slashes", () => {
    expect(validateEndpointUrl("https://api.deepseek.com/v1/")).toEqual({
      ok: true,
      url: "https://api.deepseek.com/v1",
    });
  });

  it("rejects non-http protocols and embedded credentials", () => {
    expect(validateEndpointUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateEndpointUrl("https://user:secret@api.example.com/v1").ok).toBe(false);
  });
});
