export const CANCEL_BYTE: 0xff;
export const DEFAULT_TARGET_SAMPLE_RATE: 16000;
export const DEFAULT_FRAME_SAMPLES: 512;

export interface ResamplerState {
  pos: number;
  prevSample: number;
  hasPrev: boolean;
}

export interface RmsGateOptions {
  threshold?: number;
  attackFrames?: number;
  hangoverFrames?: number;
}

export interface RmsGateEvent {
  active: boolean;
  speakingStarted: boolean;
  speakingEnded: boolean;
  rms: number;
}

export interface RmsGate {
  push(samples: Float32Array | Int16Array | number[]): RmsGateEvent;
  reset(): void;
  isActive(): boolean;
}

export interface FrameAccumulator {
  push(chunk: Int16Array): Int16Array[];
  flush(): Int16Array | null;
  pendingLength(): number;
}

export interface BargeInControllerOptions {
  onInterrupt?: (event: unknown) => void;
  onPcmFrame?: (pcm: ArrayBuffer, rms: number, vadActive: boolean) => void;
  onVadEvent?: (probability: number) => void;
  getWebSocket?: () => { readyState: number; send(data: Uint8Array): void } | null;
  minVadProbability?: number;
}

export function encodeCancelFrame(): Uint8Array;
export function clampFloatToInt16(sample: number): number;
export function createResamplerState(): ResamplerState;
export function downsampleFloat32ToInt16(
  input: Float32Array | number[],
  inputSampleRate: number,
  outputSampleRate?: number,
  state?: ResamplerState | null
): Int16Array;
export function computeRms(samples: Float32Array | number[]): number;
export function computeInt16Rms(pcm: Int16Array): number;
export function createRmsGate(options?: RmsGateOptions): RmsGate;
export function createFrameAccumulator(frameSamples?: number): FrameAccumulator;
export function createBargeInController(options?: BargeInControllerOptions): {
  handleWorkletMessage(event: unknown): void;
  handleVadProbability(probability: number): boolean;
  sendCancel(): boolean;
};
