import { inputRate, type Mode } from "../agent/lib/protocol.ts";
import type { PlayoutEvent } from "./playout.ts";
import playoutWorkletUrl from "./playout-worklet.ts?worker&url";

function meter(node: AudioNode) {
  const analyser = node.context.createAnalyser();
  analyser.fftSize = 1024;
  node.connect(analyser);
  const data = new Float32Array(analyser.fftSize);
  return () => {
    analyser.getFloatTimeDomainData(data);
    let power = 0;
    for (const x of data) power += x * x;
    return Math.sqrt(power / data.length);
  };
}

export class CallAudio {
  private context = new AudioContext({ latencyHint: "interactive" });
  private output = this.context.createGain();
  private stream?: MediaStream;
  private capture?: AudioWorkletNode;
  private playout?: AudioWorkletNode;
  private closed = false;
  private mode: Mode;
  private inputLevel = () => 0;
  private outputLevel = meter(this.output);
  private onMute?: (muted: boolean) => void;
  muted = false;

  constructor(mode: Mode) {
    this.mode = mode;
    this.output.connect(this.context.destination);
  }

  get paused() {
    return !this.closed && this.context.state !== "running";
  }

  // Safari can interrupt the context during a phone call or app switch.
  // If automatic resume is blocked, the user can retry from a fresh tap.
  resume = () => {
    if (this.paused && !document.hidden) void this.context.resume().catch(() => {});
  };

  async start(
    onAudio: (data: ArrayBuffer, muted: boolean) => void,
    onPlayout: (event: PlayoutEvent) => void,
    onLost: () => void,
    onMute?: (muted: boolean) => void,
  ) {
    this.onMute = onMute;
    const ctx = this.context;
    // Unlock inside the tap. Don't strand the UI on a pending Safari resume.
    this.resume();
    document.addEventListener("visibilitychange", this.resume);
    ctx.onstatechange = () => {
      if (this.paused) this.cancelAll();
    };
    const [stream] = await Promise.all([
      navigator.mediaDevices
        .getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
        .then((mic) => {
          if (this.closed) mic.getTracks().forEach((t) => t.stop());
          else this.stream = mic;
          return mic;
        }),
      ctx.audioWorklet.addModule("/capture.js"),
      ctx.audioWorklet.addModule(playoutWorkletUrl),
    ]);
    if (this.closed) return;
    const [track] = stream.getAudioTracks();
    track.onended = onLost;
    track.onunmute = this.resume;
    this.resume();

    const playout = (this.playout = new AudioWorkletNode(ctx, "playout", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    }));
    playout.onprocessorerror = onLost;
    playout.port.onmessage = ({ data }: MessageEvent<PlayoutEvent>) => {
      if (!this.closed) onPlayout(data);
    };
    playout.connect(this.output);

    const mic = ctx.createMediaStreamSource(stream);
    this.inputLevel = meter(mic);
    const capture = (this.capture = new AudioWorkletNode(ctx, "capture", {
      numberOfOutputs: 0,
      channelCountMode: "explicit",
      channelCount: 1,
      processorOptions: { rate: inputRate },
    }));
    capture.onprocessorerror = onLost;
    capture.port.onmessage = ({ data }) => {
      if (this.closed) return;
      // Live 1 needs silence to complete a turn. Gateway fills gaps for Duplex.
      if (!this.muted) onAudio(data, false);
      else if (this.mode === "live") onAudio(new ArrayBuffer(data.byteLength), true);
    };
    mic.connect(capture);
  }

  toggleMute() {
    this.muted = !this.muted;
    this.stream?.getAudioTracks().forEach((track) => {
      track.enabled = !this.muted;
    });
    this.onMute?.(this.muted);
    return this.muted;
  }

  setGain(value: number, rampMs = 30) {
    if (this.closed) return;
    const target = Math.max(0, Math.min(1, value));
    const param = this.output.gain;
    const now = this.context.currentTime;
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
    param.linearRampToValueAtTime(target, now + rampMs / 1000);
  }

  push(id: number, startSample: number, pcm: Int16Array) {
    if (this.closed || this.paused || !this.playout) return;
    this.playout.port.postMessage(
      {
        type: "push",
        id,
        startSample,
        buffer: pcm.buffer,
        byteOffset: pcm.byteOffset,
        byteLength: pcm.byteLength,
      },
      [pcm.buffer],
    );
  }

  seal(id: number, samples: number) {
    if (this.closed || !this.playout) return;
    this.playout.port.postMessage({ type: "seal", id, samples });
  }

  cancel(id: number) {
    if (this.closed || !this.playout) return;
    this.playout.port.postMessage({ type: "cancel", id });
  }

  cancelAll() {
    if (this.closed || !this.playout) return;
    this.playout.port.postMessage({ type: "cancel-all" });
  }

  hold() {
    if (this.closed || !this.playout) return;
    this.playout.port.postMessage({ type: "hold" });
  }

  release() {
    if (this.closed || !this.playout) return;
    this.playout.port.postMessage({ type: "release" });
  }

  levels() {
    return { mic: this.muted ? 0 : this.inputLevel(), speaker: this.outputLevel() };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    document.removeEventListener("visibilitychange", this.resume);
    this.context.onstatechange = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.capture?.port.close();
    this.capture?.disconnect();
    this.playout?.port.close();
    this.playout?.disconnect();
    void this.context.close();
  }
}
