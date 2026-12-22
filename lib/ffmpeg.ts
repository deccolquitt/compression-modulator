import { FFmpeg } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';

export interface Probe {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  hasAudio: boolean;
  codec: string;
  raw: string;
}

// @ffmpeg/core exits the wasm runtime at the end of every run (each exec ends in
// "Aborted()"), and a second exec on the same instance crashes with "memory
// access out of bounds". So each ffmpeg invocation gets its own short-lived
// core, and anything that has to survive between them is carried in JS memory.
//
// The 32 MB core is fetched once and kept as blob URLs, so re-booting costs a
// wasm compile rather than a download.
let coreURLs: { coreURL: string; wasmURL: string } | null = null;
let fetching: Promise<{ coreURL: string; wasmURL: string }> | null = null;

const VERSION = '0.12.6';

async function urls() {
  if (coreURLs) return coreURLs;
  if (!fetching) {
    fetching = (async () => {
      const base = `${window.location.origin}${process.env.NEXT_PUBLIC_BASE_PATH || ''}/ffmpeg`;
      const v = `v=${VERSION}`;
      coreURLs = {
        coreURL: await toBlobURL(`${base}/ffmpeg-core.js?${v}`, 'text/javascript'),
        wasmURL: await toBlobURL(`${base}/ffmpeg-core.wasm?${v}`, 'application/wasm'),
      };
      return coreURLs;
    })();
  }
  return fetching;
}

/** Pulls the core down ahead of time so the first run isn't a 32 MB wait. */
export async function warmCore(): Promise<void> {
  await urls();
}

export interface CoreHandle {
  ff: FFmpeg;
  close: () => void;
}

/** Boots a single-use core. No SharedArrayBuffer, so no COOP/COEP headers needed. */
export async function bootCore(onLog?: (line: string) => void): Promise<CoreHandle> {
  const u = await urls();
  const ff = new FFmpeg();
  if (onLog) ff.on('log', ({ message }) => onLog(message));
  await ff.load({ ...u });
  return {
    ff,
    close: () => {
      try {
        ff.terminate();
      } catch {
        /* already gone */
      }
    },
  };
}

/** Boots a core, runs one ffmpeg invocation's worth of work, and throws it away. */
export async function withCore<T>(
  onLog: ((line: string) => void) | undefined,
  fn: (ff: FFmpeg) => Promise<T>,
): Promise<T> {
  const core = await bootCore(onLog);
  try {
    return await fn(core.ff);
  } finally {
    core.close();
  }
}

/**
 * Parses the "check the framerate" stream table. The workflow's `ffmpeg -i in`
 * with no output would do, but that exit path aborts the wasm runtime, so the
 * caller decodes a single frame to null instead — same header, clean exit.
 */
export function parseProbe(log: string): Probe {
  const v = log.match(
    /Stream #\d+:\d+.*?: Video: ([a-zA-Z0-9_]+).*?, (\d{2,5})x(\d{2,5})[^\n]*/,
  );
  const fpsMatch = log.match(/,\s*([\d.]+)\s*fps/);
  const tbrMatch = log.match(/,\s*([\d.]+)\s*tbr/);
  const dur = log.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);

  const fps = fpsMatch ? parseFloat(fpsMatch[1]) : tbrMatch ? parseFloat(tbrMatch[1]) : 0;
  return {
    codec: v?.[1] ?? 'unknown',
    width: v ? parseInt(v[2], 10) : 0,
    height: v ? parseInt(v[3], 10) : 0,
    fps,
    durationSec: dur
      ? parseInt(dur[1], 10) * 3600 + parseInt(dur[2], 10) * 60 + parseFloat(dur[3])
      : 0,
    hasAudio: /Stream #\d+:\d+.*?: Audio:/.test(log),
    raw: log,
  };
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function fmtTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) return '--:--';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
