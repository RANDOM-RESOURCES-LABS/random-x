// Voice Mode overlay (G13 / D27 Tier 1): the hands-free face of voice mode.
// Orb, live transcript, silence auto-send, barge-in stop, read-back status.
// Tier 2 realtime voice (Gemini Live / home server) plugs in through `realtime`.

import { createSignal, Show, type JSX } from "solid-js";
import { Glyph } from "./glyphs";
import { VoiceOrb } from "./VoiceOrb";
import type { VoiceControls } from "./voice";

/** What the overlay reads; Session passes a reactive view over the controller. */
export type VoiceView = Pick<VoiceControls, "state" | "transcript" | "error" | "interrupt">;

interface VoiceModeProps {
  voice: VoiceView;
  onClose: () => void;
  onSend: (text: string) => void;
  /** Tier 2: realtime provider state. */
  realtime?: {
    enabled: boolean;
    connected: boolean;
    connecting: boolean;
    error: string | undefined;
    /** Paste a session-only Gemini Live API key (never saved) and connect. */
    onConnect: (apiKey: string) => void;
    onDisconnect: () => void;
  };
}

const STATUS: Record<string, string> = {
  listening: "Listening…",
  hearing: "Hearing you…",
  sending: "Sending…",
  speaking: "Reading back…",
  interrupting: "Interrupted — go on.",
  error: "Voice error.",
};

export function VoiceMode(props: VoiceModeProps): JSX.Element {
  const status = () => {
    if (props.voice.state === "error") return props.voice.error ?? STATUS.error;
    return STATUS[props.voice.state] ?? "Voice mode";
  };
  const [rtKey, setRtKey] = createSignal("");

  return (
    <div class="voice-overlay" role="region" aria-label="Voice mode">
      <button
        type="button"
        class="voice-close"
        onClick={() => props.onClose()}
        aria-label="Close voice mode"
        title="Close voice mode"
      >
        <Glyph name="close" size={18} />
      </button>
      <div class="voice-panel">
        <VoiceOrb state={props.voice.state} label={status()} />
        <div class="voice-status" role="status" aria-live="polite">
          {status()}
        </div>
        <Show when={props.voice.transcript.trim()}>
          <p class="voice-transcript" role="status" aria-live="polite">
            {props.voice.transcript}
          </p>
        </Show>
        <Show when={props.voice.error}>
          <p class="voice-error" role="alert">
            {props.voice.error}
          </p>
        </Show>
        <div class="voice-actions">
          <button
            type="button"
            class="btn btn-small"
            disabled={!props.voice.transcript.trim()}
            onClick={() => props.onSend(props.voice.transcript)}
            aria-label="Send now"
            title="Send now"
          >
            <Glyph name="send" size={16} />
            <span>Send now</span>
          </button>
          <button
            type="button"
            class="btn btn-danger btn-small"
            onClick={() => props.voice.interrupt()}
            aria-label="Stop"
            title="Stop listening and interrupt"
          >
            <Glyph name="stop" size={16} />
            <span>Stop</span>
          </button>
        </div>
        <Show when={props.realtime?.enabled}>
          <div class="voice-realtime">
            <Show when={!props.realtime?.connected && !props.realtime?.connecting}>
              <p class="voice-realtime-hint">
                Realtime voice needs a provider API key. It is held in memory for this session only and never saved.
              </p>
              <input
                class="input-pill"
                value={rtKey()}
                onInput={(e) => setRtKey(e.currentTarget.value)}
                placeholder="Gemini Live API key"
                aria-label="Realtime voice API key"
              />
              <button
                type="button"
                class="btn btn-small"
                disabled={!rtKey().trim()}
                onClick={() => props.realtime?.onConnect(rtKey())}
                aria-label="Connect realtime voice"
              >
                Connect
              </button>
            </Show>
            <Show when={props.realtime?.connecting}>
              <p class="voice-realtime-hint">Connecting to realtime voice…</p>
            </Show>
            <Show when={props.realtime?.connected}>
              <p class="voice-realtime-hint">Realtime voice connected. Speak naturally.</p>
              <button
                type="button"
                class="btn btn-small"
                onClick={() => props.realtime?.onDisconnect()}
                aria-label="Disconnect realtime voice"
              >
                Disconnect
              </button>
            </Show>
            <Show when={props.realtime?.error}>
              <p class="voice-error" role="alert">
                {props.realtime?.error}
              </p>
            </Show>
          </div>
        </Show>
        <p class="voice-hint">
          Speak freely — it sends after a pause, or press Send now. Anything you say interrupts a read-back.
        </p>
      </div>
    </div>
  );
}
