import { applyRasterFillMask, computeRasterFillMask, prepareRasterFill, type RasterFillField } from './raster-fill';

interface InitMessage {
  type: 'init';
  sessionId: number;
  width: number;
  height: number;
  seedX: number;
  seedY: number;
  gap: number;
  source: Uint8ClampedArray;
  target: Uint8ClampedArray;
  fillRgba: [number, number, number, number];
}

interface ComputeMessage {
  type: 'compute';
  sessionId: number;
  requestId: number;
  tolerance: number;
}

interface DisposeMessage {
  type: 'dispose';
  sessionId: number;
}

type WorkerRequest = InitMessage | ComputeMessage | DisposeMessage;

interface SessionData {
  field: RasterFillField;
  source: Uint8ClampedArray;
  target: Uint8ClampedArray;
  fillRgba: [number, number, number, number];
}

const sessions = new Map<number, SessionData>();

self.onmessage = ({ data }: MessageEvent<WorkerRequest>) => {
  if (data.type === 'init') {
    const field = prepareRasterFill(data.source, data.width, data.height, data.seedX, data.seedY, data.gap);
    sessions.set(data.sessionId, {
      field,
      source: data.source,
      target: data.target,
      fillRgba: data.fillRgba,
    });
    return;
  }
  if (data.type === 'dispose') {
    sessions.delete(data.sessionId);
    return;
  }
  const session = sessions.get(data.sessionId);
  if (!session) {
    self.postMessage({ sessionId: data.sessionId, requestId: data.requestId, error: 'Session disposed' });
    return;
  }
  try {
    const mask = computeRasterFillMask(session.field, data.tolerance);
    const result = applyRasterFillMask(
      session.source,
      session.target,
      mask,
      session.field.width,
      session.field.height,
      session.fillRgba,
      session.field.seedAlpha,
    );
    self.postMessage(
      {
        sessionId: data.sessionId,
        requestId: data.requestId,
        tolerance: data.tolerance,
        changed: result.changed,
        pixels: result.pixels,
      },
      { transfer: [result.pixels.buffer] },
    );
  } catch (err) {
    self.postMessage({
      sessionId: data.sessionId,
      requestId: data.requestId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
