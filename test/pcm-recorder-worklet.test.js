import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  CANCEL_BYTE,
  encodeCancelFrame,
  clampFloatToInt16,
  createResamplerState,
  downsampleFloat32ToInt16,
  computeRms,
  computeInt16Rms,
  createRmsGate,
  createFrameAccumulator,
  createBargeInController
} from '../src/index.js';

function concatInt16(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Int16Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function makeSine(sampleRate, freqHz, durationSec, amplitude = 0.5) {
  const len = Math.floor(sampleRate * durationSec);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude;
  }
  return out;
}

test('clamps Float32 extremes and non-finite values safely to Int16', () => {
  assert.equal(clampFloatToInt16(-2.5), -32768);
  assert.equal(clampFloatToInt16(-1.0), -32768);
  assert.equal(clampFloatToInt16(0.0), 0);
  assert.equal(clampFloatToInt16(1.0), 32767);
  assert.equal(clampFloatToInt16(3.2), 32767);
  assert.equal(clampFloatToInt16(Number.NaN), 0);
  assert.equal(clampFloatToInt16(Number.POSITIVE_INFINITY), 0);
});

test('downsamples 48kHz to 16kHz preserving exact 3:1 ratio and sine frequency', () => {
  const input = makeSine(48000, 440, 0.1, 0.6); // 4800 samples
  const pcm = downsampleFloat32ToInt16(input, 48000, 16000);
  assert.equal(pcm.length, 1600);

  // Count rising zero crossings over 0.1s -> should be ~44 cycles at 440Hz.
  let crossings = 0;
  for (let i = 1; i < pcm.length; i++) {
    if (pcm[i - 1] <= 0 && pcm[i] > 0) crossings++;
  }
  assert.ok(crossings >= 43 && crossings <= 45, `expected ~44 crossings, got ${crossings}`);
});

test('128-sample streaming chunks match monolithic downsample bit-for-bit (48kHz and 44.1kHz)', () => {
  for (const inRate of [48000, 44100]) {
    const input = makeSine(inRate, 320, 0.08, 0.45);
    const mono = downsampleFloat32ToInt16(input, inRate, 16000);

    const state = createResamplerState();
    const parts = [];
    for (let i = 0; i < input.length; i += 128) {
      parts.push(downsampleFloat32ToInt16(input.subarray(i, Math.min(i + 128, input.length)), inRate, 16000, state));
    }
    const streamed = concatInt16(parts);

    assert.equal(streamed.length, mono.length, `length mismatch at ${inRate}Hz`);
    assert.deepEqual(streamed, mono, `sample mismatch at ${inRate}Hz`);
  }
});

test('supports 16kHz passthrough and rejects invalid rates/upsampling', () => {
  const input = new Float32Array([0, 0.5, -0.5, 1]);
  const out = downsampleFloat32ToInt16(input, 16000, 16000);
  assert.deepEqual(Array.from(out), [0, 16384, -16384, 32767]);
  assert.throws(() => downsampleFloat32ToInt16(input, 8000, 16000), RangeError);
  assert.throws(() => downsampleFloat32ToInt16(input, 0, 16000), RangeError);
  assert.throws(() => downsampleFloat32ToInt16('bad', 48000, 16000), TypeError);
});

test('frame accumulator emits exact 512-sample frames and flushes remainder', () => {
  const acc = createFrameAccumulator(512);
  const emitted = [];
  for (let i = 0; i < 30; i++) {
    emitted.push(...acc.push(new Int16Array(43).fill(i)));
  }
  // 30 * 43 = 1290 -> 2 full frames (1024), 266 pending
  assert.equal(emitted.length, 2);
  assert.equal(emitted[0].length, 512);
  assert.equal(emitted[1].length, 512);
  assert.equal(acc.pendingLength(), 266);

  const tail = acc.flush();
  assert.equal(tail.length, 266);
  assert.equal(acc.flush(), null);
});

test('RMS energy gate enforces attack and hangover hysteresis', () => {
  const loud = new Float32Array(128).fill(0.2);
  const quiet = new Float32Array(128).fill(0.001);
  assert.ok(computeRms(loud) > 0.19);
  assert.equal(computeRms(new Float32Array(0)), 0);
  assert.ok(computeInt16Rms(new Int16Array(128).fill(16384)) > 0.49);

  const gate = createRmsGate({ threshold: 0.05, attackFrames: 2, hangoverFrames: 2 });

  // Single spike does not trigger speakingStarted
  let ev = gate.push(loud);
  assert.equal(ev.active, false);
  assert.equal(ev.speakingStarted, false);
  assert.equal(gate.push(quiet).active, false);

  // Two consecutive loud frames trigger speakingStarted
  assert.equal(gate.push(loud).active, false);
  ev = gate.push(loud);
  assert.equal(ev.active, true);
  assert.equal(ev.speakingStarted, true);

  // Hangover keeps active for 2 quiet frames, closes on the 3rd
  assert.equal(gate.push(quiet).active, true);
  assert.equal(gate.push(quiet).active, true);
  ev = gate.push(quiet);
  assert.equal(ev.active, false);
  assert.equal(ev.speakingEnded, true);
});

test('barge-in controller transfers 0xFF cancel byte over open WebSocket', () => {
  const sent = [];
  let interrupted = 0;
  const ctrl = createBargeInController({
    minVadProbability: 0.82,
    onInterrupt: () => { interrupted++; },
    getWebSocket: () => ({ readyState: 1, send: (data) => sent.push(data) })
  });

  assert.equal(ctrl.handleVadProbability(0.75), false);
  assert.equal(interrupted, 0);
  assert.equal(sent.length, 0);

  assert.equal(ctrl.handleVadProbability(0.91), true);
  assert.equal(interrupted, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], new Uint8Array([CANCEL_BYTE]));
  assert.deepEqual(encodeCancelFrame(), new Uint8Array([0xff]));
});

test('AudioWorkletProcessor runs in stubbed AudioWorkletGlobalScope and matches dsp.js', () => {
  const source = fs.readFileSync(new URL('../src/pcm-recorder-worklet.js', import.meta.url), 'utf8');
  let registeredName = null;
  let RegisteredClass = null;

  class MockProcessor {
    constructor() {
      this.posted = [];
      this.port = {
        postMessage: (msg, transfer) => {
          this.posted.push({ msg, transfer });
        }
      };
    }
  }

  vm.runInNewContext(source, {
    AudioWorkletProcessor: MockProcessor,
    sampleRate: 48000,
    registerProcessor(name, cls) {
      registeredName = name;
      RegisteredClass = cls;
    }
  });

  assert.equal(registeredName, 'pcm-recorder-worklet');
  const proc = new RegisteredClass({
    processorOptions: { targetSampleRate: 16000, frameSamples: 512, rmsThreshold: 0.05, attackFrames: 2, hangoverFrames: 1 }
  });

  // Feed 40 quanta * 128 = 5120 samples @ 48kHz -> 1706 downsampled @ 16kHz -> 3 full 512-sample frames
  const input = makeSine(48000, 300, 5120 / 48000, 0.4);
  for (let i = 0; i < input.length; i += 128) {
    assert.equal(proc.process([[input.subarray(i, i + 128)]]), true);
  }

  const pcmMessages = proc.posted.filter((e) => e.msg.type === 'pcm');
  const bargeInMessages = proc.posted.filter((e) => e.msg.type === 'barge-in');

  assert.equal(pcmMessages.length, 3);
  assert.equal(bargeInMessages.length, 1);
  assert.equal(bargeInMessages[0].msg.cancelByte, 0xff);

  // Verify zero-copy transfer list contains the exact ArrayBuffer
  for (const item of pcmMessages) {
    assert.ok(Array.isArray(item.transfer));
    assert.equal(item.transfer[0], item.msg.pcm);
    assert.equal(item.msg.pcm.byteLength, 512 * 2);
  }

  // Verify worklet output is bit-identical to pure dsp.js output
  const expected = downsampleFloat32ToInt16(input, 48000, 16000);
  const workletPcm = concatInt16(pcmMessages.map((e) => new Int16Array(e.msg.pcm)));
  assert.deepEqual(workletPcm, expected.subarray(0, 1536));
});
