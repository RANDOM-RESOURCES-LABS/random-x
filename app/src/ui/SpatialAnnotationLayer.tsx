// Spatial Human-in-the-Loop (HITL) Annotation Layer & Cursor-Anchored Ambient Floating Trigger:
// 1. Renders non-blocking translucent bounding boxes (`highlight_region`) and directional pointers (`point_to_coordinate`)
//    with step labels over target DOM/screen coordinates for human confirmation, 2FA, or credential input.
// 2. Cursor-anchored floating trigger activated via Alt+Shift+Space hotkey combining screen capture + streaming STT.

import { invoke } from "../platform/ipc";
import { createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import { desktop } from "../engine/platform";
import { createDictation, dictationSupported } from "./dictation";
import { Glyph } from "./glyphs";

export interface SpatialHighlight {
  id: string;
  kind: "region" | "point";
  x: number;
  y: number;
  width?: number;
  height?: number;
  label: string;
  step?: number;
}

export function SpatialAnnotationLayer(props: {
  annotations: SpatialHighlight[];
  onClear?: () => void;
  onDispatchVoiceTask?: (payload: {
    transcript: string;
    screenshotPath?: string;
    cursor: { x: number; y: number };
  }) => void;
}): JSX.Element {
  const [cursor, setCursor] = createSignal({ x: 160, y: 120 });
  const [triggerOpen, setTriggerOpen] = createSignal(false);
  const [transcript, setTranscript] = createSignal("");
  const [captureNote, setCaptureNote] = createSignal("");

  const dictation = createDictation((phrase) => {
    setTranscript((prev) => (prev ? `${prev} ${phrase}` : phrase));
  });

  onMount(() => {
    const onMove = (e: MouseEvent) => setCursor({ x: e.clientX, y: e.clientY });
    const onKey = (e: KeyboardEvent) => {
      // Global in-window spatial trigger hotkey: Alt+Shift+Space
      if (e.altKey && e.shiftKey && e.code === "Space") {
        e.preventDefault();
        setTriggerOpen((v) => !v);
      } else if (e.key === "Escape" && triggerOpen()) {
        setTriggerOpen(false);
      }
    };
    window.addEventListener("mousemove", onMove, { passive: true });
    window.addEventListener("keydown", onKey);
    onCleanup(() => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("keydown", onKey);
    });
  });

  const dispatch = async () => {
    const text = transcript().trim();
    if (!text) return;
    let screenshotPath: string | undefined;
    if (desktop()) {
      const cap = await invoke<{ path: string }>("hitl_capture_screen").catch(() => null);
      screenshotPath = cap?.path;
    }
    props.onDispatchVoiceTask?.({ transcript: text, screenshotPath, cursor: cursor() });
    setTranscript("");
    setCaptureNote(screenshotPath ? "Dispatched with screen context." : "Dispatched.");
    setTriggerOpen(false);
  };

  return (
    <>
      <div class="spatial-annotation-layer" aria-hidden="true">
        <For each={props.annotations}>
          {(item) =>
            item.kind === "region" ? (
              <div
                class="spatial-highlight-box"
                style={{
                  left: `${item.x}px`,
                  top: `${item.y}px`,
                  width: `${item.width ?? 140}px`,
                  height: `${item.height ?? 44}px`,
                }}
              >
                <span class="spatial-highlight-label">
                  {item.step != null ? `${item.step}. ` : ""}
                  {item.label}
                </span>
              </div>
            ) : (
              <div class="spatial-pointer" style={{ left: `${item.x}px`, top: `${item.y}px` }}>
                <span class="spatial-pointer-dot" />
                <span class="spatial-highlight-label">{item.label}</span>
              </div>
            )
          }
        </For>
      </div>

      <Show when={props.annotations.length > 0 && props.onClear}>
        <div class="hitl-floating-trigger" style={{ right: "16px", bottom: "16px" }}>
          <span class="muted">{props.annotations.length} pointer(s) active</span>
          <button type="button" class="btn btn-small" onClick={() => props.onClear?.()}>
            Dismiss
          </button>
        </div>
      </Show>

      <Show when={triggerOpen()}>
        <div
          class="hitl-floating-trigger"
          role="dialog"
          aria-label="Spatial voice steering"
          style={{
            left: `${Math.min(window.innerWidth - 320, Math.max(16, cursor().x + 12))}px`,
            top: `${Math.min(window.innerHeight - 72, Math.max(16, cursor().y + 12))}px`,
          }}
        >
          <button
            type="button"
            class="icon-btn"
            classList={{ "icon-btn-on": dictation.listening() }}
            aria-label="Toggle voice capture"
            onClick={() => {
              if (dictationSupported()) dictation.toggle();
            }}
          >
            <Glyph name="mic" size={16} />
          </button>
          <input
            class="search-input"
            placeholder="Describe spatial task…"
            value={transcript()}
            onInput={(e) => setTranscript(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void dispatch();
              }
            }}
          />
          <button
            type="button"
            class="btn btn-small btn-primary"
            disabled={!transcript().trim()}
            onClick={() => void dispatch()}
          >
            Send
          </button>
          <button type="button" class="icon-btn" aria-label="Close" onClick={() => setTriggerOpen(false)}>
            <Glyph name="close" size={14} />
          </button>
          <Show when={captureNote()}>
            <span class="muted">{captureNote()}</span>
          </Show>
        </div>
      </Show>
    </>
  );
}
