export const CANCEL_BYTE = 0xff;
export const DEFAULT_TARGET_SAMPLE_RATE = 16000;
export const DEFAULT_FRAME_SAMPLES = 512;

export function encodeCancelFrame() {
  return new Uint8Array([CANCEL_BYTE]);
}

export function clampFloatToInt16(sample) {
  if (!Number.isFinite(sample)) {
    return 0;
  }
  const clamped = Math.max(-1, Math.min(1, sample));
  if (clamped < 0) {
    return Math.max(-32768, Math.round(clamped * 0x8000));
  }
  return Math.min(32767, Math.round(clamped * 0x7fff));
}

export function createResamplerState() {
  return {
    pos: 0,
    prevSample: 0,
    hasPrev: false
  };
}

export function downsampleFloat32ToInt16(
  input,
  inputSampleRate,
  outputSampleRate = DEFAULT_TARGET_SAMPLE_RATE,
  state = null
) {
  if (!(input instanceof Float32Array) && !Array.isArray(input)) {
    throw new TypeError('pcm-recorder-worklet: input must be a Float32Array or numeric array');
  }
  if (!Number.isFinite(inputSampleRate) || inputSampleRate <= 0) {
    throw new RangeError('pcm-recorder-worklet: inputSampleRate must be a positive finite number');
  }
  if (!Number.isFinite(outputSampleRate) || outputSampleRate <= 0) {
    throw new RangeError('pcm-recorder-worklet: outputSampleRate must be a positive finite number');
  }
  if (outputSampleRate > inputSampleRate) {
    throw new RangeError('pcm-recorder-worklet: upsampling is not supported (outputSampleRate > inputSampleRate)');
  }

  const len = input.length;
  if (len === 0) {
    return new Int16Array(0);
  }

  if (inputSampleRate === outputSampleRate) {
    const out = new Int16Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = clampFloatToInt16(input[i]);
    }
    if (state) {
      state.pos = 0;
      state.prevSample = input[len - 1];
      state.hasPrev = true;
    }
    return out;
  }

  const ratio = inputSampleRate / outputSampleRate;
  let pos = state ? state.pos : 0;
  const prevSample = state && state.hasPrev ? state.prevSample : 0;

  const temp = [];
  while (pos < len) {
    const i0 = Math.floor(pos);
    const frac = pos - i0;

    if (frac === 0) {
      if (i0 < 0) {
        temp.push(clampFloatToInt16(prevSample));
      } else {
        temp.push(clampFloatToInt16(input[i0]));
      }
      pos += ratio;
      continue;
    }

    const i1 = i0 + 1;
    if (i1 >= len) {
      // Wait for next chunk so linear interpolation stays phase-continuous.
      break;
    }

    const s0 = i0 < 0 ? prevSample : input[i0];
    const s1 = input[i1];
    const safeS0 = Number.isFinite(s0) ? s0 : 0;
    const safeS1 = Number.isFinite(s1) ? s1 : 0;
    temp.push(clampFloatToInt16(safeS0 + (safeS1 - safeS0) * frac));
    pos += ratio;
  }

  if (state) {
    state.pos = pos - len;
    state.prevSample = input[len - 1];
    state.hasPrev = true;
  }

  return Int16Array.from(temp);
}

export function computeRms(samples) {
  if (!samples || samples.length === 0) {
    return 0;
  }
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (Number.isFinite(s)) {
      sumSq += s * s;
      count++;
    }
  }
  if (count === 0) {
    return 0;
  }
  return Math.sqrt(sumSq / count);
}

export function computeInt16Rms(pcm) {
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

export function createRmsGate(options = {}) {
  const threshold = Number.isFinite(options.threshold) ? options.threshold : 0.02;
  const attackFrames = Number.isInteger(options.attackFrames) && options.attackFrames >= 1
    ? options.attackFrames
    : 2;
  const hangoverFrames = Number.isInteger(options.hangoverFrames) && options.hangoverFrames >= 0
    ? options.hangoverFrames
    : 8;

  let active = false;
  let aboveCount = 0;
  let belowCount = 0;

  return {
    push(samples) {
      const rms = samples instanceof Int16Array ? computeInt16Rms(samples) : computeRms(samples);
      let speakingStarted = false;
      let speakingEnded = false;

      if (rms >= threshold) {
        aboveCount++;
        belowCount = 0;
        if (!active && aboveCount >= attackFrames) {
          active = true;
          speakingStarted = true;
        }
      } else {
        aboveCount = 0;
        if (active) {
          belowCount++;
          if (belowCount > hangoverFrames) {
            active = false;
            belowCount = 0;
            speakingEnded = true;
          }
        }
      }

      return { active, speakingStarted, speakingEnded, rms };
    },
    reset() {
      active = false;
      aboveCount = 0;
      belowCount = 0;
    },
    isActive() {
      return active;
    }
  };
}

export function createFrameAccumulator(frameSamples = DEFAULT_FRAME_SAMPLES) {
  if (!Number.isInteger(frameSamples) || frameSamples <= 0) {
    throw new RangeError('pcm-recorder-worklet: frameSamples must be a positive integer');
  }

  let pending = new Int16Array(frameSamples);
  let offset = 0;

  return {
    push(chunk) {
      const frames = [];
      let read = 0;
      while (read < chunk.length) {
        const space = frameSamples - offset;
        const copyCount = Math.min(space, chunk.length - read);
        pending.set(chunk.subarray(read, read + copyCount), offset);
        offset += copyCount;
        read += copyCount;
        if (offset === frameSamples) {
          frames.push(pending);
          pending = new Int16Array(frameSamples);
          offset = 0;
        }
      }
      return frames;
    },
    flush() {
      if (offset === 0) {
        return null;
      }
      const tail = pending.subarray(0, offset).slice();
      offset = 0;
      return tail;
    },
    pendingLength() {
      return offset;
    }
  };
}
