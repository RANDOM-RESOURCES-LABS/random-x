// The first screen on a phone opened through remote control: enter the 6-digit code the computer shows.

import { createSignal, type JSX } from "solid-js";
import { pairRemote } from "../engine/bridge";
import { BrandMark } from "./Brand";

export function RemotePair(props: { onPaired: () => void }): JSX.Element {
  const [code, setCode] = createSignal("");
  const [name, setName] = createSignal(defaultName());
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await pairRemote(code(), name());
      props.onPaired();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Pairing did not work. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <main class="remote-pair">
      <form class="remote-pair-card" onSubmit={(e) => void submit(e)}>
        <h1 class="start-title">
          <BrandMark size={28} /> Connect this device
        </h1>
        <p class="muted">
          On the computer, open Settings → Remote control and type the 6-digit code it shows. The code works once, for
          10 minutes.
        </p>
        <label class="field">
          <span>Code</span>
          <input
            inputmode="numeric"
            autocomplete="one-time-code"
            maxlength={7}
            value={code()}
            onInput={(e) => setCode(e.currentTarget.value)}
            aria-label="Code from the computer"
            autofocus
          />
        </label>
        <label class="field">
          <span>Name for this device</span>
          <input value={name()} onInput={(e) => setName(e.currentTarget.value)} maxlength={60} />
        </label>
        {error() && (
          <p class="form-error" role="alert">
            {error()}
          </p>
        )}
        <button type="submit" class="btn btn-primary" disabled={busy() || code().replace(/\D/g, "").length !== 6}>
          {busy() ? "Connecting…" : "Connect"}
        </button>
      </form>
    </main>
  );
}

function defaultName(): string {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  return "Browser";
}
