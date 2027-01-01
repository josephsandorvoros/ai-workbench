import { textForSpeech } from "./speech.ts";

// 512 samples at 16 kHz per frame. Keep the onset while rejecting short clicks.
export class SpeechGate {
  private floor = 0.003;
  private loud = 0;
  private quiet = 0;
  private duration = 0;
  private pause = 15;
  active = false;

  get paused() { return this.quiet > 0; }

  step(frame: Int16Array, playing: boolean) {
    let energy = 0;
    for (const sample of frame) energy += sample * sample;
    const rms = Math.sqrt(energy / frame.length) / 32768;
    const voiced = rms > Math.max(playing ? 0.023 : 0.011, this.floor * (this.active ? 2 : 3.5));
    if (!this.active) {
      if (!voiced && !playing) this.floor += (Math.min(rms, 0.02) - this.floor) * 0.04;
      this.loud = voiced ? this.loud + 1 : 0;
      if (this.loud < (playing ? 6 : 4)) return "idle";
      this.loud = this.quiet = this.duration = 0;
      this.active = true;
      return "start";
    }
    if (voiced && this.quiet >= 7) this.pause = Math.min(28, Math.max(this.pause, this.quiet + 5));
    this.quiet = voiced ? 0 : this.quiet + 1;
    if (++this.duration >= 5580 || this.quiet >= this.pause) {
      this.active = false;
      this.pause = Math.max(15, this.pause - 2);
      return "end";
    }
    return "audio";
  }
}

export function phrases(markdown: string, final: boolean) {
  const spoken = markdown.replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, " ");
  const chunks: string[] = [];
  let start = 0;
  for (const match of spoken.matchAll(/[.!?;,:](?=\s)|\s/g)) {
    const end = match.index + 1;
    const length = end - start;
    if (length < 140 && !/[.!?;\n]/.test(match[0]) && !(length >= 40 && /[,:]/.test(match[0]))) continue;
    const text = textForSpeech(spoken.slice(start, end));
    if (text) chunks.push(text);
    start = end;
  }
  const tail = final && textForSpeech(spoken.slice(start));
  if (tail) chunks.push(tail);
  return chunks;
}

interface Callbacks {
  ready: () => void;
  status: (text: string) => void;
  fail: (message: string) => void;
  interrupt: () => void;
  submit: (text: string) => void;
}

export class LiveSpeech {
  private context = new AudioContext({ sampleRate: 16000, latencyHint: "interactive" });
  private mic?: MediaStream;
  private node?: AudioWorkletNode;
  private stt: WebSocket;
  private tts: WebSocket;
  private closed = false;
  private callbacks: Callbacks;
  private voice: string;
  private readonly handsFree: boolean;
  private gate = new SpeechGate();
  private preRoll: Int16Array[] = [];
  private frames = 0;
  private pendingPartial = false;
  private pendingFinals = 0;
  private transcript = "";
  private audio = new Set<AudioBufferSourceNode>();
  private playAt = 0;
  private rate = 0;
  private queue: string[] = [];
  private busy = false;
  private discard = false;
  private generation = 0;
  private endedAt = 0;
  private firstAudio = false;

  constructor(voice: string, callbacks: Callbacks, handsFree: boolean) {
    this.handsFree = handsFree;
    this.callbacks = callbacks;
    this.voice = voice;
    this.stt = this.channel("stt");
    this.tts = this.channel("tts");
  }

  private channel(kind: "stt" | "tts") {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/speech/live/${kind}`);
    ws.binaryType = "arraybuffer";
    ws.onclose = () => {
      if (!this.closed) this.callbacks.fail(`Live ${kind.toUpperCase()} disconnected. Check speech services and WebSocket proxy.`);
    };
    ws.onmessage = ({ data }) => {
      if (this.closed) return;
      try {
        if (data instanceof ArrayBuffer) {
          if (!this.discard) this.play(data);
        } else if (data === "done") {
          this.busy = this.discard = false;
          this.pump();
        } else {
          const message = JSON.parse(data);
          if (message.error) this.callbacks.fail(message.error);
          else if (kind === "tts") this.rate = message.rate;
          else if (message.type === "partial") {
            this.pendingPartial = false;
            if (!this.pendingFinals && message.text) this.callbacks.status(`Hearing: ${message.text}`);
          } else {
            this.pendingFinals--;
            this.transcript = `${this.transcript} ${message.text}`.trim();
            if (!this.gate.active && !this.pendingFinals) {
              if (this.transcript) this.callbacks.submit(this.transcript);
              else this.callbacks.status(`No speech recognized. ${this.idleStatus}`);
              this.transcript = "";
            }
          }
        }
      } catch (error) {
        this.callbacks.fail(`Live audio error: ${String(error)}`);
      }
    };
    return ws;
  }

  async start() {
    await this.context.resume();
    await this.context.audioWorklet.addModule("/live-mic.js");
    if (this.closed) return;
    this.mic = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (this.closed) {
      this.mic.getTracks().forEach(track => track.stop());
      return;
    }
    const track = this.mic.getAudioTracks()[0];
    track.enabled = this.handsFree;
    track.onended = () => this.callbacks.fail("Microphone disconnected.");
    this.node = new AudioWorkletNode(this.context, "live-mic");
    this.context.createMediaStreamSource(this.mic).connect(this.node).connect(this.context.destination);
    this.node.port.onmessage = ({ data }) => {
      if (!track.enabled || this.closed || this.stt.readyState !== WebSocket.OPEN || this.tts.readyState !== WebSocket.OPEN) return;
      this.capture(data);
    };
    const ready = () => {
      if (!this.closed && this.stt.readyState === WebSocket.OPEN && this.tts.readyState === WebSocket.OPEN) {
        this.callbacks.ready();
        this.callbacks.status(this.handsFree ? "Listening · Auto-send and spoken replies on" : this.idleStatus);
      }
    };
    this.stt.onopen = this.tts.onopen = ready;
    ready();
  }

  private get idleStatus() {
    return this.mic?.getAudioTracks()[0]?.enabled ? "Listening…" : "Muted · Hold to talk";
  }

  setHeld(held: boolean) {
    const track = this.mic?.getAudioTracks()[0];
    if (this.handsFree || this.closed || !track || track.enabled === held) return;
    track.enabled = held;
    if (!held) {
      const speaking = this.gate.active;
      this.gate = new SpeechGate();
      this.preRoll = [];
      if (speaking && this.stt.readyState === WebSocket.OPEN) {
        this.finishSpeech();
        return;
      }
    }
    this.callbacks.status(this.idleStatus);
  }

  private finishSpeech() {
    this.endedAt = performance.now();
    this.pendingFinals++;
    this.stt.send("final");
    this.callbacks.status("Transcribing…");
  }

  private capture(frame: Int16Array) {
    const event = this.gate.step(frame, this.audio.size > 0);
    if (event === "idle") {
      this.preRoll.push(frame);
      if (this.preRoll.length > 10) this.preRoll.shift();
      return;
    }
    if (this.stt.bufferedAmount > 128000) {
      this.callbacks.fail("Live microphone connection fell behind.");
      return;
    }
    if (event === "start") {
      this.silence();
      this.callbacks.interrupt();
      this.callbacks.status("Hearing speech…");
      for (const part of this.preRoll) this.stt.send(part);
      this.preRoll = [];
      this.frames = 0;
    }
    this.stt.send(frame);
    this.frames++;
    if (event === "end") {
      this.finishSpeech();
    } else if (!this.pendingPartial && !this.gate.paused && this.frames % 32 === 0) {
      this.pendingPartial = true;
      this.stt.send("partial");
    }
  }

  beginReply() {
    const generation = this.generation;
    let count = 0;
    let previous = "";
    this.firstAudio = true;
    this.callbacks.status(`Waiting for Hermes · ${this.idleStatus}`);
    return (text: string, final: boolean) => {
      if (this.closed || generation !== this.generation) return;
      if (!final && (text === previous || !/\s/.test(text.slice(previous.length)))) return;
      previous = text;
      const chunks = phrases(text, final);
      this.queue.push(...chunks.slice(count));
      count = chunks.length;
      this.pump();
      if (final && !count) this.callbacks.status(this.idleStatus);
    };
  }

  private pump() {
    if (this.busy || !this.queue.length || this.playAt - this.context.currentTime > 3) return;
    if (this.tts.readyState !== WebSocket.OPEN) return;
    this.busy = true;
    this.tts.send(JSON.stringify({ text: this.queue.shift(), voice: this.voice }));
  }

  private play(data: ArrayBuffer) {
    const samples = new Int16Array(data);
    const buffer = this.context.createBuffer(1, samples.length, this.rate);
    const output = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) output[i] = samples[i] / 32768;
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.context.destination);
    this.audio.add(source);
    source.onended = () => {
      if (!this.audio.delete(source)) return;
      this.pump();
      if (!this.audio.size && !this.busy) this.callbacks.status(this.idleStatus);
    };
    this.playAt = Math.max(this.context.currentTime + 0.035, this.playAt);
    source.start(this.playAt);
    if (this.firstAudio) {
      this.firstAudio = false;
      const delay = performance.now() - this.endedAt + (this.playAt - this.context.currentTime) * 1000;
      this.callbacks.status(`Speaking · ${this.handsFree ? "Interrupt anytime" : "Hold to interrupt"} · ${Math.round(delay)} ms from turn detection`);
    }
    this.playAt += buffer.duration;
  }

  silence() {
    this.generation++;
    this.queue = [];
    this.discard = this.busy;
    for (const source of this.audio) source.stop();
    this.audio.clear();
    this.playAt = 0;
  }

  close() {
    this.closed = true;
    this.silence();
    this.node?.disconnect();
    this.node?.port.close();
    this.mic?.getTracks().forEach(track => track.stop());
    this.stt.close();
    this.tts.close();
    void this.context.close();
  }
}
