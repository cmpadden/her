import type {
  Experimental_RealtimeClientEvent,
  Experimental_RealtimeServerEvent,
  Experimental_RealtimeSessionConfig,
} from "ai";
import { voicedRmsThreshold, type Mode, type Profile } from "./protocol.ts";
export { voicedRmsThreshold };

export type UpstreamEvent =
  | { type: "ready" }
  | { type: "user.speech"; phase: "start" | "end" }
  | { type: "user.text"; item: string; text: string; final: boolean }
  | { type: "speech.start"; segment: number }
  | { type: "speech.audio"; segment: number; pcm: Uint8Array; voiced: boolean }
  | { type: "speech.text"; segment: number; text: string }
  | { type: "speech.end"; segment: number; reason: "done"; transcript?: string }
  | { type: "speech.end"; segment: number; reason: "interrupted"; audioGapMs: number }
  | { type: "tool.call"; callId: string; name: string; arguments: string }
  | { type: "error" };

export type UpstreamCapabilities = {
  readonly profile: Profile;
  readonly canInject: boolean;
};

export type UpstreamSessionConfig = Omit<Experimental_RealtimeSessionConfig, "tools"> & {
  tools?: readonly unknown[];
};

export type UpstreamCommands = {
  sessionUpdate(config: UpstreamSessionConfig): Experimental_RealtimeClientEvent;
  audio(pcm: Uint8Array): Experimental_RealtimeClientEvent;
  toolResult(callId: string, name: string, result: unknown): Experimental_RealtimeClientEvent;
  inject?: (text: string) => Experimental_RealtimeClientEvent[];
};

export type UpstreamAdapter = {
  readonly mode: Mode;
  readonly capabilities: UpstreamCapabilities;
  readonly commands: UpstreamCommands;
  push(event: Experimental_RealtimeServerEvent, now: number): UpstreamEvent[];
  flush(now: number): UpstreamEvent[];
  nextDeadline(): number | null;
};

export type LiveAdapterOptions = {
  // Live 1 can split one spoken reply across two upstream responses a few ms apart.
  // Deferring only speech.end (never audio) merges split pieces into one segment.
  splitWindowMs?: number;
};

export type DuplexAdapterOptions = {
  // Measured across 89 Duplex segments: inter-segment silence max RMS is 33;
  // normal ends already have 720-1600 ms quiet before audio-transcript-done;
  // mid-word yields have a 160-200 ms voiced vocoder tail after audio-transcript-done.
  voicedRms?: number;
  quietRms?: number;
  trailingQuietSamples?: number;
  maxDrainSamples?: number;
};

// Live 1 paces audio-done / response-done to the real-time end of playback, whereas
// a split reply continues within a few ms (7 ms measured). 50 ms gives ~7x headroom
// for split coalescing without needlessly delaying end-of-utterance sealing.
const defaultLiveSplitWindowMs = 50;
const defaultDuplexVoicedRms = 300;
const defaultDuplexQuietRms = voicedRmsThreshold;
const defaultDuplexTrailingQuietSamples = 2_880; // 120 ms at 24 kHz
const defaultDuplexMaxDrainSamples = 14_400; // 600 ms at 24 kHz

export function pcm16Rms(bytes: Uint8Array): number {
  const count = bytes.byteLength >> 1;
  if (count === 0) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
  let sum = 0;
  for (let i = 0; i < count; i++) {
    const v = view.getInt16(i * 2, true);
    sum += v * v;
  }
  return Math.sqrt(sum / count);
}

function decodePcm16(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const raw = Buffer.from(base64, "base64");
  const usable = raw.byteLength & ~1;
  return usable === raw.byteLength ? raw : raw.subarray(0, usable);
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function baseCommands(): Omit<UpstreamCommands, "inject"> {
  return {
    sessionUpdate(config) {
      return {
        type: "session-update",
        config: config as Experimental_RealtimeSessionConfig,
      };
    },
    audio(pcm) {
      return {
        type: "input-audio-append",
        audio: encodeBase64(pcm),
      };
    },
    toolResult(callId, name, result) {
      return {
        type: "conversation-item-create",
        item: {
          type: "function-call-output",
          callId,
          name,
          output: typeof result === "string" ? result : JSON.stringify(result),
        },
      };
    },
  };
}

function joinTranscript(prev: string | undefined, next: string): string {
  if (!prev) return next;
  if (/\s$/.test(prev) || /^\s/.test(next)) return prev + next;
  return `${prev} ${next}`;
}

export function createLiveAdapter(options?: LiveAdapterOptions): UpstreamAdapter {
  const splitWindowMs = options?.splitWindowMs ?? defaultLiveSplitWindowMs;
  const capabilities: UpstreamCapabilities = { profile: "relay", canInject: true };
  const commands: UpstreamCommands = {
    ...baseCommands(),
    inject(text) {
      return [
        {
          type: "conversation-item-create",
          item: { type: "text-message", role: "user", text },
        },
        { type: "response-create" },
      ];
    },
  };

  let nextSegment = 1;
  let openSegment: number | undefined;
  let lastAudioAt = 0;
  let pendingText = "";
  let pendingEnd: { at: number; transcript?: string } | undefined;
  let accumulatedTranscript: string | undefined;
  let userSpeaking = false;
  const finalizedInputs = new Set<string>();

  function closeOpen(out: UpstreamEvent[], interruptedAt?: number) {
    if (openSegment === undefined) return;
    const segment = openSegment;
    const transcript = pendingEnd?.transcript ?? accumulatedTranscript;
    openSegment = undefined;
    pendingEnd = undefined;
    accumulatedTranscript = undefined;
    if (interruptedAt !== undefined) {
      out.push({ type: "speech.end", segment, reason: "interrupted", audioGapMs: interruptedAt - lastAudioAt });
    } else {
      out.push({ type: "speech.end", segment, reason: "done", ...(transcript ? { transcript } : {}) });
    }
  }

  function flushPending(out: UpstreamEvent[], now: number, force = false) {
    if (!pendingEnd) return;
    if (force || now >= pendingEnd.at + splitWindowMs) {
      closeOpen(out);
    }
  }

  return {
    mode: "live",
    capabilities,
    commands,

    nextDeadline() {
      return pendingEnd ? pendingEnd.at + splitWindowMs : null;
    },

    flush(now) {
      const out: UpstreamEvent[] = [];
      flushPending(out, now);
      return out;
    },

    push(event, now) {
      const out: UpstreamEvent[] = [];
      flushPending(out, now);

      switch (event.type) {
        case "session-created":
          out.push({ type: "ready" });
          return out;

        case "error":
          pendingText = "";
          closeOpen(out);
          out.push({ type: "error" });
          return out;

        case "custom": {
          if (event.rawType !== "voiceActivity") return out;
          const raw = event.raw as { voiceActivity?: { type?: string } } | undefined;
          const kind = raw?.voiceActivity?.type;
          if (kind === "ACTIVITY_START") {
            flushPending(out, now, true);
            if (!userSpeaking) {
              userSpeaking = true;
              out.push({ type: "user.speech", phase: "start" });
            }
          } else if (kind === "ACTIVITY_END") {
            if (userSpeaking) {
              userSpeaking = false;
              out.push({ type: "user.speech", phase: "end" });
            }
          }
          return out;
        }

        case "input-transcription-completed": {
          flushPending(out, now, true);
          const text = event.transcript.trim();
          if (text && !finalizedInputs.has(event.itemId)) {
            finalizedInputs.add(event.itemId);
            out.push({ type: "user.text", item: event.itemId, text, final: true });
          }
          return out;
        }

        case "function-call-arguments-done":
          flushPending(out, now, true);
          out.push({
            type: "tool.call",
            callId: event.callId,
            name: event.name,
            arguments: event.arguments,
          });
          return out;

        case "speech-started":
          pendingText = "";
          if (pendingEnd) {
            flushPending(out, now, true);
          } else if (openSegment !== undefined) {
            closeOpen(out, now);
          }
          return out;

        case "audio-transcript-delta":
          // Live 1 can stamp the first delta of a response with the previous response/item ID.
          // Ignore upstream IDs and attach text to our open segment (or buffer until audio arrives).
          if (!event.delta) return out;
          if (openSegment !== undefined) {
            pendingEnd = undefined;
            out.push({ type: "speech.text", segment: openSegment, text: event.delta });
          } else {
            pendingText += event.delta;
          }
          return out;

        case "audio-delta":
        case "audio-chunk": {
          const pcm = decodePcm16(event.delta);
          // Skip zero-length deltas and Live 1's 2-byte zero-sample response-start stub.
          if (pcm.byteLength === 0) return out;
          if (pcm.byteLength === 2 && pcm[0] === 0 && pcm[1] === 0) return out;
          lastAudioAt = now;
          if (openSegment === undefined) {
            openSegment = nextSegment++;
            out.push({ type: "speech.start", segment: openSegment });
            if (pendingText) {
              out.push({ type: "speech.text", segment: openSegment, text: pendingText });
              pendingText = "";
            }
          } else if (pendingEnd) {
            pendingEnd = undefined;
          }
          out.push({
            type: "speech.audio",
            segment: openSegment,
            pcm,
            voiced: pcm16Rms(pcm) >= voicedRmsThreshold,
          });
          return out;
        }

        case "audio-transcript-done":
          if (openSegment !== undefined && event.transcript?.trim()) {
            accumulatedTranscript = joinTranscript(accumulatedTranscript, event.transcript);
            if (pendingEnd) pendingEnd.transcript = accumulatedTranscript;
          }
          return out;

        case "audio-done":
        case "response-done":
          if (openSegment === undefined) {
            if (event.type === "response-done") pendingText = "";
            return out;
          }
          if (!pendingEnd) {
            pendingEnd = { at: now, transcript: accumulatedTranscript };
          } else if (accumulatedTranscript) {
            pendingEnd.transcript = accumulatedTranscript;
          }
          return out;

        default:
          return out;
      }
    },
  };
}

export function createDuplexAdapter(options?: DuplexAdapterOptions): UpstreamAdapter {
  const voicedRms = options?.voicedRms ?? defaultDuplexVoicedRms;
  const quietRms = options?.quietRms ?? defaultDuplexQuietRms;
  const trailingQuietSamples = options?.trailingQuietSamples ?? defaultDuplexTrailingQuietSamples;
  const maxDrainSamples = options?.maxDrainSamples ?? defaultDuplexMaxDrainSamples;

  const capabilities: UpstreamCapabilities = { profile: "front", canInject: false };
  const commands: UpstreamCommands = baseCommands();

  let nextSegment = 1;
  let openSegment: number | undefined;
  let openTranscriptId: string | undefined;
  let quietSamples = 0;
  let draining: { transcript?: string; samples: number } | undefined;
  let userSpeaking = false;
  let activeUserTranscriptId: string | undefined;
  const userLastText = new Map<string, string>();
  const finalizedInputs = new Set<string>();

  function openNewSegment(out: UpstreamEvent[], transcriptId?: string) {
    openSegment = nextSegment++;
    openTranscriptId = transcriptId;
    quietSamples = 0;
    draining = undefined;
    out.push({ type: "speech.start", segment: openSegment });
  }

  function closeOpen(out: UpstreamEvent[], transcript?: string) {
    if (openSegment === undefined) return;
    const segment = openSegment;
    openSegment = undefined;
    openTranscriptId = undefined;
    quietSamples = 0;
    draining = undefined;
    const text = transcript?.trim() ? transcript : undefined;
    out.push(
      text !== undefined
        ? { type: "speech.end", segment, reason: "done", transcript: text }
        : { type: "speech.end", segment, reason: "done" },
    );
  }

  return {
    mode: "duplex",
    capabilities,
    commands,

    nextDeadline() {
      return null;
    },

    flush() {
      return [];
    },

    push(event) {
      const out: UpstreamEvent[] = [];

      switch (event.type) {
        case "session-created":
          out.push({ type: "ready" });
          return out;

        case "error":
          closeOpen(out, draining?.transcript);
          out.push({ type: "error" });
          return out;

        case "custom": {
          if (event.rawType !== "output.transcript.start") return out;
          const raw = event.raw as { source?: string; transcript_id?: string } | undefined;
          if (raw?.source === "user") {
            if (userSpeaking) out.push({ type: "user.speech", phase: "end" });
            userSpeaking = true;
            activeUserTranscriptId = raw.transcript_id;
            out.push({ type: "user.speech", phase: "start" });
          } else if (raw?.source === "model") {
            if (openSegment !== undefined) closeOpen(out, draining?.transcript);
            openNewSegment(out, raw.transcript_id);
          }
          return out;
        }

        case "input-transcription-completed": {
          const raw = event.raw as { event_type?: string; transcript_id?: string } | undefined;
          const isFinal = raw?.event_type === "output.transcript.stop";
          const text = event.transcript.trim();
          if (!finalizedInputs.has(event.itemId)) {
            if (isFinal) {
              finalizedInputs.add(event.itemId);
              const finalText = text || userLastText.get(event.itemId) || "";
              if (finalText) {
                userLastText.set(event.itemId, finalText);
                out.push({ type: "user.text", item: event.itemId, text: finalText, final: true });
              }
            } else if (text && userLastText.get(event.itemId) !== text) {
              userLastText.set(event.itemId, text);
              out.push({ type: "user.text", item: event.itemId, text, final: false });
            }
          }
          if (
            isFinal &&
            userSpeaking &&
            (!activeUserTranscriptId || !raw?.transcript_id || raw.transcript_id === activeUserTranscriptId)
          ) {
            userSpeaking = false;
            activeUserTranscriptId = undefined;
            out.push({ type: "user.speech", phase: "end" });
          }
          return out;
        }

        case "function-call-arguments-done":
          out.push({
            type: "tool.call",
            callId: event.callId,
            name: event.name,
            arguments: event.arguments,
          });
          return out;

        case "audio-transcript-delta": {
          if (!event.delta) return out;
          const tid = (event.raw as { transcript_id?: string } | undefined)?.transcript_id;
          if (openSegment === undefined) {
            openNewSegment(out, tid);
          } else if (draining && tid && openTranscriptId && tid !== openTranscriptId) {
            closeOpen(out, draining.transcript);
            openNewSegment(out, tid);
          }
          out.push({ type: "speech.text", segment: openSegment!, text: event.delta });
          return out;
        }

        case "audio-transcript-done": {
          if (openSegment === undefined) return out;
          const tid = (event.raw as { transcript_id?: string } | undefined)?.transcript_id;
          if (tid && openTranscriptId && tid !== openTranscriptId) return out;
          const transcript = event.transcript?.trim() ? event.transcript : undefined;
          // On normal completion Duplex has already been silent for 720-1600 ms, so seal immediately.
          // Only drain when voiced audio was still active within the last 120 ms (mid-word yield).
          if (quietSamples >= trailingQuietSamples) {
            closeOpen(out, transcript);
          } else {
            draining = { transcript, samples: 0 };
          }
          return out;
        }

        case "audio-chunk":
        case "audio-delta": {
          const pcm = decodePcm16(event.delta);
          if (pcm.byteLength === 0) return out;
          const samples = pcm.byteLength >> 1;
          const rms = pcm16Rms(pcm);
          if (openSegment === undefined) {
            if (rms < voicedRms) return out;
            openNewSegment(out);
          }
          if (rms < quietRms) quietSamples += samples;
          else quietSamples = 0;

          const voiced = rms >= voicedRmsThreshold;
          if (draining) {
            draining.samples += samples;
            if (quietSamples >= trailingQuietSamples) {
              closeOpen(out, draining.transcript);
              return out;
            }
            out.push({ type: "speech.audio", segment: openSegment!, pcm, voiced });
            if (draining.samples >= maxDrainSamples) {
              closeOpen(out, draining.transcript);
            }
            return out;
          }
          out.push({ type: "speech.audio", segment: openSegment!, pcm, voiced });
          return out;
        }

        case "response-done":
          if (openSegment !== undefined && draining) {
            closeOpen(out, draining.transcript);
          }
          return out;

        default:
          return out;
      }
    },
  };
}

export function createUpstreamAdapter(mode: Mode): UpstreamAdapter {
  return mode === "live" ? createLiveAdapter() : createDuplexAdapter();
}
