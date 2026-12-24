import type { Author, Role } from "./protocol.ts";

export type Cue = { at: number; text: string };
export type UtteranceState = "open" | "sealed" | "cancelled";

export type Utterance = {
  id: number;
  turn: number;
  author: Author;
  role: Role;
  written: boolean;
  state: UtteranceState;
  samples: number;
  voicedEnd: number;
  cues: Cue[];
  heard: number;
  finalText?: string;
};

export type OpenOptions = {
  id?: number;
  turn: number;
  author: Author;
  role: Role;
  written?: boolean;
};

const maxU32 = 0xffff_ffff;
// Conservative speaking rate (~3 words/s at 24 kHz) for spreading words of the
// last open cue before the next cue or utterance end arrives.
const openSamplesPerWord = 8_000;

function splitWordTokens(text: string): string[] {
  return text.match(/\s*\S+\s*/g) ?? (text.length > 0 ? [text] : []);
}

export function textAtSample(
  u: Utterance,
  sample: number,
  options?: { spreadWords?: boolean },
): string {
  if (u.written) {
    return u.finalText !== undefined ? u.finalText : u.cues.map((c) => c.text).join("");
  }
  if (sample <= 0) return "";
  if (u.state === "sealed" && u.samples > 0 && sample >= u.samples) {
    return u.finalText !== undefined ? u.finalText : u.cues.map((c) => c.text).join("");
  }

  const spread = options?.spreadWords === true;
  let out = "";

  for (let i = 0; i < u.cues.length; i++) {
    const cue = u.cues[i];
    if (cue.at > sample) break;

    if (!spread) {
      out += cue.text;
      continue;
    }

    const tokens = splitWordTokens(cue.text);
    if (tokens.length <= 1) {
      out += cue.text;
      continue;
    }

    const nextCue = u.cues[i + 1];
    const speechEnd = u.voicedEnd > cue.at ? u.voicedEnd : u.samples;
    let end: number;
    if (nextCue && nextCue.at > cue.at) {
      end = nextCue.at;
    } else if (u.state === "sealed" && speechEnd > cue.at) {
      end = speechEnd;
    } else {
      end = Math.max(speechEnd, cue.at + tokens.length * openSamplesPerWord);
    }

    let count: number;
    if (sample >= end || end <= cue.at) {
      count = tokens.length;
    } else {
      const frac = (sample - cue.at) / (end - cue.at);
      count = Math.min(tokens.length, Math.floor(frac * tokens.length) + 1);
    }

    for (let j = 0; j < count; j++) out += tokens[j];
  }
  return out;
}

export class Timeline {
  private utterances = new Map<number, Utterance>();
  private openUtteranceId: number | undefined;
  private newestUtteranceId = 0;
  private nextMintId = 1;

  get openId(): number | undefined {
    return this.openUtteranceId;
  }

  get newestId(): number {
    return this.newestUtteranceId;
  }

  get(id: number): Utterance | undefined {
    return this.utterances.get(id);
  }

  open(opts: OpenOptions): Utterance {
    if (this.openUtteranceId !== undefined) {
      throw new Error(`Utterance ${this.openUtteranceId} is already open`);
    }
    const id = opts.id ?? this.nextMintId;
    if (!Number.isInteger(id) || id < 1 || id > maxU32) {
      throw new RangeError(`Invalid utterance id: ${id}`);
    }
    if (id <= this.newestUtteranceId) {
      throw new Error(`Utterance id ${id} must exceed newest id ${this.newestUtteranceId}`);
    }
    if (!Number.isInteger(opts.turn) || opts.turn < 0 || opts.turn > maxU32) {
      throw new RangeError(`Invalid turn: ${opts.turn}`);
    }
    const u: Utterance = {
      id,
      turn: opts.turn,
      author: opts.author,
      role: opts.role,
      written: opts.written === true,
      state: "open",
      samples: 0,
      voicedEnd: 0,
      cues: [],
      heard: 0,
    };
    this.utterances.set(id, u);
    this.openUtteranceId = id;
    this.newestUtteranceId = id;
    this.nextMintId = id + 1;
    return u;
  }

  appendAudio(id: number, sampleCount: number, expectedStart?: number, voiced?: boolean): number | null {
    if (!Number.isInteger(sampleCount) || sampleCount < 0) return null;
    if (id !== this.openUtteranceId || id !== this.newestUtteranceId) return null;
    const u = this.utterances.get(id);
    if (!u || u.state !== "open" || u.written) return null;
    if (expectedStart !== undefined && expectedStart !== u.samples) return null;
    if (u.samples + sampleCount > maxU32) return null;
    const startSample = u.samples;
    u.samples += sampleCount;
    if (voiced) u.voicedEnd = u.samples;
    return startSample;
  }

  addCue(id: number, text: string, at?: number): Cue | null {
    if (text.length === 0) return null;
    if (id !== this.openUtteranceId || id !== this.newestUtteranceId) return null;
    const u = this.utterances.get(id);
    if (!u || u.state !== "open") return null;
    const cueAt = u.written ? (at ?? 0) : (at ?? u.samples);
    if (!Number.isInteger(cueAt) || cueAt < 0 || cueAt > maxU32) return null;
    if (u.written && cueAt !== 0) return null;
    const prev = u.cues.at(-1);
    if (prev && cueAt < prev.at) return null;
    const cue: Cue = { at: cueAt, text };
    u.cues.push(cue);
    return cue;
  }

  seal(id: number, samples?: number, finalText?: string): Utterance | null {
    if (id !== this.openUtteranceId) return null;
    const u = this.utterances.get(id);
    if (!u || u.state !== "open") return null;
    if (samples !== undefined) {
      if (!Number.isInteger(samples) || samples < 0 || samples > maxU32) return null;
      if (u.written && samples !== 0) return null;
      if (samples < u.samples) return null;
      u.samples = samples;
    }
    if (finalText !== undefined) u.finalText = finalText;
    u.state = "sealed";
    this.openUtteranceId = undefined;
    return u;
  }

  // Allowed on both open and sealed utterances (cancel while buffered audio still plays).
  cancel(id: number): Utterance | null {
    const u = this.utterances.get(id);
    if (!u || u.state === "cancelled") return null;
    u.state = "cancelled";
    if (this.openUtteranceId === id) this.openUtteranceId = undefined;
    return u;
  }

  ackHeard(id: number, sample: number): number | null {
    const u = this.utterances.get(id);
    if (!u || !Number.isFinite(sample)) return null;
    const clamped = Math.max(u.heard, Math.min(Math.floor(sample), u.samples));
    u.heard = clamped;
    return clamped;
  }

  textAtSample(id: number, sample: number, options?: { spreadWords?: boolean }): string {
    const u = this.utterances.get(id);
    if (!u) return "";
    return textAtSample(u, sample, options);
  }

  clear() {
    this.utterances.clear();
    this.openUtteranceId = undefined;
    this.newestUtteranceId = 0;
    this.nextMintId = 1;
  }
}
