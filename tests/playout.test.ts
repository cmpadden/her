import assert from "node:assert/strict";
import { test } from "node:test";
import { outputRate } from "../agent/lib/protocol.ts";
import { PlayoutBuffer, type PlayoutEvent } from "../web/playout.ts";

function sine24k(samples: number, freq = 440, amp = 0.6, startIndex = 0): Int16Array {
  const out = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * freq * (startIndex + i)) / outputRate) * amp * 32767);
  }
  return out;
}

function silence24k(samples: number): Int16Array {
  return new Int16Array(samples);
}

function renderAll(buf: PlayoutBuffer, quanta: number, outRate = 48_000, quantumSize = 128) {
  const audio = new Float32Array(quanta * quantumSize);
  const events: PlayoutEvent[] = [];
  const tmp = new Float32Array(quantumSize);
  for (let q = 0; q < quanta; q++) {
    events.push(...buf.render(tmp, outRate));
    audio.set(tmp, q * quantumSize);
  }
  return { audio, events };
}

function maxSampleStep(audio: Float32Array, from = 0, to = audio.length): number {
  let max = 0;
  for (let i = Math.max(1, from); i < Math.min(audio.length, to); i++) {
    const diff = Math.abs(audio[i] - audio[i - 1]);
    if (diff > max) max = diff;
  }
  return max;
}

function toneMagnitude(seg: Float32Array, freq: number, sampleRate: number): number {
  let re = 0;
  let im = 0;
  for (let i = 0; i < seg.length; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (seg.length - 1));
    const angle = (2 * Math.PI * freq * i) / sampleRate;
    re += seg[i] * w * Math.cos(angle);
    im -= seg[i] * w * Math.sin(angle);
  }
  return Math.hypot(re, im);
}

test("PlayoutBuffer plays utterances strictly in id order and reports started/playhead/drained", () => {
  const buf = new PlayoutBuffer();
  const s1 = sine24k(2400);
  const s2 = sine24k(2400, 880);

  buf.push(1, 0, s1, 0);
  buf.seal(1, s1.length);
  buf.push(2, 0, s2, 5);
  buf.seal(2, s2.length);

  // Late frames for older or sealed ids are fenced/dropped.
  buf.push(1, 2400, s1, 10);

  const { events } = renderAll(buf, 100, 48_000);
  const lifecycle = events.filter((e) => e.type === "started" || e.type === "drained");
  assert.deepEqual(lifecycle, [
    { type: "started", id: 1 },
    { type: "drained", id: 1 },
    { type: "started", id: 2 },
    { type: "drained", id: 2 },
  ]);

  const p1 = events.filter(
    (e): e is Extract<PlayoutEvent, { type: "playhead" }> => e.type === "playhead" && e.id === 1,
  );
  const p2 = events.filter(
    (e): e is Extract<PlayoutEvent, { type: "playhead" }> => e.type === "playhead" && e.id === 2,
  );
  assert.ok(p1.length >= 2);
  assert.equal(p1.at(-1)?.sample, 2400);
  assert.equal(p2.at(-1)?.sample, 2400);
  for (let i = 1; i < p1.length; i++) assert.ok(p1[i].sample >= p1[i - 1].sample);
  for (let i = 1; i < p2.length; i++) assert.ok(p2[i].sample >= p2[i - 1].sample);
});

test("PlayoutBuffer resamples continuously across odd chunk sizes and render-quantum boundaries", () => {
  for (const outRate of [24_000, 44_100, 48_000]) {
    const total = 4800;
    const full = sine24k(total, 500, 0.7);

    const refBuf = new PlayoutBuffer();
    refBuf.push(1, 0, full, 0);
    refBuf.seal(1, total);
    const outSamples = Math.ceil((total * outRate) / outputRate);
    const refOut = new Float32Array(outSamples);
    refBuf.render(refOut, outRate);

    const chunkBuf = new PlayoutBuffer();
    let offset = 0;
    const chunkSizes = [137, 251, 960, 419, 1009, 313, 1711];
    for (const size of chunkSizes) {
      const end = Math.min(total, offset + size);
      chunkBuf.push(1, offset, full.subarray(offset, end), 0);
      offset = end;
    }
    assert.equal(offset, total);
    chunkBuf.seal(1, total);

    const quanta = Math.ceil(outSamples / 128);
    const { audio } = renderAll(chunkBuf, quanta, outRate, 128);

    let maxErr = 0;
    for (let i = 0; i < outSamples; i++) {
      const err = Math.abs(audio[i] - refOut[i]);
      if (err > maxErr) maxErr = err;
    }
    assert.ok(maxErr < 1e-5, `rate=${outRate} maxErr=${maxErr}`);

    const expectedStep = 0.7 * ((2 * Math.PI * 500) / outRate);
    const actualStep = maxSampleStep(audio, 64, outSamples - 64);
    assert.ok(
      actualStep < expectedStep * 1.15,
      `rate=${outRate} actualStep=${actualStep} expected<=${expectedStep * 1.15}`,
    );
  }
});

test("PlayoutBuffer resampler meets image rejection (<=-50 dB) and passband (+-0.5 dB up to 9 kHz)", () => {
  const n = 24_000;
  for (const outRate of [48_000, 44_100]) {
    const renderTone = (freq: number) => {
      const buf = new PlayoutBuffer();
      buf.push(1, 0, sine24k(n, freq, 0.5), 0);
      buf.seal(1, n);
      const { audio } = renderAll(buf, Math.ceil((outRate * 1.1) / 128), outRate, 128);
      return audio.subarray(8192, 8192 + 16_384);
    };

    const y1 = renderTone(1000);
    const y5 = renderTone(5000);
    const y9 = renderTone(9000);

    const m1 = toneMagnitude(y1, 1000, outRate);
    const m5 = toneMagnitude(y5, 5000, outRate);
    const m9 = toneMagnitude(y9, 9000, outRate);
    const img5 = toneMagnitude(y5, 19_000, outRate);
    const img9 = toneMagnitude(y9, 15_000, outRate);

    const img5Db = 20 * Math.log10(img5 / m5);
    const img9Db = 20 * Math.log10(img9 / m9);
    const droop5Db = 20 * Math.log10(m5 / m1);
    const droop9Db = 20 * Math.log10(m9 / m1);

    assert.ok(img5Db <= -50, `24k->${outRate} 5kHz image ${img5Db.toFixed(1)} dB > -50 dB`);
    assert.ok(img9Db <= -50, `24k->${outRate} 9kHz image ${img9Db.toFixed(1)} dB > -50 dB`);
    assert.ok(Math.abs(droop5Db) <= 0.5, `24k->${outRate} 5kHz passband ${droop5Db.toFixed(2)} dB`);
    assert.ok(Math.abs(droop9Db) <= 0.5, `24k->${outRate} 9kHz passband ${droop9Db.toFixed(2)} dB`);
  }
});

test("PlayoutBuffer cancel fades smoothly (~5 ms) without clicking and fences future frames", () => {
  const buf = new PlayoutBuffer();
  const tone = sine24k(12_000, 440, 0.8);
  buf.push(1, 0, tone, 0);
  buf.seal(1, tone.length);

  const pre = renderAll(buf, 19, 48_000);
  assert.ok(pre.events.some((e) => e.type === "started" && e.id === 1));

  const cutSample = buf.cancel(1);
  assert.ok(cutSample !== null && cutSample > 1000 && cutSample < 12_000);
  assert.equal(buf.cancel(1), null);
  buf.push(1, 12_000, sine24k(960), 100);

  const post = renderAll(buf, 6, 48_000);
  assert.ok(post.events.some((e) => e.type === "cut" && e.id === 1 && e.sample === cutSample));

  const stitched = new Float32Array(128 + post.audio.length);
  stitched.set(pre.audio.subarray(pre.audio.length - 128), 0);
  stitched.set(post.audio, 128);
  assert.ok(maxSampleStep(stitched) < 0.08, `cancel click detected: maxStep=${maxSampleStep(stitched)}`);

  let tailEnergy = 0;
  for (let i = 260; i < post.audio.length; i++) tailEnergy += Math.abs(post.audio[i]);
  assert.equal(tailEnergy, 0);
});

test("PlayoutBuffer cancel still cuts an older sealed utterance after a newer one superseded an unsealed one", () => {
  const buf = new PlayoutBuffer();
  buf.push(3, 0, sine24k(48_000), 0);
  buf.seal(3, 48_000);
  buf.push(4, 0, sine24k(2400), 0); // never sealed
  buf.push(5, 0, sine24k(2400), 0); // supersedes 4
  buf.seal(5, 2400);

  renderAll(buf, 40, 48_000);
  const cut = buf.cancel(3);
  assert.ok(cut !== null && cut > 0, `expected cancel(3) to cut playing utterance, got ${cut}`);

  // Late frames for cancelled 3 and superseded 4 are still dropped.
  buf.push(3, 48_000, sine24k(960), 100);
  buf.push(4, 2400, sine24k(960), 100);

  const after = renderAll(buf, 120, 48_000);
  assert.ok(!after.events.some((e) => e.type === "playhead" && e.id === 3));
  assert.ok(!after.events.some((e) => e.type === "started" && e.id === 4));
  assert.ok(after.events.some((e) => e.type === "started" && e.id === 5));
  assert.ok(after.events.some((e) => e.type === "drained" && e.id === 5));
});

test("PlayoutBuffer cancelAll immediately cuts all buffered utterances with zero output afterward", () => {
  const buf = new PlayoutBuffer();
  buf.push(1, 0, sine24k(24_000), 0);
  buf.seal(1, 24_000);
  buf.push(2, 0, sine24k(24_000), 5);
  buf.seal(2, 24_000);

  renderAll(buf, 20, 48_000);
  const all = buf.cancelAll();
  const cuts = all.filter((e): e is Extract<PlayoutEvent, { type: "cut" }> => e.type === "cut");
  assert.equal(cuts.length, 2);
  assert.equal(cuts[0].id, 1);
  assert.ok(cuts[0].sample > 0);
  assert.deepEqual(cuts[1], { type: "cut", id: 2, sample: 0 });
  assert.ok(all.some((e) => e.type === "audible" && e.active === false));

  const after = renderAll(buf, 20, 48_000);
  let energy = 0;
  for (const v of after.audio) energy += Math.abs(v);
  assert.equal(energy, 0);
  assert.equal(after.events.length, 0);
});

test("PlayoutBuffer hold while idle leaks zero audio when an utterance arrives later", () => {
  const buf = new PlayoutBuffer();
  buf.hold();
  renderAll(buf, 10, 48_000);

  buf.push(1, 0, sine24k(24_000), 100);
  buf.seal(1, 24_000);
  const held = renderAll(buf, 100, 48_000);
  let energy = 0;
  for (const v of held.audio) energy += Math.abs(v);
  assert.equal(energy, 0, "must output pure silence when held while idle");
  assert.equal(held.events.length, 0);

  buf.release();
  const played = renderAll(buf, 500, 48_000);
  assert.ok(played.events.some((e) => e.type === "drained" && e.id === 1));
});

test("PlayoutBuffer hold and release fade (~10 ms) without clicking or discarding audio", () => {
  const buf = new PlayoutBuffer();
  const tone = sine24k(9600, 440, 0.7);
  buf.push(1, 0, tone, 0);
  buf.seal(1, tone.length);

  const part1 = renderAll(buf, 20, 48_000);
  const readBeforeHold = buf.state.sample;

  buf.hold();
  const part2 = renderAll(buf, 25, 48_000);
  const readDuringHold = buf.state.sample;
  let heldSilence = 0;
  for (let i = 600; i < part2.audio.length; i++) heldSilence += Math.abs(part2.audio[i]);
  assert.equal(heldSilence, 0);
  assert.ok(readDuringHold > readBeforeHold);

  const part3 = renderAll(buf, 20, 48_000);
  assert.equal(buf.state.sample, readDuringHold);
  assert.equal(part3.events.length, 0);

  buf.release();
  const part4 = renderAll(buf, 200, 48_000);
  assert.ok(part4.events.some((e) => e.type === "drained" && e.id === 1));
  const lastPh = part4.events.filter((e) => e.type === "playhead").at(-1);
  assert.equal(lastPh?.sample, 9600);

  const full = new Float32Array(part1.audio.length + part2.audio.length + part3.audio.length + part4.audio.length);
  let p = 0;
  for (const seg of [part1.audio, part2.audio, part3.audio, part4.audio]) {
    full.set(seg, p);
    p += seg.length;
  }
  assert.ok(maxSampleStep(full) < 0.08, `hold/release click detected: maxStep=${maxSampleStep(full)}`);
});

test("PlayoutBuffer handles mid-utterance underrun by fading, raising target, and rebuffering", () => {
  const buf = new PlayoutBuffer();
  const chunk = sine24k(4800, 440, 0.7);
  buf.push(1, 0, chunk, 0);
  const initialTarget = buf.targetMs;

  const { audio, events } = renderAll(buf, 100, 48_000);
  assert.ok(events.some((e) => e.type === "started" && e.id === 1));
  assert.ok(events.some((e) => e.type === "underrun" && e.id === 1));
  assert.ok(buf.targetMs > initialTarget, `target should rise: ${initialTarget} -> ${buf.targetMs}`);
  assert.equal(buf.state.buffering, true);
  assert.ok(maxSampleStep(audio) < 0.08, `underrun click detected: maxStep=${maxSampleStep(audio)}`);

  // Pushing only 40 ms must not immediately re-anchor mid-word.
  buf.push(1, 4800, sine24k(960, 440, 0.7, 4800), 300);
  const small = renderAll(buf, 5, 48_000);
  assert.equal(buf.state.buffering, true);
  assert.ok(!small.events.some((e) => e.type === "underrun"));

  // 14400 total samples = 0.6 s = exact 264 cycles of 440 Hz (ends at zero).
  buf.push(1, 5760, sine24k(8640, 440, 0.7, 5760), 320);
  buf.seal(1, 4800 + 960 + 8640);
  const resumed = renderAll(buf, 200, 48_000);
  assert.ok(resumed.events.some((e) => e.type === "drained" && e.id === 1));
  assert.ok(maxSampleStep(resumed.audio) < 0.08);
});

test("PlayoutBuffer adaptive jitter target stays tiny for Live 1 bursts and rises for Duplex jitter", () => {
  const liveBuf = new PlayoutBuffer();
  let offset = 0;
  let nowMs = 0;
  const liveChunks = [120, 240, 240, 160, 120, 160, 240, 240, 200, 240, 240, 240];
  let startedAtMs: number | null = null;
  const tmp = new Float32Array(128);
  for (const ms of liveChunks) {
    const n = (ms * outputRate) / 1000;
    liveBuf.push(1, offset, sine24k(n, 440, 0.5, offset), nowMs);
    offset += n;
    const evs = liveBuf.render(tmp, 48_000);
    if (startedAtMs === null && evs.some((e) => e.type === "started")) startedAtMs = nowMs;
    nowMs += 15;
  }
  assert.ok(startedAtMs !== null && startedAtMs <= 15, `Live 1 should start right away, got ${startedAtMs}`);
  assert.ok(liveBuf.targetMs <= 65, `Live 1 target should stay tiny, got ${liveBuf.targetMs}`);

  // Duplex cadence: 40 ms chunks in bursts of 5 with ~85 ms gaps, periodic 170 ms spikes, and ~5% slow drift.
  const duplexBuf = new PlayoutBuffer();
  let dOffset = 0;
  let dNow = 0;
  let dUnderruns = 0;
  const dOut = new Float32Array(128);
  let clock = 0;
  const quantumMs = (128 / 48_000) * 1000;
  for (let i = 0; i < 150; i++) {
    const gap = i === 0 ? 0 : i % 25 === 0 ? 170 : i % 5 === 0 ? 85 : 27;
    dNow += gap;
    while (clock < dNow) {
      const evs = duplexBuf.render(dOut, 48_000);
      dUnderruns += evs.filter((e) => e.type === "underrun").length;
      clock += quantumMs;
    }
    const silent = i < 6 || (i >= 50 && i < 60) || (i >= 100 && i < 110);
    const pcm = silent ? silence24k(960) : sine24k(960, 440, 0.5, dOffset);
    duplexBuf.push(1, dOffset, pcm, dNow);
    dOffset += 960;
  }
  duplexBuf.seal(1, dOffset);
  const tail = renderAll(duplexBuf, 300, 48_000);
  dUnderruns += tail.events.filter((e) => e.type === "underrun").length;
  assert.ok(duplexBuf.targetMs > 120, `Duplex target should adapt higher, got ${duplexBuf.targetMs}`);
  assert.equal(dUnderruns, 0, "Duplex cadence with silence pauses should play with 0 underruns");
});

test("PlayoutBuffer absorbs Duplex drift and a late burst at quiet word boundaries without skipping speech", () => {
  const buf = new PlayoutBuffer();
  const out = new Float32Array(64);
  const events: PlayoutEvent[] = [];
  const voice = sine24k(960, 250, 0.5);
  const quiet = sine24k(960, 250, 0.022); // ~510 int16 RMS: no 10 ms window is silent
  let clock = 0;
  let started = -1;
  let voiced = 0;
  let expected = 0;
  const advance = (until: number) => {
    while (clock < until) {
      const ev = buf.render(out, outputRate);
      events.push(...ev);
      if (ev.some((e) => e.type === "started")) started = clock;
      for (const sample of out) if (Math.abs(sample) > 0.05) voiced++;
      clock += out.length / 24;
    }
  };

  // 20 s of uninterrupted PCM, 5% slow. A delivery stall groups eight frames together.
  for (let i = 0; i < 500; i++) {
    const arrival = (i >= 250 && i < 257 ? 257 : i) * 42;
    advance(arrival);
    const pcm = i % 12 === 6 ? quiet : voice;
    for (const sample of pcm) if (Math.abs(sample / 32768) > 0.05) expected++;
    buf.push(1, i * pcm.length, pcm, arrival);
  }
  buf.seal(1, 500 * 960);
  advance(22_000);
  assert.ok(started >= 0 && started < 130, `unexpected startup delay: ${started}`);
  assert.equal(events.filter((e) => e.type === "underrun").length, 0);
  assert.ok(events.some((e) => e.type === "drained"));
  assert.equal(voiced, expected);
});

test("PlayoutBuffer banks time before an uninterrupted Duplex word when the target is still low", () => {
  // A real call had a 300 ms stall before the first word had any inter-syllable dip.
  const arrivals = [0, 24, 71, 82, 161, 193, 216, 243, 268, 323, 357, 377, 407, 438, 738];
  const buf = new PlayoutBuffer();
  const out = new Float32Array(128);
  let clock = 0;
  let started = false;
  for (const [i, arrival] of arrivals.entries()) {
    while (clock < arrival) {
      const ev = buf.render(out, 48_000);
      if (ev.some((e) => e.type === "started")) started = true;
      assert.ok(!ev.some((e) => e.type === "underrun"));
      clock += out.length / 48;
    }
    buf.push(1, i * 960, i < 7 ? silence24k(960) : sine24k(960, 250, 0.2), arrival);
  }
  assert.ok(started);
  assert.ok(buf.state.sample > 12_000, "should not stall playback for the whole gap");
});

test("PlayoutBuffer protects a short Live 1 opening without delaying a full burst or a sealed reply", () => {
  for (const firstMs of [160, 280]) {
    const buf = new PlayoutBuffer();
    const tone = sine24k(24_000, 250);
    const out = new Float32Array(64);
    const events: PlayoutEvent[] = [];
    let start = -1;
    buf.push(1, 0, tone.subarray(0, firstMs * 24), 0);
    for (let i = 0; i < 500; i++) {
      const now = i * out.length / 24;
      // Recorded opening: 160 ms at t=0, 120 ms at t=11, then nothing until t=509.
      if (i === 5 && firstMs === 160) buf.push(1, 160 * 24, tone.subarray(160 * 24, 280 * 24), 11);
      if (i === 191) {
        buf.push(1, 280 * 24, tone.subarray(280 * 24), 509);
        buf.seal(1, tone.length);
      }
      const ev = buf.render(out, outputRate);
      events.push(...ev);
      if (ev.some((e) => e.type === "started")) start = now;
      if (start >= 0 && now < start + 1000) {
        const offset = Math.round((now - start) * 24);
        for (let j = 0; j < out.length; j++) assert.equal(out[j], tone[offset + j] / 32768);
      }
    }
    assert.ok(start >= 230 && start <= 255, `unexpected startup delay: ${start}`);
    assert.ok(!events.some((e) => e.type === "underrun"));
    assert.ok(events.some((e) => e.type === "drained"));
  }

  const full = new PlayoutBuffer();
  full.push(1, 0, sine24k(350 * 24), 0);
  assert.ok(full.render(new Float32Array(128), 48_000).some((e) => e.type === "started"));
  const short = new PlayoutBuffer();
  short.push(1, 0, sine24k(280 * 24), 0);
  short.seal(1, 280 * 24);
  assert.ok(short.render(new Float32Array(128), 48_000).some((e) => e.type === "started"));
});

test("PlayoutBuffer never strips pauses from ahead-of-real-time audio, even after a hold", () => {
  const parts = [
    sine24k(24_000),
    silence24k(7200),
    sine24k(24_000),
    silence24k(7200),
    sine24k(24_000),
    silence24k(7200),
    sine24k(24_000),
  ];
  const audioMs = parts.reduce((s, p) => s + p.length, 0) / 24; // 4900 ms
  const runCase = (withHold: boolean) => {
    const buf = new PlayoutBuffer();
    const out = new Float32Array(128);
    const qMs = (128 / 48_000) * 1000;
    let offset = 0;
    for (let i = 0; i < parts.length; i++) {
      buf.push(1, offset, parts[i], i * 5);
      offset += parts[i].length;
    }
    buf.seal(1, offset);
    let t = 0;
    let held = false;
    let released = false;
    let drainedAt = -1;
    while (t < audioMs + 1500) {
      if (withHold && !held && t >= 500) {
        buf.hold();
        held = true;
      }
      if (withHold && !released && t >= 1200) {
        buf.release();
        released = true;
      }
      const evs = buf.render(out, 48_000);
      if (evs.some((e) => e.type === "drained" && e.id === 1)) {
        drainedAt = t;
        break;
      }
      t += qMs;
    }
    return drainedAt;
  };

  const baseDrain = runCase(false);
  const heldDrain = runCase(true);
  assert.ok(Math.abs(baseDrain - audioMs) < 20, `expected drain ~${audioMs} ms, got ${baseDrain.toFixed(0)} ms`);
  // 700 ms hold minus ~10 ms fade-down yields ~690 ms extension with zero pauses stripped.
  assert.ok(
    Math.abs(heldDrain - (baseDrain + 690)) < 25,
    `expected held drain ~${(baseDrain + 690).toFixed(0)} ms, got ${heldDrain.toFixed(0)} ms`,
  );
});

test("PlayoutBuffer catches up after hold on a real-time stream by dropping silent stretches only", () => {
  const buf = new PlayoutBuffer();
  const out = new Float32Array(128);
  const qMs = (128 / 48_000) * 1000;
  // Stream 40 ms chunks in real time: 400 ms voiced, 1600 ms silence, 400 ms voiced (2400 ms total).
  const chunks = 60;
  let clock = 0;
  let offset = 0;
  let held = false;
  let released = false;
  let drainedAt = -1;
  let voicedSamples = 0;

  for (let i = 0; i < chunks; i++) {
    const arrival = i * 40;
    while (clock < arrival) {
      if (!held && clock >= 240) {
        buf.hold();
        held = true;
      }
      if (!released && clock >= 1240) {
        buf.release();
        released = true;
      }
      const evs = buf.render(out, 48_000);
      for (const v of out) if (Math.abs(v) > 0.05) voicedSamples++;
      if (evs.some((e) => e.type === "drained" && e.id === 1)) drainedAt = clock;
      clock += qMs;
    }
    const isSilent = i >= 10 && i < 50;
    const pcm = isSilent ? silence24k(960) : sine24k(960, 440, 0.7, offset);
    buf.push(1, offset, pcm, arrival);
    offset += 960;
  }
  buf.seal(1, offset);
  while (drainedAt === -1 && clock < 5000) {
    const evs = buf.render(out, 48_000);
    for (const v of out) if (Math.abs(v) > 0.05) voicedSamples++;
    if (evs.some((e) => e.type === "drained" && e.id === 1)) drainedAt = clock;
    clock += qMs;
  }

  // Without catch-up, a 1000 ms hold on a 2400 ms stream would drain at ~3550 ms.
  // Silence-only catch-up drops the excess silence so it drains close to real time (~2700 ms).
  assert.ok(drainedAt > 0 && drainedAt < 3000, `expected silence catch-up drain < 3000 ms, got ${drainedAt}`);
  // Both 400 ms voiced stretches (800 ms = 38400 samples at 48 kHz minus zero crossings) must stay intact.
  assert.ok(voicedSamples > 30_000, `voiced samples must not be dropped (got ${voicedSamples})`);
});

test("PlayoutBuffer waits cleanly without underrun or target inflation when an ahead-of-real-time segment runs dry", () => {
  // Case 1: Live 1 bursts 1200 ms of audio ahead of real time, then waits 100 ms past the end before seal().
  const buf = new PlayoutBuffer();
  const chunkMs = 120;
  const chunkSamples = (chunkMs * outputRate) / 1000; // 2880
  let offset = 0;
  for (let i = 0; i < 10; i++) {
    const pcm = i === 9 ? silence24k(chunkSamples) : sine24k(chunkSamples, 440, 0.6, offset);
    buf.push(1, offset, pcm, i * 10);
    offset += chunkSamples;
  }
  const targetBeforeDry = buf.targetMs;
  assert.ok(targetBeforeDry <= 65, `expected tiny Live 1 target, got ${targetBeforeDry}`);

  // Render 1350 ms (150 ms past the 1200 ms of buffered data) while still unsealed.
  const dry = renderAll(buf, 510, 48_000);
  assert.ok(dry.events.some((e) => e.type === "started" && e.id === 1));
  assert.equal(
    dry.events.filter((e) => e.type === "underrun").length,
    0,
    "ahead-of-real-time segment must not report underrun while waiting for seal",
  );
  assert.equal(buf.targetMs, targetBeforeDry, "jitter target must not inflate when ahead-of-real-time stream runs dry");
  assert.equal(buf.state.buffering, false);

  // Seal arrives late: finishes remaining lookahead samples and drains cleanly.
  buf.seal(1, offset);
  const sealed = renderAll(buf, 20, 48_000);
  assert.ok(sealed.events.some((e) => e.type === "drained" && e.id === 1));
  assert.equal(sealed.events.filter((e) => e.type === "underrun").length, 0);
  assert.equal(buf.targetMs, targetBeforeDry);

  // Case 2: Ahead-of-real-time segment runs dry mid-tone, then more data arrives before seal.
  const buf2 = new PlayoutBuffer();
  const part1 = sine24k(14_400, 440, 0.6, 0); // 600 ms burst at t=0
  buf2.push(1, 0, part1, 0);
  const target2 = buf2.targetMs;
  const run1 = renderAll(buf2, 260, 48_000); // ~693 ms (runs dry past 600 ms)
  assert.equal(run1.events.filter((e) => e.type === "underrun").length, 0);
  assert.equal(buf2.targetMs, target2);
  assert.ok(maxSampleStep(run1.audio) < 0.08, `click when waiting mid-tone: maxStep=${maxSampleStep(run1.audio)}`);

  const part2 = sine24k(4800, 440, 0.6, 14_400);
  buf2.push(1, 14_400, part2, 700);
  buf2.seal(1, 19_200);
  const run2 = renderAll(buf2, 120, 48_000);
  assert.ok(run2.events.some((e) => e.type === "drained" && e.id === 1));
  assert.equal(run2.events.filter((e) => e.type === "underrun").length, 0);
  assert.ok(maxSampleStep(run2.audio) < 0.08, `click on resume: maxStep=${maxSampleStep(run2.audio)}`);
});

test("PlayoutBuffer reports audible state from rendered audio, drops during trailing silence and hold, and unholds after cancel", () => {
  const buf = new PlayoutBuffer();
  // 300 ms voiced followed by 600 ms trailing silence (like Duplex's open tail after last word).
  buf.push(1, 0, sine24k(7_200, 440, 0.5), 0);
  buf.push(1, 7_200, silence24k(14_400), 10);

  // Render 100 ms (~38 quanta): voiced speech -> audible true with rms > 0.1.
  const duringVoice = renderAll(buf, 38, 48_000);
  const firstAudible = duringVoice.events.find((e) => e.type === "audible" && e.active);
  assert.ok(firstAudible && firstAudible.type === "audible" && firstAudible.id === 1 && firstAudible.rms > 0.1);
  assert.equal(buf.state.audible, true);

  // Render another 550 ms (~206 quanta): past 300 ms speech + 200 ms hangover -> audible turns false even though segment 1 is still open!
  const duringTail = renderAll(buf, 206, 48_000);
  assert.ok(duringTail.events.some((e) => e.type === "audible" && e.active === false));
  assert.equal(buf.state.audible, false);

  // Hold while playing utterance 2, then cancel + release -> utterance 3 plays immediately without staying held.
  buf.seal(1, 21_600);
  renderAll(buf, 200, 48_000);
  buf.push(2, 0, sine24k(12_000, 440, 0.5), 1000);
  renderAll(buf, 38, 48_000);
  assert.equal(buf.state.audible, true);

  buf.hold();
  const afterHold = renderAll(buf, 10, 48_000);
  assert.equal(buf.state.held, true);
  assert.equal(buf.state.audible, false);
  assert.ok(afterHold.events.some((e) => e.type === "audible" && e.active === false));

  buf.cancel(2);
  buf.release();
  assert.equal(buf.state.held, false);

  buf.push(3, 0, sine24k(4_800, 520, 0.5), 1200);
  buf.seal(3, 4_800);
  const nextRun = renderAll(buf, 120, 48_000);
  assert.ok(nextRun.events.some((e) => e.type === "drained" && e.id === 3));
});
