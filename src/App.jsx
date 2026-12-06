import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { analyzeBands } from "./utils/audio.js";
import { detectBPM, createMixer, currentTrack, effectiveCrossfade } from "./utils/mixer.js";
import { renderSongTitle } from "./visualizers/songTitle.js";
import { renderBokehSparkle, setBokehConfig } from "./visualizers/bokehSparkle.js";
import { renderAudioSpectrum, setSpectrumConfig, autoFogShadow } from "./visualizers/audioSpectrum.js";
import { RADIAL_PRESETS } from "./visualizers/radialPresets.js";
import { renderRadialSpectrum, setRadialConfig } from "./visualizers/radialSpectrum.js";
import { isFrameLockedExportSupported, exportFrameLocked, sweepExportScratch } from "./utils/frameLockedExport.js";
import { buildMediaTimeline, createMediaPreview } from "./utils/clipTimeline.js";
import { probeClip, createMediaDecoder } from "./utils/videoBg.js";

/* ═══════════════════════════════════════════════════════════
   DOWNLOAD HELPER
   ═══════════════════════════════════════════════════════════ */
function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.target = "_self"; a.rel = "noopener";
  a.style.display = "none"; document.body.appendChild(a); a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/* ═══════════════════════════════════════════════════════════
   BUTTON COMPONENT
   ═══════════════════════════════════════════════════════════ */
const Btn = ({ children, primary, disabled, onClick, sx }) => (
  <button onClick={onClick} disabled={disabled} style={{
    background: primary ? (disabled ? "#1A1814" : "linear-gradient(135deg,#D4AF37,#B8973A)") : "transparent",
    color: primary ? (disabled ? "#6A6050" : "#080604") : "#C8C4BE",
    border: primary ? "none" : "1px solid #2A2520", padding: "12px 32px", borderRadius: 6, fontSize: 15,
    fontFamily: "'Sarabun',sans-serif", fontWeight: primary ? 600 : 400,
    cursor: disabled ? "default" : "pointer", letterSpacing: 0.5, transition: "all 0.3s", ...sx,
  }}>{children}</button>
);

/* ═══════════════════════════════════════════════════════════
   DRAW BACKGROUND (cover-fit)
   ───────────────────────────────────────────────────────────
   A track's background is a LIST of layers rather than one image, because
   its media list (images and/or clips) is two items blended during each
   item-to-item crossfade. A single item on screen is a one-layer list. Every
   transition below applies its zoom/slide/alpha to the whole list, so a
   between-track transition composites correctly either way.
   ═══════════════════════════════════════════════════════════ */
function drawLayer(ctx, cw, ch, layer, { zoom = 1, dx = 0, alpha = 1 } = {}) {
  if (!layer || !layer.src || !layer.w || !layer.h) return;
  const a = alpha * (layer.alpha ?? 1);
  if (a <= 0) return;
  const scale = Math.max(cw / layer.w, ch / layer.h) * zoom;
  const sw = layer.w * scale, sh = layer.h * scale;
  ctx.globalAlpha = a;
  ctx.drawImage(layer.src, (cw - sw) / 2 + dx, (ch - sh) / 2, sw, sh);
  ctx.globalAlpha = 1;
}

function drawLayers(ctx, cw, ch, layers, opts) {
  if (!layers) return;
  for (const layer of layers) drawLayer(ctx, cw, ch, layer, opts);
}

function drawBg(ctx, cw, ch, layers) {
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, cw, ch);
  drawLayers(ctx, cw, ch, layers);
}

const ease = p => p * p * (3 - 2 * p);   // smoothstep

/* Draw the background with a transition between prev → next track.
   prog: 0..1 through the transition window. */
export function drawBgTransition(ctx, cw, ch, prevLayers, layers, prog, style) {
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, cw, ch);
  const p = ease(Math.min(1, Math.max(0, prog)));

  switch (style) {
    case "cut":
      drawLayers(ctx, cw, ch, layers);
      break;
    case "fadeblack": {
      // first half: prev fades to black, second half: next fades in
      if (p < 0.5) drawLayers(ctx, cw, ch, prevLayers, { alpha: 1 - p * 2 });
      else         drawLayers(ctx, cw, ch, layers,     { alpha: (p - 0.5) * 2 });
      break;
    }
    case "zoom": {
      // prev zooms in as it fades out; next settles from a slight zoom
      drawLayers(ctx, cw, ch, prevLayers, { zoom: 1 + p * 0.12, alpha: 1 - p });
      drawLayers(ctx, cw, ch, layers,     { zoom: 1.12 - p * 0.12, alpha: p });
      break;
    }
    case "slide": {
      // push: prev slides out left while next slides in from the right — no gaps
      drawLayers(ctx, cw, ch, prevLayers, { dx: -cw * p });
      drawLayers(ctx, cw, ch, layers,     { dx:  cw * (1 - p) });
      break;
    }
    case "fade":
    default:
      drawLayers(ctx, cw, ch, prevLayers, { alpha: 1 - p });
      drawLayers(ctx, cw, ch, layers,     { alpha: p });
      break;
  }
}

/* ═══════════════════════════════════════════════════════════
   MAIN APP
   ═══════════════════════════════════════════════════════════ */
export default function App() {
  const [tracks, setTracks] = useState([]); // [{name, buffer, bpm, fileName, bgMedia: [{kind:'image'|'clip', ...}]}]
  const [crossfadeSec, setCrossfadeSec] = useState(10);
  const [bgTransition, setBgTransition] = useState("fade");
  const [decoding, setDecoding] = useState(false);
  const [titleMode, setTitleMode] = useState("dynamic");
  const [audioName, setAudioName] = useState("");
  const [songTitle, setSongTitle] = useState("");
  const [songTitle2, setSongTitle2] = useState("");
  const [loops, setLoops] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportProg, setExportProg] = useState(0);
  const [downloadUrl, setDownloadUrl] = useState(null);
  const [downloadName, setDownloadName] = useState("");
  const [exportError, setExportError] = useState("");
  const [clipXfade, setClipXfade] = useState(2);   // crossfade between background images/clips (s)
  const [clipBusy, setClipBusy] = useState(false); // reading clip metadata on upload
  const [clipError, setClipError] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [resolution, setResolution] = useState("1080p");
  const [step, setStep] = useState(1);
  const [showTitle, setShowTitle] = useState(true);
  const [bandLevels, setBandLevels] = useState(null);
  const [titlePos, setTitlePos] = useState("bottom-center");
  const [titleFontSize, setTitleFontSize] = useState(50);
  const [titleFontSize2, setTitleFontSize2] = useState(30);
  const [endLogo, setEndLogo] = useState(null);
  const [bokehEnabled, setBokehEnabled] = useState(true);
  const [bokehQuantity, setBokehQuantity] = useState(1.0);
  const [bokehSizeRange, setBokehSizeRange] = useState(1.0);
  const [bokehShape, setBokehShape] = useState("circle");
  const [bokehOpacity, setBokehOpacity] = useState(1.0);
  const [bokehDirection, setBokehDirection] = useState("down");
  const [bokehFogHeight, setBokehFogHeight] = useState(20);
  const [bokehRainContrast, setBokehRainContrast] = useState(100);
  const [spectrumEnabled, setSpectrumEnabled] = useState(false);
  const [spectrumStyle, setSpectrumStyle] = useState("bars");
  const [spectrumColorMode, setSpectrumColorMode] = useState("gradient");
  const [spectrumColor, setSpectrumColor] = useState("#3fa9ff");
  const [spectrumHeight, setSpectrumHeight] = useState(0.20);
  const [spectrumOpacity, setSpectrumOpacity] = useState(1.0);
  const [spectrumYOffset, setSpectrumYOffset] = useState(0);
  // fog style
  const [fogAutoShadow, setFogAutoShadow] = useState(true);
  const [fogShadow, setFogShadow] = useState("#1c1a33");
  const [fogDark, setFogDark] = useState(1.0);
  const [fogGlow, setFogGlow] = useState(0.6);
  const [fogClarity, setFogClarity] = useState(0.35);
  const [fogSoft, setFogSoft] = useState(2);
  const [fogDrift, setFogDrift] = useState(0.6);
  const [radialEnabled, setRadialEnabled] = useState(false);
  const [radialCX, setRadialCX] = useState(0.5);
  const [radialCY, setRadialCY] = useState(0.45);
  const [radialRadius, setRadialRadius] = useState(0.22);
  const [radialGapDeg, setRadialGapDeg] = useState(70);
  const [radialTicks, setRadialTicks] = useState(110);
  const [radialJitter, setRadialJitter] = useState(1.0);
  const [radialTickLength, setRadialTickLength] = useState(1.0);
  const [radialDust, setRadialDust] = useState(1.0);
  const [radialDustSpread, setRadialDustSpread] = useState(1.0);
  const [radialDustThreshold, setRadialDustThreshold] = useState(20);
  const [radialBloom, setRadialBloom] = useState(0.8);
  const [radialBloomGap, setRadialBloomGap] = useState(0.15);
  const [radialBloomSpread, setRadialBloomSpread] = useState(1.0);
  const [radialBloomSize, setRadialBloomSize] = useState(1.0);
  const [radialBloomRings, setRadialBloomRings] = useState(9);
  const [radialColor, setRadialColor] = useState("#ffffff");
  const [radialColorMode, setRadialColorMode] = useState("gradient");
  const [radialOpacity, setRadialOpacity] = useState(1.0);
  const [radialThreshold, setRadialThreshold] = useState(50);
  const [centerLogo, setCenterLogo] = useState(null);
  const [centerLogoSize, setCenterLogoSize] = useState(0.26);
  const [centerLogoOpacity, setCenterLogoOpacity] = useState(1.0);

  const canvasRef = useRef(null);
  const animRef = useRef(null);
  const logoBassRef = useRef(0);      // smoothed bass envelope driving the centre-logo pulse
  const logoBassSlowRef = useRef(0);  // its slow follower — the gap between them is the beat kick
  const audioCtxRef = useRef(null);
  const sourceRef = useRef(null);
  const mixerRef = useRef(null);
  const liveAnalyserRef = useRef(null);
  const cycleTimerRef = useRef(null);
  const tracksRef = useRef([]);
  const fileRef = useRef(null);
  const startTRef = useRef(0);
  const exportTimerRef = useRef(null);
  const downloadBlobRef = useRef(null);
  const frameTimeEMARef = useRef(8);   // rolling avg preview draw cost (ms)
  const lowFpsModeRef = useRef(false); // true → drawing every other frame
  const exportAbortRef = useRef(false);
  // Live players for track backgrounds, keyed by the track's bgMedia array.
  // Keying on the array (not the track) means an unrelated track edit
  // — renaming it, say — doesn't tear down and reload its clips.
  const clipPlayersRef = useRef(new Map());

  const RES = { "720p": [1280, 720], "1080p": [1920, 1080], "1440p": [2560, 1440], "4K": [3840, 2160] };
  const BITRATE = { "720p": 8_000_000, "1080p": 20_000_000, "1440p": 40_000_000, "4K": 80_000_000 };
  const PREVIEW_MAX_DIM = 1280;   // cap live-preview render size (export stays full-res)

  useEffect(() => { tracksRef.current = tracks; }, [tracks]);

  useEffect(() => {
    setBokehConfig({ quantity: bokehQuantity, sizeRange: bokehSizeRange, shape: bokehShape, opacity: bokehOpacity, direction: bokehDirection, fogHeight: bokehFogHeight, rainContrast: bokehRainContrast });
  }, [bokehQuantity, bokehSizeRange, bokehShape, bokehOpacity, bokehDirection, bokehFogHeight, bokehRainContrast]);

  useEffect(() => {
    setSpectrumConfig({ style: spectrumStyle, colorMode: spectrumColorMode, color: spectrumColor, height: spectrumHeight, opacity: spectrumOpacity, yOffset: spectrumYOffset,
      fogShadow: fogAutoShadow ? null : fogShadow, fogDark, fogGlow, fogClarity, fogSoft, fogDrift });
  }, [spectrumStyle, spectrumColorMode, spectrumColor, spectrumHeight, spectrumOpacity, spectrumYOffset, fogAutoShadow, fogShadow, fogDark, fogGlow, fogClarity, fogSoft, fogDrift]);

  useEffect(() => {
    setRadialConfig({ cx: radialCX, cy: radialCY, radius: radialRadius, gapDeg: radialGapDeg,
      ticks: radialTicks, jitter: radialJitter, tickLength: radialTickLength, dust: radialDust,
      dustSpread: radialDustSpread, dustThreshold: radialDustThreshold,
      bloom: radialBloom, bloomGap: radialBloomGap, bloomSpread: radialBloomSpread, bloomSize: radialBloomSize,
      bloomRings: radialBloomRings,
      color: radialColor, colorMode: radialColorMode, opacity: radialOpacity, threshold: radialThreshold });
  }, [radialCX, radialCY, radialRadius, radialGapDeg, radialTicks, radialJitter, radialTickLength, radialDust, radialDustSpread, radialDustThreshold, radialBloom, radialBloomGap, radialBloomSpread, radialBloomSize, radialBloomRings, radialColor, radialColorMode, radialOpacity, radialThreshold]);

  // The crossfade the mix will really be built with — shortened when a track
  // is too short to carry the full setting. Every duration shown to the user
  // derives from this, so the numbers match the exported video.
  const realCrossfade = useMemo(() => effectiveCrossfade(tracks, crossfadeSec), [tracks, crossfadeSec]);

  // YouTube chapter list — track start times across all loops
  const youtubeChapters = useMemo(() => {
    const ready = tracks.filter(t => t.buffer);
    if (!ready.length) return "";
    const total = (ready.reduce((s, t) => s + t.buffer.duration, 0) - realCrossfade * (ready.length - 1)) * loops;
    const fmt = (sec) => {
      const s = Math.max(0, Math.round(sec));
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
      const mm = String(m).padStart(2, "0"), sss = String(ss).padStart(2, "0");
      return total >= 3600 ? `${h}:${mm}:${sss}` : `${mm}:${sss}`;
    };
    const lines = [];
    let t = 0;
    for (let l = 0; l < loops; l++) {
      for (let i = 0; i < ready.length; i++) {
        lines.push(`${fmt(t)} ${ready[i].name || `Track ${i + 1}`}`);
        t += ready[i].buffer.duration - realCrossfade;
      }
    }
    return lines.join("\n");
  }, [tracks, loops, realCrossfade]);
  const [chaptersCopied, setChaptersCopied] = useState(false);

  const totalPlaylistDuration = useCallback(() => {
    if (!tracks.length) return 0;
    const sum = tracks.reduce((s, t) => s + (t.buffer ? t.buffer.duration : 0), 0);
    return Math.max(0, sum - realCrossfade * (tracks.length - 1));
  }, [tracks, realCrossfade]);

  const stopPreviewOnly = useCallback(() => {
    if (animRef.current) cancelAnimationFrame(animRef.current); animRef.current = null;
    if (exportTimerRef.current) { cancelAnimationFrame(exportTimerRef.current); clearTimeout(exportTimerRef.current); } exportTimerRef.current = null;
    if (cycleTimerRef.current) { clearTimeout(cycleTimerRef.current); cycleTimerRef.current = null; }
    if (mixerRef.current) { try { mixerRef.current.stop() } catch (e) { } mixerRef.current = null; }
    if (sourceRef.current) { try { sourceRef.current.stop() } catch (e) { } sourceRef.current = null; }
    liveAnalyserRef.current = null;
    // Leave the clips loaded but stop them decoding in the background.
    for (const player of clipPlayersRef.current.values()) player.pause();
    setPlaying(false); setBandLevels(null);
  }, []);

  const stopAll = useCallback(() => {
    stopPreviewOnly();
    exportAbortRef.current = true;
    setExporting(false);
  }, [stopPreviewOnly]);

  // Get background image (+ transition state) for given playhead position.
  // Centre logo sits inside the radial ring, so both share the ring's centre.
  const drawCenterPiece = useCallback((c, cw, ch, elapsed, bands) => {
    if (centerLogo) {
      // bass-only envelope + its slow follower (the gap between them is the beat
      // kick) — same shape of logic the radial ring uses, kept independent here
      // so the logo still pulses to the beat even with the ring switched off
      const bass = (bands?.bass || 0) * 0.6 + (bands?.subBass || 0) * 0.4;
      logoBassRef.current     += (bass - logoBassRef.current) * 0.35;
      logoBassSlowRef.current += (bass - logoBassSlowRef.current) * 0.045;
      const kick  = Math.max(0, logoBassRef.current - logoBassSlowRef.current);
      const pulse = 1 + logoBassRef.current * 0.06 + kick * 0.22;

      const box = Math.min(cw, ch) * centerLogoSize * pulse;
      const s = Math.min(box / centerLogo.width, box / centerLogo.height);
      const lw = centerLogo.width * s, lh = centerLogo.height * s;
      c.globalAlpha = centerLogoOpacity;
      c.drawImage(centerLogo, radialCX * cw - lw / 2, radialCY * ch - lh / 2, lw, lh);
      c.globalAlpha = 1;
    }
    if (radialEnabled) renderRadialSpectrum(c, cw, ch, elapsed, bands);
  }, [centerLogo, centerLogoSize, centerLogoOpacity, radialCX, radialCY, radialEnabled]);

  /* Which track owns the background at `playhead`, and how far into that
     track we are — clip sequences are timed from the track's own start, so a
     track-local clock is what the media timeline needs, plus `dur` (how long
     the entry really plays) so images can split the song between them. prog < 1 means we're
     inside the between-track transition window.
     Returns { cur, prev, prog } where cur/prev are { track, localT, index }.
     `index` is the schedule entry, not the track — on a looped export the
     same track appears several times and each repetition plays its clips from
     the start, so the two sides of a loop-boundary crossfade are two
     independent positions in the same files. */
  const getBgAt = useCallback((mixer, playhead) => {
    const t = tracksRef.current;
    if (!t.length) return { cur: null, prev: null, prog: 1 };
    const first = { cur: { track: t[0], localT: Math.max(0, playhead), index: 0, dur: t[0].buffer?.duration || 0 }, prev: null, prog: 1 };
    if (!mixer) return first;
    const sched = mixer.schedule;
    const cur = currentTrack(sched, playhead);
    if (!cur) return first;
    const trackFor = (entry) => {
      if (!entry) return null;
      const idx = t.findIndex(tk => tk.name === entry.name);
      return idx >= 0 ? t[idx] : null;
    };
    const into = playhead - cur.startOffset;
    const curRef = { track: trackFor(cur), localT: Math.max(0, into), index: cur.index, dur: cur.duration };
    // Transition window = the first crossfade seconds of the current entry, so
    // the picture changes over exactly as long as the audio does. That means
    // the mixer's effective crossfade, which can be shorter than the setting.
    const xf = mixer.crossfade || crossfadeSec;
    if (cur.index > 0 && into < xf) {
      const pe = sched[cur.index - 1];
      return {
        cur: curRef,
        prev: { track: trackFor(pe), localT: Math.max(0, playhead - pe.startOffset), index: pe.index, dur: pe.duration },
        prog: into / xf,
      };
    }
    return { cur: curRef, prev: null, prog: 1 };
  }, [crossfadeSec]);

  // Live player for a track's media, created on first use and kept until the
  // media list itself changes.
  const clipPlayerFor = useCallback((track) => {
    if (!track?.bgMedia?.length) return null;
    const cache = clipPlayersRef.current;
    let player = cache.get(track.bgMedia);
    if (!player) {
      player = createMediaPreview(track.bgMedia);
      cache.set(track.bgMedia, player);
    }
    return player;
  }, []);

  const releaseClipPlayers = useCallback(() => {
    for (const player of clipPlayersRef.current.values()) player.dispose();
    clipPlayersRef.current.clear();
  }, []);

  /* Background layers for one track at its local time, for the real-time
     paths (preview + legacy MediaRecorder export). Clips come from live
     <video> elements, so this stays synchronous. */
  const layersLive = useCallback((ref) => {
    const track = ref?.track;
    if (!track) return [];
    const tl = buildMediaTimeline(track.bgMedia, clipXfade, ref.dur);
    const player = clipPlayerFor(track);
    return tl && player ? player.layers(tl, ref.localT) : [];
  }, [clipXfade, clipPlayerFor]);

  const startPreview = useCallback(() => {
    stopAll();
    const canvas = canvasRef.current; if (!canvas) return;
    const ctx = canvas.getContext("2d");
    // Preview renders at a capped resolution — it's only displayed ≤880px wide,
    // so rendering full 4K here just tanks the frame rate. Export stays full-res.
    const [fullW, fullH] = RES[resolution];
    const pScale = Math.min(1, PREVIEW_MAX_DIM / Math.max(fullW, fullH));
    const cw = Math.round(fullW * pScale), ch = Math.round(fullH * pScale);
    canvas.width = cw; canvas.height = ch;
    let sampleRate = 44100;
    const readyTracks = tracksRef.current.filter(t => t.buffer);

    const scheduleCycle = (startTime) => {
      const actx = audioCtxRef.current;
      const m = createMixer(actx, readyTracks, { crossfade: crossfadeSec, startTime });
      mixerRef.current = m;
      liveAnalyserRef.current = m.analyser;
      // The next pass of the playlist overlaps this one by the crossfade, so
      // the loop seam is as smooth as a track change. Use the mixer's own
      // (possibly shortened) crossfade, not the raw setting: with the raw one
      // a playlist shorter than the crossfade put this point in the past, and
      // the zero delay then restarted the mixer over and over, each time
      // scheduling audio at a negative timestamp.
      const nextStartAbs = Math.max(actx.currentTime, m.mixStart + m.totalDuration - m.crossfade);
      const delayMs = Math.max(0, (nextStartAbs - actx.currentTime) * 1000);
      cycleTimerRef.current = setTimeout(() => {
        if (animRef.current) scheduleCycle(nextStartAbs);
      }, delayMs);
    };

    if (readyTracks.length) {
      if (!audioCtxRef.current) audioCtxRef.current = new AudioContext();
      const actx = audioCtxRef.current; sampleRate = actx.sampleRate;
      actx.resume && actx.resume();
      scheduleCycle();
    }

    startTRef.current = 0; let fc = 0;
    frameTimeEMARef.current = 8; lowFpsModeRef.current = false;
    const loop = (ts) => {
      if (!startTRef.current) startTRef.current = ts;
      const elapsed = ts - startTRef.current;
      const analyser = liveAnalyserRef.current;
      const bands = analyzeBands(analyser, sampleRate);
      if (fc % 3 === 0) setBandLevels(bands);

      // Stacking several effects (bokeh + radial + spectrum, etc.) can push a
      // single frame's canvas work past the 16ms budget, which reads as
      // stutter. Rather than fight for a jittery 45-60fps, measure the
      // actual draw cost and — once it's too heavy — settle into a steady
      // half-rate (draw every other frame, canvas just holds the previous
      // frame in between). A stable 30fps looks smoother than an erratic one.
      const draw = !lowFpsModeRef.current || (fc % 2 === 0);
      if (draw) {
        const drawStart = performance.now();

        // Background image
        const mixer = mixerRef.current;
        let playhead = 0;
        if (mixer && audioCtxRef.current) playhead = audioCtxRef.current.currentTime - mixer.mixStart;
        const bg = getBgAt(mixer, playhead);
        if (bg.prog < 1) drawBgTransition(ctx, cw, ch, layersLive(bg.prev), layersLive(bg.cur), bg.prog, bgTransition);
        else drawBg(ctx, cw, ch, layersLive(bg.cur));

        // Bokeh
        if (bokehEnabled) renderBokehSparkle(ctx, cw, ch, elapsed, bands);

        // Centre logo + radial ring
        drawCenterPiece(ctx, cw, ch, elapsed, bands);

        // Audio equalizer spectrum (bottom of frame)
        if (spectrumEnabled) renderAudioSpectrum(ctx, cw, ch, elapsed, bands);

        // Title
        let line1 = songTitle || audioName;
        if (titleMode === "dynamic" && mixer) {
          const cur = currentTrack(mixer.schedule, playhead);
          if (cur) line1 = cur.name || line1;
        }
        if (showTitle) renderSongTitle(ctx, cw, ch, line1, songTitle2, bands, elapsed, titlePos, titleFontSize, titleFontSize2);

        const drawMs = performance.now() - drawStart;
        frameTimeEMARef.current += (drawMs - frameTimeEMARef.current) * 0.1;
        if (!lowFpsModeRef.current && frameTimeEMARef.current > 20) lowFpsModeRef.current = true;
        else if (lowFpsModeRef.current && frameTimeEMARef.current < 8) lowFpsModeRef.current = false;
      }

      fc++; animRef.current = requestAnimationFrame(loop);
    };
    animRef.current = requestAnimationFrame(loop); setPlaying(true);
  }, [resolution, tracks, crossfadeSec, titleMode, audioName, songTitle, songTitle2, showTitle, titlePos, titleFontSize, titleFontSize2, bokehEnabled, spectrumEnabled, drawCenterPiece, bgTransition, getBgAt, layersLive, stopAll]);

  const handleFiles = useCallback(async (fileList) => {
    const files = Array.from(fileList || []).filter(f =>
      f && (f.type.startsWith("audio/") || /\.(mp3|wav|flac|ogg|aac|m4a|wma|opus)$/i.test(f.name))
    );
    if (!files.length) return;
    if (!audioCtxRef.current) audioCtxRef.current = new AudioContext();
    setDecoding(true);
    for (const file of files) {
      try {
        const buffer = await audioCtxRef.current.decodeAudioData(await file.arrayBuffer());
        const cleanName = file.name.replace(/\.[^/.]+$/, "").replace(/[-_]/g, " ");
        const entry = { name: cleanName, buffer, bpm: 0, fileName: file.name, bgMedia: [] };
        setTracks(prev => {
          const next = [...prev, entry];
          if (next.length === 1) { setAudioName(file.name); setSongTitle(cleanName); }
          return next;
        });
        detectBPM(buffer).then(bpm => {
          setTracks(prev => prev.map(t => t === entry ? { ...t, bpm } : t));
        });
      } catch (e) {
        console.error("Decode failed", file.name, e);
      }
    }
    setDecoding(false);
  }, []);

  const removeTrack = useCallback((idx) => {
    setTracks(prev => {
      for (const item of prev[idx]?.bgMedia || []) URL.revokeObjectURL(item.url);
      return prev.filter((_, i) => i !== idx);
    });
  }, []);

  const moveTrack = useCallback((idx, dir) => {
    setTracks(prev => {
      const j = idx + dir;
      if (j < 0 || j >= prev.length) return prev;
      const next = [...prev]; [next[idx], next[j]] = [next[j], next[idx]];
      return next;
    });
  }, []);

  const updateTrackName = useCallback((idx, val) => {
    setTracks(prev => prev.map((t, i) => i === idx ? { ...t, name: val } : t));
  }, []);

  /* Background media for one track — images and video clips in one ordered
     list. Clips are probed up front (length, size, poster, and whether this
     browser can actually decode them) so a bad file is caught here instead
     of part way through a render. See buildMediaTimeline for how the list is
     laid out over the song. */
  const addTrackMedia = useCallback(async (idx, fileList) => {
    const isVid = f => f.type.startsWith("video/") || /\.(mp4|mov|webm|m4v|mkv|avi)$/i.test(f.name);
    const isImg = f => f.type.startsWith("image/") || /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(f.name);
    const files = Array.from(fileList || []).filter(f => f && (isVid(f) || isImg(f)));
    if (!files.length) return;
    setClipBusy(true); setClipError("");
    for (const file of files) {
      const url = URL.createObjectURL(file);
      const name = file.name.replace(/\.[^/.]+$/, "");
      try {
        let item;
        if (isVid(file)) {
          const info = await probeClip(file);
          item = {
            kind: "clip", file, url, name,
            duration: info.duration, width: info.width, height: info.height,
            poster: info.poster, codec: info.codec,
          };
        } else {
          const img = await new Promise((resolve, reject) => {
            const im = new Image();
            im.onload = () => resolve(im);
            im.onerror = () => reject(new Error("เปิดไฟล์รูปนี้ไม่ได้"));
            im.src = url;
          });
          item = { kind: "image", url, name, img, width: img.naturalWidth, height: img.naturalHeight };
        }
        setTracks(prev => prev.map((t, i) => i === idx ? { ...t, bgMedia: [...(t.bgMedia || []), item] } : t));
      } catch (err) {
        URL.revokeObjectURL(url);
        setClipError(`${file.name}: ${err?.message || err}`);
      }
    }
    setClipBusy(false);
  }, []);

  const removeTrackMedia = useCallback((idx, itemIdx) => {
    setTracks(prev => prev.map((t, i) => {
      if (i !== idx) return t;
      const gone = t.bgMedia[itemIdx];
      if (gone) URL.revokeObjectURL(gone.url);
      return { ...t, bgMedia: t.bgMedia.filter((_, j) => j !== itemIdx) };
    }));
  }, []);

  const moveTrackMedia = useCallback((idx, itemIdx, dir) => {
    setTracks(prev => prev.map((t, i) => {
      if (i !== idx) return t;
      const j = itemIdx + dir;
      if (j < 0 || j >= t.bgMedia.length) return t;
      const next = [...t.bgMedia];
      [next[itemIdx], next[j]] = [next[j], next[itemIdx]];
      return { ...t, bgMedia: next };
    }));
  }, []);

  const handleLogoFile = useCallback((file) => {
    if (!file || !file.type.startsWith("image/")) return;
    const img = new Image();
    img.onload = () => setEndLogo(img);
    img.src = URL.createObjectURL(file);
  }, []);

  // One full frame's worth of drawing — shared by both export paths.
  // ctx/cw/ch is whatever canvas is being encoded; elapsed/playhead/bands/
  // mixer/totalMs describe the instant being rendered. `bg` carries the
  // already-resolved background layers, because the frame-locked path has to
  // await a video decode to get them while the real-time path cannot await
  // anything — so each caller resolves them its own way and passes them in.
  const drawExportFrame = useCallback((ctx, cw, ch, elapsed, playhead, bands, mixer, totalMs, bg) => {
    if (bg && bg.prog < 1) drawBgTransition(ctx, cw, ch, bg.prev, bg.cur, bg.prog, bgTransition);
    else drawBg(ctx, cw, ch, bg?.cur);

    if (bokehEnabled) renderBokehSparkle(ctx, cw, ch, elapsed, bands);
    drawCenterPiece(ctx, cw, ch, elapsed, bands);
    if (spectrumEnabled) renderAudioSpectrum(ctx, cw, ch, elapsed, bands);

    let expLine1 = songTitle || audioName;
    if (titleMode === "dynamic" && mixer) {
      const cur = currentTrack(mixer.schedule, playhead);
      if (cur) expLine1 = cur.name || expLine1;
    }
    if (showTitle) renderSongTitle(ctx, cw, ch, expLine1, songTitle2, bands, elapsed, titlePos, titleFontSize, titleFontSize2);

    const fadeMs = 15000;
    const remaining = totalMs - elapsed;
    if (remaining < fadeMs) {
      const fadeAlpha = 1 - (remaining / fadeMs);
      ctx.fillStyle = `rgba(0,0,0,${fadeAlpha})`;
      ctx.fillRect(0, 0, cw, ch);
      if (endLogo && remaining < fadeMs * 0.67) {
        const logoFadeIn = 1 - (remaining / (fadeMs * 0.67));
        const logoAlpha = Math.min(1, logoFadeIn * 2) * (1 - Math.max(0, logoFadeIn - 0.7) / 0.3);
        const maxLogoH = ch * 0.2;
        const logoScale = Math.min(maxLogoH / endLogo.height, (cw * 0.3) / endLogo.width);
        const logoW = endLogo.width * logoScale, logoH = endLogo.height * logoScale;
        ctx.globalAlpha = logoAlpha * 0.9;
        ctx.drawImage(endLogo, (cw - logoW) / 2, (ch - logoH) / 2, logoW, logoH);
        ctx.globalAlpha = 1;
      }
    }
  }, [bgTransition, bokehEnabled, drawCenterPiece, spectrumEnabled, songTitle, audioName, titleMode, showTitle, songTitle2, titlePos, titleFontSize, titleFontSize2, endLogo]);

  // Frame-locked export (WebCodecs/Mediabunny) — draws + encodes each frame
  // at a fixed timestep, decoupled from wall-clock speed. See
  // src/utils/frameLockedExport.js for why this replaces MediaRecorder.
  const handleExportFrameLocked = useCallback(async () => {
    setExporting(true); setExportProg(0); setExportError(""); stopPreviewOnly();
    exportAbortRef.current = false;
    let blobOut = null;
    try {
      const [cw, ch] = RES[resolution];
      const readyTracks = tracks.filter(t => t.buffer);
      const repeated = [];
      for (let r = 0; r < loops; r++) repeated.push(...readyTracks);
      const singleLen = readyTracks.length
        ? readyTracks.reduce((s, t) => s + t.buffer.duration, 0) - realCrossfade * (readyTracks.length - 1)
        : 60;
      const fallbackDuration = singleLen * loops;

      const visCanvas = canvasRef.current;
      const visCtx = visCanvas ? visCanvas.getContext("2d") : null;
      if (visCanvas) { visCanvas.width = cw; visCanvas.height = ch; }
      let lastPreviewUpdate = 0;

      /* Clip backgrounds have to be DECODED here rather than played, and each
         schedule entry needs its own decoder (see getBgAt). They're opened on
         first use and closed as soon as the render passes them, so at most two
         are ever live no matter how long the playlist is. */
      const decoders = new Map();
      const decoderFor = async (ref) => {
        let dec = decoders.get(ref.index);
        if (!dec) {
          dec = await createMediaDecoder(ref.track.bgMedia, { width: cw, height: ch });
          decoders.set(ref.index, dec);
        }
        return dec;
      };
      const closeDecodersBefore = async (index) => {
        for (const [k, dec] of [...decoders]) {
          if (k < index) { decoders.delete(k); await dec.dispose(); }
        }
      };
      const layersFor = async (ref) => {
        const track = ref?.track;
        if (!track) return [];
        const tl = buildMediaTimeline(track.bgMedia, clipXfade, ref.dur);
        if (!tl) return [];
        return await (await decoderFor(ref)).layers(tl, ref.localT);
      };

      try {
        const { blob } = await exportFrameLocked({
          width: cw, height: ch, fps: 30,
          tracks: repeated, crossfade: crossfadeSec, fallbackDuration,
          videoBitrate: BITRATE[resolution] ?? 30_000_000,
          shouldAbort: () => exportAbortRef.current,
          onProgress: (frac) => setExportProg(Math.min(100, Math.round(frac * 100))),
          drawFrame: async (ctx, { elapsed, playhead, bands, mixer, totalDuration }) => {
            const at = getBgAt(mixer, playhead);
            const bg = {
              prog: at.prog,
              prev: at.prev ? await layersFor(at.prev) : null,
              cur: await layersFor(at.cur),
            };
            await closeDecodersBefore((at.prev || at.cur)?.index ?? 0);
            drawExportFrame(ctx, cw, ch, elapsed, playhead, bands, mixer, totalDuration * 1000, bg);
            // Mirror progress onto the visible canvas, throttled — this loop
            // isn't real-time bound so it can run far faster than 30fps.
            if (visCtx && elapsed - lastPreviewUpdate > 200) {
              lastPreviewUpdate = elapsed;
              visCtx.drawImage(ctx.canvas, 0, 0);
            }
          },
        });
        blobOut = blob;
      } finally {
        for (const dec of decoders.values()) await dec.dispose();
        decoders.clear();
      }
      const blob = blobOut;

      const fname = `${(songTitle || "storybook").replace(/\s+/g, "-")}.webm`;
      downloadBlobRef.current = { blob, name: fname };
      triggerDownload(blob, fname);
      const url = URL.createObjectURL(blob);
      setDownloadUrl(url); setDownloadName(fname);
    } catch (err) {
      // Never fail silently: without this the export just stops, the progress
      // bar disappears and no download popup ever shows — which reads as "the
      // button did nothing" rather than as an error the user can act on.
      if (err?.name !== "AbortError") {
        console.error("Export error:", err);
        setExportError(err?.message || String(err));
      }
    } finally {
      setExporting(false);
    }
  }, [loops, resolution, tracks, crossfadeSec, realCrossfade, songTitle, clipXfade, getBgAt, drawExportFrame, stopPreviewOnly]);

  // Legacy export — MediaRecorder + canvas.captureStream on a real-time
  // wall clock. Kept as a fallback for browsers without WebCodecs support
  // (e.g. Firefox, Safari). Can stutter under a heavy effect stack because
  // captureStream samples the canvas on a timer, not once drawing finishes.
  const handleExportLegacy = useCallback(async () => {
    setExporting(true); setExportProg(0); setExportError(""); stopPreviewOnly();
    let rec = null;
    try {
      const [cw, ch] = RES[resolution];
      const off = document.createElement("canvas");
      off.width = cw; off.height = ch;
      const octx = off.getContext("2d");
      const readyTracks = tracks.filter(t => t.buffer);
      const singleLen = readyTracks.length
        ? readyTracks.reduce((s, t) => s + t.buffer.duration, 0) - realCrossfade * (readyTracks.length - 1)
        : 60;
      const totalDur = singleLen * loops;
      const stream = off.captureStream(30);
      let analyser = null, sampleRate = 44100;
      let hasAudio = false, exportGain = null, mixer = null;

      if (readyTracks.length) {
        if (!audioCtxRef.current) audioCtxRef.current = new AudioContext();
        const actx = audioCtxRef.current;
        await actx.resume();
        sampleRate = actx.sampleRate;
        exportGain = actx.createGain(); exportGain.gain.value = 1;
        const dest = actx.createMediaStreamDestination();
        const repeated = [];
        for (let r = 0; r < loops; r++) repeated.push(...readyTracks);
        mixer = createMixer(actx, repeated, { crossfade: crossfadeSec, connectDestination: false, destinations: [exportGain] });
        mixerRef.current = mixer;
        analyser = mixer.analyser;
        exportGain.connect(dest);
        exportGain.connect(actx.destination);
        dest.stream.getAudioTracks().forEach(t => stream.addTrack(t));
        hasAudio = stream.getAudioTracks().length > 0;
      }

      const effectiveTotal = mixer ? mixer.totalDuration : totalDur;
      const mimeType = hasAudio ? "video/webm;codecs=vp9,opus" : "video/webm;codecs=vp9";
      rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: BITRATE[resolution] ?? 30_000_000 });
      const chunks = []; rec.ondataavailable = e => { if (e.data.size > 0) chunks.push(e.data) };
      const done = new Promise(r => { rec.onstop = r }); rec.start(100);

      const visCanvas = canvasRef.current;
      const visCtx = visCanvas ? visCanvas.getContext("2d") : null;
      if (visCanvas) { visCanvas.width = cw; visCanvas.height = ch; }
      const exportStartTime = Date.now();
      const totalMs = effectiveTotal * 1000;
      let lastProgUpdate = 0;

      await new Promise((resolveRender) => {
        const render = () => {
          const elapsed = Date.now() - exportStartTime;
          if (elapsed >= totalMs) {
            try { rec.stop(); } catch (e) { }
            if (sourceRef.current) { try { sourceRef.current.stop() } catch (e) { } sourceRef.current = null; }
            resolveRender(); return;
          }
          const bands = analyzeBands(analyser, sampleRate);
          let playhead = 0;
          if (mixer && audioCtxRef.current) playhead = audioCtxRef.current.currentTime - mixer.mixStart;
          // This path records in real time, so clip backgrounds come from the
          // same live <video> players the preview uses.
          const at = getBgAt(mixer, playhead);
          const bg = { prog: at.prog, prev: at.prev ? layersLive(at.prev) : null, cur: layersLive(at.cur) };
          drawExportFrame(octx, cw, ch, elapsed, playhead, bands, mixer, totalMs, bg);
          // Live audio fade (the shared draw fn only handles the visual fade).
          const remaining = totalMs - elapsed;
          if (exportGain && remaining < 15000) exportGain.gain.value = remaining / 15000;
          if (visCtx) visCtx.drawImage(off, 0, 0);
          if (elapsed - lastProgUpdate > 500) {
            lastProgUpdate = elapsed;
            setExportProg(Math.min(100, Math.round((elapsed / totalMs) * 100)));
          }
          exportTimerRef.current = requestAnimationFrame(render);
        };
        exportTimerRef.current = requestAnimationFrame(render);
      });

      await done;
      if (chunks.length === 0) { setExportError("ไม่มีข้อมูลวิดีโอถูกบันทึก (MediaRecorder ไม่คืนข้อมูล)"); return; }
      const blob = new Blob(chunks, { type: "video/webm" });
      const fname = `${(songTitle || "storybook").replace(/\s+/g, "-")}.webm`;
      downloadBlobRef.current = { blob, name: fname };
      triggerDownload(blob, fname);
      const url = URL.createObjectURL(blob);
      setDownloadUrl(url); setDownloadName(fname);
    } catch (err) {
      console.error("Export error:", err);
      setExportError(err?.message || String(err));
      if (rec && rec.state === "recording") try { rec.stop(); } catch (e) { }
      if (sourceRef.current) { try { sourceRef.current.stop() } catch (e) { } sourceRef.current = null; }
      if (mixerRef.current) { try { mixerRef.current.stop() } catch (e) { } mixerRef.current = null; }
    } finally {
      setExporting(false); exportTimerRef.current = null;
    }
  }, [loops, resolution, tracks, crossfadeSec, realCrossfade, songTitle, getBgAt, layersLive, drawExportFrame, stopPreviewOnly]);

  // Use frame-locked (WebCodecs) export when the browser supports it —
  // falls back to the real-time MediaRecorder path otherwise.
  const handleExport = useCallback(async () => {
    const [cw, ch] = RES[resolution];
    const supported = await isFrameLockedExportSupported(cw, ch);
    if (supported) await handleExportFrameLocked();
    else await handleExportLegacy();
  }, [resolution, handleExportFrameLocked, handleExportLegacy]);

  useEffect(() => () => stopAll(), [stopAll]);

  // Long exports stream to a scratch file on disk rather than into RAM; if one
  // was killed mid-render (aborted, tab closed) that file is orphaned. Clear
  // those out at startup, before this session creates one of its own.
  useEffect(() => { sweepExportScratch(); }, []);

  useEffect(() => () => releaseClipPlayers(), [releaseClipPlayers]);

  // Drop the player for any media list no longer held by a track (item removed
  // or reordered, track deleted), so its <video> elements let go of their
  // decoders instead of lingering for the session.
  useEffect(() => {
    const live = new Set(tracks.map(t => t.bgMedia).filter(Boolean));
    for (const [key, player] of [...clipPlayersRef.current]) {
      if (!live.has(key)) { player.dispose(); clipPlayersRef.current.delete(key); }
    }
  }, [tracks]);

  useEffect(() => {
    if (step === 2 && canvasRef.current) {
      const [cw, ch] = RES[resolution];
      canvasRef.current.width = cw; canvasRef.current.height = ch;
      const ctx = canvasRef.current.getContext("2d");
      ctx.fillStyle = "#000"; ctx.fillRect(0, 0, cw, ch);
    }
  }, [step, resolution]);

  const bandNames = ["Sub", "Bass", "Low", "Mid", "Hi", "Pres", "Air"];
  const bandKeys = ["subBass", "bass", "lowMid", "mid", "highMid", "presence", "brilliance"];
  const gold = (a = 1) => `rgba(212,175,55,${a})`;

  /* ═══ TEMPLATE (save / load every look-and-feel setting as a .json file) ═══
     Everything a user tunes in the panels goes in — titles layout, transitions,
     bokeh, spectrum (incl. fog), radial ring — plus the two logos embedded as
     PNG data URLs, so a template works on its own on another machine.
     Content stays out: songs, track names and background images/clips belong
     to a project, not a look. On load each value is type-checked against the
     current one and unknown keys are ignored, so older or newer template files
     still load whatever they share with this version. */
  const templateFields = {
    crossfadeSec: [crossfadeSec, setCrossfadeSec],
    bgTransition: [bgTransition, setBgTransition],
    clipXfade: [clipXfade, setClipXfade],
    titleMode: [titleMode, setTitleMode],
    songTitle2: [songTitle2, setSongTitle2],
    loops: [loops, setLoops],
    resolution: [resolution, setResolution],
    showTitle: [showTitle, setShowTitle],
    titlePos: [titlePos, setTitlePos],
    titleFontSize: [titleFontSize, setTitleFontSize],
    titleFontSize2: [titleFontSize2, setTitleFontSize2],
    bokehEnabled: [bokehEnabled, setBokehEnabled],
    bokehQuantity: [bokehQuantity, setBokehQuantity],
    bokehSizeRange: [bokehSizeRange, setBokehSizeRange],
    bokehShape: [bokehShape, setBokehShape],
    bokehOpacity: [bokehOpacity, setBokehOpacity],
    bokehDirection: [bokehDirection, setBokehDirection],
    bokehFogHeight: [bokehFogHeight, setBokehFogHeight],
    bokehRainContrast: [bokehRainContrast, setBokehRainContrast],
    spectrumEnabled: [spectrumEnabled, setSpectrumEnabled],
    spectrumStyle: [spectrumStyle, setSpectrumStyle],
    spectrumColorMode: [spectrumColorMode, setSpectrumColorMode],
    spectrumColor: [spectrumColor, setSpectrumColor],
    spectrumHeight: [spectrumHeight, setSpectrumHeight],
    spectrumOpacity: [spectrumOpacity, setSpectrumOpacity],
    spectrumYOffset: [spectrumYOffset, setSpectrumYOffset],
    fogAutoShadow: [fogAutoShadow, setFogAutoShadow],
    fogShadow: [fogShadow, setFogShadow],
    fogDark: [fogDark, setFogDark],
    fogGlow: [fogGlow, setFogGlow],
    fogClarity: [fogClarity, setFogClarity],
    fogSoft: [fogSoft, setFogSoft],
    fogDrift: [fogDrift, setFogDrift],
    radialEnabled: [radialEnabled, setRadialEnabled],
    radialCX: [radialCX, setRadialCX],
    radialCY: [radialCY, setRadialCY],
    radialRadius: [radialRadius, setRadialRadius],
    radialGapDeg: [radialGapDeg, setRadialGapDeg],
    radialTicks: [radialTicks, setRadialTicks],
    radialJitter: [radialJitter, setRadialJitter],
    radialTickLength: [radialTickLength, setRadialTickLength],
    radialDust: [radialDust, setRadialDust],
    radialDustSpread: [radialDustSpread, setRadialDustSpread],
    radialDustThreshold: [radialDustThreshold, setRadialDustThreshold],
    radialBloom: [radialBloom, setRadialBloom],
    radialBloomGap: [radialBloomGap, setRadialBloomGap],
    radialBloomSpread: [radialBloomSpread, setRadialBloomSpread],
    radialBloomSize: [radialBloomSize, setRadialBloomSize],
    radialBloomRings: [radialBloomRings, setRadialBloomRings],
    radialColor: [radialColor, setRadialColor],
    radialColorMode: [radialColorMode, setRadialColorMode],
    radialOpacity: [radialOpacity, setRadialOpacity],
    radialThreshold: [radialThreshold, setRadialThreshold],
    centerLogoSize: [centerLogoSize, setCenterLogoSize],
    centerLogoOpacity: [centerLogoOpacity, setCenterLogoOpacity],
  };
  const [templateMsg, setTemplateMsg] = useState("");
  const templateFileRef = useRef(null);

  const imageToDataURL = (img) => {
    if (!img) return null;
    const c = document.createElement("canvas");
    c.width = img.naturalWidth || img.width; c.height = img.naturalHeight || img.height;
    c.getContext("2d").drawImage(img, 0, 0);
    return c.toDataURL("image/png");
  };
  const dataURLToImage = (url) => new Promise((resolve) => {
    if (typeof url !== "string" || !url.startsWith("data:image/")) return resolve(null);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });

  const saveTemplate = () => {
    const settings = {};
    for (const [k, [v]] of Object.entries(templateFields)) settings[k] = v;
    const data = {
      app: "storytailing", kind: "template", version: 1, savedAt: new Date().toISOString(),
      settings,
      logos: { endLogo: imageToDataURL(endLogo), centerLogo: imageToDataURL(centerLogo) },
    };
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    triggerDownload(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }), `storytailing-template-${stamp}.json`);
    setTemplateMsg("บันทึก template แล้ว");
  };

  const loadTemplate = async (file) => {
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (data?.app !== "storytailing" || data?.kind !== "template" || typeof data.settings !== "object") {
        throw new Error("ไฟล์นี้ไม่ใช่ template ของ Storytailing");
      }
      let applied = 0;
      for (const [k, v] of Object.entries(data.settings)) {
        const field = templateFields[k];
        if (!field || v === null || typeof v !== typeof field[0]) continue;
        if (typeof v === "number" && !Number.isFinite(v)) continue;
        field[1](v); applied++;
      }
      if (data.logos && "endLogo" in data.logos) setEndLogo(await dataURLToImage(data.logos.endLogo));
      if (data.logos && "centerLogo" in data.logos) setCenterLogo(await dataURLToImage(data.logos.centerLogo));
      setTemplateMsg(`โหลด template แล้ว (${applied} ค่า)`);
    } catch (err) {
      setTemplateMsg("โหลดไม่ได้ — " + (err instanceof SyntaxError ? "ไฟล์ไม่ใช่ JSON ที่ถูกต้อง" : err.message));
    }
  };

  // Radial presets set the look only — the ring's position stays put.
  const radialSetters = {
    radius: setRadialRadius, gapDeg: setRadialGapDeg, ticks: setRadialTicks, tickLength: setRadialTickLength,
    jitter: setRadialJitter, dust: setRadialDust, dustSpread: setRadialDustSpread, dustThreshold: setRadialDustThreshold, bloom: setRadialBloom, bloomGap: setRadialBloomGap,
    bloomSpread: setRadialBloomSpread, bloomRings: setRadialBloomRings, bloomSize: setRadialBloomSize,
    color: setRadialColor, colorMode: setRadialColorMode, opacity: setRadialOpacity, threshold: setRadialThreshold,
  };
  const radialNow = {
    radius: radialRadius, gapDeg: radialGapDeg, ticks: radialTicks, tickLength: radialTickLength,
    jitter: radialJitter, dust: radialDust, dustSpread: radialDustSpread, dustThreshold: radialDustThreshold, bloom: radialBloom, bloomGap: radialBloomGap,
    bloomSpread: radialBloomSpread, bloomRings: radialBloomRings, bloomSize: radialBloomSize,
    color: radialColor, colorMode: radialColorMode, opacity: radialOpacity, threshold: radialThreshold,
  };
  const applyRadialPreset = (preset) => {
    for (const [k, v] of Object.entries(preset.values)) radialSetters[k]?.(v);
  };
  const activeRadialPreset = RADIAL_PRESETS.find(p =>
    Object.entries(p.values).every(([k, v]) => typeof v === "number" ? Math.abs(radialNow[k] - v) < 1e-6 : radialNow[k] === v)
  )?.id;

  return (
    <div style={{ minHeight: "100vh", background: "#030201", color: "#F0EDE8", fontFamily: "'Cormorant Garamond','Sarabun',Georgia,serif", overflowY: "auto" }}>
      <link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,300;0,400;0,500;0,600;1,300&family=Sarabun:wght@200;300;400;600&display=swap" rel="stylesheet" />
      <div style={{ position: "relative", zIndex: 1, maxWidth: 1100, margin: "0 auto", padding: "36px 20px" }}>

        {/* HEADER */}
        <header style={{ textAlign: "center", marginBottom: 48 }}>
          <div style={{ fontSize: 16, letterSpacing: 10, textTransform: "uppercase", color: gold(0.4), marginBottom: 14, fontFamily: "'Sarabun'", fontWeight: 200 }}>◈ &nbsp; Storybook Creator &nbsp; ◈</div>
          <h1 style={{ fontSize: 38, fontWeight: 300, margin: 0, letterSpacing: 3, background: "linear-gradient(135deg,#D4AF37 0%,#F5E6A3 40%,#D4AF37 100%)", WebkitBackgroundClip: "text", WebkitTextFillColor: "transparent" }}>Storytailing</h1>
          <p style={{ fontSize: 17, fontWeight: 200, color: "#B0AAA2", marginTop: 10, fontFamily: "'Sarabun'" }}>เพิ่มเพลงและรูปภาพพื้นหลังสำหรับแต่ละบท — สร้างหนังสือนิทานมีเสียง</p>
        </header>

        {/* STEP INDICATOR */}
        <div style={{ display: "flex", justifyContent: "center", gap: 32, marginBottom: 44 }}>
          {[{ n: 1, l: "เพลงและรูปภาพ" }, { n: 2, l: "Preview & Export" }].map(st => (
            <div key={st.n} onClick={() => { if (st.n === 1 || tracks.length) setStep(st.n); }}
              style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer", opacity: step >= st.n ? 1 : 0.25, transition: "all 0.4s" }}>
              <div style={{ width: 28, height: 28, borderRadius: "50%", border: step === st.n ? "1px solid " + gold(0.6) : "1px solid #1E1C18", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 17, fontFamily: "'Sarabun'", background: step === st.n ? "rgba(212,175,55,0.06)" : "transparent", color: step === st.n ? gold(0.8) : "#4A4030" }}>{st.n}</div>
              <span style={{ fontSize: 16, fontFamily: "'Sarabun'", fontWeight: 300, color: step === st.n ? gold(0.7) : "#4A4030" }}>{st.l}</span>
            </div>
          ))}
        </div>

        {/* ═══ STEP 1: AUDIO & IMAGES ═══ */}
        {step === 1 && (
          <div style={{ maxWidth: 640, margin: "0 auto" }}>

            {/* Template: save / load all settings as a file */}
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 16, background: "rgba(8,6,4,0.6)", border: "1px solid #1A1814", borderRadius: 10, padding: "10px 14px" }}>
              <span style={{ fontSize: 13, color: gold(0.6), fontFamily: "'Sarabun'", fontWeight: 300, letterSpacing: 1, marginRight: 4 }}>Template</span>
              <button onClick={saveTemplate}
                style={{ background: "rgba(8,6,4,0.8)", border: "1px solid " + gold(0.3), color: gold(0.75), padding: "5px 14px", borderRadius: 6, fontSize: 13, fontFamily: "'Sarabun'", cursor: "pointer" }}>
                💾 บันทึก Template
              </button>
              <button onClick={() => templateFileRef.current?.click()}
                style={{ background: "rgba(8,6,4,0.8)", border: "1px solid #2A2520", color: "#C8C4BE", padding: "5px 14px", borderRadius: 6, fontSize: 13, fontFamily: "'Sarabun'", cursor: "pointer" }}>
                📂 โหลด Template
              </button>
              <input ref={templateFileRef} type="file" accept=".json,application/json" style={{ display: "none" }}
                onChange={e => { loadTemplate(e.target.files[0]); e.target.value = ""; }} />
              <span style={{ fontSize: 12, color: templateMsg.startsWith("โหลดไม่ได้") ? "#C8928C" : "#7A746C", fontFamily: "'Sarabun'", flex: 1, minWidth: 140 }}>
                {templateMsg || "เก็บค่าตั้งเอฟเฟกต์ ชื่อเพลง และโลโก้ไว้ใช้ซ้ำ (ไม่รวมเพลงและรูป/คลิปพื้นหลัง)"}
              </span>
            </div>

            {/* Audio drop zone */}
            <div
              onDragOver={e => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={e => { e.preventDefault(); setDragOver(false); handleFiles(e.dataTransfer.files); }}
              onClick={() => fileRef.current?.click()}
              style={{ border: dragOver ? "1px solid " + gold(0.6) : tracks.length ? "1px solid #1E1C18" : "1px dashed #1A1814", borderRadius: 12, padding: tracks.length ? "24px 22px" : "48px 28px", textAlign: "center", cursor: "pointer", background: dragOver ? "rgba(212,175,55,0.03)" : "rgba(8,6,4,0.7)", transition: "all 0.4s" }}>
              <input ref={fileRef} type="file" multiple accept=".mp3,.wav,.flac,.ogg,.aac,.m4a,.wma,.opus,audio/*" style={{ display: "none" }} onChange={e => { handleFiles(e.target.files); e.target.value = ""; }} />
              <div style={{ fontSize: 28, color: gold(0.6), marginBottom: 6 }}>♪</div>
              <div style={{ fontSize: 16, color: "#9A948C" }}>{tracks.length ? "+ เพิ่มเพลง (เลือกได้หลายไฟล์)" : "ลากไฟล์เพลงมาวางที่นี่ (เลือกได้หลายไฟล์)"}</div>
              <div style={{ fontSize: 14, color: "#7A746C", fontFamily: "'Sarabun'", marginTop: 6 }}>MP3 · WAV · FLAC · OGG · AAC {decoding ? " · กำลังโหลด..." : ""}</div>
            </div>

            {/* Track list */}
            {tracks.length > 0 && (
              <div style={{ marginTop: 16, background: "rgba(8,6,4,0.6)", border: "1px solid #1A1814", borderRadius: 10, padding: 12 }}>
                <div style={{ fontSize: 13, color: gold(0.5), fontFamily: "'Sarabun'", fontWeight: 300, marginBottom: 10, letterSpacing: 1, textTransform: "uppercase" }}>
                  Playlist ({tracks.length} tracks · ≈ {Math.floor(totalPlaylistDuration() / 60)}:{String(Math.floor(totalPlaylistDuration() % 60)).padStart(2, "0")})
                </div>
                {tracks.map((t, i) => (
                  <div key={i} style={{ padding: "14px 6px", borderBottom: i < tracks.length - 1 ? "1px solid #14120F" : "none" }}>
                    {/* Row 1: controls + name */}
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <div style={{ fontSize: 13, color: gold(0.5), width: 22, textAlign: "center", fontFamily: "'Sarabun'", flexShrink: 0 }}>{i + 1}</div>
                      <input
                        value={t.name}
                        onChange={e => updateTrackName(i, e.target.value)}
                        onClick={e => e.stopPropagation()}
                        style={{ flex: 1, minWidth: 0, background: "transparent", border: "none", borderBottom: "1px solid #1A1814", color: "#F0EDE8", fontSize: 15, fontFamily: "'Sarabun'", fontWeight: 400, outline: "none", padding: "2px 4px" }}
                        onFocus={e => { e.stopPropagation(); e.target.style.borderBottomColor = gold(0.4); }}
                        onBlur={e => e.target.style.borderBottomColor = "#1A1814"}
                      />
                      <button onClick={e => { e.stopPropagation(); moveTrack(i, -1); }} disabled={i === 0} style={{ background: "none", border: "none", color: i === 0 ? "#3A342A" : gold(0.6), cursor: i === 0 ? "default" : "pointer", fontSize: 14, padding: "2px 5px" }}>▲</button>
                      <button onClick={e => { e.stopPropagation(); moveTrack(i, 1); }} disabled={i === tracks.length - 1} style={{ background: "none", border: "none", color: i === tracks.length - 1 ? "#3A342A" : gold(0.6), cursor: i === tracks.length - 1 ? "default" : "pointer", fontSize: 14, padding: "2px 5px" }}>▼</button>
                      <button onClick={e => { e.stopPropagation(); removeTrack(i); }} style={{ background: "none", border: "none", color: "#8A5A5A", cursor: "pointer", fontSize: 14, padding: "2px 6px" }}>✕</button>
                    </div>

                    {/* Row 2: duration info */}
                    <div style={{ fontSize: 11, color: "#7A746C", fontFamily: "'Sarabun'", marginTop: 4, paddingLeft: 30 }}>
                      {Math.floor(t.buffer.duration / 60)}:{String(Math.floor(t.buffer.duration % 60)).padStart(2, "0")}
                      {" · "}{t.buffer.numberOfChannels}ch · {Math.round(t.buffer.sampleRate / 1000)}kHz
                      {t.bpm ? ` · ${t.bpm} BPM` : " · BPM …"}
                    </div>

                    {/* Row 3: background — one ordered list of images and/or
                        video clips. Clips only: they loop until the song ends.
                        Any image: the list plays once, filling the song, with
                        the images splitting the time the clips leave over. */}
                    {(() => {
                      const media = t.bgMedia || [];
                      const tl = buildMediaTimeline(media, clipXfade, t.buffer.duration);
                      const mmss = sec => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
                      const nImg = media.filter(m => m.kind === "image").length;
                      const nClip = media.length - nImg;
                      return (
                        <div style={{ marginTop: 10, paddingLeft: 30 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                            <button
                              onClick={e => {
                                e.stopPropagation();
                                const inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/*,video/*"; inp.multiple = true;
                                inp.onchange = ev => addTrackMedia(i, ev.target.files);
                                inp.click();
                              }}
                              disabled={clipBusy}
                              style={{ background: "rgba(8,6,4,0.8)", border: "1px solid " + (media.length ? gold(0.3) : "#1E1C18"), color: media.length ? gold(0.7) : "#9A948C", padding: "5px 14px", borderRadius: 6, fontSize: 13, fontFamily: "'Sarabun'", cursor: clipBusy ? "default" : "pointer", flexShrink: 0, opacity: clipBusy ? 0.5 : 1 }}>
                              {clipBusy ? "กำลังอ่านไฟล์…" : (media.length ? "🖼🎬 เพิ่มรูป/คลิปอีก" : "+ เพิ่มรูป/คลิปพื้นหลัง")}
                            </button>
                            {!media.length && (
                              <span style={{ fontSize: 12, color: "#5A5448", fontFamily: "'Sarabun'" }}>ไม่มีพื้นหลัง — จอดำ</span>
                            )}
                          </div>

                          {!!media.length && (
                            <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                              {media.map((m, mi) => (
                                <div key={m.url} style={{ display: "flex", alignItems: "center", gap: 8, background: "rgba(8,6,4,0.6)", border: "1px solid #14120F", borderRadius: 6, padding: 6 }}>
                                  <span style={{ fontSize: 11, color: gold(0.5), width: 16, textAlign: "center", flexShrink: 0 }}>{mi + 1}</span>
                                  {(m.kind === "image" ? m.url : m.poster)
                                    ? <img src={m.kind === "image" ? m.url : m.poster} alt="" style={{ height: 32, width: 56, objectFit: "cover", borderRadius: 3, flexShrink: 0 }} />
                                    : <div style={{ height: 32, width: 56, borderRadius: 3, background: "#14120F", flexShrink: 0 }} />}
                                  <div style={{ flex: 1, minWidth: 0 }}>
                                    <div style={{ fontSize: 12, color: "#C8C4BE", fontFamily: "'Sarabun'", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                      {m.kind === "image" ? "🖼 " : "🎬 "}{m.name}
                                    </div>
                                    <div style={{ fontSize: 10, color: "#6A6050", fontFamily: "'Sarabun'" }}>
                                      {m.kind === "image"
                                        ? `รูป · แสดง ≈ ${mmss(tl?.durs[mi] || 0)}`
                                        : `คลิป · ${mmss(m.duration)}`}
                                      {" · "}{m.width}×{m.height}
                                    </div>
                                  </div>
                                  <button onClick={e => { e.stopPropagation(); moveTrackMedia(i, mi, -1); }} disabled={mi === 0}
                                    style={{ background: "none", border: "none", color: mi === 0 ? "#3A342A" : gold(0.6), cursor: mi === 0 ? "default" : "pointer", fontSize: 12, padding: "2px 4px" }}>▲</button>
                                  <button onClick={e => { e.stopPropagation(); moveTrackMedia(i, mi, 1); }} disabled={mi === media.length - 1}
                                    style={{ background: "none", border: "none", color: mi === media.length - 1 ? "#3A342A" : gold(0.6), cursor: mi === media.length - 1 ? "default" : "pointer", fontSize: 12, padding: "2px 4px" }}>▼</button>
                                  <button onClick={e => { e.stopPropagation(); removeTrackMedia(i, mi); }}
                                    style={{ background: "none", border: "none", color: "#8A5A5A", cursor: "pointer", fontSize: 12, padding: "2px 5px" }}>✕</button>
                                </div>
                              ))}
                              <div style={{ fontSize: 11, color: tl?.overflow ? "#B8906A" : "#5A5448", fontFamily: "'Sarabun'" }}>
                                {!nImg
                                  ? (nClip === 1
                                    ? "คลิปนี้จะวนลูปไปจนจบเพลง (มี crossfade ตอนวนกลับ)"
                                    : `${nClip} คลิปเล่นต่อกันแล้ววนลูปไปจนจบเพลง`)
                                  : !nClip
                                    ? (nImg === 1 ? "รูปนี้แสดงตลอดทั้งเพลง" : `${nImg} รูปแบ่งเวลาเท่ากัน รูปละ ≈ ${mmss(tl?.imageDur || 0)}`)
                                    : `แสดงตามลำดับครั้งเดียว — คลิปเล่นเต็มความยาว รูปแบ่งเวลาที่เหลือ รูปละ ≈ ${mmss(tl?.imageDur || 0)}`}
                                {tl?.overflow ? ` · ยาวรวมเกินเพลง (≈ ${mmss(tl.end)}) ส่วนที่เกินจะถูกตัดตอนเพลงจบ` : ""}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                ))}

                {clipError && (
                  <div style={{ marginTop: 10, background: "rgba(200,80,80,0.06)", border: "1px solid rgba(200,80,80,0.25)", borderRadius: 6, padding: "8px 12px", fontSize: 12, color: "#C8928C", fontFamily: "'Sarabun'", display: "flex", alignItems: "center", gap: 8 }}>
                    <span style={{ flex: 1 }}>เพิ่มไฟล์ไม่ได้ — {clipError}</span>
                    <button onClick={() => setClipError("")} style={{ background: "none", border: "none", color: "#8A5A5A", cursor: "pointer", fontSize: 12 }}>✕</button>
                  </div>
                )}

                {/* Media sequence crossfade — applies to every track's list */}
                {tracks.some(t => (t.bgMedia?.length || 0) > 1 || t.bgMedia?.some(m => m.kind === "clip")) && (
                  <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid #14120F" }}>
                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>
                      Crossfade ระหว่างรูป/คลิป ({clipXfade.toFixed(1)}s){clipXfade === 0 ? " · ตัดแข็ง" : ""}
                    </label>
                    <input type="range" min={0} max={5} step={0.5} value={clipXfade} onChange={e => setClipXfade(Number(e.target.value))} style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />
                    <div style={{ fontSize: 11, color: "#5A5448", fontFamily: "'Sarabun'", marginTop: 4 }}>
                      ถ้ารูป/คลิปสั้นกว่า crossfade × 2 ระบบจะลดค่าให้พอดีกับรายการที่สั้นที่สุดเอง
                    </div>
                  </div>
                )}

                {/* Crossfade */}
                {tracks.length > 1 && (
                  <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid #14120F" }}>
                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>
                      Crossfade ({crossfadeSec}s)
                      {realCrossfade < crossfadeSec - 0.01 && (
                        <span style={{ color: gold(0.6) }}> → ใช้ {realCrossfade.toFixed(1)}s (เพลงสั้นสุดรองรับได้เท่านี้)</span>
                      )}
                      {" · beat-match + EQ sweep"}
                    </label>
                    <input type="range" min={2} max={20} step={1} value={crossfadeSec} onChange={e => setCrossfadeSec(Number(e.target.value))} style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    {/* Background transition style */}
                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", margin: "14px 0 6px" }}>
                      การเปลี่ยนภาพพื้นหลัง (Transition)
                    </label>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(5,1fr)", gap: 4 }}>
                      {[
                        ["fade", "เฟด", "◐"],
                        ["fadeblack", "เฟดดำ", "◑"],
                        ["zoom", "ซูม", "⊕"],
                        ["slide", "เลื่อน", "⇄"],
                        ["cut", "ตัด", "▮"],
                      ].map(([val, label, icon]) => (
                        <button key={val} onClick={() => setBgTransition(val)} style={{
                          padding: "6px 4px", borderRadius: 6, fontSize: 12, fontFamily: "'Sarabun'", cursor: "pointer",
                          border: bgTransition === val ? "1px solid " + gold(0.5) : "1px solid #1E1C18",
                          background: bgTransition === val ? "rgba(212,175,55,0.08)" : "rgba(8,6,4,0.8)",
                          color: bgTransition === val ? gold(0.8) : "#5A5448", transition: "all 0.2s",
                          display: "flex", alignItems: "center", gap: 4, justifyContent: "center",
                        }}>
                          <span style={{ fontSize: 13 }}>{icon}</span> {label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Title settings */}
            <div style={{ marginTop: 24 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div onClick={() => setShowTitle(!showTitle)} style={{ width: 18, height: 18, borderRadius: 3, border: "1px solid " + (showTitle ? gold(0.5) : "#1E1C18"), display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", background: showTitle ? "rgba(212,175,55,0.1)" : "transparent", fontSize: 13, color: gold(0.7) }}>{showTitle ? "✓" : ""}</div>
                  <span style={{ fontSize: 14, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200 }}>แสดงชื่อเพลงบนวิดีโอ</span>
                </div>
                {showTitle && (
                  <div style={{ display: "flex", gap: 4 }}>
                    {[["dynamic", "Dynamic"], ["fixed", "Fixed"]].map(([mode, label]) => (
                      <button key={mode} onClick={() => setTitleMode(mode)} style={{ padding: "5px 14px", borderRadius: 6, fontSize: 13, fontFamily: "'Sarabun'", cursor: "pointer", border: titleMode === mode ? "1px solid " + gold(0.5) : "1px solid #1E1C18", background: titleMode === mode ? "rgba(212,175,55,0.08)" : "rgba(8,6,4,0.8)", color: titleMode === mode ? gold(0.8) : "#5A5448", transition: "all 0.2s" }}>{label}</button>
                    ))}
                  </div>
                )}
              </div>

              {showTitle && titleMode === "dynamic" && (
                <div style={{ background: "rgba(212,175,55,0.03)", border: "1px solid #1A1814", borderRadius: 8, padding: "12px 14px", marginBottom: 12 }}>
                  <div style={{ fontSize: 13, color: gold(0.5), fontFamily: "'Sarabun'", fontWeight: 300, marginBottom: 6 }}>บรรทัดที่ 1 — ใช้ชื่อเพลงจาก playlist อัตโนมัติ</div>
                  <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>บรรทัดที่ 2 — ข้อความคงที่ (ไม่บังคับ)</label>
                  <input value={songTitle2} onChange={e => setSongTitle2(e.target.value)} placeholder="ศิลปิน / คำโปรย"
                    style={{ width: "100%", boxSizing: "border-box", background: "rgba(8,6,4,0.8)", border: "1px solid #1A1814", borderRadius: 8, padding: "10px 14px", color: "#F0EDE8", fontSize: 15, fontFamily: "'Sarabun'", outline: "none" }}
                    onFocus={e => e.target.style.borderColor = gold(0.3)} onBlur={e => e.target.style.borderColor = "#1A1814"} />
                </div>
              )}

              {showTitle && titleMode === "fixed" && (
                <div style={{ marginBottom: 12 }}>
                  <label style={{ fontSize: 14, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>บรรทัดที่ 1</label>
                  <input value={songTitle} onChange={e => setSongTitle(e.target.value)} placeholder="ชื่อเพลง"
                    style={{ width: "100%", boxSizing: "border-box", background: "rgba(8,6,4,0.8)", border: "1px solid #1A1814", borderRadius: 8, padding: "12px 16px", color: "#F0EDE8", fontSize: 17, fontFamily: "'Sarabun'", outline: "none" }}
                    onFocus={e => e.target.style.borderColor = gold(0.3)} onBlur={e => e.target.style.borderColor = "#1A1814"} />
                  <label style={{ fontSize: 14, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 12 }}>บรรทัดที่ 2 (ไม่บังคับ)</label>
                  <input value={songTitle2} onChange={e => setSongTitle2(e.target.value)} placeholder="ศิลปิน / คำโปรย"
                    style={{ width: "100%", boxSizing: "border-box", background: "rgba(8,6,4,0.8)", border: "1px solid #1A1814", borderRadius: 8, padding: "12px 16px", color: "#F0EDE8", fontSize: 17, fontFamily: "'Sarabun'", outline: "none" }}
                    onFocus={e => e.target.style.borderColor = gold(0.3)} onBlur={e => e.target.style.borderColor = "#1A1814"} />
                </div>
              )}

              {showTitle && (
                <div style={{ marginTop: 16, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20 }}>
                  <div>
                    <label style={{ fontSize: 14, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>ตำแหน่ง</label>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 3, width: 90 }}>
                      {[["top-left", "↖"], ["top-center", "↑"], ["top-right", "↗"], ["middle-left", "←"], ["middle-center", "•"], ["middle-right", "→"], ["bottom-left", "↙"], ["bottom-center", "↓"], ["bottom-right", "↘"]].map(([pos, icon]) => (
                        <div key={pos} onClick={() => setTitlePos(pos)} style={{ width: 28, height: 28, borderRadius: 4, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", fontSize: 13, transition: "all 0.2s", border: titlePos === pos ? "1px solid " + gold(0.5) : "1px solid #1A1814", background: titlePos === pos ? "rgba(212,175,55,0.1)" : "rgba(8,6,4,0.6)", color: titlePos === pos ? gold(0.8) : "#9A948C" }}>{icon}</div>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label style={{ fontSize: 14, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>ขนาดบรรทัด 1 ({titleFontSize}%)</label>
                    <input type="range" min={10} max={90} value={titleFontSize} onChange={e => setTitleFontSize(Number(e.target.value))} style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />
                    <label style={{ fontSize: 14, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>ขนาดบรรทัด 2 ({titleFontSize2}%)</label>
                    <input type="range" min={10} max={90} value={titleFontSize2} onChange={e => setTitleFontSize2(Number(e.target.value))} style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />
                  </div>
                </div>
              )}
            </div>

            {/* Loops + Resolution */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20, marginTop: 24 }}>
              <div>
                <label style={{ fontSize: 17, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>จำนวน Loop</label>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <button onClick={() => setLoops(Math.max(1, loops - 1))} style={{ width: 32, height: 32, borderRadius: 6, border: "1px solid #1E1C18", background: "rgba(8,6,4,0.8)", color: gold(0.6), fontSize: 16, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>−</button>
                  <span style={{ fontSize: 20, fontWeight: 300, color: gold(0.7), minWidth: 32, textAlign: "center" }}>{loops}</span>
                  <button onClick={() => setLoops(Math.min(99, loops + 1))} style={{ width: 32, height: 32, borderRadius: 6, border: "1px solid #1E1C18", background: "rgba(8,6,4,0.8)", color: gold(0.6), fontSize: 16, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>+</button>
                </div>
                {tracks.length > 0 && <div style={{ fontSize: 16, color: "#8A8478", fontFamily: "'Sarabun'", marginTop: 4 }}>≈ {Math.floor(totalPlaylistDuration() * loops / 60)} min</div>}
              </div>
              <div>
                <label style={{ fontSize: 17, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>Resolution</label>
                <div style={{ display: "flex", gap: 6 }}>
                  {["720p", "1080p", "1440p", "4K"].map(r => (
                    <button key={r} onClick={() => setResolution(r)} style={{ padding: "7px 14px", borderRadius: 6, fontSize: 16, fontFamily: "'Sarabun'", cursor: "pointer", border: resolution === r ? "1px solid " + gold(0.4) : "1px solid #1E1C18", background: resolution === r ? "rgba(212,175,55,0.06)" : "rgba(8,6,4,0.8)", color: resolution === r ? gold(0.7) : "#4A4030", transition: "all 0.3s" }}>{r}</button>
                  ))}
                </div>
              </div>
            </div>

            {/* End logo */}
            <div style={{ marginTop: 20 }}>
              <label style={{ fontSize: 14, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>End Credit Logo (ไม่บังคับ — แสดง 15 วินาทีสุดท้าย)</label>
              <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                <button onClick={() => { const inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/*"; inp.onchange = e => e.target.files[0] && handleLogoFile(e.target.files[0]); inp.click(); }}
                  style={{ background: "rgba(8,6,4,0.8)", border: "1px solid #1E1C18", color: "#9A948C", padding: "8px 20px", borderRadius: 6, fontSize: 14, fontFamily: "'Sarabun'", cursor: "pointer" }}>
                  {endLogo ? "เปลี่ยน Logo" : "เลือกไฟล์รูป"}
                </button>
                {endLogo && (
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <img src={endLogo.src} alt="logo" style={{ height: 32, borderRadius: 4, border: "1px solid #1E1C18" }} />
                    <button onClick={() => setEndLogo(null)} style={{ background: "none", border: "none", color: "#6A6050", cursor: "pointer", fontSize: 13 }}>✕</button>
                  </div>
                )}
              </div>
            </div>

            {/* Bokeh Sparkle Settings */}
            <div style={{ marginTop: 24, background: "rgba(8,6,4,0.6)", border: "1px solid #1A1814", borderRadius: 10, padding: "16px 18px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div onClick={() => setBokehEnabled(!bokehEnabled)} style={{ width: 18, height: 18, borderRadius: 3, border: "1px solid " + (bokehEnabled ? gold(0.5) : "#1E1C18"), display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", background: bokehEnabled ? "rgba(212,175,55,0.1)" : "transparent", fontSize: 13, color: gold(0.7) }}>{bokehEnabled ? "✓" : ""}</div>
                  <span style={{ fontSize: 15, color: gold(0.6), fontFamily: "'Sarabun'", fontWeight: 300, letterSpacing: 1 }}>Bokeh Sparkle</span>
                </div>
                <span style={{ fontSize: 12, color: "#5A5448", fontFamily: "'Sarabun'", fontWeight: 200 }}>ละอองโบเก้ระยิบระยับ</span>
              </div>

              {bokehEnabled && (
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
                  {/* Shape selector */}
                  <div>
                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 8 }}>รูปทรง (Shape)</label>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: 4 }}>
                      {[
                        ["circle", "วงกลม", "●"],
                        ["golddust", "ผงทอง", "✨"],
                        ["awardsdust", "ฝุ่นระยิบ", "🎇"],
                        ["gem", "อัญมณี", "💎"],
                        ["hexagon", "หกเหลี่ยม", "⬡"],
                        ["snowflake", "เกล็ดหิมะ", "❄"],
                        ["raindrop", "หยดฝน", "💧"],
                        ["bubble", "ฟองอากาศ", "🫧"],
                      ].map(([val, label, icon]) => (
                        <button key={val} onClick={() => setBokehShape(val)} style={{
                          padding: "6px 8px", borderRadius: 6, fontSize: 12, fontFamily: "'Sarabun'", cursor: "pointer",
                          border: bokehShape === val ? "1px solid " + gold(0.5) : "1px solid #1E1C18",
                          background: bokehShape === val ? "rgba(212,175,55,0.08)" : "rgba(8,6,4,0.8)",
                          color: bokehShape === val ? gold(0.8) : "#5A5448", transition: "all 0.2s",
                          display: "flex", alignItems: "center", gap: 4, justifyContent: "center",
                        }}>
                          <span style={{ fontSize: 14 }}>{icon}</span> {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Quantity & Size sliders */}
                  <div>
                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>
                      ปริมาณ ({Math.round(bokehQuantity * 100)}%)
                    </label>
                    <input type="range" min={10} max={300} value={Math.round(bokehQuantity * 100)}
                      onChange={e => setBokehQuantity(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ขนาดสุ่ม ({Math.round(bokehSizeRange * 100)}%)
                    </label>
                    <input type="range" min={30} max={300} value={Math.round(bokehSizeRange * 100)}
                      onChange={e => setBokehSizeRange(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ความเข้ม ({Math.round(bokehOpacity * 100)}%)
                    </label>
                    <input type="range" min={5} max={300} value={Math.round(bokehOpacity * 100)}
                      onChange={e => setBokehOpacity(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>ทิศทาง</label>
                    <div style={{ display: "flex", gap: 4 }}>
                      {[
                        ["down", "↓ ตก"],
                        ["up", "↑ ลอย"],
                        ["still", "• นิ่ง"],
                        ["burst", "✺ พ่นออก"],
                      ].map(([val, label]) => (
                        <button key={val} onClick={() => setBokehDirection(val)} style={{
                          flex: 1, padding: "5px 6px", borderRadius: 6, fontSize: 12, fontFamily: "'Sarabun'", cursor: "pointer",
                          border: bokehDirection === val ? "1px solid " + gold(0.5) : "1px solid #1E1C18",
                          background: bokehDirection === val ? "rgba(212,175,55,0.08)" : "rgba(8,6,4,0.8)",
                          color: bokehDirection === val ? gold(0.8) : "#5A5448", transition: "all 0.2s",
                        }}>{label}</button>
                      ))}
                    </div>

                    {bokehShape === "raindrop" && (
                      <>
                        <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                          พื้นที่หมอกพื้น ({bokehFogHeight}%)
                        </label>
                        <input type="range" min={2} max={60} value={bokehFogHeight}
                          onChange={e => setBokehFogHeight(Number(e.target.value))}
                          style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                        <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                          คมชัดขอบหยด — เห็นชัดบนพื้นหลังสว่าง ({bokehRainContrast}%)
                        </label>
                        <input type="range" min={0} max={200} value={bokehRainContrast}
                          onChange={e => setBokehRainContrast(Number(e.target.value))}
                          style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Audio Equalizer Spectrum Settings */}
            <div style={{ marginTop: 16, background: "rgba(8,6,4,0.6)", border: "1px solid #1A1814", borderRadius: 10, padding: "16px 18px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div onClick={() => setSpectrumEnabled(!spectrumEnabled)} style={{ width: 18, height: 18, borderRadius: 3, border: "1px solid " + (spectrumEnabled ? gold(0.5) : "#1E1C18"), display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", background: spectrumEnabled ? "rgba(212,175,55,0.1)" : "transparent", fontSize: 13, color: gold(0.7) }}>{spectrumEnabled ? "✓" : ""}</div>
                  <span style={{ fontSize: 15, color: gold(0.6), fontFamily: "'Sarabun'", fontWeight: 300, letterSpacing: 1 }}>Audio Equalizer Spectrum</span>
                </div>
                <span style={{ fontSize: 12, color: "#5A5448", fontFamily: "'Sarabun'", fontWeight: 200 }}>สเปกตรัมเสียงด้านล่าง</span>
              </div>

              {spectrumEnabled && (
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
                  {/* Style selector */}
                  <div>
                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 8 }}>รูปแบบ (Style)</label>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: 4 }}>
                      {[
                        ["bars", "แท่ง", "▮"],
                        ["mirror", "แท่งสะท้อน", "◫"],
                        ["ribbon", "ริบบิ้นไหม", "≋"],
                        ["ribbondust", "ริบบิ้น+ฝุ่น", "✧"],
                        ["veilscallop", "ม่านโค้ง", "◡"],
                        ["veilwave", "ม่านคลื่น", "⌒"],
                        ["wave", "คลื่น", "〰"],
                        ["dots", "จุด", "⣿"],
                        ["line", "เส้นคลื่น", "◠"],
                        ["fog", "หมอกควัน", "☁"],
                      ].map(([val, label, icon]) => (
                        <button key={val} onClick={() => setSpectrumStyle(val)} style={{
                          padding: "6px 8px", borderRadius: 6, fontSize: 12, fontFamily: "'Sarabun'", cursor: "pointer",
                          border: spectrumStyle === val ? "1px solid " + gold(0.5) : "1px solid #1E1C18",
                          background: spectrumStyle === val ? "rgba(212,175,55,0.08)" : "rgba(8,6,4,0.8)",
                          color: spectrumStyle === val ? gold(0.8) : "#5A5448", transition: "all 0.2s",
                          display: "flex", alignItems: "center", gap: 4, justifyContent: "center",
                        }}>
                          <span style={{ fontSize: 14 }}>{icon}</span> {label}
                        </button>
                      ))}
                    </div>

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 12 }}>โหมดสี</label>
                    <div style={{ display: "flex", gap: 4 }}>
                      {[
                        ["gradient", "เข้ม→จาง"],
                        ["colorful", "หลากสี"],
                      ].map(([val, label]) => (
                        <button key={val} onClick={() => setSpectrumColorMode(val)} style={{
                          flex: 1, padding: "5px 6px", borderRadius: 6, fontSize: 12, fontFamily: "'Sarabun'", cursor: "pointer",
                          border: spectrumColorMode === val ? "1px solid " + gold(0.5) : "1px solid #1E1C18",
                          background: spectrumColorMode === val ? "rgba(212,175,55,0.08)" : "rgba(8,6,4,0.8)",
                          color: spectrumColorMode === val ? gold(0.8) : "#5A5448", transition: "all 0.2s",
                        }}>{label}</button>
                      ))}
                    </div>
                  </div>

                  {/* Color + sliders */}
                  <div>
                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>
                      {spectrumStyle === "fog" ? "สีด้านโดนแสง" : "สี"} {spectrumColorMode === "colorful" ? "(ใช้เฉพาะโหมดเข้ม→จาง)" : ""}
                    </label>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <input type="color" value={spectrumColor} onChange={e => setSpectrumColor(e.target.value)}
                        disabled={spectrumColorMode === "colorful"}
                        style={{ width: 44, height: 28, borderRadius: 6, border: "1px solid #1E1C18", background: "transparent", cursor: spectrumColorMode === "colorful" ? "not-allowed" : "pointer", opacity: spectrumColorMode === "colorful" ? 0.4 : 1 }} />
                      <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                        {["#3fa9ff", "#37e0c8", "#ff4a9d", "#ffb03f", "#a97bff", "#4affa0"].map(c => (
                          <div key={c} onClick={() => { setSpectrumColorMode("gradient"); setSpectrumColor(c); }}
                            style={{ width: 18, height: 18, borderRadius: 4, background: c, cursor: "pointer", border: spectrumColor === c ? "2px solid #fff" : "1px solid #00000060" }} />
                        ))}
                      </div>
                    </div>

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 12 }}>
                      ความสูง ({Math.round(spectrumHeight * 100)}%)
                    </label>
                    <input type="range" min={1} max={40} value={Math.round(spectrumHeight * 100)}
                      onChange={e => setSpectrumHeight(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ยกขึ้น (แกน Y) ({Math.round(spectrumYOffset * 100)}%)
                    </label>
                    <input type="range" min={0} max={85} value={Math.round(spectrumYOffset * 100)}
                      onChange={e => setSpectrumYOffset(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ความเข้ม ({Math.round(spectrumOpacity * 100)}%)
                    </label>
                    <input type="range" min={20} max={100} value={Math.round(spectrumOpacity * 100)}
                      onChange={e => setSpectrumOpacity(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />
                  </div>

                  {/* Fog-only controls: light passes through the haze, so thick
                      cores shade toward the shadow colour and thin edges glow */}
                  {spectrumStyle === "fog" && (
                    <div style={{ gridColumn: "1 / -1", display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 16px", paddingTop: 12, borderTop: "1px solid #14120F" }}>
                      <div>
                        <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>สีเงา (ส่วนที่หมอกหนา)</label>
                        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                          <input type="color" value={fogAutoShadow ? autoFogShadow(spectrumColor) : fogShadow}
                            onChange={e => { setFogAutoShadow(false); setFogShadow(e.target.value); }}
                            style={{ width: 44, height: 28, borderRadius: 6, border: "1px solid #1E1C18", background: "transparent", cursor: "pointer" }} />
                          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "#9A948C", fontFamily: "'Sarabun'", cursor: "pointer" }}>
                            <input type="checkbox" checked={fogAutoShadow} onChange={e => { if (!e.target.checked) setFogShadow(autoFogShadow(spectrumColor)); setFogAutoShadow(e.target.checked); }} style={{ accentColor: "#D4AF37" }} />
                            อัตโนมัติจากสีหลัก
                          </label>
                        </div>

                        <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>หนาแล้วมืด ({fogDark.toFixed(2)})</label>
                        <input type="range" min={20} max={200} value={Math.round(fogDark * 100)}
                          onChange={e => setFogDark(Number(e.target.value) / 100)} style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                        <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>ขอบเรืองแสง ({Math.round(fogGlow * 100)}%)</label>
                        <input type="range" min={0} max={100} value={Math.round(fogGlow * 100)}
                          onChange={e => setFogGlow(Number(e.target.value) / 100)} style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />
                      </div>
                      <div>
                        <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>ความโปร่ง ({Math.round(fogClarity * 100)}%)</label>
                        <input type="range" min={0} max={100} value={Math.round(fogClarity * 100)}
                          onChange={e => setFogClarity(Number(e.target.value) / 100)} style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                        <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>ความนุ่ม ({fogSoft})</label>
                        <input type="range" min={0} max={8} value={fogSoft}
                          onChange={e => setFogSoft(Number(e.target.value))} style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                        <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>ความเร็วลอย ({fogDrift.toFixed(1)})</label>
                        <input type="range" min={2} max={20} value={Math.round(fogDrift * 10)}
                          onChange={e => setFogDrift(Number(e.target.value) / 10)} style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Radial Spectrum + Centre Logo */}
            <div style={{ marginTop: 16, background: "rgba(8,6,4,0.6)", border: "1px solid #1A1814", borderRadius: 10, padding: "16px 18px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <div onClick={() => setRadialEnabled(!radialEnabled)} style={{ width: 18, height: 18, borderRadius: 3, border: "1px solid " + (radialEnabled ? gold(0.5) : "#1E1C18"), display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", background: radialEnabled ? "rgba(212,175,55,0.1)" : "transparent", fontSize: 13, color: gold(0.7) }}>{radialEnabled ? "✓" : ""}</div>
                  <span style={{ fontSize: 15, color: gold(0.6), fontFamily: "'Sarabun'", fontWeight: 300, letterSpacing: 1 }}>Radial Spectrum & Logo</span>
                </div>
                <span style={{ fontSize: 12, color: "#5A5448", fontFamily: "'Sarabun'", fontWeight: 200 }}>วงแหวนสั่นตามเบส + โลโก้กลางจอ</span>
              </div>

              {/* Centre logo — usable on its own, so it sits outside the enable gate */}
              <div style={{ marginBottom: radialEnabled ? 16 : 0, paddingBottom: radialEnabled ? 14 : 0, borderBottom: radialEnabled ? "1px solid #141210" : "none" }}>
                <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 8 }}>โลโก้กลางจอ (แสดงตลอดเพลง — ไม่บังคับ)</label>
                <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                  <button onClick={() => { const inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/*"; inp.onchange = e => { const f = e.target.files[0]; if (!f || !f.type.startsWith("image/")) return; const img = new Image(); img.onload = () => setCenterLogo(img); img.src = URL.createObjectURL(f); }; inp.click(); }}
                    style={{ background: "rgba(8,6,4,0.8)", border: "1px solid #1E1C18", color: "#9A948C", padding: "7px 16px", borderRadius: 6, fontSize: 13, fontFamily: "'Sarabun'", cursor: "pointer" }}>
                    {centerLogo ? "เปลี่ยนโลโก้" : "เลือกไฟล์รูป"}
                  </button>
                  {centerLogo && (
                    <>
                      <img src={centerLogo.src} alt="center logo" style={{ height: 30, borderRadius: 4, border: "1px solid #1E1C18" }} />
                      <button onClick={() => setCenterLogo(null)} style={{ background: "none", border: "none", color: "#6A6050", cursor: "pointer", fontSize: 13 }}>✕</button>
                    </>
                  )}
                </div>
                {centerLogo && (
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginTop: 10 }}>
                    <div>
                      <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>ขนาดโลโก้ ({Math.round(centerLogoSize * 100)}%)</label>
                      <input type="range" min={5} max={70} value={Math.round(centerLogoSize * 100)}
                        onChange={e => setCenterLogoSize(Number(e.target.value) / 100)}
                        style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />
                    </div>
                    <div>
                      <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>ความเข้มโลโก้ ({Math.round(centerLogoOpacity * 100)}%)</label>
                      <input type="range" min={10} max={100} value={Math.round(centerLogoOpacity * 100)}
                        onChange={e => setCenterLogoOpacity(Number(e.target.value) / 100)}
                        style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />
                    </div>
                  </div>
                )}
              </div>

              {radialEnabled && (
                <div style={{ marginBottom: 16 }}>
                  <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 8 }}>
                    Preset {activeRadialPreset ? "" : "· ปรับเองอยู่"}
                  </label>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(140px,1fr))", gap: 6 }}>
                    {RADIAL_PRESETS.map(p => {
                      const on = activeRadialPreset === p.id;
                      return (
                        <button key={p.id} onClick={() => applyRadialPreset(p)} title={p.note} style={{
                          padding: "7px 10px", borderRadius: 6, cursor: "pointer", textAlign: "left",
                          border: on ? "1px solid " + gold(0.5) : "1px solid #1E1C18",
                          background: on ? "rgba(212,175,55,0.08)" : "rgba(8,6,4,0.8)", transition: "all 0.2s",
                        }}>
                          <div style={{ fontSize: 13, fontFamily: "'Sarabun'", color: on ? gold(0.85) : "#C8C4BE" }}>{p.icon} {p.name}</div>
                          <div style={{ fontSize: 10, fontFamily: "'Sarabun'", color: on ? gold(0.55) : "#6A6050", marginTop: 2 }}>{p.en} · {p.note}</div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {radialEnabled && (
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
                  <div>
                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>
                      ตำแหน่งแนวนอน X ({Math.round(radialCX * 100)}%)
                    </label>
                    <input type="range" min={0} max={100} value={Math.round(radialCX * 100)}
                      onChange={e => setRadialCX(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ตำแหน่งแนวตั้ง Y ({Math.round(radialCY * 100)}%)
                    </label>
                    <input type="range" min={0} max={100} value={Math.round(radialCY * 100)}
                      onChange={e => setRadialCY(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      รัศมีวง ({Math.round(radialRadius * 100)}%)
                    </label>
                    <input type="range" min={5} max={60} value={Math.round(radialRadius * 100)}
                      onChange={e => setRadialRadius(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ช่องเปิดด้านล่าง ({radialGapDeg}°)
                    </label>
                    <input type="range" min={0} max={200} value={radialGapDeg}
                      onChange={e => setRadialGapDeg(Number(e.target.value))}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />
                  </div>

                  <div>
                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6 }}>
                      จำนวนเส้น ({radialTicks}){radialTicks === 0 ? " · ซ่อนเส้น" : ""}
                    </label>
                    <input type="range" min={0} max={240} value={radialTicks}
                      onChange={e => setRadialTicks(Number(e.target.value))}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ความแรงสั่น ({Math.round(radialJitter * 100)}%)
                    </label>
                    <input type="range" min={0} max={250} value={Math.round(radialJitter * 100)}
                      onChange={e => setRadialJitter(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ความยาวเส้นรังสี ({Math.round(radialTickLength * 100)}%)
                    </label>
                    <input type="range" min={20} max={280} value={Math.round(radialTickLength * 100)}
                      onChange={e => setRadialTickLength(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ปริมาณฝุ่น ({Math.round(radialDust * 100)}%)
                    </label>
                    <input type="range" min={0} max={250} value={Math.round(radialDust * 100)}
                      onChange={e => setRadialDust(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ระยะฟุ้งของฝุ่น ({Math.round(radialDustSpread * 100)}%)
                    </label>
                    <input type="range" min={30} max={300} value={Math.round(radialDustSpread * 100)}
                      onChange={e => setRadialDustSpread(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      เกณฑ์เบสของฝุ่น ({radialDustThreshold}%){radialDustThreshold < radialThreshold ? " · ฝุ่นเกิดก่อนวง" : ""}
                    </label>
                    <input type="range" min={0} max={100} value={radialDustThreshold}
                      onChange={e => setRadialDustThreshold(Number(e.target.value))}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      แรงกระเพื่อม ({Math.round(radialBloom * 100)}%{radialBloom < 0.01 ? " — ปิด" : ""})
                    </label>
                    <input type="range" min={0} max={200} value={Math.round(radialBloom * 100)}
                      onChange={e => setRadialBloom(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ระยะห่างจากปลายเส้น ({Math.round(radialBloomGap * 100)}%)
                    </label>
                    <input type="range" min={0} max={40} value={Math.round(radialBloomGap * 100)}
                      onChange={e => setRadialBloomGap(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ระยะแผ่ของคลื่น ({Math.round(radialBloomSpread * 100)}%)
                    </label>
                    <input type="range" min={20} max={250} value={Math.round(radialBloomSpread * 100)}
                      onChange={e => setRadialBloomSpread(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      จำนวนระลอกคลื่น ({radialBloomRings})
                    </label>
                    <input type="range" min={1} max={20} value={radialBloomRings}
                      onChange={e => setRadialBloomRings(Number(e.target.value))}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ขนาดวงกระเพื่อม ({Math.round(radialBloomSize * 100)}%)
                    </label>
                    <input type="range" min={40} max={220} value={Math.round(radialBloomSize * 100)}
                      onChange={e => setRadialBloomSize(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      ความเข้ม ({Math.round(radialOpacity * 100)}%)
                    </label>
                    <input type="range" min={10} max={100} value={Math.round(radialOpacity * 100)}
                      onChange={e => setRadialOpacity(Number(e.target.value) / 100)}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>
                      เกณฑ์เบส — โผล่เฉพาะตอนดังเกินปกติ ({radialThreshold}%)
                    </label>
                    <input type="range" min={0} max={100} value={radialThreshold}
                      onChange={e => setRadialThreshold(Number(e.target.value))}
                      style={{ width: "100%", accentColor: "#D4AF37", cursor: "pointer" }} />

                    <label style={{ fontSize: 13, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, display: "block", marginBottom: 6, marginTop: 10 }}>สี</label>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <input type="color" value={radialColor} onChange={e => { setRadialColorMode("gradient"); setRadialColor(e.target.value); }}
                        style={{ width: 40, height: 26, borderRadius: 6, border: "1px solid #1E1C18", background: "transparent", cursor: "pointer", opacity: radialColorMode === "colorful" ? 0.4 : 1 }} />
                      {["#ffffff", "#ffd98a", "#3fa9ff", "#37e0c8", "#ff4a9d"].map(c => (
                        <div key={c} onClick={() => { setRadialColorMode("gradient"); setRadialColor(c); }}
                          style={{ width: 18, height: 18, borderRadius: 4, background: c, cursor: "pointer", border: radialColorMode === "gradient" && radialColor === c ? "2px solid #fff" : "1px solid #00000060" }} />
                      ))}
                      <button onClick={() => setRadialColorMode(radialColorMode === "colorful" ? "gradient" : "colorful")} style={{
                        padding: "4px 10px", borderRadius: 6, fontSize: 12, fontFamily: "'Sarabun'", cursor: "pointer",
                        border: radialColorMode === "colorful" ? "1px solid " + gold(0.5) : "1px solid #1E1C18",
                        background: radialColorMode === "colorful" ? "rgba(212,175,55,0.08)" : "rgba(8,6,4,0.8)",
                        color: radialColorMode === "colorful" ? gold(0.8) : "#5A5448",
                      }}>หลากสี</button>
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 36 }}>
              <Btn primary disabled={!tracks.length} onClick={() => tracks.length && setStep(2)}>Preview & Export →</Btn>
            </div>
          </div>
        )}

        {/* ═══ STEP 2: PREVIEW & EXPORT ═══ */}
        {step === 2 && (
          <div>
            <div style={{ textAlign: "center", marginBottom: 20 }}>
              <span style={{ fontSize: 17, color: gold(0.7), fontFamily: "'Sarabun'", fontWeight: 300 }}>📖 {tracks.length} บท</span>
              {songTitle && <span style={{ fontSize: 17, color: "#8A8478", fontFamily: "'Sarabun'", fontWeight: 200 }}> · {songTitle}</span>}
              <span style={{ fontSize: 16, color: "#7A746C", fontFamily: "'Sarabun'", fontWeight: 200 }}> · {loops}× · {resolution}</span>
            </div>

            <div style={{ position: "relative", border: "1px solid #0E0D0B", borderRadius: 10, overflow: "hidden", background: "#000", maxWidth: 880, margin: "0 auto" }}>
              <canvas ref={canvasRef} style={{ width: "100%", height: "auto", display: "block" }} />
              {!playing && !exporting && (
                <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.5)", backdropFilter: "blur(2px)" }}>
                  <div onClick={startPreview} style={{ width: 64, height: 64, borderRadius: "50%", border: "1px solid " + gold(0.3), display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", background: "rgba(212,175,55,0.05)", transition: "all 0.3s" }}
                    onMouseEnter={e => { e.currentTarget.style.background = "rgba(212,175,55,0.12)"; e.currentTarget.style.borderColor = gold(0.6); }}
                    onMouseLeave={e => { e.currentTarget.style.background = "rgba(212,175,55,0.05)"; e.currentTarget.style.borderColor = gold(0.3); }}>
                    <span style={{ fontSize: 22, color: gold(0.7), marginLeft: 3 }}>▶</span>
                  </div>
                </div>
              )}
            </div>

            {playing && bandLevels && (
              <div style={{ maxWidth: 880, margin: "12px auto 0", display: "flex", justifyContent: "center", gap: 6, alignItems: "flex-end" }}>
                {bandKeys.map((key, i) => {
                  const val = bandLevels[key] || 0;
                  return (
                    <div key={key} style={{ textAlign: "center" }}>
                      <div style={{ width: 24, height: 50, background: "rgba(15,13,10,0.8)", borderRadius: 3, position: "relative", overflow: "hidden", border: "1px solid #0E0D0B" }}>
                        <div style={{ position: "absolute", bottom: 0, left: 0, right: 0, height: `${val * 100}%`, background: `linear-gradient(to top,${gold(0.8)},${gold(0.3)})`, borderRadius: 2, transition: "height 0.08s" }} />
                      </div>
                      <div style={{ fontSize: 8, color: "#8A8478", fontFamily: "'Sarabun'", marginTop: 3, fontWeight: 200 }}>{bandNames[i]}</div>
                    </div>
                  );
                })}
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "center", gap: 12, marginTop: 20, flexWrap: "wrap" }}>
              <Btn onClick={playing ? stopAll : startPreview} sx={{ color: playing ? "#C85050" : gold(0.7), borderColor: playing ? "rgba(200,80,80,0.2)" : "#1E1C18", background: playing ? "rgba(200,80,80,0.06)" : "transparent" }}>
                {playing ? "■  Stop" : "▶  Start Preview"}
              </Btn>
              <Btn primary disabled={exporting} onClick={handleExport}>{exporting ? `Exporting ${exportProg}%` : "⬇  Export WebM"}</Btn>
            </div>

            {exporting && (
              <div style={{ maxWidth: 380, margin: "16px auto 0" }}>
                <div style={{ background: "#080604", borderRadius: 6, overflow: "hidden", height: 3 }}>
                  <div style={{ height: "100%", width: `${exportProg}%`, background: "linear-gradient(90deg,#D4AF37,#F5E6A3)", transition: "width 0.3s", borderRadius: 6 }} />
                </div>
                <div style={{ textAlign: "center", fontSize: 16, color: "#9A948C", fontFamily: "'Sarabun'", fontWeight: 200, marginTop: 6 }}>
                  กำลังเรนเดอร์วิดีโอ — ระยะเวลาขึ้นอยู่กับความเร็วเครื่อง ไม่ใช่ real-time
                </div>
              </div>
            )}

            {!exporting && exportError && (
              <div style={{ maxWidth: 480, margin: "16px auto 0", background: "rgba(200,80,80,0.06)", border: "1px solid rgba(200,80,80,0.25)", borderRadius: 8, padding: "14px 18px" }}>
                <div style={{ fontSize: 14, color: "#E0928C", fontFamily: "'Sarabun'", marginBottom: 6 }}>Export ไม่สำเร็จ</div>
                <div style={{ fontSize: 13, color: "#B0AAA2", fontFamily: "'Sarabun'", fontWeight: 200, wordBreak: "break-word" }}>{exportError}</div>
                <div style={{ fontSize: 12, color: "#7A746C", fontFamily: "'Sarabun'", fontWeight: 200, marginTop: 8 }}>
                  ถ้าคลิปยาวมาก ลองลดความละเอียด หรือลดจำนวน loop แล้ว export ใหม่
                </div>
              </div>
            )}

            {/* YouTube chapters */}
            {youtubeChapters && (
              <div style={{ maxWidth: 520, margin: "28px auto 0", background: "rgba(8,6,4,0.8)", border: "1px solid #1E1C18", borderRadius: 8, padding: 16 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
                  <span style={{ fontSize: 14, color: gold(0.7), fontFamily: "'Sarabun'", letterSpacing: 0.5 }}>📑 YouTube Chapters</span>
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(youtubeChapters).then(() => {
                        setChaptersCopied(true);
                        setTimeout(() => setChaptersCopied(false), 2000);
                      });
                    }}
                    style={{
                      padding: "4px 14px", borderRadius: 6, fontSize: 12, fontFamily: "'Sarabun'", cursor: "pointer",
                      border: "1px solid " + gold(chaptersCopied ? 0.6 : 0.3),
                      background: chaptersCopied ? "rgba(212,175,55,0.15)" : "transparent",
                      color: gold(0.8), transition: "all 0.2s",
                    }}>
                    {chaptersCopied ? "✓ คัดลอกแล้ว" : "⧉ คัดลอก"}
                  </button>
                </div>
                <pre style={{ margin: 0, fontSize: 13, lineHeight: 1.7, color: "#C8C4BE", fontFamily: "'Sarabun',monospace", whiteSpace: "pre-wrap", userSelect: "all" }}>
                  {youtubeChapters}
                </pre>
                <div style={{ fontSize: 11, color: "#5A5448", fontFamily: "'Sarabun'", marginTop: 8 }}>
                  วางใน description ของ YouTube เพื่อสร้าง chapter อัตโนมัติ
                </div>
              </div>
            )}

            <div style={{ textAlign: "center", marginTop: 24 }}>
              <Btn onClick={() => { stopAll(); setStep(1); }}>← ย้อนกลับ</Btn>
            </div>
          </div>
        )}

        {/* ═══ DOWNLOAD POPUP ═══ */}
        {downloadUrl && (
          <div style={{ position: "fixed", inset: 0, zIndex: 100, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.75)", backdropFilter: "blur(8px)" }}>
            <div style={{ background: "#0C0A08", border: "1px solid #1E1C18", borderRadius: 14, padding: "36px 40px", maxWidth: 420, width: "90%", textAlign: "center" }}>
              <div style={{ fontSize: 36, marginBottom: 16 }}>✓</div>
              <div style={{ fontSize: 18, fontWeight: 400, color: "#F0EDE8", marginBottom: 6 }}>Export สำเร็จ</div>
              <div style={{ fontSize: 14, color: "#8A8478", fontFamily: "'Sarabun'", fontWeight: 200, marginBottom: 24 }}>{downloadName}</div>
              <div style={{ display: "flex", gap: 12, justifyContent: "center", flexWrap: "wrap" }}>
                <button onClick={() => {
                  const d = downloadBlobRef.current; if (!d) return;
                  const url = URL.createObjectURL(d.blob);
                  const link = document.createElement("a"); link.href = url; link.download = d.name;
                  link.style.display = "none"; document.body.appendChild(link); link.click(); document.body.removeChild(link);
                  setTimeout(() => URL.revokeObjectURL(url), 30000);
                }} style={{ background: "linear-gradient(135deg,#D4AF37,#B8973A)", border: "none", color: "#080604", padding: "12px 36px", borderRadius: 8, fontSize: 14, fontFamily: "'Sarabun'", fontWeight: 600, cursor: "pointer" }}>
                  ⬇  ดาวน์โหลด WebM
                </button>
                <button onClick={() => { URL.revokeObjectURL(downloadUrl); setDownloadUrl(null); setDownloadName(""); downloadBlobRef.current = null; }}
                  style={{ background: "transparent", border: "1px solid #2A2520", color: "#B0AAA2", padding: "12px 28px", borderRadius: 8, fontSize: 14, fontFamily: "'Sarabun'", cursor: "pointer" }}>
                  ปิด
                </button>
              </div>
            </div>
          </div>
        )}

      </div>
    </div>
  );
}
