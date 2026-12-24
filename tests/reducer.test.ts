import assert from "node:assert/strict";
import { test } from "node:test";
import { instructions, sendTool, sendToolName, sessionConfig } from "../agent/lib/conversation.ts";
import type { Profile, ServerEvent } from "../agent/lib/protocol.ts";
import {
  bigramDice,
  createInitialState,
  heardAnswer,
  messagesMatch,
  step,
  type ReducerConfig,
  type ReducerEffect,
  type ReducerEvent,
  type ReducerState,
  type TimerId,
  type ToolCall,
} from "../agent/lib/reducer.ts";
import { createUpstreamAdapter, type UpstreamEvent } from "../agent/lib/upstream.ts";
import { listFixtures, loadFixture, type Fixture } from "./fixtures.ts";

function makeCall(callId: string, message: string, name = sendToolName): ToolCall {
  return { callId, name, arguments: JSON.stringify({ message }) };
}

function up(event: UpstreamEvent): ReducerEvent {
  return { type: "upstream", event };
}

function feed(state: ReducerState, events: ReducerEvent[]): { state: ReducerState; effects: readonly ReducerEffect[] } {
  const effects: ReducerEffect[] = [];
  let s = state;
  for (const ev of events) {
    const res = step(s, ev);
    s = res.state;
    effects.push(...res.effects);
  }
  return { state: s, effects };
}

function toolResults(effects: readonly ReducerEffect[]) {
  return effects
    .filter((e): e is Extract<ReducerEffect, { type: "upstream.toolResult" }> => e.type === "upstream.toolResult")
    .map((e) => ({ id: e.callId, ...e.result }));
}

function clientEvents(effects: readonly ReducerEffect[]): ServerEvent[] {
  return effects
    .filter((e): e is Extract<ReducerEffect, { type: "client.event" }> => e.type === "client.event")
    .map((e) => e.event);
}

function findTimerSet(effects: readonly ReducerEffect[], id: TimerId) {
  return [...effects]
    .reverse()
    .find((e): e is Extract<ReducerEffect, { type: "timer.set" }> => e.type === "timer.set" && e.id === id);
}

function pcmBytes(samples: number, amp = 1000): Uint8Array {
  const buf = new Uint8Array(samples * 2);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < samples; i++) {
    view.setInt16(i * 2, i % 2 === 0 ? amp : -amp, true);
  }
  return buf;
}

test("conversation config matches relay and front profiles", () => {
  const frontTool = sendTool("front");
  const relayTool = sendTool("relay");
  assert.equal(frontTool.name, "send");
  assert.equal(relayTool.name, "send");
  assert.deepEqual(frontTool.parameters.required, ["message"]);
  assert.deepEqual(relayTool.parameters.required, ["message"]);
  assert.notEqual(instructions("front"), instructions("relay"));
  assert.match(instructions("relay"), /already delivered in writing/i);
  assert.doesNotMatch(instructions("front"), /Wait silently/i);
  const relayCfg = sessionConfig("relay", "Aoede");
  assert.equal(relayCfg.providerOptions, undefined);
});

test("step is pure, never mutates input state, and replays deterministically with no clock", () => {
  const s0 = createInitialState({ profile: "front", hasForwardClassifier: true, hasOverlapClassifier: true });
  const events: ReducerEvent[] = [
    up({ type: "ready" }),
    up({ type: "user.speech", phase: "start" }),
    up({ type: "user.text", item: "tr-1", text: "What time is my dentist?", final: true }),
    up({ type: "user.speech", phase: "end" }),
    { type: "classify.forward.result", token: 1, forward: true },
    up({ type: "tool.call", ...makeCall("c1", "What time is my dentist?") }),
    { type: "agent.result", requestId: "speech:tr-1", reply: { kind: "answer", answer: "Tomorrow at 9:40." } },
    up({ type: "speech.start", segment: 1 }),
    up({ type: "speech.text", segment: 1, text: "Tomorrow at 9:40." }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(960), voiced: true }),
    up({ type: "speech.end", segment: 1, reason: "done", transcript: "Tomorrow at 9:40." }),
  ];

  const run1 = feed(s0, events);
  const run2 = feed(s0, events);
  assert.deepEqual(run1.effects, run2.effects);
  assert.equal(s0.ready, false);
  assert.equal(s0.turns.size, 0);
  assert.equal(s0.utterances.size, 0);
  assert.equal(run1.state.floor, "idle");
  assert.equal(run1.state.turns.get(1)?.answerSlot, "spoken");
  assert.equal(run1.state.utterances.get(1)?.author, "agent");
  assert.equal(run1.state.utterances.get(1)?.role, "answer");
});

test("rejects malformed, oversized, or tool-specific calls before admission", () => {
  const s0 = createInitialState({ profile: "relay" });
  const { state, effects } = feed(s0, [
    up({ type: "tool.call", callId: "a", name: "web_search", arguments: JSON.stringify({ message: "hi" }) }),
    up({ type: "tool.call", callId: "b", name: "send", arguments: "{broken" }),
    up({ type: "tool.call", callId: "c", name: "send", arguments: JSON.stringify({ message: "   " }) }),
    up({ type: "tool.call", callId: "d", name: "send", arguments: JSON.stringify({ message: "a".repeat(4001) }) }),
  ]);
  assert.equal(
    effects.filter((e) => e.type === "agent.start").length,
    0,
  );
  const results = toolResults(effects);
  assert.equal(results.length, 4);
  for (const r of results) assert.ok("error" in r);
  assert.equal(state.requests, 0);
  assert.equal(state.sessionUsed, false);
});

test("enforces the 80-request limit and 45 s agent reply timeout", () => {
  let s = createInitialState({ profile: "relay" });
  for (let i = 1; i <= 80; i++) {
    const r1 = step(s, up({ type: "tool.call", ...makeCall(`c${i}`, `msg ${i}`) }));
    s = r1.state;
    assert.ok(r1.effects.some((e) => e.type === "agent.start"));
    const timer = findTimerSet(r1.effects, "agentTimeout");
    assert.equal(timer?.ms, 45_000);
    const r2 = step(s, { type: "agent.result", requestId: `c${i}`, reply: { kind: "answer", answer: "ok" } });
    s = r2.state;
  }

  // 81st request is rejected without admission.
  const r81 = step(s, up({ type: "tool.call", ...makeCall("c81", "one too many") }));
  assert.equal(r81.effects.filter((e) => e.type === "agent.start").length, 0);
  assert.deepEqual(toolResults(r81.effects), [
    { id: "c81", error: "Request limit reached. End this call to start a new one." },
  ]);

  // Timeout on an active request cancels the session and returns an error.
  const sT = createInitialState({ profile: "relay" });
  const started = step(sT, up({ type: "tool.call", ...makeCall("slow", "slow query") }));
  const timeoutTimer = findTimerSet(started.effects, "agentTimeout")!;
  assert.equal(timeoutTimer.ms, 45_000);
  const timedOut = step(started.state, { type: "timer", id: "agentTimeout", token: timeoutTimer.token });
  assert.ok(timedOut.effects.some((e) => e.type === "agent.cancelSession"));
  assert.ok(timedOut.effects.some((e) => e.type === "agent.abort" && e.requestId === "slow"));
  assert.deepEqual(toolResults(timedOut.effects), [
    { id: "slow", error: "The assistant couldn't finish this request. Tell the caller; don't guess or retry." },
  ]);
});

test("only final utterances start early, and a late Gemini call gets the cached answer exactly once", () => {
  for (const profile of ["front", "relay"] as const) {
    const s0 = createInitialState({ profile, hasForwardClassifier: true });
    // Non-final hypothesis does not trigger classification.
    const r1 = step(s0, up({ type: "user.text", item: "tr-1", text: "Who won the", final: false }));
    assert.equal(r1.effects.filter((e) => e.type === "classify.forward").length, 0);
    assert.equal(findTimerSet(r1.effects, "earlyCheck"), undefined);

    // Final utterance triggers forward check (immediate in front, 250 ms timer in relay).
    let { state: s, effects } = step(
      r1.state,
      up({ type: "user.text", item: "tr-1", text: "Who on the 2026 NBA Finals?", final: true }),
    );
    if (profile === "relay") {
      const t = findTimerSet(effects, "earlyCheck")!;
      assert.equal(t.ms, 250);
      ({ state: s, effects } = step(s, { type: "timer", id: "earlyCheck", token: t.token }));
    }
    const cls = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
    assert.ok(cls);

    ({ state: s, effects } = step(s, { type: "classify.forward.result", token: cls.token, forward: true }));
    const started = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
    assert.equal(started.idempotencyKey, "speech:tr-1");

    // Agent finishes before Gemini calls send; source is NOT published yet.
    ({ state: s, effects } = step(s, {
      type: "agent.result",
      requestId: started.requestId,
      reply: { kind: "answer", answer: "The Knicks won.", source: "https://nba.com/finals" },
    }));
    assert.equal(s.turns.get(1)?.answerSlot, "ready");
    assert.deepEqual(toolResults(effects), []);
    const agentDone = clientEvents(effects).find((e) => e.type === "agent");
    assert.deepEqual(agentDone, { type: "agent", id: "speech:tr-1", state: "done" });

    // Late send (with corrected ASR typo "won" vs "on") claims cached answer and publishes source now.
    ({ state: s, effects } = step(s, up({ type: "tool.call", ...makeCall("late", "Who won the 2026 NBA Finals?") })));
    assert.equal(effects.filter((e) => e.type === "agent.start").length, 0);
    assert.deepEqual(toolResults(effects), [{ id: "late", answer: "The Knicks won." }]);
    assert.equal(s.turns.get(1)?.answerSlot, "spoken");
    assert.deepEqual(
      clientEvents(effects).find((e) => e.type === "agent"),
      { type: "agent", id: "speech:tr-1", state: "done", source: "https://nba.com/finals" },
    );

    // A second send for the same turn cannot claim the answer a second time.
    const dup = step(s, up({ type: "tool.call", ...makeCall("late-2", "Who won the 2026 NBA Finals?") }));
    assert.deepEqual(toolResults(dup.effects), [{ id: "late-2", cancelled: true }]);
    assert.equal(dup.effects.filter((e) => e.type === "agent.start").length, 0);
  }
});

test("a real function call joins an in-flight question instead of running the tools twice", () => {
  const s0 = createInitialState({ profile: "front", hasForwardClassifier: true });
  let { state: s, effects } = step(
    s0,
    up({ type: "user.text", item: "tr-1", text: "Who won?", final: true }),
  );
  const cls = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: cls.token, forward: true }));
  const started = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;

  // Native tool call arrives while early-start is still in flight.
  ({ state: s, effects } = step(s, up({ type: "tool.call", ...makeCall("actual", "Who won?") })));
  assert.equal(effects.filter((e) => e.type === "agent.start").length, 0);
  assert.deepEqual(toolResults(effects), []);

  // Agent finishes and answers the bound call directly.
  ({ state: s, effects } = step(s, {
    type: "agent.result",
    requestId: started.requestId,
    reply: { kind: "answer", answer: "answer" },
  }));
  assert.deepEqual(toolResults(effects), [{ id: "actual", answer: "answer" }]);
  assert.equal(s.turns.get(1)?.answerSlot, "spoken");
});

test("front: an unclaimed reply stays claimable until the next user turn drops it, never writes or cuts audio, and withholds unpublished sources", () => {
  const s0 = createInitialState({ profile: "front", hasForwardClassifier: true });
  let { state: s, effects } = step(
    s0,
    up({ type: "user.text", item: "tr-1", text: "What's the capital of Australia?", final: true }),
  );
  // Gemini speaks its own answer concurrently.
  ({ state: s } = step(s, up({ type: "speech.start", segment: 1 })));
  ({ state: s } = step(s, up({ type: "speech.audio", segment: 1, pcm: pcmBytes(960), voiced: true })));

  const cls = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: cls.token, forward: true }));
  const started = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;

  // Eve returns an answer with a source, but Gemini never calls send.
  ({ state: s, effects } = step(s, {
    type: "agent.result",
    requestId: started.requestId,
    reply: { kind: "answer", answer: "Canberra.", source: "https://example.com/au" },
  }));

  // No relayGrace timer, no written utterance, no utterance.cancel, no source published!
  assert.equal(findTimerSet(effects, "relayGrace"), undefined);
  assert.equal(clientEvents(effects).some((e) => e.type === "utterance.cancel"), false);
  assert.equal(clientEvents(effects).some((e) => e.type === "utterance.start" && e.written), false);
  assert.equal(clientEvents(effects).some((e) => e.type === "agent" && e.source !== undefined), false);
  assert.equal(s.turns.get(1)?.answerSlot, "ready");
  // Ongoing Gemini speech is completely untouched.
  assert.equal(s.openUtteranceId, 1);

  ({ state: s, effects } = step(s, up({ type: "speech.end", segment: 1, reason: "done", transcript: "It's Canberra." })));
  assert.equal(clientEvents(effects).some((e) => e.type === "utterance.start" && e.written), false);
  assert.equal(s.turns.get(1)?.answerSlot, "ready");

  // A non-substantive utterance does NOT drop Turn 1's ready answer.
  ({ state: s, effects } = step(s, up({ type: "user.text", item: "tr-2", text: "Thanks!", final: true })));
  const cls2 = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: cls2.token, forward: false }));
  assert.equal(s.turns.get(1)?.answerSlot, "ready");

  // Next real user turn (forwarded by classifier) supersedes Turn 1 -> answer slot becomes dropped.
  ({ state: s, effects } = step(s, up({ type: "user.text", item: "tr-3", text: "What about Japan?", final: true })));
  const cls3 = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: cls3.token, forward: true }));
  assert.equal(s.turns.get(1)?.answerSlot, "dropped");
  assert.equal(s.turns.get(1)?.phase, "superseded");
  assert.equal(clientEvents(effects).some((e) => e.type === "utterance.start" && e.written), false);
});

test("relay: an unclaimed reply queues a written utterance until the floor is free, never cuts audio, and tells a late send not to repeat it", () => {
  const s0 = createInitialState({ profile: "relay", hasForwardClassifier: true });
  let { state: s, effects } = step(
    s0,
    up({ type: "user.text", item: "tr-1", text: "Confirm my booking", final: true }),
  );
  const checkTimer = findTimerSet(effects, "earlyCheck")!;
  ({ state: s, effects } = step(s, { type: "timer", id: "earlyCheck", token: checkTimer.token }));
  const cls = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: cls.token, forward: true }));
  const started = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;

  // Gemini happens to be speaking an acknowledgement while eve finishes.
  ({ state: s } = step(s, up({ type: "speech.start", segment: 1 })));
  ({ state: s } = step(s, up({ type: "speech.audio", segment: 1, pcm: pcmBytes(4800), voiced: true })));

  ({ state: s, effects } = step(s, {
    type: "agent.result",
    requestId: started.requestId,
    reply: { kind: "answer", answer: "Confirmed by eve", source: "https://example.com/ok" },
  }));
  const grace = findTimerSet(effects, "relayGrace")!;
  assert.equal(grace.ms, 1800);

  // Grace expires while utterance 1 is STILL open: must NOT cancel or emit written yet!
  ({ state: s, effects } = step(s, { type: "timer", id: "relayGrace", token: grace.token }));
  assert.equal(clientEvents(effects).some((e) => e.type === "utterance.cancel"), false);
  assert.equal(clientEvents(effects).some((e) => e.type === "utterance.start" && e.written), false);
  assert.equal(s.turns.get(1)?.answerSlot, "ready");

  // Utterance 1 seals with 4800 samples unheard by client -> arms bounded floorWait, still waits!
  ({ state: s, effects } = step(s, up({ type: "speech.end", segment: 1, reason: "done" })));
  assert.equal(clientEvents(effects).some((e) => e.type === "utterance.start" && e.written), false);
  const floorWait = findTimerSet(effects, "floorWait");
  assert.ok(floorWait && floorWait.ms >= 1500);

  // Client reports playhead finished -> floor is now free -> written utterance emits immediately!
  ({ state: s, effects } = step(s, { type: "client", event: { type: "playhead", id: 1, sample: 4800, done: true } }));
  const evs = clientEvents(effects);
  const startEv = evs.find((e) => e.type === "utterance.start" && e.written);
  assert.deepEqual(startEv, {
    type: "utterance.start",
    id: 2,
    turn: 1,
    author: "agent",
    role: "answer",
    written: true,
  });
  assert.deepEqual(
    evs.find((e) => e.type === "utterance.text"),
    { type: "utterance.text", id: 2, at: 0, text: "Confirmed by eve" },
  );
  assert.deepEqual(
    evs.find((e) => e.type === "utterance.end"),
    { type: "utterance.end", id: 2, samples: 0 },
  );
  assert.deepEqual(
    evs.find((e) => e.type === "agent"),
    { type: "agent", id: "speech:tr-1", state: "done", source: "https://example.com/ok" },
  );
  assert.equal(s.turns.get(1)?.answerSlot, "written");
  assert.deepEqual(toolResults(effects), []);

  // A late send for Turn 1 is told it was already delivered in writing and does not re-run eve.
  const late = step(s, up({ type: "tool.call", ...makeCall("late-call", "Confirm my booking") }));
  assert.equal(late.effects.filter((e) => e.type === "agent.start").length, 0);
  const lateResults = toolResults(late.effects);
  assert.equal(lateResults.length, 1);
  assert.equal((lateResults[0] as { delivered?: string }).delivered, "written");
  assert.equal(late.state.answeringTurnId, undefined);
  assert.equal(heardAnswer(s, 1), "Confirmed by eve");
});

test("relay: bounded floorWait emits queued written utterance if a silent client never sends playhead acks", () => {
  const s0 = createInitialState({ profile: "relay", hasForwardClassifier: true });
  let { state: s, effects } = step(s0, up({ type: "user.text", item: "tr-1", text: "Check status", final: true }));
  const checkTimer = findTimerSet(effects, "earlyCheck")!;
  ({ state: s, effects } = step(s, { type: "timer", id: "earlyCheck", token: checkTimer.token }));
  const cls = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: cls.token, forward: true }));
  const started = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;

  // Sealed utterance with unheard audio, silent client sends no playhead.
  ({ state: s } = step(s, up({ type: "speech.start", segment: 1 })));
  ({ state: s } = step(s, up({ type: "speech.audio", segment: 1, pcm: pcmBytes(2400), voiced: true })));
  ({ state: s } = step(s, up({ type: "speech.end", segment: 1, reason: "done" })));

  ({ state: s, effects } = step(s, {
    type: "agent.result",
    requestId: started.requestId,
    reply: { kind: "answer", answer: "All systems operational." },
  }));
  const grace = findTimerSet(effects, "relayGrace")!;
  ({ state: s, effects } = step(s, { type: "timer", id: "relayGrace", token: grace.token }));
  const floorWait = findTimerSet(effects, "floorWait")!;
  assert.ok(floorWait);

  // Bounded wait fires -> written utterance emits cleanly.
  ({ state: s, effects } = step(s, { type: "timer", id: "floorWait", token: floorWait.token }));
  assert.ok(clientEvents(effects).some((e) => e.type === "utterance.start" && e.written));
  assert.equal(s.turns.get(1)?.answerSlot, "written");
});

test("relay native calls bypass classification and a new utterance cancels any stale fallback", () => {
  const s0 = createInitialState({ profile: "relay", hasForwardClassifier: true });
  let { state: s, effects } = step(s0, up({ type: "user.text", item: "live", text: "Which one?", final: true }));
  const checkTimer = findTimerSet(effects, "earlyCheck")!;
  assert.equal(checkTimer.ms, 250);

  // Native tool call arrives immediately and cancels the early check.
  ({ state: s, effects } = step(s, up({ type: "tool.call", ...makeCall("native", "Which one?") })));
  assert.ok(effects.some((e) => e.type === "timer.clear" && e.id === "earlyCheck"));
  // Even if the stale timer fires, no classifier is invoked.
  const stale = step(s, { type: "timer", id: "earlyCheck", token: checkTimer.token });
  assert.equal(stale.effects.filter((e) => e.type === "classify.forward").length, 0);

  ({ state: s } = step(s, {
    type: "agent.result",
    requestId: "native",
    reply: { kind: "answer", answer: "First one." },
  }));

  // Turn 2 starts early and finishes unclaimed, then a real Turn 3 arrives before relayGrace fires.
  ({ state: s, effects } = step(s, up({ type: "user.text", item: "tr-2", text: "Who won?", final: true })));
  const t2 = findTimerSet(effects, "earlyCheck")!;
  ({ state: s, effects } = step(s, { type: "timer", id: "earlyCheck", token: t2.token }));
  const cls = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: cls.token, forward: true }));
  const started = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
  ({ state: s, effects } = step(s, {
    type: "agent.result",
    requestId: started.requestId,
    reply: { kind: "answer", answer: "Stale answer" },
  }));
  const grace = findTimerSet(effects, "relayGrace")!;

  ({ state: s, effects } = step(s, up({ type: "user.text", item: "next", text: "Never mind, check Tokyo instead", final: true })));
  const t3 = findTimerSet(effects, "earlyCheck")!;
  ({ state: s, effects } = step(s, { type: "timer", id: "earlyCheck", token: t3.token }));
  const cls3 = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: cls3.token, forward: true }));
  assert.ok(effects.some((e) => e.type === "timer.clear" && e.id === "relayGrace"));
  assert.equal(s.turns.get(2)?.answerSlot, "dropped");

  // Stale grace timer does nothing.
  const afterGrace = step(s, { type: "timer", id: "relayGrace", token: grace.token });
  assert.equal(clientEvents(afterGrace.effects).some((e) => e.type === "utterance.start" && e.written), false);
});

test("relay holds a reply that finishes mid-speech and drops it on redirection without cancelling work", () => {
  const s0 = createInitialState({ profile: "relay" });
  let { state: s, effects } = feed(s0, [
    up({ type: "user.text", item: "1", text: "New York", final: true }),
    up({ type: "tool.call", ...makeCall("a", "New York") }),
    up({ type: "user.speech", phase: "start" }),
  ]);
  assert.equal(s.floor, "overlap");

  // Agent result arrives while user is talking -> held, not sent upstream.
  ({ state: s, effects } = step(s, {
    type: "agent.result",
    requestId: "a",
    reply: { kind: "answer", answer: "New York" },
  }));
  assert.deepEqual(toolResults(effects), []);

  // User redirects with a new request.
  ({ state: s, effects } = feed(s, [
    up({ type: "user.text", item: "2", text: "Actually, Tokyo", final: true }),
    up({ type: "user.speech", phase: "end" }),
    up({ type: "tool.call", ...makeCall("b", "Tokyo") }),
  ]));
  assert.equal(effects.some((e) => e.type === "agent.cancelSession"), false);
  assert.deepEqual(toolResults(effects), [{ id: "a", cancelled: true }]);

  ({ state: s, effects } = step(s, {
    type: "agent.result",
    requestId: "b",
    reply: { kind: "answer", answer: "Tokyo" },
  }));
  assert.deepEqual(toolResults(effects), [{ id: "b", answer: "Tokyo" }]);
});

test("front allows revisions of the current utterance and keeps working through mm-hmm", () => {
  const s0 = createInitialState({ profile: "front", hasOverlapClassifier: true });
  let { state: s, effects } = feed(s0, [
    up({ type: "user.text", item: "1", text: "Actually", final: false }),
    up({ type: "tool.call", ...makeCall("a", "Actually, New York") }),
    // Revision of the same item must not hold or classify.
    up({ type: "user.text", item: "1", text: "Actually, New York", final: false }),
  ]);
  assert.equal(s.hold, undefined);

  // Separate backchannel item holds the finished answer until debounced classification says continue.
  ({ state: s, effects } = step(s, up({ type: "user.text", item: "2", text: "Mm-hmm.", final: false })));
  const debounce = findTimerSet(effects, "overlap")!;
  assert.equal(debounce.ms, 850);

  ({ state: s, effects } = step(s, {
    type: "agent.result",
    requestId: "a",
    reply: { kind: "answer", answer: "result" },
  }));
  assert.deepEqual(toolResults(effects), []);

  ({ state: s, effects } = step(s, { type: "timer", id: "overlap", token: debounce.token }));
  const cls = effects.find((e): e is Extract<ReducerEffect, { type: "classify.overlap" }> => e.type === "classify.overlap")!;
  ({ state: s, effects } = step(s, { type: "classify.overlap.result", token: cls.token, direction: "continue" }));
  assert.deepEqual(toolResults(effects), [{ id: "a", answer: "result" }]);
  assert.equal(effects.some((e) => e.type === "agent.cancelSession"), false);
});

test("a stable correction steers the open call exactly once, preserves turn attribution, and cancels duplicate send", () => {
  const s0 = createInitialState({ profile: "front", hasOverlapClassifier: true });
  let { state: s, effects } = feed(s0, [
    up({ type: "user.text", item: "1", text: "Paris", final: false }),
    up({ type: "tool.call", ...makeCall("a", "Paris") }),
    up({ type: "user.text", item: "2", text: "Actually", final: false }),
  ]);
  const firstTimer = findTimerSet(effects, "overlap")!;

  // Revision resets the debounce timer with a new token.
  ({ state: s, effects } = step(s, up({ type: "user.text", item: "2", text: "Actually, Rome", final: false })));
  const secondTimer = findTimerSet(effects, "overlap")!;
  assert.notEqual(secondTimer.token, firstTimer.token);

  // Stale first timer is ignored.
  assert.equal(
    step(s, { type: "timer", id: "overlap", token: firstTimer.token }).effects.length,
    0,
  );

  // Second timer fires -> overlap classifier says steer -> reuses call "a" for Turn 2!
  ({ state: s, effects } = step(s, { type: "timer", id: "overlap", token: secondTimer.token }));
  const cls = effects.find((e): e is Extract<ReducerEffect, { type: "classify.overlap" }> => e.type === "classify.overlap")!;
  ({ state: s, effects } = step(s, { type: "classify.overlap.result", token: cls.token, direction: "steer" }));
  const steered = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
  assert.equal(steered.message, "Actually, Rome");
  assert.equal(s.turns.get(1)?.phase, "superseded");
  assert.equal(s.turns.get(1)?.answerSlot, "dropped");
  assert.equal(s.turns.get(2)?.redirected, true);

  ({ state: s, effects } = step(s, {
    type: "agent.result",
    requestId: steered.requestId,
    reply: { kind: "answer", answer: "Rome details" },
  }));
  assert.deepEqual(toolResults(effects), [
    { id: "a", answer: "Rome details", updatedFor: "Actually, Rome" },
  ]);
  assert.equal(s.turns.get(2)?.answerSlot, "spoken");

  // Speech after the steered tool result is attributed to Turn 2, author: "agent".
  ({ state: s, effects } = step(s, up({ type: "speech.start", segment: 1 })));
  assert.deepEqual(clientEvents(effects)[0], {
    type: "utterance.start",
    id: 1,
    turn: 2,
    author: "agent",
    role: "answer",
  });

  // If Gemini also sends a tool call for item "2", it gets cancelled without re-running eve.
  const late = step(s, up({ type: "tool.call", ...makeCall("b", "Actually, Rome") }));
  assert.equal(late.effects.filter((e) => e.type === "agent.start").length, 0);
  assert.deepEqual(toolResults(late.effects), [{ id: "b", cancelled: true }]);
});

test("overlap quiet and overlap timeout withhold stale speech without cancelling the session", () => {
  for (const mode of ["quiet", "timeout"] as const) {
    const s0 = createInitialState({ profile: "front", hasOverlapClassifier: true });
    let { state: s, effects } = feed(s0, [
      up({ type: "user.text", item: "1", text: "Find flights", final: true }),
      up({ type: "tool.call", ...makeCall("a", "Find flights") }),
      up({ type: "user.text", item: "2", text: "Hold on a sec", final: true }),
    ]);
    const cls = effects.find((e): e is Extract<ReducerEffect, { type: "classify.overlap" }> => e.type === "classify.overlap")!;
    const timeout = findTimerSet(effects, "overlapTimeout")!;
    if (mode === "quiet") {
      ({ state: s, effects } = step(s, { type: "classify.overlap.result", token: cls.token, direction: "quiet" }));
    } else {
      ({ state: s, effects } = step(s, { type: "timer", id: "overlapTimeout", token: timeout.token }));
      assert.ok(effects.some((e) => e.type === "classify.abort" && e.kind === "overlap"));
    }
    assert.deepEqual(toolResults(effects), [{ id: "a", cancelled: true }]);
    assert.equal(effects.some((e) => e.type === "agent.cancelSession"), false);
  }
});

test("bigramDice and messagesMatch are language-agnostic and cleanly separate true pairs from garbled ASR and distinct turns", () => {
  // Exact, punctuation/case, contractions, minor ASR slips, and multilingual text match (>= 0.8).
  assert.equal(messagesMatch("What's the capital of Australia?", "What is the capital of Australia?"), true);
  assert.equal(messagesMatch("Who on the 2026 NBA Finals?", "Who won the 2026 NBA Finals?"), true);
  assert.equal(
    messagesMatch("What time is my dentist appointment tomorrow?", "When is my dentist appointment tomorrow"),
    true,
  );
  assert.equal(
    messagesMatch("Tell me the history of the Brooklyn Bridge in detail.", "Tell me the history of the Brooklyn Bridge."),
    true,
  );
  assert.equal(messagesMatch("Actually, make it Sunday instead.", "Make it Sunday instead."), true);
  assert.equal(messagesMatch("What city and date did I tell you?", "What city and day did I tell you?"), true);
  assert.equal(
    messagesMatch(
      "Recommend one sentence invitation using our meeting details.",
      "Write a one-sentence invitation using our meeting details.",
    ),
    true,
  );
  // Multilingual without spaces (Japanese) and single-character exact matches.
  assert.equal(bigramDice("東京の明日の天気は？", "東京の明日の天気は。"), 1);
  assert.equal(messagesMatch("東京の明日の天気は？", "東京の明日の天気は。"), true);
  assert.equal(messagesMatch("東京の明日の天気は？", "大阪のレストランを予約して。"), false);
  assert.equal(messagesMatch("1", "1"), true);
  assert.equal(messagesMatch("1", "2"), false);

  // Garbled ASR and distinct questions do NOT match (< 0.8).
  assert.equal(messagesMatch("Website and day did I tell you?", "What city and day did I tell you?"), false);
  assert.equal(messagesMatch("Actually, make a template.", "Actually, make it Sunday instead."), false);
  assert.equal(messagesMatch("What's the capital of Australia?", "What's the capital of France?"), false);
  assert.equal(messagesMatch("What's the capital of Australia?", "What's the weather in Tokyo?"), false);
  assert.equal(messagesMatch("Book the flight to Paris", "Book the flight to Rome"), false);
  assert.equal(
    messagesMatch("Tell me the history of the Brooklyn Bridge in detail.", "Actually, tell me about the Golden Gate Bridge instead."),
    false,
  );
  assert.equal(messagesMatch("What time is my dentist appointment tomorrow?", "Mm-hmm."), false);
  assert.equal(messagesMatch("Tell me the history of the Brooklyn Bridge in detail.", "Yeah, okay."), false);
});

test("repeating the same question later in the call starts a fresh request in both profiles, including after a written delivery in relay", () => {
  // 1. Relay: Turn 1 written without a send; later Turn 2 (and Turn 3 after another turn) asking the same question run fresh!
  const sRelay = createInitialState({ profile: "relay", hasForwardClassifier: true });
  let { state: sr, effects: er } = step(
    sRelay,
    up({ type: "user.text", item: "tr-1", text: "What is my flight status?", final: true }),
  );
  const t1 = findTimerSet(er, "earlyCheck")!;
  ({ state: sr, effects: er } = step(sr, { type: "timer", id: "earlyCheck", token: t1.token }));
  const c1 = er.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: sr, effects: er } = step(sr, { type: "classify.forward.result", token: c1.token, forward: true }));
  const start1 = er.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
  ({ state: sr, effects: er } = step(sr, {
    type: "agent.result",
    requestId: start1.requestId,
    reply: { kind: "answer", answer: "On time." },
  }));
  const grace = findTimerSet(er, "relayGrace")!;
  ({ state: sr, effects: er } = step(sr, { type: "timer", id: "relayGrace", token: grace.token }));
  assert.equal(sr.turns.get(1)?.answerSlot, "written");

  // Caller repeats the exact same question as a new turn -> must NOT be told "already delivered in writing"!
  ({ state: sr, effects: er } = feed(sr, [
    up({ type: "user.text", item: "tr-2", text: "What is my flight status?", final: true }),
    up({ type: "tool.call", ...makeCall("call-2", "What is my flight status?") }),
  ]));
  assert.equal(er.filter((e) => e.type === "agent.start").length, 1);
  assert.deepEqual(toolResults(er), []);
  ({ state: sr, effects: er } = step(sr, {
    type: "agent.result",
    requestId: "call-2",
    reply: { kind: "answer", answer: "Now delayed 20 minutes." },
  }));
  assert.deepEqual(toolResults(er), [{ id: "call-2", answer: "Now delayed 20 minutes." }]);

  // And after another turn, repeating the original written question again is still a fresh request (never scans history).
  ({ state: sr, effects: er } = feed(sr, [
    up({ type: "user.text", item: "tr-3", text: "What gate is it?", final: true }),
    up({ type: "tool.call", ...makeCall("call-3", "What gate is it?") }),
    { type: "agent.result", requestId: "call-3", reply: { kind: "answer", answer: "Gate B12." } },
    up({ type: "user.text", item: "tr-4", text: "What is my flight status?", final: true }),
    up({ type: "tool.call", ...makeCall("call-4", "What is my flight status?") }),
  ]));
  assert.equal(
    er.filter((e) => e.type === "agent.start" && e.message === "What is my flight status?").length,
    1,
  );
  assert.equal(
    toolResults(er).some((r) => "delivered" in r),
    false,
  );

  // 2. Front: Turn 1 answered (or dropped), Turn 2 asks another question, Turn 3 repeats Turn 1 -> fresh request!
  const sFront = createInitialState({ profile: "front", hasForwardClassifier: true });
  let { state: sf, effects: ef } = feed(sFront, [
    up({ type: "user.text", item: "f-1", text: "What is my flight status?", final: true }),
    up({ type: "tool.call", ...makeCall("fc-1", "What is my flight status?") }),
    { type: "agent.result", requestId: "fc-1", reply: { kind: "answer", answer: "On time." } },
    up({ type: "user.text", item: "f-2", text: "What gate is it?", final: true }),
    up({ type: "tool.call", ...makeCall("fc-2", "What gate is it?") }),
    { type: "agent.result", requestId: "fc-2", reply: { kind: "answer", answer: "Gate B12." } },
    up({ type: "user.text", item: "f-3", text: "What is my flight status?", final: true }),
    up({ type: "tool.call", ...makeCall("fc-3", "What is my flight status?") }),
  ]);
  assert.equal(
    ef.filter((e) => e.type === "agent.start" && e.requestId === "fc-3").length,
    1,
  );
  ({ state: sf, effects: ef } = step(sf, {
    type: "agent.result",
    requestId: "fc-3",
    reply: { kind: "answer", answer: "Boarding now." },
  }));
  assert.deepEqual(toolResults(ef), [{ id: "fc-3", answer: "Boarding now." }]);
});

test("garbled ASR transcript that differs materially from Gemini send starts a fresh request with Gemini wording", () => {
  const s0 = createInitialState({ profile: "front", hasForwardClassifier: true });
  let { state: s, effects } = step(
    s0,
    up({ type: "user.text", item: "tr-1", text: "Website and day did I tell you?", final: true }),
  );
  const fwd = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: fwd.token, forward: true }));
  const start1 = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
  ({ state: s } = step(s, {
    type: "agent.result",
    requestId: start1.requestId,
    reply: { kind: "answer", answer: "I don't have a website on file." },
  }));

  // Gemini sends its accurate hearing -> Dice 0.723 < 0.8 -> drops garbled early answer, asks eve with Gemini's wording!
  ({ state: s, effects } = step(
    s,
    up({ type: "tool.call", ...makeCall("c1", "What city and day did I tell you?") }),
  ));
  assert.equal(s.turns.get(1)?.answerSlot, "dropped");
  const start2 = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
  assert.equal(start2.message, "What city and day did I tell you?");
});

test("backchannel during in-flight early start is classified continue and late send joins without asking eve twice", () => {
  const s0 = createInitialState({ profile: "front", hasForwardClassifier: true, hasOverlapClassifier: true });
  let { state: s, effects } = step(
    s0,
    up({ type: "user.text", item: "tr-1", text: "What time is my dentist appointment tomorrow?", final: true }),
  );
  const fwd = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: fwd.token, forward: true }));
  const started = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
  assert.equal(started.idempotencyKey, "speech:tr-1");

  // Backchannel arrives while early start is still in flight -> becomes currentTurn -> classified continue.
  ({ state: s, effects } = step(s, up({ type: "user.text", item: "tr-2", text: "Mm-hmm.", final: true })));
  assert.equal(s.currentTurnId, 2);
  const ov = effects.find((e): e is Extract<ReducerEffect, { type: "classify.overlap" }> => e.type === "classify.overlap")!;
  ({ state: s, effects } = step(s, { type: "classify.overlap.result", token: ov.token, direction: "continue" }));
  assert.equal(s.turns.get(2)?.phase, "done");
  assert.equal(s.activeRequest?.turnId, 1);

  // Late send for the original question arrives -> joins Turn 1 instead of restarting eve!
  ({ state: s, effects } = step(
    s,
    up({ type: "tool.call", ...makeCall("late-call", "What time is my dentist appointment tomorrow?") }),
  ));
  assert.equal(effects.filter((e) => e.type === "agent.start").length, 0);
  assert.deepEqual(toolResults(effects), []);

  // Eve finishes -> delivers answer to late-call for Turn 1; eve was only called once.
  ({ state: s, effects } = step(s, {
    type: "agent.result",
    requestId: started.requestId,
    reply: { kind: "answer", answer: "Tomorrow at 9:40 with Dr. Alvarez." },
  }));
  assert.deepEqual(toolResults(effects), [{ id: "late-call", answer: "Tomorrow at 9:40 with Dr. Alvarez." }]);
  assert.equal(s.requests, 1);
  assert.equal(s.turns.get(1)?.answerSlot, "spoken");
});

test("non-substantive item after ready answer preserves cache so late send claims it", () => {
  const s0 = createInitialState({ profile: "front", hasForwardClassifier: true, hasOverlapClassifier: true });
  let { state: s, effects } = step(
    s0,
    up({ type: "user.text", item: "tr-1", text: "What time is my dentist appointment tomorrow?", final: true }),
  );
  const fwd1 = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: fwd1.token, forward: true }));
  const started = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;

  ({ state: s, effects } = step(s, {
    type: "agent.result",
    requestId: started.requestId,
    reply: { kind: "answer", answer: "Tomorrow at 9:40.", source: "https://calendar.example/1" },
  }));
  assert.equal(s.turns.get(1)?.answerSlot, "ready");

  // Non-substantive utterance arrives -> classified local (forward: false) -> Turn 1 stays ready!
  ({ state: s, effects } = step(s, up({ type: "user.text", item: "tr-2", text: "Thanks.", final: true })));
  assert.equal(s.currentTurnId, 2);
  const fwd2 = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: fwd2.token, forward: false }));
  assert.equal(s.turns.get(1)?.answerSlot, "ready");

  // Late send for Turn 1 claims Turn 1's cached answer and publishes its source.
  ({ state: s, effects } = step(
    s,
    up({ type: "tool.call", ...makeCall("late-claim", "What time is my dentist appointment tomorrow?") }),
  ));
  assert.equal(effects.filter((e) => e.type === "agent.start").length, 0);
  assert.deepEqual(toolResults(effects), [{ id: "late-claim", answer: "Tomorrow at 9:40." }]);
  assert.deepEqual(
    clientEvents(effects).find((e) => e.type === "agent"),
    { type: "agent", id: "speech:tr-1", state: "done", source: "https://calendar.example/1" },
  );
  assert.equal(s.turns.get(1)?.answerSlot, "spoken");
  assert.equal(s.requests, 1);
});

test("a send for a genuinely new question never claims an older ready answer", () => {
  const s0 = createInitialState({ profile: "front", hasForwardClassifier: true });
  let { state: s, effects } = step(
    s0,
    up({ type: "user.text", item: "tr-1", text: "What's the capital of Australia?", final: true }),
  );
  const fwd = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s, effects } = step(s, { type: "classify.forward.result", token: fwd.token, forward: true }));
  const started = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
  ({ state: s } = step(s, {
    type: "agent.result",
    requestId: started.requestId,
    reply: { kind: "answer", answer: "Canberra." },
  }));
  assert.equal(s.turns.get(1)?.answerSlot, "ready");

  // Send arrives for a totally different question (even with no intervening user.text).
  ({ state: s, effects } = step(
    s,
    up({ type: "tool.call", ...makeCall("new-q", "What's the capital of France?") }),
  ));
  assert.deepEqual(toolResults(effects), []);
  assert.equal(s.turns.get(1)?.answerSlot, "dropped");
  assert.equal(s.turns.get(1)?.phase, "superseded");
  const nextStart = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
  assert.equal(nextStart.message, "What's the capital of France?");
  assert.equal(s.requests, 2);
});

test("answer delivered when nothing is open attributes all subsequent utterances of that turn as agent and tracks heardAnswer", () => {
  const s0 = createInitialState({ profile: "front", hasForwardClassifier: true });
  let { state: s, effects } = feed(s0, [
    up({ type: "ready" }),
    up({ type: "user.text", item: "tr-1", text: "What time is my dentist?", final: true }),
    up({ type: "tool.call", ...makeCall("c1", "What time is my dentist?") }),
    { type: "agent.result", requestId: "c1", reply: { kind: "answer", answer: "Tomorrow at 9:40 on Pine Street." } },
  ]);
  assert.deepEqual(s.turns.get(1)?.delivery, { kind: "next", afterUtteranceId: 0 });
  assert.equal(s.answeringTurnId, 1);
  assert.equal(s.floor, "assistant");

  // First answer utterance starts as agent/answer; speech.afterResponse waits for first voiced audio (not text or silence).
  ({ state: s, effects } = step(s, up({ type: "speech.start", segment: 1 })));
  assert.deepEqual(clientEvents(effects)[0], {
    type: "utterance.start",
    id: 1,
    turn: 1,
    author: "agent",
    role: "answer",
  });
  ({ state: s, effects } = step(s, up({ type: "speech.text", segment: 1, text: "Tomorrow at 9:40." })));
  assert.equal(effects.some((e) => e.type === "mark" && e.stage === "speech.afterResponse"), false);
  ({ state: s, effects } = step(s, up({ type: "speech.audio", segment: 1, pcm: pcmBytes(960, 0), voiced: false })));
  assert.equal(effects.some((e) => e.type === "mark" && e.stage === "speech.afterResponse"), false);
  ({ state: s, effects } = step(s, up({ type: "speech.audio", segment: 1, pcm: pcmBytes(2400, 1200), voiced: true })));
  assert.equal(effects.some((e) => e.type === "mark" && e.stage === "speech.afterResponse"), true);
  ({ state: s } = step(s, up({ type: "speech.end", segment: 1, reason: "done", transcript: "Tomorrow at 9:40." })));
  assert.equal(s.floor, "idle");

  // Before playhead advances, caller has heard nothing yet.
  assert.equal(heardAnswer(s, 1), "");
  ({ state: s } = step(s, { type: "client", event: { type: "playhead", id: 1, sample: 3360, done: true } }));
  assert.equal(heardAnswer(s, 1), "Tomorrow at 9:40.");

  // A second utterance for the SAME turn (before any next real user turn) ALSO starts as agent/answer.
  ({ state: s, effects } = step(s, up({ type: "speech.start", segment: 2 })));
  assert.deepEqual(clientEvents(effects)[0], {
    type: "utterance.start",
    id: 2,
    turn: 1,
    author: "agent",
    role: "answer",
  });
  ({ state: s } = feed(s, [
    up({ type: "speech.text", segment: 2, text: "On Pine Street." }),
    up({ type: "speech.audio", segment: 2, pcm: pcmBytes(2400, 1200), voiced: true }),
    up({ type: "speech.end", segment: 2, reason: "done", transcript: "On Pine Street." }),
    { type: "client", event: { type: "playhead", id: 2, sample: 2400, done: true } },
  ]));
  assert.equal(heardAnswer(s, 1), "Tomorrow at 9:40. On Pine Street.");

  // Next real user turn clears answeringTurnId so its filler opens as voice.
  ({ state: s, effects } = step(s, up({ type: "user.text", item: "tr-2", text: "What about Friday?", final: true })));
  const fwd2 = effects.find((e): e is Extract<ReducerEffect, { type: "classify.forward" }> => e.type === "classify.forward")!;
  ({ state: s } = step(s, { type: "classify.forward.result", token: fwd2.token, forward: true }));
  assert.equal(s.answeringTurnId, undefined);
  ({ state: s, effects } = step(s, up({ type: "speech.start", segment: 3 })));
  assert.deepEqual(clientEvents(effects)[0], {
    type: "utterance.start",
    id: 3,
    turn: 2,
    author: "voice",
    role: "ack",
  });
});

test("mid-utterance toolResult records sample position, fires speech.afterResponse on first voiced audio, excludes pre-delivery filler from heardAnswer, and attributes later utterances of that turn as agent", () => {
  const s0 = createInitialState({ profile: "front", hasForwardClassifier: true });
  let { state: s, effects } = feed(s0, [
    up({ type: "ready" }),
    up({ type: "user.text", item: "tr-0", text: "What time is my dentist?", final: false }),
    // Filler utterance opens BEFORE toolResult.
    up({ type: "speech.start", segment: 1 }),
    up({ type: "speech.text", segment: 1, text: "Checking your schedule..." }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(4800, 1200), voiced: true }),
    up({ type: "user.text", item: "tr-0", text: "What time is my dentist?", final: true }),
    up({ type: "tool.call", ...makeCall("call-1", "What time is my dentist?") }),
    { type: "agent.result", requestId: "call-1", reply: { kind: "answer", answer: "Tomorrow at 9:40 with Dr. Alvarez." } },
  ]);

  // Delivery recorded inside Utterance 1 at sample 4800; no wire change to Utterance 1's author.
  assert.equal(s.utterances.get(1)?.author, "voice");
  assert.deepEqual(s.turns.get(1)?.delivery, { kind: "spoken", utteranceId: 1, sample: 4800 });
  assert.equal(s.answeringTurnId, 1);

  // Silent audio right after delivery does NOT fire speech.afterResponse.
  ({ state: s, effects } = step(s, up({ type: "speech.audio", segment: 1, pcm: pcmBytes(960, 0), voiced: false })));
  assert.equal(effects.some((e) => e.type === "mark" && e.stage === "speech.afterResponse"), false);

  // Gemini speaks part of eve's answer inside the SAME open utterance -> first voiced chunk fires speech.afterResponse!
  ({ state: s } = step(s, up({ type: "speech.text", segment: 1, text: " Tomorrow at 9:40" })));
  ({ state: s, effects } = step(s, up({ type: "speech.audio", segment: 1, pcm: pcmBytes(4800, 1200), voiced: true })));
  assert.equal(effects.some((e) => e.type === "mark" && e.stage === "speech.afterResponse"), true);
  ({ state: s } = step(s, up({ type: "speech.text", segment: 1, text: " with Dr. Alvarez." })));
  ({ state: s } = step(s, up({ type: "speech.audio", segment: 1, pcm: pcmBytes(4800, 1200), voiced: true })));
  ({ state: s } = step(
    s,
    up({
      type: "speech.end",
      segment: 1,
      reason: "done",
      transcript: "Checking your schedule... Tomorrow at 9:40 with Dr. Alvarez.",
    }),
  ));

  // Playhead still inside filler (<= 4800) -> 0 of eve's answer heard!
  ({ state: s } = step(s, { type: "client", event: { type: "playhead", id: 1, sample: 4800 } }));
  assert.equal(heardAnswer(s, 1), "");

  // Playhead just before second post-delivery cue (at 10560) -> first post-delivery cue only, NO filler!
  ({ state: s } = step(s, { type: "client", event: { type: "playhead", id: 1, sample: 10_559 } }));
  assert.equal(heardAnswer(s, 1), "Tomorrow at 9:40");
  assert.doesNotMatch(heardAnswer(s, 1), /Checking/);

  // Playhead right at second post-delivery cue -> reveals first word of second cue!
  ({ state: s } = step(s, { type: "client", event: { type: "playhead", id: 1, sample: 10_560 } }));
  assert.equal(heardAnswer(s, 1), "Tomorrow at 9:40 with");

  // Playhead at end of Utterance 1 -> full post-delivery text, STILL no filler!
  ({ state: s } = step(s, { type: "client", event: { type: "playhead", id: 1, sample: 15_360, done: true } }));
  assert.equal(heardAnswer(s, 1), "Tomorrow at 9:40 with Dr. Alvarez.");

  // A follow-up utterance for Turn 1 opens as agent/answer and appends to heardAnswer.
  ({ state: s, effects } = step(s, up({ type: "speech.start", segment: 2 })));
  assert.deepEqual(clientEvents(effects)[0], {
    type: "utterance.start",
    id: 2,
    turn: 1,
    author: "agent",
    role: "answer",
  });
  ({ state: s } = feed(s, [
    up({ type: "speech.text", segment: 2, text: "On Pine Street." }),
    up({ type: "speech.audio", segment: 2, pcm: pcmBytes(2400, 1200), voiced: true }),
    up({ type: "speech.end", segment: 2, reason: "done", transcript: "On Pine Street." }),
    { type: "client", event: { type: "playhead", id: 2, sample: 2400, done: true } },
  ]));
  assert.equal(heardAnswer(s, 1), "Tomorrow at 9:40 with Dr. Alvarez. On Pine Street.");
});

test("barge before voicedEnd cancels utterance, fences late provider audio/text, and is idempotent", () => {
  const s0 = createInitialState({ profile: "front" });
  let { state: s, effects } = feed(s0, [
    up({ type: "ready" }),
    up({ type: "user.text", item: "1", text: "Tell me a story", final: true }),
    up({ type: "speech.start", segment: 1 }),
    up({ type: "speech.text", segment: 1, text: "Once upon a time " }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(4800, 1200), voiced: true }),
    up({ type: "speech.text", segment: 1, text: "in a faraway land." }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(4800, 1200), voiced: true }),
  ]);

  // Client barges at sample 2400 (before voicedEnd 9600).
  ({ state: s, effects } = step(s, { type: "client", event: { type: "barge", id: 1, sample: 2400 } }));
  assert.ok(clientEvents(effects).some((e) => e.type === "utterance.cancel" && e.id === 1));
  assert.equal(s.openUtteranceId, undefined);
  assert.equal(s.utterances.get(1)?.state, "cancelled");
  assert.equal(s.utterances.get(1)?.heard, 2400);

  // Provider keeps producing audio, text, and end for segment 1 -> all fenced/dropped!
  const fenced = feed(s, [
    up({ type: "speech.text", segment: 1, text: " Still talking" }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(4800, 1200), voiced: true }),
    up({ type: "speech.end", segment: 1, reason: "done" }),
  ]);
  assert.deepEqual(fenced.effects, []);
  s = fenced.state;

  // Duplicate barge is idempotent (no second utterance.cancel).
  const dup = step(s, { type: "client", event: { type: "barge", id: 1, sample: 2400 } });
  assert.equal(clientEvents(dup.effects).filter((e) => e.type === "utterance.cancel").length, 0);
});

test("hold or barge at or past voicedEnd treats utterance as complete: no cancel, no ellipsis, no note to eve", () => {
  const s0 = createInitialState({ profile: "front" });
  let { state: s, effects } = feed(s0, [
    up({ type: "ready" }),
    up({ type: "user.text", item: "u1", text: "What time is my dentist?", final: true }),
    up({ type: "tool.call", ...makeCall("c1", "What time is my dentist?") }),
    { type: "agent.result", requestId: "c1", reply: { kind: "answer", answer: "Tomorrow at 9:40." } },
    up({ type: "speech.start", segment: 1 }),
    up({ type: "speech.text", segment: 1, text: "Tomorrow at 9:40." }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(4800, 1200), voiced: true }),
    // 1 second of Duplex trailing silence: samples = 28800, voicedEnd stays 4800.
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(24000, 0), voiced: false }),
  ]);
  assert.equal(s.utterances.get(1)?.voicedEnd, 4800);

  // Hold at sample 5000 (>= voicedEnd 4800): server immediately releases without setting clientHold.
  ({ state: s, effects } = step(s, { type: "client", event: { type: "hold", id: 1, sample: 5000 } }));
  assert.equal(s.clientHold, undefined);
  assert.deepEqual(clientEvents(effects), [{ type: "utterance.release", id: 1 }]);

  // Barge at sample 5200 (>= voicedEnd 4800): seals cleanly, NO utterance.cancel, NO ellipsis, NO interruptedTurnId.
  ({ state: s, effects } = step(s, { type: "client", event: { type: "barge", id: 1, sample: 5200 } }));
  assert.equal(s.utterances.get(1)?.state, "sealed");
  assert.equal(clientEvents(effects).some((e) => e.type === "utterance.cancel"), false);
  assert.ok(clientEvents(effects).some((e) => e.type === "utterance.end" && e.id === 1));
  assert.equal(s.interruptedTurnId, undefined);

  // Next agent request receives raw caller message with NO voice-channel interruption note.
  ({ state: s, effects } = step(s, up({ type: "tool.call", ...makeCall("c2", "Thanks, what about Friday?") })));
  const start = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
  assert.equal(start.message, "Thanks, what about Friday?");
});

test("Duplex yield rule: speech.end while client holds before voicedEnd cancels at held sample; talking through backchannel releases cleanly", () => {
  // Case 1: Duplex yields while client is holding before voicedEnd -> cancel at held sample + note to eve.
  const s0 = createInitialState({ profile: "front" });
  let { state: s, effects } = feed(s0, [
    up({ type: "ready" }),
    up({ type: "user.text", item: "u1", text: "Tell me about Brooklyn Bridge", final: true }),
    up({ type: "tool.call", ...makeCall("c1", "Tell me about Brooklyn Bridge") }),
    { type: "agent.result", requestId: "c1", reply: { kind: "answer", answer: "It opened in 1883 after fourteen years." } },
    up({ type: "speech.start", segment: 1 }),
    up({ type: "speech.text", segment: 1, text: "It opened in 1883 " }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(12000, 1200), voiced: true }),
    up({ type: "speech.text", segment: 1, text: "after fourteen years." }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(12000, 1200), voiced: true }),
    { type: "client", event: { type: "hold", id: 1, sample: 11_000 } },
  ]);
  assert.deepEqual(s.clientHold, { utteranceId: 1, sample: 11_000 });
  assert.equal(s.floor, "overlap");

  ({ state: s, effects } = step(s, up({ type: "speech.end", segment: 1, reason: "done" })));
  assert.equal(s.clientHold, undefined);
  assert.equal(s.utterances.get(1)?.state, "cancelled");
  assert.equal(s.utterances.get(1)?.heard, 11_000);
  assert.ok(clientEvents(effects).some((e) => e.type === "utterance.cancel" && e.id === 1));
  assert.equal(s.interruptedTurnId, 1);

  // Next message to eve gets what the caller actually heard, while activeRequest.message stays raw for matching.
  ({ state: s, effects } = step(
    s,
    up({ type: "tool.call", ...makeCall("c2", "Actually tell me about Golden Gate") }),
  ));
  const started = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
  assert.match(started.message, /^\[Voice channel context: your previous reply was interrupted\. The caller only heard: "It opened in 1883"\]\nActually tell me about Golden Gate$/);
  assert.equal(s.activeRequest?.message, "Actually tell me about Golden Gate");
  assert.equal(s.interruptedTurnId, undefined); // consumed once

  // Case 2: Duplex talks through a backchannel -> client releases -> utterance seals cleanly without cancel.
  let { state: s2, effects: e2 } = feed(s0, [
    up({ type: "ready" }),
    up({ type: "user.text", item: "u1", text: "Explain gravity", final: true }),
    up({ type: "speech.start", segment: 1 }),
    up({ type: "speech.text", segment: 1, text: "Gravity pulls mass together." }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(12000, 1200), voiced: true }),
    { type: "client", event: { type: "hold", id: 1, sample: 6000 } },
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(12000, 1200), voiced: true }),
    { type: "client", event: { type: "release", id: 1 } },
  ]);
  assert.equal(s2.clientHold, undefined);
  ({ state: s2, effects: e2 } = step(s2, up({ type: "speech.end", segment: 1, reason: "done" })));
  assert.equal(s2.utterances.get(1)?.state, "sealed");
  assert.ok(clientEvents(e2).some((e) => e.type === "utterance.end" && e.id === 1));
  assert.equal(clientEvents(e2).some((e) => e.type === "utterance.cancel"), false);
});

test("Live 1 interrupted mid-generation seals, fences improvisation, releases the hold and sends only the continuation cue", () => {
  const answer =
    "The Brooklyn Bridge opened in 1883 after fourteen years of construction. It was designed by John Roebling.";
  const s0 = createInitialState({ profile: "relay", hasForwardClassifier: true, hasOverlapClassifier: true });
  let { state: s, effects } = feed(s0, [
    up({ type: "ready" }),
    up({ type: "user.text", item: "u1", text: "Tell me about the Brooklyn Bridge", final: true }),
    up({ type: "tool.call", ...makeCall("c1", "Tell me about the Brooklyn Bridge") }),
    { type: "agent.result", requestId: "c1", reply: { kind: "answer", answer } },
    up({ type: "speech.start", segment: 1 }),
    up({ type: "speech.text", segment: 1, text: "The Brooklyn Bridge opened in eighteen eighty-three " }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(48_000, 1200), voiced: true }),
    up({ type: "speech.text", segment: 1, text: "when people still relied on ferries" }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(48_000, 1200), voiced: true }),
    { type: "client", event: { type: "hold", id: 1, sample: 64_000 } },
    up({ type: "user.speech", phase: "start" }),
  ]);

  // Live 1 server VAD interrupts segment 1 -> server SEALS U1 (does NOT cancel!) and awaits classification.
  ({ state: s, effects } = step(s, up({ type: "speech.end", segment: 1, reason: "interrupted", audioGapMs: 500 })));
  assert.equal(s.utterances.get(1)?.state, "sealed");
  assert.ok(clientEvents(effects).some((e) => e.type === "utterance.end" && e.id === 1 && e.samples === 96_000));
  assert.equal(clientEvents(effects).some((e) => e.type === "utterance.cancel"), false);
  assert.equal(s.liveResume?.phase, "waiting");

  // Backchannel transcript arrives -> starts overlap classification.
  ({ state: s, effects } = step(s, up({ type: "user.text", item: "u2", text: "mm-hmm", final: true })));
  const cls = effects.find(
    (e): e is Extract<ReducerEffect, { type: "classify.overlap" }> => e.type === "classify.overlap",
  )!;
  assert.ok(cls);
  assert.equal(s.liveResume?.phase, "classifying");

  // Gemini starts improvising BEFORE classifier responds -> FENCED completely (zero client events/audio!).
  const improvised = feed(s, [
    up({ type: "speech.start", segment: 2 }),
    up({ type: "speech.text", segment: 2, text: "Mm-hmm, let me know..." }),
    up({ type: "speech.audio", segment: 2, pcm: pcmBytes(4800, 1200), voiced: true }),
  ]);
  assert.deepEqual(improvised.effects, []);
  s = improvised.state;

  // The continuation must not depend on how Gemini paraphrased the original answer.
  ({ state: s, effects } = step(s, { type: "classify.overlap.result", token: cls.token, direction: "continue" }));
  assert.ok(clientEvents(effects).some((e) => e.type === "utterance.release" && e.id === 1));
  const inject = effects.find(
    (e): e is Extract<ReducerEffect, { type: "upstream.inject" }> => e.type === "upstream.inject",
  )!;
  assert.ok(inject);
  assert.equal(inject.text, "Continue your previous reply from where you stopped.");
  assert.ok(instructions("relay").includes(inject.text));
  assert.equal(s.liveResume?.phase, "injecting");

  // Pre-inject improvised segment 2 gets interrupted by inject -> still fenced!
  const endImp = step(s, up({ type: "speech.end", segment: 2, reason: "interrupted", audioGapMs: 100 }));
  assert.deepEqual(endImp.effects, []);
  s = endImp.state;

  // Segment 3 (the continuation) opens as Utterance 2 for Turn 1 with author="agent", role="answer".
  ({ state: s, effects } = step(s, up({ type: "speech.start", segment: 3 })));
  assert.deepEqual(clientEvents(effects), [
    { type: "utterance.start", id: 2, turn: 1, author: "agent", role: "answer" },
  ]);
  assert.equal(s.liveResume, undefined);
});

test("Live 1 interrupted after generation releases the hold and fences improvisation without injecting", () => {
  const answer = "The Brooklyn Bridge opened in 1883 after fourteen years of construction.";
  const s0 = createInitialState({ profile: "relay", hasOverlapClassifier: true });
  let { state: s, effects } = feed(s0, [
    up({ type: "ready" }),
    up({ type: "user.text", item: "u1", text: "Brooklyn Bridge?", final: true }),
    up({ type: "tool.call", ...makeCall("c1", "Brooklyn Bridge?") }),
    { type: "agent.result", requestId: "c1", reply: { kind: "answer", answer } },
    up({ type: "speech.start", segment: 1 }),
    up({
      type: "speech.text",
      segment: 1,
      text: "The Brooklyn Bridge opened in eighteen eighty-three",
    }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(72_000, 1200), voiced: true }),
    { type: "client", event: { type: "hold", id: 1, sample: 48_000 } },
    up({ type: "speech.end", segment: 1, reason: "interrupted", audioGapMs: 1_100 }),
  ]);
  assert.equal(s.utterances.get(1)?.state, "sealed");

  // No-transcript noise timeout fires -> releases client hold, does NOT inject, and suppresses post-backchannel improvisation!
  const timeout = findTimerSet(effects, "resumeTimeout")!;
  ({ state: s, effects } = step(s, { type: "timer", id: "resumeTimeout", token: timeout.token }));
  assert.ok(clientEvents(effects).some((e) => e.type === "utterance.release" && e.id === 1));
  assert.equal(effects.some((e) => e.type === "upstream.inject"), false);
  assert.equal(s.liveResume?.phase, "suppressing");

  // Unprompted improvised segment arrives 200 ms later -> fenced completely (zero client events or audio)!
  const improvised = feed(s, [
    up({ type: "speech.start", segment: 2 }),
    up({ type: "speech.text", segment: 2, text: "fourteen years of construction." }),
    up({ type: "speech.audio", segment: 2, pcm: pcmBytes(4800, 1200), voiced: true }),
    up({ type: "speech.end", segment: 2, reason: "done" }),
  ]);
  assert.deepEqual(clientEvents(improvised.effects), []);
  assert.equal(improvised.effects.some((e) => e.type === "client.audio"), false);
  assert.equal(improvised.state.liveResume, undefined);
});

test("Live 1 injectRace silently drops an in-flight pre-inject segment interrupted within 250 ms and attaches the real resume to the turn", () => {
  const answer =
    "The Brooklyn Bridge opened in 1883 after fourteen years of construction. It was designed by John Roebling.";
  const s0 = createInitialState({ profile: "relay", hasOverlapClassifier: true });
  let { state: s, effects } = feed(s0, [
    up({ type: "ready" }),
    up({ type: "user.text", item: "u1", text: "Brooklyn Bridge?", final: true }),
    up({ type: "tool.call", ...makeCall("c1", "Brooklyn Bridge?") }),
    { type: "agent.result", requestId: "c1", reply: { kind: "answer", answer } },
    up({ type: "speech.start", segment: 1 }),
    up({ type: "speech.text", segment: 1, text: "The Brooklyn Bridge opened in eighteen eighty-three " }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(48_000, 1200), voiced: true }),
    up({ type: "speech.end", segment: 1, reason: "interrupted", audioGapMs: 100 }),
    up({ type: "user.text", item: "u2", text: "mm", final: true }),
  ]);
  const cls = effects.find(
    (e): e is Extract<ReducerEffect, { type: "classify.overlap" }> => e.type === "classify.overlap",
  )!;
  ({ state: s, effects } = step(s, { type: "classify.overlap.result", token: cls.token, direction: "continue" }));
  assert.ok(effects.some((e) => e.type === "upstream.inject"));

  // Pre-inject improvised seg 2 arrives during the 30 ms RTT before inject kills it.
  ({ state: s, effects } = feed(s, [
    up({ type: "speech.start", segment: 2 }),
    up({ type: "speech.text", segment: 2, text: "Mm-hmm" }),
    up({ type: "speech.audio", segment: 2, pcm: pcmBytes(960, 1200), voiced: true }),
    up({ type: "speech.end", segment: 2, reason: "interrupted", audioGapMs: 100 }),
  ]));
  assert.ok(clientEvents(effects).some((e) => e.type === "utterance.cancel" && e.id === 2));
  assert.equal(s.interruptedTurnId, undefined); // NOT recorded as a caller interruption!
  assert.equal(s.answeringTurnId, 1);

  // Real resumed seg 3 opens as Utterance 3 attributed to Turn 1 as agent/answer.
  ({ state: s, effects } = step(s, up({ type: "speech.start", segment: 3 })));
  assert.deepEqual(clientEvents(effects), [
    { type: "utterance.start", id: 3, turn: 1, author: "agent", role: "answer" },
  ]);
});

test("Live 1 cancels pending continuation on a new request, tool call, or client barge", () => {
  const request = "Tell me about the Golden Gate instead.";
  const { state, effects } = feed(createInitialState({ profile: "relay", hasOverlapClassifier: true }), [
    up({ type: "ready" }),
    up({ type: "user.text", item: "u1", text: "Brooklyn Bridge?", final: true }),
    up({ type: "tool.call", ...makeCall("c1", "Brooklyn Bridge?") }),
    { type: "agent.result", requestId: "c1", reply: { kind: "answer", answer: "A long story." } },
    up({ type: "speech.start", segment: 1 }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(48_000), voiced: true }),
    up({ type: "speech.end", segment: 1, reason: "interrupted", audioGapMs: 0 }),
    up({ type: "user.text", item: "u2", text: request, final: true }),
  ]);
  const cls = effects.find((e) => e.type === "classify.overlap")!;
  const decisions: ReducerEvent[] = [
    { type: "classify.overlap.result", token: cls.token, direction: "steer" },
    up({ type: "tool.call", ...makeCall("c2", request) }),
    { type: "client", event: { type: "barge", id: 1, sample: 24_000 } },
  ];
  for (const decision of decisions) {
    const result = feed(state, [
      decision,
      { type: "classify.overlap.result", token: cls.token, direction: "continue" },
      { type: "timer", id: "resumeTimeout", token: cls.token },
    ]);
    assert.equal(result.state.liveResume, undefined);
    assert.equal(result.state.utterances.get(1)?.state, "cancelled");
    assert.equal(result.effects.some((e) => e.type === "upstream.inject"), false);
    if (decision.type !== "client") {
      assert.ok(result.effects.some((e) => e.type === "agent.start" && e.message.endsWith(request)));
    }
  }
});

test("Live 1 interrupted followed by quiet/stop cancels U1 and records interrupted-reply note to eve", () => {
  const answer = "The Brooklyn Bridge opened in 1883 after fourteen years of construction. It was designed by John Roebling.";
  const s0 = createInitialState({ profile: "relay", hasOverlapClassifier: true });
  let { state: s, effects } = feed(s0, [
    up({ type: "ready" }),
    up({ type: "user.text", item: "u1", text: "Brooklyn Bridge", final: true }),
    up({ type: "tool.call", ...makeCall("c1", "Brooklyn Bridge") }),
    { type: "agent.result", requestId: "c1", reply: { kind: "answer", answer } },
    up({ type: "speech.start", segment: 1 }),
    up({ type: "speech.text", segment: 1, text: "The Brooklyn Bridge opened in eighteen eighty-three " }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(48_000, 1200), voiced: true }),
    { type: "client", event: { type: "playhead", id: 1, sample: 24_000 } },
    up({ type: "speech.end", segment: 1, reason: "interrupted", audioGapMs: 100 }),
    up({ type: "user.text", item: "u2", text: "Stop.", final: true }),
  ]);
  const cls = effects.find(
    (e): e is Extract<ReducerEffect, { type: "classify.overlap" }> => e.type === "classify.overlap",
  )!;
  ({ state: s, effects } = step(s, { type: "classify.overlap.result", token: cls.token, direction: "quiet" }));
  assert.equal(s.utterances.get(1)?.state, "cancelled");
  assert.ok(clientEvents(effects).some((e) => e.type === "utterance.cancel" && e.id === 1));
  assert.equal(effects.some((e) => e.type === "upstream.inject"), false);
  assert.equal(s.interruptedTurnId, 1);

  // Subsequent question tells eve what the caller heard before saying Stop.
  ({ state: s, effects } = step(s, up({ type: "tool.call", ...makeCall("c2", "Continue from where you stopped") })));
  const start = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
  assert.match(start.message, /^\[Voice channel context: your previous reply was interrupted\. The caller only heard: "The Brooklyn Bridge opened/);
  assert.match(start.message, /\nContinue from where you stopped$/);
});

test("Duplex mid-utterance delivery cut BEFORE delivery sample tells eve the caller heard none of the reply", () => {
  const s0 = createInitialState({ profile: "front" });
  let { state: s, effects } = feed(s0, [
    up({ type: "ready" }),
    up({ type: "user.text", item: "u1", text: "Dentist time?", final: true }),
    up({ type: "speech.start", segment: 1 }),
    up({ type: "speech.text", segment: 1, text: "Checking your schedule..." }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(4800, 1200), voiced: true }),
    up({ type: "tool.call", ...makeCall("c1", "Dentist time?") }),
    { type: "agent.result", requestId: "c1", reply: { kind: "answer", answer: "Tomorrow at 9:40." } },
    up({ type: "speech.text", segment: 1, text: " Tomorrow at 9:40." }),
    up({ type: "speech.audio", segment: 1, pcm: pcmBytes(4800, 1200), voiced: true }),
    // Caller barges at sample 3000 — still inside pre-delivery filler (< 4800)!
    { type: "client", event: { type: "barge", id: 1, sample: 3000 } },
  ]);
  assert.equal(s.interruptedTurnId, 1);

  ({ state: s, effects } = step(s, up({ type: "tool.call", ...makeCall("c2", "Never mind, what's the weather?") })));
  const start = effects.find((e): e is Extract<ReducerEffect, { type: "agent.start" }> => e.type === "agent.start")!;
  assert.equal(
    start.message,
    "[Voice channel context: your previous reply was interrupted before the caller heard any of it.]\nNever mind, what's the weather?",
  );
});

// ---- Fixture replay suite (adapter + pure reducer + scripted agent + virtual timers) ----

function replayThroughReducer(fixture: Fixture, agentLatencyMs = 500) {
  const adapter = createUpstreamAdapter(fixture.meta.mode);
  const profile: Profile = adapter.capabilities.profile;
  const config: ReducerConfig = {
    profile,
    hasForwardClassifier: true,
    hasOverlapClassifier: true,
  };
  let state = createInitialState(config);
  const emitted: ReducerEffect[] = [];

  // Virtual scheduled queue (no wall clock): timers, scripted agent replies, classifier responses, playhead drains.
  type Scheduled = { at: number; seq: number; kind: string; run: () => ReducerEvent | null };
  const scheduled: Scheduled[] = [];
  let seq = 0;
  const timerSeq = new Map<TimerId, number>();

  function schedule(at: number, kind: string, run: () => ReducerEvent | null) {
    const id = ++seq;
    scheduled.push({ at, seq: id, kind, run });
    scheduled.sort((a, b) => a.at - b.at || a.seq - b.seq);
    return id;
  }

  function applyEvent(now: number, event: ReducerEvent) {
    const res = step(state, event);
    state = res.state;
    for (const eff of res.effects) {
      emitted.push(eff);
      switch (eff.type) {
        case "timer.set": {
          const id = schedule(now + eff.ms, `timer:${eff.id}`, () =>
            timerSeq.get(eff.id) === id ? { type: "timer", id: eff.id, token: eff.token } : null,
          );
          timerSeq.set(eff.id, id);
          break;
        }
        case "timer.clear":
          timerSeq.delete(eff.id);
          break;
        case "classify.forward": {
          const forward = !/^(mm|m m|yeah|okay|ok|stop)/i.test(eff.speech.trim());
          schedule(now + 40, "classify.forward", () => ({
            type: "classify.forward.result",
            token: eff.token,
            forward,
          }));
          break;
        }
        case "classify.overlap": {
          const direction = /^(mm|m m|yeah)/i.test(eff.speech.trim())
            ? "continue"
            : /^stop/i.test(eff.speech.trim())
              ? "quiet"
              : "steer";
          schedule(now + 40, "classify.overlap", () => ({
            type: "classify.overlap.result",
            token: eff.token,
            direction,
          }));
          break;
        }
        case "agent.start": {
          const reqId = eff.requestId;
          const msg = eff.message;
          schedule(now + agentLatencyMs, "agent.result", () => ({
            type: "agent.result",
            requestId: reqId,
            reply: { kind: "answer", answer: `Answer for: ${msg}` },
          }));
          break;
        }
        case "client.event": {
          if (eff.event.type === "utterance.end" && eff.event.samples > 0) {
            const uttId = eff.event.id;
            const total = eff.event.samples;
            schedule(now + 100, "playhead.done", () => ({
              type: "client",
              event: { type: "playhead", id: uttId, sample: total, done: true },
            }));
          }
          break;
        }
      }
    }
  }

  function advanceTo(target: number) {
    while (true) {
      const adapterDeadline = adapter.nextDeadline();
      const nextScheduled = scheduled[0];
      const nextAt = Math.min(
        adapterDeadline ?? Infinity,
        nextScheduled ? nextScheduled.at : Infinity,
      );
      if (nextAt > target) break;
      if (adapterDeadline !== null && adapterDeadline <= (nextScheduled?.at ?? Infinity)) {
        for (const ev of adapter.flush(adapterDeadline)) {
          applyEvent(adapterDeadline, up(ev));
        }
      } else if (nextScheduled) {
        scheduled.shift();
        const ev = nextScheduled.run();
        if (ev) applyEvent(nextScheduled.at, ev);
      }
    }
  }

  let lastT = 0;
  for (const entry of fixture.entries) {
    advanceTo(entry.t);
    lastT = entry.t;
    for (const ev of adapter.push(entry.event, entry.t)) {
      applyEvent(entry.t, up(ev));
    }
  }
  advanceTo(lastT + 15_000);

  return { state, emitted, profile };
}

function assertStreamInvariants(name: string, profile: Profile, state: ReducerState, emitted: readonly ReducerEffect[]) {
  let openId: number | undefined;
  let maxId = 0;
  const utts = new Map<
    number,
    {
      written: boolean;
      state: "open" | "sealed" | "cancelled";
      samples: number;
      lastCueAt: number;
      author: string;
      turn: number;
    }
  >();

  for (const eff of emitted) {
    if (eff.type === "client.audio") {
      assert.equal(eff.id, openId, `${name}: AUDIO for non-open utterance ${eff.id} (open=${openId})`);
      const u = utts.get(eff.id);
      assert.ok(u && u.state === "open" && !u.written, `${name}: AUDIO for invalid utterance ${eff.id}`);
      assert.equal(eff.startSample, u.samples, `${name}: AUDIO offset discontinuity on ${eff.id}`);
      assert.equal(eff.pcm.byteLength % 2, 0, `${name}: odd PCM byte length`);
      u.samples += eff.pcm.byteLength >> 1;
      continue;
    }
    if (eff.type !== "client.event") continue;
    const ev = eff.event;
    switch (ev.type) {
      case "utterance.start":
        assert.equal(openId, undefined, `${name}: Invariant 1 violated — start(${ev.id}) while ${openId} open`);
        assert.ok(ev.id > maxId, `${name}: non-increasing utterance id ${ev.id} <= ${maxId}`);
        if (profile === "front") {
          assert.notEqual(ev.written, true, `${name}: front profile MUST NEVER emit a written utterance`);
        }
        maxId = ev.id;
        openId = ev.id;
        utts.set(ev.id, {
          written: ev.written === true,
          state: "open",
          samples: 0,
          lastCueAt: -1,
          author: ev.author,
          turn: ev.turn,
        });
        break;
      case "utterance.text": {
        const u = utts.get(ev.id);
        assert.ok(u && u.state === "open" && ev.id === openId, `${name}: utterance.text for non-open ${ev.id}`);
        assert.ok(ev.at >= u.lastCueAt, `${name}: decreasing cue offset on ${ev.id}`);
        if (u.written) assert.equal(ev.at, 0, `${name}: written cue must have at=0`);
        u.lastCueAt = ev.at;
        break;
      }
      case "utterance.end": {
        const u = utts.get(ev.id);
        assert.ok(u && u.state === "open" && ev.id === openId, `${name}: utterance.end for non-open ${ev.id}`);
        assert.equal(ev.samples, u.samples, `${name}: utterance.end sample mismatch on ${ev.id}`);
        if (u.written) assert.equal(ev.samples, 0, `${name}: written end must have samples=0`);
        u.state = "sealed";
        openId = undefined;
        break;
      }
      case "utterance.cancel": {
        const u = utts.get(ev.id);
        assert.ok(u && u.state !== "cancelled", `${name}: duplicate or unknown cancel ${ev.id}`);
        u.state = "cancelled";
        if (openId === ev.id) openId = undefined;
        break;
      }
    }
  }

  assert.equal(openId, undefined, `${name}: dangling open utterance ${openId}`);

  // Invariant 5: each turn's answer delivered at most once (never spoken AND written, never two answers for same turn).
  const writtenTurns = new Set<number>();
  const spokenToolResults = emitted.filter(
    (e): e is Extract<ReducerEffect, { type: "upstream.toolResult" }> =>
      e.type === "upstream.toolResult" && "answer" in e.result,
  );
  for (const u of utts.values()) {
    if (u.written) {
      assert.equal(writtenTurns.has(u.turn), false, `${name}: duplicate written utterance for turn ${u.turn}`);
      writtenTurns.add(u.turn);
    }
  }
  const spokenTurnCount = [...state.turns.values()].filter((t) => t.answerSlot === "spoken").length;
  assert.equal(
    spokenToolResults.length,
    spokenTurnCount,
    `${name}: each spoken answer slot must match exactly one answer toolResult`,
  );
  for (const turn of state.turns.values()) {
    assert.ok(
      ["empty", "ready", "spoken", "written", "dropped"].includes(turn.answerSlot),
      `${name}: invalid answerSlot ${turn.answerSlot}`,
    );
    if (writtenTurns.has(turn.id)) {
      assert.equal(turn.answerSlot, "written", `${name}: written turn ${turn.id} slot mismatch`);
    }
  }

  return utts;
}

test("all 10 recorded fixtures replay through adapter + reducer across fast, medium, and slow agent latencies with zero stream invariant violations", () => {
  const names = listFixtures();
  assert.equal(names.length, 10);

  for (const name of names) {
    const fixture = loadFixture(name);
    for (const latencyMs of [50, 500, 3500]) {
      const { state, emitted, profile } = replayThroughReducer(fixture, latencyMs);
      const utts = assertStreamInvariants(`${name}@${latencyMs}ms`, profile, state, emitted);

      if (latencyMs === 500) {
        if (name === "duplex-baseline.jsonl") {
          // Tool result lands mid-utterance (while filler segment 1 is open); segment 2 opens as agent/answer,
          // speech.afterResponse fires on voiced audio, and heardAnswer excludes pre-delivery filler.
          assert.equal(utts.get(1)?.author, "voice");
          assert.equal(utts.get(2)?.author, "agent");
          assert.equal(state.turns.get(1)?.answerSlot, "spoken");
          assert.equal(state.turns.get(1)?.delivery?.kind, "spoken");
          assert.equal(
            emitted.some((e) => e.type === "mark" && e.stage === "speech.afterResponse"),
            true,
          );
          const heard = heardAnswer(state, 1);
          assert.match(heard, /Alvarez/);
          assert.doesNotMatch(heard, /Pulling up your schedule/);
        } else if (name === "duplex-backchannel.jsonl") {
          assert.equal(utts.get(1)?.author, "voice");
          assert.equal(utts.get(2)?.author, "agent");
          assert.equal(utts.get(2)?.state, "sealed");
        } else if (name === "live-backchannel.jsonl") {
          // Segment 2 starts after the classifier's decision, so the replay treats it as the continuation.
          assert.equal(utts.get(1)?.state, "sealed");
          assert.deepEqual(emitted.filter((e) => e.type === "upstream.inject"), [
            { type: "upstream.inject", text: "Continue your previous reply from where you stopped." },
          ]);
          assert.equal(utts.get(2)?.turn, 1);
          assert.equal(utts.get(2)?.author, "agent");
          assert.equal(utts.get(2)?.state, "sealed");
        } else if (name === "live-bargein.jsonl") {
          // Without client barge, U1 already drained its buffered tail before call-2 arrived at t=12574,
          // so U1 stayed sealed (complete by voice), while call-2 answered cleanly and duplicate call-3 was cancelled.
          assert.equal(utts.get(1)?.state, "sealed");
          assert.equal(utts.get(2)?.author, "agent");
          assert.equal(utts.get(2)?.state, "sealed");
          const results = toolResults(emitted);
          const call3 = results.find((r) => r.id === "call-3");
          assert.deepEqual(call3, { id: "call-3", cancelled: true });
        } else if (name === "live-pending.jsonl") {
          const results = toolResults(emitted);
          assert.deepEqual(
            results.find((r) => r.id === "call-3"),
            { id: "call-3", cancelled: true },
          );
          assert.equal(utts.get(1)?.author, "agent");
          assert.equal(utts.get(1)?.state, "sealed");
        } else if (name === "live-stop.jsonl") {
          // Pre-decision speech arriving 1 ms after user.text is fenced during classification.
          assert.equal(utts.get(1)?.state, "sealed");
        }
      }
    }
  }
});
