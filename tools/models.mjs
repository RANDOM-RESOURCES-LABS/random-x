// Model auto-detection for OpenAI-compatible providers. The installer asks each server which models it
// serves (`/v1/models`, plus LiteLLM's `/model/info` for limits, images and tools when it answers) and writes them into
// the provider's `models` in the installed opencode.json. `models/overrides.json` only adds what a server cannot say:
// friendly names, corrected limits, hidden models. When a server does not answer (offline, CI, travelling), the
// last list that worked is used (cache in OpenCode's config folder), else the overrides alone, so the install never
// fails for it. Pure parts are exported for tests (tools/models.test.mjs).

import { existsSync, readFileSync } from "node:fs"

export const OVERRIDES_FILE = "models/overrides.json"
export const CACHE_FILE = "eg-models-cache.json"

// Defaults for a model the server lists without details: an ordinary chat model that can call tools.
const DEFAULT_LIMIT = { context: 32768, output: 4096 }
// Never chat models, whatever the server says.
const NOT_CHAT = /(^|[-_/])(embed|embedding|rerank|whisper|tts|transcri|moderation|dall-e|image-gen)([-_/]|$)/i

const num = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined)

/** ids from an OpenAI-style `/v1/models` answer ({ data: [{ id }] }); anything else -> null. */
export function parseModelList(body) {
  const list = body && Array.isArray(body.data) ? body.data : null
  if (!list) return null
  const ids = []
  for (const m of list) {
    const id = m && typeof m.id === "string" ? m.id.trim() : ""
    if (id && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/** Per-model details from LiteLLM's `/model/info` ({ data: [{ model_name, model_info }] }); anything else -> {}. */
export function parseModelInfo(body) {
  const out = {}
  for (const row of body && Array.isArray(body.data) ? body.data : []) {
    const id = row && typeof row.model_name === "string" ? row.model_name : ""
    const i = (row && row.model_info) || {}
    if (!id || out[id]) continue
    out[id] = {
      context: num(i.max_input_tokens) ?? num(i.max_tokens),
      output: num(i.max_output_tokens),
      vision: i.supports_vision === true,
      tools: i.supports_function_calling !== false,
      mode: typeof i.mode === "string" ? i.mode : undefined,
    }
  }
  return out
}

/** One OpenCode model entry from what the server said plus the owner's override for it. */
export function modelEntry(id, info = {}, override = {}) {
  const auto = {
    name: id,
    capabilities: {
      tools: info.tools !== false,
      input: info.vision ? ["text", "image"] : ["text"],
      output: ["text"],
    },
    limit: {
      context: info.context ?? DEFAULT_LIMIT.context,
      output: info.output ?? Math.min(DEFAULT_LIMIT.output, info.context ?? DEFAULT_LIMIT.output),
    },
  }
  const { hidden: _hidden, ...rest } = override
  return {
    ...auto,
    ...rest,
    capabilities: { ...auto.capabilities, ...(rest.capabilities || {}) },
    limit: { ...auto.limit, ...(rest.limit || {}) },
  }
}

/**
 * The provider's `models` block.
 * served: ids the server lists now (null = unknown: use the overrides as the list).
 * Returns { models, added, gone } where added/gone compare with `previous` ids (last install).
 */
export function buildModels({ served, info = {}, overrides = {}, previous = [] }) {
  const ids = served ?? Object.keys(overrides)
  const models = {}
  for (const id of ids) {
    const o = overrides[id] || {}
    if (o.hidden) continue
    if (NOT_CHAT.test(id) || (info[id]?.mode && info[id].mode !== "chat" && info[id].mode !== "responses")) continue
    models[id] = modelEntry(id, info[id], o)
  }
  const now = Object.keys(models)
  return {
    models,
    added: now.filter((id) => !previous.includes(id)),
    gone: previous.filter((id) => !now.includes(id)),
  }
}

/** Every "provider/model" the config and agents name, for checking they still exist. */
export function referencedModels(config, agentFiles = []) {
  const refs = new Set()
  if (typeof config.model === "string") refs.add(config.model)
  if (typeof config.small_model === "string") refs.add(config.small_model)
  for (const a of Object.values(config.agents || {})) if (a && typeof a.model === "string") refs.add(a.model)
  for (const text of agentFiles) {
    const m = /^---[\s\S]*?^model:\s*["']?([^"'\n]+?)["']?\s*$/m.exec(text)
    if (m) refs.add(m[1].trim())
  }
  return [...refs]
}

// ---------- talking to the servers ----------

async function getJson(url, key, ms, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(url, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(ms) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

function readKey(path) {
  try {
    return existsSync(path) ? readFileSync(path, "utf8").trim() : ""
  } catch {
    return ""
  }
}

/**
 * Ask one server. baseURL ends in /v1. Returns { ids, info } or throws with a plain reason.
 * The key is read from its file and sent only to that server; it is never printed.
 */
export async function discover(baseURL, keyPath, { ms = 6000, fetchImpl = globalThis.fetch } = {}) {
  const key = keyPath ? readKey(keyPath) : ""
  const base = baseURL.replace(/\/+$/, "")
  let list
  try {
    list = parseModelList(await getJson(`${base}/models`, key, ms, fetchImpl))
  } catch (e) {
    const timeout = e?.name === "TimeoutError" || e?.name === "AbortError"
    const refused = /fetch failed|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH/i.test(String(e?.message) + String(e?.cause?.code))
    throw new Error(timeout || refused ? "no answer" : `could not list models (${e?.message || e})`)
  }
  if (!list) throw new Error("the model list was not in the expected shape")
  // LiteLLM only; other servers (llama.cpp, Ollama) do not have it, which is fine.
  let info = {}
  try {
    info = parseModelInfo(await getJson(`${base.replace(/\/v1$/, "")}/model/info`, key, ms, fetchImpl))
  } catch {
    info = {}
  }
  return { ids: list, info }
}

/** The key file a provider's settings point at ("{file:~/.config/opencode/gateway.key}" -> "~/.config/opencode/gateway.key"). */
export function keyFileOf(provider) {
  const m = /^\{file:(.+)\}$/.exec(String(provider?.settings?.apiKey ?? ""))
  return m ? m[1] : null
}
