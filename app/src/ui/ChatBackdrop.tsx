// The moving chat background. One scene per background (theme/backgrounds.ts): layers of CSS gradients that move
// only by transform and opacity, so the compositor animates them without repainting the page, and a canvas for Code
// rain that draws at 20 frames a second at 1x resolution. The App decides the state: still when moving backgrounds
// are off or less motion is wanted, paused while the window is hidden (resumes where it stopped).

import { For, Show, createEffect, onCleanup, type JSX } from "solid-js";
import { findBackground, type BackdropState, type BackgroundId } from "../theme/backgrounds";

export function ChatBackdrop(props: {
  background: BackgroundId;
  state: BackdropState;
  /** Accent colour for the canvas (CSS layers read the theme's CSS roles). */
  accent: string;
  class?: string;
}): JSX.Element {
  return (
    <Show when={findBackground(props.background)} keyed>
      {(bg) => (
        <div
          class={`chat-backdrop${props.class ? ` ${props.class}` : ""}`}
          data-scene={bg.id}
          data-state={props.state}
          aria-hidden="true"
        >
          <For each={bg.layers}>{(layer) => <div class={`bd-layer bd-${layer}`} />}</For>
          <Show when={bg.canvas === "rain" && props.state !== "still"}>
            <RainCanvas paused={props.state === "paused"} accent={props.accent} />
          </Show>
        </div>
      )}
    </Show>
  );
}

const GLYPHS = "01アイウエオカキクケコサシスセソタチツテトナニヌネノ{}[]<>=+*";
const CELL = 20;
const FRAME_MS = 50;
const TRAIL = 6;

/** Columns of falling characters. Clears and redraws a few hundred glyphs per frame: cheap at 20 fps and 1x. */
function RainCanvas(props: { paused: boolean; accent: string }): JSX.Element {
  let el: HTMLCanvasElement | undefined;

  createEffect(() => {
    const canvas = el;
    if (!canvas || props.paused) return;
    let ctx: CanvasRenderingContext2D | null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;
    const draw = ctx;

    let width = 0;
    let height = 0;
    let drops: { row: number; speed: number; seed: number }[] = [];
    const size = () => {
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width));
      const h = Math.max(1, Math.round(rect.height));
      if (w === width && h === height) return;
      width = w;
      height = h;
      canvas.width = w;
      canvas.height = h;
      const cols = Math.ceil(w / CELL);
      const rows = Math.ceil(h / CELL);
      // Keep the columns that are already falling; add or drop the rest.
      drops = Array.from(
        { length: cols },
        (_, i) =>
          drops[i] ?? {
            row: Math.random() * rows,
            speed: 0.35 + Math.random() * 0.45,
            seed: Math.floor(Math.random() * GLYPHS.length),
          },
      );
    };
    size();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(size) : undefined;
    ro?.observe(canvas);

    let raf = 0;
    let last = 0;
    const frame = (ts: number) => {
      raf = requestAnimationFrame(frame);
      if (ts - last < FRAME_MS) return;
      last = ts;
      const rows = Math.ceil(height / CELL);
      draw.clearRect(0, 0, width, height);
      draw.font = `${CELL - 6}px ui-monospace, "SFMono-Regular", Menlo, monospace`;
      draw.textAlign = "center";
      draw.fillStyle = props.accent;
      for (let i = 0; i < drops.length; i++) {
        const d = drops[i];
        const head = Math.floor(d.row);
        for (let t = 0; t < TRAIL; t++) {
          const r = head - t;
          if (r < 0 || r > rows) continue;
          draw.globalAlpha = t === 0 ? 0.32 : 0.2 * (1 - t / TRAIL);
          draw.fillText(GLYPHS[(d.seed + r * 7 + i) % GLYPHS.length], i * CELL + CELL / 2, (r + 1) * CELL - 5);
        }
        d.row += d.speed;
        if (head - TRAIL > rows) {
          d.row = -Math.random() * rows * 0.5;
          d.seed = Math.floor(Math.random() * GLYPHS.length);
        }
      }
      draw.globalAlpha = 1;
    };
    raf = requestAnimationFrame(frame);

    onCleanup(() => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
    });
  });

  return <canvas ref={el} class="bd-canvas" />;
}
