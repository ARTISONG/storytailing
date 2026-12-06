// ─── AUDIO EQUALIZER SPECTRUM — bottom-of-frame, multiple styles ─────────────
//   Styles: bars · mirror · wave · dots · line · ribbon · veil · fog
//   Colour: "gradient" (one hue, auto dark→light fade) or "colorful" (rainbow)
//   Designed to read as dimensional & tasteful on any background: shared
//   gradients (cheap), rounded caps, soft non-shadow glow, glossy reflection.

const TAU = Math.PI * 2;

let _config = {
  style: "bars", colorMode: "gradient", color: "#3fa9ff", height: 0.20, opacity: 1.0, yOffset: 0,
  // fog style only
  fogShadow: null,     // hex for the shaded side; null = derived from `color`
  fogDark: 1.0,        // how quickly thickness turns dark (light absorption)
  fogGlow: 0.6,        // rim light on thin edges facing the light
  fogClarity: 0.35,    // 0 = full density, 1 = nearly see-through
  fogSoft: 2,          // blur on upscale, in px at 1280 wide
  fogDrift: 0.6,       // how fast the fog rolls upward
};

const BAR_COUNT = 56;
let _bars       = null;   // smoothed magnitudes 0..1
let _peaks      = null;   // peak-hold caps 0..1
let _energy     = 0;      // smoothed overall level (drives the flowing ribbon)
let _energySlow = 0;      // slow follower — its lag behind _energy = a "pluck"
let _dust       = [];     // ribbon dust motes
let _lastT      = 0;      // for frame dt
let _dustSprites = null;  // pre-baked mote sprites, one per hue bucket
let _ribbonCv   = null;   // half-res scratch canvas for the ribbon styles
let _ribbonCtx  = null;
let _veilCv     = null;   // scratch layer for the veil styles (needs its own alpha)
let _veilCtx    = null;

/* Dust motes are baked once per hue bucket: drawing a sprite is far cheaper
   than building an hsla() string and rasterising two arcs per mote per frame. */
const DUST_HUES = 12;
function buildDustSprites() {
  if (_dustSprites) return;
  const S = 32, c0 = S / 2;
  _dustSprites = [];
  for (let i = 0; i < DUST_HUES; i++) {
    const hue = Math.round((i / DUST_HUES) * 360);
    const oc = new OffscreenCanvas(S, S);
    const c  = oc.getContext("2d");
    const g  = c.createRadialGradient(c0, c0, 0, c0, c0, c0);
    g.addColorStop(0,    `hsla(${hue},90%,88%,1)`);
    g.addColorStop(0.28, `hsla(${hue},88%,74%,0.55)`);
    g.addColorStop(1,    `hsla(${hue},85%,62%,0)`);
    c.fillStyle = g;
    c.beginPath(); c.arc(c0, c0, c0, 0, TAU); c.fill();
    _dustSprites.push(oc);
  }
}

export function setSpectrumConfig(cfg) { Object.assign(_config, cfg); }
export function getSpectrumConfig()     { return { ..._config }; }
export function resetAudioSpectrum()    { _bars = null; _peaks = null; _energy = 0; _energySlow = 0; _dust = []; _lastT = 0; _fogEnv = null; _fogLastT = -1; }

/* ── colour helpers ──────────────────────────────────────────────────────── */
function hexToHsl(hex) {
  hex = (hex || "#3fa9ff").replace("#", "");
  if (hex.length === 3) hex = hex.split("").map(c => c + c).join("");
  const r = parseInt(hex.slice(0, 2), 16) / 255,
        g = parseInt(hex.slice(2, 4), 16) / 255,
        b = parseInt(hex.slice(4, 6), 16) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  let h = 0, s = 0; const l = (mx + mn) / 2;
  if (mx !== mn) {
    const d = mx - mn;
    s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h /= 6;
  }
  return [Math.round(h * 360), Math.round(s * 100), Math.round(l * 100)];
}
const hsla = (h, s, l, a) => `hsla(${h},${s}%,${l}%,${a})`;
// rainbow hue at fraction f (0..1) across the spectrum — cool→warm sweep
const rainbowHue = (f, drift) => (200 + f * 300 + drift) % 360;

/* ── FFT → smoothed bar magnitudes (log-frequency) ───────────────────────── */
function computeBars(freq) {
  if (!_bars) { _bars = new Float32Array(BAR_COUNT); _peaks = new Float32Array(BAR_COUNT); }
  const n = freq.length;                       // 512 bins
  const minBin = 1, maxBin = Math.floor(n * 0.72);
  const ratio = maxBin / minBin;
  for (let i = 0; i < BAR_COUNT; i++) {
    const f0 = Math.floor(minBin * Math.pow(ratio, i / BAR_COUNT));
    const f1 = Math.max(f0 + 1, Math.floor(minBin * Math.pow(ratio, (i + 1) / BAR_COUNT)));
    let sum = 0, c = 0;
    for (let b = f0; b < f1 && b < n; b++) { sum += freq[b]; c++; }
    let mag = c ? (sum / c) / 255 : 0;
    mag *= 0.55 + 1.1 * (i / BAR_COUNT);        // lift highs (naturally quieter)
    mag = Math.min(1, Math.pow(mag, 0.82));     // gentle gamma
    const cur = _bars[i];
    _bars[i] = mag > cur ? cur + (mag - cur) * 0.5    // fast attack
                         : cur + (mag - cur) * 0.14;  // slow, elegant release
    if (_bars[i] >= _peaks[i]) _peaks[i] = _bars[i];
    else _peaks[i] = Math.max(_bars[i], _peaks[i] - 0.012);
  }
}

/* rounded-top rectangle path */
function roundTopRect(ctx, x, y, wd, ht, r) {
  r = Math.min(r, wd / 2, ht);
  ctx.beginPath();
  ctx.moveTo(x, y + ht);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.lineTo(x + wd - r, y);
  ctx.quadraticCurveTo(x + wd, y, x + wd, y + r);
  ctx.lineTo(x + wd, y + ht);
  ctx.closePath();
}


/* ── FOG style ─────────────────────────────────────────────────────────────
   Cloud-like haze rising from the bottom, tall where the spectrum is loud.

   The fog is a density field on a small fixed grid (FOG_GW wide, whatever
   rows the fog band needs), built from domain-warped value-noise fbm that
   scrolls upward, and shaped by a smoothed per-column envelope from the bars.
   Shading follows how light actually passes through a cloud: for every cell
   we march a few steps toward the light (up-left) summing density, and the
   Beer–Lambert transmittance exp(-k·depth) picks the colour between the
   shadow and light tones — so thick cores go dark, thin wisps stay bright,
   and edges facing the light get a faint rim glow. Opacity rises with local
   density too, so thin edges are see-through.

   The grid is a fixed size regardless of output resolution (fog is soft, so
   upscaling with a blur loses nothing) — a 4K export costs the same per
   frame as the preview. Motion is driven by `t`, not accumulated per frame,
   so the frame-locked export reproduces the preview exactly; the envelope's
   smoothing is dt-corrected for the same reason.                         */
const FOG_GW = 176;
const FOG_STEPS = 7;
let _fogEnv = null;
let _fogLastT = -1;
let _fogDens = null;
let _fogCv = null, _fogCtx = null, _fogImg = null;
const _perm = (() => {
  const p = [...Array(256).keys()]; let s = 7;
  for (let i = 255; i > 0; i--) { s = (s * 16807) % 2147483647; const j = s % (i + 1); [p[i], p[j]] = [p[j], p[i]]; }
  const out = new Uint8Array(512); for (let i = 0; i < 512; i++) out[i] = p[i & 255]; return out;
})();
function vnoise(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  const a = ix & 255, b = iy & 255;
  const h00 = _perm[_perm[a] + b], h10 = _perm[_perm[a + 1] + b];
  const h01 = _perm[_perm[a] + b + 1], h11 = _perm[_perm[a + 1] + b + 1];
  const top = h00 + (h10 - h00) * u;
  return (top + ((h01 + (h11 - h01) * u) - top) * v) / 255;
}
function fbm4(x, y) {
  return (vnoise(x, y) * 0.5 + vnoise(x * 2.03, y * 2.03) * 0.25
        + vnoise(x * 4.1, y * 4.1) * 0.125 + vnoise(x * 8.3, y * 8.3) * 0.0625) / 0.9375;
}
function hexToRgb(hex) {
  hex = (hex || "#ffffff").replace("#", "");
  if (hex.length === 3) hex = hex.split("").map(c => c + c).join("");
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}
function hslToRgb(h, s, l) {
  s /= 100; l /= 100;
  const f = n => { const k = (n + h / 30) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}
// A deep, slightly desaturated version of the light colour — what the
// underside of a cloud of that colour looks like.
export function autoFogShadow(hex) {
  const l = hexToRgb(hex); const avg = (l[0] + l[1] + l[2]) / 3;
  return "#" + l.map(v => Math.round(Math.min(255, (v * 0.5 + avg * 0.2) * 0.2 + 10)).toString(16).padStart(2, "0")).join("");
}

const FOG_LAYERS = [
  // back: broad, slow, taller, dimmer
  { scale: 0.035, rise: 0.05, warp: 0.9, cover: 1.15, alpha: 0.6, dim: 0.7, seed: 31.7 },
  // front: finer detail, a little quicker, full brightness
  { scale: 0.055, rise: 0.09, warp: 1.2, cover: 0.9,  alpha: 1.0, dim: 1.0, seed: 4.2 },
];

function renderFog(ctx, w, h, t, baseY, areaH) {
  const cfg = _config;
  const time = t * 0.001;
  const dt = _fogLastT < 0 || t <= _fogLastT || t - _fogLastT > 200 ? 16.7 : t - _fogLastT;
  _fogLastT = t;

  // The fog band: up to 3.5x the spectrum height (fog only fills part of
  // it, tall where loud), never above the frame.
  const bandH = Math.max(8, Math.min(baseY, areaH * 3.5));
  const top = baseY - bandH;
  const GW = FOG_GW;
  const GH = Math.max(16, Math.round(GW * bandH / w));
  const N = GW * GH;

  if (!_fogEnv) _fogEnv = new Float32Array(GW);
  if (!_fogDens || _fogDens.length !== N) _fogDens = new Float32Array(N);
  if (!_fogCv || _fogCv.height !== GH) {
    _fogCv = new OffscreenCanvas(GW, GH);
    _fogCtx = _fogCv.getContext("2d");
    _fogImg = _fogCtx.createImageData(GW, GH);
  }

  // Per-column envelope: bars Gaussian-smoothed across neighbours, then a
  // slow rise / slower fall so the cloud billows instead of jittering.
  const up = 1 - Math.pow(1 - 0.12, dt / 16.7), down = 1 - Math.pow(1 - 0.03, dt / 16.7);
  for (let x = 0; x < GW; x++) {
    const bf = x / (GW - 1) * (BAR_COUNT - 1);
    let sum = 0, wsum = 0;
    for (let k = -4; k <= 4; k++) {
      const bi = Math.round(bf) + k;
      if (bi < 0 || bi >= BAR_COUNT) continue;
      const g = Math.exp(-((bi - bf) ** 2) / 6);
      sum += _bars[bi] * g; wsum += g;
    }
    const target = sum / wsum;
    _fogEnv[x] += (target - _fogEnv[x]) * (target > _fogEnv[x] ? up : down);
  }

  const colorful = cfg.colorMode === "colorful";
  const lightRGB = hexToRgb(cfg.color);
  const shadowRGB = hexToRgb(cfg.fogShadow || autoFogShadow(cfg.color));
  const colL = new Array(GW), colS = new Array(GW);
  for (let x = 0; x < GW; x++) {
    if (colorful) {
      const hue = rainbowHue(x / GW, time * 8);
      colL[x] = hslToRgb(hue, 80, 82); colS[x] = hslToRgb(hue, 40, 10);
    } else { colL[x] = lightRGB; colS[x] = shadowRGB; }
  }

  const T = time * (cfg.fogDrift ?? 0.6);
  const absorb = 0.55 * (cfg.fogDark ?? 1);
  const glow = (cfg.fogGlow ?? 0.6) * 1.4;
  const alphaMul = (1 - (cfg.fogClarity ?? 0.35) * 0.85) * cfg.opacity;
  const dens = _fogDens, d = _fogImg.data;
  const soft = Math.max(0, (cfg.fogSoft ?? 2) * (w / 1280));

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  for (const L of FOG_LAYERS) {
    for (let y = 0; y < GH; y++) {
      const hgt = 1 - y / (GH - 1);
      for (let x = 0; x < GW; x++) {
        const cover = (0.08 + _fogEnv[x] * 0.75) * L.cover;
        const base = Math.min(1, Math.max(0, (cover - hgt) / (cover * 0.9 + 0.05)));
        if (base <= 0 && hgt > cover + 0.12) { dens[y * GW + x] = 0; continue; }
        const sx = x * L.scale + L.seed, sy = y * L.scale + T * L.rise * 8;
        const wx = vnoise(sx * 0.5 + T * 0.05, sy * 0.5) * L.warp;
        const n = fbm4(sx + wx, sy - wx * 0.6);
        dens[y * GW + x] = Math.max(0, Math.min(1, (n - (1 - base) * 0.75 - 0.18) * 2.6));
      }
    }
    for (let y = 0; y < GH; y++) {
      for (let x = 0; x < GW; x++) {
        const i = y * GW + x, p = i * 4, v = dens[i];
        if (v <= 0.001) { d[p + 3] = 0; continue; }
        // optical depth toward the light (up-left)
        let od = v * 0.5, xx = x, yy = y;
        for (let s = 0; s < FOG_STEPS; s++) {
          xx -= 1; yy -= 2;
          if (xx < 0 || yy < 0) break;
          od += dens[yy * GW + xx];
        }
        const trans = Math.exp(-od * absorb);
        const powder = 1 - Math.exp(-v * 4);
        let lit = trans * (0.35 + 0.65 * powder) + 0.06;
        lit = Math.min(1, lit + Math.pow(trans, 3) * (1 - powder) * glow) * L.dim;
        const cl = colL[x], cs = colS[x];
        d[p]     = Math.min(255, cs[0] + (cl[0] - cs[0]) * lit);
        d[p + 1] = Math.min(255, cs[1] + (cl[1] - cs[1]) * lit);
        d[p + 2] = Math.min(255, cs[2] + (cl[2] - cs[2]) * lit);
        d[p + 3] = Math.min(255, (1 - Math.exp(-v * 3.2)) * 255 * L.alpha * alphaMul);
      }
    }
    _fogCtx.putImageData(_fogImg, 0, 0);
    ctx.filter = soft > 0.5 ? `blur(${soft.toFixed(1)}px)` : "none";
    ctx.drawImage(_fogCv, 0, top, w, bandH);
  }
  ctx.filter = "none";
  ctx.restore();
}

/* ── main render ─────────────────────────────────────────────────────────── */
export function renderAudioSpectrum(ctx, w, h, t, bands) {
  const freq = bands && bands.frequency;
  const wave = bands && bands.waveform;
  if (!freq && !wave) return;
  if (freq) computeBars(freq);
  if (!_bars) return;
  _energy += ((bands.overall || 0) - _energy) * 0.12;

  const time     = t * 0.001;
  const op       = _config.opacity;
  const style    = _config.style;
  const colorful = _config.colorMode === "colorful";
  const [bh, bs] = hexToHsl(_config.color);
  const drift    = time * 8;

  const areaH   = h * _config.height;
  const baseY   = h - h * (_config.yOffset || 0);   // yOffset 0 = flush with the very bottom
  const marginX = 0;                                 // full-width, edge to edge
  const areaW   = w;
  const scale   = w / 1280;                          // size unit that tracks resolution

  // shared fills — one allocation per frame, not per bar
  const vGrad = (a = 1) => {                    // vertical: dark base → light tip
    const g = ctx.createLinearGradient(0, baseY, 0, baseY - areaH);
    g.addColorStop(0,   hsla(bh, bs, 24, op * a));
    g.addColorStop(0.5, hsla(bh, bs, 46, op * a));
    g.addColorStop(1,   hsla(bh, Math.min(100, bs + 6), 70, op * a));
    return g;
  };
  const hGrad = (a = 1) => {                    // horizontal rainbow
    const g = ctx.createLinearGradient(marginX, 0, marginX + areaW, 0);
    for (let k = 0; k <= 6; k++) g.addColorStop(k / 6, hsla(rainbowHue(k / 6, drift), 88, 58, op * a));
    return g;
  };

  if (style === "fog") { renderFog(ctx, w, h, t, baseY, areaH); return; }

  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap  = "round";
  const step = areaW / BAR_COUNT;

  if (style === "bars" || style === "mirror") {
    const gap   = step * 0.30;
    const barW  = step - gap;
    const r     = Math.min(barW * 0.5, 6 * scale);
    const fill  = colorful ? hGrad() : vGrad();
    const mirror = style === "mirror";
    const centerY = mirror ? baseY - areaH * 0.5 : baseY;

    // reflection (glossy floor) — only for upright bars
    if (!mirror) {
      ctx.save();
      ctx.globalAlpha = op * 0.16;
      ctx.translate(0, baseY * 2 + 6 * scale);
      ctx.scale(1, -1);
      ctx.fillStyle = fill;
      for (let i = 0; i < BAR_COUNT; i++) {
        const barH = Math.max(2, _bars[i] * areaH) * 0.55;
        roundTopRect(ctx, marginX + i * step + gap / 2, baseY - barH, barW, barH, r);
        ctx.fill();
      }
      ctx.restore();
    }

    // at tiny heights the fixed minimum would flatten the motion — scale it down
    const minBar = Math.min(2 * scale, areaH * 0.10);

    for (let i = 0; i < BAR_COUNT; i++) {
      const x    = marginX + i * step + gap / 2;
      const barH = Math.max(minBar, _bars[i] * areaH * (mirror ? 0.5 : 1));

      ctx.fillStyle = fill;
      if (mirror) {
        roundTopRect(ctx, x, centerY - barH, barW, barH, r);        ctx.fill();
        ctx.save(); ctx.translate(0, centerY * 2); ctx.scale(1, -1);
        roundTopRect(ctx, x, centerY - barH, barW, barH, r); ctx.fill(); ctx.restore();
      } else {
        roundTopRect(ctx, x, baseY - barH, barW, barH, r); ctx.fill();
      }

      // soft sheen on the rounded tip — a gentle highlight, not a hard cap
      const tipHue = colorful ? rainbowHue(i / BAR_COUNT, drift) : bh;
      const tipH   = Math.min(barH, r * 1.6 + scale);
      const tg = ctx.createLinearGradient(0, (mirror ? centerY - barH : baseY - barH), 0, (mirror ? centerY - barH : baseY - barH) + tipH);
      tg.addColorStop(0, hsla(tipHue, colorful ? 85 : Math.max(0, bs - 8), 80, op * 0.75));
      tg.addColorStop(1, hsla(tipHue, colorful ? 85 : bs, 70, 0));
      ctx.fillStyle = tg;
      roundTopRect(ctx, x, (mirror ? centerY - barH : baseY - barH), barW, tipH, r); ctx.fill();
      if (mirror) {
        ctx.save(); ctx.translate(0, centerY * 2); ctx.scale(1, -1);
        ctx.fillStyle = tg;
        roundTopRect(ctx, x, centerY - barH, barW, tipH, r); ctx.fill(); ctx.restore();
      }
    }

  } else if (style === "dots") {
    const rows  = 18;
    const cellH = areaH / rows;
    const dotR  = Math.min(step, cellH) * 0.30;
    for (let i = 0; i < BAR_COUNT; i++) {
      const lit = Math.round(_bars[i] * rows);
      const cx  = marginX + (i + 0.5) * step;
      for (let rIdx = 0; rIdx < lit; rIdx++) {
        const yFrac = rIdx / rows;
        const cy = baseY - (rIdx + 0.5) * cellH;
        ctx.fillStyle = colorful
          ? hsla(rainbowHue(i / BAR_COUNT, drift), 88, 42 + yFrac * 40, op)
          : hsla(bh, bs, 26 + yFrac * 48, op);
        ctx.beginPath(); ctx.arc(cx, cy, dotR, 0, TAU); ctx.fill();
      }
    }

  } else if (style === "wave") {
    // smooth filled area through bar tops + bright crest line (layered for depth)
    const pts = [];
    for (let i = 0; i < BAR_COUNT; i++)
      pts.push([marginX + (i + 0.5) * step, baseY - _bars[i] * areaH]);

    const tracePath = (yShift, closeToBase) => {
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1] + yShift);
      for (let i = 0; i < pts.length - 1; i++) {
        const [x0, y0] = pts[i], [x1, y1] = pts[i + 1];
        ctx.quadraticCurveTo(x0, y0 + yShift, (x0 + x1) / 2, (y0 + y1) / 2 + yShift);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last[0], last[1] + yShift);
      if (closeToBase) { ctx.lineTo(marginX + areaW, baseY); ctx.lineTo(marginX, baseY); ctx.closePath(); }
    };

    // filled body
    tracePath(0, true);
    ctx.fillStyle = colorful ? hGrad(0.45) : vGrad(0.45);
    ctx.fill();
    // soft echo layer beneath (depth)
    tracePath(areaH * 0.12, false);
    ctx.lineWidth = 2.2 * scale;
    ctx.strokeStyle = colorful ? hGrad(0.35) : hsla(bh, bs, 55, op * 0.35);
    ctx.stroke();
    // bright crest
    tracePath(0, false);
    ctx.lineWidth = 3 * scale;
    ctx.strokeStyle = colorful ? hGrad() : hsla(bh, Math.min(100, bs + 6), 72, op);
    ctx.stroke();

  } else if (style === "line") {
    // oscilloscope from the time-domain waveform
    const src = wave || _bars;
    const cY  = baseY - areaH * 0.5;
    const N   = wave ? wave.length : BAR_COUNT;
    const sx  = areaW / (N - 1);
    const path = () => {
      ctx.beginPath();
      for (let i = 0; i < N; i++) {
        const v = wave ? (wave[i] - 128) / 128 : (_bars[i] * 2 - 1);
        const x = marginX + i * sx;
        const y = cY - v * areaH * 0.5;
        i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      }
    };
    // glow underlay (wide + faint) — dimension without costly shadowBlur
    path(); ctx.lineWidth = 7 * scale;
    ctx.strokeStyle = colorful ? hGrad(0.25) : hsla(bh, bs, 55, op * 0.22); ctx.stroke();
    // crisp line
    path(); ctx.lineWidth = 2.4 * scale;
    ctx.strokeStyle = colorful ? hGrad() : hsla(bh, Math.min(100, bs + 6), 66, op); ctx.stroke();

  } else if (style === "veilwave" || style === "veilscallop") {
    /* A soft veil of colour hangs above the curve and the wave body is punched
       out of it, so the moving curve reads as a clean window cut into the haze
       rather than a filled graph. The veil is built by stroking the curve from
       wide+faint to narrow+dense — centred on the line — and then erasing
       everything below it, which leaves the density hugging the curve and
       fading upward. The punch-out needs its own alpha, hence a scratch layer. */
    const scallop = style === "veilscallop";

    // The veil is soft haze, so it renders at half size (cheap); the bright edge
    // is stroked afterwards on the main canvas at full size so it stays crisp.
    const vScale = Math.max(0.32, Math.min(0.5, 1400 / Math.max(w, h)));
    const VW = Math.max(2, Math.round(w * vScale)), VH = Math.max(2, Math.round(h * vScale));
    if (!_veilCv || _veilCv.width !== VW || _veilCv.height !== VH) {
      _veilCv  = new OffscreenCanvas(VW, VH);
      _veilCtx = _veilCv.getContext("2d");
    }
    const vc = _veilCtx;
    const veilH   = areaH * 1.25;                       // how far the haze reaches up
    const bandTop = Math.max(0, baseY - areaH - veilH - 4);
    vc.setTransform(1, 0, 0, 1, 0, 0);
    vc.clearRect(0, Math.floor(bandTop * vScale), VW, VH - Math.floor(bandTop * vScale));
    vc.setTransform(vScale, 0, 0, vScale, 0, 0);        // keep full-res coordinates
    vc.lineJoin = "round"; vc.lineCap = "round";
    vc.globalCompositeOperation = "source-over";

    // the boundary curve, left to right
    const SEG = scallop ? 26 : 56;
    const magAt = (i, n) => {
      const b0 = Math.floor((i / n) * BAR_COUNT);
      const b1 = Math.max(b0 + 1, Math.floor(((i + 1) / n) * BAR_COUNT));
      let s = 0, c = 0;
      for (let b = b0; b < b1 && b < BAR_COUNT; b++) { s += _bars[b]; c++; }
      return c ? s / c : 0;
    };
    const traceBoundary = (c) => {
      c.beginPath();
      c.moveTo(0, baseY);
      if (scallop) {
        // connected arcs that meet at cusps on the baseline
        for (let i = 0; i < SEG; i++) {
          const x0 = (i / SEG) * w, x1 = ((i + 1) / SEG) * w;
          const hgt = Math.max(2 * scale, magAt(i, SEG) * areaH);
          c.quadraticCurveTo((x0 + x1) / 2, baseY - hgt * 2, x1, baseY);
        }
      } else {
        // smooth wave through the bar tops
        const pts = [];
        for (let i = 0; i <= SEG; i++) {
          const m = magAt(Math.min(i, SEG - 1), SEG);
          pts.push([(i / SEG) * w, baseY - Math.max(1.5 * scale, m * areaH)]);
        }
        c.lineTo(pts[0][0], pts[0][1]);
        for (let i = 0; i < pts.length - 1; i++) {
          const [x0, y0] = pts[i], [x1, y1] = pts[i + 1];
          c.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
        }
        c.lineTo(pts[pts.length - 1][0], pts[pts.length - 1][1]);
      }
    };

    // 1. veil — successive strokes centred on the curve, wide/faint to narrow/dense
    const PASSES = 6;
    for (let i = PASSES; i >= 1; i--) {
      const tt = i / PASSES;                             // 1 = widest
      traceBoundary(vc);
      vc.lineWidth = veilH * 2 * tt;                     // *2: half is erased below
      vc.strokeStyle = colorful
        ? hsla(rainbowHue(0.5, drift), 80, 62, op * 0.10 * (1 - tt * 0.72))
        : hsla(bh, Math.max(35, bs), 58, op * 0.10 * (1 - tt * 0.72));
      vc.stroke();
    }

    // 2. punch the wave body out of the veil
    traceBoundary(vc);
    vc.lineTo(w, h); vc.lineTo(0, h); vc.closePath();
    vc.globalCompositeOperation = "destination-out";
    vc.fillStyle = "#000";
    vc.fill();
    vc.globalCompositeOperation = "source-over";

    // 3. composite the haze up, then stroke the edge at full size so it stays crisp
    ctx.globalAlpha = 1;
    ctx.drawImage(_veilCv, 0, 0, w, h);

    traceBoundary(ctx);
    ctx.lineWidth = 2.4 * scale;
    ctx.strokeStyle = colorful ? hGrad() : hsla(bh, Math.min(100, bs + 6), 78, op * 0.95);
    ctx.stroke();

  } else if (style === "ribbon" || style === "ribbondust") {
    // silky flowing ribbons — layered translucent waves with a bright core. The
    // "ribbondust" variant also sheds coloured dust like a plucked silk thread.
    // A spindle window keeps them thin at the edges and full in the middle.
    const hasDust = style === "ribbondust";
    const cY    = baseY - areaH * 0.5;
    const amp   = areaH * (0.16 + _energy * 0.6);
    const RN    = 7;
    // Wave curves are low-frequency, so a coarse polyline is indistinguishable
    // from a fine one — and these are wide additive strokes spanning the whole
    // frame, so every extra segment costs real fill.
    const STEPS = 64;

    // frame dt + "pluck" strength (how fast the energy is surging right now)
    let dt = t - _lastT; _lastT = t;
    if (!(dt > 0) || dt > 100) dt = 16;
    _energySlow += (_energy - _energySlow) * 0.05;
    const pluck = Math.max(0, _energy - _energySlow);

    // ribbon displacement at a given x (same formula used for stroke + emission)
    const ribbonY = (rb, xt, win) =>
      cY + (Math.sin(xt * rb.f1 * Math.PI + time * rb.sp1 + rb.ph) * 0.62
          + Math.sin(xt * rb.f2 * Math.PI - time * rb.sp2 + rb.ph * 1.6) * 0.38) * rb.ampR * win + rb.yOff;

    const ribbons = [];
    for (let r = 0; r < RN; r++) {
      const rf = r / (RN - 1) - 0.5;
      const t01 = r / (RN - 1);                       // 0 … 1 across the strands
      // each strand gets its own weight, with thickness and opacity inversely
      // coupled: broad strands read as sheer veils, fine ones as dense threads
      const wf = 0.35 + 0.65 * ((Math.sin(r * 2.399) + 1) / 2);
      ribbons.push({
        hue:  colorful ? rainbowHue(r / RN, drift * 0.4) : (bh + rf * 24 + 360) % 360,
        sat:  colorful ? 82 : Math.max(45, bs),
        // in single-colour mode the strands step deep → light, so the picked
        // colour actually reads as a dark→pale fade instead of a white glow
        lum:  colorful ? 58 : 30 + t01 * 44,
        thick: (0.6 + wf * 3.4) * scale,
        alpha: op * (1.0 - wf * 0.66),
        ampR: amp * (0.55 + 0.45 * Math.sin(r * 1.27 + 1)),
        f1: 2.2 + r * 0.55, f2: 3.6 + r * 0.42,
        sp1: 0.55 + r * 0.12, sp2: 0.85 + r * 0.15,
        ph: r * 1.7, yOff: rf * areaH * 0.10,
      });
    }

    /* The ribbon is wide strokes spanning the full frame, i.e. pure fill-rate,
       so it renders into a scratch canvas that can be downscaled when the frame
       is large. Downscaling softens the fine strands, so only step down once the
       frame is big enough that full-res fill would blow the budget. */
    const rScale = Math.max(0.5, Math.min(1, 2200 / Math.max(w, h)));
    const RW = Math.max(2, Math.round(w * rScale)), RH = Math.max(2, Math.round(h * rScale));
    if (!_ribbonCv || _ribbonCv.width !== RW || _ribbonCv.height !== RH) {
      _ribbonCv  = new OffscreenCanvas(RW, RH);
      _ribbonCtx = _ribbonCv.getContext("2d");
    }
    const rc = _ribbonCtx;
    rc.setTransform(1, 0, 0, 1, 0, 0);
    rc.clearRect(0, 0, RW, RH);
    rc.setTransform(rScale, 0, 0, rScale, 0, 0);   // keep using full-res coordinates
    rc.lineJoin = "round"; rc.lineCap = "round";
    // Normal alpha, not additive: additive overlap drove every strand toward
    // white (losing the chosen colour), and compositing additively onto a light
    // background left the ribbon invisible. Layered alpha keeps the colour.
    rc.globalCompositeOperation = "source-over";
    rc.globalAlpha = 1;

    const strokeRibbon = (rb) => {
      rc.beginPath();
      for (let i = 0; i <= STEPS; i++) {
        const xt = i / STEPS;
        const win = Math.pow(Math.sin(xt * Math.PI), 1.4);
        const y = ribbonY(rb, xt, win);
        i === 0 ? rc.moveTo(xt * w, y) : rc.lineTo(xt * w, y);
      }
      // Sheer halo, the strand at its own weight, then a crisp centre highlight.
      // Broad strands stay translucent and fine ones dense — that inverse
      // coupling is what gives the depth — while the highlight is what actually
      // reads as sharpness: a defined bright line down each strand's middle,
      // rather than relying on the strand's own soft edges.
      rc.lineWidth   = rb.thick * 1.5;
      rc.strokeStyle = hsla(rb.hue, rb.sat, Math.min(90, rb.lum + 16), rb.alpha * 0.10);
      rc.stroke();
      rc.lineWidth   = rb.thick;
      rc.strokeStyle = hsla(rb.hue, rb.sat, rb.lum, rb.alpha);
      rc.stroke();
      rc.lineWidth   = Math.max(0.75 * scale, rb.thick * 0.34);
      rc.strokeStyle = hsla(rb.hue, Math.max(0, rb.sat - 10), Math.min(96, rb.lum + 24), Math.min(1, rb.alpha * 1.15));
      rc.stroke();
    };
    for (let r = 0; r < RN; r++) strokeRibbon(ribbons[r]);

    /* ── emit + draw dust (ribbondust only) — a light sprinkle, kept cheap ── */
    if (hasDust) {
      buildDustSprites();

      const MAX_DUST = 150;
      const emitScale = dt / 16;
      for (let r = 0; r < RN && _dust.length < MAX_DUST; r++) {
        const rb = ribbons[r];
        let n = (0.05 + _energy * 0.55 + pluck * 10) * emitScale;
        n = Math.floor(n) + (Math.random() < (n % 1) ? 1 : 0);
        for (let k = 0; k < n && _dust.length < MAX_DUST; k++) {
          const xt  = Math.random();
          const win = Math.pow(Math.sin(xt * Math.PI), 1.4);
          const rawDisp = Math.sin(xt * rb.f1 * Math.PI + time * rb.sp1 + rb.ph) * 0.62
                        + Math.sin(xt * rb.f2 * Math.PI - time * rb.sp2 + rb.ph * 1.6) * 0.38;
          // favour the crests — that's where a plucked thread sheds dust
          if (Math.random() > 0.22 + Math.abs(rawDisp) * win) continue;
          const y   = cY + rawDisp * rb.ampR * win + rb.yOff;
          const dir = y < cY ? -1 : 1;
          const puff = 12 + Math.random() * 26 + pluck * 130;
          const p = {
            x: xt * w, y,
            vx: (Math.random() - 0.5) * 34,
            vy: dir * puff * 0.42 - (7 + Math.random() * 22),   // puff out + gentle rise
            life: 700 + Math.random() * 900, maxLife: 0,
            size: (0.7 + Math.random() * 1.7) * scale,
            sprite: _dustSprites[Math.round(rb.hue / 360 * DUST_HUES) % DUST_HUES],
            a0: 0.22 + Math.random() * 0.26,
          };
          p.maxLife = p.life;
          _dust.push(p);
        }
      }

      let wIdx = 0;
      for (let i = 0; i < _dust.length; i++) {
        const p = _dust[i];
        p.life -= dt;
        if (p.life <= 0) continue;                    // dead → dropped
        const s = dt / 1000;
        p.x += p.vx * s; p.y += p.vy * s;
        p.vx *= 0.985; p.vy = p.vy * 0.985 - 3 * s;   // drag + faint buoyancy
        const lf = p.life / p.maxLife;
        const a  = Math.sin(lf * Math.PI) * p.a0 * op; // fade in then out
        if (a > 0.004) {
          const dim = p.size * (1 + (1 - lf) * 1.2) * 5;  // disperses as it ages
          rc.globalAlpha = a;
          rc.drawImage(p.sprite, p.x - dim / 2, p.y - dim / 2, dim, dim);
        }
        _dust[wIdx++] = p;                            // keep alive
      }
      _dust.length = wIdx;
      rc.globalAlpha = 1;
    } else if (_dust.length) {
      _dust.length = 0;                               // switched away — drop motes
    }

    // bright white central filament (the signature glowing core streak)
    const coreRb = { f1: 3.4, f2: 6.1, sp1: 0.7, sp2: 1.05, ph: 0.4, ampR: amp * 0.5, yOff: 0 };
    const coreStroke = () => {
      rc.beginPath();
      for (let i = 0; i <= STEPS; i++) {
        const xt = i / STEPS;
        const win = Math.pow(Math.sin(xt * Math.PI), 1.4);
        const y = ribbonY(coreRb, xt, win);
        i === 0 ? rc.moveTo(xt * w, y) : rc.lineTo(xt * w, y);
      }
    };
    // central filament — tinted with the chosen colour, only lightly whitened,
    // so it reads as a bright highlight rather than washing the ribbon out
    coreStroke(); rc.lineWidth = 4 * scale;
    rc.strokeStyle = hsla(colorful ? 195 : bh, colorful ? 60 : Math.max(40, bs), 72, op * 0.20); rc.stroke();
    coreStroke(); rc.lineWidth = 1.5 * scale;
    rc.strokeStyle = hsla(colorful ? 195 : bh, colorful ? 45 : Math.max(30, bs - 20), 90, op * 0.55); rc.stroke();

    // composite the half-res ribbon back up with normal alpha so the colour
    // survives on light backgrounds (additive would vanish against white)
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.drawImage(_ribbonCv, 0, 0, w, h);
  }

  ctx.restore();
}
