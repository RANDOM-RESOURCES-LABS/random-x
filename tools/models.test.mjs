// Tests for model auto-detection: node --test tools/
// A stand-in proxy (a real HTTP server on localhost) plays LiteLLM, llama.cpp and broken servers.

import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import os from "node:os"
import { join } from "node:path"
import { after, before, describe, it } from "node:test"
import {
  buildModels, discover, keyFileOf, modelEntry, parseModelInfo, parseModelList, referencedModels,
} from "./models.mjs"

describe("parsing server answers", () => {
  it("reads ids from /v1/models and ignores junk", () => {
    assert.deepEqual(parseModelList({ data: [{ id: "a" }, { id: " b " }, { id: "a" }, {}, null, { id: 3 }] }), ["a", "b"])
    assert.equal(parseModelList({ models: [] }), null)
    assert.equal(parseModelList(null), null)
    assert.deepEqual(parseModelList({ data: [] }), [])
  })
  it("reads limits, images and tools from LiteLLM's /model/info", () => {
    const info = parseModelInfo({
      data: [
        { model_name: "x", model_info: { max_input_tokens: 400000, max_output_tokens: 16384, supports_vision: true, mode: "chat" } },
        { model_name: "y", model_info: { max_tokens: 8192, supports_function_calling: false } },
        { model_name: "z", model_info: { max_input_tokens: "lots", max_output_tokens: -1 } },
        { model_name: "x", model_info: { max_input_tokens: 1 } },
      ],
    })
    assert.deepEqual(info.x, { context: 400000, output: 16384, vision: true, tools: true, mode: "chat" })
    assert.equal(info.y.context, 8192)
    assert.equal(info.y.tools, false)
    assert.equal(info.z.context, undefined)
    assert.equal(info.z.output, undefined)
    assert.deepEqual(parseModelInfo("nope"), {})
  })
})

describe("building the models block", () => {
  const overrides = {
    "nvidia-coder": { name: "Nemotron (default)", limit: { context: 1048576 } },
    retired: { name: "Old one" },
    secret: { hidden: true },
  }
  it("lists what the server serves; overrides only rename and correct", () => {
    const r = buildModels({
      served: ["nvidia-coder", "brand-new", "secret"],
      info: { "brand-new": { context: 128000, output: 8192, vision: true, tools: true, mode: "chat" } },
      overrides,
      previous: ["nvidia-coder", "retired"],
    })
    assert.deepEqual(Object.keys(r.models), ["nvidia-coder", "brand-new"])
    assert.equal(r.models["nvidia-coder"].name, "Nemotron (default)")
    assert.equal(r.models["nvidia-coder"].limit.context, 1048576)
    assert.equal(r.models["brand-new"].name, "brand-new")
    assert.deepEqual(r.models["brand-new"].capabilities.input, ["text", "image"])
    assert.deepEqual(r.added, ["brand-new"])
    assert.deepEqual(r.gone, ["retired"])
    assert.equal("hidden" in r.models["nvidia-coder"], false)
  })
  it("uses the overrides as the list when the server's list is unknown", () => {
    const r = buildModels({ served: null, overrides, previous: [] })
    assert.deepEqual(Object.keys(r.models), ["nvidia-coder", "retired"])
  })
  it("skips embedding and other non-chat models", () => {
    const r = buildModels({
      served: ["text-embedding-3", "whisper-1", "rerank-v2", "img", "chat-ok"],
      info: { img: { mode: "image_generation" } },
    })
    assert.deepEqual(Object.keys(r.models), ["chat-ok"])
  })
  it("gives safe defaults to a model the server says nothing about", () => {
    const e = modelEntry("m")
    assert.deepEqual(e.limit, { context: 32768, output: 4096 })
    assert.equal(e.capabilities.tools, true)
    assert.deepEqual(e.capabilities.input, ["text"])
  })
  it("keeps an override's capabilities and limits field by field", () => {
    const e = modelEntry("m", { context: 1000, output: 100, vision: false }, { capabilities: { input: ["text", "image"] }, limit: { output: 50 } })
    assert.deepEqual(e.capabilities.input, ["text", "image"])
    assert.equal(e.capabilities.tools, true)
    assert.deepEqual(e.limit, { context: 1000, output: 50 })
  })
})

describe("models the setup names", () => {
  it("collects the default, agents in the config and agent files", () => {
    const refs = referencedModels(
      { model: "gateway/a", agents: { title: { model: "gateway/b" }, build: {} } },
      ["---\nname: x\nmodel: gateway/c\n---\nbody", "---\nname: y\n---\nno model"],
    )
    assert.deepEqual(refs.sort(), ["gateway/a", "gateway/b", "gateway/c"])
  })
  it("finds a provider's key file", () => {
    assert.equal(keyFileOf({ settings: { apiKey: "{file:~/.config/opencode/gateway.key}" } }), "~/.config/opencode/gateway.key")
    assert.equal(keyFileOf({ settings: { apiKey: "{env:X}" } }), null)
    assert.equal(keyFileOf({}), null)
  })
})

describe("asking a server (stand-in proxy)", () => {
  let server, base, dir, keyFile
  const seen = []
  before(async () => {
    dir = mkdtempSync(join(os.tmpdir(), "eg-models-"))
    keyFile = join(dir, "forge.key")
    writeFileSync(keyFile, "sk-test-123\n")
    server = createServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization })
      const json = (code, body) => {
        res.writeHead(code, { "Content-Type": "application/json" })
        res.end(typeof body === "string" ? body : JSON.stringify(body))
      }
      if (req.url === "/litellm/v1/models") return json(200, { data: [{ id: "nvidia-coder" }, { id: "brand-new" }] })
      if (req.url === "/litellm/model/info")
        return json(200, { data: [{ model_name: "brand-new", model_info: { max_input_tokens: 64000, supports_vision: true } }] })
      if (req.url === "/llama/v1/models") return json(200, { object: "list", data: [{ id: "auto" }, { id: "coder" }] })
      if (req.url === "/llama/model/info") return json(404, { error: "not found" })
      if (req.url === "/locked/v1/models") return json(401, { error: "bad key" })
      if (req.url === "/garbage/v1/models") return json(200, "<html>proxy login</html>")
      if (req.url === "/slow/v1/models") return void setTimeout(() => json(200, { data: [] }), 2000)
      json(404, {})
    })
    await new Promise((r) => server.listen(0, "127.0.0.1", r))
    base = `http://127.0.0.1:${server.address().port}`
  })
  after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("reads LiteLLM's list and details, sending the key only as a bearer header", async () => {
    const r = await discover(`${base}/litellm/v1`, keyFile)
    assert.deepEqual(r.ids, ["nvidia-coder", "brand-new"])
    assert.equal(r.info["brand-new"].context, 64000)
    assert.ok(seen.filter((s) => s.url.startsWith("/litellm")).every((s) => s.auth === "Bearer sk-test-123"))
  })
  it("works with servers that have no /model/info (llama.cpp)", async () => {
    const r = await discover(`${base}/llama/v1/`, null)
    assert.deepEqual(r.ids, ["auto", "coder"])
    assert.deepEqual(r.info, {})
  })
  it("says why in plain words when the server refuses, answers nonsense, is slow or is off", async () => {
    await assert.rejects(discover(`${base}/locked/v1`, keyFile), /HTTP 401/)
    await assert.rejects(discover(`${base}/garbage/v1`, null), /could not list models/)
    await assert.rejects(discover(`${base}/slow/v1`, null, { ms: 200 }), /no answer/)
    await assert.rejects(discover("http://127.0.0.1:9/v1", null, { ms: 1000 }), /no answer/)
  })
  it("never puts the key in an error message", async () => {
    const err = await discover(`${base}/locked/v1`, keyFile).catch((e) => e)
    assert.ok(!String(err.message).includes("sk-test-123"))
  })
})
