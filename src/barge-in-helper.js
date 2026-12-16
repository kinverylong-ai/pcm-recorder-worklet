import { CANCEL_BYTE, encodeCancelFrame } from './dsp.js';

export function createBargeInController(options = {}) {
  const {
    onInterrupt,
    onPcmFrame,
    onVadEvent,
    getWebSocket,
    minVadProbability = 0.82
  } = options;

  function sendCancel() {
    const ws = typeof getWebSocket === 'function' ? getWebSocket() : null;
    if (ws && ws.readyState === 1) {
      ws.send(encodeCancelFrame());
      return true;
    }
    return false;
  }

  function handleWorkletMessage(event) {
    const msg = event && event.data ? event.data : event;
    if (!msg || typeof msg !== 'object') {
      return;
    }

    if (msg.type === 'pcm' && msg.pcm instanceof ArrayBuffer) {
      if (typeof onPcmFrame === 'function') {
        onPcmFrame(msg.pcm, msg.rms, msg.vadActive);
      }
      return;
    }

    if (msg.type === 'barge-in') {
      if (typeof onInterrupt === 'function') {
        onInterrupt(msg);
      }
      sendCancel();
    }
  }

  function handleVadProbability(probability) {
    if (typeof onVadEvent === 'function') {
      onVadEvent(probability);
    }
    if (!Number.isFinite(probability) || probability <= minVadProbability) {
      return false;
    }
    if (typeof onInterrupt === 'function') {
      onInterrupt({ type: 'vad-barge-in', probability, cancelByte: CANCEL_BYTE });
    }
    sendCancel();
    return true;
  }

  return {
    handleWorkletMessage,
    handleVadProbability,
    sendCancel
  };
}
