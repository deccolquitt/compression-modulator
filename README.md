# Compression Modulator

A browser app for modulating video through compression: break the clip into
frames, destroy each frame with a randomised two-pass JPEG squash, and put the
frames back together at whatever framerate you choose.

It is the shell workflow

```sh
ffmpeg -i in.mp4 -hide_banner                 # check original framerate
ffmpeg -i in.mp4 -q:v 2 thumb%05d.jpg         # break down

s=$((RANDOM % 29 + 10)); q=$((RANDOM % 41 + 50))
magick "$f" -sample "${s}%" -quality 10 "$tmp"
magick "$tmp" -resize "720x480^" -gravity center -extent 720x480 \
  -sampling-factor 4:2:0 -quality "$q" "out/$(basename "${f%.*}").jpg"

ffmpeg -framerate 23.98 -i thumb%05d.jpg -pix_fmt yuv420p -vcodec libx264 out.mp4
```

with every constant turned into a control, running entirely client-side. Nothing
is uploaded: ffmpeg.wasm decodes and re-encodes inside the page, and the frame
destruction happens on canvases in a worker pool.

## Running it

```sh
npm install
npm run dev      # http://localhost:3000
npm run build    # static site in out/
```

It is a static Next.js app with no server routes and no backend. Pushing to
`main` publishes it to GitHub Pages (`.github/workflows/pages.yml`).

## The controls

The app shows the decisions, not the parameters. Two dials describe the look:

* **Damage** — how far each frame collapses before it is blown back up. At the
  bottom it is a light JPEG pass; at the top the frame is a handful of pixels
  smeared back to full size.
* **Frame-to-frame variation** — how much that treatment differs between one
  frame and the next. At zero every frame is treated identically and the damage
  holds still; high up, one frame is barely touched and the next is mush, so the
  degradation itself churns.

Plus **re-roll** (how often the dice are thrown — every frame buzzes, every
twelve pulses), a **variation** number that makes a run reproducible, and the
plain video decisions: how much of the clip, output size and shape, playback
framerate, audio or not.

Underneath, the dials resolve to the ranges of the original workflow — the
defaults (damage 70, variation 80) land on roughly `-sample 8-34% -quality 10`
rebuilt at `-quality 46-86`. The advanced panel shows those numbers live, lets
you take them over by hand, and prints the equivalent shell command for whatever
is currently set. `lib/look.ts` holds the mapping.

## Notes on the wasm build

`@ffmpeg/core` needed working around in three places, all handled in
`lib/ffmpeg.ts` and `lib/pipeline.ts`:

* **One exec per core.** Every run ends by exiting the wasm runtime, and a second
  `exec` on the same instance crashes with "memory access out of bounds", so each
  ffmpeg invocation boots its own core. The 32 MB binary is fetched once and kept
  as a blob URL, so re-booting costs a compile, not a download.
* **No mjpeg encoder.** It dies after the first frame (and `-q:v` hangs it
  outright), so frames are extracted as PNG. That is lossless, which is the right
  input for the destruction anyway — the only compression is the one you asked
  for. Reassembly from a JPEG sequence works fine.
* **Chunked extraction.** Frames are pulled in batches sized to keep roughly
  200 MB of decoded frames in flight, and each batch is destroyed and released
  before the next is pulled. Batch starts seek a quarter-frame early so accurate
  seek keeps the intended frame; verified frame-exact across boundaries against
  the source (SSIM ≥ 0.98 on a 288-frame clip with default chunking).

Canvas JPEG encoding is throttled to about one call per second while a tab is in
the background, which is why the destruction runs in workers rather than on the
main thread.

Version pinned: `@ffmpeg/core@0.12.6` (0.12.8+ crash sooner). The core files are
committed under `public/ffmpeg/`; refresh them with

```sh
cp node_modules/@ffmpeg/core/dist/umd/ffmpeg-core.{js,wasm} public/ffmpeg/
```

and bump `VERSION` in `lib/ffmpeg.ts` (it is the cache-buster).
