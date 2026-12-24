import { defaultBargeConfig, type BargeConfig, type ClientEvent } from "../agent/lib/protocol.ts";
import type { FalseHoldInfo } from "./vad.ts";

export type BargePhase = "idle" | "ducking" | "held";

export type BargeTickInput = {
  voiceActive: boolean;
  voiceHangover?: boolean;
  eveAudible: boolean;
  utteranceId: number | null;
  sample: number;
  micRms: number;
  speakerRms: number;
};

export type BargeAction =
  | { type: "gain"; value: number }
  | { type: "playout.hold" }
  | { type: "playout.release" }
  | { type: "playout.cancel"; id: number }
  | { type: "send"; event: ClientEvent }
  | ({ type: "vad.falseHold" } & FalseHoldInfo)
  | { type: "vad.cut" };

export const duckGain = 0.28;
const duckReleaseMs = 160;
const speechGapMs = 400;
const echoDropWindowMs = 180;

export class BargeController {
  private config: BargeConfig = defaultBargeConfig("front");
  private phase: BargePhase = "idle";
  private targetId: number | null = null;
  private heldSample = 0;
  private spokenMs = 0;
  private silentMs = 0;
  private heldElapsedMs = 0;
  private voiceActiveSinceHold = false;
  private voiceDropAfterHoldMs: number | null = null;
  private peakMicRms = 0;
  private peakSpeakerRms = 0;
  private lastCutId: number | null = null;

  get state() {
    return { phase: this.phase, targetId: this.targetId };
  }

  configure(config: BargeConfig): void {
    this.config = { ...config };
  }

  reset(): BargeAction[] {
    const actions: BargeAction[] = [];
    if (this.phase === "held") {
      actions.push({ type: "playout.release" });
      actions.push({ type: "gain", value: 1 });
    } else if (this.phase === "ducking") {
      actions.push({ type: "gain", value: 1 });
    }
    this.clearEpisode();
    this.lastCutId = null;
    return actions;
  }

  tick(dtMs: number, input: BargeTickInput): BargeAction[] {
    if (dtMs <= 0) return [];
    const actions: BargeAction[] = [];

    if (this.phase !== "held") {
      const id = input.utteranceId;
      const audible = input.eveAudible && id !== null && id !== this.lastCutId;
      if (!input.voiceActive || !audible) {
        if (this.spokenMs === 0) return actions;
        this.silentMs += dtMs;
        // Restore gain promptly, but keep counting speech across a short pause between words.
        if (this.phase === "ducking" && (!audible || this.silentMs >= duckReleaseMs)) {
          this.phase = "idle";
          actions.push({ type: "gain", value: 1 });
        }
        if (this.silentMs >= speechGapMs) this.clearEpisode();
        return actions;
      }

      this.spokenMs += dtMs;
      this.silentMs = 0;
      this.peakMicRms = Math.max(this.peakMicRms, input.micRms);
      this.peakSpeakerRms = Math.max(this.peakSpeakerRms, input.speakerRms);
      // Hangover bridges brief gaps in speech, but must not start a hold after the caller stopped.
      if (this.spokenMs >= this.config.holdMs && !input.voiceHangover) {
        this.enterHold(id, input.sample, actions);
      } else if (this.spokenMs >= this.config.duckMs) {
        if (this.phase === "idle") actions.push({ type: "gain", value: duckGain });
        this.phase = "ducking";
        this.targetId = id;
      }
      return actions;
    }

    // phase === "held"
    const heldId = this.targetId!;
    if (input.utteranceId === heldId && input.sample > this.heldSample) {
      this.heldSample = input.sample;
    }
    this.heldElapsedMs += dtMs;

    if (input.voiceActive) {
      this.spokenMs += dtMs;
      this.silentMs = 0;
      this.peakMicRms = Math.max(this.peakMicRms, input.micRms);
      if (this.spokenMs >= this.config.cutMs) {
        const cutSample = this.heldSample;
        this.lastCutId = heldId;
        this.clearEpisode();
        actions.push({ type: "playout.cancel", id: heldId });
        actions.push({ type: "send", event: { type: "barge", id: heldId, sample: cutSample } });
        actions.push({ type: "gain", value: 1 });
        actions.push({ type: "vad.cut" });
      }
      return actions;
    }

    if (this.voiceActiveSinceHold) {
      this.voiceDropAfterHoldMs = this.heldElapsedMs;
      this.voiceActiveSinceHold = false;
    }
    this.silentMs += dtMs;
    if (this.silentMs >= this.config.releaseMs) {
      const echoCorrelated =
        this.voiceDropAfterHoldMs !== null && this.voiceDropAfterHoldMs <= echoDropWindowMs;
      const peakMicRms = this.peakMicRms;
      const peakSpeakerRms = this.peakSpeakerRms;
      this.clearEpisode();
      actions.push({ type: "playout.release" });
      actions.push({ type: "send", event: { type: "release", id: heldId } });
      actions.push({ type: "gain", value: 1 });
      actions.push({ type: "vad.falseHold", echoCorrelated, peakMicRms, peakSpeakerRms });
    }
    return actions;
  }

  onServerCancel(id: number): BargeAction[] {
    const actions: BargeAction[] = [];
    if (this.targetId !== id) return actions;
    const wasHeld = this.phase === "held";
    this.lastCutId = id;
    this.clearEpisode();
    if (wasHeld) actions.push({ type: "playout.release" });
    actions.push({ type: "gain", value: 1 });
    return actions;
  }

  onServerRelease(id: number): BargeAction[] {
    const actions: BargeAction[] = [];
    if (this.targetId !== id) return actions;
    const wasHeld = this.phase === "held";
    this.clearEpisode();
    if (wasHeld) actions.push({ type: "playout.release" });
    actions.push({ type: "gain", value: 1 });
    return actions;
  }

  onUtteranceEnded(id: number): BargeAction[] {
    const actions: BargeAction[] = [];
    if (this.targetId !== id) return actions;
    const wasHeld = this.phase === "held";
    this.clearEpisode();
    if (wasHeld) actions.push({ type: "playout.release" });
    actions.push({ type: "gain", value: 1 });
    return actions;
  }

  onMute(muted: boolean): BargeAction[] {
    if (!muted) return [];
    const actions: BargeAction[] = [];
    if (this.phase === "held" && this.targetId !== null) {
      const heldId = this.targetId;
      this.clearEpisode();
      actions.push({ type: "playout.release" });
      actions.push({ type: "send", event: { type: "release", id: heldId } });
      actions.push({ type: "gain", value: 1 });
    } else if (this.phase === "ducking") {
      this.clearEpisode();
      actions.push({ type: "gain", value: 1 });
    } else {
      this.clearEpisode();
    }
    return actions;
  }

  private enterHold(utteranceId: number, sample: number, actions: BargeAction[]): void {
    this.phase = "held";
    this.targetId = utteranceId;
    this.heldSample = Math.max(0, Math.floor(sample));
    this.heldElapsedMs = 0;
    this.voiceActiveSinceHold = true;
    this.voiceDropAfterHoldMs = null;
    this.silentMs = 0;
    actions.push({ type: "playout.hold" });
    actions.push({ type: "send", event: { type: "hold", id: utteranceId, sample: this.heldSample } });
  }

  private clearEpisode(): void {
    this.phase = "idle";
    this.targetId = null;
    this.heldSample = 0;
    this.spokenMs = 0;
    this.silentMs = 0;
    this.heldElapsedMs = 0;
    this.voiceActiveSinceHold = false;
    this.voiceDropAfterHoldMs = null;
    this.peakMicRms = 0;
    this.peakSpeakerRms = 0;
  }
}
