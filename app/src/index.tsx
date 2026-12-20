/* @refresh reload */
import { createSignal, Show } from "solid-js";
import { render } from "solid-js/web";
import App from "./App";
import { remoteMode, remoteToken } from "./engine/bridge";
import { RemotePair } from "./ui/RemotePair";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/screens.css";
import "./styles/motion.css";

function Root() {
  // Opened from a phone through remote control: pair first; if the computer forgets this device, pair again.
  const [paired, setPaired] = createSignal(!remoteMode() || !!remoteToken());
  globalThis.addEventListener?.("random-remote-unpaired", () => setPaired(false));
  return (
    <Show when={paired()} fallback={<RemotePair onPaired={() => globalThis.location.reload()} />}>
      <App />
    </Show>
  );
}

render(() => <Root />, document.getElementById("root") as HTMLElement);
