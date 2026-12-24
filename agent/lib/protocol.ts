export const modes = {
  duplex: { label: "Gemini Live Duplex 1", model: "google/gemini-live-duplex-1" },
  live: { label: "Gemini Live 1", model: "google/gemini-live-1" },
} as const;
export type Mode = keyof typeof modes;
export const voices = ["Aoede", "Charon", "Kore", "Puck"] as const;

export const protocolVersion = 2;

// Binary audio streams are mono PCM16LE: 16 kHz up, 24 kHz down.
export const inputRate = 16_000;
export const outputRate = 24_000;

export const frameAudio = 1;
export const frameMic = 2;
export const audioHeaderBytes = 12;
export const micHeaderBytes = 8;
export const micSamples = 320;
export const micPcmBytes = micSamples * 2;
export const micFrameBytes = micHeaderBytes + micPcmBytes;
export const micFlagVoice = 1;
// Shared PCM16LE RMS speech/silence threshold across client and server.
export const voicedRmsThreshold = 150;

const maxU32 = 0xffff_ffff;
const maxJsonBytes = 16_384;

export type Profile = "relay" | "front";
export type Author = "voice" | "agent";
export type Role = "ack" | "answer" | "aside";
export type BargeConfig = { duckMs: number; holdMs: number; cutMs: number; releaseMs: number };

export function defaultBargeConfig(profile: Profile): BargeConfig {
  return profile === "relay"
    ? { duckMs: 60, holdMs: 250, cutMs: 700, releaseMs: 1000 }
    : { duckMs: 60, holdMs: 500, cutMs: 2500, releaseMs: 1400 };
}

export type ServerEvent =
  | { type: "ready"; profile: Profile; barge: BargeConfig }
  | { type: "utterance.start"; id: number; turn: number; author: Author; role: Role; written?: true }
  | { type: "utterance.text"; id: number; at: number; text: string }
  | { type: "utterance.end"; id: number; samples: number; text?: string }
  | { type: "utterance.cancel"; id: number }
  | { type: "utterance.release"; id: number }
  | { type: "user.text"; id: number; text: string; final: boolean }
  | {
      type: "agent";
      id: string;
      state: "working" | "done" | "failed" | "cancelled";
      label?: string;
      source?: string;
    }
  | { type: "error"; message: string };

export type ClientEvent =
  | { type: "playhead"; id: number; sample: number; done?: true }
  | { type: "hold"; id: number; sample: number }
  | { type: "release"; id: number }
  | { type: "barge"; id: number; sample: number }
  | { type: "end" };

export type AudioFrame = {
  id: number;
  startSample: number;
  flags: number;
  pcm: Int16Array;
};

export type MicFrame = {
  seq: number;
  flags: number;
  voiceActive: boolean;
  pcm: Uint8Array;
};

function isU32(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= maxU32;
}

function isPositiveU32(value: unknown): value is number {
  return isU32(value) && value >= 1;
}

function toBytes(data: ArrayBuffer | Uint8Array): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

export function encodeAudioFrame(
  id: number,
  startSample: number,
  pcm: Uint8Array | Int16Array,
  flags = 0,
): Uint8Array<ArrayBuffer> {
  if (!isPositiveU32(id)) throw new RangeError(`Invalid utterance id: ${id}`);
  if (!isU32(startSample)) throw new RangeError(`Invalid startSample: ${startSample}`);
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xff) throw new RangeError(`Invalid flags: ${flags}`);
  const pcmBytes =
    pcm instanceof Int16Array ? new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength) : pcm;
  if (pcmBytes.byteLength % 2 !== 0) throw new RangeError("PCM16 byte length must be even");

  const out = new Uint8Array(audioHeaderBytes + pcmBytes.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, audioHeaderBytes);
  view.setUint8(0, frameAudio);
  view.setUint8(1, flags);
  view.setUint16(2, 0, true);
  view.setUint32(4, id, true);
  view.setUint32(8, startSample, true);
  out.set(pcmBytes, audioHeaderBytes);
  return out;
}

export function decodeAudioFrame(data: ArrayBuffer | Uint8Array): AudioFrame | null {
  const bytes = toBytes(data);
  const pcmByteLength = bytes.byteLength - audioHeaderBytes;
  if (pcmByteLength < 0 || pcmByteLength % 2 !== 0) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, audioHeaderBytes);
  if (view.getUint8(0) !== frameAudio) return null;
  const flags = view.getUint8(1);
  if (flags !== 0) return null;
  if (view.getUint16(2, true) !== 0) return null;
  const id = view.getUint32(4, true);
  if (id === 0) return null;
  const startSample = view.getUint32(8, true);

  const sampleCount = pcmByteLength / 2;
  const pcmOffset = bytes.byteOffset + audioHeaderBytes;
  let pcm: Int16Array;
  if (pcmOffset % 2 === 0) {
    pcm = new Int16Array(bytes.buffer, pcmOffset, sampleCount);
  } else {
    // Pooled Buffers can have an odd byteOffset; copy once to align for Int16Array.
    const aligned = new Uint8Array(pcmByteLength);
    aligned.set(bytes.subarray(audioHeaderBytes));
    pcm = new Int16Array(aligned.buffer);
  }
  return { id, startSample, flags, pcm };
}

export function encodeMicFrame(
  seq: number,
  pcm: ArrayBuffer | Uint8Array | Int16Array,
  flags = 0,
): Uint8Array<ArrayBuffer> {
  if (!isU32(seq)) throw new RangeError(`Invalid seq: ${seq}`);
  if (!Number.isInteger(flags) || (flags & ~micFlagVoice) !== 0) {
    throw new RangeError(`Invalid mic flags: ${flags}`);
  }
  const pcmBytes =
    pcm instanceof Uint8Array
      ? pcm
      : pcm instanceof Int16Array
        ? new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
        : new Uint8Array(pcm);
  if (pcmBytes.byteLength !== micPcmBytes) {
    throw new RangeError(`Expected ${micPcmBytes} PCM bytes, got ${pcmBytes.byteLength}`);
  }

  const out = new Uint8Array(micFrameBytes);
  const view = new DataView(out.buffer, out.byteOffset, micHeaderBytes);
  view.setUint8(0, frameMic);
  view.setUint8(1, flags);
  view.setUint16(2, 0, true);
  view.setUint32(4, seq, true);
  out.set(pcmBytes, micHeaderBytes);
  return out;
}

export function decodeMicFrame(data: ArrayBuffer | Uint8Array): MicFrame | null {
  const bytes = toBytes(data);
  if (bytes.byteLength !== micFrameBytes) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, micHeaderBytes);
  if (view.getUint8(0) !== frameMic) return null;
  const flags = view.getUint8(1);
  if ((flags & ~micFlagVoice) !== 0) return null;
  if (view.getUint16(2, true) !== 0) return null;
  const seq = view.getUint32(4, true);
  const pcm = bytes.subarray(micHeaderBytes, micFrameBytes);
  return { seq, flags, voiceActive: (flags & micFlagVoice) !== 0, pcm };
}

function validateClientEvent(value: unknown): ClientEvent | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  switch (obj.type) {
    case "playhead":
      if (!isPositiveU32(obj.id) || !isU32(obj.sample)) return null;
      if (obj.done !== undefined && obj.done !== true) return null;
      return obj.done === true
        ? { type: "playhead", id: obj.id, sample: obj.sample, done: true }
        : { type: "playhead", id: obj.id, sample: obj.sample };
    case "hold":
      if (!isPositiveU32(obj.id) || !isU32(obj.sample)) return null;
      return { type: "hold", id: obj.id, sample: obj.sample };
    case "release":
      if (!isPositiveU32(obj.id)) return null;
      return { type: "release", id: obj.id };
    case "barge":
      if (!isPositiveU32(obj.id) || !isU32(obj.sample)) return null;
      return { type: "barge", id: obj.id, sample: obj.sample };
    case "end":
      return { type: "end" };
    default:
      return null;
  }
}

export function parseClientEvent(raw: string): ClientEvent | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > maxJsonBytes) return null;
  try {
    return validateClientEvent(JSON.parse(raw));
  } catch {
    return null;
  }
}
