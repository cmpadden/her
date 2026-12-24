import assert from "node:assert/strict";
import { test } from "node:test";
import { Timeline, textAtSample } from "../agent/lib/timeline.ts";

test("Timeline enforces single writer and strictly increasing utterance IDs", () => {
  const tl = new Timeline();
  const u1 = tl.open({ turn: 1, author: "voice", role: "ack" });
  assert.equal(u1.id, 1);
  assert.equal(tl.openId, 1);

  // Cannot open a second utterance while one is open.
  assert.throws(() => tl.open({ turn: 1, author: "agent", role: "answer" }));

  // Once sealed, a new utterance can open.
  assert.ok(tl.seal(1));
  assert.equal(tl.openId, undefined);
  const u2 = tl.open({ turn: 1, author: "agent", role: "answer" });
  assert.equal(u2.id, 2);

  // Cannot mint an older or duplicate explicit ID.
  assert.ok(tl.seal(2));
  assert.throws(() => tl.open({ id: 2, turn: 2, author: "voice", role: "aside" }));
  assert.throws(() => tl.open({ id: 1, turn: 2, author: "voice", role: "aside" }));
});

test("Timeline enforces fencing, contiguous audio, non-decreasing cues, and monotonic cancel", () => {
  const tl = new Timeline();
  const u1 = tl.open({ turn: 1, author: "agent", role: "answer" });

  assert.equal(tl.appendAudio(u1.id, 960, 0), 0);
  assert.equal(tl.appendAudio(u1.id, 960, 960), 960);
  // Gap or overlap rejected
  assert.equal(tl.appendAudio(u1.id, 960, 0), null);
  assert.equal(tl.appendAudio(u1.id, 960, 2000), null);
  assert.equal(u1.samples, 1920);

  // Cues must have non-decreasing `at`
  assert.deepEqual(tl.addCue(u1.id, "Hello ", 0), { at: 0, text: "Hello " });
  assert.deepEqual(tl.addCue(u1.id, "world", 1920), { at: 1920, text: "world" });
  assert.equal(tl.addCue(u1.id, "backwards", 960), null);

  // Cancel is terminal and idempotent
  assert.ok(tl.cancel(u1.id));
  assert.equal(u1.state, "cancelled");
  assert.equal(tl.openId, undefined);
  assert.equal(tl.cancel(u1.id), null);

  // Audio, cues, and seal are all rejected after cancel
  assert.equal(tl.appendAudio(u1.id, 960, 1920), null);
  assert.equal(tl.addCue(u1.id, "more", 1920), null);
  assert.equal(tl.seal(u1.id), null);

  // Cancel after seal is allowed (e.g. while buffered audio still plays on client)
  const u2 = tl.open({ turn: 2, author: "agent", role: "answer" });
  tl.appendAudio(u2.id, 24000, 0);
  assert.ok(tl.seal(u2.id));
  assert.equal(tl.appendAudio(u2.id, 960, 24000), null);
  assert.ok(tl.cancel(u2.id));
  assert.equal(u2.state, "cancelled");
  assert.equal(tl.cancel(u2.id), null);
});

test("Timeline clamps playhead acknowledgements monotonically and within sent samples", () => {
  const tl = new Timeline();
  const u = tl.open({ turn: 1, author: "agent", role: "answer" });
  tl.appendAudio(u.id, 24000, 0);

  assert.equal(tl.ackHeard(u.id, -100), 0);
  assert.equal(tl.ackHeard(u.id, 12000), 12000);
  // Regression is ignored (monotonic)
  assert.equal(tl.ackHeard(u.id, 6000), 12000);
  // Beyond sent samples is clamped
  assert.equal(tl.ackHeard(u.id, 999_999), 24000);
  assert.equal(u.heard, 24000);
});

test("textAtSample obeys caption-follows-playhead invariant for spoken and written utterances", () => {
  const tl = new Timeline();
  const spoken = tl.open({ turn: 1, author: "agent", role: "answer" });
  tl.addCue(spoken.id, "The Brooklyn Bridge ", 0);
  tl.appendAudio(spoken.id, 24000, 0);
  tl.addCue(spoken.id, "opened in 1883.", 24000);
  tl.appendAudio(spoken.id, 24000, 24000);
  tl.seal(spoken.id, 48000, "The Brooklyn Bridge opened in eighteen eighty-three.");

  // Zero samples played -> nothing shown
  assert.equal(textAtSample(spoken, 0), "");
  assert.equal(textAtSample(spoken, 0, { spreadWords: true }), "");

  // Mid-first cue: never leaks second cue, spreads words monotonically
  assert.equal(textAtSample(spoken, 1, { spreadWords: true }), "The ");
  assert.equal(textAtSample(spoken, 10000, { spreadWords: true }), "The Brooklyn ");
  assert.equal(textAtSample(spoken, 20000, { spreadWords: true }), "The Brooklyn Bridge ");
  assert.equal(textAtSample(spoken, 23999), "The Brooklyn Bridge ");

  // At second cue: second cue starts appearing, finalText NOT yet used
  assert.equal(textAtSample(spoken, 24000, { spreadWords: true }), "The Brooklyn Bridge opened ");
  assert.equal(textAtSample(spoken, 40000, { spreadWords: true }), "The Brooklyn Bridge opened in 1883.");

  // Only once fully heard does finalText replace the line
  assert.equal(
    textAtSample(spoken, 48000, { spreadWords: true }),
    "The Brooklyn Bridge opened in eighteen eighty-three.",
  );

  // Written utterances show immediately with 0 samples
  const written = tl.open({ turn: 2, author: "agent", role: "answer", written: true });
  assert.equal(tl.appendAudio(written.id, 960, 0), null);
  tl.addCue(written.id, "Written answer here.", 0);
  tl.seal(written.id, 0);
  assert.equal(textAtSample(written, 0), "Written answer here.");
});

test("Timeline tracks voicedEnd as the sample index just past the last voiced chunk", () => {
  const tl = new Timeline();
  const u = tl.open({ turn: 1, author: "voice", role: "aside" });
  assert.equal(u.voicedEnd, 0);

  // Leading silence does not advance voicedEnd.
  assert.equal(tl.appendAudio(u.id, 960, 0, false), 0);
  assert.equal(u.samples, 960);
  assert.equal(u.voicedEnd, 0);

  // Voiced chunk advances voicedEnd to the end of that chunk.
  assert.equal(tl.appendAudio(u.id, 960, 960, true), 960);
  assert.equal(u.samples, 1920);
  assert.equal(u.voicedEnd, 1920);

  // Mid-utterance silent pause leaves voicedEnd at previous voiced end.
  assert.equal(tl.appendAudio(u.id, 960, 1920, false), 1920);
  assert.equal(u.samples, 2880);
  assert.equal(u.voicedEnd, 1920);

  // Later voiced chunk advances voicedEnd past the pause.
  assert.equal(tl.appendAudio(u.id, 960, 2880, true), 2880);
  assert.equal(u.samples, 3840);
  assert.equal(u.voicedEnd, 3840);

  // Trailing silence (explicit false or omitted) leaves voicedEnd at last voiced sample.
  assert.equal(tl.appendAudio(u.id, 1920, 3840, false), 3840);
  assert.equal(tl.appendAudio(u.id, 960, 5760), 5760);
  assert.equal(u.samples, 6720);
  assert.equal(u.voicedEnd, 3840);

  // Sealing or cancelling preserves voicedEnd and rejects further audio.
  assert.ok(tl.seal(u.id));
  assert.equal(tl.appendAudio(u.id, 960, 6720, true), null);
  assert.equal(u.voicedEnd, 3840);

  const written = tl.open({ turn: 2, author: "agent", role: "answer", written: true });
  assert.equal(written.voicedEnd, 0);
});
