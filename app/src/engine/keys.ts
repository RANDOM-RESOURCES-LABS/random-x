// Provider keys in one place. The engine can take a key from three homes: a file or environment variable named in its
// config file ({file:...} / {env:...}, how the installer sets things up), its own key store (keys saved from RANDOM,
// per machine), or the key written in plain text in the config. This module tells which one each provider uses and
// changes keys where they live, so the installer and RANDOM always agree.
//
// Key values are write-only here: they go from the person's input straight to the engine and are never kept, shown,
// logged or returned. The engine's own API hands back resolved keys in provider.list; this module reads them only to
// make a masked hint ("••••3a9f", last four characters of keys of 16 or more) and to check a key against its
// provider from this computer, and drops them right after. Where a key comes from is read from the config file's raw
// text, where keys normally appear as {file:...} or {env:...}.

import { LOCAL_ID } from "./machines";
import { engineFetch } from "./platform";

import type { Engine } from "./store";

export type KeySource =
  /** Read from a file named in the config, e.g. ~/.config/app/provider.key. */
  | { kind: "file"; path: string }
  /** Read from an environment variable on the engine's machine. */
  | { kind: "env"; name: string }
  /** Written in plain text inside the config file. */
  | { kind: "inline" }
  /** Saved in the engine's key store (from RANDOM or another app). */
  | { kind: "engine"; credentialID: string; label: string }
  /** No key anywhere. */
  | { kind: "none" };

export interface ProviderKeyInfo {
  providerID: string;
  /** The engine's integration for this provider, used to save keys in its store. */
  integrationID: string;
  source: KeySource;
  /** Whether the engine knows a way to take a key for it. */
  takesKey: boolean;
  /** Whether the provider is defined in the config file RANDOM can edit (so it can be removed there). */
  inConfig: boolean;
  /** "••••3a9f" for a key in use, "" when none; never more of the key. */
  hint: string;
}

/** "••••" plus the last four characters, only for keys long enough that four characters give nothing away. */
export function keyHint(key: unknown): string {
  if (typeof key !== "string" || !key.trim()) return "";
  const k = key.trim();
  return k.length >= 16 ? `••••${k.slice(-4)}` : "••••";
}

export type KeyCheck = "ok" | "refused" | "unreachable";

export interface ConfigDoc {
  path: string;
  /** Parsed JSON; null when the file could not be read as plain JSON (e.g. it has comments). */
  data: Record<string, unknown> | null;
  error?: string;
}

/** A config apiKey value as a source; null when the config sets none. */
export function parseKeyRef(raw: unknown): KeySource | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const file = /^\{file:(.+)\}$/.exec(raw.trim());
  if (file) return { kind: "file", path: file[1].trim() };
  const env = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(raw.trim());
  if (env) return { kind: "env", name: env[1] };
  return { kind: "inline" };
}

/** Plain words for where a provider's key comes from. */
export function keySourceLabel(source: KeySource, takesKey: boolean): string {
  switch (source.kind) {
    case "file":
      return `Key from file ${source.path}`;
    case "env":
      return `Key from environment variable ${source.name}`;
    case "inline":
      return "Key written in plain text in the engine's config file";
    case "engine":
      return "Key saved in the engine";
    case "none":
      return takesKey ? "No key saved" : "No key needed";
  }
}

/** "~/x" and "~" on a machine whose home folder is `home`. */
export function expandHome(path: string, home: string): string {
  const base = home.replace(/[\\/]+$/, "");
  if (path === "~") return base;
  if (path.startsWith("~/") || path.startsWith("~\\")) return `${base}/${path.slice(2)}`;
  return path;
}

export function splitPath(path: string): { dir: string; name: string } {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i <= 0
    ? { dir: i === 0 ? path.slice(0, 1) : ".", name: path.slice(i + 1) }
    : { dir: path.slice(0, i), name: path.slice(i + 1) };
}

/** POSIX single quotes. */
export function posixQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** The apiKey a provider entry of the config file sets (top level or under settings/options). */
export function configApiKey(entry: unknown): unknown {
  const e = asRecord(entry);
  return asRecord(e.settings).apiKey ?? asRecord(e.options).apiKey ?? e.apiKey;
}

/** Config with one provider and its "provider.use" policies removed (pure; the input is not changed). */
export function withoutProvider(data: Record<string, unknown>, providerID: string): Record<string, unknown> {
  const providers = { ...asRecord(data.providers) };
  delete providers[providerID];
  const policies = Array.isArray(data.policies)
    ? data.policies.filter((p) => {
        const r = asRecord(p);
        return !(r.action === "provider.use" && r.resource === providerID);
      })
    : data.policies;
  return { ...data, providers, ...(policies !== undefined ? { policies } : {}) };
}

/**
 * Config with an allow policy for a provider when the config denies providers by default ("provider.use" on "*"),
 * so a provider added from RANDOM can actually be used. Unchanged when it is already allowed or nothing is denied.
 */
export function withProviderAllowed(data: Record<string, unknown>, providerID: string): Record<string, unknown> {
  if (!Array.isArray(data.policies)) return data;
  const rules = data.policies.map(asRecord);
  const denyAll = rules.some((r) => r.action === "provider.use" && r.resource === "*" && r.effect === "deny");
  const allowed = rules.some((r) => r.action === "provider.use" && r.resource === providerID && r.effect === "allow");
  if (!denyAll || allowed) return data;
  return { ...data, policies: [...data.policies, { action: "provider.use", resource: providerID, effect: "allow" }] };
}

/** Config with a provider's key moved out of plain text into a key file (pure). */
export function withKeyFile(data: Record<string, unknown>, providerID: string, ref: string): Record<string, unknown> {
  const providers = asRecord(data.providers);
  const entry = asRecord(providers[providerID]);
  const settings = { ...asRecord(entry.settings), apiKey: `{file:${ref}}` };
  const next: Record<string, unknown> = { ...entry, settings };
  delete next.apiKey;
  if (entry.options) {
    const options = { ...asRecord(entry.options) };
    delete options.apiKey;
    next.options = options;
  }
  return { ...data, providers: { ...providers, [providerID]: next } };
}

export function createKeyStore(engine: Engine) {
  const client = (id: string) => engine.client(id);

  const readText = async (id: string, path: string): Promise<string> => {
    const { dir, name } = splitPath(path);
    const bytes = await client(id).file.read({ location: { directory: dir }, path: name });
    return new TextDecoder().decode(bytes);
  };

  const writeText = async (id: string, path: string, text: string) => {
    const { dir, name } = splitPath(path);
    await client(id).experimental.file.write({
      location: { directory: dir },
      path: name,
      payload: new TextEncoder().encode(text),
    });
  };

  /** Make a key file readable by its owner only (POSIX machines; Windows keeps the folder's own access rules). */
  const lockDown = async (id: string, home: string, path: string) => {
    if (!home.startsWith("/")) return;
    const location = { directory: home };
    const created = await client(id).shell.create({
      location,
      cwd: home,
      command: `chmod 600 -- ${posixQuote(path)}`,
      timeout: 10_000,
    });
    let info = created.data;
    const until = Date.now() + 10_000;
    while (info.status === "running" && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 200));
      info = (await client(id).shell.get({ id: info.id, location })).data;
    }
    if (info.status !== "exited" || (info.exit ?? 0) !== 0)
      throw new Error(`The key was saved, but ${path} could not be made private. Run: chmod 600 ${path}`);
  };

  /** The engine's config file that defines providers (the person's own, not a project's). */
  const loadConfig = async (id: string): Promise<ConfigDoc | null> => {
    // Only whether a document defines providers is looked at: the engine returns their keys resolved in `info`.
    const docs = (await client(id).config.get()).flatMap((e) =>
      e.type === "document" && e.path ? [{ path: e.path, hasProviders: !!asRecord(e.info).providers }] : [],
    );
    const doc = docs.find((d) => d.hasProviders) ?? docs[0];
    if (!doc?.path) return null;
    try {
      const data = JSON.parse(await readText(id, doc.path)) as unknown;
      return { path: doc.path, data: asRecord(data) };
    } catch {
      return {
        path: doc.path,
        data: null,
        error: `${doc.path} is not plain JSON (it may have comments), so RANDOM does not change it. Edit it by hand.`,
      };
    }
  };

  /** Save the config file; the version before is kept next to it as <name>.random-backup. */
  const saveConfig = async (id: string, doc: ConfigDoc, data: Record<string, unknown>) => {
    if (!doc.data) throw new Error(doc.error ?? "The engine's config file could not be read.");
    await writeText(id, `${doc.path}.random-backup`, `${JSON.stringify(doc.data, null, 2)}\n`);
    await writeText(id, doc.path, `${JSON.stringify(data, null, 2)}\n`);
    // Done when every provider the file now defines is listed, and every one it dropped is gone.
    const want = Object.keys(asRecord(data.providers));
    const dropped = Object.keys(asRecord(doc.data.providers)).filter((p) => !want.includes(p));
    await engine.reloadSettings(id, (ids) => want.every((p) => ids.has(p)) && dropped.every((p) => !ids.has(p)));
  };

  /** Where each provider's key comes from, for every provider the engine reports. */
  const describe = async (id: string, directory: string): Promise<Map<string, ProviderKeyInfo>> => {
    const location = { directory };
    const [providers, integrations, doc] = await Promise.all([
      client(id).provider.list({ location }),
      client(id).integration.list({ location }),
      loadConfig(id).catch(() => null),
    ]);
    const configured = asRecord(doc?.data?.providers);
    const byIntegration = new Map(integrations.data.map((i) => [i.id, i]));
    const out = new Map<string, ProviderKeyInfo>();
    for (const p of providers.data) {
      const integrationID = p.integrationID ?? p.id;
      const integ = byIntegration.get(integrationID) ?? byIntegration.get(p.id);
      const takesKey = !!integ?.methods.some((m) => m.type === "key" || m.type === "env");
      const fromConfig = parseKeyRef(configApiKey(configured[p.id]));
      const cred = integ?.connections.find((c) => c.type === "credential");
      const env = integ?.connections.find((c) => c.type === "env");
      const source: KeySource =
        fromConfig ??
        (cred && cred.type === "credential"
          ? { kind: "engine", credentialID: cred.id, label: cred.label }
          : env && env.type === "env"
            ? { kind: "env", name: env.name }
            : { kind: "none" });
      const settings = (p.settings ?? {}) as { apiKey?: unknown };
      out.set(p.id, {
        providerID: p.id,
        integrationID,
        source,
        takesKey,
        inConfig: p.id in configured,
        hint: source.kind === "none" ? "" : keyHint(settings.apiKey),
      });
    }
    return out;
  };

  /**
   * Put a new key where this provider's key lives: its key file, or the engine's key store. A key written in plain
   * text in the config moves into a private key file next to the config. Keys from environment variables are
   * changed where the variable is set, not here.
   */
  const replaceKey = async (id: string, info: ProviderKeyInfo, key: string): Promise<string> => {
    const clean = key.trim();
    if (!clean) throw new Error("Paste the new key first.");
    if (/\s/.test(clean)) throw new Error("A key has no spaces or line breaks. Copy it again.");
    const home = await engine.homeDir(id);
    switch (info.source.kind) {
      case "env":
        throw new Error(
          `This key comes from the environment variable ${info.source.name} on that machine. Change it where it is set, then restart the engine.`,
        );
      case "file": {
        const path = expandHome(info.source.path, home);
        await writeText(id, path, `${clean}\n`);
        await lockDown(id, home, path);
        await engine.reloadSettings(id, (ids) => ids.has(info.providerID));
        return `Saved to ${info.source.path}.`;
      }
      case "inline": {
        const doc = await loadConfig(id);
        if (!doc?.data) throw new Error(doc?.error ?? "The engine's config file could not be read.");
        const { dir } = splitPath(doc.path);
        const path = `${dir}/${info.providerID}.key`;
        const ref = path.startsWith(`${home.replace(/[\\/]+$/, "")}/`)
          ? `~${path.slice(home.replace(/[\\/]+$/, "").length)}`
          : path;
        await writeText(id, path, `${clean}\n`);
        await lockDown(id, home, path);
        await saveConfig(id, doc, withKeyFile(doc.data, info.providerID, ref));
        return `Saved to ${ref}; the config file now points there instead of holding the key.`;
      }
      case "engine":
      case "none": {
        const old = info.source.kind === "engine" ? info.source.credentialID : "";
        await client(id).integration.connect.key({
          integrationID: info.integrationID,
          key: clean,
          label: "Saved in RANDOM",
        });
        if (old) await client(id).credential.remove({ credentialID: old });
        await engine.reloadSettings(id, (ids) => ids.has(info.providerID));
        return "Saved in the engine's key store.";
      }
    }
  };

  /**
   * Ask the provider whether it accepts the key the engine uses (its /models list), from this computer. Only for
   * this computer's engine: another machine's addresses (often 127.0.0.1 there) mean nothing from here.
   */
  const checkKey = async (id: string, directory: string, providerID: string): Promise<KeyCheck> => {
    if (id !== LOCAL_ID) throw new Error("Keys can only be checked for this computer's engine.");
    const res = await client(id).provider.get({ providerID, location: { directory } });
    const settings = (res.data.settings ?? {}) as { apiKey?: unknown; baseURL?: unknown };
    const base = typeof settings.baseURL === "string" ? settings.baseURL.replace(/\/+$/, "") : "";
    if (!base) throw new Error("This provider has no address to check against.");
    const headers: Record<string, string> = { Accept: "application/json" };
    if (typeof settings.apiKey === "string" && settings.apiKey.trim())
      headers.Authorization = `Bearer ${settings.apiKey.trim()}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const r = await engineFetch()(`${base}/models`, { headers, signal: controller.signal });
      if (r.status === 401 || r.status === 403) return "refused";
      return r.ok ? "ok" : "unreachable";
    } catch {
      return "unreachable";
    } finally {
      clearTimeout(timer);
    }
  };

  /** Remove a key saved in the engine's key store (file and environment keys are removed where they live). */
  const removeKey = async (id: string, info: ProviderKeyInfo) => {
    if (info.source.kind !== "engine") throw new Error("Only keys saved in the engine can be removed here.");
    await client(id).credential.remove({ credentialID: info.source.credentialID });
    await engine.reloadSettings(id, (ids) => ids.has(info.providerID));
  };

  /** Remove a provider from the engine's config file (and its key from the engine's store, if one is saved there). */
  const removeProvider = async (id: string, info: ProviderKeyInfo): Promise<string> => {
    const doc = await loadConfig(id);
    if (!doc?.data) throw new Error(doc?.error ?? "The engine's config file could not be read.");
    if (!info.inConfig) throw new Error("This provider is built into the engine, so it cannot be removed here.");
    if (info.source.kind === "engine") await client(id).credential.remove({ credentialID: info.source.credentialID });
    await saveConfig(id, doc, withoutProvider(doc.data, info.providerID));
    return info.source.kind === "file"
      ? `Removed. Its key file ${info.source.path} was left in place; delete it if you no longer need it.`
      : "Removed.";
  };

  /**
   * Add or update an OpenAI-compatible provider in the engine's config file (base URL and models), allowed for use,
   * then save its key in the engine's key store.
   */
  const saveCompatibleProvider = async (
    id: string,
    p: { providerID: string; name: string; baseURL: string; models: string[]; key?: string },
  ) => {
    const doc = await loadConfig(id);
    if (!doc?.data) throw new Error(doc?.error ?? "The engine's config file could not be read.");
    const providers = asRecord(doc.data.providers);
    const prev = asRecord(providers[p.providerID]);
    const models: Record<string, unknown> = { ...asRecord(prev.models) };
    for (const m of p.models) if (!models[m]) models[m] = { name: m };
    const entry = {
      ...prev,
      name: p.name || p.providerID,
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { ...asRecord(prev.settings), baseURL: p.baseURL },
      models,
    };
    const next = withProviderAllowed({ ...doc.data, providers: { ...providers, [p.providerID]: entry } }, p.providerID);
    await saveConfig(id, doc, next);
    if (p.key?.trim())
      await client(id).integration.connect.key({
        integrationID: p.providerID,
        key: p.key.trim(),
        label: "Saved in RANDOM",
      });
  };

  /** Save a key for one of the engine's built-in providers in its key store, and allow the provider if needed. */
  const saveBuiltInKey = async (id: string, providerID: string, key: string) => {
    const doc = await loadConfig(id);
    if (doc?.data) {
      const next = withProviderAllowed(doc.data, providerID);
      if (next !== doc.data) await saveConfig(id, doc, next);
    }
    await client(id).integration.connect.key({ integrationID: providerID, key: key.trim(), label: "Saved in RANDOM" });
    await engine.reloadSettings(id, (ids) => ids.has(providerID));
  };

  return {
    describe,
    replaceKey,
    removeKey,
    removeProvider,
    saveCompatibleProvider,
    saveBuiltInKey,
    loadConfig,
    saveConfig,
    checkKey,
  };
}

export type KeyStore = ReturnType<typeof createKeyStore>;
