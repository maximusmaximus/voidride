// Live VØIDRIDE stacked, width-justified, bottom-anchored album cover previewer.
// Enforces S_bottom === S_between (equal gap between lines and bottom canvas edge).

export const UNICODE_MAP = {
  A: "\u0394", B: "\u0e3f", C: "\u03fe", D: "\u0110", E: "\u0246", F: "\u20a3",
  G: "\u01e4", H: "\u2c67", I: "\u0142", K: "\u049e", L: "\u2c60", M: "\u04cd",
  N: "\u20a6", O: "\u00d8", P: "\u01a4", Q: "\u024b", R: "\u01a6", S: "\u20a4",
  T: "\u2020", U: "\u0244", V: "\u2c74", W: "\u20a9", X: "\u04fc", Y: "\u024e", Z: "\u007a",
};

export function stylizeTitle(input) {
  const always = new Set("OARDLWIBET");
  const sometimes = new Set("CNGHSFKMPUVXYQZ");
  const counts = {};
  let out = "";
  for (const ch of String(input || "").toUpperCase()) {
    if (always.has(ch) && UNICODE_MAP[ch]) out += UNICODE_MAP[ch];
    else if (sometimes.has(ch) && UNICODE_MAP[ch]) {
      counts[ch] = (counts[ch] || 0) + 1;
      out += counts[ch] % 2 === 1 ? UNICODE_MAP[ch] : ch;
    } else out += ch;
  }
  return out;
}

export function computeStackedLayout(words, width, height, targetRatio = 0.90) {
  const clean = (words || []).map((w) => String(w || "").trim()).filter(Boolean);
  if (clean.length === 0) return { lines: [], gap: 0 };
  const targetW = width * targetRatio;
  const maxFont = Math.min(200, Math.floor(height * 0.24));
  const rawSizes = clean.map((w) => Math.min(maxFont, Math.max(24, Math.floor((targetW / Math.max(1, w.length)) * 1.48))));
  const minSize = Math.min(...rawSizes);
  const capped = rawSizes.map((s) => Math.min(s, Math.floor(minSize * 1.75)));
  const heights = capped.map((s) => Math.round(s * 0.78));
  const avgH = heights.reduce((a, b) => a + b, 0) / heights.length;
  const gap = Math.round(avgH * 0.22);

  let bottom = height - gap;
  const lines = new Array(clean.length);
  for (let i = clean.length - 1; i >= 0; i--) {
    const h = heights[i];
    lines[i] = { text: clean[i], fontSize: capped[i], yBottom: bottom, yTop: bottom - h, height: h };
    bottom = bottom - h - gap;
  }
  return { lines, gap, marginX: (width - targetW) / 2, targetW };
}

export function renderCoverPreview(canvas, { phrase, brandName, mood, bgImage }) {
  if (!canvas) return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;

  ctx.clearRect(0, 0, W, H);
  const grad = ctx.createLinearGradient(0, 0, W, H);
  const palette =
    mood?.includes("doom") ? ["#12090a", "#260f12", "#ff3b30"] :
    mood?.includes("phonk") ? ["#080a16", "#131b2e", "#00ffe1"] :
    ["#070709", "#121720", "#00ffe1"];
  grad.addColorStop(0, palette[0]);
  grad.addColorStop(0.6, palette[1]);
  grad.addColorStop(1, "#050608");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  if (bgImage && bgImage.complete && bgImage.naturalWidth > 0) {
    ctx.save();
    ctx.globalAlpha = 0.65;
    ctx.drawImage(bgImage, 0, 0, W, H);
    ctx.restore();
    const shade = ctx.createLinearGradient(0, 0, 0, H);
    shade.addColorStop(0, "rgba(7,7,9,0.2)");
    shade.addColorStop(1, "rgba(7,7,9,0.82)");
    ctx.fillStyle = shade;
    ctx.fillRect(0, 0, W, H);
  } else {
    // Atmospheric moon + horizon fog
    ctx.save();
    ctx.fillStyle = "rgba(235, 240, 248, 0.92)";
    ctx.beginPath();
    ctx.arc(W * 0.7, H * 0.24, W * 0.12, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(0, 255, 225, 0.14)";
    ctx.beginPath();
    ctx.arc(W * 0.7, H * 0.24, W * 0.19, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Subtle sponsor credit ribbon at top
  const cleanBrand = String(brandName || "YOUR BRAND").trim().toUpperCase();
  ctx.save();
  ctx.font = `600 13px ui-monospace, monospace`;
  ctx.fillStyle = "rgba(243, 243, 239, 0.85)";
  ctx.textBaseline = "top";
  ctx.fillText(`made with partial support from: ${cleanBrand}`.slice(0, 58), W * 0.05, H * 0.045);
  ctx.restore();

  // Stacked, width-justified, bottom-anchored title
  const rawTitle = String(phrase || "VOIDRIDE NIGHT").trim().toUpperCase();
  const words = rawTitle.split(/\s+/).slice(0, 4);
  const styled = words.map((w) => stylizeTitle(w));
  const { lines, marginX, targetW } = computeStackedLayout(styled, W, H, 0.90);

  const fillGrad = ctx.createLinearGradient(0, H * 0.45, W, H);
  fillGrad.addColorStop(0, palette[2]);
  fillGrad.addColorStop(1, "#ff3b30");

  ctx.textBaseline = "alphabetic";
  for (const line of lines) {
    ctx.font = `900 ${line.fontSize}px "Segoe UI Black", "Arial Black", Impact, sans-serif`;
    const measured = ctx.measureText(line.text).width;
    const scaleX = measured > 0 ? Math.min(2.1, Math.max(0.5, targetW / measured)) : 1;

    ctx.save();
    ctx.translate(marginX, line.yBottom);
    ctx.scale(scaleX, 1);

    // Shadow
    ctx.lineWidth = Math.max(4, line.fontSize * 0.08);
    ctx.strokeStyle = "rgba(0,0,0,0.9)";
    ctx.strokeText(line.text, 2, 3);

    // Main fill (72% opacity crisp VØIDRIDE feel)
    ctx.globalAlpha = 0.78;
    ctx.fillStyle = fillGrad;
    ctx.fillText(line.text, 0, 0);

    // Crisp black outline
    ctx.globalAlpha = 0.92;
    ctx.lineWidth = Math.max(2, line.fontSize * 0.032);
    ctx.strokeStyle = "#000";
    ctx.strokeText(line.text, 0, 0);
    ctx.restore();
  }
}
