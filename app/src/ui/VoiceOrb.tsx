// Voice Mode orb: a live, theme-aware pulsing indicator. Its data-state drives
// the colour and speed of the pulse (listening / hearing / speaking / sending
// / interrupting / error). Respects prefers-reduced-motion.

import { Show, type JSX } from "solid-js";
import type { VoiceState } from "./voice";

interface VoiceOrbProps {
  state: VoiceState;
  size?: number;
  label?: string;
}

export function VoiceOrb(props: VoiceOrbProps): JSX.Element {
  const size = () => props.size ?? 96;
  return (
    <div
      class="voice-orb"
      data-state={props.state}
      style={{ width: `${size()}px`, height: `${size()}px` }}
      aria-label={props.label ?? "Voice mode status"}
      aria-hidden={props.label ? undefined : "true"}
    >
      <div class="voice-orb-glow" />
      <div class="voice-orb-ring" />
      <Show when={props.state === "error"}>
        <span class="voice-orb-fail" aria-hidden="true">
          !
        </span>
      </Show>
    </div>
  );
}
