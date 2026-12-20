// Voice Mode — Tier 1 (G13 / D27): hands-free speech in a session.
//
// Web Speech API recognition (STT) + AudioContext voice-activity detection
// + SpeechSynthesis read-back, with silence auto-send and barge-in interrupt.
// No provider key is required; where the browser lacks speech APIs it reports
// unsupported and the overlay falls back to a clear message.
//
// States:
//   off        voice mode stopped
//   listening  mic open, waiting for speech
//   hearing    speech detected, transcript being gathered
//   sending    a silence pause ended the turn; transcript is being sent
//   speaking   TTS read-back of an agent reply is playing
//   interrupting the person spoke over a reply; the reply was stopped
//   error      microphone/recognition failure
//
// Tier 2 (realtime: Gemini Live / home-server Faster-Whisper + Kokoro) lives in
// engine/voiceRealtime.ts and plugs into the same overlay behind
// settings.voice.realtime.

export type VoiceState = "off" | "listening" | "hearing" | "sending" | "speaking" | "interrupting" | "error";

export interface VoiceCallbacks {
  onStateChange?: (state: VoiceState) => void;
  /** New transcript text; `final` when a finished phrase was committed. */
  onTranscript?: (text: string, final: boolean) => void;
  /** Commit the gathered transcript as the person's message. */
  onSend?: (text: string) => void;
  /** Barge-in: stop the current agent reply / TTS and keep recording. */
  onInterrupt?: () => void;
  onError?: (message: string) => void;
}

export interface VoiceControls {
  readonly state: VoiceState;
  readonly transcript: string;
  readonly error: string | undefined;
  readonly supported: boolean;
  readonly language: string;
  /** Open the mic and start listening. Resolves once recognition is running. */
  start(): Promise<void>;
  /** Stop the mic and recognition. */
  stop(): void;
  /** Read text back with TTS, cancelling any earlier utterance. */
  speak(text: string): void;
  /** Barge-in: cancel TTS and ask the engine to interrupt the agent. */
  interrupt(): void;
  /** Tell voice mode whether the agent is currently streaming/speaking. */
  setAgentBusy(busy: boolean): void;
  setSilenceMs(ms: number): void;
  setLanguage(lang: string): void;
  dispose(): void;
}

interface Recognizer {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult:
    ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognizerCtor = new () => Recognizer;

function recognitionCtor(): RecognizerCtor | undefined {
  const w = globalThis as unknown as {
    SpeechRecognition?: RecognizerCtor;
    webkitSpeechRecognition?: RecognizerCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

export const voiceSupported = (): boolean => !!recognitionCtor();
export const ttsSupported = (): boolean =>
  !!globalThis.speechSynthesis && typeof globalThis.SpeechSynthesisUtterance === "function";

const DEFAULT_LANGUAGE = "en-US";
const MIN_SILENCE_MS = 300;
const MAX_SILENCE_MS = 10_000;
const VAD_POLL_MS = 60;
const AMBIENT_MS = 900;

/** Root-mean-square of float PCM samples (-1..1) as a 0..1 level. */
function rmsLevel(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length) || 0;
}

export function createVoiceMode(
  cb: VoiceCallbacks,
  opts: { silenceMs?: number; language?: string } = {},
): VoiceControls {
  const C = recognitionCtor();
  const supported = !!C;
  let language = (opts.language ?? DEFAULT_LANGUAGE).replace(/_/g, "-");
  let silenceMs = Math.min(MAX_SILENCE_MS, Math.max(MIN_SILENCE_MS, opts.silenceMs ?? 1500));

  let state: VoiceState = "off";
  let transcript = "";
  let errorMsg: string | undefined;
  let stopped = true;

  let rec: Recognizer | undefined;
  let audioCtx: AudioContext | undefined;
  let analyser: AnalyserNode | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let stream: MediaStream | undefined;
  let vadTimer: ReturnType<typeof setInterval> | undefined;
  let silenceTimer: ReturnType<typeof setTimeout> | undefined;
  let lastVoiceAt = 0;
  let ambientSamples: number[] = [];
  let threshold = 0.02;
  let busy = false;
  let interrupting = false; // one onInterrupt per barge-in utterance

  const setState = (next: VoiceState) => {
    if (next === state) return;
    state = next;
    cb.onStateChange?.(next);
  };
  const setError = (msg: string | undefined) => {
    errorMsg = msg;
    if (msg) setState("error");
    cb.onError?.(msg ?? "");
  };
  const setTranscript = (text: string) => {
    transcript = text;
    cb.onTranscript?.(text, false);
  };
  const commitFinal = (add: string) => {
    const part = add.trim();
    if (!part) return;
    transcript = transcript ? `${transcript} ${part}` : part;
    cb.onTranscript?.(transcript, true);
    scheduleSend();
  };

  const clearSilenceTimer = () => {
    if (silenceTimer) {
      clearTimeout(silenceTimer);
      silenceTimer = undefined;
    }
  };
  const scheduleSend = () => {
    clearSilenceTimer();
    if (!transcript.trim()) return;
    silenceTimer = setTimeout(() => {
      clearSilenceTimer();
      const t = transcript.trim();
      transcript = "";
      setState("sending");
      cb.onSend?.(t);
    }, silenceMs);
  };

  const noteVoiceActivity = () => {
    lastVoiceAt = Date.now();
    if (state === "listening" && !busy && !interrupting) setState("hearing");
  };

  const startRecognition = () => {
    if (!C) return;
    rec = new C();
    rec.lang = language;
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (e) => {
      let finalText = "";
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const t = (r[0] && r[0].transcript) ?? "";
        if (r.isFinal) finalText += (finalText ? " " : "") + t;
        else interim += (interim ? " " : "") + t;
      }
      if (interim) {
        noteVoiceActivity();
        setTranscript(`${transcript}${transcript && !/\s$/.test(transcript) ? " " : ""}${interim}`);
      }
      if (finalText) commitFinal(finalText);
    };
    rec.onerror = (e) => {
      const known: Record<string, string> = {
        "not-allowed": "Microphone is blocked — allow it for this app in your system settings.",
        "service-not-allowed": "Speech recognition is turned off on this device.",
        "no-speech": "Nothing was heard. Try again.",
        "audio-capture": "No microphone was found.",
        network: "Speech recognition needs a connection right now.",
      };
      if (e.error === "not-allowed" || e.error === "audio-capture") {
        setError(known[e.error]);
        stopRecognition();
      } else {
        setError(known[e.error] ?? "Dictation stopped. Try again.");
      }
    };
    rec.onend = () => {
      rec = undefined;
      if (!stopped && state !== "off" && state !== "error") {
        // Recognition ended on its own (silence/timeout); restart to keep listening.
        setTimeout(() => {
          if (!stopped) startRecognition();
        }, 200);
      }
      if (state === "listening" || state === "hearing") setState("listening");
    };
    try {
      rec.start();
    } catch {
      setError("Could not start speech recognition. Try again.");
    }
  };

  const stopRecognition = () => {
    try {
      rec?.stop();
    } catch {
      // already stopped
    }
    try {
      rec?.abort();
    } catch {
      // already aborted
    }
    rec = undefined;
  };

  const closeAudio = () => {
    if (vadTimer) {
      clearInterval(vadTimer);
      vadTimer = undefined;
    }
    for (const close of [() => source?.disconnect(), () => analyser?.disconnect(), () => void audioCtx?.close()]) {
      try {
        close();
      } catch {
        // node already released
      }
    }
    stream?.getTracks().forEach((t) => t.stop());
    audioCtx = undefined;
    analyser = undefined;
    source = undefined;
    stream = undefined;
  };

  const startVad = () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      startVadPoll();
      return;
    }
    navigator.mediaDevices
      .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      .then((s) => {
        if (stopped) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        const Ctx =
          globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctx) {
          startVadPoll();
          return;
        }
        audioCtx = new Ctx();
        source = audioCtx.createMediaStreamSource(stream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.4;
        source.connect(analyser);
        startVadPoll();
        // Calibrate against ambient level for the first second.
        setTimeout(() => {
          if (!analyser || ambientSamples.length) return;
          const buf = new Float32Array(analyser.fftSize);
          for (let i = 0; i < 15; i++) {
            analyser.getFloatTimeDomainData(buf);
            const level = rmsLevel(buf);
            if (level > 0) ambientSamples.push(level);
          }
          if (ambientSamples.length) {
            ambientSamples.sort((a, b) => a - b);
            const min = ambientSamples[Math.floor(ambientSamples.length / 2)];
            threshold = Math.min(0.08, Math.max(0.012, min * 3));
          }
        }, AMBIENT_MS);
      })
      .catch(() => {
        // No mic permission or no mic: fall back to recognition activity only.
        startVadPoll();
      });
  };

  const startVadPoll = () => {
    if (vadTimer) return;
    let buf: Float32Array<ArrayBuffer> | undefined;
    vadTimer = setInterval(() => {
      let active: boolean;
      if (analyser) {
        buf = buf ?? new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(buf);
        active = rmsLevel(buf) > threshold;
      } else {
        // No raw audio: treat fresh interim results as activity.
        active = Date.now() - lastVoiceAt < 900;
      }
      if (active) {
        noteVoiceActivity();
      } else if (state === "hearing" && transcript.trim() && Date.now() - lastVoiceAt > silenceMs) {
        const t = transcript.trim();
        transcript = "";
        setState("sending");
        cb.onSend?.(t);
      }
    }, VAD_POLL_MS);
  };

  // ---------------- public ----------------

  const start = async (): Promise<void> => {
    if (!supported || !stopped) return;
    stopped = false;
    errorMsg = undefined;
    transcript = "";
    lastVoiceAt = Date.now();
    threshold = 0.02;
    ambientSamples = [];
    interrupting = false;
    startVad();
    startRecognition();
    setState("listening");
  };

  const stop = (): void => {
    stopped = true;
    clearSilenceTimer();
    stopRecognition();
    closeAudio();
    setState("off");
  };

  // TTS read-back.
  let currentUtterance: SpeechSynthesisUtterance | undefined;
  const speak = (text: string): void => {
    if (!ttsSupported() || !text.trim()) return;
    try {
      globalThis.speechSynthesis.cancel();
      currentUtterance = new SpeechSynthesisUtterance(text);
      currentUtterance.lang = language;
      currentUtterance.onend = () => {
        currentUtterance = undefined;
        if (state === "speaking") setState("listening");
      };
      currentUtterance.onerror = () => {
        currentUtterance = undefined;
        if (state === "speaking") setState("listening");
      };
      setState("speaking");
      globalThis.speechSynthesis.speak(currentUtterance);
    } catch {
      // TTS unavailable on this device.
    }
  };

  const interrupt = (): void => {
    try {
      globalThis.speechSynthesis.cancel();
    } catch {
      // no TTS on this device
    }
    currentUtterance = undefined;
    if (state === "speaking") setState("listening");
    if (!interrupting) {
      interrupting = true;
      setState("interrupting");
      cb.onInterrupt?.();
      interrupting = false;
      if (!stopped && state === "interrupting") setState("hearing");
    }
  };

  const setAgentBusy = (nextBusy: boolean): void => {
    busy = nextBusy;
    if (busy && state === "hearing" && !interrupting) interrupt();
  };

  const setSilenceMs = (ms: number): void => {
    silenceMs = Math.min(MAX_SILENCE_MS, Math.max(MIN_SILENCE_MS, Math.round(ms)));
  };

  const setLanguage = (lang: string): void => {
    const norm = (lang ?? DEFAULT_LANGUAGE).replace(/_/g, "-");
    if (norm) language = norm;
  };

  const dispose = (): void => {
    stop();
  };

  return {
    get state(): VoiceState {
      return state;
    },
    get transcript(): string {
      return transcript;
    },
    get error(): string | undefined {
      return errorMsg;
    },
    get supported(): boolean {
      return supported;
    },
    get language(): string {
      return language;
    },
    start,
    stop,
    speak,
    interrupt,
    setAgentBusy,
    setSilenceMs,
    setLanguage,
    dispose,
  };
}
