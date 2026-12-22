import type { FitMode } from './degrade';
import type { Settings } from './pipeline';

/**
 * The controls the app actually shows. Two dials describe the look — how far
 * each frame gets wrecked, and how much that wrecking varies from frame to
 * frame — and everything else is a plain video decision: how much of the clip,
 * what size, what speed, audio or not.
 *
 * The compression parameters underneath are derived from those dials, and can
 * be taken over by hand from the advanced panel.
 */
export interface Controls {
  startSec: number;
  lengthSec: number; // 0 = the whole clip
  damage: number; // 0-100
  variation: number; // 0-100: how much the treatment differs between frames
  changeEvery: number; // frames between fresh random draws
  seed: number;
  targetW: number;
  targetH: number;
  fit: FitMode;
  outFps: number;
  keepAudio: boolean;
  crf: number;
  manual: boolean; // drive the raw numbers by hand instead of by the dials
  raw: RawParams;
}

export interface RawParams {
  sampleMin: number;
  sampleMax: number;
  quality1: number;
  q2Min: number;
  q2Max: number;
}

export const DEFAULT_CONTROLS: Controls = {
  startSec: 0,
  lengthSec: 10,
  damage: 70,
  variation: 80,
  changeEvery: 1,
  seed: 1312,
  targetW: 720,
  targetH: 480,
  fit: 'cover',
  outFps: 24,
  keepAudio: false,
  crf: 23,
  manual: false,
  raw: { sampleMin: 10, sampleMax: 38, quality1: 10, q2Min: 50, q2Max: 90 },
};

// How far a frame collapses, and how hard it is squashed, at five points along
// the damage dial. The defaults (damage 70, variation 80) land on roughly
// "10-38% of size at quality 10, rebuilt at quality 50-90".
const ANCHORS = [
  { d: 0, sample: 100, q1: 95, q2: 92 },
  { d: 25, sample: 62, q1: 55, q2: 86 },
  { d: 50, sample: 34, q1: 18, q2: 76 },
  { d: 75, sample: 18, q1: 8, q2: 64 },
  { d: 100, sample: 7, q1: 3, q2: 46 },
];

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The centre of each parameter's range for a given damage level. */
export function centres(damage: number) {
  const d = clamp(damage, 0, 100);
  let a = ANCHORS[0];
  let b = ANCHORS[ANCHORS.length - 1];
  for (let i = 0; i < ANCHORS.length - 1; i++) {
    if (d >= ANCHORS[i].d && d <= ANCHORS[i + 1].d) {
      a = ANCHORS[i];
      b = ANCHORS[i + 1];
      break;
    }
  }
  const t = b.d === a.d ? 0 : (d - a.d) / (b.d - a.d);
  return {
    sample: a.sample + (b.sample - a.sample) * t,
    q1: a.q1 + (b.q1 - a.q1) * t,
    q2: a.q2 + (b.q2 - a.q2) * t,
  };
}

/** Turns the two dials into the per-frame random ranges. */
export function rawFrom(damage: number, variation: number): RawParams {
  const c = centres(damage);
  const f = clamp(variation, 0, 100) / 100;
  const sampleSpread = c.sample * 0.75 * f;
  const q2Spread = 25 * f;
  return {
    sampleMin: Math.round(clamp(c.sample - sampleSpread, 2, 100)),
    sampleMax: Math.round(clamp(c.sample + sampleSpread, 2, 100)),
    quality1: Math.round(clamp(c.q1, 1, 100)),
    q2Min: Math.round(clamp(c.q2 - q2Spread, 1, 100)),
    q2Max: Math.round(clamp(c.q2 + q2Spread, 1, 100)),
  };
}

export function effectiveRaw(c: Controls): RawParams {
  return c.manual ? c.raw : rawFrom(c.damage, c.variation);
}

/** Resolves the controls into what the pipeline needs. */
export function toSettings(c: Controls, sourceFps: number): Settings {
  const raw = effectiveRaw(c);
  const fps = sourceFps > 0 ? sourceFps : 25;
  return {
    trimStart: c.startSec,
    trimDur: c.lengthSec,
    maxFrames: c.lengthSec > 0 ? Math.max(1, Math.round(c.lengthSec * fps)) : 0,
    sampleMin: raw.sampleMin,
    sampleMax: raw.sampleMax,
    quality1: raw.quality1,
    q2Min: raw.q2Min,
    q2Max: raw.q2Max,
    targetW: c.targetW,
    targetH: c.targetH,
    fit: c.fit,
    hold: c.changeEvery,
    seed: c.seed,
    outFps: c.outFps,
    crf: c.crf,
    keepAudio: c.keepAudio,
  };
}

/** Plain-language description of what the damage dial is currently doing. */
export function describeDamage(c: Controls): string {
  const r = effectiveRaw(c);
  const mid = Math.round((r.sampleMin + r.sampleMax) / 2);
  if (mid >= 95 && r.quality1 >= 90) return 'barely touched — a light JPEG pass and back up again';
  return `each frame shrinks to about ${mid}% of its size, gets squashed at quality ${r.quality1}, then blown back up to fill the frame`;
}

/** Plain-language description of the frame-to-frame variation dial. */
export function describeVariation(c: Controls): string {
  const r = effectiveRaw(c);
  if (r.sampleMin === r.sampleMax) {
    return 'every frame is treated identically — the damage holds still instead of churning';
  }
  const every = c.changeEvery > 1 ? `every ${c.changeEvery} frames` : 'every frame';
  return `${every} gets its own settings: shrink ${r.sampleMin}–${r.sampleMax}%, rebuild quality ${r.q2Min}–${r.q2Max}`;
}
