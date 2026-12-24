import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { Timeline } from "../agent/lib/timeline.ts";
import {
  createDuplexAdapter,
  createLiveAdapter,
  createUpstreamAdapter,
  pcm16Rms,
  voicedRmsThreshold,
  type UpstreamAdapter,
  type UpstreamEvent,
} from "../agent/lib/upstream.ts";
import { listFixtures, loadFixture, synthesizePcm, type Fixture } from "./fixtures.ts";

function replayFixture(fixture: Fixture, adapter: UpstreamAdapter = createUpstreamAdapter(fixture.meta.mode)) {
  const out: Array<{ t: number; event: UpstreamEvent }> = [];
  for (const entry of fixture.entries) {
    const deadline = adapter.nextDeadline();
    if (deadline !== null && entry.t >= deadline) {
      for (const ev of adapter.flush(deadline)) out.push({ t: deadline, event: ev });
    }
    for (const ev of adapter.push(entry.event, entry.t)) out.push({ t: entry.t, event: ev });
  }
  const finalDeadline = adapter.nextDeadline();
  if (finalDeadline !== null) {
    for (const ev of adapter.flush(finalDeadline)) out.push({ t: finalDeadline, event: ev });
  }
  return out;
}

function b64Pcm(bytes: number, rms: number): string {
  return synthesizePcm(bytes, rms).toString("base64");
}

function assertContract(fixture: Fixture, replayed: Array<{ t: number; event: UpstreamEvent }>) {
  const events = replayed.map((r) => r.event);

  // Ready emitted exactly once.
  const readies = events.filter((e) => e.type === "ready");
  assert.equal(readies.length, 1, `${fixture.name}: expected 1 ready event`);

  // Segments: strictly increasing, non-overlapping, every start closed, audio/text inside segment.
  let openSegment: number | undefined;
  let lastSegment = 0;
  const startedSegments: number[] = [];
  const endedSegments: Array<{
    segment: number;
    reason: "done" | "interrupted";
    transcript?: string;
    samples: number;
    voicedEnd: number;
  }> = [];
  const timeline = new Timeline();
  let emittedAudioBytes = 0;
  let emittedVoicedBytes = 0;
  let emittedVoiced150Bytes = 0;

  // User speech phases strictly alternate start/end and end balanced.
  let userSpeaking = false;
  let userSpeechPairs = 0;

  // User text: cumulative, non-empty, at most one final per item, nothing after final.
  const userItems = new Map<string, { texts: string[]; finals: number }>();

  for (const ev of events) {
    switch (ev.type) {
      case "speech.start":
        assert.equal(openSegment, undefined, `${fixture.name}: overlapping speech.start(${ev.segment}) while ${openSegment} open`);
        assert.ok(ev.segment > lastSegment, `${fixture.name}: non-increasing segment ${ev.segment} <= ${lastSegment}`);
        openSegment = ev.segment;
        lastSegment = ev.segment;
        startedSegments.push(ev.segment);
        timeline.open({ id: ev.segment, turn: 1, author: "voice", role: "aside" });
        break;
      case "speech.audio":
        assert.equal(ev.segment, openSegment, `${fixture.name}: speech.audio outside open segment`);
        assert.ok(ev.pcm.byteLength >= 2 && ev.pcm.byteLength % 2 === 0, `${fixture.name}: invalid PCM length ${ev.pcm.byteLength}`);
        emittedAudioBytes += ev.pcm.byteLength;
        {
          const rms = pcm16Rms(ev.pcm);
          assert.equal(
            ev.voiced,
            rms >= voicedRmsThreshold,
            `${fixture.name}: speech.audio voiced flag mismatch (rms=${rms})`,
          );
          assert.notEqual(
            timeline.appendAudio(ev.segment, ev.pcm.byteLength >> 1, undefined, ev.voiced),
            null,
            `${fixture.name}: timeline rejected speech.audio`,
          );
          if (rms >= 300) emittedVoicedBytes += ev.pcm.byteLength;
          if (rms >= voicedRmsThreshold) emittedVoiced150Bytes += ev.pcm.byteLength;
        }
        break;
      case "speech.text":
        assert.equal(ev.segment, openSegment, `${fixture.name}: speech.text outside open segment`);
        assert.ok(ev.text.length > 0, `${fixture.name}: empty speech.text delta`);
        break;
      case "speech.end": {
        assert.equal(ev.segment, openSegment, `${fixture.name}: speech.end(${ev.segment}) does not match open ${openSegment}`);
        const utt = timeline.get(ev.segment);
        assert.ok(utt, `${fixture.name}: missing timeline utterance ${ev.segment}`);
        assert.ok(
          utt.voicedEnd > 0 && utt.voicedEnd <= utt.samples,
          `${fixture.name}: invalid voicedEnd=${utt.voicedEnd} for samples=${utt.samples} on seg ${ev.segment}`,
        );
        if (ev.reason === "interrupted") timeline.cancel(ev.segment);
        else timeline.seal(ev.segment, undefined, ev.transcript);
        openSegment = undefined;
        endedSegments.push({
          segment: ev.segment,
          reason: ev.reason,
          transcript: ev.reason === "done" ? ev.transcript : undefined,
          samples: utt.samples,
          voicedEnd: utt.voicedEnd,
        });
        break;
      }
      case "user.speech":
        if (ev.phase === "start") {
          assert.equal(userSpeaking, false, `${fixture.name}: duplicate user.speech start`);
          userSpeaking = true;
        } else {
          assert.equal(userSpeaking, true, `${fixture.name}: unmatched user.speech end`);
          userSpeaking = false;
          userSpeechPairs++;
        }
        break;
      case "user.text": {
        assert.ok(ev.text.length > 0, `${fixture.name}: empty user.text`);
        let item = userItems.get(ev.item);
        if (!item) {
          item = { texts: [], finals: 0 };
          userItems.set(ev.item, item);
        }
        assert.equal(item.finals, 0, `${fixture.name}: user.text emitted after final for ${ev.item}`);
        item.texts.push(ev.text);
        if (ev.final) item.finals++;
        break;
      }
      case "tool.call":
        assert.ok(ev.callId.length > 0 && ev.name.length > 0, `${fixture.name}: malformed tool.call`);
        break;
    }
  }

  assert.equal(openSegment, undefined, `${fixture.name}: dangling open segment ${openSegment}`);
  assert.equal(startedSegments.length, endedSegments.length, `${fixture.name}: unmatched start/end count`);
  assert.equal(userSpeaking, false, `${fixture.name}: dangling user.speech start`);
  assert.ok(userSpeechPairs >= 1, `${fixture.name}: expected at least one user.speech start/end pair`);

  for (const [id, item] of userItems) {
    assert.equal(item.finals, 1, `${fixture.name}: expected exactly one final user.text for ${id}, got ${item.finals}`);
  }

  // Voiced audio preservation: every voiced upstream chunk MUST be emitted inside a segment.
  let upstreamAudioBytes = 0;
  let upstreamVoicedBytes = 0;
  let upstreamVoiced150Bytes = 0;
  for (const entry of fixture.entries) {
    if (!entry.pcm) continue;
    const usable = entry.pcm.bytes & ~1;
    upstreamAudioBytes += usable;
    if (entry.pcm.rms >= 300) upstreamVoicedBytes += usable;
    if (entry.pcm.rms >= 150) upstreamVoiced150Bytes += usable;
  }
  assert.equal(emittedVoicedBytes, upstreamVoicedBytes, `${fixture.name}: voiced audio (rms>=300) was dropped`);
  assert.equal(emittedVoiced150Bytes, upstreamVoiced150Bytes, `${fixture.name}: voiced audio (rms>=150) was dropped`);

  if (fixture.meta.mode === "duplex") {
    assert.ok(
      emittedAudioBytes < upstreamAudioBytes,
      `${fixture.name}: Duplex should drop inter-segment silence`,
    );
  }

  return { startedSegments, endedSegments, userSpeechPairs, userItems, events };
}

test("all committed fixtures are scrubbed and satisfy the full adapter contract", () => {
  const names = listFixtures();
  assert.deepEqual(names, [
    "duplex-backchannel.jsonl",
    "duplex-bargein.jsonl",
    "duplex-baseline.jsonl",
    "duplex-pending.jsonl",
    "duplex-stop.jsonl",
    "live-backchannel.jsonl",
    "live-bargein.jsonl",
    "live-baseline.jsonl",
    "live-pending.jsonl",
    "live-stop.jsonl",
  ]);

  for (const name of names) {
    const fileUrl = new URL(`./fixtures/${name}`, import.meta.url);
    const rawText = readFileSync(fileUrl, "utf8");
    assert.doesNotMatch(rawText, /v1_[A-Za-z0-9_-]{8,}|orch_|call_\d{6,}|fc_call/, `${name}: unscrubbed identifier`);
    const bytes = statSync(fileUrl).size;
    assert.ok(bytes < 40 * 1024, `${name}: fixture too large (${bytes} bytes >= 40 KB)`);

    const fixture = loadFixture(name);
    const replayed = replayFixture(fixture);
    const summary = assertContract(fixture, replayed);
    assert.ok(summary.startedSegments.length >= 1, `${name}: expected at least 1 spoken segment`);
    assert.ok(
      summary.events.some((e) => e.type === "tool.call" && e.name === "send"),
      `${name}: expected at least one send tool.call`,
    );
  }
});

test("Live 1 fixtures handle stale response IDs, 2-byte start stubs, VAD, and interruption reasons", () => {
  // Baseline: 1 spoken segment, first delta had previous responseId/itemId, 2-byte silent stub skipped.
  {
    const f = loadFixture("live-baseline.jsonl");
    const out = replayFixture(f);
    const { endedSegments, userSpeechPairs, events } = assertContract(f, out);
    assert.equal(endedSegments.length, 1);
    assert.equal(endedSegments[0].reason, "done");
    assert.equal(userSpeechPairs, 1);
    const firstText = events.find((e) => e.type === "speech.text");
    assert.ok(firstText && firstText.type === "speech.text");
    assert.equal(firstText.segment, 1);
    assert.match(firstText.text, /Your dentist appointment/);
    // The 2-byte zero-sample start delta must not produce a 2-byte speech.audio event.
    assert.equal(
      events.some((e) => e.type === "speech.audio" && e.pcm.byteLength === 2),
      false,
    );
  }

  // Barge-in: first segment ends with reason "interrupted", second ends with "done".
  {
    const f = loadFixture("live-bargein.jsonl");
    const { endedSegments, userSpeechPairs } = assertContract(f, replayFixture(f));
    assert.equal(userSpeechPairs, 2);
    assert.deepEqual(
      endedSegments.map((s) => s.reason),
      ["interrupted", "done"],
    );
  }

  // Backchannel: Live 1 yields with reason "interrupted" on "mm-hmm", then speaks a second segment.
  {
    const f = loadFixture("live-backchannel.jsonl");
    const { endedSegments, userSpeechPairs } = assertContract(f, replayFixture(f));
    assert.equal(userSpeechPairs, 2);
    assert.deepEqual(
      endedSegments.map((s) => s.reason),
      ["interrupted", "done"],
    );
  }

  // Stop: Live 1 yields with reason "interrupted", then acknowledges stop cleanly.
  {
    const f = loadFixture("live-stop.jsonl");
    const { endedSegments, userSpeechPairs } = assertContract(f, replayFixture(f));
    assert.equal(userSpeechPairs, 2);
    assert.deepEqual(
      endedSegments.map((s) => s.reason),
      ["interrupted", "done"],
    );
  }

  // Pending: second user request arrives while first tool call is pending; spoken reply completes normally.
  {
    const f = loadFixture("live-pending.jsonl");
    const { endedSegments, userSpeechPairs, userItems } = assertContract(f, replayFixture(f));
    assert.equal(userSpeechPairs, 2);
    assert.equal(userItems.size, 2);
    assert.deepEqual(
      endedSegments.map((s) => s.reason),
      ["done"],
    );
  }
});

test("Duplex fixtures handle cumulative input hypotheses, user.speech VAD, and continuous speech across backchannel", () => {
  // Baseline: cumulative user hypotheses + 1 final, 2 spoken segments (filler + answer).
  {
    const f = loadFixture("duplex-baseline.jsonl");
    const { endedSegments, userSpeechPairs, userItems } = assertContract(f, replayFixture(f));
    assert.equal(userSpeechPairs, 1);
    assert.equal(endedSegments.length, 2);
    assert.ok(endedSegments.every((s) => s.reason === "done" && !!s.transcript));
    // Normal Duplex completions keep 0.7-1.6 s of silent tail before audio-transcript-done;
    // voicedEnd marks where speech actually stopped so later tasks can distinguish tails from cutoffs.
    for (const seg of endedSegments) {
      assert.ok(
        seg.samples - seg.voicedEnd >= 17_280,
        `expected >=720 ms silent tail after voicedEnd on seg ${seg.segment} (samples=${seg.samples}, voicedEnd=${seg.voicedEnd})`,
      );
    }
    const item = [...userItems.values()][0];
    assert.ok(item.texts.length > 2, "expected multiple cumulative hypotheses before final");
  }

  // Barge-in: 3 segments, 2 user turns, 2 send calls.
  {
    const f = loadFixture("duplex-bargein.jsonl");
    const { endedSegments, userSpeechPairs, events } = assertContract(f, replayFixture(f));
    assert.equal(userSpeechPairs, 2);
    assert.equal(endedSegments.length, 3);
    assert.equal(events.filter((e) => e.type === "tool.call").length, 2);
  }

  // Backchannel: Duplex talks straight through "Mm- hm." inside segment 2 without splitting it.
  {
    const f = loadFixture("duplex-backchannel.jsonl");
    const replayed = replayFixture(f);
    const { endedSegments, userSpeechPairs, events } = assertContract(f, replayed);
    assert.equal(userSpeechPairs, 2);
    assert.equal(endedSegments.length, 2);
    const seg2Start = events.findIndex((e) => e.type === "speech.start" && e.segment === 2);
    const seg2End = events.findIndex((e) => e.type === "speech.end" && e.segment === 2);
    const backchannelUserStart = events.findIndex(
      (e, idx) => idx > seg2Start && idx < seg2End && e.type === "user.speech" && e.phase === "start",
    );
    assert.ok(backchannelUserStart > seg2Start && backchannelUserStart < seg2End);
  }

  // Stop: yields mid-answer and acknowledges stop.
  {
    const f = loadFixture("duplex-stop.jsonl");
    const { endedSegments, userSpeechPairs } = assertContract(f, replayFixture(f));
    assert.equal(userSpeechPairs, 2);
    assert.equal(endedSegments.length, 3);
  }

  // Pending: redirects while tool call is pending.
  {
    const f = loadFixture("duplex-pending.jsonl");
    const { endedSegments, userSpeechPairs, events } = assertContract(f, replayFixture(f));
    assert.equal(userSpeechPairs, 2);
    assert.equal(endedSegments.length, 3);
    assert.equal(events.filter((e) => e.type === "tool.call").length, 2);
  }
});

test("Live 1 merges a reply split across two upstream responses a few ms apart without delaying audio", () => {
  const adapter = createLiveAdapter();

  // Response 1: 150 ms ("Join our Portland ") closed by audio-done + response-done at t=1000.
  assert.deepEqual(
    adapter.push(
      {
        type: "audio-transcript-delta",
        responseId: "google-resp-0",
        itemId: "google-item-0",
        delta: "Join our Portland ",
        raw: {},
      },
      1000,
    ),
    [],
  );
  // Zero-length delta at response start is ignored.
  assert.deepEqual(
    adapter.push(
      { type: "audio-delta", responseId: "google-resp-1", itemId: "google-item-1", delta: "", raw: {} },
      1000,
    ),
    [],
  );
  // Real audio emitted immediately (zero delay).
  const firstAudio = adapter.push(
    {
      type: "audio-delta",
      responseId: "google-resp-1",
      itemId: "google-item-1",
      delta: b64Pcm(7200, 1800),
      raw: {},
    },
    1000,
  );
  assert.deepEqual(
    firstAudio.map((e) => e.type),
    ["speech.start", "speech.text", "speech.audio"],
  );
  assert.equal((firstAudio[0] as Extract<UpstreamEvent, { type: "speech.start" }>).segment, 1);

  assert.deepEqual(
    adapter.push({ type: "audio-done", responseId: "google-resp-1", itemId: "google-item-1", raw: {} }, 1000),
    [],
  );
  assert.deepEqual(
    adapter.push(
      { type: "response-done", responseId: "google-resp-1", status: "completed", raw: {} },
      1000,
    ),
    [],
  );
  assert.equal(adapter.nextDeadline(), 1050);

  // Response 2 arrives 7 ms later: continues on segment 1 with zero delay and cancels pending close.
  const secondAudio = adapter.push(
    {
      type: "audio-delta",
      responseId: "google-resp-2",
      itemId: "google-item-2",
      delta: b64Pcm(7680, 3200),
      raw: {},
    },
    1007,
  );
  assert.deepEqual(
    secondAudio.map((e) => e.type),
    ["speech.audio"],
  );
  assert.equal((secondAudio[0] as Extract<UpstreamEvent, { type: "speech.audio" }>).segment, 1);
  assert.equal(adapter.nextDeadline(), null);

  const secondText = adapter.push(
    {
      type: "audio-transcript-delta",
      responseId: "google-resp-2",
      itemId: "google-item-2",
      delta: "book club on Saturdays.",
      raw: {},
    },
    1180,
  );
  assert.deepEqual(secondText, [{ type: "speech.text", segment: 1, text: "book club on Saturdays." }]);

  // Response 2 finishes at t=2000; flushing at deadline t=2050 seals segment 1.
  assert.deepEqual(
    adapter.push({ type: "audio-done", responseId: "google-resp-2", itemId: "google-item-2", raw: {} }, 2000),
    [],
  );
  assert.equal(adapter.nextDeadline(), 2050);
  assert.deepEqual(adapter.flush(2049), []);
  assert.deepEqual(adapter.flush(2050), [{ type: "speech.end", segment: 1, reason: "done" }]);
  assert.equal(adapter.nextDeadline(), null);

  // A distinct response 471 ms later opens segment 2.
  const nextReply = adapter.push(
    {
      type: "audio-delta",
      responseId: "google-resp-3",
      itemId: "google-item-3",
      delta: b64Pcm(5760, 2500),
      raw: {},
    },
    2521,
  );
  assert.deepEqual(
    nextReply.map((e) => e.type),
    ["speech.start", "speech.audio"],
  );
  assert.equal((nextReply[0] as Extract<UpstreamEvent, { type: "speech.start" }>).segment, 2);
});

test("Live 1 reports speech-started during a pending deferred end as done, not interrupted", () => {
  const adapter = createLiveAdapter();
  adapter.push(
    { type: "audio-delta", responseId: "r1", itemId: "i1", delta: b64Pcm(4800, 2000), raw: {} },
    1000,
  );
  adapter.push(
    {
      type: "audio-transcript-done",
      responseId: "r1",
      itemId: "i1",
      transcript: "All finished.",
      raw: {},
    },
    1200,
  );
  adapter.push({ type: "audio-done", responseId: "r1", itemId: "i1", raw: {} }, 1200);
  adapter.push({ type: "response-done", responseId: "r1", status: "completed", raw: {} }, 1200);
  assert.equal(adapter.nextDeadline(), 1250);

  // speech-started arrives inside the split window after generation already completed -> must end as "done".
  const evs = adapter.push({ type: "speech-started", raw: { serverContent: { interrupted: true } } }, 1210);
  assert.deepEqual(evs, [
    { type: "speech.end", segment: 1, reason: "done", transcript: "All finished." },
  ]);
  assert.equal(adapter.nextDeadline(), null);

  // By contrast, speech-started while actively generating (no audio-done/response-done yet) ends as "interrupted".
  adapter.push(
    { type: "audio-delta", responseId: "r2", itemId: "i2", delta: b64Pcm(4800, 2000), raw: {} },
    2000,
  );
  const interrupted = adapter.push(
    { type: "speech-started", raw: { serverContent: { interrupted: true } } },
    2050,
  );
  assert.deepEqual(interrupted, [{ type: "speech.end", segment: 2, reason: "interrupted", audioGapMs: 50 }]);
});

test("Live 1 measures interruption gap from the last real audio chunk, ignoring transcript and stub deltas", () => {
  const adapter = createLiveAdapter();
  const ids = { responseId: "r1", itemId: "i1", raw: {} };
  adapter.push({ type: "audio-delta", ...ids, delta: b64Pcm(4800, 2000) }, 100);
  adapter.push({ type: "audio-chunk", ...ids, delta: b64Pcm(4800, 0) }, 300);
  adapter.push({ type: "audio-transcript-delta", ...ids, delta: "Last word." }, 480);
  adapter.push({ type: "audio-delta", ...ids, delta: "AAA=" }, 900);
  adapter.push({ type: "audio-delta", ...ids, delta: "" }, 1000);
  assert.deepEqual(adapter.push({ type: "speech-started", raw: {} }, 1400), [
    { type: "speech.end", segment: 1, reason: "interrupted", audioGapMs: 1100 },
  ]);
});

test("Live 1 flushes pending split close immediately when user speech or tool call starts", () => {
  const adapter = createLiveAdapter();
  adapter.push(
    { type: "audio-delta", responseId: "r1", itemId: "i1", delta: b64Pcm(4800, 2000), raw: {} },
    100,
  );
  adapter.push({ type: "audio-done", responseId: "r1", itemId: "i1", raw: {} }, 200);
  assert.equal(adapter.nextDeadline(), 250);

  const evs = adapter.push(
    { type: "custom", rawType: "voiceActivity", raw: { voiceActivity: { type: "ACTIVITY_START" } } },
    220,
  );
  assert.deepEqual(evs, [
    { type: "speech.end", segment: 1, reason: "done" },
    { type: "user.speech", phase: "start" },
  ]);
  assert.equal(adapter.nextDeadline(), null);
});

test("Duplex seals immediately when already quiet before audio-transcript-done, and drains voiced tail on mid-word yield", () => {
  const adapter = createDuplexAdapter();

  // Normal completion: 3 quiet chunks (120 ms) ALREADY arrived before audio-transcript-done -> 0 ms delay.
  assert.deepEqual(
    adapter.push(
      {
        type: "custom",
        rawType: "output.transcript.start",
        raw: { source: "model", transcript_id: "tr_1", event_type: "output.transcript.start" },
      },
      100,
    ),
    [{ type: "speech.start", segment: 1 }],
  );
  for (const rms of [5, 8, 2200, 3100, 4, 6, 5]) {
    const out = adapter.push({ type: "audio-chunk", delta: b64Pcm(1920, rms), raw: {} }, 140);
    assert.equal(out.length, 1);
    assert.equal(out[0].type, "speech.audio");
  }
  const normalEnd = adapter.push(
    {
      type: "audio-transcript-done",
      responseId: "r1",
      itemId: "i1",
      transcript: "Hello there.",
      raw: { transcript_id: "tr_1", event_type: "output.transcript.stop" },
    },
    500,
  );
  assert.deepEqual(normalEnd, [
    { type: "speech.end", segment: 1, reason: "done", transcript: "Hello there." },
  ]);

  // Mid-word yield (measured pattern from raw-duplex-bargein tr_1): voiced right up to audio-transcript-done,
  // followed by 160 ms of voiced vocoder tail [2210, 2098, 952, 312] then silence [8, 13, 8, 3].
  adapter.push(
    {
      type: "custom",
      rawType: "output.transcript.start",
      raw: { source: "model", transcript_id: "tr_2", event_type: "output.transcript.start" },
    },
    1000,
  );
  adapter.push({ type: "audio-chunk", delta: b64Pcm(1920, 2228), raw: {} }, 1040);
  // audio-transcript-done arrives while voiced -> must NOT seal yet.
  assert.deepEqual(
    adapter.push(
      {
        type: "audio-transcript-done",
        responseId: "r1",
        itemId: "i2",
        transcript: "Opened in 1883",
        raw: { transcript_id: "tr_2", event_type: "output.transcript.stop" },
      },
      1080,
    ),
    [],
  );

  // All 4 voiced tail chunks MUST be preserved inside segment 2.
  for (const rms of [2210, 2098, 952, 312]) {
    const out = adapter.push({ type: "audio-chunk", delta: b64Pcm(1920, rms), raw: {} }, 1120);
    assert.equal(out.length, 1);
    assert.equal(out[0].type, "speech.audio");
    assert.equal((out[0] as Extract<UpstreamEvent, { type: "speech.audio" }>).segment, 2);
  }
  // 2 quiet decay chunks (80 ms) stay inside; 3rd quiet chunk (120 ms) seals without leaking silence.
  assert.equal(adapter.push({ type: "audio-chunk", delta: b64Pcm(1920, 8), raw: {} }, 1280)[0].type, "speech.audio");
  assert.equal(adapter.push({ type: "audio-chunk", delta: b64Pcm(1920, 13), raw: {} }, 1320)[0].type, "speech.audio");
  assert.deepEqual(adapter.push({ type: "audio-chunk", delta: b64Pcm(1920, 8), raw: {} }, 1360), [
    { type: "speech.end", segment: 2, reason: "done", transcript: "Opened in 1883" },
  ]);
  // Subsequent inter-segment silence is dropped.
  assert.deepEqual(adapter.push({ type: "audio-chunk", delta: b64Pcm(1920, 3), raw: {} }, 1400), []);
});

test("Duplex supports transcript-only-in-done utterances and voiced-audio fallback opening", () => {
  const adapter = createDuplexAdapter();

  // Utterance with no audio-transcript-delta, text delivered only in audio-transcript-done.
  assert.deepEqual(
    adapter.push(
      {
        type: "custom",
        rawType: "output.transcript.start",
        raw: { source: "model", transcript_id: "tr_1", event_type: "output.transcript.start" },
      },
      10,
    ),
    [{ type: "speech.start", segment: 1 }],
  );
  for (const rms of [2500, 1800, 10, 8, 5]) {
    const out = adapter.push({ type: "audio-chunk", delta: b64Pcm(1920, rms), raw: {} }, 50);
    assert.equal(out[0].type, "speech.audio");
  }
  assert.deepEqual(
    adapter.push(
      {
        type: "audio-transcript-done",
        responseId: "r1",
        itemId: "i1",
        transcript: "Got it.",
        raw: { transcript_id: "tr_1", event_type: "output.transcript.stop" },
      },
      250,
    ),
    [{ type: "speech.end", segment: 1, reason: "done", transcript: "Got it." }],
  );

  // Voiced audio without output.transcript.start opens fallback segment; quiet audio does not.
  assert.deepEqual(adapter.push({ type: "audio-chunk", delta: b64Pcm(1920, 25), raw: {} }, 300), []);
  const fallback = adapter.push({ type: "audio-chunk", delta: b64Pcm(1920, 1500), raw: {} }, 340);
  assert.deepEqual(
    fallback.map((e) => e.type),
    ["speech.start", "speech.audio"],
  );
  assert.equal((fallback[0] as Extract<UpstreamEvent, { type: "speech.start" }>).segment, 2);

  // Error closes the open segment before emitting error.
  const errEvs = adapter.push({ type: "error", message: "boom", raw: {} }, 400);
  assert.deepEqual(errEvs, [
    { type: "speech.end", segment: 2, reason: "done" },
    { type: "error" },
  ]);
});

test("capabilities and command builders reflect Live 1 vs Duplex explicitly", () => {
  const live = createUpstreamAdapter("live");
  assert.deepEqual(live.capabilities, { profile: "relay", canInject: true });
  assert.equal(typeof live.commands.inject, "function");

  const pcm = new Uint8Array([1, 2, 3, 4]);
  assert.deepEqual(live.commands.audio(pcm), {
    type: "input-audio-append",
    audio: Buffer.from(pcm).toString("base64"),
  });
  assert.deepEqual(live.commands.toolResult("call-1", "send", { answer: "Canberra." }), {
    type: "conversation-item-create",
    item: {
      type: "function-call-output",
      callId: "call-1",
      name: "send",
      output: '{"answer":"Canberra."}',
    },
  });
  assert.deepEqual(live.commands.inject!("Continue now."), [
    {
      type: "conversation-item-create",
      item: { type: "text-message", role: "user", text: "Continue now." },
    },
    { type: "response-create" },
  ]);

  const duplex = createUpstreamAdapter("duplex");
  assert.deepEqual(duplex.capabilities, { profile: "front", canInject: false });
  assert.equal(duplex.commands.inject, undefined);
  assert.deepEqual(duplex.commands.audio(pcm), {
    type: "input-audio-append",
    audio: Buffer.from(pcm).toString("base64"),
  });
  assert.deepEqual(duplex.commands.toolResult("call-2", "send", '{"ok":true}'), {
    type: "conversation-item-create",
    item: {
      type: "function-call-output",
      callId: "call-2",
      name: "send",
      output: '{"ok":true}',
    },
  });
});
