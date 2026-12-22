import type { FFmpeg } from '@ffmpeg/ffmpeg';
import type { FitMode } from './degrade';
import { DegradePool } from './degradePool';
import { mulberry32, randInt } from './rng';
import { parseProbe, withCore, type Probe } from './ffmpeg';

export interface Settings {
  trimStart: number;
  trimDur: number; // 0 = to the end
  maxFrames: number;
  sampleMin: number;
  sampleMax: number;
  quality1: number;
  q2Min: number;
  q2Max: number;
  targetW: number;
  targetH: number;
  fit: FitMode;
  hold: number; // frames between fresh random draws
  seed: number;
  outFps: number;
  crf: number;
  keepAudio: boolean;
}

export interface Progress {
  phase: 'idle' | 'boot' | 'probe' | 'extract' | 'degrade' | 'encode' | 'mux' | 'done';
  frame: number;
  total: number;
  ratio: number; // 0-1 within the current phase
  note: string;
}

export interface RunResult {
  blob: Blob;
  frames: number;
  probe: Probe;
  /** Per-frame parameters actually drawn, for the manifest download. */
  draws: { frame: number; sample: number; q: number }[];
}

const IN = 'input_src';
const PAT = 'thumb%05d.png';

const ts = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${sec
    .toFixed(3)
    .padStart(6, '0')}`;
};

const bytesOf = (v: unknown) => (v instanceof Uint8Array ? v : new Uint8Array(0));
const blobOf = (b: Uint8Array, type: string) =>
  new Blob([b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer], { type });

// `ffmpeg -i in` on its own exits non-zero, and that path aborts the wasm
// runtime — decoding a single frame to null prints the same stream table and
// exits cleanly.
const PROBE_ARGS = ['-hide_banner', '-i', IN, '-frames:v', '1', '-f', 'null', '-'];

/** The "check original framerate / check image sizes" step of the workflow. */
export async function probeFile(file: File, onLog: (l: string) => void): Promise<Probe> {
  const src = new Uint8Array(await file.arrayBuffer());
  const lines: string[] = [];
  const p = await withCore(
    (l) => {
      lines.push(l);
      onLog(l);
    },
    async (ff) => {
      await ff.writeFile(IN, src.slice());
      await ff.exec(PROBE_ARGS);
      return parseProbe(lines.join('\n'));
    },
  );
  if (!p.width || !p.height) throw new Error('No video stream found in that file.');
  return p;
}

export async function runPipeline(
  file: File,
  s: Settings,
  onProgress: (p: Progress) => void,
  onLog: (l: string) => void,
  shouldAbort: () => boolean,
  onPreview?: (frame: number, url: string) => void,
): Promise<RunResult> {
  const src = new Uint8Array(await file.arrayBuffer());
  const rnd = mulberry32(s.seed);
  const hold = Math.max(1, Math.floor(s.hold));
  const draws: RunResult['draws'] = [];

  // ---------------------------------------------------------------- 1. break down
  // Two quirks of @ffmpeg/core shape this stage:
  //   * its mjpeg encoder dies after the first frame, so frames come out as PNG
  //     (lossless, which is the right input for the destruction anyway);
  //   * a core is good for exactly one exec, so extraction runs in chunks and
  //     each chunk gets a fresh one.
  // Every chunk is degraded and released before the next is pulled, so the wasm
  // filesystem only ever holds a few dozen full-size frames.
  onProgress({ phase: 'probe', frame: 0, total: 0, ratio: 0, note: 'reading stream info' });

  const lines: string[] = [];
  const collect = (l: string) => {
    lines.push(l);
    onLog(l);
  };

  const probe = await probeFile(file, onLog);
  const fps = probe.fps > 0 ? probe.fps : 25;
  const wanted =
    s.trimDur > 0
      ? Math.max(1, Math.floor(s.trimDur * fps))
      : Math.max(1, Math.floor(Math.max(0, probe.durationSec - s.trimStart) * fps));
  const budget = s.maxFrames > 0 ? Math.min(wanted, s.maxFrames) : wanted;

  // Keep roughly 200 MB of decoded frames in flight, whatever the source size.
  const chunk = Math.max(8, Math.min(120, Math.floor(2e8 / (probe.width * probe.height * 3))));

  const frames: Uint8Array[] = [];
  const previewEvery = Math.max(1, Math.floor(budget / 8));
  const pool = new DegradePool();
  onLog(`[workers] ${pool.size} destroying frames in parallel`);
  let sample = 0;
  let q = 0;

  while (frames.length < budget) {
    if (shouldAbort()) throw new Error('aborted');
    const want = Math.min(chunk, budget - frames.length);
    // Land a quarter-frame before the target so accurate seek keeps that frame.
    const seek = s.trimStart + Math.max(0, frames.length - 0.25) / fps;

    const base = frames.length;
    onProgress({
      phase: 'extract',
      frame: base,
      total: budget,
      ratio: base / budget,
      note: `pulling frames ${base + 1}-${base + want}`,
    });
    const got = await withCore(collect, async (ff) => {
      await ff.writeFile(IN, src.slice()); // writeFile transfers (detaches) the buffer
      const args = ['-hide_banner'];
      if (seek > 0) args.push('-ss', ts(seek));
      args.push('-i', IN);
      args.push('-frames:v', String(want), '-fps_mode', 'passthrough', '-c:v', 'png', PAT);
      await ff.exec(args);

      const names = (await ff.listDir('/'))
        .filter((e) => !e.isDir && /^thumb\d{5}\.png$/.test(e.name))
        .map((e) => e.name)
        .sort();

      // -------------------------------------------------------------- 2. process
      // Draw this chunk's parameters up front so the frames can be destroyed
      // out of order across the worker pool and still land deterministically.
      const jobs = names.map((name, k) => {
        const i = base + k;
        if (i % hold === 0) {
          sample = randInt(rnd, s.sampleMin, s.sampleMax);
          q = randInt(rnd, s.q2Min, s.q2Max);
        }
        draws.push({ frame: i + 1, sample, q });
        return { name, i, sample, q };
      });

      const done: Uint8Array[] = new Array(jobs.length);
      let finished = 0;
      let cursor = 0;
      // One reader per worker, so only a handful of full-size frames are ever
      // held in JS at once no matter how big the chunk is.
      await Promise.all(
        Array.from({ length: pool.size }, async () => {
          while (cursor < jobs.length) {
            const job = jobs[cursor++];
            if (shouldAbort()) throw new Error('aborted');
            const raw = bytesOf(await ff.readFile(job.name));
            const { bytes, smallW, smallH } = await pool.run(raw, 'image/png', {
              samplePct: job.sample,
              quality1: s.quality1,
              targetW: s.targetW,
              targetH: s.targetH,
              quality2: job.q,
              fit: s.fit,
            });
            done[job.i - base] = bytes;
            await ff.deleteFile(job.name).catch(() => {});

            if (onPreview && job.i % previewEvery === 0) {
              onPreview(job.i + 1, URL.createObjectURL(blobOf(bytes, 'image/jpeg')));
            }
            finished++;
            onProgress({
              phase: 'degrade',
              frame: base + finished,
              total: budget,
              ratio: (base + finished) / budget,
              note: `-sample ${job.sample}% (${smallW}x${smallH}) -> q${job.q}`,
            });
          }
        }),
      );
      frames.push(...done);

      return names.length;
    }).catch((e) => {
      pool.close();
      throw e;
    });

    if (got < want) break; // ran out of source
  }
  pool.close();

  if (frames.length === 0) throw new Error('No frames were extracted — is this a video file?');
  onLog(`[frames] ${frames.length} processed`);

  // ------------------------------------------------------- 3. put back together
  const needsMux = s.keepAudio && probe.hasAudio;
  onProgress({
    phase: 'encode',
    frame: frames.length,
    total: frames.length,
    ratio: 0,
    note: `libx264 @ ${s.outFps} fps`,
  });

  const encoded = await withCore(collect, async (ff) => {
    ff.on('progress', ({ progress }) =>
      onProgress({
        phase: 'encode',
        frame: frames.length,
        total: frames.length,
        ratio: Math.min(1, Math.max(0, progress)),
        note: `libx264 @ ${s.outFps} fps`,
      }),
    );
    for (let i = 0; i < frames.length; i++) {
      await ff.writeFile(`frame${String(i + 1).padStart(5, '0')}.jpg`, frames[i].slice());
    }
    await ff.exec([
      '-hide_banner',
      '-framerate', String(s.outFps),
      '-i', 'frame%05d.jpg',
      '-pix_fmt', 'yuv420p',
      '-vcodec', 'libx264',
      '-crf', String(s.crf),
      '-movflags', '+faststart',
      'out.mp4',
    ]);
    return bytesOf(await ff.readFile('out.mp4'));
  });
  if (encoded.length === 0) throw new Error('Encode produced nothing — check the log.');

  // ------------------------------------------------------------------ 4. audio
  let final = encoded;
  if (needsMux) {
    onProgress({ phase: 'mux', frame: 0, total: 0, ratio: 0, note: 'attaching original audio' });
    try {
      final = await withCore(collect, async (ff: FFmpeg) => {
        await ff.writeFile('video_only.mp4', encoded.slice());
        await ff.writeFile(IN, src.slice());
        // Cap the audio at the video's length rather than using -shortest: when
        // the clip is reassembled at a different framerate the video is longer
        // than the audio, and -shortest would throw the extra frames away.
        const args = ['-hide_banner', '-i', 'video_only.mp4'];
        if (s.trimStart > 0) args.push('-ss', ts(s.trimStart));
        args.push('-t', ts(frames.length / s.outFps), '-i', IN);
        args.push(
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-b:a', '160k',
          'muxed.mp4',
        );
        await ff.exec(args);
        const m = bytesOf(await ff.readFile('muxed.mp4'));
        return m.length > 0 ? m : encoded;
      });
    } catch {
      onLog('[audio] mux failed — keeping the silent cut');
    }
  }

  onProgress({
    phase: 'done',
    frame: frames.length,
    total: frames.length,
    ratio: 1,
    note: 'complete',
  });
  return { blob: blobOf(final, 'video/mp4'), frames: frames.length, probe, draws };
}
