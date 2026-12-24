import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultBargeConfig } from "../agent/lib/protocol.ts";
import { BargeController, duckGain, type BargeAction } from "../web/barge.ts";

function runTicks(
  barge: BargeController,
  count: number,
  dtMs: number,
  input: Parameters<BargeController["tick"]>[1],
): BargeAction[] {
  const all: BargeAction[] = [];
  for (let i = 0; i < count; i++) {
    all.push(...barge.tick(dtMs, input));
  }
  return all;
}

test("BargeController never ducks or holds when eve is not audible", () => {
  const barge = new BargeController();
  barge.configure(defaultBargeConfig("front"));

  const actions = runTicks(barge, 30, 20, {
    voiceActive: true,
    eveAudible: false,
    utteranceId: 1,
    sample: 24_000,
    micRms: 0.15,
    speakerRms: 0,
  });
  assert.deepEqual(actions, []);
  assert.equal(barge.state.phase, "idle");
});

test("Duplex restores gain after 160 ms but counts speech across a short pre-hold pause", () => {
  const barge = new BargeController();
  barge.configure(defaultBargeConfig("front"));
  const play = (ms: number, voiceActive: boolean) => runTicks(barge, ms / 20, 20, {
    voiceActive,
    eveAudible: true,
    utteranceId: 1,
    sample: 12_000,
    micRms: voiceActive ? 0.15 : 0,
    speakerRms: 0.18,
  });
  const duck = [{ type: "gain", value: duckGain }];
  const restore = [{ type: "gain", value: 1 }];
  const hold = [
    { type: "playout.hold" },
    { type: "send", event: { type: "hold", id: 1, sample: 12_000 } },
  ];

  // A lone “mm-hmm” ducks, recovers, and leaves no credit after 420 ms of silence.
  assert.deepEqual(play(460, true), duck);
  assert.deepEqual(play(140, false), []);
  assert.deepEqual(play(20, false), restore);
  assert.deepEqual(play(260, false), []);

  // “Stop. | Hold on”: 200 ms + 300 ms of speech, excluding the 300 ms pause.
  assert.deepEqual(play(200, true), duck);
  assert.deepEqual(play(300, false), restore);
  assert.deepEqual(play(280, true), duck);
  assert.deepEqual(play(20, true), hold);
});

test("BargeController follows duck -> hold -> release on a brief backchannel", () => {
  const barge = new BargeController();
  barge.configure({ duckMs: 60, holdMs: 250, cutMs: 700, releaseMs: 1000 });

  // 60 ms voice -> duck
  const duckActions = runTicks(barge, 3, 20, {
    voiceActive: true,
    eveAudible: true,
    utteranceId: 1,
    sample: 12_000,
    micRms: 0.15,
    speakerRms: 0.18,
  });
  assert.deepEqual(duckActions, [{ type: "gain", value: duckGain }]);
  assert.equal(barge.state.phase, "ducking");

  // Another 200 ms (total 260 ms >= 250 ms) -> hold
  const holdActions = runTicks(barge, 10, 20, {
    voiceActive: true,
    eveAudible: true,
    utteranceId: 1,
    sample: 16_800,
    micRms: 0.16,
    speakerRms: 0.18,
  });
  assert.deepEqual(holdActions, [
    { type: "playout.hold" },
    { type: "send", event: { type: "hold", id: 1, sample: 16_800 } },
  ]);
  assert.equal(barge.state.phase, "held");

  // User keeps voicing "mm-hmm" for another 240 ms (total 500 ms < 700 ms), while playout is paused (eveAudible=false).
  const midActions = runTicks(barge, 12, 20, {
    voiceActive: true,
    eveAudible: false,
    utteranceId: 1,
    sample: 17_000,
    micRms: 0.14,
    speakerRms: 0,
  });
  assert.deepEqual(midActions, []);
  assert.equal(barge.state.phase, "held");

  // User stops talking; after 980 ms silence still held, at 1000 ms -> release!
  const beforeRelease = runTicks(barge, 49, 20, {
    voiceActive: false,
    eveAudible: false,
    utteranceId: 1,
    sample: 17_000,
    micRms: 0.004,
    speakerRms: 0,
  });
  assert.deepEqual(beforeRelease, []);
  assert.equal(barge.state.phase, "held");

  const releaseActions = barge.tick(20, {
    voiceActive: false,
    eveAudible: false,
    utteranceId: 1,
    sample: 17_000,
    micRms: 0.004,
    speakerRms: 0,
  });
  assert.equal(barge.state.phase, "idle");
  assert.deepEqual(releaseActions, [
    { type: "playout.release" },
    { type: "send", event: { type: "release", id: 1 } },
    { type: "gain", value: 1 },
    { type: "vad.falseHold", echoCorrelated: false, peakMicRms: 0.16, peakSpeakerRms: 0.18 },
  ]);
});

test("BargeController bridges brief comma pauses and cuts once active speech reaches cutMs", () => {
  const barge = new BargeController();
  barge.configure({ duckMs: 60, holdMs: 250, cutMs: 700, releaseMs: 1000 });

  // 500 ms speech ("Actually,") -> duck then hold
  runTicks(barge, 25, 20, {
    voiceActive: true,
    eveAudible: true,
    utteranceId: 2,
    sample: 24_000,
    micRms: 0.18,
    speakerRms: 0.15,
  });
  assert.equal(barge.state.phase, "held");

  // 300 ms comma pause (< releaseMs): stays held, does NOT cut during silence!
  const pauseActions = runTicks(barge, 15, 20, {
    voiceActive: false,
    eveAudible: false,
    utteranceId: 2,
    sample: 24_240,
    micRms: 0.005,
    speakerRms: 0,
  });
  assert.deepEqual(pauseActions, []);
  assert.equal(barge.state.phase, "held");

  // 200 ms more speech ("tell me...") -> total spokenMs = 700 ms -> cut!
  const cutActions = runTicks(barge, 10, 20, {
    voiceActive: true,
    eveAudible: false,
    utteranceId: 2,
    sample: 24_240,
    micRms: 0.18,
    speakerRms: 0,
  });
  assert.equal(barge.state.phase, "idle");
  assert.deepEqual(cutActions, [
    { type: "playout.cancel", id: 2 },
    { type: "send", event: { type: "barge", id: 2, sample: 24_240 } },
    { type: "gain", value: 1 },
    { type: "vad.cut" },
  ]);

  // Does not re-trigger on the already-cut utterance id.
  const afterCut = runTicks(barge, 10, 20, {
    voiceActive: true,
    eveAudible: true,
    utteranceId: 2,
    sample: 24_240,
    micRms: 0.2,
    speakerRms: 0.2,
  });
  assert.deepEqual(afterCut, []);
});

test("BargeController handles server cancel and server release during hold, plus mute and duck recovery", () => {
  const barge = new BargeController();
  barge.configure({ duckMs: 60, holdMs: 250, cutMs: 2500, releaseMs: 500 });

  // Brief click triggers duck, then quiet recovers gain without holding.
  runTicks(barge, 4, 20, {
    voiceActive: true,
    eveAudible: true,
    utteranceId: 1,
    sample: 4_800,
    micRms: 0.1,
    speakerRms: 0.15,
  });
  assert.equal(barge.state.phase, "ducking");
  const recover = runTicks(barge, 8, 20, {
    voiceActive: false,
    eveAudible: true,
    utteranceId: 1,
    sample: 8_000,
    micRms: 0.005,
    speakerRms: 0.15,
  });
  assert.deepEqual(recover, [{ type: "gain", value: 1 }]);
  assert.equal(barge.state.phase, "idle");

  // Hold utterance 1, then server cancels it -> releases playout hold state and restores gain, no barge echoed.
  runTicks(barge, 15, 20, {
    voiceActive: true,
    eveAudible: true,
    utteranceId: 1,
    sample: 10_000,
    micRms: 0.15,
    speakerRms: 0.15,
  });
  assert.equal(barge.state.phase, "held");
  assert.deepEqual(barge.onServerCancel(1), [
    { type: "playout.release" },
    { type: "gain", value: 1 },
  ]);
  assert.equal(barge.state.phase, "idle");

  // Hold utterance 2, then server sends utterance.release -> resumes without penalizing VAD.
  runTicks(barge, 15, 20, {
    voiceActive: true,
    eveAudible: true,
    utteranceId: 2,
    sample: 6_000,
    micRms: 0.15,
    speakerRms: 0.15,
  });
  assert.equal(barge.state.phase, "held");
  assert.deepEqual(barge.onServerRelease(2), [
    { type: "playout.release" },
    { type: "gain", value: 1 },
  ]);
  assert.equal(barge.state.phase, "idle");

  // Hold utterance 3, then user mutes -> immediately releases so eve is not frozen.
  runTicks(barge, 15, 20, {
    voiceActive: true,
    eveAudible: true,
    utteranceId: 3,
    sample: 9_000,
    micRms: 0.15,
    speakerRms: 0.15,
  });
  assert.equal(barge.state.phase, "held");
  assert.deepEqual(barge.onMute(true), [
    { type: "playout.release" },
    { type: "send", event: { type: "release", id: 3 } },
    { type: "gain", value: 1 },
  ]);
  assert.equal(barge.state.phase, "idle");
});
