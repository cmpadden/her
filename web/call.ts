import {
  decodeAudioFrame,
  encodeMicFrame,
  micFlagVoice,
  protocolVersion,
  type ClientEvent,
  type Mode,
  type ServerEvent,
} from "../agent/lib/protocol.ts";
import { Timeline } from "../agent/lib/timeline.ts";
import { CallAudio } from "./audio.ts";
import { BargeController, type BargeAction } from "./barge.ts";
import type { PlayoutEvent } from "./playout.ts";
import { VoiceDetector } from "./vad.ts";

const maxUplinkQueue = 20; // ~400 ms of 20 ms mic frames
const uplinkHighWater = 16_000;
const uplinkStallMs = 5_000;
const playheadAckIntervalMs = 80;
const micFrameMs = 20;

type Handlers = {
  event: (event: ServerEvent) => void;
  finish: (message?: string) => void;
};

function microphoneError(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError")
      return "Allow microphone access in your browser settings, then try again.";
    if (error.name === "NotFoundError") return "No microphone found. Connect one and try again.";
    if (error.name === "NotReadableError")
      return "Your microphone is unavailable. Close other audio apps and try again.";
  }
  return "Couldn’t start audio. Check your microphone and try again.";
}

export class Call {
  private socket?: WebSocket;
  private timeout?: number;
  private drainTimer?: number;
  private ready = false;
  private closed = false;
  private ending = false;
  private handlers: Handlers;
  private timeline = new Timeline();
  private vad = new VoiceDetector();
  private barge = new BargeController();
  private uplinkQueue: Uint8Array<ArrayBuffer>[] = [];
  private seq = 0;
  private lastUplinkProgress = 0;
  private lastAckAt = new Map<number, number>();
  private lastAckSample = new Map<number, number>();
  private playheadById = new Map<number, number>();
  private serverCancelledIds = new Set<number>();
  private bargedIds = new Set<number>();
  private playoutAudible = false;
  private playoutAudibleId: number | null = null;
  private playoutRms = 0;
  private outputGain = 1;
  audio?: CallAudio;

  constructor(handlers: Handlers) {
    this.handlers = handlers;
  }

  async start(mode: Mode, voice: string) {
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
      this.close("Use a modern browser on HTTPS or localhost to access the microphone.");
      return;
    }
    try {
      this.audio = new CallAudio(mode);
      await this.audio.start(
        (packet, muted) => this.enqueueMic(packet, muted),
        (event) => this.onPlayout(event),
        () => this.close("Microphone disconnected. Check your input and try again."),
        (muted) => this.applyBargeActions(this.barge.onMute(muted)),
      );
    } catch (error) {
      this.close(microphoneError(error));
      return;
    }
    if (this.closed) return;
    this.timeout = window.setTimeout(() => this.close("Connection timed out. Please try again."), 18_000);
    const url = new URL("/eve/v1/voice", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    url.search = new URLSearchParams({ v: String(protocolVersion), mode, voice }).toString();
    const ws = (this.socket = new WebSocket(url));
    ws.binaryType = "arraybuffer";
    ws.onmessage = ({ data }) => {
      if (this.closed) return;
      if (data instanceof ArrayBuffer) {
        if (this.ending) return;
        const frame = decodeAudioFrame(data);
        if (!frame) return;
        if (this.timeline.appendAudio(frame.id, frame.pcm.length, frame.startSample) === null) return;
        this.audio?.push(frame.id, frame.startSample, frame.pcm);
        return;
      }
      if (typeof data !== "string") return;
      const event = JSON.parse(data) as ServerEvent;
      if (event.type === "error") return this.close(event.message);
      if (event.type === "ready") {
        clearTimeout(this.timeout);
        this.ready = true;
        this.lastUplinkProgress = performance.now();
        this.timeline.clear();
        this.applyBargeActions(this.barge.reset());
        this.barge.configure(event.barge);
        this.lastAckAt.clear();
        this.lastAckSample.clear();
        this.playheadById.clear();
        this.serverCancelledIds.clear();
        this.bargedIds.clear();
        this.playoutAudible = false;
        this.playoutAudibleId = null;
        this.playoutRms = 0;
        this.outputGain = 1;
      }
      this.onServerEvent(event);
    };
    ws.onclose = () =>
      this.close(this.ending ? undefined : "Connection lost. Start a new conversation to reconnect.");
  }

  private enqueueMic(packet: ArrayBuffer, muted: boolean) {
    if (!this.ready || this.ending || this.socket?.readyState !== WebSocket.OPEN) return;
    const effectiveSpeakerRms = this.playoutAudible ? this.playoutRms * this.outputGain : 0;
    const vadRes = this.vad.process(new Int16Array(packet), {
      eveAudible: this.playoutAudible,
      speakerRms: effectiveSpeakerRms,
      muted,
    });
    const flags = vadRes.active ? micFlagVoice : 0;
    const frame = encodeMicFrame(this.seq++, packet, flags);
    if (this.uplinkQueue.length >= maxUplinkQueue) {
      this.uplinkQueue.shift();
    }
    this.uplinkQueue.push(frame);
    this.flushUplink();

    const activeId = this.barge.state.targetId ?? this.playoutAudibleId;
    const sample = activeId !== null ? (this.playheadById.get(activeId) ?? 0) : 0;
    const actions = this.barge.tick(micFrameMs, {
      voiceActive: vadRes.active,
      voiceHangover: vadRes.hangover,
      eveAudible: this.playoutAudible,
      utteranceId: this.playoutAudibleId,
      sample,
      micRms: vadRes.rms,
      speakerRms: effectiveSpeakerRms,
    });
    this.applyBargeActions(actions);
  }

  private applyBargeActions(actions: BargeAction[]) {
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      switch (action.type) {
        case "gain":
          this.outputGain = action.value;
          this.audio?.setGain(action.value);
          break;
        case "playout.hold":
          this.audio?.hold();
          break;
        case "playout.release":
          this.audio?.release();
          break;
        case "playout.cancel": {
          this.bargedIds.add(action.id);
          this.audio?.cancel(action.id);
          // Unhold immediately after cancelling so the next utterance is never left paused.
          this.audio?.release();
          this.timeline.cancel(action.id);
          break;
        }
        case "send":
          if (action.event.type === "barge") this.bargedIds.add(action.event.id);
          this.sendEvent(action.event);
          break;
        case "vad.falseHold":
          this.vad.recordFalseHold(action);
          break;
        case "vad.cut":
          this.vad.recordCut();
          break;
      }
    }
  }

  private flushUplink() {
    const ws = this.socket;
    if (this.closed || this.ending || !ws || ws.readyState !== WebSocket.OPEN) {
      this.clearUplink();
      return;
    }
    while (this.uplinkQueue.length > 0 && ws.bufferedAmount <= uplinkHighWater) {
      ws.send(this.uplinkQueue.shift()!);
      this.lastUplinkProgress = performance.now();
    }
    if (this.uplinkQueue.length > 0) {
      if (performance.now() - this.lastUplinkProgress > uplinkStallMs) {
        this.close("Connection too slow. Please reconnect.");
        return;
      }
      if (this.drainTimer === undefined) {
        this.drainTimer = window.setInterval(() => this.flushUplink(), 20);
      }
    } else if (this.drainTimer !== undefined) {
      clearInterval(this.drainTimer);
      this.drainTimer = undefined;
    }
  }

  private clearUplink() {
    this.uplinkQueue.length = 0;
    if (this.drainTimer !== undefined) {
      clearInterval(this.drainTimer);
      this.drainTimer = undefined;
    }
  }

  private sendEvent(event: ClientEvent) {
    if (this.closed || this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify(event));
  }

  private sendPlayhead(id: number, sample: number, done?: true) {
    if (this.ending) return;
    const prevSample = this.lastAckSample.get(id) ?? -1;
    const clamped = Math.max(prevSample, sample);
    const now = performance.now();
    const lastAt = this.lastAckAt.get(id) ?? -Infinity;
    if (!done && clamped <= prevSample) return;
    if (!done && now - lastAt < playheadAckIntervalMs) return;
    this.lastAckSample.set(id, clamped);
    this.lastAckAt.set(id, now);
    this.sendEvent(
      done ? { type: "playhead", id, sample: clamped, done: true } : { type: "playhead", id, sample: clamped },
    );
  }

  private onServerEvent(event: ServerEvent) {
    switch (event.type) {
      case "utterance.start":
        // Close a stale utterance if the server skipped its end or cancel.
        if (this.timeline.openId !== undefined) this.timeline.cancel(this.timeline.openId);
        if (event.id > this.timeline.newestId) this.timeline.open(event);
        return;
      case "utterance.text":
        // Spoken text is already audible; only written replies need the screen.
        if (this.timeline.get(event.id)?.written) this.handlers.event(event);
        return;
      case "utterance.end":
        this.timeline.seal(event.id, event.samples);
        if (!this.timeline.get(event.id)?.written) this.audio?.seal(event.id, event.samples);
        return;
      case "utterance.cancel":
        this.serverCancelledIds.add(event.id);
        // Cancel BEFORE releasing hold so zero cancelled samples leak out.
        this.audio?.cancel(event.id);
        this.applyBargeActions(this.barge.onServerCancel(event.id));
        this.timeline.cancel(event.id);
        return;
      case "utterance.release":
        this.applyBargeActions(this.barge.onServerRelease(event.id));
        return;
      default:
        this.handlers.event(event);
    }
  }

  private onPlayout(event: PlayoutEvent) {
    if (this.closed) return;
    switch (event.type) {
      case "audible":
        this.playoutAudible = event.active;
        this.playoutAudibleId = event.id;
        this.playoutRms = event.rms;
        return;
      case "playhead": {
        const prev = this.playheadById.get(event.id) ?? 0;
        if (event.sample > prev) this.playheadById.set(event.id, event.sample);
        this.sendPlayhead(event.id, event.sample);
        return;
      }
      case "drained": {
        if (this.playoutAudibleId === event.id) {
          this.playoutAudible = false;
          this.playoutAudibleId = null;
          this.playoutRms = 0;
        }
        this.applyBargeActions(this.barge.onUtteranceEnded(event.id));
        const utterance = this.timeline.get(event.id);
        const samples = utterance && utterance.state !== "cancelled" ? utterance.samples : 0;
        this.playheadById.set(event.id, samples);
        this.sendPlayhead(event.id, samples, true);
        return;
      }
      case "cut": {
        if (this.playoutAudibleId === event.id) {
          this.playoutAudible = false;
          this.playoutAudibleId = null;
          this.playoutRms = 0;
        }
        this.applyBargeActions(this.barge.onUtteranceEnded(event.id));
        const prev = this.playheadById.get(event.id) ?? 0;
        const sample = Math.max(prev, event.sample);
        this.playheadById.set(event.id, sample);
        this.timeline.cancel(event.id);
        this.sendPlayhead(event.id, sample);
        // Browser-initiated cuts (e.g. iOS AudioContext suspend / cancelAll) notify the server like barge.
        if (!this.serverCancelledIds.has(event.id) && !this.bargedIds.has(event.id)) {
          this.bargedIds.add(event.id);
          this.sendEvent({ type: "barge", id: event.id, sample });
        }
        return;
      }
      case "started":
      case "underrun":
        return;
    }
  }

  end() {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return this.close();
    this.ending = true;
    this.clearUplink();
    this.audio?.close();
    this.sendEvent({ type: "end" });
    this.timeout = window.setTimeout(() => this.close(), 9000);
  }

  close(message?: string) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timeout);
    this.clearUplink();
    this.audio?.close();
    this.socket?.close();
    this.handlers.finish(message);
  }
}
