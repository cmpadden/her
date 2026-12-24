import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultBargeConfig } from "../agent/lib/protocol.ts";
import { BargeController, duckGain } from "../web/barge.ts";
import { VoiceDetector } from "../web/vad.ts";

const frameSamples = 320; // 20 ms at 16 kHz

function silenceFrame(): Int16Array {
  return new Int16Array(frameSamples);
}

function toneFrame(amp: number, freqHz = 440, phaseRef = { idx: 0 }): Int16Array {
  const out = new Int16Array(frameSamples);
  for (let i = 0; i < frameSamples; i++) {
    const t = phaseRef.idx++ / 16_000;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(Math.sin(2 * Math.PI * freqHz * t) * amp * 32767)));
  }
  return out;
}

// Synthetic speech-like waveform with syllabic AM modulation (5 Hz syllables + two formants).
function speechFrame(amp: number, phaseRef = { idx: 0 }): Int16Array {
  const out = new Int16Array(frameSamples);
  for (let i = 0; i < frameSamples; i++) {
    const t = phaseRef.idx++ / 16_000;
    const env = 0.25 + 0.75 * Math.abs(Math.sin(2 * Math.PI * 3.5 * t));
    const wave = 0.65 * Math.sin(2 * Math.PI * 320 * t) + 0.35 * Math.sin(2 * Math.PI * 980 * t);
    out[i] = Math.max(-32768, Math.min(32767, Math.round(env * wave * amp * 32767)));
  }
  return out;
}

function noiseFrame(amp: number, seedRef = { s: 42 }): Int16Array {
  const out = new Int16Array(frameSamples);
  for (let i = 0; i < frameSamples; i++) {
    seedRef.s = (Math.imul(seedRef.s, 1664525) + 1013904223) >>> 0;
    const v = (seedRef.s / 4294967296) * 2 - 1;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * amp * 32767)));
  }
  return out;
}

test("VoiceDetector detects speech above noise floor and rejects low-frequency 60 Hz hum", () => {
  const vad = new VoiceDetector();
  const phase = { idx: 0 };

  // Feed 60 Hz mains hum: high-pass filter should strongly attenuate it so it does not trigger.
  let humTriggers = 0;
  for (let i = 0; i < 40; i++) {
    const res = vad.process(toneFrame(0.08, 60, phase), { eveAudible: false, speakerRms: 0 });
    if (res.active) humTriggers++;
  }
  assert.equal(humTriggers, 0, "60 Hz hum must not trigger voice activity");

  // Feed real speech-band signal: triggers immediately and stays active.
  let activeFrames = 0;
  for (let i = 0; i < 20; i++) {
    const res = vad.process(speechFrame(0.18, phase), { eveAudible: false, speakerRms: 0 });
    if (res.active) activeFrames++;
  }
  assert.ok(activeFrames >= 18, `Expected speech to trigger reliably, got ${activeFrames}/20`);

  // Silence turns activity off after short hangover (~60 ms).
  let offAt = -1;
  for (let i = 0; i < 10; i++) {
    const res = vad.process(silenceFrame(), { eveAudible: false, speakerRms: 0 });
    if (!res.active && offAt === -1) offAt = i;
  }
  assert.ok(offAt >= 1 && offAt <= 5, `Expected hangover release in 1..5 frames, got ${offAt}`);
});

test("VoiceDetector keeps separate adaptive floors for eve silent vs eve audible and ignores mild residual echo", () => {
  const vad = new VoiceDetector();
  const seed = { s: 7 };
  const echoPhase = { idx: 0 };

  // Quiet room baseline while eve is silent.
  for (let i = 0; i < 50; i++) {
    vad.process(noiseFrame(0.008, seed), { eveAudible: false, speakerRms: 0 });
  }
  const silentFloorBefore = vad.state.silentFloor;

  // Eve speaks loudly (speakerRms = 0.25) with 10% residual echo leaking into mic (~0.025 RMS).
  let falsePositives = 0;
  for (let i = 0; i < 80; i++) {
    const res = vad.process(speechFrame(0.032, echoPhase), { eveAudible: true, speakerRms: 0.25 });
    if (res.active) falsePositives++;
  }
  assert.equal(falsePositives, 0, "Residual echo below audible threshold must not trigger");
  assert.ok(
    vad.state.audibleFloor > vad.state.silentFloor * 1.4,
    `Expected audibleFloor (${vad.state.audibleFloor}) to rise above silentFloor (${vad.state.silentFloor})`,
  );
  // Silent floor must remain unaffected by eve's echo.
  assert.ok(Math.abs(vad.state.silentFloor - silentFloorBefore) < 0.002);

  // Echo hangover protects the 100 ms acoustic tail right after eve stops speaking.
  let tailTriggers = 0;
  for (let i = 0; i < 5; i++) {
    const res = vad.process(speechFrame(0.032, echoPhase), { eveAudible: false, speakerRms: 0 });
    if (res.active) tailTriggers++;
  }
  assert.equal(tailTriggers, 0, "Acoustic echo tail right after eve stops must not trigger");
});

test("Duplex only ducks a 460 ms backchannel and never starts a hold on VAD hangover", () => {
  const vad = new VoiceDetector();
  const barge = new BargeController();
  barge.configure(defaultBargeConfig("front"));
  const phase = { idx: 0 };
  function tick(voiced: boolean) {
    const input = { eveAudible: true, speakerRms: 0.1 };
    const res = vad.process(voiced ? toneFrame(0.2, 440, phase) : silenceFrame(), input);
    return barge.tick(20, {
      ...input,
      voiceActive: res.active,
      voiceHangover: res.hangover,
      micRms: res.rms,
      utteranceId: 1,
      sample: 24_000,
    });
  }
  const backchannel = Array.from({ length: 50 }, (_, frame) => tick(frame < 23)).flat();
  assert.deepEqual(backchannel, [{ type: "gain", value: duckGain }, { type: "gain", value: 1 }]);

  // Sustained speech still pauses at exactly 500 ms and waits 1400 ms after VAD falls silent.
  for (let i = 0; i < 24; i++) tick(true);
  assert.equal(barge.state.phase, "ducking");
  assert.equal(tick(true)[0]?.type, "playout.hold");
  for (let i = 0; i < 3 + 69; i++) assert.deepEqual(tick(false), []);
  assert.equal(tick(false)[0]?.type, "playout.release");
});

test("VoiceDetector + BargeController desensitize against strong synthetic delayed echo and stop stuttering", () => {
  const vad = new VoiceDetector();
  const barge = new BargeController();
  barge.configure({ duckMs: 60, holdMs: 250, cutMs: 2500, releaseMs: 400 });

  // Simulate a speaker->mic acoustic path with 60 ms delay (3 frames) and strong 24% echo leakage.
  const speakerDelay = [0, 0, 0];
  const echoPhase = { idx: 0 };
  const speechPhase = { idx: 0 };
  let held = false;
  let holdsCount = 0;
  let cutsCount = 0;

  // Run 12 seconds of continuous eve speech with strong echo, no real user speech.
  for (let frame = 0; frame < 600; frame++) {
    const eveAudible = !held;
    const currentSpk = eveAudible ? 0.28 : 0;
    speakerDelay.push(currentSpk);
    const delayedSpk = speakerDelay.shift()!;

    // Mic receives strong delayed echo proportional to delayed speaker output (initially exceeds threshold).
    const micPcm = delayedSpk > 0 ? speechFrame(delayedSpk * 0.48, echoPhase) : silenceFrame();
    const vadRes = vad.process(micPcm, { eveAudible, speakerRms: currentSpk });
    const actions = barge.tick(20, {
      voiceActive: vadRes.active,
      voiceHangover: vadRes.hangover,
      eveAudible,
      utteranceId: 1,
      sample: frame * 480,
      micRms: vadRes.rms,
      speakerRms: currentSpk,
    });
    for (const a of actions) {
      if (a.type === "playout.hold") {
        held = true;
        holdsCount++;
      } else if (a.type === "playout.release") {
        held = false;
      } else if (a.type === "playout.cancel") {
        cutsCount++;
      } else if (a.type === "vad.falseHold") {
        assert.equal(a.echoCorrelated, true, "Echo-induced false hold must be flagged echoCorrelated");
        vad.recordFalseHold(a);
      }
    }
  }

  assert.equal(cutsCount, 0, "Synthetic echo must never trigger a barge cut");
  assert.ok(
    holdsCount >= 1 && holdsCount <= 2,
    `Expected strong initial echo to trigger at most 1-2 holds before adapting, got ${holdsCount}`,
  );
  assert.ok(vad.state.desensitize > 1.05, `Detector should stay desensitized after echo false hold (${vad.state.desensitize})`);
  assert.ok(vad.state.echoCoupling > 0.2, `Echo coupling should adapt upward (${vad.state.echoCoupling})`);

  // Even after desensitizing to echo, direct loud human speech still triggers barge-in!
  let humanDetected = 0;
  for (let frame = 0; frame < 20; frame++) {
    const res = vad.process(speechFrame(0.45, speechPhase), { eveAudible: true, speakerRms: 0.28 });
    if (res.active) humanDetected++;
  }
  assert.ok(humanDetected >= 15, `Direct human speech must still break through echo adaptation (${humanDetected}/20)`);
});

test("VoiceDetector does not desensitize on a single isolated non-echo backchannel, only on repeated false holds", () => {
  const vad = new VoiceDetector();
  const initialDesens = vad.state.desensitize;

  // One isolated backchannel (not echo-correlated): no desensitization.
  vad.recordFalseHold({ echoCorrelated: false, peakMicRms: 0.14, peakSpeakerRms: 0.15 });
  assert.equal(vad.state.desensitize, initialDesens);

  // Second false hold within window: now desensitize.
  vad.recordFalseHold({ echoCorrelated: false, peakMicRms: 0.14, peakSpeakerRms: 0.15 });
  assert.ok(vad.state.desensitize > initialDesens);
});

test("VoiceDetector adapts out a continuous stationary constant tone and respects mute", () => {
  const vad = new VoiceDetector();
  const phase = { idx: 0 };

  // Constant 440 Hz tone (like a fan or synthetic oscillator) adapts out after ~2 s.
  let lastActive = true;
  for (let i = 0; i < 130; i++) {
    const res = vad.process(toneFrame(0.06, 440, phase), { eveAudible: false, speakerRms: 0 });
    lastActive = res.active;
  }
  assert.equal(lastActive, false, "Stationary constant tone should adapt out instead of looking like endless speech");

  // Muted mic always reports inactive without corrupting floors.
  const floorBefore = vad.state.silentFloor;
  const muted = vad.process(speechFrame(0.5, phase), { eveAudible: true, speakerRms: 0.2, muted: true });
  assert.equal(muted.active, false);
  assert.equal(vad.state.silentFloor, floorBefore);
});
