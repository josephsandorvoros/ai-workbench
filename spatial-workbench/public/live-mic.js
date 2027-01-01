class LiveMic extends AudioWorkletProcessor {
  samples = new Int16Array(512);
  offset = 0;

  process(inputs) {
    const mono = inputs[0][0];
    if (mono) {
      for (const sample of mono) {
        this.samples[this.offset++] = Math.max(-32768, Math.min(32767, sample * 32768));
        if (this.offset === this.samples.length) {
          this.port.postMessage(this.samples);
          this.offset = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor("live-mic", LiveMic);
