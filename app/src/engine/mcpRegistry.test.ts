import { describe, expect, it } from "vitest";
import { registryId, searchRegistry, toEntry } from "./mcpRegistry";

describe("MCP Registry entries", () => {
  it("makes a remote entry from its streamable-http URL", () => {
    const e = toEntry({
      server: {
        name: "ai.example/papers-search",
        description: " Papers ",
        version: "1.3.0",
        remotes: [{ type: "streamable-http", url: "https://mcp.example.ai/mcp" }],
      },
    });
    expect(e).toMatchObject({
      id: "papers-search",
      kind: "remote",
      description: "Papers",
      config: { type: "remote", url: "https://mcp.example.ai/mcp" },
      needs: [],
    });
  });

  it("runs npm, PyPI and Docker packages pinned to their version, off while keys are missing", () => {
    const npm = toEntry({
      server: {
        name: "io.github.a/fs",
        packages: [
          {
            registryType: "npm",
            identifier: "fs-mcp",
            version: "0.1.2",
            transport: { type: "stdio" },
            environmentVariables: [{ name: "BUCKET", isRequired: true }, { name: "OPTIONAL" }],
          },
        ],
      },
    });
    expect(npm?.config).toEqual({
      type: "local",
      command: ["npx", "-y", "fs-mcp@0.1.2"],
      environment: { BUCKET: "{env:BUCKET}" },
      disabled: true,
    });
    expect(npm?.needs.map((n) => n.name)).toEqual(["BUCKET"]);
    const py = toEntry({
      server: { name: "x/py", packages: [{ registryType: "pypi", identifier: "py-mcp", version: "2" }] },
    });
    expect(py?.config).toEqual({ type: "local", command: ["uvx", "py-mcp==2"] });
    const oci = toEntry({
      server: { name: "x/d", packages: [{ registryType: "oci", identifier: "ghcr.io/x/d", version: "1" }] },
    });
    expect(oci?.config).toEqual({ type: "local", command: ["docker", "run", "-i", "--rm", "ghcr.io/x/d:1"] });
  });

  it("skips old versions, deleted entries and unsupported transports", () => {
    const meta = (m: object) => ({ "io.modelcontextprotocol.registry/official": m });
    expect(
      toEntry({
        server: { name: "a/b", remotes: [{ type: "sse", url: "https://x" }] },
        _meta: meta({ isLatest: false }),
      }),
    ).toBeNull();
    expect(
      toEntry({
        server: { name: "a/b", remotes: [{ type: "sse", url: "https://x" }] },
        _meta: meta({ status: "deleted" }),
      }),
    ).toBeNull();
    expect(
      toEntry({
        server: {
          name: "a/b",
          packages: [{ registryType: "npm", identifier: "x", transport: { type: "streamable-http" } }],
        },
      }),
    ).toBeNull();
    expect(registryId("io.github.Owner/My Server!")).toBe("my-server");
    expect(registryId("com.stripe/mcp")).toBe("stripe");
    expect(registryId("io.github.acme/mcp-server")).toBe("acme");
  });

  it("searches with the query and drops duplicate ids", async () => {
    let asked = "";
    const fake = (async (url: string) => {
      asked = url;
      return new Response(
        JSON.stringify({
          servers: [
            { server: { name: "a/github", remotes: [{ type: "streamable-http", url: "https://one" }] } },
            { server: { name: "b/github", remotes: [{ type: "streamable-http", url: "https://two" }] } },
          ],
        }),
      );
    }) as unknown as typeof fetch;
    const out = await searchRegistry("git hub", { fetch: fake });
    expect(asked).toContain("search=git%20hub");
    expect(out.map((e) => e.config.url)).toEqual(["https://one"]);
    expect(await searchRegistry("g", { fetch: fake })).toEqual([]);
  });
});
