// Voice Mode Tier 1: createVoiceMode behaviour (STT + VAD silence send + TTS + barge-in).
// Stubs the browser speech APIs so tests run in any environment.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVoiceMode, type VoiceControls } from "./voice";

function installSpeech(rec: Record<string, unknown>) {
  const Ctor = class {
    static last: InstanceType<typeof Ctor> | undefined;
    constructor() {
      Object.assign(this, rec);
      Ctor.last = this;
    }
    lang = "";
    continuous = false;
    interimResults = false;
    onresult: ((e: unknown) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    started = false;
    start() {
      this.started = true;
    }
    stop() {
      this.started = false;
    }
    abort() {
      this.started = false;
    }
    triggerResult(transcript: string, isFinal: boolean) {
      this.onresult?.({
        resultIndex: 0,
        results: [{ isFinal, 0: { transcript } }],
      });
    }
    triggerError(error: string) {
      this.onerror?.({ error });
    }
    triggerEnd() {
      this.onend?.();
    }
  };
  (globalThis as { SpeechRecognition?: unknown }).SpeechRecognition = Ctor;
  // The voice controller constructs its own recognizer; the handle follows the newest one.
  return {
    get started(): boolean {
      return Ctor.last?.started ?? false;
    },
    triggerResult: (transcript: string, isFinal: boolean) => Ctor.last?.triggerResult(transcript, isFinal),
    triggerError: (error: string) => Ctor.last?.triggerError(error),
    triggerEnd: () => Ctor.last?.triggerEnd(),
  };
}

function installAudio() {
  let level = 0;
  const analyser = {
    fftSize: 0,
    smoothingTimeConstant: 0,
    connect: vi.fn(),
    disconnect: vi.fn(),
    getFloatTimeDomainData: (buf: Float32Array) => {
      for (let i = 0; i < buf.length; i++) buf[i] = level;
    },
  };
  const Ctx = class {
    createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }));
    createAnalyser = vi.fn(() => analyser);
    createBuffer = vi.fn(() => ({ getChannelData: () => new Float32Array(0) }));
    close = vi.fn();
    destination = {};
  };
  (globalThis as { AudioContext?: unknown }).AudioContext = Ctx;
  return {
    analyser,
    setLevel: (v: number) => {
      level = v;
    },
  };
}

function installMediaDevices(grant: boolean) {
  (
    globalThis as { navigator?: { mediaDevices?: { getUserMedia?: (...a: unknown[]) => Promise<unknown> } } }
  ).navigator = {
    mediaDevices: {
      getUserMedia: vi.fn(async () =>
        grant ? ({ getTracks: () => [] } as unknown) : Promise.reject(new Error("no mic")),
      ),
    },
  };
}

function installTTS() {
  const utterances: unknown[] = [];
  (globalThis as { speechSynthesis?: { cancel: () => void; speak: (u: unknown) => void } }).speechSynthesis = {
    cancel: () => {
      utterances.push("cancel");
    },
    speak: (u: unknown) => {
      utterances.push(u);
    },
  };
  (globalThis as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance = class {
    lang = "";
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public text: string) {}
  };
  return { utterances };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { SpeechRecognition?: unknown }).SpeechRecognition;
  delete (globalThis as { AudioContext?: unknown }).AudioContext;
  delete (globalThis as { webkitAudioContext?: unknown }).webkitAudioContext;
  delete (globalThis as { speechSynthesis?: unknown }).speechSynthesis;
  delete (globalThis as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
  delete (globalThis as { navigator?: unknown }).navigator;
});

describe("createVoiceMode", () => {
  it("reports unsupported when no recognition API", () => {
    const v = createVoiceMode({});
    expect(v.supported).toBe(false);
    v.dispose();
  });

  it("starts listening, gathers a final transcript, and sends on silence", async () => {
    const rec = installSpeech({});
    const { setLevel } = installAudio();
    installMediaDevices(true);

    const onSend = vi.fn();
    const onState = vi.fn();
    const v = createVoiceMode(
      { onTranscript: vi.fn(), onSend, onStateChange: onState },
      { silenceMs: 500, language: "en-US" },
    );
    expect(v.supported).toBe(true);

    await v.start();
    expect((rec as { started: boolean }).started).toBe(true);
    expect(onState).toHaveBeenCalledWith("listening");

    // VAD detects voice -> hearing.
    setLevel(0.5);
    vi.advanceTimersByTime(100);
    expect(onState).toHaveBeenCalledWith("hearing");

    // A final phrase arrives.
    rec.triggerResult("hello world", true);
    expect(onSend).not.toHaveBeenCalled();

    // Silence passes the threshold -> send.
    setLevel(0);
    vi.advanceTimersByTime(600);
    expect(onSend).toHaveBeenCalledWith("hello world");

    v.stop();
    expect((rec as { started: boolean }).started).toBe(false);
    v.dispose();
  });

  it("barge-in interrupts and fires onInterrupt once", async () => {
    installSpeech({});
    installAudio();
    installMediaDevices(true);
    installTTS();

    const onInterrupt = vi.fn();
    const v = createVoiceMode({ onInterrupt, onSend: vi.fn(), onTranscript: vi.fn() });
    await v.start();

    (v as VoiceControls).speak("some reply");
    v.interrupt();
    expect(onInterrupt).toHaveBeenCalledTimes(1);
    v.dispose();
  });

  it("read-back sets speaking state", async () => {
    installSpeech({});
    installAudio();
    installMediaDevices(true);
    installTTS();

    const onState = vi.fn();
    const v = createVoiceMode({ onStateChange: onState, onSend: vi.fn(), onTranscript: vi.fn() });
    await v.start();

    (v as VoiceControls).speak("read this back");
    expect(onState).toHaveBeenCalledWith("speaking");
    v.dispose();
  });

  it("with no mic falls back to recognition activity and still starts", async () => {
    installSpeech({});
    installAudio();
    installMediaDevices(false); // no mic

    const v = createVoiceMode({ onError: vi.fn(), onSend: vi.fn(), onTranscript: vi.fn() });
    await v.start();
    expect(v.supported).toBe(true);
    v.dispose();
  });
});
