import { describe, expect, it } from "vitest";
import { folderName, isScratch, scratchPath, uniqueProjects } from "../engine/sessions";
import { parentFolder } from "./FolderPicker";

describe("folders", () => {
  it("goes up one folder on macOS, Linux and Windows paths", () => {
    expect(parentFolder("/Users/me/CODE/app")).toBe("/Users/me/CODE");
    expect(parentFolder("/Users/me/CODE/app/")).toBe("/Users/me/CODE");
    expect(parentFolder("/Users")).toBe("/");
    expect(parentFolder("/")).toBeNull();
    expect(parentFolder("C:\\Users\\me")).toBe("C:\\Users");
    expect(parentFolder("C:\\Users")).toBe("C:\\");
    expect(parentFolder("C:\\")).toBeNull();
  });

  it("gives No folder sessions a fresh scratch folder named by the time, shown as No folder", () => {
    const dir = scratchPath("/Users/me/", new Date(2026, 11, 11, 17, 42, 8));
    expect(dir).toBe("/Users/me/.random/scratch/2026-12-11-1742-08");
    expect(isScratch(dir)).toBe(true);
    expect(isScratch("C:\\Users\\me\\.random\\scratch\\x")).toBe(true);
    expect(isScratch("/Users/me/CODE/app")).toBe(false);
    expect(folderName(dir)).toBe("No folder");
    expect(folderName("/Users/me/CODE/app")).toBe("app");
    // A project made inside a No-folder chat's scratch folder shows its own name.
    expect(folderName(`${dir}/lan-tracker`)).toBe("lan-tracker");
    expect(folderName("C:\\Users\\me\\.random\\scratch\\2026-12-18-1145-12")).toBe("No folder");
  });

  it("keeps scratch folders out of the project list", () => {
    const p = (canonical: string) => ({ canonical, time: { created: 1 } });
    expect(uniqueProjects([p("/a"), p("/Users/me/.random/scratch/x")]).map((x) => x.canonical)).toEqual(["/a"]);
  });
});
