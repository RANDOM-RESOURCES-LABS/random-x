// Voice Mode Tier 2 (G13 / D27): low-latency bidirectional realtime voice.
//
// RealtimeVoiceProvider is the port. Adapters:
//   - GeminiLiveProvider: Google's Generative Live API over WebSocket
//     (needs a provider API key from Settings → Models → Providers, D30).
//   - A local home-server adapter (Faster-Whisper STT + Kokoro TTS) plugs into the
//     same interface when those models are hosted on a connected machine.
//
// Wire format below matches Google's Generative Live API (bidi generate
// content). If Google changes it, only this file needs updating.

export interface RealtimeVoiceEvents {
  onOpen?: () => void;
  onClose?: () => void;
  /** 16 kHz mono PCM16 audio from the remote voice to play back. */
  onAudio?: (pcm: Int16Array) => void;
  /** Transcript from the remote side (interim then final). */
  onTranscript?: (text: string, final: boolean) => void;
  onError?: (error: Error) => void;
}

export interface RealtimeVoiceProvider {
  readonly connected: boolean;
  connect(apiKey: string, model: string, language: string, events: RealtimeVoiceEvents): Promise<void>;
  /** Mic PCM16 16 kHz mono to send upstream. */
  sendAudio(pcm: Int16Array): void;
  sendText(text: string): void;
  close(): void;
}

export const realtimeSupported = (): boolean => {
  const W = globalThis as {
    WebSocket?: typeof WebSocket;
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return !!W.WebSocket && (!!W.AudioContext || !!W.webkitAudioContext);
};

/** Generative Live API bidi endpoint. */
const liveUrl = (apiKey: string) =>
  `wss://generativelanguage.googleapis.com/v1beta/api/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey)}`;

/** base64 (no Node/Browser assumptions beyond the runtime's atob/btoa). */
const b64 = (bytes: Uint8Array): string => {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return globalThis.btoa(bin);
};
const fromB64 = (text: string): Uint8Array => {
  const bin = globalThis.atob(text);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

export class GeminiLiveProvider implements RealtimeVoiceProvider {
  connected = false;
  private ws: WebSocket | undefined;
  private events: RealtimeVoiceEvents | undefined;
  private ctx: AudioContext | undefined;
  private source: AudioBufferSourceNode | undefined;
  private queue: Int16Array[] = [];
  private playing = false;
  private closed = false;

  async connect(apiKey: string, model: string, language: string, events: RealtimeVoiceEvents): Promise<void> {
    this.closeSocket();
    this.closed = false;
    this.events = events;
    const W = globalThis as { WebSocket: typeof WebSocket };
    this.ws = new W.WebSocket(liveUrl(apiKey));
    const ws = this.ws;
    let resolveConnect!: () => void;
    let rejectConnect!: (e: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolveConnect = res;
      rejectConnect = rej;
    });
    const timer = setTimeout(() => {
      rejectConnect(new Error("Realtime voice connection timed out."));
    }, 20_000);
    ws.onopen = () => {
      clearTimeout(timer);
      this.connected = true;
      this.sendJson({
        setup: {
          model: `models/${model}`,
          generationConfig: {
            responseModalities: ["AUDIO"],
            outputAudioTranscription: {},
          },
          systemInstruction: { parts: [{ text: `Speak ${language}. Be concise; this is a live voice conversation.` }] },
        },
      });
      resolveConnect();
    };
    ws.onerror = (e) => {
      clearTimeout(timer);
      if (!this.connected) rejectConnect(e);
      this.events?.onError?.(new Error("Realtime voice connection failed."));
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") this.handleText(ev.data);
      else this.handleBinary(ev.data as unknown as ArrayBuffer);
    };
    ws.onclose = () => {
      this.connected = false;
      this.ws = undefined;
      this.events?.onClose?.();
    };
    return promise;
  }

  private handleText(text: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    const o = msg as { setupComplete?: unknown; serverContent?: unknown; error?: unknown };
    if (o.error) {
      this.events?.onError?.(new Error(String((o.error as { message?: unknown }).message ?? "Realtime voice error.")));
      return;
    }
    if (o.setupComplete) return;
    const sc = (o as { serverContent?: { modelTurn?: { parts?: unknown[] }; turnComplete?: boolean } }).serverContent;
    if (!sc) return;
    const parts = sc.modelTurn?.parts ?? [];
    for (const p of parts) {
      const part = p as { inlineData?: { mimeType?: string; data?: string }; text?: string };
      if (part.inlineData?.data) {
        const pcm = decodePcm16(part.inlineData.data);
        if (pcm.length) this.queueAudio(pcm);
      }
      if (part.text) this.events?.onTranscript?.(part.text, sc.turnComplete === true);
    }
    if (sc.turnComplete) this.events?.onTranscript?.("", true);
  }

  private handleBinary(buf: ArrayBuffer): void {
    // The Live API can stream audio as binary frames (PCM16, 16 kHz mono).
    this.queueAudio(new Int16Array(buf));
  }

  private queueAudio(pcm: Int16Array): void {
    this.queue.push(pcm.slice());
    void this.playQueue();
  }

  private async playQueue(): Promise<void> {
    if (this.playing || this.closed || !this.queue.length) return;
    const Ctx =
      globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    if (!this.ctx) this.ctx = new Ctx();
    this.playing = true;
    while (this.queue.length && !this.closed) {
      const pcm = this.queue.shift()!;
      try {
        await this.playPcm(this.ctx, pcm);
      } catch (e) {
        this.events?.onError?.(e instanceof Error ? e : new Error("Failed to play voice audio."));
      }
    }
    this.playing = false;
  }

  private playPcm(ctx: AudioContext, pcm: Int16Array): Promise<void> {
    return new Promise((resolve) => {
      // Live API audio output is 24 kHz mono PCM16.
      const buf = ctx.createBuffer(1, pcm.length, 24_000);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      this.source = src;
      src.onended = () => {
        if (this.source === src) this.source = undefined;
        resolve();
      };
      src.start();
    });
  }

  private sendJson(value: unknown): void {
    const ws = this.ws;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
  }

  sendAudio(pcm: Int16Array): void {
    // Barge-in: any new mic audio stops the remote playback immediately.
    this.stopPlayback();
    this.sendJson({
      realtime: {
        input: {
          media: {
            mimeType: "audio/pcm;rate=16000",
            data: b64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)),
          },
        },
      },
    });
  }

  sendText(text: string): void {
    this.sendJson({ realtime: { input: { text } } });
  }

  private stopPlayback(): void {
    this.queue = [];
    try {
      this.source?.stop();
    } catch {
      // already stopped
    }
    this.source = undefined;
    this.playing = false;
  }

  close(): void {
    this.closed = true;
    this.stopPlayback();
    try {
      void this.ctx?.close();
    } catch {
      // already closed
    }
    this.ctx = undefined;
    const ws = this.ws;
    if (ws) {
      this.ws = undefined;
      ws.close();
    }
    this.connected = false;
    this.events?.onClose?.();
  }

  private closeSocket(): void {
    const ws = this.ws;
    if (ws) {
      this.ws = undefined;
      try {
        ws.close();
      } catch {
        // already closed
      }
    }
  }
}

function decodePcm16(base64: string): Int16Array {
  try {
    const bytes = fromB64(base64);
    return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
  } catch {
    return new Int16Array(0);
  }
}
