import { PlayoutBuffer, type PlayoutEvent } from "./playout.ts";

declare const sampleRate: number;
declare const currentTime: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean;
}
declare function registerProcessor(name: string, processorCtor: new () => AudioWorkletProcessor): void;

type Command =
  | { type: "push"; id: number; startSample: number; buffer: ArrayBuffer; byteOffset: number; byteLength: number }
  | { type: "seal"; id: number; samples: number }
  | { type: "cancel"; id: number }
  | { type: "cancel-all" }
  | { type: "hold" }
  | { type: "release" };

class PlayoutProcessor extends AudioWorkletProcessor {
  private buffer = new PlayoutBuffer();

  constructor() {
    super();
    this.port.onmessage = ({ data }: MessageEvent<Command>) => {
      switch (data.type) {
        case "push": {
          const pcm = new Int16Array(data.buffer, data.byteOffset, data.byteLength / 2);
          this.post(this.buffer.push(data.id, data.startSample, pcm, currentTime * 1000));
          break;
        }
        case "seal":
          this.post(this.buffer.seal(data.id, data.samples));
          break;
        case "cancel":
          this.buffer.cancel(data.id);
          this.post(this.buffer.drainEvents());
          break;
        case "cancel-all":
          this.post(this.buffer.cancelAll());
          break;
        case "hold":
          this.buffer.hold();
          break;
        case "release":
          this.buffer.release();
          break;
      }
    };
  }

  private post(events: PlayoutEvent[]) {
    for (let i = 0; i < events.length; i++) {
      this.port.postMessage(events[i]);
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0]?.[0];
    if (!out) return true;
    this.post(this.buffer.render(out, sampleRate));
    return true;
  }
}

registerProcessor("playout", PlayoutProcessor);
