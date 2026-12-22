/**
 * AudioWorkletProcessor for local browser microphone PCM capture.
 * Runs off the main thread inside AudioWorkletGlobalScope (replaces deprecated ScriptProcessorNode).
 * Zero network access; posts raw mono Float32 PCM chunks to the extension content script only.
 */

class OosaiPcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const targetFrameMs = options?.processorOptions?.frameMs || 85;
    this.chunkSize = Math.max(512, Math.round((sampleRate * targetFrameMs) / 1000));
    this.buffer = new Float32Array(this.chunkSize);
    this.offset = 0;
    this.stopped = false;

    this.port.onmessage = (event) => {
      if (event.data?.type === 'stop') {
        if (this.offset > 0) {
          const tail = this.buffer.slice(0, this.offset);
          this.port.postMessage({ type: 'pcm', samples: tail, sampleRate }, [tail.buffer]);
          this.offset = 0;
        }
        this.stopped = true;
      }
    };
  }

  process(inputs) {
    if (this.stopped) return false;
    const channel = inputs?.[0]?.[0];
    if (!channel || channel.length === 0) return true;

    let readPos = 0;
    while (readPos < channel.length) {
      const remaining = this.chunkSize - this.offset;
      const toCopy = Math.min(remaining, channel.length - readPos);
      this.buffer.set(channel.subarray(readPos, readPos + toCopy), this.offset);
      this.offset += toCopy;
      readPos += toCopy;

      if (this.offset >= this.chunkSize) {
        const out = this.buffer;
        this.buffer = new Float32Array(this.chunkSize);
        this.offset = 0;
        this.port.postMessage({ type: 'pcm', samples: out, sampleRate }, [out.buffer]);
      }
    }
    return true;
  }
}

registerProcessor('oosai-pcm-processor', OosaiPcmProcessor);
