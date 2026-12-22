import type { DegradeParams } from './degrade';
import type { DegradeResponse } from './degrade.worker';

export interface DegradeOutput {
  bytes: Uint8Array;
  smallW: number;
  smallH: number;
}

/**
 * A small pool of workers doing the two-pass destruction. Frames within a chunk
 * are independent, so they can run across cores as long as the results are
 * filed back by index.
 */
export class DegradePool {
  private workers: Worker[] = [];
  private idle: Worker[] = [];
  private queue: (() => void)[] = [];
  private nextId = 0;

  constructor(size = Math.max(1, Math.min(4, navigator.hardwareConcurrency || 2))) {
    for (let i = 0; i < size; i++) {
      const w = new Worker(new URL('./degrade.worker.ts', import.meta.url));
      this.workers.push(w);
      this.idle.push(w);
    }
  }

  get size() {
    return this.workers.length;
  }

  private take(): Promise<Worker> {
    const free = this.idle.pop();
    if (free) return Promise.resolve(free);
    return new Promise((resolve) => this.queue.push(() => resolve(this.idle.pop()!)));
  }

  private give(w: Worker) {
    this.idle.push(w);
    this.queue.shift()?.();
  }

  async run(source: Uint8Array, mime: string, params: DegradeParams): Promise<DegradeOutput> {
    const w = await this.take();
    const id = this.nextId++;
    const buf = source.buffer.slice(
      source.byteOffset,
      source.byteOffset + source.byteLength,
    ) as ArrayBuffer;
    try {
      return await new Promise<DegradeOutput>((resolve, reject) => {
        const onMessage = (e: MessageEvent<DegradeResponse>) => {
          if (e.data.id !== id) return;
          w.removeEventListener('message', onMessage);
          if (e.data.error || !e.data.bytes) return reject(new Error(e.data.error ?? 'no data'));
          resolve({
            bytes: new Uint8Array(e.data.bytes),
            smallW: e.data.smallW ?? 0,
            smallH: e.data.smallH ?? 0,
          });
        };
        w.addEventListener('message', onMessage);
        w.postMessage({ id, source: buf, mime, params }, [buf]);
      });
    } finally {
      this.give(w);
    }
  }

  close() {
    this.workers.forEach((w) => w.terminate());
    this.workers = [];
    this.idle = [];
  }
}
