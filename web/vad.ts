export type VadInput = {
  eveAudible: boolean;
  speakerRms: number; // normalized 0..1 RMS of rendered output
  muted?: boolean;
};

export type VadResult = {
  active: boolean;
  hangover: boolean;
  rms: number;
  threshold: number;
  silentFloor: number;
  audibleFloor: number;
  desensitize: number;
};

export type FalseHoldInfo = {
  echoCorrelated: boolean;
  peakMicRms: number;
  peakSpeakerRms: number;
};

const frameMs = 20;
const absMinTriggerSilent = 0.018;
const absMinTriggerAudible = 0.032;
const hangoverFrames = 3; // 60 ms bridges brief consonant stop-closures (e.g. "st-op", "Ac-tually")
const echoHangoverFrames = 8; // 160 ms covers speaker->air->mic acoustic path delay

const hpAlpha = 0.92; // 1-pole high-pass ~210 Hz at 16 kHz (removes DC, 50/60 Hz hum, rumble)
const minSilentFloor = 0.004;
const maxSilentFloor = 0.08;
const minAudibleFloor = 0.008;
const maxAudibleFloor = 0.12;
const minEchoCoupling = 0.08;
const maxEchoCoupling = 0.45;
const maxDesensitize = 2.0;
const falseHoldWindowMs = 20_000;
const stationaryCheckFrames = 100; // 2.0 s of flat-envelope tone before adapting out
const stationaryWindowFrames = 50; // 1.0 s RMS history for flatness check
const stationaryRatioLimit = 1.15;

export class VoiceDetector {
  private hpPrevOut = 0;
  private hpPrevIn = 0;

  private silentFloor = 0.006;
  private audibleFloor = 0.012;
  private echoCoupling = minEchoCoupling;
  private desensitize = 1.0;

  private active = false;
  private hangover = 0;
  private echoHangover = 0;
  private recentSpeakerRms: number[] = [];

  private activeFrames = 0;
  private recentActiveRms: number[] = [];

  private clockMs = 0;
  private falseHoldTimes: number[] = [];

  get state() {
    return {
      silentFloor: this.silentFloor,
      audibleFloor: this.audibleFloor,
      echoCoupling: this.echoCoupling,
      desensitize: this.desensitize,
    };
  }

  process(pcm: Int16Array, input: VadInput): VadResult {
    this.clockMs += frameMs;

    const spk = Math.max(0, Math.min(1, Number.isFinite(input.speakerRms) ? input.speakerRms : 0));
    this.recentSpeakerRms.push(input.eveAudible ? spk : 0);
    if (this.recentSpeakerRms.length > echoHangoverFrames) {
      this.recentSpeakerRms.shift();
    }

    if (input.eveAudible) {
      this.echoHangover = echoHangoverFrames;
    } else if (this.echoHangover > 0) {
      this.echoHangover--;
    }

    const inEchoWindow = input.eveAudible || this.echoHangover > 0;
    const peakSpeakerRms = this.peakRecentSpeaker();
    const threshold = this.computeThreshold(inEchoWindow, peakSpeakerRms);

    if (input.muted || pcm.length === 0) {
      this.active = false;
      this.hangover = 0;
      this.activeFrames = 0;
      this.recentActiveRms = [];
      return {
        active: false,
        hangover: false,
        rms: 0,
        threshold,
        silentFloor: this.silentFloor,
        audibleFloor: this.audibleFloor,
        desensitize: this.desensitize,
      };
    }

    const rms = this.computeHpRms(pcm);
    const holdThreshold = Math.max(absMinTriggerSilent * 0.7, threshold * 0.65);

    if (this.active) {
      if (rms >= holdThreshold) {
        this.hangover = hangoverFrames;
      } else if (this.hangover > 0) {
        this.hangover--;
      } else {
        this.active = false;
      }
    } else if (rms >= threshold) {
      this.active = true;
      this.hangover = hangoverFrames;
    }

    // Reject sustained flat-envelope stationary tones (e.g. hum, fan, constant oscillator)
    // by adapting the noise floor up to them once proven non-modulated.
    if (this.active) {
      this.activeFrames++;
      this.recentActiveRms.push(rms);
      if (this.recentActiveRms.length > stationaryWindowFrames) {
        this.recentActiveRms.shift();
      }
      if (this.activeFrames >= stationaryCheckFrames && this.isStationary()) {
        if (inEchoWindow) {
          this.audibleFloor = Math.min(maxAudibleFloor, Math.max(this.audibleFloor, rms * 0.5));
        } else {
          this.silentFloor = Math.min(maxSilentFloor, Math.max(this.silentFloor, rms * 0.5));
        }
        this.active = false;
        this.hangover = 0;
        this.activeFrames = 0;
        this.recentActiveRms = [];
      }
    } else {
      this.activeFrames = 0;
      this.recentActiveRms = [];
      this.adaptFloors(rms, inEchoWindow, peakSpeakerRms, input.eveAudible);
    }

    return {
      active: this.active,
      hangover: this.active && rms < holdThreshold,
      rms,
      threshold,
      silentFloor: this.silentFloor,
      audibleFloor: this.audibleFloor,
      desensitize: this.desensitize,
    };
  }

  recordFalseHold(info: FalseHoldInfo): void {
    const now = this.clockMs;
    this.falseHoldTimes = this.falseHoldTimes.filter((t) => now - t <= falseHoldWindowMs);
    this.falseHoldTimes.push(now);

    if (info.echoCorrelated) {
      // Voice vanished right after playout paused: strong residual echo signature.
      this.audibleFloor = clamp(
        Math.max(this.audibleFloor, info.peakMicRms * 0.65),
        Math.max(minAudibleFloor, this.silentFloor),
        maxAudibleFloor,
      );
      if (info.peakSpeakerRms > 0.02) {
        const implied = (info.peakMicRms * 1.4) / info.peakSpeakerRms;
        this.echoCoupling = clamp(Math.max(this.echoCoupling, implied), minEchoCoupling, maxEchoCoupling);
      }
      this.desensitize = Math.min(maxDesensitize, this.desensitize * 1.22);
      return;
    }

    // Do not desensitize on a single isolated backchannel ("mm-hmm"); only after repeated false holds.
    if (this.falseHoldTimes.length >= 2) {
      this.audibleFloor = clamp(
        Math.max(this.audibleFloor, info.peakMicRms * 0.35),
        Math.max(minAudibleFloor, this.silentFloor),
        maxAudibleFloor,
      );
      this.desensitize = Math.min(1.8, this.desensitize * 1.15);
    }
  }

  recordCut(): void {
    // A genuine cut succeeded; gradually relax excess desensitization without forgetting room echo.
    if (this.desensitize > 1.0) {
      this.desensitize = 1.0 + (this.desensitize - 1.0) * 0.7;
    }
  }

  private computeHpRms(pcm: Int16Array): number {
    let sum = 0;
    let prevOut = this.hpPrevOut;
    let prevIn = this.hpPrevIn;
    for (let i = 0; i < pcm.length; i++) {
      const x = pcm[i] / 32768;
      const y = hpAlpha * (prevOut + x - prevIn);
      prevIn = x;
      prevOut = y;
      sum += y * y;
    }
    this.hpPrevOut = prevOut;
    this.hpPrevIn = prevIn;
    return Math.sqrt(sum / pcm.length);
  }

  private peakRecentSpeaker(): number {
    let max = 0;
    for (let i = 0; i < this.recentSpeakerRms.length; i++) {
      if (this.recentSpeakerRms[i] > max) max = this.recentSpeakerRms[i];
    }
    return max;
  }

  private computeThreshold(inEchoWindow: boolean, peakSpeakerRms: number): number {
    if (!inEchoWindow) {
      return Math.max(absMinTriggerSilent, this.silentFloor * 3.0);
    }
    const base = Math.max(
      absMinTriggerAudible,
      this.audibleFloor * 2.0,
      this.silentFloor * 3.0,
      peakSpeakerRms * this.echoCoupling,
    );
    return base * this.desensitize;
  }

  private adaptFloors(rms: number, inEchoWindow: boolean, peakSpeakerRms: number, eveAudible: boolean): void {
    if (!inEchoWindow) {
      const rate = rms < this.silentFloor ? 0.1 : 0.015;
      this.silentFloor = clamp(this.silentFloor + (rms - this.silentFloor) * rate, minSilentFloor, maxSilentFloor);
      if (this.audibleFloor < this.silentFloor) {
        this.audibleFloor = this.silentFloor;
      }
      return;
    }

    // Separate adaptive floor for when eve is audible: rises quickly to track residual echo,
    // decays slowly so the room's echo profile persists across utterances.
    const rate = rms > this.audibleFloor ? 0.12 : 0.01;
    this.audibleFloor = clamp(
      this.audibleFloor + (rms - this.audibleFloor) * rate,
      Math.max(minAudibleFloor, this.silentFloor),
      maxAudibleFloor,
    );

    if (peakSpeakerRms > 0.02) {
      const obs = clamp((rms * 1.6) / peakSpeakerRms, minEchoCoupling, maxEchoCoupling);
      const couplingRate = obs > this.echoCoupling ? 0.1 : 0.002;
      this.echoCoupling = clamp(
        this.echoCoupling + (obs - this.echoCoupling) * couplingRate,
        minEchoCoupling,
        maxEchoCoupling,
      );
    }

    // Clean playback without false holds gradually relaxes desensitization back toward 1.0 (~90 s half-life).
    if (eveAudible && this.desensitize > 1.0) {
      this.desensitize = Math.max(1.0, this.desensitize * 0.99985);
    }
  }

  private isStationary(): boolean {
    if (this.recentActiveRms.length < stationaryWindowFrames) return false;
    let min = Infinity;
    let max = 0;
    for (let i = 0; i < this.recentActiveRms.length; i++) {
      const v = this.recentActiveRms[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return min > 0 && max / min < stationaryRatioLimit;
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
