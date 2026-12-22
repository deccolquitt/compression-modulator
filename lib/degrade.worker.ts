/// <reference lib="webworker" />
import { degradeFrame, type DegradeParams } from './degrade';

// Canvas JPEG encoding on the main thread gets throttled to roughly one call a
// second while the tab is in the background — a worker is not, and it keeps the
// UI free while a long clip grinds through.

export interface DegradeRequest {
  id: number;
  source: ArrayBuffer;
  mime: string;
  params: DegradeParams;
}

export interface DegradeResponse {
  id: number;
  bytes?: ArrayBuffer;
  smallW?: number;
  smallH?: number;
  error?: string;
}

self.onmessage = async (e: MessageEvent<DegradeRequest>) => {
  const { id, source, mime, params } = e.data;
  try {
    const bmp = await createImageBitmap(new Blob([source], { type: mime }));
    const { bytes, smallW, smallH } = await degradeFrame(bmp, params);
    bmp.close();
    const buf = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    (self as unknown as Worker).postMessage({ id, bytes: buf, smallW, smallH }, [buf]);
  } catch (err) {
    (self as unknown as Worker).postMessage({ id, error: String(err) });
  }
};
