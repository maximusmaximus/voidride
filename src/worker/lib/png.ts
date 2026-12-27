// Pure-JS deterministic 1200x630 PNG encoder for Cloudflare Workers using CompressionStream('deflate').

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[i] = c >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u32be(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const t = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + data.length);
  out.set(u32be(data.length), 0);
  out.set(t, 4);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(t, 0);
  crcInput.set(data, 4);
  out.set(u32be(crc32(crcInput)), 8 + data.length);
  return out;
}

async function deflateBytes(raw: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  await writer.write(raw);
  await writer.close();
  const reader = cs.readable.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

type Rgb = [number, number, number];
interface CanvasBuf {
  width: number;
  height: number;
  data: Uint8Array;
}

function fillRect(buf: CanvasBuf, x: number, y: number, w: number, h: number, rgb: Rgb, alpha = 1): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(buf.width, Math.ceil(x + w));
  const y1 = Math.min(buf.height, Math.ceil(y + h));
  const inv = 1 - alpha;
  for (let py = y0; py < y1; py++) {
    let o = (py * buf.width + x0) * 3;
    for (let px = x0; px < x1; px++) {
      buf.data[o] = Math.round(buf.data[o] * inv + rgb[0] * alpha);
      buf.data[o + 1] = Math.round(buf.data[o + 1] * inv + rgb[1] * alpha);
      buf.data[o + 2] = Math.round(buf.data[o + 2] * inv + rgb[2] * alpha);
      o += 3;
    }
  }
}

function fillCircle(buf: CanvasBuf, cx: number, cy: number, r: number, rgb: Rgb, alpha = 1): void {
  const r2 = r * r;
  const x0 = Math.max(0, Math.floor(cx - r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const x1 = Math.min(buf.width, Math.ceil(cx + r));
  const y1 = Math.min(buf.height, Math.ceil(cy + r));
  const inv = 1 - alpha;
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const dx = px - cx;
      const dy = py - cy;
      if (dx * dx + dy * dy <= r2) {
        const o = (py * buf.width + px) * 3;
        buf.data[o] = Math.round(buf.data[o] * inv + rgb[0] * alpha);
        buf.data[o + 1] = Math.round(buf.data[o + 1] * inv + rgb[1] * alpha);
        buf.data[o + 2] = Math.round(buf.data[o + 2] * inv + rgb[2] * alpha);
      }
    }
  }
}

export async function renderVoidrideOgPng(seedText: string, accent: Rgb = [0, 255, 225]): Promise<Uint8Array> {
  const width = 1200;
  const height = 630;
  const bg: Rgb = [7, 7, 9];
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const o = i * 3;
    data[o] = bg[0];
    data[o + 1] = bg[1];
    data[o + 2] = bg[2];
  }
  const buf: CanvasBuf = { width, height, data };

  let seed = 2166136261;
  for (let i = 0; i < seedText.length; i++) {
    seed = Math.imul(seed ^ seedText.charCodeAt(i), 16777619) >>> 0;
  }

  // Nocturnal horizon fog bands + crimson glow
  const crimson: Rgb = [255, 45, 32];
  fillRect(buf, 0, 0, width, height, [12, 13, 18], 1);
  fillCircle(buf, 920, 175, 118, [238, 240, 244], 0.92);
  fillCircle(buf, 920, 175, 170, accent, 0.14);

  // Brutalist outer frame
  fillRect(buf, 36, 36, width - 72, 4, accent, 0.9);
  fillRect(buf, 36, height - 40, width - 72, 4, crimson, 0.9);
  fillRect(buf, 36, 36, 4, height - 72, [40, 44, 56], 0.9);
  fillRect(buf, width - 40, 36, 4, height - 72, [40, 44, 56], 0.9);

  // Waveform bars seeded by title
  for (let i = 0; i < 42; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const h = 36 + (seed % 180);
    const bx = 76 + i * 25;
    const by = 415 - Math.floor(h / 2);
    const col: Rgb = i % 7 === 0 ? crimson : accent;
    fillRect(buf, bx, by, 14, h, col, 0.25 + (i % 4) * 0.16);
  }

  // Stacked brutalist display block bars anchored to bottom
  fillRect(buf, 76, 476, 1048, 38, [242, 242, 240], 0.92);
  fillRect(buf, 76, 530, 740, 38, accent, 0.85);
  fillRect(buf, 836, 530, 288, 38, crimson, 0.85);

  const stride = width * 3 + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    raw.set(data.subarray(y * width * 3, (y + 1) * width * 3), y * stride + 1);
  }

  const ihdr = new Uint8Array(13);
  ihdr.set(u32be(width), 0);
  ihdr.set(u32be(height), 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = await deflateBytes(raw);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = chunk("IHDR", ihdr);
  const c2 = chunk("IDAT", idat);
  const c3 = chunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let off = 0;
  for (const part of [sig, c1, c2, c3]) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}
