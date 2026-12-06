/* ═══════════════════════════════════════════════════════════
   RADIAL SPECTRUM PRESETS
   ───────────────────────────────────────────────────────────
   Curated looks for the radial ring. Every preset is a closed ring
   (gapDeg 0) and leaves the ring's position (cx/cy) alone, so picking one
   never moves the ring off a centre logo the user has already placed.

   Each preset only sets values the panel's sliders can reach, so after
   picking one the user can keep fine-tuning from there.

   Field meanings (see radialSpectrum.js):
     radius      ring size, fraction of the short side
     ticks       rays per ring (0 = rays hidden, ripple only)
     tickLength  ray length multiplier
     jitter      sand-like per-ray grain
     dust        motes blown off on kicks
     dustSpread  how far the motes fly (speed and lifetime)
     dustThreshold bass bar for dust alone (0-100), usually below the ring's
     bloom       ripple strength
     bloomGap    where the ripple starts, out from the ray tips
     bloomSpread how far the ripple field reaches
     bloomRings  wavefronts across the field
     bloomSize   overall ripple scale
     threshold   how hard a bass hit must be before the ring shows (0-100)
   ═══════════════════════════════════════════════════════════ */

export const RADIAL_PRESETS = [
  {
    id: "waterdrop", name: "หยดน้ำ", en: "Water Drop", icon: "💧",
    note: "ระลอกน้ำแผ่วงกว้าง เส้นบางเบา",
    values: {
      radius: 0.15, gapDeg: 0, ticks: 72, tickLength: 0.45, jitter: 0.15, dust: 0.25, dustSpread: 0.8, dustThreshold: 35,
      bloom: 1.6, bloomGap: 0.02, bloomSpread: 2.1, bloomRings: 7, bloomSize: 1.3,
      color: "#d6ecff", colorMode: "gradient", opacity: 0.85, threshold: 30,
    },
  },
  {
    id: "basswave", name: "คลื่นเบส", en: "Bass Wave", icon: "🌊",
    note: "เส้นยาวพุ่งตามเบส คลื่นแรงชัด",
    values: {
      radius: 0.21, gapDeg: 0, ticks: 160, tickLength: 1.7, jitter: 0.55, dust: 0.6, dustSpread: 1.3, dustThreshold: 30,
      bloom: 1.3, bloomGap: 0.08, bloomSpread: 1.5, bloomRings: 4, bloomSize: 1.15,
      color: "#8fd6ff", colorMode: "gradient", opacity: 1, threshold: 45,
    },
  },
  {
    id: "silkhalo", name: "วงแหวนไหม", en: "Silk Halo", icon: "◯",
    note: "เส้นละเอียดสีแชมเปญ เรียบหรู",
    values: {
      radius: 0.2, gapDeg: 0, ticks: 230, tickLength: 0.7, jitter: 0.25, dust: 0.35, dustSpread: 1.0, dustThreshold: 30,
      bloom: 0.5, bloomGap: 0.12, bloomSpread: 1.0, bloomRings: 3, bloomSize: 1.0,
      color: "#f2e3bf", colorMode: "gradient", opacity: 0.9, threshold: 40,
    },
  },
  {
    id: "moonripple", name: "ระลอกจันทร์", en: "Moon Ripple", icon: "🌕",
    note: "ไม่มีเส้น เหลือแต่ระลอกนุ่ม ๆ",
    values: {
      radius: 0.16, gapDeg: 0, ticks: 0, tickLength: 1.0, jitter: 0.2, dust: 0.3, dustSpread: 0.7, dustThreshold: 40,
      bloom: 1.6, bloomGap: 0, bloomSpread: 1.8, bloomRings: 10, bloomSize: 1.2,
      color: "#e9eefc", colorMode: "gradient", opacity: 0.8, threshold: 25,
    },
  },
  {
    id: "sandpulse", name: "ทรายสั่น", en: "Sand Pulse", icon: "✦",
    note: "เม็ดทรายสั่นบนลำโพง ฝุ่นกระจายทุกจังหวะ",
    values: {
      radius: 0.2, gapDeg: 0, ticks: 140, tickLength: 1.0, jitter: 1.9, dust: 2.1, dustSpread: 1.7, dustThreshold: 18,
      bloom: 0.6, bloomGap: 0.15, bloomSpread: 1.0, bloomRings: 5, bloomSize: 1.0,
      color: "#ffdcaa", colorMode: "gradient", opacity: 1, threshold: 55,
    },
  },
  {
    id: "aurora", name: "ออโรร่า", en: "Aurora", icon: "🌈",
    note: "ไล่สีรอบวง ระลอกพลิ้ว",
    values: {
      radius: 0.21, gapDeg: 0, ticks: 180, tickLength: 1.3, jitter: 0.45, dust: 0.8, dustSpread: 1.4, dustThreshold: 25,
      bloom: 0.95, bloomGap: 0.06, bloomSpread: 1.7, bloomRings: 6, bloomSize: 1.2,
      color: "#ffffff", colorMode: "colorful", opacity: 0.85, threshold: 40,
    },
  },
  {
    id: "deepsub", name: "ซับลึก", en: "Deep Sub", icon: "◉",
    note: "หนัก ๆ เฉพาะจังหวะเบสใหญ่ ระลอกกว้าง",
    values: {
      radius: 0.24, gapDeg: 0, ticks: 96, tickLength: 2.4, jitter: 0.9, dust: 1.2, dustSpread: 2.0, dustThreshold: 45,
      bloom: 1.8, bloomGap: 0.2, bloomSpread: 2.2, bloomRings: 2, bloomSize: 1.6,
      color: "#f0c27a", colorMode: "gradient", opacity: 1, threshold: 62,
    },
  },
];
