'use client';

import Y7Logo from '../lib/Y7Logo';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fmtBytes, fmtTime, warmCore, type Probe } from '@/lib/ffmpeg';
import { probeFile, runPipeline, type Progress } from '@/lib/pipeline';
import type { FitMode } from '@/lib/degrade';
import {
  DEFAULT_CONTROLS,
  describeDamage,
  describeVariation,
  effectiveRaw,
  rawFrom,
  toSettings,
  type Controls,
} from '@/lib/look';

const SIZES: [string, number, number][] = [
  ['720 × 480', 720, 480],
  ['640 × 480', 640, 480],
  ['320 × 240', 320, 240],
  ['1280 × 720', 1280, 720],
];

const SPEEDS = [49.95, 30, 25, 23.98, 12, 8];
const IDLE: Progress = { phase: 'idle', frame: 0, total: 0, ratio: 0, note: '' };

export default function Page() {
  const [file, setFile] = useState<File | null>(null);
  const [probe, setProbe] = useState<Probe | null>(null);
  const [probing, setProbing] = useState(false);
  const [c, setC] = useState<Controls>(DEFAULT_CONTROLS);
  const [prog, setProg] = useState<Progress>(IDLE);
  const [log, setLog] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ url: string; size: number; frames: number } | null>(null);
  const [thumbs, setThumbs] = useState<string[]>([]);
  const [manifest, setManifest] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [advanced, setAdvanced] = useState(false);

  const abortRef = useRef(false);
  const fpsTouched = useRef(false);
  const logRef = useRef<HTMLPreElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const set = <K extends keyof Controls>(k: K, v: Controls[K]) => setC((p) => ({ ...p, [k]: v }));
  const setRaw = (k: keyof Controls['raw'], v: number) =>
    setC((p) => ({ ...p, raw: { ...p.raw, [k]: v } }));

  const pushLog = useCallback((l: string) => {
    setLog((prev) => (prev.length > 400 ? [...prev.slice(-320), l] : [...prev, l]));
  }, []);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [log]);

  useEffect(() => {
    warmCore().catch((e: unknown) => setErr(`Could not load the video engine: ${e}`));
  }, []);

  const accept = useCallback(
    async (f: File) => {
      setFile(f);
      setProbe(null);
      setResult(null);
      setErr(null);
      setThumbs([]);
      setManifest(null);
      setProbing(true);
      try {
        const p = await probeFile(f, pushLog);
        setProbe(p);
        if (p.fps > 0 && !fpsTouched.current) set('outFps', Math.round(p.fps * 100) / 100);
      } catch (e) {
        setErr(String(e));
      } finally {
        setProbing(false);
      }
    },
    [pushLog],
  );

  const run = async () => {
    if (!file || !probe) return;
    abortRef.current = false;
    setBusy(true);
    setErr(null);
    setResult(null);
    thumbs.forEach((t) => URL.revokeObjectURL(t));
    setThumbs([]);
    setManifest(null);
    setLog([]);
    const settings = toSettings(c, probe.fps);
    try {
      const r = await runPipeline(file, settings, setProg, pushLog, () => abortRef.current, (_f, url) =>
        setThumbs((t) => [...t, url]),
      );
      setResult({ url: URL.createObjectURL(r.blob), size: r.blob.size, frames: r.frames });
      setManifest(
        URL.createObjectURL(
          new Blob(
            [JSON.stringify({ source: file.name, controls: c, settings, draws: r.draws }, null, 2)],
            { type: 'application/json' },
          ),
        ),
      );
    } catch (e) {
      const msg = String(e);
      setErr(msg.includes('aborted') ? 'Stopped.' : msg);
      setProg(IDLE);
    } finally {
      setBusy(false);
    }
  };

  const srcFps = probe?.fps || 0;
  const raw = effectiveRaw(c);

  const frameCount = useMemo(() => {
    if (!probe) return 0;
    const fps = srcFps || 25;
    const available = Math.max(0, probe.durationSec - c.startSec);
    const span = c.lengthSec > 0 ? Math.min(c.lengthSec, available) : available;
    return Math.max(0, Math.floor(span * fps));
  }, [probe, srcFps, c.startSec, c.lengthSec]);

  const outDur = frameCount && c.outFps ? frameCount / c.outFps : 0;
  const inDur = frameCount && srcFps ? frameCount / srcFps : 0;
  const speedRatio = srcFps ? c.outFps / srcFps : 1;

  const overall =
    prog.phase === 'extract'
      ? prog.ratio * 0.9
      : prog.phase === 'degrade'
        ? prog.ratio * 0.9
        : prog.phase === 'encode'
          ? 0.9 + prog.ratio * 0.09
          : prog.phase === 'mux'
            ? 0.99
            : prog.phase === 'done'
              ? 1
              : 0;

  const phaseLabel: Record<string, string> = {
    probe: 'reading the file',
    extract: 'pulling frames',
    degrade: 'wrecking frames',
    encode: 'building the video',
    mux: 'adding audio',
    done: 'done',
  };

  return (
    <div className="page">
      <header className="top">
        <Y7Logo />
        <h1>Compression Modulator</h1>
        <p className="lede">Wreck a video, one frame at a time.</p>
      </header>

      <div>
        {/* ------------------------------------------------------ clip + look */}
        <div>
          <section className="panel">
            <h2>Example</h2>
            <video
              className="example"
              src={`${process.env.NEXT_PUBLIC_BASE_PATH || ''}/example.mp4`}
              autoPlay
              loop
              muted
              playsInline
            />
            <p className="example-note">
              <span>Before</span>
              <span>After</span>
            </p>
          </section>

          <section className="panel">
            <h2>Video</h2>
            <div className="body">
              <div
                className={`drop${over ? ' over' : ''}`}
                onClick={() => inputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setOver(true);
                }}
                onDragLeave={() => setOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setOver(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f) accept(f);
                }}
              >
                {file ? (
                  <>
                    <b>{file.name}</b>
                    <small>{fmtBytes(file.size)} &middot; click to replace</small>
                  </>
                ) : (
                  <>
                    <b>Drop a video here</b>
                    <small>or click to choose</small>
                  </>
                )}
              </div>
              <input
                ref={inputRef}
                type="file"
                accept="video/*"
                hidden
                onChange={(e) => e.target.files?.[0] && accept(e.target.files[0])}
              />

              {probing && <p className="muted">reading the file&hellip;</p>}

              {probe && (
                <>
                  <p className="spec">
                    {probe.width} &times; {probe.height} &middot; {probe.fps || '?'} fps &middot;{' '}
                    {fmtTime(probe.durationSec)} &middot;{' '}
                    {probe.hasAudio ? 'has audio' : 'no audio'}
                  </p>

                  <div className="row">
                    <label className="lbl">Use</label>
                    <div className="ctl">
                      <input
                        type="number"
                        min={0}
                        step={0.5}
                        value={c.lengthSec}
                        onChange={(e) => set('lengthSec', Math.max(0, +e.target.value))}
                      />
                      <span className="unit">seconds, starting at</span>
                      <input
                        type="number"
                        min={0}
                        step={0.5}
                        value={c.startSec}
                        onChange={(e) => set('startSec', Math.max(0, +e.target.value))}
                      />
                      <span className="unit">s</span>
                    </div>
                  </div>
                  <div className="hint">
                    {frameCount} frames
                    {c.lengthSec > 0 && c.lengthSec > probe.durationSec - c.startSec && (
                      <span className="muted"> (only {(probe.durationSec - c.startSec).toFixed(1)}s left from there)</span>
                    )}
                    {c.lengthSec > 0 && (
                      <>
                        {' — '}
                        <button className="link" onClick={() => set('lengthSec', 0)}>
                          use the whole clip
                        </button>
                      </>
                    )}
                    {frameCount > 600 && (
                      <span className="warn">
                        {' '}
                        &mdash; {frameCount} frames is a lot to hold in a browser; expect it to be
                        slow
                      </span>
                    )}
                  </div>
                </>
              )}
            </div>
          </section>

          <section className="panel">
            <h2>Look</h2>
            <div className="body">
              <div className="dial">
                <div className="dial-head">
                  <label>Damage</label>
                  <span className="dial-val">{c.damage}</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={c.damage}
                  disabled={c.manual}
                  onChange={(e) => set('damage', +e.target.value)}
                />
                <div className="scale">
                  <span>barely there</span>
                  <span>destroyed</span>
                </div>
                <p className="dial-note">{describeDamage(c)}</p>
              </div>

              <div className="dial">
                <div className="dial-head">
                  <label>Frame-to-frame variation</label>
                  <span className="dial-val">{c.variation}</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={c.variation}
                  disabled={c.manual}
                  onChange={(e) => set('variation', +e.target.value)}
                />
                <div className="scale">
                  <span>stable</span>
                  <span>unstable</span>
                </div>
                <p className="dial-note">{describeVariation(c)}</p>
              </div>

              <div className="row">
                <label className="lbl">Re-roll</label>
                <div className="ctl">
                  <div className="chips">
                    {[
                      ['every frame', 1],
                      ['every 3', 3],
                      ['every 6', 6],
                      ['every 12', 12],
                    ].map(([label, n]) => (
                      <button
                        key={n as number}
                        className={`chip${c.changeEvery === n ? ' on' : ''}`}
                        onClick={() => set('changeEvery', n as number)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <div className="hint">
                How often the settings change. Every frame buzzes, longer holds pulse.
              </div>

              <div className="row">
                <label className="lbl">Variation</label>
                <div className="ctl">
                  <span className="muted">#{c.seed}</span>
                  <button
                    className="btn"
                    onClick={() => set('seed', Math.floor(Math.random() * 1e6))}
                  >
                    New number
                  </button>
                </div>
              </div>
              <div className="hint">
                The same number always gives the same result.
              </div>
            </div>
          </section>
        </div>

        {/* ---------------------------------------------------- output + run */}
        <div>
          <section className="panel">
            <h2>Output</h2>
            <div className="body">
              <div className="row">
                <label className="lbl">Size</label>
                <div className="ctl">
                  <div className="chips">
                    {SIZES.map(([label, w, h]) => (
                      <button
                        key={label}
                        className={`chip${c.targetW === w && c.targetH === h ? ' on' : ''}`}
                        onClick={() => setC((p) => ({ ...p, targetW: w, targetH: h }))}
                      >
                        {label}
                      </button>
                    ))}
                    {probe && (
                      <button
                        className="chip"
                        onClick={() =>
                          setC((p) => ({
                            ...p,
                            targetW: probe.width - (probe.width % 2),
                            targetH: probe.height - (probe.height % 2),
                          }))
                        }
                      >
                        same as source
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="row">
                <label className="lbl" />
                <div className="ctl">
                  <input
                    type="number"
                    min={16}
                    value={c.targetW}
                    onChange={(e) => set('targetW', Math.max(2, +e.target.value))}
                  />
                  <span className="dash">&times;</span>
                  <input
                    type="number"
                    min={16}
                    value={c.targetH}
                    onChange={(e) => set('targetH', Math.max(2, +e.target.value))}
                  />
                </div>
              </div>

              <div className="row">
                <label className="lbl">Shape</label>
                <div className="ctl">
                  <div className="chips">
                    {(
                      [
                        ['crop to fill', 'cover'],
                        ['squash to fit', 'stretch'],
                        ['letterbox', 'pad'],
                      ] as [string, FitMode][]
                    ).map(([label, m]) => (
                      <button
                        key={m}
                        className={`chip${c.fit === m ? ' on' : ''}`}
                        onClick={() => set('fit', m)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <div className="hint">when the source shape doesn&rsquo;t match the output</div>

              <div className="row">
                <label className="lbl">Play at</label>
                <div className="ctl">
                  <input
                    type="number"
                    step={0.01}
                    min={0.1}
                    value={c.outFps}
                    onChange={(e) => {
                      fpsTouched.current = true;
                      set('outFps', +e.target.value || 1);
                    }}
                  />
                  <span className="unit">fps</span>
                </div>
              </div>
              <div className="hint" style={{ marginBottom: 10 }}>
                <div className="chips">
                  {probe && srcFps > 0 && (
                    <button
                      className={`chip${Math.abs(c.outFps - srcFps) < 0.05 ? ' on' : ''}`}
                      onClick={() => {
                        fpsTouched.current = true;
                        set('outFps', Math.round(srcFps * 100) / 100);
                      }}
                    >
                      source ({Math.round(srcFps * 100) / 100})
                    </button>
                  )}
                  {SPEEDS.map((f) => (
                    <button
                      key={f}
                      className={`chip${c.outFps === f ? ' on' : ''}`}
                      onClick={() => {
                        fpsTouched.current = true;
                        set('outFps', f);
                      }}
                    >
                      {f}
                    </button>
                  ))}
                </div>
              </div>
              {probe && srcFps > 0 && (
                <div className="hint" style={{ marginLeft: 0 }}>
                  {Math.abs(speedRatio - 1) < 0.02 ? (
                    <>plays at normal speed &mdash; {outDur.toFixed(1)}s out</>
                  ) : (
                    <span className="warn">
                      plays {speedRatio > 1 ? `${speedRatio.toFixed(2)}× faster` : `${(1 / speedRatio).toFixed(2)}× slower`}{' '}
                      &mdash; {inDur.toFixed(1)}s of footage becomes {outDur.toFixed(1)}s
                    </span>
                  )}
                </div>
              )}

              <div className="row">
                <label className="lbl">Audio</label>
                <div className="ctl">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={c.keepAudio}
                      disabled={!probe?.hasAudio}
                      onChange={(e) => set('keepAudio', e.target.checked)}
                    />
                    Keep the original sound
                    {probe && !probe.hasAudio && ' (this clip has none)'}
                  </label>
                </div>
              </div>
            </div>
          </section>

          <section className="panel">
            <h2>
              Run
              {result && <span className="tag">{fmtBytes(result.size)} out</span>}
            </h2>
            <div className="body">
              {err && <div className="err">{err}</div>}
              <button
                className={`go${busy ? ' stop' : ''}`}
                disabled={!file || probing}
                onClick={() => {
                  if (busy) abortRef.current = true;
                  else run();
                }}
              >
                {busy ? 'Stop' : 'Wreck it'}
              </button>

              {(busy || prog.phase === 'done') && (
                <>
                  <div className="bar">
                    <i style={{ width: `${Math.round(overall * 100)}%` }} />
                  </div>
                  <div className="status">
                    <span className="ph">{phaseLabel[prog.phase] ?? prog.phase}</span>
                    <span>
                      {prog.total ? `${prog.frame} / ${prog.total} frames` : `${Math.round(overall * 100)}%`}
                    </span>
                  </div>
                </>
              )}

              {thumbs.length > 0 && (
                <div className="strip">
                  {thumbs.map((t, i) => (
                    /* eslint-disable-next-line @next/next/no-img-element */
                    <img key={i} src={t} alt={`frame ${i}`} />
                  ))}
                </div>
              )}

              {result && (
                <div style={{ marginTop: 14 }}>
                  <video className="out" src={result.url} controls loop playsInline />
                  <div className="actions">
                    <a className="go" href={result.url} download={`wrecked_${c.seed}.mp4`}>
                      Download
                    </a>
                    {manifest && (
                      <a className="btn" href={manifest} download={`wrecked_${c.seed}.json`}>
                        settings
                      </a>
                    )}
                  </div>
                  <p className="spec">
                    {result.frames} frames &middot; {(result.frames / c.outFps).toFixed(2)}s at{' '}
                    {c.outFps} fps &middot; {fmtBytes(result.size)}
                    {file && <span className="muted"> (from {fmtBytes(file.size)})</span>}
                  </p>
                </div>
              )}
            </div>
          </section>

          <section className="panel">
            <h2>
              <button className="disclose" onClick={() => setAdvanced((a) => !a)}>
                {advanced ? '▾' : '▸'} Compression settings
              </button>
            </h2>
            {advanced && (
              <div className="body">
                <label className="check" style={{ marginBottom: 12 }}>
                  <input
                    type="checkbox"
                    checked={c.manual}
                    onChange={(e) => {
                      // Start from whatever the dials are producing, so switching
                      // to manual never changes the picture.
                      const from = rawFrom(c.damage, c.variation);
                      setC((p) => ({ ...p, manual: e.target.checked, raw: from }));
                    }}
                  />
                  Set these by hand (turns the two dials off)
                </label>

                <div className="row">
                  <label className="lbl">Shrink to</label>
                  <div className="ctl">
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={raw.sampleMin}
                      disabled={!c.manual}
                      onChange={(e) => setRaw('sampleMin', +e.target.value)}
                    />
                    <span className="dash">&ndash;</span>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={raw.sampleMax}
                      disabled={!c.manual}
                      onChange={(e) => setRaw('sampleMax', +e.target.value)}
                    />
                    <span className="unit">%</span>
                  </div>
                </div>
                <div className="row">
                  <label className="lbl">Squash at</label>
                  <div className="ctl">
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={raw.quality1}
                      disabled={!c.manual}
                      onChange={(e) => setRaw('quality1', +e.target.value)}
                    />
                    <span className="unit">JPEG quality, while small</span>
                  </div>
                </div>
                <div className="row">
                  <label className="lbl">Rebuild at</label>
                  <div className="ctl">
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={raw.q2Min}
                      disabled={!c.manual}
                      onChange={(e) => setRaw('q2Min', +e.target.value)}
                    />
                    <span className="dash">&ndash;</span>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={raw.q2Max}
                      disabled={!c.manual}
                      onChange={(e) => setRaw('q2Max', +e.target.value)}
                    />
                    <span className="unit">quality, 4:2:0</span>
                  </div>
                </div>
                <div className="row">
                  <label className="lbl">Final encode</label>
                  <div className="ctl">
                    <input
                      type="range"
                      min={0}
                      max={51}
                      value={c.crf}
                      onChange={(e) => set('crf', +e.target.value)}
                    />
                    <span className="unit">x264 CRF {c.crf}</span>
                  </div>
                </div>

                <p className="hint" style={{ marginLeft: 0 }}>
                  The same thing at the command line:
                </p>
                <pre className="cmd">
{`ffmpeg${c.startSec ? ` -ss ${c.startSec}` : ''} -i in.mp4${c.lengthSec ? ` -t ${c.lengthSec}` : ''} thumb%05d.png

s=$((RANDOM % ${Math.max(1, raw.sampleMax - raw.sampleMin + 1)} + ${raw.sampleMin}))
q=$((RANDOM % ${Math.max(1, raw.q2Max - raw.q2Min + 1)} + ${raw.q2Min}))
magick "$f" -sample "\${s}%" -quality ${raw.quality1} "$tmp"
magick "$tmp" -resize "${c.targetW}x${c.targetH}${
                    c.fit === 'cover' ? '^' : c.fit === 'pad' ? '' : '!'
                  }" -gravity center \\
  -extent "${c.targetW}x${c.targetH}" -sampling-factor 4:2:0 -quality "$q" "out/$f"

ffmpeg -framerate ${c.outFps} -i thumb%05d.jpg -pix_fmt yuv420p \\
  -vcodec libx264 -crf ${c.crf} out.mp4`}
                </pre>

                <pre className="log" ref={logRef}>
                  {log.slice(-120).join('\n') || 'nothing yet'}
                </pre>
              </div>
            )}
          </section>
        </div>
      </div>

      <p className="foot">
        Runs in your browser. Nothing is uploaded.
      </p>
    </div>
  );
}
