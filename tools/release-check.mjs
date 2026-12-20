#!/usr/bin/env node
// Release readiness & bundle parity gate for random (Tauri 2 + SolidJS + OpenCode harness).
// Verifies version alignment, Tauri icons/capabilities, role contracts, and built frontend dist.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

const pkg = JSON.parse(readFileSync(join(REPO, "app", "package.json"), "utf8"));
const tauri = JSON.parse(readFileSync(join(REPO, "app", "src-tauri", "tauri.conf.json"), "utf8"));
const cargoToml = readFileSync(join(REPO, "app", "src-tauri", "Cargo.toml"), "utf8");
const cargoVerMatch = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml);
const cargoVer = cargoVerMatch?.[1] ?? "";

const failures = [];

if (pkg.version !== tauri.version || pkg.version !== cargoVer) {
  failures.push(`Version mismatch: package.json=${pkg.version}, tauri.conf.json=${tauri.version}, Cargo.toml=${cargoVer}`);
}

for (const icon of tauri.bundle?.icon ?? []) {
  const full = join(REPO, "app", "src-tauri", icon);
  if (!existsSync(full)) failures.push(`Missing bundle icon: app/src-tauri/${icon}`);
}

const requiredFiles = [
  "app/src-tauri/capabilities/default.json",
  "app/dist/index.html",
  "config/contracts/roles.json",
  "config/contracts/agent-contract.schema.json",
  "config/opencode.json",
  "docker/sandbox/Dockerfile",
  "extensions/random-tab-borrow/manifest.json",
];

for (const rel of requiredFiles) {
  if (!existsSync(join(REPO, rel))) failures.push(`Missing release artifact: ${rel}`);
}

if (failures.length > 0) {
  for (const f of failures) console.error(`FAIL: ${f}`);
  process.exit(1);
}

console.log(`PASS: release-check verified version ${pkg.version}, icons, capabilities, contracts, and dist.`);
