/**
 * Self-contained AudioWorkletProcessor for browser mic capture.
 * Converts incoming Float32 audio (typically 48 kHz) into phase-continuous
 * 16 kHz mono Int16 PCM frames with an RMS barge-in energy gate and
 * zero-copy ArrayBuffer transfer.
 *
 * Register in the browser with:
 *   await audioContext.audioWorklet.addModule('/pcm-recorder-worklet.js');
 *   const node = new AudioWorkletNode(audioContext, 'pcm-recorder-worklet', {
 *     processorOptions: { targetSampleRate: 16000, frameSamples: 512, rmsThreshold: 0.02 }
 *   });
 */

function clampFloatToInt16(sample) {
  if (!Number.isFinite(sample)) {
    return 0;
  }
  const clamped = Math.max(-1, Math.min(1, sample));
  if (clamped < 0) {
    return Math.max(-32768, Math.round(clamped * 0x8000));
  }
  return Math.min(32767, Math.round(clamped * 0x7fff));
}

function computeInt16Rms(pcm) {
  if (!pcm || pcm.length === 0) {
    return 0;
  }
  let sumSq = 0;
  for (let i = 0; i < pcm.length; i++) {
    const normalized = pcm[i] < 0 ? pcm[i] / 0x8000 : pcm[i] / 0x7fff;
    sumSq += normalized * normalized;
  }
  return Math.sqrt(sumSq / pcm.length);
}

class PcmRecorderWorklet extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetSampleRate = Number.isFinite(opts.targetSampleRate) && opts.targetSampleRate > 0
      ? opts.targetSampleRate
      : 16000;
    this.frameSamples = Number.isInteger(opts.frameSamples) && opts.frameSamples > 0
      ? opts.frameSamples
      : 512;
    this.rmsThreshold = Number.isFinite(opts.rmsThreshold) ? opts.rmsThreshold : 0.02;
    this.attackFrames = Number.isInteger(opts.attackFrames) && opts.attackFrames >= 1
      ? opts.attackFrames
      : 2;
    this.hangoverFrames = Number.isInteger(opts.hangoverFrames) && opts.hangoverFrames >= 0
      ? opts.hangoverFrames
      : 8;

    this.inputSampleRate = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000;
    this.ratio = this.inputSampleRate / this.targetSampleRate;
    this.pos = 0;
    this.prevSample = 0;
    this.hasPrev = false;

    this.pending = new Int16Array(this.frameSamples);
    this.offset = 0;

    this.gateActive = false;
    this.aboveCount = 0;
    this.belowCount = 0;
  }

  _downsample(input) {
    const len = input.length;
    if (len === 0) {
      return new Int16Array(0);
    }
    if (this.inputSampleRate === this.targetSampleRate) {
      const out = new Int16Array(len);
      for (let i = 0; i < len; i++) {
        out[i] = clampFloatToInt16(input[i]);
      }
      this.pos = 0;
      this.prevSample = input[len - 1];
      this.hasPrev = true;
      return out;
    }

    const temp = [];
    let pos = this.pos;
    const prevSample = this.hasPrev ? this.prevSample : 0;

    while (pos < len) {
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      if (frac === 0) {
        temp.push(clampFloatToInt16(i0 < 0 ? prevSample : input[i0]));
        pos += this.ratio;
        continue;
      }
      const i1 = i0 + 1;
      if (i1 >= len) {
        break;
      }
      const s0 = i0 < 0 ? prevSample : input[i0];
      const s1 = input[i1];
      const safeS0 = Number.isFinite(s0) ? s0 : 0;
      const safeS1 = Number.isFinite(s1) ? s1 : 0;
      temp.push(clampFloatToInt16(safeS0 + (safeS1 - safeS0) * frac));
      pos += this.ratio;
    }

    this.pos = pos - len;
    this.prevSample = input[len - 1];
    this.hasPrev = true;
    return Int16Array.from(temp);
  }

  _stepGate(rms) {
    let speakingStarted = false;
    let speakingEnded = false;

    if (rms >= this.rmsThreshold) {
      this.aboveCount++;
      this.belowCount = 0;
      if (!this.gateActive && this.aboveCount >= this.attackFrames) {
        this.gateActive = true;
        speakingStarted = true;
      }
    } else {
      this.aboveCount = 0;
      if (this.gateActive) {
        this.belowCount++;
        if (this.belowCount > this.hangoverFrames) {
          this.gateActive = false;
          this.belowCount = 0;
          speakingEnded = true;
        }
      }
    }

    return { speakingStarted, speakingEnded };
  }

  process(inputs) {
    const channel = inputs && inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) {
      return true;
    }

    const chunk = this._downsample(channel);
    let read = 0;
    while (read < chunk.length) {
      const space = this.frameSamples - this.offset;
      const copyCount = Math.min(space, chunk.length - read);
      this.pending.set(chunk.subarray(read, read + copyCount), this.offset);
      this.offset += copyCount;
      read += copyCount;

      if (this.offset === this.frameSamples) {
        const frame = this.pending;
        this.pending = new Int16Array(this.frameSamples);
        this.offset = 0;

        const rms = computeInt16Rms(frame);
        const gate = this._stepGate(rms);
        if (gate.speakingStarted) {
          this.port.postMessage({
            type: 'barge-in',
            rms,
            cancelByte: 0xff
          });
        }
        if (gate.speakingEnded) {
          this.port.postMessage({
            type: 'speech-end',
            rms
          });
        }

        const buffer = frame.buffer;
        this.port.postMessage(
          {
            type: 'pcm',
            pcm: buffer,
            sampleRate: this.targetSampleRate,
            rms,
            vadActive: this.gateActive
          },
          [buffer]
        );
      }
    }

    return true;
  }
}

registerProcessor('pcm-recorder-worklet', PcmRecorderWorklet);
