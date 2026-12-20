import { readFileSync } from "node:fs";
import { searchForWorkspaceRoot } from "vite";
import { defineConfig } from "vitest/config";
import solid from "vite-plugin-solid";
import { localEnginePlugin } from "./dev/localEngine.ts";

const host = process.env.TAURI_DEV_HOST;
const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

// https://vite.dev/config/ ; Tauri needs a fixed port and must not hide Rust errors.
export default defineConfig({
  plugins: [solid(), localEnginePlugin()],
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
    // Release notes (About -> What's new) are read from the repo's docs/releases at build time.
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), new URL("../docs/releases", import.meta.url).pathname] },
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
  },
  resolve: { conditions: ["development", "browser"] },
});
