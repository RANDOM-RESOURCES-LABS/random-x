// Speaking instead of typing. Uses the browser's speech recognition where the web view has it (Chrome, Edge,
// Safari); elsewhere (the desktop window on macOS has none) the person uses the system's own dictation, which
// types into any focused text box.

import { createSignal, onCleanup } from "solid-js";

interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult:
    ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}
type RecognitionCtor = new () => Recognition;

function ctor(): RecognitionCtor | undefined {
  const w = globalThis as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

export const dictationSupported = (): boolean => !!ctor();

const ERRORS: Record<string, string> = {
  "not-allowed": "The microphone is blocked. Allow it for this app in your system settings.",
  "service-not-allowed": "Speech recognition is turned off on this device.",
  "no-speech": "Nothing was heard. Try again.",
  "audio-capture": "No microphone was found.",
  network: "Speech recognition needs a connection right now.",
};

/** onText gets each finished phrase. */
export function createDictation(onText: (text: string) => void) {
  const [listening, setListening] = createSignal(false);
  const [error, setError] = createSignal("");
  let rec: Recognition | undefined;

  const stop = () => rec?.stop();
  const start = () => {
    const C = ctor();
    if (!C || listening()) return;
    setError("");
    rec = new C();
    rec.lang = navigator.language || "en-US";
    rec.continuous = true;
    rec.interimResults = false;
    rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) onText(r[0].transcript.trim());
      }
    };
    rec.onerror = (e) => setError(ERRORS[e.error] ?? "Dictation stopped. Try again.");
    rec.onend = () => setListening(false);
    rec.start();
    setListening(true);
  };
  onCleanup(stop);
  return { listening, error, start, stop, toggle: () => (listening() ? stop() : start()) };
}
