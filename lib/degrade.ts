// Browser-canvas equivalent of the two-pass ImageMagick destruction:
//
//   magick "$f" -sample "${s}%" -quality 10 tmp.jpg
//   magick tmp.jpg -resize "${target}^" -gravity center -extent "$target" \
//          -sampling-factor 4:2:0 -quality "$q" out.jpg
//
// Pass 1 throws away resolution with a point ("-sample") downscale and bakes in
// heavy JPEG damage at the small size. Pass 2 blows that damage back up to the
// target frame and re-encodes it at a milder quality, so the macroblocks from
// pass 1 end up several times larger than the ones pass 2 lays over them.

export type FitMode = 'cover' | 'stretch' | 'pad';

export interface DegradeParams {
  /** "-sample N%" — pass 1 point-downscale, as a percentage of the source. */
  samplePct: number;
  /** "-quality N" of pass 1, applied at the small size. 0-100. */
  quality1: number;
  targetW: number;
  targetH: number;
  /** "-quality N" of pass 2, applied at full size. 0-100. */
  quality2: number;
  fit: FitMode;
}

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;

function makeCanvas(w: number, h: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function ctx2d(c: AnyCanvas): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D {
  const g = (c as HTMLCanvasElement).getContext('2d', { alpha: false });
  if (!g) throw new Error('2D canvas context unavailable');
  return g as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
}

async function toJpeg(c: AnyCanvas, quality: number): Promise<Blob> {
  const q = Math.min(1, Math.max(0.01, quality / 100));
  if ('convertToBlob' in c) return c.convertToBlob({ type: 'image/jpeg', quality: q });
  return new Promise<Blob>((resolve, reject) =>
    (c as HTMLCanvasElement).toBlob(
      (b) => (b ? resolve(b) : reject(new Error('JPEG encode failed'))),
      'image/jpeg',
      q,
    ),
  );
}

/** Source rect -> dest rect for the chosen fit, mimicking `-gravity center -extent`. */
function placement(sw: number, sh: number, tw: number, th: number, fit: FitMode) {
  if (fit === 'stretch') return { sx: 0, sy: 0, sw, sh, dx: 0, dy: 0, dw: tw, dh: th };
  if (fit === 'cover') {
    // "-resize WxH^" scales so both dimensions >= target, then extent crops the overflow.
    const scale = Math.max(tw / sw, th / sh);
    const w = sw * scale;
    const h = sh * scale;
    return { sx: 0, sy: 0, sw, sh, dx: (tw - w) / 2, dy: (th - h) / 2, dw: w, dh: h };
  }
  // pad: fit inside, letterbox the remainder
  const scale = Math.min(tw / sw, th / sh);
  const w = sw * scale;
  const h = sh * scale;
  return { sx: 0, sy: 0, sw, sh, dx: (tw - w) / 2, dy: (th - h) / 2, dw: w, dh: h };
}

/**
 * Runs one frame through both passes. Returns the pass-2 JPEG bytes, plus the
 * intermediate size so the UI can show how far the frame actually collapsed.
 */
export async function degradeFrame(
  source: ImageBitmap,
  p: DegradeParams,
): Promise<{ bytes: Uint8Array; smallW: number; smallH: number }> {
  const smallW = Math.max(1, Math.round((source.width * p.samplePct) / 100));
  const smallH = Math.max(1, Math.round((source.height * p.samplePct) / 100));

  // --- pass 1: point-sample down, encode hard ---
  const small = makeCanvas(smallW, smallH);
  const g1 = ctx2d(small);
  g1.imageSmoothingEnabled = false; // "-sample" is nearest-neighbour, not "-resize"
  g1.drawImage(source, 0, 0, smallW, smallH);
  const wrecked = await toJpeg(small, p.quality1);

  // --- pass 2: back up to the target frame, re-encode at the milder quality ---
  const bmp = await createImageBitmap(wrecked);
  const big = makeCanvas(p.targetW, p.targetH);
  const g2 = ctx2d(big);
  g2.fillStyle = '#000';
  g2.fillRect(0, 0, p.targetW, p.targetH);
  g2.imageSmoothingEnabled = true;
  g2.imageSmoothingQuality = 'high';
  const r = placement(bmp.width, bmp.height, p.targetW, p.targetH, p.fit);
  g2.drawImage(bmp, r.sx, r.sy, r.sw, r.sh, r.dx, r.dy, r.dw, r.dh);
  bmp.close();

  // Canvas JPEG encoding is 4:2:0 below ~q95 in every current browser, which is
  // what "-sampling-factor 4:2:0" asks for.
  const out = await toJpeg(big, p.quality2);
  return { bytes: new Uint8Array(await out.arrayBuffer()), smallW, smallH };
}
