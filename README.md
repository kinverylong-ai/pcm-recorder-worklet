# pcm-recorder-worklet

Self-contained browser `AudioWorkletProcessor` that downsamples 48 kHz Float32 microphone input into phase-continuous 16 kHz mono Int16 PCM frames, paired with an RMS barge-in energy gate and zero-copy `ArrayBuffer` transfers.

## What is included

- `src/pcm-recorder-worklet.js`: self-contained worklet file (no runtime imports) you can pass directly to `audioContext.audioWorklet.addModule(...)`.
- `src/dsp.js`: pure JS downsampler (`downsampleFloat32ToInt16`), `createResamplerState`, `createFrameAccumulator`, `computeRms`, `computeInt16Rms`, and `createRmsGate` (runnable in browsers and Node.js).
- `src/barge-in-helper.js`: thin coordinator helper that routes `barge-in` or external Silero VAD probability triggers (`> 0.82`) into playback cancellation and a single `0xFF` WebSocket cancel byte.

## Why move capture off the main thread

`ScriptProcessorNode` and 250 ms `MediaRecorder` blobs share the main thread with DOM rendering, so UI updates drop audio frames and stall interruption timing. Running capture inside `AudioWorkletProcessor` keeps 128-sample framing on the Web Audio priority thread while transferring `Int16Array` buffers with zero copy (`this.port.postMessage(msg, [buffer])`).

## Browser usage

```js
import { createBargeInController } from 'pcm-recorder-worklet';

await audioContext.audioWorklet.addModule('/pcm-recorder-worklet.js');

const workletNode = new AudioWorkletNode(audioContext, 'pcm-recorder-worklet', {
  processorOptions: {
    targetSampleRate: 16000,
    frameSamples: 512,
    rmsThreshold: 0.02,
    attackFrames: 2,
    hangoverFrames: 8
  }
});

const bargeIn = createBargeInController({
  getWebSocket: () => socket,
  onInterrupt: () => player.stopAndFlushQueue(),
  onPcmFrame: (arrayBuffer) => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(arrayBuffer);
    }
  }
});

workletNode.port.onmessage = bargeIn.handleWorkletMessage;
```

## Pure JS resampler usage (Node or Web Worker)

```js
import {
  createResamplerState,
  downsampleFloat32ToInt16,
  createFrameAccumulator,
  createRmsGate
} from 'pcm-recorder-worklet';

const state = createResamplerState();
const accumulator = createFrameAccumulator(512);
const gate = createRmsGate({ threshold: 0.02, attackFrames: 2, hangoverFrames: 8 });

const pcmChunk = downsampleFloat32ToInt16(float32Chunk, 48000, 16000, state);
for (const frame of accumulator.push(pcmChunk)) {
  const { speakingStarted } = gate.push(frame);
  // send frame (512 Int16 samples = 32 ms at 16 kHz)
}
```

## Running tests

```bash
npm test
```

The `node:test` suite verifies clamping and non-finite input safety, 48 kHz and 44.1 kHz to 16 kHz phase continuity across 128-sample chunks vs monolithic buffers, sine frequency preservation, frame accumulation, RMS hysteresis, `0xFF` cancel frames, and full `AudioWorkletProcessor` execution in a stubbed `AudioWorkletGlobalScope`.

## Limitations

- Uses linear interpolation without an anti-aliasing low-pass filter. That works cleanly for voice barge-in and speech framing where microphone hardware already band-limits input, not for music or mastering-grade resampling.
- RMS energy gating only detects loudness. Desk fans, keyboard clicks, and traffic can trigger false cut-ins; pair `onPcmFrame` with a real speech detector such as quantized Silero VAD ONNX (`handleVadProbability`) in a Web Worker.
- Expects binary WebSockets for the `0xFF` cancel byte. This package does not open `RTCPeerConnection` or handle ICE/STUN/TURN.
- Upsampling (`outputSampleRate > inputSampleRate`) throws a `RangeError`.

## Architecture notes

Design context and caveats (including why WebSockets replaced WebRTC labels and what client VAD trigger timing actually measures) live in our [AudioWorklet and Silero VAD barge-in write-up](https://www.gurdharam.com/blog/webrtc-audioworklet-silero-vad) and [custom voice and field engineering at Gurdharam Enterprise](https://www.gurdharam.com/products/kokoro).

## License

MIT. Built by Gurdharam Enterprise (`UDYAM-PB-03-0079744`).
