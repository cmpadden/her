import assert from "node:assert/strict";
import { chromium, type Page, type WebSocketRoute } from "playwright";
import { createServer } from "vite";
import {
  decodeMicFrame,
  defaultBargeConfig,
  encodeAudioFrame,
  micFlagVoice,
  outputRate,
  parseClientEvent,
  type ClientEvent,
  type ServerEvent,
} from "../agent/lib/protocol.ts";

function sine24k(samples: number, freq = 440, amp = 0.5, startIndex = 0): Int16Array {
  const out = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = Math.round(Math.sin((2 * Math.PI * freq * (startIndex + i)) / outputRate) * amp * 32767);
  }
  return out;
}

// Install a controllable synthetic microphone (silent by default; modulated speech-band tone when active)
// so the test controls voice activity deterministically without a real mic or runaway tone.
async function installControllableMic(page: Page) {
  await page.evaluate(() => {
    let micCtx: AudioContext | undefined;
    let micGain: GainNode | undefined;
    let micActive = false;

    Object.assign(window, {
      setMicActive(on: boolean) {
        micActive = on;
        if (micGain && micCtx) {
          micGain.gain.setValueAtTime(on ? 0.45 : 0, micCtx.currentTime);
        }
      },
    });

    const mediaDevices = {
      async getUserMedia() {
        const ctx = (micCtx = new AudioContext());
        const dest = ctx.createMediaStreamDestination();
        const carrier = ctx.createOscillator();
        carrier.frequency.value = 380;
        const modAmp = ctx.createGain();
        modAmp.gain.value = 0.5;
        const lfo = ctx.createOscillator();
        lfo.frequency.value = 4.5;
        const lfoDepth = ctx.createGain();
        lfoDepth.gain.value = 0.45;
        lfo.connect(lfoDepth);
        lfoDepth.connect(modAmp.gain);
        carrier.connect(modAmp);

        const outGain = (micGain = ctx.createGain());
        outGain.gain.value = micActive ? 0.45 : 0;
        modAmp.connect(outGain);
        outGain.connect(dest);

        carrier.start();
        lfo.start();
        await ctx.resume();
        Object.assign(window, { track: dest.stream.getAudioTracks()[0] });
        return dest.stream;
      },
    };
    Object.defineProperty(navigator, "mediaDevices", {
      value: mediaDevices,
      configurable: true,
    });
  });
}

// No microphone, network model, or Gateway credentials needed. Exercise real
// Web Audio capture/playout worklets and replace only the other end of the socket.
const server = await createServer({ configFile: false, server: { port: 0, host: "127.0.0.1" } });
await server.listen();
try {
  const browser = await chromium.launch({
    channel: "chrome",
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--enable-unsafe-swiftshader"],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const setMic = (on: boolean) =>
      page.evaluate((v) => (window as unknown as { setMicActive(x: boolean): void }).setMicActive(v), on);
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    let socket: WebSocketRoute;
    let connectUrl = "";
    let micSeqs: number[] = [];
    let clientEvents: ClientEvent[] = [];
    let ended = false;
    const emit = (event: ServerEvent) => socket.send(JSON.stringify(event));
    const sendAudio = (id: number, startSample: number, pcm: Int16Array) => {
      const frame = encodeAudioFrame(id, startSample, pcm);
      socket.send(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength));
    };

    const waitForEvent = async (
      predicate: (e: ClientEvent) => boolean,
      timeoutMs = 5000,
    ): Promise<ClientEvent> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = clientEvents.find(predicate);
        if (hit) return hit;
        await page.waitForTimeout(20);
      }
      throw new Error(
        `Timed out waiting for client event (saw ${clientEvents.length}: ${JSON.stringify(clientEvents.slice(-8))})`,
      );
    };

    await page.routeWebSocket("**/eve/v1/voice**", (ws) => {
      socket = ws;
      connectUrl = ws.url();
      micSeqs = [];
      clientEvents = [];
      ended = false;
      const mode = new URL(connectUrl).searchParams.get("mode") === "live" ? "live" : "duplex";
      const profile = mode === "live" ? "relay" : "front";
      ws.onMessage((data) => {
        if (Buffer.isBuffer(data)) {
          const mic = decodeMicFrame(data);
          assert.ok(mic, `Malformed MIC frame (${data.length} bytes)`);
          assert.ok(mic.flags === 0 || mic.flags === micFlagVoice, `Unexpected MIC flags: ${mic.flags}`);
          micSeqs.push(mic.seq);
          return;
        }
        assert.equal(typeof data, "string");
        const event = parseClientEvent(data);
        assert.ok(event, `Malformed client JSON event: ${data}`);
        clientEvents.push(event);
        if (event.type === "end") {
          ended = true;
          void ws.close();
        }
      });
      emit({ type: "ready", profile, barge: defaultBargeConfig(profile) });
    });

    // The desk at /: monitor, playback, mute, hangup, offline preview,
    // AND barge-in (hold->release, hold->cut, server cancel during hold).
    await page.goto(new URL("/?mode=live", server.resolvedUrls!.local[0]).href);
    await installControllableMic(page);
    await page.waitForSelector("canvas");
    const hint = page.locator("#enable-hint");
    assert.ok(await hint.isHidden());
    await hint.waitFor({ state: "visible", timeout: 7500 });
    await hint.locator("span").click();
    assert.ok(await hint.isHidden());
    const status = (label: string) =>
      page.waitForFunction((text) => document.querySelector("#status")?.textContent === text, label);
    await status("Listening");
    assert.equal(new URL(connectUrl).searchParams.get("v"), "2");

    emit({ type: "agent", id: "h1", state: "working" });
    await status("Thinking…");
    emit({ type: "agent", id: "h1", state: "done" });
    await status("Listening");

    emit({ type: "utterance.start", id: 1, turn: 1, author: "agent", role: "answer", written: true });
    emit({ type: "utterance.text", id: 1, at: 0, text: "Written answer for monitor." });
    emit({ type: "utterance.end", id: 1, samples: 0 });
    await page.getByRole("alert").filter({ hasText: "Written answer for monitor." }).waitFor();

    // Hold -> release, verifying full drain after resume.
    const herReleaseSamples = 48_000;
    emit({ type: "utterance.start", id: 2, turn: 2, author: "agent", role: "answer" });
    emit({ type: "utterance.text", id: 2, at: 0, text: "Hello from monitor." });
    for (let off = 0; off < herReleaseSamples; off += 4_800) {
      sendAudio(2, off, sine24k(4_800, 440, 0.35, off));
    }
    emit({ type: "utterance.end", id: 2, samples: herReleaseSamples });
    await status("Speaking");
    await waitForEvent((e) => e.type === "playhead" && e.id === 2 && e.sample > 0);
    await setMic(true);
    await waitForEvent((e) => e.type === "hold" && e.id === 2);
    await setMic(false);
    await waitForEvent((e) => e.type === "release" && e.id === 2);
    await waitForEvent(
      (e) => e.type === "playhead" && e.id === 2 && e.sample === herReleaseSamples && e.done === true,
    );

    // Hold -> cut (barge).
    emit({ type: "utterance.start", id: 3, turn: 3, author: "agent", role: "answer" });
    emit({ type: "utterance.text", id: 3, at: 0, text: "Cut this on monitor." });
    for (let off = 0; off < 72_000; off += 4_800) {
      sendAudio(3, off, sine24k(4_800, 440, 0.35, off));
    }
    emit({ type: "utterance.end", id: 3, samples: 72_000 });
    await waitForEvent((e) => e.type === "playhead" && e.id === 3 && e.sample > 0);
    await setMic(true);
    await waitForEvent((e) => e.type === "hold" && e.id === 3);
    await waitForEvent((e) => e.type === "barge" && e.id === 3);
    await setMic(false);

    // Server cancel during hold -> next utterance still plays.
    emit({ type: "utterance.start", id: 4, turn: 4, author: "agent", role: "answer" });
    emit({ type: "utterance.text", id: 4, at: 0, text: "Server cancel on monitor." });
    for (let off = 0; off < 72_000; off += 4_800) {
      sendAudio(4, off, sine24k(4_800, 440, 0.35, off));
    }
    emit({ type: "utterance.end", id: 4, samples: 72_000 });
    await waitForEvent((e) => e.type === "playhead" && e.id === 4 && e.sample > 0);
    await setMic(true);
    await waitForEvent((e) => e.type === "hold" && e.id === 4);
    emit({ type: "utterance.cancel", id: 4 });
    await setMic(false);

    emit({ type: "utterance.start", id: 5, turn: 5, author: "agent", role: "answer" });
    emit({ type: "utterance.text", id: 5, at: 0, text: "After cancel on monitor." });
    sendAudio(5, 0, sine24k(4_800, 520, 0.4));
    emit({ type: "utterance.end", id: 5, samples: 4_800 });
    await waitForEvent((e) => e.type === "playhead" && e.id === 5 && e.sample === 4_800 && e.done === true);

    // Wait for the previous utterance's release envelope before sampling the
    // resting ribbon. Measure pixels on the desk, not just the call status.
    await status("Listening");
    const ribbonLight = () =>
      page.evaluate(() => {
        const scene = document.querySelector("canvas")!;
        const crop = document.createElement("canvas");
        crop.width = 180;
        crop.height = 64;
        const ctx = crop.getContext("2d")!;
        ctx.drawImage(scene, 550, 272, 180, 64, 0, 0, 180, 64);
        const pixels = ctx.getImageData(0, 0, 180, 64).data;
        let light = 0;
        for (let i = 2; i < pixels.length; i += 4) light += Math.max(0, pixels[i] - 132);
        return light;
      });
    const resting = await ribbonLight();
    assert.ok(resting > 0);
    emit({ type: "utterance.start", id: 6, turn: 6, author: "voice", role: "answer" });
    for (let off = 0; off < 24_000; off += 4_800) sendAudio(6, off, sine24k(4_800, 440, 0.08, off));
    emit({ type: "utterance.end", id: 6, samples: 24_000 });
    await status("Speaking");
    await page.waitForTimeout(180);
    const speaking = await ribbonLight();
    assert.ok(speaking > resting * 1.5, `Expected more light during speech: ${resting} → ${speaking}`);
    await status("Listening");
    assert.ok((await ribbonLight()) < speaking * 0.8, "Ribbon should settle after playback");
    await page.keyboard.press("m");
    await status("Muted");
    await page.keyboard.press("Escape");
    await status("Start voice conversation");
    assert.ok(ended && micSeqs.length > 0);
    assert.ok(await hint.isHidden());
    const notice = page.getByRole("alert");
    await page.mouse.click(640, 300);
    await status("Listening");
    emit({ type: "error", message: "Connection lost. Please reconnect." });
    await notice.waitFor();
    assert.equal(await notice.textContent(), "Connection lost. Please reconnect.");
    await page.mouse.click(640, 300);
    await status("Listening");
    assert.ok(await notice.isHidden());
    await page.keyboard.press("Escape");
    await status("Start voice conversation");
    const previousSocket = socket!;
    await page.goto(new URL("/?demo=true", server.resolvedUrls!.local[0]).href);
    await status("Listening");
    await status("Thinking…");
    await status("Speaking");
    assert.ok(await hint.isHidden());
    await page.keyboard.press("Escape");
    await status("Replay preview");
    assert.equal(socket!, previousSocket);
    await page.goto(new URL("/?view=room&demo=true", server.resolvedUrls!.local[0]).href);
    await status("Listening");
    await page.mouse.click(730, 360);
    await status("Replay preview");
    assert.deepEqual(errors, []);
    console.log("Passed: Her monitor, barge-in, mute, hangup, offline preview and room view");
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
