import { describe, expect, it } from "vitest";
import { allowed, registrationPath } from "../../dev/localEngine";

describe("dev server local engine endpoint", () => {
  it("answers only same-origin requests to localhost", () => {
    expect(allowed({ host: "localhost:1420", "sec-fetch-site": "same-origin" })).toBe(true);
    expect(allowed({ host: "127.0.0.1:1420", "sec-fetch-site": "same-origin" })).toBe(true);
    expect(allowed({ host: "localhost:1420", "sec-fetch-site": "cross-site" })).toBe(false);
    expect(allowed({ host: "localhost:1420" })).toBe(false);
    expect(allowed({ host: "evil.example:1420", "sec-fetch-site": "same-origin" })).toBe(false);
    expect(allowed({ host: "localhost.evil.example", "sec-fetch-site": "same-origin" })).toBe(false);
  });
  it("finds the registration file like the desktop shell", () => {
    expect(registrationPath({}, "/home/a")).toBe("/home/a/.local/state/opencode/service.json");
    expect(registrationPath({ XDG_STATE_HOME: "/x/state" }, "/home/a")).toBe("/x/state/opencode/service.json");
  });
});
