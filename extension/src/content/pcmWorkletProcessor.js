/**
 * AudioWorkletProcessor for local browser microphone PCM capture.
 * Runs off the main thread inside AudioWorkletGlobalScope (replaces deprecated ScriptProcessorNode).
 * Includes an optional zero-allocation 80 Hz DC/rumble pre-filter (Direct Form II Transposed).
 * Zero network access; posts raw mono Float32 PCM chunks to the extension content script only.
 */

class OosaiPcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const procOpts = options?.processorOptions || {};
    const targetFrameMs = procOpts.frameMs || 85;
    this.chunkSize = Math.max(512, Math.round((sampleRate * targetFrameMs) / 1000));
    this.buffer = new Float32Array(this.chunkSize);
    this.offset = 0;
    this.stopped = false;

    // Optional lightweight 80 Hz 2nd-order Butterworth DC/rumble pre-filter (scalar state, zero per-frame allocations)
    this.preFilterEnabled = procOpts.highPassPreFilter === true;
    this._z1 = 0;
    this._z2 = 0;
    const fc = Number(procOpts.highPassHz) > 0 ? Number(procOpts.highPassHz) : 80;
    if (sampleRate > fc * 2) {
      const q = Math.SQRT1_2;
      const w0 = (2 * Math.PI * fc) / sampleRate;
      const cosW0 = Math.cos(w0);
      const alpha = Math.sin(w0) / (2 * q);
      const a0 = 1 + alpha;
      this._b0 = (1 + cosW0) / 2 / a0;
      this._b1 = -(1 + cosW0) / a0;
      this._b2 = (1 + cosW0) / 2 / a0;
      this._a1 = (-2 * cosW0) / a0;
      this._a2 = (1 - alpha) / a0;
    } else {
      this.preFilterEnabled = false;
      this._b0 = 1;
      this._b1 = 0;
      this._b2 = 0;
      this._a1 = 0;
      this._a2 = 0;
    }

    this.port.onmessage = (event) => {
      if (event.data?.type === 'stop') {
        if (this.offset > 0) {
          const tail = this.buffer.slice(0, this.offset);
          this.port.postMessage({ type: 'pcm', samples: tail, sampleRate }, [tail.buffer]);
          this.offset = 0;
        }
        this.stopped = true;
      } else if (event.data?.type === 'config') {
        if (event.data.highPassPreFilter !== undefined) {
          this.preFilterEnabled = Boolean(event.data.highPassPreFilter);
          this._z1 = 0;
          this._z2 = 0;
        }
      }
    };
  }

  process(inputs) {
    if (this.stopped) return false;
    const channel = inputs?.[0]?.[0];
    if (!channel || channel.length === 0) return true;

    let readPos = 0;
    const chLen = channel.length;
    const chunkSize = this.chunkSize;
    const preFilter = this.preFilterEnabled;
    const b0 = this._b0;
    const b1 = this._b1;
    const b2 = this._b2;
    const a1 = this._a1;
    const a2 = this._a2;
    let z1 = this._z1;
    let z2 = this._z2;

    while (readPos < chLen) {
      const remaining = chunkSize - this.offset;
      const toCopy = remaining < chLen - readPos ? remaining : chLen - readPos;
      const dst = this.buffer;
      let dstPos = this.offset;

      if (preFilter) {
        for (let i = 0; i < toCopy; i++) {
          const x = channel[readPos + i];
          const y = b0 * x + z1;
          z1 = b1 * x - a1 * y + z2;
          z2 = b2 * x - a2 * y;
          dst[dstPos + i] = y;
        }
      } else {
        for (let i = 0; i < toCopy; i++) {
          dst[dstPos + i] = channel[readPos + i];
        }
      }

      this.offset = dstPos + toCopy;
      readPos += toCopy;

      if (this.offset >= chunkSize) {
        const out = this.buffer;
        this.buffer = new Float32Array(chunkSize);
        this.offset = 0;
        this.port.postMessage({ type: 'pcm', samples: out, sampleRate }, [out.buffer]);
      }
    }

    this._z1 = z1;
    this._z2 = z2;
    return true;
  }
}

registerProcessor('oosai-pcm-processor', OosaiPcmProcessor);
