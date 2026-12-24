// AudioWorklet: downsample a native-rate mono microphone into 20 ms PCM16LE
// packets. Integrate whole and fractional samples across render quanta, so a
// 44.1 kHz device doesn't lose part of a sample with every packet.
class Capture extends AudioWorkletProcessor {
  constructor({ processorOptions: { rate } }) {
    super();
    this.width = sampleRate / rate;
    this.remaining = this.width;
    this.sum = 0;
    this.size = rate / 50;
    this.packet = new Int16Array(this.size);
    this.index = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      const value = channel[i];
      let weight = 1;
      while (weight >= this.remaining) {
        this.sum += value * this.remaining;
        this.packet[this.index++] = Math.max(-32768, Math.min(32767, (this.sum * 32768) / this.width));
        if (this.index === this.size) {
          this.port.postMessage(this.packet.buffer, [this.packet.buffer]);
          this.packet = new Int16Array(this.size);
          this.index = 0;
        }
        weight -= this.remaining;
        this.remaining = this.width;
        this.sum = 0;
      }
      this.sum += value * weight;
      this.remaining -= weight;
    }
    return true;
  }
}
registerProcessor("capture", Capture);
