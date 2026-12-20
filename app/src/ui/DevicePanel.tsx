// Simulators: the iOS Simulator (xcrun simctl) and Android emulators / devices (adb) on this computer. Boot, open a
// URL, screenshot, tap, install and logs (desktop app, or the web build's dev server via /__random/mobile).
// Screen sizes for a web page are the browser panel's viewport picker, not a simulator.

import { invoke } from "../platform/ipc";
import { createResource, createSignal, For, Show, type JSX } from "solid-js";
import { desktop } from "../engine/platform";

export interface MobileDeviceInfo {
  id: string;
  name: string;
  platform: "ios" | "android" | string;
  state: string;
  runtime: string;
}

async function fetchMobileDevices(): Promise<MobileDeviceInfo[]> {
  if (desktop()) {
    return invoke<MobileDeviceInfo[]>("mobile_list_devices").catch(() => []);
  }
  try {
    const res = await fetch("/__random/mobile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "list" }),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { devices?: MobileDeviceInfo[] };
    return json.devices ?? [];
  } catch {
    return [];
  }
}

async function execMobileAction(platform: string, deviceId: string, action: string, arg?: string): Promise<string> {
  if (desktop()) {
    return invoke<string>("mobile_device_action", {
      platform,
      deviceId,
      action,
      arg: arg ?? null,
    });
  }
  const res = await fetch("/__random/mobile", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ platform, deviceId, action, arg }),
  });
  const json = (await res.json()) as { output?: string; error?: string };
  if (!res.ok) throw new Error(json.error || `Mobile action failed (HTTP ${res.status}).`);
  return json.output ?? "";
}

export function DevicePanel(props: {
  initialUrl?: string;
  quickUrls?: Array<{ name: string; url: string }>;
  onQuote?: (text: string) => void;
}): JSX.Element {
  const [platform, setPlatform] = createSignal<"ios" | "android">("ios");
  const [previewInput, setPreviewInput] = createSignal(props.initialUrl || "");

  const [selected, setSelected] = createSignal<MobileDeviceInfo | null>(null);
  const [tapCoords, setTapCoords] = createSignal("200 400");
  const [appPath, setAppPath] = createSignal("");
  const [screenshotSrc, setScreenshotSrc] = createSignal("");
  const [output, setOutput] = createSignal("");
  const [error, setError] = createSignal("");
  const [busy, setBusy] = createSignal(false);

  const [devices, { refetch }] = createResource(fetchMobileDevices);

  const runAction = async (action: string, arg?: string) => {
    const dev = selected();
    if (!dev || busy()) return;
    setBusy(true);
    setError("");
    try {
      const res = await execMobileAction(dev.platform, dev.id, action, arg);
      if (action === "screenshot" && res.startsWith("data:image/")) {
        setScreenshotSrc(res);
        setOutput(`Captured live screenshot from ${dev.name}.`);
      } else {
        setOutput(res || `${action} succeeded on ${dev.name}.`);
      }
      if (action === "boot" || action === "shutdown") void refetch();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="device-panel">
      <div class="inspector-group-head">
        <h3 class="inspector-group-title">Simulators</h3>
        <div class="segmented" role="tablist" aria-label="Platform">
          <button type="button" role="tab" aria-selected={platform() === "ios"} onClick={() => setPlatform("ios")}>
            iOS ({(devices() ?? []).filter((d) => d.platform === "ios").length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={platform() === "android"}
            onClick={() => setPlatform("android")}
          >
            Android ({(devices() ?? []).filter((d) => d.platform === "android").length})
          </button>
        </div>
      </div>
      <Show when={error()}>
        <p class="form-error" role="alert">
          {error()}
        </p>
      </Show>
      <div class="row-wrap">
        <button type="button" class="btn btn-small" onClick={() => void refetch()}>
          Refresh
        </button>
        <input
          class="search-input"
          value={previewInput()}
          placeholder="Address to open on the device, e.g. http://localhost:5173"
          aria-label="Address to open on the device"
          onInput={(e) => setPreviewInput(e.currentTarget.value)}
        />
      </div>
      <Show
        when={(devices() ?? []).some((d) => d.platform === platform())}
        fallback={
          <p class="empty-note">
            {platform() === "ios"
              ? "No iOS Simulators found. Install Xcode and its Simulator to use them here."
              : "No Android emulators or devices found. Install Android Studio's emulator or platform-tools (adb)."}
          </p>
        }
      >
        <ul class="git-tree-list">
          <For each={(devices() ?? []).filter((d) => d.platform === platform())}>
            {(d) => (
              <li class="git-tree-row" data-selected={selected()?.id === d.id ? "true" : undefined}>
                <button type="button" class="git-file-pick" onClick={() => setSelected(d)}>
                  <span class="badge-soft">{d.platform.toUpperCase()}</span>
                  <span class="git-file-path">{d.name}</span>
                  <span class="muted">
                    {d.runtime} · {d.state}
                  </span>
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={selected()}>
        {(dev) => (
          <div class="inspector-group">
            <div class="row-wrap">
              <Show when={dev().platform === "ios"}>
                <button
                  type="button"
                  class="btn btn-small btn-primary"
                  disabled={busy()}
                  onClick={() => void runAction("boot")}
                >
                  Boot
                </button>
                <button
                  type="button"
                  class="btn btn-small"
                  disabled={busy()}
                  onClick={() => void runAction("shutdown")}
                >
                  Shutdown
                </button>
              </Show>
              <button
                type="button"
                class="btn btn-small"
                disabled={busy()}
                onClick={() => void runAction("screenshot")}
              >
                Screenshot
              </button>
              <Show when={previewInput().trim()}>
                <button
                  type="button"
                  class="btn btn-small"
                  disabled={busy()}
                  onClick={() => void runAction("open-url", previewInput().trim())}
                >
                  Open address
                </button>
              </Show>
              <Show when={dev().platform === "android"}>
                <button type="button" class="btn btn-small" disabled={busy()} onClick={() => void runAction("ui-tree")}>
                  UI Tree
                </button>
              </Show>
              <button type="button" class="btn btn-small" disabled={busy()} onClick={() => void runAction("logs")}>
                System Logs
              </button>
            </div>
            <Show when={dev().platform === "android"}>
              <div class="git-commit-box">
                <input
                  class="search-input"
                  value={tapCoords()}
                  placeholder="Tap x y (e.g. 200 400)"
                  onInput={(e) => setTapCoords(e.currentTarget.value)}
                />
                <button
                  type="button"
                  class="btn btn-small"
                  disabled={busy()}
                  onClick={() => void runAction("tap", tapCoords())}
                >
                  Inject Tap
                </button>
              </div>
            </Show>
            <div class="git-commit-box">
              <input
                class="search-input"
                value={appPath()}
                placeholder={dev().platform === "ios" ? "Path to .app bundle…" : "Path to .apk file…"}
                onInput={(e) => setAppPath(e.currentTarget.value)}
              />
              <button
                type="button"
                class="btn btn-small"
                disabled={busy() || !appPath().trim()}
                onClick={() => void runAction("install", appPath().trim())}
              >
                Install App
              </button>
            </div>
          </div>
        )}
      </Show>

      <Show when={screenshotSrc()}>
        <div class="device-screenshot-wrap">
          <img class="device-screenshot-img" src={screenshotSrc()} alt="Live mobile device capture" />
        </div>
      </Show>

      <Show when={output()}>
        <pre class="tool-output">
          <code>{output()}</code>
        </pre>
      </Show>
    </div>
  );
}
