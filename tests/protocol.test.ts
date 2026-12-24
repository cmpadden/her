import assert from "node:assert/strict";
import { test } from "node:test";
import {
  audioHeaderBytes,
  decodeAudioFrame,
  decodeMicFrame,
  encodeAudioFrame,
  encodeMicFrame,
  frameAudio,
  frameMic,
  micFlagVoice,
  micFrameBytes,
  micPcmBytes,
  parseClientEvent,
} from "../agent/lib/protocol.ts";

test("AUDIO frame round-trips Int16Array and Uint8Array payloads (including unaligned view)", () => {
  const samples = new Int16Array([-32768, -1234, 0, 1234, 32767]);
  const encoded = encodeAudioFrame(42, 9600, samples);
  assert.equal(encoded.byteLength, audioHeaderBytes + samples.byteLength);
  assert.equal(encoded[0], frameAudio);

  const decoded = decodeAudioFrame(encoded);
  assert.ok(decoded);
  assert.equal(decoded.id, 42);
  assert.equal(decoded.startSample, 9600);
  assert.equal(decoded.flags, 0);
  assert.deepEqual([...decoded.pcm], [...samples]);

  // Decode from an odd byteOffset slice to ensure alignment is handled cleanly.
  const padded = new Uint8Array(encoded.byteLength + 1);
  padded.set(encoded, 1);
  const unaligned = decodeAudioFrame(padded.subarray(1));
  assert.ok(unaligned);
  assert.equal(unaligned.id, 42);
  assert.deepEqual([...unaligned.pcm], [...samples]);

  const rawBytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  const encoded2 = encodeAudioFrame(0xffff_ffff, 0xffff_ffff, rawBytes);
  const decoded2 = decodeAudioFrame(encoded2.buffer);
  assert.ok(decoded2);
  assert.equal(decoded2.id, 0xffff_ffff);
  assert.equal(decoded2.startSample, 0xffff_ffff);
  assert.deepEqual([...decoded2.pcm], [...samples]);
});

test("decodeAudioFrame rejects malformed AUDIO frames without throwing", () => {
  const valid = encodeAudioFrame(1, 0, new Int16Array([10, 20]));

  assert.equal(decodeAudioFrame(new Uint8Array(11)), null);
  assert.equal(decodeAudioFrame(new Uint8Array(13)), null);

  const wrongKind = valid.slice();
  wrongKind[0] = frameMic;
  assert.equal(decodeAudioFrame(wrongKind), null);

  const badFlags = valid.slice();
  badFlags[1] = 1;
  assert.equal(decodeAudioFrame(badFlags), null);

  const badReserved = valid.slice();
  badReserved[2] = 1;
  assert.equal(decodeAudioFrame(badReserved), null);

  const zeroId = valid.slice();
  zeroId[4] = zeroId[5] = zeroId[6] = zeroId[7] = 0;
  assert.equal(decodeAudioFrame(zeroId), null);
});

test("MIC frame round-trips exact 640-byte PCM16 frames and flags", () => {
  const pcm = new Uint8Array(micPcmBytes);
  for (let i = 0; i < pcm.length; i++) pcm[i] = i & 0xff;

  const f0 = encodeMicFrame(0, pcm, 0);
  assert.equal(f0.byteLength, micFrameBytes);
  assert.equal(f0[0], frameMic);
  const d0 = decodeMicFrame(f0);
  assert.ok(d0);
  assert.equal(d0.seq, 0);
  assert.equal(d0.flags, 0);
  assert.equal(d0.voiceActive, false);
  assert.deepEqual(d0.pcm, pcm);

  const f1 = encodeMicFrame(0xffff_ffff, pcm, micFlagVoice);
  const d1 = decodeMicFrame(f1.buffer);
  assert.ok(d1);
  assert.equal(d1.seq, 0xffff_ffff);
  assert.equal(d1.flags, micFlagVoice);
  assert.equal(d1.voiceActive, true);
  assert.deepEqual(d1.pcm, pcm);
});

test("decodeMicFrame rejects wrong size, kind, flags or reserved bytes", () => {
  const valid = encodeMicFrame(7, new Uint8Array(micPcmBytes), 0);

  assert.equal(decodeMicFrame(new Uint8Array(0)), null);
  assert.equal(decodeMicFrame(new Uint8Array(micPcmBytes)), null);
  assert.equal(decodeMicFrame(new Uint8Array(micFrameBytes - 1)), null);
  assert.equal(decodeMicFrame(new Uint8Array(micFrameBytes + 1)), null);

  const wrongKind = valid.slice();
  wrongKind[0] = frameAudio;
  assert.equal(decodeMicFrame(wrongKind), null);

  const badFlags = valid.slice();
  badFlags[1] = 2;
  assert.equal(decodeMicFrame(badFlags), null);

  const badReserved = valid.slice();
  badReserved[3] = 1;
  assert.equal(decodeMicFrame(badReserved), null);

  assert.throws(() => encodeMicFrame(-1, new Uint8Array(micPcmBytes)));
  assert.throws(() => encodeMicFrame(0, new Uint8Array(638)));
});

test("parseClientEvent accepts every valid ClientEvent and rejects garbage safely", () => {
  assert.deepEqual(parseClientEvent(JSON.stringify({ type: "end" })), { type: "end" });
  assert.deepEqual(parseClientEvent(JSON.stringify({ type: "playhead", id: 3, sample: 4800 })), {
    type: "playhead",
    id: 3,
    sample: 4800,
  });
  assert.deepEqual(
    parseClientEvent(JSON.stringify({ type: "playhead", id: 3, sample: 4800, done: true })),
    { type: "playhead", id: 3, sample: 4800, done: true },
  );
  assert.deepEqual(parseClientEvent(JSON.stringify({ type: "hold", id: 1, sample: 0 })), {
    type: "hold",
    id: 1,
    sample: 0,
  });
  assert.deepEqual(parseClientEvent(JSON.stringify({ type: "release", id: 1 })), {
    type: "release",
    id: 1,
  });
  assert.deepEqual(parseClientEvent(JSON.stringify({ type: "barge", id: 2, sample: 12000 })), {
    type: "barge",
    id: 2,
    sample: 12000,
  });

  const invalid = [
    "",
    "end",
    "{broken",
    "null",
    "[]",
    JSON.stringify({ type: "unknown" }),
    JSON.stringify({ type: "playhead", id: 0, sample: 0 }),
    JSON.stringify({ type: "playhead", id: -1, sample: 0 }),
    JSON.stringify({ type: "playhead", id: 1.5, sample: 0 }),
    JSON.stringify({ type: "playhead", id: 1, sample: -5 }),
    JSON.stringify({ type: "playhead", id: 1, sample: 0x1_0000_0000 }),
    JSON.stringify({ type: "playhead", id: 1, sample: 10, done: false }),
    JSON.stringify({ type: "playhead", id: 1, sample: 10, done: "yes" }),
    JSON.stringify({ type: "hold", id: 1 }),
    JSON.stringify({ type: "release", id: 0 }),
    JSON.stringify({ type: "barge", id: "1", sample: 0 }),
    "x".repeat(20_000),
  ];
  for (const raw of invalid) {
    assert.equal(parseClientEvent(raw), null, `should reject: ${raw.slice(0, 60)}`);
  }
});
