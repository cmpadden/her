import { outputRate } from "../agent/lib/protocol.ts";

export type PlayoutEvent =
  | { type: "started"; id: number }
  | { type: "playhead"; id: number; sample: number }
  | { type: "drained"; id: number }
  | { type: "underrun"; id: number }
  | { type: "cut"; id: number; sample: number }
  | { type: "audible"; active: boolean; id: number | null; rms: number };

const inRate = outputRate; // 24 kHz
const minTargetMs = 40;
const initTargetMs = 150;
const startCapMs = 200;
const maxTargetMs = 420;
const startMaxWaitMs = 400;
const refillMaxWaitMs = 500;
const cancelFadeMs = 5;
const holdFadeMs = 10;
const underrunFadeMs = 5;
const resumeFadeMs = 5;
const playheadIntervalMs = 50;
const transitWindowMs = 1_800;
const jitterMarginMs = 60;
const jitterMult = 1.2;
const refillRatio = 0.85;
// Keep a little more than a normal Duplex gap in reserve once speech is underway.
const pauseTargetMs = 320;
const quietRefillMs = 40;
const quietRms = 0.03; // ~980 int16, well below a typical vowel
const lateFrameMs = 60;
const longGapMs = 150;
const gapReserveMs = 350;
const gapMaxWaitMs = 2_000;
// A stream delivering >300 ms more media than wall time elapsed is bursting ahead (Live 1).
const aheadThresholdMs = 300;
// Live 1 can deliver a short opening as a single packet or a 160 + 120 ms pair.
// Reserving 250 ms covers the observed 509 ms until the next packet, with margin.
const burstWaitMs = 250;
const shortOpeningMs = 280;

// 0.008 full-scale (~262 in int16) matches the speech/silence boundary on Duplex traces.
const silencePeak = 0.008;
const silenceWindowSamples = 240; // 10 ms at 24 kHz
const catchupLookaheadSamples = 720; // 30 ms at 24 kHz
// Rendered-audio audibility detection (~196 int16 RMS, well above <=33 RMS inter-segment silence).
const audibleRmsThreshold = 0.006;
const audibleHangoverMs = 200;
const audibleReportIntervalMs = 40;

// 24-tap Kaiser-windowed sinc polyphase filter (128 phases, 0.5 ms lookahead at 24 kHz).
// Rejects 24 kHz -> 44.1/48 kHz imaging by >68 dB while keeping passband flat to 9 kHz.
const sincHalfTaps = 12;
const sincTaps = sincHalfTaps * 2;
const sincPhases = 128;
const sincCutoff = 0.47;
const sincBeta = 6.8;

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k <= 25; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
    if (term < 1e-12) break;
  }
  return sum;
}

const sincTable = (() => {
  const table = new Float32Array((sincPhases + 1) * sincTaps);
  const i0Beta = besselI0(sincBeta);
  for (let p = 0; p <= sincPhases; p++) {
    const frac = p / sincPhases;
    const base = p * sincTaps;
    let sum = 0;
    for (let k = 0; k < sincTaps; k++) {
      const x = k - (sincHalfTaps - 1) - frac;
      const u = x / sincHalfTaps;
      const w = Math.abs(u) >= 1 ? 0 : besselI0(sincBeta * Math.sqrt(1 - u * u)) / i0Beta;
      const s = x === 0 ? 2 * sincCutoff : Math.sin(2 * Math.PI * sincCutoff * x) / (Math.PI * x);
      const v = s * w;
      table[base + k] = v;
      sum += v;
    }
    for (let k = 0; k < sincTaps; k++) table[base + k] /= sum;
  }
  return table;
})();

function sincFromArray(samples: Float32Array, pos: number, outRate: number): number {
  const i0 = Math.floor(pos);
  if (outRate === inRate) {
    return i0 >= 0 && i0 < samples.length ? samples[i0] : 0;
  }
  const frac = pos - i0;
  const pf = frac * sincPhases;
  const p0 = Math.floor(pf);
  const a = pf - p0;
  const b0 = p0 * sincTaps;
  const b1 = b0 + sincTaps;
  let acc = 0;
  const start = i0 - (sincHalfTaps - 1);
  for (let k = 0; k < sincTaps; k++) {
    const idx = start + k;
    if (idx < 0 || idx >= samples.length) continue;
    const w0 = sincTable[b0 + k];
    acc += samples[idx] * (w0 + (sincTable[b1 + k] - w0) * a);
  }
  return acc;
}

type Segment = {
  id: number;
  chunks: Int16Array[];
  chunkStarts: number[];
  headIdx: number;
  written: number;
  read: number;
  sealedTotal: number | null;
  started: boolean;
  buffering: boolean;
  bufferWaitMs: number;
  rebufferTargetSamples: number;
  refillUntilMs: number;
  refillTargetSamples: number;
  lastPushMs: number;
  canExtendQuiet: boolean;
  loudTailSamples: number;
  needFadeIn: boolean;
  fadeInDone: number;
  firstArrivalMs: number | null;
  aheadOfRealTime: boolean;
  transitWindow: { t: number; tr: number }[];
  lastReportedSample: number;
  lastReportMs: number;
  recentSilentSamples: number;
};

type CancelFade = {
  samples: Float32Array;
  pos: number;
  startGain: number;
  totalOut: number;
  doneOut: number;
};

type UnderrunFade = {
  startVal: number;
  totalOut: number;
  doneOut: number;
};

function msToSamples(ms: number): number {
  return Math.round((ms / 1000) * inRate);
}

function samplesToMs(samples: number): number {
  return (samples / inRate) * 1000;
}

export class PlayoutBuffer {
  private segments: Segment[] = [];
  private cancelled = new Set<number>();
  private highestId = 0;
  private pendingEvents: PlayoutEvent[] = [];

  private clockMs = 0;
  private jitterTargetMs = initTargetMs;

  private holdState: "playing" | "holding" | "held" | "releasing" = "playing";
  private holdGain = 1;
  private catchupAfterHold = false;

  private cancelFade: CancelFade | null = null;
  private underrunFade: UnderrunFade | null = null;
  private lastOut = 0;

  private audibleActive = false;
  private audibleId: number | null = null;
  private audibleRemainingMs = 0;
  private audibleRms = 0;
  private lastAudibleReportMs = -Infinity;

  get targetMs(): number {
    return this.jitterTargetMs;
  }

  get state() {
    const seg = this.segments[0];
    return {
      id: seg?.id ?? null,
      sample: seg ? Math.floor(seg.read) : 0,
      held: this.holdState === "held" || this.holdState === "holding",
      buffering: seg?.buffering ?? false,
      audible: this.audibleActive,
    };
  }

  drainEvents(): PlayoutEvent[] {
    if (this.pendingEvents.length === 0) return [];
    const out = this.pendingEvents;
    this.pendingEvents = [];
    return out;
  }

  push(id: number, startSample: number, pcm: Int16Array, nowMs?: number): PlayoutEvent[] {
    if (!Number.isInteger(id) || id < 1) return [];
    if (this.cancelled.has(id) || id < this.highestId) return [];

    if (id > this.highestId) {
      this.supersedeUnsealed(id);
      this.highestId = id;
    }

    let seg = this.segments.find((s) => s.id === id);
    if (!seg) {
      if (startSample !== 0) return [];
      seg = {
        id,
        chunks: [],
        chunkStarts: [],
        headIdx: 0,
        written: 0,
        read: 0,
        sealedTotal: null,
        started: false,
        buffering: true,
        bufferWaitMs: 0,
        rebufferTargetSamples: msToSamples(Math.min(this.jitterTargetMs, startCapMs)),
        refillUntilMs: 0,
        refillTargetSamples: 0,
        lastPushMs: this.clockMs,
        canExtendQuiet: false,
        loudTailSamples: 0,
        needFadeIn: false,
        fadeInDone: 0,
        firstArrivalMs: null,
        aheadOfRealTime: false,
        transitWindow: [],
        lastReportedSample: -1,
        lastReportMs: -Infinity,
        recentSilentSamples: silenceWindowSamples,
      };
      this.segments.push(seg);
      this.segments.sort((a, b) => a.id - b.id);
    } else {
      if (seg.sealedTotal !== null || startSample !== seg.written) return [];
    }

    if (pcm.length === 0) return this.drainEvents();

    seg.chunks.push(pcm);
    seg.chunkStarts.push(seg.written);
    seg.written += pcm.length;
    seg.lastPushMs = this.clockMs;

    const arrivalMs = nowMs ?? this.clockMs;
    this.updateJitter(seg, startSample, arrivalMs);

    // If a whole run of loud frames is already queued while we're still in a
    // pause, this may be the last place to bank a little time before a long word.
    if (
      !seg.aheadOfRealTime &&
      this.jitterTargetMs < initTargetMs &&
      seg.recentSilentSamples >= silenceWindowSamples
    ) {
      let energy = 0;
      for (let i = 0; i < pcm.length; i++) energy += pcm[i] * pcm[i];
      const loud = energy > pcm.length * (2 * quietRms * 32768) ** 2;
      seg.loudTailSamples = loud ? seg.loudTailSamples + pcm.length : 0;
    } else {
      seg.loudTailSamples = 0;
    }

    return this.drainEvents();
  }

  seal(id: number, samples: number): PlayoutEvent[] {
    if (!Number.isInteger(id) || id < 1) return [];
    if (this.cancelled.has(id) || !Number.isInteger(samples) || samples < 0) return [];

    if (id > this.highestId) {
      this.supersedeUnsealed(id);
      this.highestId = id;
    }

    const seg = this.segments.find((s) => s.id === id);
    if (!seg) {
      if (samples === 0 && id === this.highestId) {
        this.pendingEvents.push({ type: "drained", id });
      }
      return this.drainEvents();
    }
    if (seg.sealedTotal !== null) return this.drainEvents();

    seg.sealedTotal = Math.min(seg.written, samples);
    seg.refillUntilMs = 0;
    if (seg.buffering) seg.buffering = false;
    return this.drainEvents();
  }

  cancel(id: number): number | null {
    if (!Number.isInteger(id) || id < 1 || this.cancelled.has(id)) return null;
    this.cancelled.add(id);

    const idx = this.segments.findIndex((s) => s.id === id);
    if (idx === -1) return null;

    const [seg] = this.segments.splice(idx, 1);
    const cutSample = Math.min(seg.written, Math.floor(seg.read));

    if (idx === 0 && seg.started && !seg.buffering && this.holdState !== "held" && this.holdGain > 0) {
      const lookback = sincHalfTaps - 1;
      const fadeSamples24k = Math.ceil((inRate * cancelFadeMs) / 1000);
      const startInt = Math.floor(seg.read);
      const total = lookback + fadeSamples24k + sincHalfTaps;
      const tail = new Float32Array(total);
      for (let j = 0; j < total; j++) {
        const srcIdx = startInt - lookback + j;
        if (srcIdx >= 0 && srcIdx < seg.written) {
          tail[j] = this.sampleAt(seg, srcIdx);
        }
      }
      this.cancelFade = {
        samples: tail,
        pos: lookback + (seg.read - startInt),
        startGain: this.holdGain,
        totalOut: 0, // computed on next render() using device outRate
        doneOut: 0,
      };
    }

    this.pendingEvents.push({ type: "cut", id, sample: cutSample });
    return cutSample;
  }

  // Immediate flush for AudioContext suspension: drop all buffered segments without fade.
  cancelAll(): PlayoutEvent[] {
    for (const seg of this.segments) {
      if (this.cancelled.has(seg.id)) continue;
      this.cancelled.add(seg.id);
      this.pendingEvents.push({
        type: "cut",
        id: seg.id,
        sample: Math.min(seg.written, Math.floor(seg.read)),
      });
    }
    this.segments = [];
    this.cancelFade = null;
    this.underrunFade = null;
    this.holdState = "playing";
    this.holdGain = 1;
    this.catchupAfterHold = false;
    this.lastOut = 0;
    if (this.audibleActive) {
      this.audibleActive = false;
      this.audibleId = null;
      this.audibleRemainingMs = 0;
      this.audibleRms = 0;
      this.lastAudibleReportMs = this.clockMs;
      this.pendingEvents.push({ type: "audible", active: false, id: null, rms: 0 });
    }
    return this.drainEvents();
  }

  hold(): void {
    if (this.holdState === "held" || this.holdState === "holding") return;
    if (!this.isAudible()) {
      this.holdState = "held";
      this.holdGain = 0;
      return;
    }
    this.holdState = "holding";
  }

  release(): void {
    if (this.holdState === "playing" || this.holdState === "releasing") return;
    if (this.segments.length === 0) {
      this.holdState = "playing";
      this.holdGain = 1;
      this.catchupAfterHold = false;
      return;
    }
    this.holdState = "releasing";
    this.catchupAfterHold = true;
  }

  render(out: Float32Array, outRate: number): PlayoutEvent[] {
    out.fill(0);
    const events: PlayoutEvent[] = this.pendingEvents.length > 0 ? this.drainEvents() : [];
    const quantumMs = (out.length / outRate) * 1000;
    this.clockMs += quantumMs;

    const step = inRate / outRate;
    const holdStep = 1 / Math.max(1, Math.round((outRate * holdFadeMs) / 1000));
    const resumeFadeTotal = Math.max(1, Math.round((outRate * resumeFadeMs) / 1000));
    const openLookahead = outRate === inRate ? 0 : sincHalfTaps;

    let i = 0;

    if (this.cancelFade) {
      const fade = this.cancelFade;
      if (fade.totalOut === 0) {
        fade.totalOut = Math.max(1, Math.round((outRate * cancelFadeMs) / 1000));
      }
      while (i < out.length && fade.doneOut < fade.totalOut) {
        const ramp = 1 - fade.doneOut / fade.totalOut;
        const sample = sincFromArray(fade.samples, fade.pos, outRate);
        out[i] = sample * fade.startGain * ramp;
        this.lastOut = out[i];
        fade.pos += step;
        fade.doneOut++;
        i++;
      }
      if (fade.doneOut >= fade.totalOut) {
        this.cancelFade = null;
        this.lastOut = 0;
      }
    }

    if (this.underrunFade) {
      const fade = this.underrunFade;
      if (fade.totalOut === 0) {
        fade.totalOut = Math.max(1, Math.round((outRate * underrunFadeMs) / 1000));
      }
      while (i < out.length && fade.doneOut < fade.totalOut) {
        const ramp = 1 - fade.doneOut / fade.totalOut;
        out[i] = fade.startVal * ramp;
        this.lastOut = out[i];
        fade.doneOut++;
        i++;
      }
      if (fade.doneOut >= fade.totalOut) {
        this.underrunFade = null;
        this.lastOut = 0;
      }
    }

    if (this.holdState === "held") {
      this.lastOut = 0;
      this.updateAudible(out, quantumMs, events);
      return events;
    }

    if (this.holdState === "holding" && this.segments.length === 0) {
      this.holdState = "held";
      this.holdGain = 0;
      this.lastOut = 0;
      this.updateAudible(out, quantumMs, events);
      return events;
    }

    while (i < out.length && this.segments.length > 0) {
      const seg = this.segments[0];

      if (seg.buffering) {
        const bufferedSamples = seg.written - seg.read;
        const need = seg.started
          ? seg.rebufferTargetSamples
          : Math.min(msToSamples(this.jitterTargetMs), msToSamples(startCapMs));
        seg.bufferWaitMs += ((out.length - i) / outRate) * 1000;
        // A burst may be split across pushes (e.g. 160 + 120 ms). Its first
        // packet alone can meet the adaptive target before we see the rest.
        const firstMs = samplesToMs(seg.chunks[0]?.length ?? 0);
        const shortBurst =
          !seg.started &&
          bufferedSamples <= msToSamples(aheadThresholdMs) &&
          ((firstMs > initTargetMs && firstMs <= 160) || firstMs >= shortOpeningMs);
        const ready =
          seg.sealedTotal !== null ||
          (bufferedSamples >= need && (!shortBurst || seg.bufferWaitMs >= burstWaitMs)) ||
          (bufferedSamples > openLookahead && seg.bufferWaitMs >= startMaxWaitMs);
        if (!ready) {
          this.lastOut = 0;
          break;
        }
        seg.buffering = false;
        seg.bufferWaitMs = 0;
      }

      if (!seg.started) {
        seg.started = true;
        events.push({ type: "started", id: seg.id });
      }

      if (this.holdState !== "holding") {
        this.maybeCatchUpSilence(seg);
      }

      // Gently extend an existing silent pause while open so real-time slow clock drift
      // (Duplex ~5% slower than wall clock) refills the buffer without underrunning mid-word.
      if (seg.sealedTotal === null && !seg.aheadOfRealTime && this.holdState !== "holding") {
        const bufferedMs = samplesToMs(seg.written - seg.read);
        const target = Math.max(pauseTargetMs, this.jitterTargetMs + jitterMarginMs);
        const gap = this.clockMs - seg.lastPushMs;
        const delayed = gap > lateFrameMs;
        const longWord = seg.loudTailSamples >= msToSamples(200);
        const silenceTarget = longWord ? target : this.jitterTargetMs;
        if (seg.refillUntilMs > 0) {
          if (seg.written < seg.refillTargetSamples && this.clockMs < seg.refillUntilMs) {
            this.lastOut = 0;
            break;
          }
          seg.refillUntilMs = 0;
        } else if (
          bufferedMs < silenceTarget * refillRatio &&
          Math.abs(this.lastOut) < silencePeak &&
          seg.recentSilentSamples >= silenceWindowSamples &&
          this.isWindowSilent(seg, Math.floor(seg.read), silenceWindowSamples)
        ) {
          seg.refillTargetSamples = seg.read + msToSamples(silenceTarget);
          seg.refillUntilMs = this.clockMs + (longWord ? 80 : refillMaxWaitMs);
          seg.loudTailSamples = 0;
          this.lastOut = 0;
          break;
        } else if (
          seg.canExtendQuiet &&
          bufferedMs < (delayed ? gapReserveMs : target * refillRatio) &&
          Math.abs(this.lastOut) < quietRms &&
          this.isWindowQuiet(seg, gap > longGapMs ? quietRms * 2 : quietRms)
        ) {
          // A trough between words needn't be digital silence. Extend it just once,
          // normally by at most one packet. If delivery has stalled, stay here until
          // the next packet instead of spending our remaining audio mid-word.
          seg.refillTargetSamples = delayed ? seg.written + 1 : seg.read + msToSamples(target);
          seg.refillUntilMs = this.clockMs + (delayed ? gapMaxWaitMs : quietRefillMs);
          seg.canExtendQuiet = false;
          seg.needFadeIn = true;
          seg.fadeInDone = 0;
          this.fadeOutLast(out, i, outRate);
          break;
        }
      }

      let drained = false;
      let underran = false;
      let waiting = false;

      while (i < out.length) {
        if (this.holdState === "held") break;

        if (seg.sealedTotal !== null) {
          if (seg.read >= seg.sealedTotal || Math.floor(seg.read) >= seg.written) {
            drained = true;
            break;
          }
        } else if (Math.floor(seg.read) + openLookahead >= seg.written) {
          if (seg.aheadOfRealTime) waiting = true;
          else underran = true;
          break;
        }

        const i0 = Math.floor(seg.read);
        let sample = this.interpolateSeg(seg, seg.read, outRate);
        const s0 = this.sampleAt(seg, i0);

        if (Math.abs(s0) > quietRms * 2) seg.canExtendQuiet = true;
        if (Math.abs(s0) < silencePeak) {
          seg.recentSilentSamples = Math.min(seg.recentSilentSamples + step, inRate);
        } else {
          seg.recentSilentSamples = 0;
        }

        if (seg.needFadeIn) {
          const ramp = seg.fadeInDone / resumeFadeTotal;
          sample *= ramp;
          seg.fadeInDone++;
          if (seg.fadeInDone >= resumeFadeTotal) {
            seg.needFadeIn = false;
            seg.fadeInDone = 0;
          }
        }

        if (this.holdState === "holding") {
          sample *= this.holdGain;
          this.holdGain = Math.max(0, this.holdGain - holdStep);
          if (this.holdGain === 0) this.holdState = "held";
        } else if (this.holdState === "releasing") {
          this.holdGain = Math.min(1, this.holdGain + holdStep);
          sample *= this.holdGain;
          if (this.holdGain === 1) this.holdState = "playing";
        }

        out[i] = sample;
        this.lastOut = sample;
        seg.read += step;
        i++;

        if (seg.sealedTotal !== null && seg.read >= seg.sealedTotal) {
          drained = true;
          break;
        }
      }

      this.pruneChunks(seg);

      if (drained) {
        const finalSample = seg.sealedTotal!;
        if (seg.lastReportedSample < finalSample) {
          seg.lastReportedSample = finalSample;
          seg.lastReportMs = this.clockMs;
          events.push({ type: "playhead", id: seg.id, sample: finalSample });
        }
        events.push({ type: "drained", id: seg.id });
        this.segments.shift();
        if (this.holdState === "holding" && this.segments.length === 0) {
          this.holdState = "held";
          this.holdGain = 0;
        }
        continue;
      }

      const currentSample = Math.min(seg.sealedTotal ?? seg.written, Math.floor(seg.read));
      if (
        currentSample > seg.lastReportedSample &&
        (seg.lastReportMs === -Infinity || this.clockMs - seg.lastReportMs >= playheadIntervalMs)
      ) {
        seg.lastReportedSample = currentSample;
        seg.lastReportMs = this.clockMs;
        events.push({ type: "playhead", id: seg.id, sample: currentSample });
      }

      if (waiting) {
        // Running dry on a segment that burst ahead of real time (Live 1) means the
        // seal or a split continuation hasn't arrived yet, not network jitter. Wait
        // cleanly without reporting an underrun or inflating the jitter target.
        if (Math.abs(this.lastOut) > 1e-5) {
          seg.needFadeIn = true;
          seg.fadeInDone = 0;
          i = this.fadeOutLast(out, i, outRate);
        }
        break;
      }

      if (underran) {
        events.push({ type: "underrun", id: seg.id });
        this.jitterTargetMs = Math.min(
          maxTargetMs,
          Math.max(this.jitterTargetMs + 80, this.jitterTargetMs * 1.35),
        );
        seg.buffering = true;
        seg.bufferWaitMs = 0;
        seg.rebufferTargetSamples = msToSamples(this.jitterTargetMs);
        seg.needFadeIn = true;
        seg.fadeInDone = 0;
        i = this.fadeOutLast(out, i, outRate);
        break;
      }

      if (this.holdState === "held") {
        this.lastOut = 0;
        break;
      }
    }

    this.updateAudible(out, quantumMs, events);
    return events;
  }

  private updateAudible(out: Float32Array, quantumMs: number, events: PlayoutEvent[]): void {
    const prevActive = this.audibleActive;
    const prevId = this.audibleId;
    const seg = this.segments[0];
    const playingId =
      seg !== undefined && seg.started && !seg.buffering && this.holdState !== "held" && this.holdState !== "holding"
        ? seg.id
        : null;

    if (playingId === null) {
      this.audibleRemainingMs = 0;
      this.audibleId = null;
      this.audibleRms = 0;
      this.audibleActive = false;
    } else {
      let sum = 0;
      for (let k = 0; k < out.length; k++) sum += out[k] * out[k];
      const rms = out.length > 0 ? Math.sqrt(sum / out.length) : 0;
      if (rms >= audibleRmsThreshold) {
        this.audibleRemainingMs = audibleHangoverMs;
        this.audibleId = playingId;
        this.audibleRms = this.audibleActive ? this.audibleRms * 0.5 + rms * 0.5 : rms;
      } else {
        this.audibleRemainingMs = Math.max(0, this.audibleRemainingMs - quantumMs);
        this.audibleRms *= 0.8;
        if (this.audibleRemainingMs === 0) {
          this.audibleId = null;
          this.audibleRms = 0;
        }
      }
      this.audibleActive = this.audibleRemainingMs > 0 && this.audibleId !== null;
    }

    const changed = this.audibleActive !== prevActive || (this.audibleActive && this.audibleId !== prevId);
    const periodic =
      this.audibleActive && this.clockMs - this.lastAudibleReportMs >= audibleReportIntervalMs;
    if (changed || periodic) {
      this.lastAudibleReportMs = this.clockMs;
      events.push({
        type: "audible",
        active: this.audibleActive,
        id: this.audibleActive ? this.audibleId : null,
        rms: this.audibleActive ? this.audibleRms : 0,
      });
    }
  }

  private fadeOutLast(out: Float32Array, i: number, outRate: number): number {
    if (Math.abs(this.lastOut) <= 1e-5) return i;
    const totalOut = Math.max(1, Math.round((outRate * underrunFadeMs) / 1000));
    let doneOut = 0;
    const startVal = this.lastOut;
    while (i < out.length && doneOut < totalOut) {
      const ramp = 1 - doneOut / totalOut;
      out[i] = startVal * ramp;
      this.lastOut = out[i];
      doneOut++;
      i++;
    }
    if (doneOut < totalOut) {
      this.underrunFade = { startVal, totalOut, doneOut };
    } else {
      this.lastOut = 0;
    }
    return i;
  }

  private isAudible(): boolean {
    const seg = this.segments[0];
    return (
      (seg !== undefined && seg.started && !seg.buffering && this.holdGain > 0) ||
      this.cancelFade !== null ||
      this.underrunFade !== null
    );
  }

  private supersedeUnsealed(newId: number): void {
    for (const existing of [...this.segments]) {
      if (existing.id < newId && existing.sealedTotal === null) {
        this.cancel(existing.id);
      }
    }
  }

  private updateJitter(seg: Segment, startSample: number, arrivalMs: number): void {
    const startMs = samplesToMs(startSample);
    if (seg.firstArrivalMs === null) {
      seg.firstArrivalMs = arrivalMs;
    }
    const elapsedMs = arrivalMs - seg.firstArrivalMs;
    if (samplesToMs(seg.written) - elapsedMs > aheadThresholdMs) {
      seg.aheadOfRealTime = true;
    }

    const relTransit = elapsedMs - startMs;
    const win = seg.transitWindow;
    win.push({ t: arrivalMs, tr: relTransit });
    while (win.length > 0 && arrivalMs - win[0].t > transitWindowMs) {
      win.shift();
    }
    let minTr = Infinity;
    for (let j = 0; j < win.length; j++) {
      if (win[j].tr < minTr) minTr = win[j].tr;
    }

    const burstingAhead = seg.aheadOfRealTime || relTransit < -250;
    const spread = burstingAhead ? 0 : Math.max(0, relTransit - minTr);
    const desired = burstingAhead
      ? minTargetMs
      : Math.min(maxTargetMs, Math.max(minTargetMs, spread * jitterMult + jitterMarginMs));

    if (desired > this.jitterTargetMs) {
      this.jitterTargetMs = this.jitterTargetMs * 0.4 + desired * 0.6;
    } else {
      const decay = burstingAhead && samplesToMs(seg.written - seg.read) > 500 ? 0.75 : 0.992;
      this.jitterTargetMs = this.jitterTargetMs * decay + desired * (1 - decay);
    }
  }

  // Only catch up on real-time streams (Duplex); ahead-of-real-time audio (Live 1) must
  // keep every natural pause intact, including after a hold.
  private maybeCatchUpSilence(seg: Segment): void {
    if (seg.aheadOfRealTime) {
      this.catchupAfterHold = false;
      return;
    }
    const bufferedMs = samplesToMs(seg.written - seg.read);
    const triggerMs = this.catchupAfterHold
      ? this.jitterTargetMs + 350
      : Math.max(this.jitterTargetMs + 600, 1_800);
    const goalMs = this.jitterTargetMs + 150;

    if (bufferedMs <= goalMs) {
      this.catchupAfterHold = false;
      return;
    }
    if (bufferedMs <= triggerMs) return;
    if (seg.recentSilentSamples < silenceWindowSamples) return;

    const goalSamples = msToSamples(goalMs);
    while (
      seg.written - seg.read > goalSamples &&
      this.isWindowSilent(seg, Math.floor(seg.read), catchupLookaheadSamples)
    ) {
      seg.read += silenceWindowSamples;
      this.pruneChunks(seg);
    }
    if (samplesToMs(seg.written - seg.read) <= goalMs) {
      this.catchupAfterHold = false;
    }
  }

  private isWindowQuiet(seg: Segment, limit = quietRms): boolean {
    const start = Math.floor(seg.read);
    if (start + silenceWindowSamples > seg.written) return false;
    let sum = 0;
    for (let j = 0; j < silenceWindowSamples; j++) {
      const value = this.sampleAt(seg, start + j);
      sum += value * value;
      if (sum >= limit * limit * silenceWindowSamples) return false;
    }
    return true;
  }

  private isWindowSilent(seg: Segment, startIdx: number, count: number): boolean {
    if (startIdx < 0 || startIdx + count > seg.written) return false;
    for (let j = 0; j < count; j++) {
      if (Math.abs(this.sampleAt(seg, startIdx + j)) >= silencePeak) return false;
    }
    return true;
  }

  private interpolateSeg(seg: Segment, pos: number, outRate: number): number {
    const i0 = Math.floor(pos);
    if (outRate === inRate) return this.sampleAt(seg, i0);

    const frac = pos - i0;
    const pf = frac * sincPhases;
    const p0 = Math.floor(pf);
    const a = pf - p0;
    const b0 = p0 * sincTaps;
    const b1 = b0 + sincTaps;

    const startIdx = i0 - (sincHalfTaps - 1);
    let c = seg.headIdx;
    while (c < seg.chunks.length && seg.chunkStarts[c] + seg.chunks[c].length <= startIdx) {
      c++;
    }

    let acc = 0;
    for (let k = 0; k < sincTaps; k++) {
      const idx = startIdx + k;
      if (idx < 0 || idx >= seg.written) continue;
      while (c < seg.chunks.length && idx >= seg.chunkStarts[c] + seg.chunks[c].length) {
        c++;
      }
      if (c >= seg.chunks.length) break;
      const local = idx - seg.chunkStarts[c];
      if (local < 0) continue;
      const w0 = sincTable[b0 + k];
      acc += (seg.chunks[c][local] / 32768) * (w0 + (sincTable[b1 + k] - w0) * a);
    }
    return acc;
  }

  private sampleAt(seg: Segment, idx: number): number {
    if (idx < 0 || idx >= seg.written) return 0;
    for (let c = seg.headIdx; c < seg.chunks.length; c++) {
      const start = seg.chunkStarts[c];
      const chunk = seg.chunks[c];
      const local = idx - start;
      if (local >= 0 && local < chunk.length) {
        return chunk[local] / 32768;
      }
    }
    return 0;
  }

  private pruneChunks(seg: Segment): void {
    // Keep lookback samples needed by the sinc kernel across chunk boundaries.
    const keepFrom = Math.floor(seg.read) - (sincHalfTaps - 1);
    while (seg.headIdx < seg.chunks.length) {
      const end = seg.chunkStarts[seg.headIdx] + seg.chunks[seg.headIdx].length;
      if (keepFrom >= end) seg.headIdx++;
      else break;
    }
    if (seg.headIdx >= 32) {
      seg.chunks.splice(0, seg.headIdx);
      seg.chunkStarts.splice(0, seg.headIdx);
      seg.headIdx = 0;
    }
  }
}
