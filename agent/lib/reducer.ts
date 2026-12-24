import { z } from "zod";
import { sendToolName } from "./conversation.ts";
import {
  defaultBargeConfig,
  outputRate,
  type Author,
  type ClientEvent,
  type Profile,
  type Role,
  type ServerEvent,
} from "./protocol.ts";
import type { Direction } from "./steering.ts";
import { textAtSample, type Utterance } from "./timeline.ts";
import type { UpstreamEvent } from "./upstream.ts";

const maxU32 = 0xffff_ffff;
const sendArgsSchema = z.object({ message: z.string().trim().min(1).max(4000) });

const maxRequests = 80;
const agentTimeoutMs = 45_000;
const relayCheckDelayMs = 250;
const forwardTimeoutMs = 1_200;
const overlapDebounceMs = 850;
const overlapNoClassifierMs = 2_600;
const overlapSpeechMaxMs = 15_000;
const overlapSpeechEndMs = 400;
const overlapTimeoutMs = 1_500;
const relayGraceMs = 1_800;
const floorWaitMinMs = 1_500;
const floorWaitMaxMs = 10_000;
// Live 1 fixtures: at most 436 ms between chunks, then 1045–1278 ms until the real-time end.
const resumeMaxAudioGapMs = 500;
const resumeNoTranscriptMs = 1_200;
const resumeMaxWaitMs = 6_000;
const resumeInjectTimeoutMs = 3_000;
const resumeSuppressMs = 1_200;
const injectRaceMs = 250;

const messageMatchThreshold = 0.8;

// Language-agnostic character-bigram Dice coefficient on NFKC-lowercased alphanumerics.
export function bigramDice(a: string, b: string): number {
  const ca = a.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const cb = b.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  if (!ca || !cb) return 0;
  if (ca === cb) return 1;
  if (ca.length < 2 || cb.length < 2) return 0;

  const counts = new Map<string, number>();
  for (let i = 0; i < ca.length - 1; i++) {
    const g = ca.slice(i, i + 2);
    counts.set(g, (counts.get(g) ?? 0) + 1);
  }
  let shared = 0;
  for (let i = 0; i < cb.length - 1; i++) {
    const g = cb.slice(i, i + 2);
    const n = counts.get(g) ?? 0;
    if (n > 0) {
      shared++;
      counts.set(g, n - 1);
    }
  }
  return (2 * shared) / (ca.length - 1 + (cb.length - 1));
}

export function messagesMatch(a: string, b: string): boolean {
  return bigramDice(a, b) >= messageMatchThreshold;
}

export type Floor = "idle" | "user" | "thinking" | "assistant" | "overlap";

export type TurnPhase =
  | "hearing"
  | "routing"
  | "working"
  | "answering"
  | "done"
  | "superseded"
  | "cancelled";

export type AnswerSlot = "empty" | "ready" | "spoken" | "written" | "dropped";

export type AnswerDelivery =
  | { readonly kind: "spoken"; readonly utteranceId: number; readonly sample: number }
  | { readonly kind: "next"; readonly afterUtteranceId: number }
  | { readonly kind: "written"; readonly utteranceId: number };

export type ToolCall = {
  readonly callId: string;
  readonly name: string;
  readonly arguments: string;
};

export type ToolResult =
  | { readonly answer: string; readonly updatedFor?: string }
  | { readonly cancelled: true }
  | { readonly error: string }
  | { readonly delivered: "written"; readonly instruction: string };

export type AgentReply =
  | { readonly kind: "answer"; readonly answer: string; readonly source?: string; readonly question?: boolean }
  | { readonly kind: "blocked" }
  | { readonly kind: "error" };

export type ReadyAnswer = {
  readonly displayId: string;
  readonly result: ToolResult;
  readonly source?: string;
};

export type Turn = {
  readonly id: number;
  readonly item?: string;
  readonly text: string;
  readonly final: boolean;
  readonly phase: TurnPhase;
  readonly answerSlot: AnswerSlot;
  readonly handled: boolean;
  readonly redirected: boolean;
  readonly ready?: ReadyAnswer;
  readonly delivery?: AnswerDelivery;
};

export type TimerId =
  | "earlyCheck"
  | "forwardTimeout"
  | "overlap"
  | "overlapTimeout"
  | "relayGrace"
  | "floorWait"
  | "agentTimeout"
  | "resumeTimeout"
  | "injectRace";

export type ReducerEvent =
  | { readonly type: "upstream"; readonly event: UpstreamEvent }
  | { readonly type: "client"; readonly event: ClientEvent }
  | { readonly type: "agent.progress"; readonly requestId: string; readonly label: string }
  | { readonly type: "agent.result"; readonly requestId: string; readonly reply: AgentReply }
  | { readonly type: "classify.forward.result"; readonly token: number; readonly forward: boolean }
  | { readonly type: "classify.overlap.result"; readonly token: number; readonly direction: Direction | undefined }
  | { readonly type: "timer"; readonly id: TimerId; readonly token: number | string }
  | { readonly type: "session.close" };

export type ReducerEffect =
  | { readonly type: "client.event"; readonly event: ServerEvent }
  | { readonly type: "client.audio"; readonly id: number; readonly startSample: number; readonly pcm: Uint8Array }
  | { readonly type: "upstream.toolResult"; readonly callId: string; readonly name: string; readonly result: ToolResult }
  | { readonly type: "upstream.inject"; readonly text: string }
  | { readonly type: "upstream.close" }
  | {
      readonly type: "agent.start";
      readonly requestId: string;
      readonly message: string;
      readonly idempotencyKey: string;
      readonly answeringQuestion: boolean;
    }
  | { readonly type: "agent.abort"; readonly requestId: string }
  | { readonly type: "agent.cancelSession" }
  | { readonly type: "agent.endSession" }
  | { readonly type: "classify.forward"; readonly token: number; readonly speech: string; readonly agentAskedQuestion: boolean }
  | { readonly type: "classify.overlap"; readonly token: number; readonly request: string; readonly speech: string }
  | { readonly type: "classify.abort"; readonly kind: "forward" | "overlap" }
  | { readonly type: "timer.set"; readonly id: TimerId; readonly ms: number; readonly token: number | string }
  | { readonly type: "timer.clear"; readonly id: TimerId }
  | { readonly type: "mark"; readonly stage: string }
  | { readonly type: "call.fail"; readonly message: string };

export type ReducerConfig = {
  readonly profile: Profile;
  readonly hasForwardClassifier?: boolean;
  readonly hasOverlapClassifier?: boolean;
};

type ResolvedConfig = Required<ReducerConfig>;

type ActiveRequest = {
  readonly requestId: string;
  readonly displayId: string;
  readonly turnId: number;
  readonly call?: ToolCall;
  readonly message: string;
  readonly item?: string;
  readonly updatedFor?: string;
  readonly pending?: { readonly result: ToolResult; readonly source?: string };
};

type EarlyCheck = {
  readonly token: number;
  readonly turnId: number;
  readonly text: string;
  readonly phase: "waiting" | "classifying";
};

type OverlapHold =
  | { readonly kind: "speech"; readonly token: number }
  | {
      readonly kind: "text";
      readonly token: number;
      readonly turnId: number;
      readonly words: string;
      readonly phase: "debouncing" | "classifying";
    };

type PendingWritten = {
  readonly turnId: number;
  readonly displayId: string;
  readonly text: string;
  readonly source?: string;
  readonly floorWaitToken?: number;
};

type ClientHold = {
  readonly utteranceId: number;
  readonly sample: number;
};

type LiveResume = {
  readonly utteranceId: number;
  readonly turnId: number;
  readonly token: number;
  readonly fencedSegment?: number;
} & (
  | { readonly phase: "waiting"; readonly canContinue: boolean; readonly userSpeechEnded: boolean }
  | { readonly phase: "classifying"; readonly canContinue: boolean; readonly textTurnId: number; readonly text: string }
  | { readonly phase: "injecting" }
  | { readonly phase: "suppressing" }
);

type InjectingResume = {
  readonly turnId: number;
  readonly utteranceId: number;
  readonly token: number;
};

export type ReducerState = {
  readonly config: ResolvedConfig;
  readonly ready: boolean;
  readonly ending: boolean;
  readonly closed: boolean;
  readonly floor: Floor;
  readonly userSpeaking: boolean;

  readonly utterances: ReadonlyMap<number, Utterance>;
  readonly openUtteranceId?: number;
  readonly newestUtteranceId: number;
  readonly nextUtteranceId: number;
  readonly activeSegment?: { readonly segment: number; readonly utteranceId: number };
  readonly fencedSegment?: number;
  readonly answeringTurnId?: number;
  readonly awaitingSpeechAfterResponse: boolean;
  readonly clientHold?: ClientHold;
  readonly liveResume?: LiveResume;
  readonly injectingResume?: InjectingResume;
  readonly interruptedTurnId?: number;

  readonly turns: ReadonlyMap<number, Turn>;
  readonly turnByItem: ReadonlyMap<string, number>;
  readonly nextTurnId: number;
  readonly currentTurnId: number;
  readonly currentItem?: string;

  readonly seenCalls: ReadonlySet<string>;
  readonly requests: number;
  readonly sessionUsed: boolean;
  readonly sessionEnded: boolean;
  readonly awaitingQuestion: boolean;
  readonly agentAskedQuestion: boolean;
  readonly activeRequest?: ActiveRequest;
  readonly handoffTurnId?: number;
  readonly earlyCheck?: EarlyCheck;
  readonly hold?: OverlapHold;
  readonly relayGrace?: { readonly token: number; readonly turnId: number };
  readonly pendingWritten?: PendingWritten;
  readonly nextToken: number;
};

export type StepResult = {
  readonly state: ReducerState;
  readonly effects: readonly ReducerEffect[];
};

const allTimerIds: readonly TimerId[] = [
  "earlyCheck",
  "forwardTimeout",
  "overlap",
  "overlapTimeout",
  "relayGrace",
  "floorWait",
  "agentTimeout",
  "resumeTimeout",
  "injectRace",
];

function resolveConfig(config: ReducerConfig): ResolvedConfig {
  return {
    profile: config.profile,
    hasForwardClassifier: config.hasForwardClassifier ?? false,
    hasOverlapClassifier: config.hasOverlapClassifier ?? false,
  };
}

export function createInitialState(config: ReducerConfig): ReducerState {
  return {
    config: resolveConfig(config),
    ready: false,
    ending: false,
    closed: false,
    floor: "idle",
    userSpeaking: false,

    utterances: new Map(),
    openUtteranceId: undefined,
    newestUtteranceId: 0,
    nextUtteranceId: 1,
    activeSegment: undefined,
    fencedSegment: undefined,
    answeringTurnId: undefined,
    awaitingSpeechAfterResponse: false,
    clientHold: undefined,
    liveResume: undefined,
    injectingResume: undefined,
    interruptedTurnId: undefined,

    turns: new Map(),
    turnByItem: new Map(),
    nextTurnId: 1,
    currentTurnId: 0,
    currentItem: undefined,

    seenCalls: new Set(),
    requests: 0,
    sessionUsed: false,
    sessionEnded: false,
    awaitingQuestion: false,
    agentAskedQuestion: false,
    activeRequest: undefined,
    handoffTurnId: undefined,
    earlyCheck: undefined,
    hold: undefined,
    relayGrace: undefined,
    pendingWritten: undefined,
    nextToken: 1,
  };
}

// The portion of a turn's answer the caller has actually heard: from the turn's recorded
// delivery point, bounded by each utterance's playhead `heard`.
export function heardAnswer(state: ReducerState, turnId: number): string {
  const turn = state.turns.get(turnId);
  const delivery = turn?.delivery;
  if (!delivery) return "";

  if (delivery.kind === "written") {
    const u = state.utterances.get(delivery.utteranceId);
    return u ? textAtSample(u, 0).trim() : "";
  }

  const parts: string[] = [];
  if (delivery.kind === "spoken") {
    const u0 = state.utterances.get(delivery.utteranceId);
    if (u0 && u0.heard > delivery.sample) {
      if (delivery.sample === 0) {
        const text = textAtSample(u0, u0.heard, { spreadWords: true }).trim();
        if (text) parts.push(text);
      } else {
        const postCues = u0.cues.filter((c) => c.at >= delivery.sample);
        if (postCues.length > 0) {
          const sliced: Utterance = { ...u0, cues: postCues, finalText: undefined };
          const text = textAtSample(sliced, u0.heard, { spreadWords: true }).trim();
          if (text) parts.push(text);
        } else if (
          u0.cues.length === 0 &&
          u0.finalText &&
          u0.voicedEnd > delivery.sample &&
          u0.state === "sealed" &&
          u0.heard >= u0.samples
        ) {
          const text = u0.finalText.trim();
          if (text) parts.push(text);
        }
      }
    }
  }

  const minId = delivery.kind === "spoken" ? delivery.utteranceId : delivery.afterUtteranceId;
  for (const u of state.utterances.values()) {
    if (u.id <= minId || u.turn !== turnId || u.author !== "agent" || u.written) continue;
    if (u.heard <= 0) continue;
    const text = textAtSample(u, u.heard, { spreadWords: true }).trim();
    if (text) parts.push(text);
  }
  return parts.join(" ").trim();
}

// Mutable draft scoped strictly to a single step() invocation; never mutates the input state.
type Draft = {
  -readonly [K in keyof ReducerState]: ReducerState[K];
};

function deriveFloor(s: Draft): Floor {
  if (
    s.hold !== undefined ||
    s.clientHold !== undefined ||
    (s.liveResume !== undefined && s.liveResume.phase !== "injecting" && s.liveResume.phase !== "suppressing") ||
    (s.userSpeaking && s.openUtteranceId !== undefined)
  ) {
    return "overlap";
  }
  if (s.openUtteranceId !== undefined || s.awaitingSpeechAfterResponse || s.liveResume?.phase === "injecting") {
    return "assistant";
  }
  if (s.activeRequest !== undefined || s.earlyCheck !== undefined) return "thinking";
  if (s.userSpeaking) return "user";
  return "idle";
}

function allocToken(s: Draft): number {
  const token = s.nextToken;
  s.nextToken = token + 1;
  return token;
}

function emitToolResult(
  effects: ReducerEffect[],
  call: Pick<ToolCall, "callId" | "name">,
  result: ToolResult,
): void {
  effects.push({ type: "mark", stage: "function.response" });
  effects.push({
    type: "upstream.toolResult",
    callId: call.callId,
    name: call.name,
    result,
  });
}

function emitAgent(
  effects: ReducerEffect[],
  event: Omit<Extract<ServerEvent, { type: "agent" }>, "type">,
): void {
  effects.push({ type: "mark", stage: event.label ? "tool.requested" : `agent.${event.state}` });
  effects.push({ type: "client.event", event: { type: "agent", ...event } });
}

function setUtterance(s: Draft, u: Utterance): void {
  const next = new Map(s.utterances);
  next.set(u.id, u);
  s.utterances = next;
}

function setTurn(s: Draft, t: Turn): void {
  const next = new Map(s.turns);
  next.set(t.id, t);
  s.turns = next;
}

function updateTurn(s: Draft, turnId: number, patch: Partial<Turn>): Turn | undefined {
  const existing = s.turns.get(turnId);
  if (!existing) return undefined;
  const updated: Turn = { ...existing, ...patch };
  setTurn(s, updated);
  return updated;
}

function publishDeferredSource(
  s: Draft,
  effects: ReducerEffect[],
  displayId: string,
  source: string | undefined,
): void {
  if (!source) return;
  effects.push({
    type: "client.event",
    event: { type: "agent", id: displayId, state: "done", source },
  });
}

function unheardSealedSamples(s: Draft): number {
  let total = 0;
  for (const u of s.utterances.values()) {
    if (!u.written && u.state === "sealed" && u.samples > u.heard) {
      total += u.samples - u.heard;
    }
  }
  return total;
}

function isFloorFree(s: Draft): boolean {
  return s.openUtteranceId === undefined && unheardSealedSamples(s) === 0;
}

function openUtterance(
  s: Draft,
  effects: ReducerEffect[],
  opts: { turn: number; author: Author; role: Role; written?: boolean },
): Utterance {
  const id = s.nextUtteranceId;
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
  setUtterance(s, u);
  s.openUtteranceId = id;
  s.newestUtteranceId = id;
  s.nextUtteranceId = id + 1;
  effects.push({
    type: "client.event",
    event: u.written
      ? { type: "utterance.start", id: u.id, turn: u.turn, author: u.author, role: u.role, written: true }
      : { type: "utterance.start", id: u.id, turn: u.turn, author: u.author, role: u.role },
  });
  return u;
}

function isCutCompleteByVoice(u: Utterance, sample: number): boolean {
  return u.voicedEnd > 0 && sample >= u.voicedEnd;
}

function findDeliveredAgentTurn(s: Draft, u: Utterance): number | undefined {
  if (u.written) return undefined;
  if (u.author === "agent" && u.turn > 0) {
    const turn = s.turns.get(u.turn);
    if (turn && turn.answerSlot === "spoken") return u.turn;
  }
  // Duplex mid-utterance delivery: utterance opened as voice filler, then carried a turn's spoken answer.
  for (const turn of s.turns.values()) {
    if (
      turn.answerSlot === "spoken" &&
      turn.delivery?.kind === "spoken" &&
      turn.delivery.utteranceId === u.id
    ) {
      return turn.id;
    }
  }
  return undefined;
}

function sealOpenUtterance(
  s: Draft,
  effects: ReducerEffect[],
  finalText?: string,
  keepAnswering = false,
): Utterance | undefined {
  s.activeSegment = undefined;
  if (s.openUtteranceId === undefined) return undefined;
  const u = s.utterances.get(s.openUtteranceId);
  if (!u || u.state !== "open") {
    s.openUtteranceId = undefined;
    return undefined;
  }
  const text = finalText?.trim() ? finalText : undefined;
  const sealed: Utterance = {
    ...u,
    state: "sealed",
    ...(text !== undefined ? { finalText: text } : {}),
  };
  setUtterance(s, sealed);
  s.openUtteranceId = undefined;
  effects.push({
    type: "client.event",
    event:
      text !== undefined
        ? { type: "utterance.end", id: sealed.id, samples: sealed.samples, text }
        : { type: "utterance.end", id: sealed.id, samples: sealed.samples },
  });
  if (!keepAnswering && sealed.author === "agent" && sealed.turn > 0) {
    const turn = s.turns.get(sealed.turn);
    if (turn && turn.phase === "answering") {
      updateTurn(s, sealed.turn, { phase: "done" });
    }
  }
  return sealed;
}

function clearLiveResume(s: Draft, effects: ReducerEffect[]): void {
  const lr = s.liveResume;
  if (!lr) return;
  effects.push({ type: "timer.clear", id: "resumeTimeout" });
  if (lr.phase === "classifying") {
    effects.push({ type: "classify.abort", kind: "overlap" });
  }
  if (lr.fencedSegment !== undefined) {
    s.fencedSegment = lr.fencedSegment;
  }
  s.liveResume = undefined;
}

function clearInjectRace(s: Draft, effects: ReducerEffect[]): void {
  if (!s.injectingResume) return;
  effects.push({ type: "timer.clear", id: "injectRace" });
  s.injectingResume = undefined;
}

function cancelUtterance(
  s: Draft,
  effects: ReducerEffect[],
  utteranceId: number,
  cutSample?: number,
  recordInterruption = true,
): Utterance | undefined {
  const u = s.utterances.get(utteranceId);
  if (!u || u.written) return undefined;

  const heard =
    cutSample !== undefined && Number.isFinite(cutSample)
      ? Math.max(u.heard, Math.min(Math.floor(cutSample), u.samples))
      : u.heard;

  if (s.clientHold?.utteranceId === u.id) {
    s.clientHold = undefined;
  }

  // Refinement (section 13): a cut at or past voicedEnd means the utterance was already complete.
  // No "…", no utterance.cancel, no interruption note to eve, no cancelled work.
  if (recordInterruption && isCutCompleteByVoice(u, heard)) {
    if (heard !== u.heard) setUtterance(s, { ...u, heard });
    if (u.state === "open" && s.openUtteranceId === u.id) {
      const sealed = sealOpenUtterance(s, effects);
      scheduleOrEmitPendingWritten(s, effects);
      return sealed;
    }
    return s.utterances.get(u.id);
  }

  if (u.state === "cancelled") {
    if (heard !== u.heard) {
      const updated: Utterance = { ...u, heard };
      setUtterance(s, updated);
      return updated;
    }
    return u;
  }

  const cancelled: Utterance = { ...u, state: "cancelled", heard };
  setUtterance(s, cancelled);
  if (s.openUtteranceId === u.id) s.openUtteranceId = undefined;
  if (s.activeSegment?.utteranceId === u.id) s.activeSegment = undefined;
  effects.push({ type: "client.event", event: { type: "utterance.cancel", id: cancelled.id } });

  const deliveredTurnId = recordInterruption ? findDeliveredAgentTurn(s, cancelled) : undefined;
  if (deliveredTurnId !== undefined) {
    s.interruptedTurnId = deliveredTurnId;
  }

  const answeringThis =
    s.answeringTurnId !== undefined &&
    (s.answeringTurnId === cancelled.turn || s.answeringTurnId === deliveredTurnId);
  if (recordInterruption && (cancelled.author === "agent" || answeringThis)) {
    if (answeringThis) {
      s.answeringTurnId = undefined;
      s.awaitingSpeechAfterResponse = false;
    }
    const targetTurnId = deliveredTurnId ?? cancelled.turn;
    if (targetTurnId > 0) {
      const turn = s.turns.get(targetTurnId);
      if (turn && turn.phase === "answering") {
        updateTurn(s, targetTurnId, { phase: "cancelled" });
      }
    }
  }

  scheduleOrEmitPendingWritten(s, effects);
  return cancelled;
}

function performLiveResume(s: Draft, effects: ReducerEffect[]): void {
  const lr = s.liveResume;
  if (!lr || lr.phase === "injecting" || lr.phase === "suppressing") return;
  effects.push({ type: "timer.clear", id: "resumeTimeout" });

  // Release any local client hold so the buffered ~1.1 s tail resumes right away.
  if (s.clientHold?.utteranceId === lr.utteranceId) {
    s.clientHold = undefined;
    effects.push({
      type: "client.event",
      event: { type: "utterance.release", id: lr.utteranceId },
    });
  }

  if (!lr.canContinue) {
    // Nothing left to resume (interrupted in the last ~1.1 s): briefly suppress Gemini's
    // unprompted post-backchannel improvisation (typically arrives 2-410 ms after inputFinal).
    if (lr.turnId > 0) {
      const turn = s.turns.get(lr.turnId);
      if (turn && turn.phase === "answering") updateTurn(s, lr.turnId, { phase: "done" });
    }
    if (lr.fencedSegment !== undefined) {
      s.fencedSegment = lr.fencedSegment;
      s.liveResume = undefined;
      return;
    }
    const token = allocToken(s);
    s.liveResume = {
      phase: "suppressing",
      utteranceId: lr.utteranceId,
      turnId: lr.turnId,
      token,
    };
    effects.push({ type: "timer.set", id: "resumeTimeout", ms: resumeSuppressMs, token });
    return;
  }

  const token = allocToken(s);
  s.liveResume = {
    phase: "injecting",
    utteranceId: lr.utteranceId,
    turnId: lr.turnId,
    token,
    fencedSegment: lr.fencedSegment,
  };
  s.answeringTurnId = lr.turnId;
  s.awaitingSpeechAfterResponse = true;
  if (lr.turnId > 0) {
    const turn = s.turns.get(lr.turnId);
    if (turn && turn.phase === "done") updateTurn(s, lr.turnId, { phase: "answering" });
  }
  effects.push({ type: "mark", stage: "live.resume.inject" });
  effects.push({ type: "upstream.inject", text: "Continue your previous reply from where you stopped." });
  effects.push({ type: "timer.set", id: "resumeTimeout", ms: resumeInjectTimeoutMs, token });
}

function clearEarlyCheck(s: Draft, effects: ReducerEffect[]): void {
  if (!s.earlyCheck) return;
  if (s.earlyCheck.phase === "waiting") {
    effects.push({ type: "timer.clear", id: "earlyCheck" });
  } else {
    effects.push({ type: "timer.clear", id: "forwardTimeout" });
    effects.push({ type: "classify.abort", kind: "forward" });
  }
  s.earlyCheck = undefined;
}

function clearHold(s: Draft, effects: ReducerEffect[]): void {
  if (!s.hold) return;
  effects.push({ type: "timer.clear", id: "overlap" });
  if (s.hold.kind === "text" && s.hold.phase === "classifying") {
    effects.push({ type: "timer.clear", id: "overlapTimeout" });
    effects.push({ type: "classify.abort", kind: "overlap" });
  }
  s.hold = undefined;
}

function clearRelayTimers(s: Draft, effects: ReducerEffect[]): void {
  if (s.relayGrace) {
    effects.push({ type: "timer.clear", id: "relayGrace" });
    s.relayGrace = undefined;
  }
  if (s.pendingWritten) {
    if (s.pendingWritten.floorWaitToken !== undefined) {
      effects.push({ type: "timer.clear", id: "floorWait" });
    }
    s.pendingWritten = undefined;
  }
}

function dropUnclaimedReplies(s: Draft, effects: ReducerEffect[]): void {
  clearRelayTimers(s, effects);
  if (s.handoffTurnId !== undefined) {
    const turn = s.turns.get(s.handoffTurnId);
    if (turn && turn.answerSlot === "ready") {
      updateTurn(s, turn.id, {
        answerSlot: "dropped",
        phase: "superseded",
        ready: undefined,
      });
      if (s.config.profile === "front") {
        effects.push({ type: "mark", stage: "handoff.dropped" });
      }
    }
    s.handoffTurnId = undefined;
  }
}

function recordSpokenAnswer(s: Draft, turnId: number): void {
  const open = s.openUtteranceId !== undefined ? s.utterances.get(s.openUtteranceId) : undefined;
  const delivery: AnswerDelivery =
    open && open.state === "open"
      ? { kind: "spoken", utteranceId: open.id, sample: open.samples }
      : { kind: "next", afterUtteranceId: s.newestUtteranceId };
  updateTurn(s, turnId, {
    answerSlot: "spoken",
    phase: "answering",
    ready: undefined,
    delivery,
  });
  s.answeringTurnId = turnId;
  s.awaitingSpeechAfterResponse = true;
}

function emitWrittenNow(s: Draft, effects: ReducerEffect[], pending: PendingWritten): void {
  // Invariant 1: never emit a written utterance while another utterance is open.
  if (s.openUtteranceId !== undefined) return;
  if (pending.floorWaitToken !== undefined) {
    effects.push({ type: "timer.clear", id: "floorWait" });
  }
  s.pendingWritten = undefined;
  s.relayGrace = undefined;

  const turn = s.turns.get(pending.turnId);
  if (!turn || turn.answerSlot !== "ready") return;

  const u = openUtterance(s, effects, {
    turn: turn.id,
    author: "agent",
    role: "answer",
    written: true,
  });
  const withCue: Utterance = { ...u, cues: [{ at: 0, text: pending.text }] };
  setUtterance(s, withCue);
  effects.push({ type: "client.event", event: { type: "utterance.text", id: u.id, at: 0, text: pending.text } });
  const sealed: Utterance = { ...withCue, state: "sealed", samples: 0 };
  setUtterance(s, sealed);
  s.openUtteranceId = undefined;
  effects.push({ type: "client.event", event: { type: "utterance.end", id: u.id, samples: 0 } });

  updateTurn(s, turn.id, {
    answerSlot: "written",
    phase: "done",
    ready: undefined,
    delivery: { kind: "written", utteranceId: u.id },
  });

  effects.push({ type: "mark", stage: "handoff.missing" });
  publishDeferredSource(s, effects, pending.displayId, pending.source);
}

function scheduleOrEmitPendingWritten(s: Draft, effects: ReducerEffect[]): void {
  const pending = s.pendingWritten;
  if (!pending || s.closed || s.ending) return;
  if (s.openUtteranceId !== undefined) {
    // An utterance is currently streaming; wait for it to close before arming floorWait.
    if (pending.floorWaitToken !== undefined) {
      effects.push({ type: "timer.clear", id: "floorWait" });
      s.pendingWritten = { ...pending, floorWaitToken: undefined };
    }
    return;
  }
  if (isFloorFree(s)) {
    emitWrittenNow(s, effects, pending);
    return;
  }
  if (pending.floorWaitToken === undefined) {
    const unheard = unheardSealedSamples(s);
    const boundedMs = Math.min(
      floorWaitMaxMs,
      Math.max(floorWaitMinMs, Math.ceil((unheard / outputRate) * 1000) + 1_000),
    );
    const token = allocToken(s);
    s.pendingWritten = { ...pending, floorWaitToken: token };
    effects.push({ type: "timer.set", id: "floorWait", ms: boundedMs, token });
  }
}

function settleActive(
  s: Draft,
  effects: ReducerEffect[],
  result: ToolResult,
  source?: string,
  turnPhaseOnCancel: "cancelled" | "superseded" = "cancelled",
): void {
  const active = s.activeRequest;
  if (!active || s.closed || s.ending) return;
  s.activeRequest = undefined;
  clearHold(s, effects);
  effects.push({ type: "timer.clear", id: "agentTimeout" });
  effects.push({ type: "agent.abort", requestId: active.requestId });

  const agentState = "answer" in result ? "done" : "cancelled" in result ? "cancelled" : "failed";
  const publishSource = active.call !== undefined && "answer" in result ? source : undefined;

  emitAgent(
    effects,
    publishSource !== undefined
      ? { id: active.displayId, state: agentState, source: publishSource }
      : { id: active.displayId, state: agentState },
  );


  if (active.call) {
    emitToolResult(effects, active.call, result);
    if ("answer" in result) {
      recordSpokenAnswer(s, active.turnId);
    } else if ("cancelled" in result) {
      updateTurn(s, active.turnId, { answerSlot: "dropped", phase: turnPhaseOnCancel, ready: undefined });
    } else {
      updateTurn(s, active.turnId, { answerSlot: "spoken", phase: "done", ready: undefined });
    }
    return;
  }

  // Early-start turn with no tool call yet.
  if ("cancelled" in result) {
    if (s.handoffTurnId === active.turnId) s.handoffTurnId = undefined;
    updateTurn(s, active.turnId, { answerSlot: "dropped", phase: turnPhaseOnCancel, ready: undefined });
    return;
  }

  const ready: ReadyAnswer = {
    displayId: active.displayId,
    result,
    source: "answer" in result ? source : undefined,
  };
  updateTurn(s, active.turnId, { answerSlot: "ready", phase: "answering", ready });

  if (s.config.profile === "relay") {
    clearRelayTimers(s, effects);
    const token = allocToken(s);
    s.relayGrace = { token, turnId: active.turnId };
    effects.push({ type: "timer.set", id: "relayGrace", ms: relayGraceMs, token });
  }
}

function stopWork(s: Draft, effects: ReducerEffect[], result: ToolResult): void {
  settleActive(s, effects, result);
  effects.push({ type: "agent.cancelSession" });
}

function releaseHold(s: Draft, effects: ReducerEffect[]): void {
  clearHold(s, effects);
  if (s.activeRequest?.pending) {
    const { result, source } = s.activeRequest.pending;
    settleActive(s, effects, result, source);
  }
}

function startAgentRequest(
  s: Draft,
  effects: ReducerEffect[],
  opts: {
    turnId: number;
    call?: ToolCall;
    message: string;
    idempotencyKey: string;
    item?: string;
    updatedFor?: string;
    reuseOpenCall?: boolean;
  },
): void {
  clearHold(s, effects);
  clearEarlyCheck(s, effects);
  dropUnclaimedReplies(s, effects);
  clearInjectRace(s, effects);
  if (s.liveResume) {
    const lr = s.liveResume;
    clearLiveResume(s, effects);
    if (lr.phase !== "suppressing") cancelUtterance(s, effects, lr.utteranceId);
  }
  if (s.clientHold !== undefined) {
    const heldU = s.utterances.get(s.clientHold.utteranceId);
    if (heldU && heldU.turn !== opts.turnId) {
      cancelUtterance(s, effects, s.clientHold.utteranceId, s.clientHold.sample);
    }
  }
  s.answeringTurnId = undefined;
  s.awaitingSpeechAfterResponse = false;

  if (s.activeRequest) {
    const prev = s.activeRequest;
    effects.push({ type: "timer.clear", id: "agentTimeout" });
    effects.push({ type: "agent.abort", requestId: prev.requestId });
    if (!opts.reuseOpenCall) {
      // Settle old call cleanly without cancelling session (steer policy).
      emitAgent(effects, { id: prev.displayId, state: "cancelled" });
      if (prev.call) {
        emitToolResult(effects, prev.call, { cancelled: true });
      }
    }
    updateTurn(s, prev.turnId, { answerSlot: "dropped", phase: "superseded", ready: undefined });
    s.activeRequest = undefined;
  }

  const requestId = opts.idempotencyKey;
  const displayId = opts.call?.callId ?? opts.idempotencyKey;

  updateTurn(s, opts.turnId, {
    handled: true,
    phase: "working",
    ...(opts.updatedFor !== undefined ? { redirected: true } : {}),
  });

  s.activeRequest = {
    requestId,
    displayId,
    turnId: opts.turnId,
    call: opts.call,
    message: opts.message,
    item: opts.item,
    updatedFor: opts.updatedFor,
  };
  s.handoffTurnId = opts.call === undefined ? opts.turnId : undefined;

  s.requests += 1;
  if (s.requests > maxRequests) {
    settleActive(s, effects, { error: "Request limit reached. End this call to start a new one." });
    return;
  }

  const answeringQuestion = s.awaitingQuestion;
  s.awaitingQuestion = false;
  s.sessionUsed = true;

  let agentMessage = opts.message;
  if (s.interruptedTurnId !== undefined) {
    const heard = heardAnswer(s, s.interruptedTurnId);
    const note = heard
      ? `[Voice channel context: your previous reply was interrupted. The caller only heard: ${JSON.stringify(heard)}]`
      : "[Voice channel context: your previous reply was interrupted before the caller heard any of it.]";
    agentMessage = `${note}\n${opts.message}`;
    s.interruptedTurnId = undefined;
    effects.push({ type: "mark", stage: "interrupted.note" });
  }

  emitAgent(effects, { id: displayId, state: "working" });
  effects.push({
    type: "agent.start",
    requestId,
    message: agentMessage,
    idempotencyKey: opts.idempotencyKey,
    answeringQuestion,
  });
  effects.push({
    type: "timer.set",
    id: "agentTimeout",
    ms: agentTimeoutMs,
    token: requestId,
  });
}

function createTurn(s: Draft, opts: { item?: string; text: string; final: boolean }): Turn {
  const id = s.nextTurnId;
  s.nextTurnId = id + 1;
  const turn: Turn = {
    id,
    item: opts.item,
    text: opts.text,
    final: opts.final,
    phase: "hearing",
    answerSlot: "empty",
    handled: false,
    redirected: false,
  };
  setTurn(s, turn);
  if (opts.item !== undefined) {
    const nextMap = new Map(s.turnByItem);
    nextMap.set(opts.item, id);
    s.turnByItem = nextMap;
    s.currentItem = opts.item;
  }
  s.currentTurnId = id;
  return turn;
}

function startForwardCheck(s: Draft, effects: ReducerEffect[], turn: Turn): void {
  if (!s.config.hasForwardClassifier || turn.handled || s.activeRequest) return;
  const words = turn.text.trim();
  if (!words || words.length > 4000) return;

  clearEarlyCheck(s, effects);
  updateTurn(s, turn.id, { phase: "routing" });

  const token = allocToken(s);
  if (s.config.profile === "front") {
    s.earlyCheck = { token, turnId: turn.id, text: words, phase: "classifying" };
    effects.push({
      type: "classify.forward",
      token,
      speech: words,
      agentAskedQuestion: s.agentAskedQuestion,
    });
    effects.push({
      type: "timer.set",
      id: "forwardTimeout",
      ms: forwardTimeoutMs,
      token,
    });
  } else {
    // Relay (Live 1) normally calls send in the same frame; defer classification briefly.
    s.earlyCheck = { token, turnId: turn.id, text: words, phase: "waiting" };
    effects.push({
      type: "timer.set",
      id: "earlyCheck",
      ms: relayCheckDelayMs,
      token,
    });
  }
}

function startOverlapClassification(s: Draft, effects: ReducerEffect[], turnId: number, words: string): void {
  const active = s.activeRequest;
  if (!active) return;
  const token = allocToken(s);
  s.hold = { kind: "text", token, turnId, words, phase: "classifying" };
  effects.push({
    type: "classify.overlap",
    token,
    request: active.message,
    speech: words,
  });
  effects.push({
    type: "timer.set",
    id: "overlapTimeout",
    ms: overlapTimeoutMs,
    token,
  });
}

function handleUserText(
  s: Draft,
  effects: ReducerEffect[],
  ev: Extract<UpstreamEvent, { type: "user.text" }>,
): void {
  const text = ev.text.trim();
  if (!text && !s.turnByItem.has(ev.item)) return;
  if (ev.final) effects.push({ type: "mark", stage: "input.final" });

  let turn: Turn;
  const existingTurnId = s.turnByItem.get(ev.item);
  if (existingTurnId === undefined) {
    turn = createTurn(s, { item: ev.item, text, final: ev.final });
    effects.push({
      type: "client.event",
      event: { type: "user.text", id: turn.id, text, final: ev.final },
    });
  } else {
    const prev = s.turns.get(existingTurnId)!;
    const nextFinal = prev.final || ev.final;
    if (prev.text !== text || nextFinal !== prev.final) {
      turn = updateTurn(s, existingTurnId, { text, final: nextFinal })!;
      effects.push({
        type: "client.event",
        event: { type: "user.text", id: turn.id, text, final: nextFinal },
      });
    } else {
      turn = prev;
    }
    s.currentTurnId = existingTurnId;
    s.currentItem = ev.item;
  }

  const active = s.activeRequest;
  if (!active) {
    if (ev.final && s.liveResume?.phase === "waiting") {
      if (!text) return;
      if (s.config.hasOverlapClassifier) {
        const lr = s.liveResume;
        const token = allocToken(s);
        s.liveResume = {
          phase: "classifying",
          utteranceId: lr.utteranceId,
          turnId: lr.turnId,
          canContinue: lr.canContinue,
          token,
          textTurnId: turn.id,
          text,
          fencedSegment: lr.fencedSegment,
        };
        const spokenTurn = s.turns.get(lr.turnId);
        effects.push({
          type: "classify.overlap",
          token,
          request: spokenTurn?.text || "The assistant is speaking its answer.",
          speech: text,
        });
        effects.push({ type: "timer.set", id: "resumeTimeout", ms: overlapTimeoutMs, token });
        return;
      }
      // Without an overlap classifier, fall back safely to cancelling the interrupted utterance.
      const uttId = s.liveResume.utteranceId;
      clearLiveResume(s, effects);
      cancelUtterance(s, effects, uttId);
    }
    if (ev.final) startForwardCheck(s, effects, turn);
    return;
  }

  // Duplex revises a single utterance in place even after asking eve.
  if (active.item === ev.item || !text) return;
  if (text.length > 4000) {
    settleActive(s, effects, { cancelled: true });
    return;
  }

  clearHold(s, effects);
  if (s.config.hasOverlapClassifier) {
    if (ev.final) {
      startOverlapClassification(s, effects, turn.id, text);
    } else {
      const token = allocToken(s);
      s.hold = { kind: "text", token, turnId: turn.id, words: text, phase: "debouncing" };
      effects.push({ type: "timer.set", id: "overlap", ms: overlapDebounceMs, token });
    }
  } else {
    const token = allocToken(s);
    s.hold = { kind: "text", token, turnId: turn.id, words: text, phase: "debouncing" };
    effects.push({ type: "timer.set", id: "overlap", ms: overlapNoClassifierMs, token });
  }
}

function attachToTurn(
  s: Draft,
  effects: ReducerEffect[],
  turn: Turn,
  call: ToolCall,
  allowFresh: boolean,
): boolean {
  // Claim an unclaimed ready answer for this turn.
  if (turn.answerSlot === "ready" && turn.ready) {
    const ready = turn.ready;
    if (s.earlyCheck?.turnId === turn.id) clearEarlyCheck(s, effects);
    clearRelayTimers(s, effects);
    if (s.handoffTurnId === turn.id) s.handoffTurnId = undefined;

    const hasAnswer = "answer" in ready.result;
    effects.push({ type: "mark", stage: "handoff.claimed" });
    emitToolResult(effects, call, ready.result);

    if (hasAnswer) {
      recordSpokenAnswer(s, turn.id);
      publishDeferredSource(s, effects, ready.displayId, ready.source);
    } else {
      updateTurn(s, turn.id, { answerSlot: "spoken", phase: "done", ready: undefined });
    }
    return true;
  }

  // Join an in-flight early-start request for this turn.
  if (s.activeRequest && !s.activeRequest.call && s.activeRequest.turnId === turn.id) {
    if (s.earlyCheck?.turnId === turn.id) clearEarlyCheck(s, effects);
    if (s.handoffTurnId === turn.id) s.handoffTurnId = undefined;
    effects.push({ type: "mark", stage: "handoff.joined" });
    s.activeRequest = {
      ...s.activeRequest,
      call,
    };
    return true;
  }

  // Relay: a late send for a turn already delivered in writing without a send must not repeat it.
  if (turn.answerSlot === "written") {
    if (s.handoffTurnId === turn.id) s.handoffTurnId = undefined;
    emitToolResult(effects, call, {
      delivered: "written",
      instruction: "Already delivered to the caller in writing. Do not repeat it.",
    });
    return true;
  }

  if (!allowFresh) return false;

  // Duplicate send for an input item that already reached eve (e.g. steer race or Live 1 duplicate call).
  if (turn.item !== undefined && turn.handled) {
    emitToolResult(effects, call, { cancelled: true });
    return true;
  }

  return false;
}

function handleToolCall(
  s: Draft,
  effects: ReducerEffect[],
  call: ToolCall,
): void {
  if (s.seenCalls.has(call.callId)) return;
  const nextSeen = new Set(s.seenCalls);
  nextSeen.add(call.callId);
  s.seenCalls = nextSeen;

  effects.push({ type: "mark", stage: "function.request" });

  let message: string;
  try {
    if (call.name !== sendToolName) throw new Error("Invalid tool");
    message = sendArgsSchema.parse(JSON.parse(call.arguments)).message;
  } catch {
    emitToolResult(effects, call, { error: "Unable to accept the request. Do not retry." });
    return;
  }

  if (s.liveResume) {
    const lr = s.liveResume;
    clearLiveResume(s, effects);
    if (lr.phase !== "suppressing") cancelUtterance(s, effects, lr.utteranceId);
  }

  const currentTurn = s.currentTurnId > 0 ? s.turns.get(s.currentTurnId) : undefined;
  const currentMatches = currentTurn !== undefined && messagesMatch(currentTurn.text, message);

  // 1. Check the current turn first: if it matches, claim/join/written/duplicate or start it fresh.
  if (currentTurn && currentMatches) {
    if (attachToTurn(s, effects, currentTurn, call, true)) return;
    // Current turn is a fresh unhandled turn matching this message (e.g. caller repeated a question).
    const targetTurn = !currentTurn.handled ? currentTurn : createTurn(s, { text: message, final: true });
    startAgentRequest(s, effects, {
      turnId: targetTurn.id,
      call,
      message,
      idempotencyKey: call.callId,
      item: targetTurn.item,
    });
    return;
  }

  // 2. Otherwise check only the single most recent unattached handoff turn (in flight, ready, or written
  //    without a send), bounded so no newer real request has started since. Never scan history.
  const handoffTurn =
    s.handoffTurnId !== undefined && s.handoffTurnId !== s.currentTurnId
      ? s.turns.get(s.handoffTurnId)
      : undefined;
  if (handoffTurn && messagesMatch(handoffTurn.text, message)) {
    if (attachToTurn(s, effects, handoffTurn, call, false)) return;
  }

  // 3. Duplicate send for an already-bound active request (e.g. backchannel arrived while active call ran).
  if (s.activeRequest?.call !== undefined && messagesMatch(s.activeRequest.message, message)) {
    emitToolResult(effects, call, { cancelled: true });
    return;
  }

  // 4. Fresh request (new question, or garbled ASR transcript that differed materially from Gemini's wording).
  let targetTurn =
    currentTurn && currentTurn.item !== undefined && !currentTurn.handled && currentTurn.phase !== "done"
      ? currentTurn
      : undefined;
  if (!targetTurn) {
    targetTurn = createTurn(s, { text: message, final: true });
  }

  startAgentRequest(s, effects, {
    turnId: targetTurn.id,
    call,
    message,
    idempotencyKey: call.callId,
    item: targetTurn.item,
  });
}

function handleUpstream(s: Draft, effects: ReducerEffect[], ev: UpstreamEvent): void {
  if (s.closed || s.ending) return;

  switch (ev.type) {
    case "ready":
      s.ready = true;
      effects.push({ type: "mark", stage: "ready" });
      effects.push({
        type: "client.event",
        event: {
          type: "ready",
          profile: s.config.profile,
          barge: defaultBargeConfig(s.config.profile),
        },
      });
      return;

    case "error":
      effects.push({
        type: "call.fail",
        message: "Gemini couldn't continue this call. Try reconnecting.",
      });
      return;

    case "user.speech":
      if (ev.phase === "start") {
        s.userSpeaking = true;
        if (s.liveResume?.phase === "suppressing") {
          clearLiveResume(s, effects);
        }
        if (s.activeRequest) {
          clearHold(s, effects);
          const token = allocToken(s);
          s.hold = { kind: "speech", token };
          effects.push({ type: "timer.set", id: "overlap", ms: overlapSpeechMaxMs, token });
        }
      } else {
        s.userSpeaking = false;
        if (s.liveResume?.phase === "waiting" && !s.liveResume.userSpeechEnded) {
          const token = allocToken(s);
          s.liveResume = { ...s.liveResume, userSpeechEnded: true, token };
          effects.push({ type: "timer.set", id: "resumeTimeout", ms: resumeNoTranscriptMs, token });
        }
        if (
          s.activeRequest &&
          s.hold?.kind === "speech" &&
          s.activeRequest.item === s.currentItem
        ) {
          clearHold(s, effects);
          const token = allocToken(s);
          s.hold = { kind: "speech", token };
          effects.push({ type: "timer.set", id: "overlap", ms: overlapSpeechEndMs, token });
        }
      }
      return;

    case "user.text":
      handleUserText(s, effects, ev);
      return;

    case "tool.call":
      handleToolCall(s, effects, ev);
      return;

    case "speech.start": {
      if (s.liveResume) {
        if (s.liveResume.phase === "waiting" || s.liveResume.phase === "classifying") {
          // Fence any improvised Live 1 speech until we decide whether to resume or cancel.
          s.liveResume = { ...s.liveResume, fencedSegment: ev.segment };
          return;
        }
        if (s.liveResume.phase === "suppressing") {
          // Fence the single unprompted post-backchannel improvised segment and exit suppressing.
          effects.push({ type: "timer.clear", id: "resumeTimeout" });
          s.fencedSegment = ev.segment;
          s.liveResume = undefined;
          return;
        }
        // phase === "injecting"
        if (s.liveResume.fencedSegment !== undefined && ev.segment === s.liveResume.fencedSegment) {
          return;
        }
        const resumedTurnId = s.liveResume.turnId;
        effects.push({ type: "timer.clear", id: "resumeTimeout" });
        s.liveResume = undefined;
        s.fencedSegment = undefined;
        s.answeringTurnId = resumedTurnId;
        if (s.openUtteranceId !== undefined) {
          sealOpenUtterance(s, effects);
        }
        const u = openUtterance(s, effects, { turn: resumedTurnId, author: "agent", role: "answer" });
        s.activeSegment = { segment: ev.segment, utteranceId: u.id };
        const raceToken = allocToken(s);
        s.injectingResume = { turnId: resumedTurnId, utteranceId: u.id, token: raceToken };
        effects.push({ type: "timer.set", id: "injectRace", ms: injectRaceMs, token: raceToken });
        if (s.pendingWritten?.floorWaitToken !== undefined) {
          effects.push({ type: "timer.clear", id: "floorWait" });
          s.pendingWritten = { ...s.pendingWritten, floorWaitToken: undefined };
        }
        return;
      }

      s.fencedSegment = undefined;
      // Duplex edge case: if a previous utterance was sealed just before hold arrived,
      // and Duplex now starts a new reply, cancel the held utterance at the held sample.
      if (s.clientHold !== undefined && s.openUtteranceId !== s.clientHold.utteranceId) {
        cancelUtterance(s, effects, s.clientHold.utteranceId, s.clientHold.sample);
      }
      if (s.openUtteranceId !== undefined) {
        sealOpenUtterance(s, effects);
      }
      let turn: number;
      let author: Author;
      let role: Role;
      if (s.answeringTurnId !== undefined) {
        turn = s.answeringTurnId;
        author = "agent";
        role = "answer";
        const target = s.turns.get(turn);
        if (target && target.phase === "working") {
          updateTurn(s, turn, { phase: "answering" });
        }
      } else {
        turn = s.currentTurnId;
        author = "voice";
        role = (s.activeRequest || s.earlyCheck) && turn > 0 ? "ack" : "aside";
      }
      const u = openUtterance(s, effects, { turn, author, role });
      s.activeSegment = { segment: ev.segment, utteranceId: u.id };
      if (s.pendingWritten?.floorWaitToken !== undefined) {
        effects.push({ type: "timer.clear", id: "floorWait" });
        s.pendingWritten = { ...s.pendingWritten, floorWaitToken: undefined };
      }
      return;
    }

    case "speech.text": {
      if (!ev.text || !s.activeSegment || s.activeSegment.segment !== ev.segment) return;
      const u = s.utterances.get(s.activeSegment.utteranceId);
      if (!u || u.state !== "open" || u.id !== s.openUtteranceId) return;
      const at = u.samples;
      const prev = u.cues.at(-1);
      if (prev && at < prev.at) return;
      const nextU: Utterance = { ...u, cues: [...u.cues, { at, text: ev.text }] };
      setUtterance(s, nextU);
      effects.push({
        type: "client.event",
        event: { type: "utterance.text", id: u.id, at, text: ev.text },
      });
      return;
    }

    case "speech.audio": {
      if (!s.activeSegment || s.activeSegment.segment !== ev.segment) return;
      const u = s.utterances.get(s.activeSegment.utteranceId);
      if (!u || u.state !== "open" || u.written || u.id !== s.openUtteranceId) return;
      const usable = ev.pcm.byteLength & ~1;
      if (usable === 0) return;
      const pcm = usable === ev.pcm.byteLength ? ev.pcm : ev.pcm.subarray(0, usable);
      const count = usable >> 1;
      if (u.samples + count > maxU32) return;
      if (ev.voiced && s.awaitingSpeechAfterResponse) {
        s.awaitingSpeechAfterResponse = false;
        effects.push({ type: "mark", stage: "speech.afterResponse" });
      }
      const startSample = u.samples;
      const nextSamples = startSample + count;
      const nextU: Utterance = {
        ...u,
        samples: nextSamples,
        voicedEnd: ev.voiced ? nextSamples : u.voicedEnd,
      };
      setUtterance(s, nextU);
      effects.push({ type: "client.audio", id: u.id, startSample, pcm });
      return;
    }

    case "speech.end": {
      if (s.liveResume?.fencedSegment === ev.segment) {
        s.liveResume = { ...s.liveResume, fencedSegment: undefined };
        return;
      }
      if (s.fencedSegment === ev.segment) {
        s.fencedSegment = undefined;
        return;
      }
      if (!s.activeSegment || s.activeSegment.segment !== ev.segment) return;
      const u = s.utterances.get(s.activeSegment.utteranceId);

      // In-flight pre-inject improvised fragment killed by our inject within ~250 ms:
      // drop it silently without recording an interruption and keep awaiting the real resume.
      if (ev.reason === "interrupted" && u && s.injectingResume?.utteranceId === u.id) {
        const turnId = s.injectingResume.turnId;
        clearInjectRace(s, effects);
        cancelUtterance(s, effects, u.id, undefined, false);
        s.answeringTurnId = turnId;
        s.awaitingSpeechAfterResponse = true;
        return;
      }

      if (ev.reason === "interrupted" && s.config.profile === "relay" && u && u.state === "open") {
        // Live 1 stops on any sound. Seal instead of cancelling so the client's ~1.1 s buffered
        // tail survives a backchannel, and decide whether to resume by text injection or cancel.
        const canContinue = u.author === "agent" && u.turn > 0 && ev.audioGapMs <= resumeMaxAudioGapMs;
        sealOpenUtterance(s, effects, undefined, canContinue);
        const token = allocToken(s);
        s.liveResume = {
          phase: "waiting",
          utteranceId: u.id,
          turnId: u.turn,
          canContinue,
          token,
          userSpeechEnded: !s.userSpeaking,
        };
        effects.push({
          type: "timer.set",
          id: "resumeTimeout",
          ms: s.userSpeaking ? resumeMaxWaitMs : resumeNoTranscriptMs,
          token,
        });
        scheduleOrEmitPendingWritten(s, effects);
        return;
      }

      if (ev.reason === "interrupted") {
        if (u) cancelUtterance(s, effects, u.id);
        return;
      }

      // Duplex yield rule: if Duplex's segment ends while the client is holding before voicedEnd,
      // cancel at the held sample; if at/past voicedEnd, seal normally and release the client.
      if (s.config.profile === "front" && u && s.clientHold?.utteranceId === u.id) {
        const held = s.clientHold;
        if (!isCutCompleteByVoice(u, held.sample)) {
          effects.push({ type: "mark", stage: "duplex.yield" });
          cancelUtterance(s, effects, u.id, held.sample);
          return;
        }
        s.clientHold = undefined;
        sealOpenUtterance(s, effects, ev.transcript);
        effects.push({ type: "client.event", event: { type: "utterance.release", id: u.id } });
        scheduleOrEmitPendingWritten(s, effects);
        return;
      }

      sealOpenUtterance(s, effects, ev.transcript);
      scheduleOrEmitPendingWritten(s, effects);
      return;
    }
  }
}

function handleClient(s: Draft, effects: ReducerEffect[], ev: ClientEvent): void {
  if (s.closed || s.ending) return;

  switch (ev.type) {
    case "playhead": {
      const u = s.utterances.get(ev.id);
      if (!u || !Number.isFinite(ev.sample)) return;
      const target = ev.done && u.state === "sealed" ? u.samples : Math.floor(ev.sample);
      const clamped = Math.max(u.heard, Math.min(target, u.samples));
      if (clamped !== u.heard) {
        setUtterance(s, { ...u, heard: clamped });
      }
      scheduleOrEmitPendingWritten(s, effects);
      return;
    }

    case "hold": {
      const u = s.utterances.get(ev.id);
      if (!u || u.written || u.state === "cancelled" || !Number.isFinite(ev.sample)) return;
      const sample = Math.max(u.heard, Math.min(Math.floor(ev.sample), u.samples));
      if (sample !== u.heard) setUtterance(s, { ...u, heard: sample });
      if (isCutCompleteByVoice(u, sample)) {
        // Hold at or past the last voiced sample: utterance is already complete, release immediately.
        effects.push({ type: "client.event", event: { type: "utterance.release", id: u.id } });
        return;
      }
      s.clientHold = { utteranceId: u.id, sample };
      return;
    }

    case "release":
      if (s.clientHold?.utteranceId === ev.id) s.clientHold = undefined;
      return;

    case "barge": {
      if (s.liveResume?.utteranceId === ev.id) {
        clearLiveResume(s, effects);
      }
      if (s.injectingResume?.utteranceId === ev.id) {
        clearInjectRace(s, effects);
      }
      cancelUtterance(s, effects, ev.id, ev.sample);
      return;
    }

    case "end":
      finishCall(s, effects, false);
      return;
  }
}

function finishCall(s: Draft, effects: ReducerEffect[], closing: boolean): void {
  if (closing) {
    if (s.closed) return;
    s.closed = true;
  } else {
    if (s.closed || s.ending) return;
    s.ending = true;
  }

  for (const id of allTimerIds) {
    effects.push({ type: "timer.clear", id });
  }
  if (s.earlyCheck?.phase === "classifying") {
    effects.push({ type: "classify.abort", kind: "forward" });
  }
  if (s.hold?.kind === "text" && s.hold.phase === "classifying") {
    effects.push({ type: "classify.abort", kind: "overlap" });
  }
  if (s.liveResume?.phase === "classifying") {
    effects.push({ type: "classify.abort", kind: "overlap" });
  }
  s.earlyCheck = undefined;
  s.hold = undefined;
  s.clientHold = undefined;
  s.liveResume = undefined;
  s.injectingResume = undefined;
  s.fencedSegment = undefined;
  s.interruptedTurnId = undefined;
  s.relayGrace = undefined;
  s.pendingWritten = undefined;
  s.handoffTurnId = undefined;
  s.answeringTurnId = undefined;
  s.awaitingSpeechAfterResponse = false;

  if (s.activeRequest) {
    effects.push({ type: "agent.abort", requestId: s.activeRequest.requestId });
    s.activeRequest = undefined;
  }

  if (!closing) {
    effects.push({ type: "upstream.close" });
  }

  if (s.sessionUsed && !s.sessionEnded) {
    s.sessionEnded = true;
    effects.push({ type: "agent.endSession" });
  }
}

function handleAgentProgress(
  s: Draft,
  effects: ReducerEffect[],
  ev: Extract<ReducerEvent, { type: "agent.progress" }>,
): void {
  if (s.closed || s.ending) return;
  const active = s.activeRequest;
  if (!active || active.requestId !== ev.requestId) return;
  emitAgent(effects, { id: active.displayId, state: "working", label: ev.label });
}

function handleAgentResult(
  s: Draft,
  effects: ReducerEffect[],
  ev: Extract<ReducerEvent, { type: "agent.result" }>,
): void {
  if (s.closed || s.ending) return;
  const active = s.activeRequest;
  if (!active || active.requestId !== ev.requestId) return;

  if (ev.reply.kind === "blocked") {
    // Never convert generated speech into approval or disclose a sign-in link.
    s.awaitingQuestion = false;
    stopWork(s, effects, {
      error: "This needs confirmation or sign-in outside this voice call. Do not claim success.",
    });
    return;
  }

  if (ev.reply.kind === "error") {
    s.awaitingQuestion = false;
    stopWork(s, effects, {
      error: "The assistant couldn't finish this request. Tell the caller; don't guess or retry.",
    });
    return;
  }

  // A natural-language question helps classify a short reply, but only
  // an actual eve question can enable interaction answer matching.
  s.awaitingQuestion = ev.reply.question === true;
  s.agentAskedQuestion = s.awaitingQuestion || /[?？]\s*$/.test(ev.reply.answer);

  const result: ToolResult = active.updatedFor
    ? { answer: ev.reply.answer, updatedFor: active.updatedFor }
    : { answer: ev.reply.answer };

  if (s.hold) {
    effects.push({ type: "timer.clear", id: "agentTimeout" });
    s.activeRequest = { ...active, pending: { result, source: ev.reply.source } };
  } else {
    settleActive(s, effects, result, ev.reply.source);
  }
}

function handleForwardResult(
  s: Draft,
  effects: ReducerEffect[],
  ev: Extract<ReducerEvent, { type: "classify.forward.result" }>,
): void {
  if (s.closed || s.ending) return;
  const check = s.earlyCheck;
  if (!check || check.token !== ev.token) return;
  effects.push({ type: "timer.clear", id: "forwardTimeout" });
  s.earlyCheck = undefined;

  const turn = s.turns.get(check.turnId);
  if (!turn || turn.handled || s.activeRequest || turn.phase !== "routing") return;
  if (!ev.forward) {
    updateTurn(s, turn.id, { phase: "done" });
    return;
  }

  startAgentRequest(s, effects, {
    turnId: turn.id,
    call: undefined,
    message: check.text,
    idempotencyKey: `speech:${turn.item ?? turn.id}`,
    item: turn.item,
  });
}

function handleOverlapResult(
  s: Draft,
  effects: ReducerEffect[],
  ev: Extract<ReducerEvent, { type: "classify.overlap.result" }>,
): void {
  if (s.closed || s.ending) return;

  if (s.liveResume?.phase === "classifying" && s.liveResume.token === ev.token) {
    const lr = s.liveResume;
    effects.push({ type: "timer.clear", id: "resumeTimeout" });
    if (ev.direction === "continue") {
      const backchannelTurn = s.turns.get(lr.textTurnId);
      if (backchannelTurn && backchannelTurn.answerSlot === "empty") {
        updateTurn(s, lr.textTurnId, { phase: "done", answerSlot: "dropped" });
      }
      performLiveResume(s, effects);
      return;
    }

    clearLiveResume(s, effects);
    cancelUtterance(s, effects, lr.utteranceId);

    if (ev.direction === "steer") {
      const steerTurn = s.turns.get(lr.textTurnId);
      if (steerTurn && !steerTurn.handled && !s.activeRequest) {
        startAgentRequest(s, effects, {
          turnId: steerTurn.id,
          call: undefined,
          message: lr.text,
          idempotencyKey: `speech:${steerTurn.item ?? steerTurn.id}`,
          item: steerTurn.item,
        });
      }
    }
    return;
  }

  const hold = s.hold;
  const active = s.activeRequest;
  if (!hold || hold.kind !== "text" || hold.phase !== "classifying" || hold.token !== ev.token || !active) {
    return;
  }
  effects.push({ type: "timer.clear", id: "overlapTimeout" });
  s.hold = undefined;

  if (ev.direction === "continue") {
    const overlapTurn = s.turns.get(hold.turnId);
    if (overlapTurn && overlapTurn.answerSlot === "empty") {
      updateTurn(s, hold.turnId, { phase: "done", answerSlot: "dropped" });
    }
    if (active.pending) {
      settleActive(s, effects, active.pending.result, active.pending.source);
    }
    return;
  }

  if (ev.direction === "cancel") {
    stopWork(s, effects, { cancelled: true });
    return;
  }

  if (ev.direction === "steer") {
    const prevCall = active.call;
    const prevId = active.displayId;
    const steerTurn = s.turns.get(hold.turnId);
    startAgentRequest(s, effects, {
      turnId: hold.turnId,
      call: prevCall,
      message: hold.words,
      idempotencyKey: `${prevId}:steer:${s.requests}`,
      item: steerTurn?.item,
      updatedFor: hold.words,
      reuseOpenCall: true,
    });
    return;
  }

  // Quiet or uncertain: withhold stale speech without cancelling tools.
  settleActive(s, effects, { cancelled: true });
}

function handleTimer(
  s: Draft,
  effects: ReducerEffect[],
  ev: Extract<ReducerEvent, { type: "timer" }>,
): void {
  if (s.closed || s.ending) return;

  switch (ev.id) {
    case "earlyCheck": {
      const check = s.earlyCheck;
      if (!check || check.phase !== "waiting" || check.token !== ev.token) return;
      const turn = s.turns.get(check.turnId);
      if (s.activeRequest || !turn || turn.handled || turn.phase !== "routing") {
        s.earlyCheck = undefined;
        return;
      }
      s.earlyCheck = { ...check, phase: "classifying" };
      effects.push({
        type: "classify.forward",
        token: check.token,
        speech: check.text,
        agentAskedQuestion: s.agentAskedQuestion,
      });
      effects.push({
        type: "timer.set",
        id: "forwardTimeout",
        ms: forwardTimeoutMs,
        token: check.token,
      });
      return;
    }

    case "forwardTimeout": {
      const check = s.earlyCheck;
      if (!check || check.phase !== "classifying" || check.token !== ev.token) return;
      s.earlyCheck = undefined;
      effects.push({ type: "classify.abort", kind: "forward" });
      const turn = s.turns.get(check.turnId);
      if (turn && turn.phase === "routing") updateTurn(s, turn.id, { phase: "done" });
      return;
    }

    case "overlap": {
      const hold = s.hold;
      const active = s.activeRequest;
      if (!hold || hold.token !== ev.token || !active) return;
      if (hold.kind === "text" && hold.phase === "debouncing" && s.config.hasOverlapClassifier) {
        startOverlapClassification(s, effects, hold.turnId, hold.words);
      } else {
        releaseHold(s, effects);
      }
      return;
    }

    case "overlapTimeout": {
      const hold = s.hold;
      if (!hold || hold.kind !== "text" || hold.phase !== "classifying" || hold.token !== ev.token) return;
      s.hold = undefined;
      effects.push({ type: "classify.abort", kind: "overlap" });
      settleActive(s, effects, { cancelled: true });
      return;
    }

    case "relayGrace": {
      const grace = s.relayGrace;
      if (!grace || grace.token !== ev.token) return;
      s.relayGrace = undefined;
      if (s.config.profile !== "relay") return;
      const turn = s.turns.get(grace.turnId);
      if (!turn || turn.answerSlot !== "ready" || !turn.ready) return;
      const text = "answer" in turn.ready.result ? turn.ready.result.answer : "I couldn't verify that.";
      s.pendingWritten = {
        turnId: turn.id,
        displayId: turn.ready.displayId,
        text,
        source: "answer" in turn.ready.result ? turn.ready.source : undefined,
      };
      scheduleOrEmitPendingWritten(s, effects);
      return;
    }

    case "floorWait": {
      const pending = s.pendingWritten;
      if (!pending || pending.floorWaitToken !== ev.token) return;
      if (s.openUtteranceId !== undefined) {
        s.pendingWritten = { ...pending, floorWaitToken: undefined };
        return;
      }
      emitWrittenNow(s, effects, pending);
      return;
    }

    case "agentTimeout": {
      const active = s.activeRequest;
      if (!active || active.requestId !== ev.token) return;
      s.awaitingQuestion = false;
      stopWork(s, effects, {
        error: "The assistant couldn't finish this request. Tell the caller; don't guess or retry.",
      });
      return;
    }

    case "resumeTimeout": {
      const lr = s.liveResume;
      if (!lr || lr.token !== ev.token) return;
      if (lr.phase === "waiting") {
        // Nothing transcribed after the sound: backchannel/noise -> resume.
        performLiveResume(s, effects);
        return;
      }
      if (lr.phase === "classifying") {
        const uttId = lr.utteranceId;
        clearLiveResume(s, effects);
        cancelUtterance(s, effects, uttId);
        return;
      }
      if (lr.phase === "suppressing") {
        s.liveResume = undefined;
        return;
      }
      // phase === "injecting": timed out waiting for resumed speech.
      if (lr.fencedSegment !== undefined) s.fencedSegment = lr.fencedSegment;
      s.liveResume = undefined;
      s.awaitingSpeechAfterResponse = false;
      if (lr.turnId > 0) {
        const turn = s.turns.get(lr.turnId);
        if (turn && turn.phase === "answering") updateTurn(s, lr.turnId, { phase: "done" });
      }
      return;
    }

    case "injectRace": {
      if (s.injectingResume && s.injectingResume.token === ev.token) {
        s.injectingResume = undefined;
      }
      return;
    }
  }
}

export function step(state: ReducerState, event: ReducerEvent): StepResult {
  const s: Draft = { ...state };
  const effects: ReducerEffect[] = [];

  switch (event.type) {
    case "upstream":
      handleUpstream(s, effects, event.event);
      break;
    case "client":
      handleClient(s, effects, event.event);
      break;
    case "agent.progress":
      handleAgentProgress(s, effects, event);
      break;
    case "agent.result":
      handleAgentResult(s, effects, event);
      break;
    case "classify.forward.result":
      handleForwardResult(s, effects, event);
      break;
    case "classify.overlap.result":
      handleOverlapResult(s, effects, event);
      break;
    case "timer":
      handleTimer(s, effects, event);
      break;
    case "session.close":
      finishCall(s, effects, true);
      break;
  }

  s.floor = deriveFloor(s);
  return { state: s, effects };
}
