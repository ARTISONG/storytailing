/* ═══════════════════════════════════════════════════════════
   BACKGROUND MEDIA — timeline + live preview
   ───────────────────────────────────────────────────────────
   A track's background is one ordered list of media items, each either a
   still image or a video clip. How the list is laid out over the song
   depends on what's in it:

   - CLIPS ONLY: the clips play back to back at their own length with an
     equal crossfade between each, and the whole sequence LOOPS for as long
     as the track lasts — including a crossfade from the last clip back into
     the first, so a loop never shows a hard cut.

   - ANY IMAGE IN THE LIST: the list plays ONCE, in order, and is stretched
     to fill the song exactly. Clips keep their natural length; the images
     split whatever time is left equally between them. If the clips alone
     already fill (or overrun) the song, each image still gets MIN_IMAGE_SEC
     and the sequence is simply cut off when the song ends.

   The timeline math lives here (buildMediaTimeline / sampleMediaTimeline)
   and is shared by both render paths, but the two paths read video frames
   completely differently, because they run on different clocks:

   - PREVIEW is real-time, inside a requestAnimationFrame loop that must not
     block. So it uses muted <video> elements left playing at rate 1 and only
     nudged back into position when they drift — createMediaPreview, below.
     Seeking per frame would be nowhere near fast enough to watch.

   - EXPORT is frame-locked: it draws frame N at exactly N/fps regardless of
     how long that takes, so a <video> is useless — its currentTime only
     advances on a wall clock. That path decodes frames at exact timestamps
     instead, and lives in videoBg.js along with everything else that needs
     mediabunny — this file deliberately has no dependencies, since it runs
     inside the preview's frame loop.
   ═══════════════════════════════════════════════════════════ */

export const MIN_IMAGE_SEC = 3;

const isImage = (it) => it?.kind === "image";

/* Lays the items out on the track.

   Item i occupies [starts[i], starts[i] + durs[i]) and overlaps its successor
   by exactly `x`, so starts[i+1] = starts[i] + durs[i] - x.

   Looping (clips only): the cycle is `cycleDur` long — short of the summed
   durations by one `x` per item, the last of which is the wrap-around
   crossfade back into item 0.

   Once (any image): the sequence runs from 0 to `end` and never wraps.
   Image length is solved so that `end` lands on `trackDur`:
     sum(durs) - (n-1)·x = trackDur.

   x is clamped to half the shortest item: any longer and an item's fade-in
   and fade-out would overlap each other, which the two-layer sampling below
   can't represent (and which would look like a mess anyway). */
export function buildMediaTimeline(items, xfadeSec, trackDur) {
  const n = items?.length || 0;
  if (!n) return null;
  const want = Math.max(0, xfadeSec ?? 0);
  const nImg = items.filter(isImage).length;

  if (!nImg) {
    const durs = items.map((c) => Math.max(0.05, c.duration || 0));
    const x = Math.min(want, Math.min(...durs) / 2);
    const starts = [0];
    for (let i = 1; i < n; i++) starts.push(starts[i - 1] + durs[i - 1] - x);
    const cycleDur = Math.max(0.05, starts[n - 1] + durs[n - 1] - x);
    return { durs, starts, x, n, loop: true, cycleDur, end: cycleDur, imageDur: 0, overflow: false };
  }

  const clipSum = items.reduce((s, it) => s + (isImage(it) ? 0 : Math.max(0.05, it.duration || 0)), 0);
  const total = Math.max(0, trackDur || 0);
  const solve = (x) => Math.max(MIN_IMAGE_SEC, (total + (n - 1) * x - clipSum) / nImg);
  const dursFor = (imgDur) => items.map((it) => (isImage(it) ? imgDur : Math.max(0.05, it.duration || 0)));

  // Two passes: the fade length depends on the shortest item, which may be
  // an image whose length depends on the fade.
  let x = Math.min(want, Math.min(...dursFor(solve(want))) / 2);
  let imageDur = solve(x);
  let durs = dursFor(imageDur);
  x = Math.min(x, Math.min(...durs) / 2);

  const starts = [0];
  for (let i = 1; i < n; i++) starts.push(starts[i - 1] + durs[i - 1] - x);
  const end = starts[n - 1] + durs[n - 1];
  return { durs, starts, x, n, loop: false, cycleDur: end, end, imageDur, overflow: end > total + 0.5 };
}

/* Which item(s) are on screen `t` seconds into the track, and where each one
   is scrubbed to. `a` is the outgoing item, `b` the incoming one drawn over
   it at alpha `mix`; `b` is null whenever a single item is on screen alone.

   a.idx === b.idx happens only when a looping list holds a single clip: it
   crossfades into itself, so its tail and its head are both needed at the
   same instant. Both render paths keep a second reader on that file. */
export function sampleMediaTimeline(tl, t) {
  const { durs, starts, x, n, loop, cycleDur, end } = tl;
  let u = t || 0;
  if (loop) {
    u %= cycleDur;
    if (u < 0) u += cycleDur;
  } else {
    // Past the end (images clamped to their minimum, or a rounding hair):
    // hold the last item on its final frame rather than wrapping.
    u = Math.min(Math.max(0, u), Math.max(0, end - 1e-3));
  }

  let i = n - 1;
  while (i > 0 && starts[i] > u) i--;
  const local = u - starts[i];

  // A one-shot sequence has nothing before item 0 to fade in from.
  if (x > 0 && local < x && (loop || i > 0)) {
    const j = (i - 1 + n) % n; // wraps to the last item during item 0's fade-in
    return {
      a: { idx: j, time: durs[j] - x + local },
      b: { idx: i, time: local },
      mix: local / x,
    };
  }
  return { a: { idx: i, time: local }, b: null, mix: 0 };
}

export const imageLayer = (img, alpha = 1) => ({
  src: img, w: img.naturalWidth || img.width, h: img.naturalHeight || img.height, alpha,
});

/* ─── Preview: live <video> elements ─────────────────────── */

const DRIFT_SEC = 0.25; // past this, nudge currentTime instead of letting it ride

export function createMediaPreview(items) {
  const mkEl = (url) => {
    const el = document.createElement("video");
    el.src = url;
    el.muted = true;
    el.playsInline = true;
    el.preload = "auto";
    el.loop = false;
    return el;
  };
  const els = items.map((it) => (isImage(it) ? null : mkEl(it.url)));
  // A lone clip crossfades into itself, so one element can't serve both ends.
  const shadow = items.length === 1 && !isImage(items[0]) ? mkEl(items[0].url) : null;

  const place = (el, time) => {
    if (!el) return null;
    const ready = el.readyState >= 2;
    if (!ready || Math.abs(el.currentTime - time) > DRIFT_SEC) {
      try { el.currentTime = time; } catch (e) { /* not seekable yet */ }
    }
    if (el.paused) el.play().catch(() => { /* autoplay blocked; frame still draws */ });
    return ready ? el : null;
  };

  const layerFor = (idx, el, time, alpha) => {
    const it = items[idx];
    if (isImage(it)) return it.img ? imageLayer(it.img, alpha) : null;
    const v = place(el, time);
    return v ? { src: v, w: v.videoWidth, h: v.videoHeight, alpha } : null;
  };

  return {
    items,
    /* Layers for track-time `t`, back to front. Can come back empty while a
       clip is still loading — the caller just draws black for that frame. */
    layers(tl, t) {
      const s = sampleMediaTimeline(tl, t);
      const selfFade = !!s.b && s.a.idx === s.b.idx;
      const out = [];

      const a = layerFor(s.a.idx, selfFade ? shadow : els[s.a.idx], s.a.time, 1);
      if (a) out.push(a);
      if (s.b) {
        const b = layerFor(s.b.idx, els[s.b.idx], s.b.time, s.mix);
        if (b) out.push(b);
      }

      // Park every clip that isn't on screen, so the browser isn't decoding
      // the whole list at once.
      for (let i = 0; i < els.length; i++) {
        if (!els[i] || i === s.a.idx || (s.b && i === s.b.idx)) continue;
        if (!els[i].paused) els[i].pause();
      }
      if (shadow && !selfFade && !shadow.paused) shadow.pause();

      return out;
    },
    /* Stop decoding without giving up the loaded files — for when playback
       stops but the media is still assigned to the track. */
    pause() {
      for (const el of els) if (el) el.pause();
      if (shadow) shadow.pause();
    },
    dispose() {
      for (const el of els) if (el) { el.pause(); el.removeAttribute("src"); el.load(); }
      if (shadow) { shadow.pause(); shadow.removeAttribute("src"); shadow.load(); }
    },
  };
}
