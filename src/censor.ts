/** Turns the tracker's masks into the censored picture. */

/** Masks are kept as MASK x MASK cells stretched over the frame. */
export const MASK = 256;

export interface FrameMasks {
  /** Above 0 inside the person, up to 127; below 0 outside, down to -127. Null when not found. */
  a: Int8Array | null;
  b: Int8Array | null;
  /** Brush strokes: 1 hides, 2 shows (and keeps sharp), 3 only blurs. They win over the tracker. */
  paint?: Int8Array | null;
}
export interface Look {
  style: 'mosaic' | 'glow';
  margin: number;
  /** Mosaic blocks along the longer side; fewer hides more. */
  blocks: number;
  outlines: boolean;
  /** 0 leaves the background alone; 1 to 5 blur everything except person B, more each step. */
  blur: number;
}

export const COLORS = { a: [255, 107, 74], b: [82, 196, 255] } as const;

/** Grows a mask by r cells: the largest value in a (2r+1) square, one axis at a time. */
function grow(src: Int8Array, r: number): Int8Array {
  if (r === 0) return src;
  const pass = (from: Int8Array, step: number, line: number) => {
    const to = new Int8Array(from.length);
    for (let l = 0; l < MASK; l++)
      for (let i = 0; i < MASK; i++) {
        let m = -128;
        for (let k = Math.max(0, i - r); k <= Math.min(MASK - 1, i + r); k++) m = Math.max(m, from[l * line + k * step]);
        to[l * line + i * step] = m;
      }
    return to;
  };
  return pass(pass(src, 1, MASK), MASK, 1);
}

/**
 * What gets hidden. Person A always wins where the two overlap. The safety margin around A stops only where the
 * tracker is sure it is looking at B and equally sure it is not looking at A.
 */
export function hideMask(m: FrameMasks, margin: number): Int8Array | null {
  const auto = trackedMask(m, margin);
  if (!m.paint) return auto;
  const out = auto?.slice() ?? new Int8Array(MASK * MASK).fill(-127);
  for (let i = 0; i < out.length; i++) {
    if (m.paint[i] === 1) out[i] = 127;
    else if (m.paint[i] === 2) out[i] = -127;
  }
  return out;
}

/** What stays sharp when the background is blurred: person B, with brush strokes. */
function keepMask(m: FrameMasks): Int8Array | null {
  if (!m.paint) return m.b;
  const out = m.b?.slice() ?? new Int8Array(MASK * MASK).fill(-127);
  for (let i = 0; i < out.length; i++) if (m.paint[i]) out[i] = m.paint[i] === 2 ? 127 : -127;
  return out;
}

function trackedMask(m: FrameMasks, margin: number): Int8Array | null {
  if (!m.a) return null;
  const grown = grow(m.a, margin);
  if (!m.b || margin === 0) return grown;
  const out = grown.slice();
  for (let i = 0; i < out.length; i++) if (m.b[i] > 64 && m.a[i] < -64) out[i] = m.a[i];
  return out;
}

const maskCanvas = document.createElement('canvas');
const layer = document.createElement('canvas');
const small = document.createElement('canvas');

/** Paints the mask, smoothly scaled and then cut hard at its edge, as an opaque stencil of w x h. */
function stencil(mask: Int8Array, w: number, h: number, color: readonly number[], edgeOnly = false): HTMLCanvasElement {
  maskCanvas.width = w;
  maskCanvas.height = h;
  const ctx = maskCanvas.getContext('2d', { willReadFrequently: true })!;
  const img = ctx.createImageData(w, h);
  const px = new Uint32Array(img.data.buffer);
  const paint = (255 << 24) | (color[2] << 16) | (color[1] << 8) | color[0];
  const xs = new Int32Array(w);
  const fx = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const s = Math.max(0, Math.min(MASK - 1.001, ((x + 0.5) * MASK) / w - 0.5));
    xs[x] = s | 0;
    fx[x] = s - xs[x];
  }
  const inside = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const s = Math.max(0, Math.min(MASK - 1.001, ((y + 0.5) * MASK) / h - 0.5));
    const r = (s | 0) * MASK;
    const fy = s - (s | 0);
    for (let x = 0; x < w; x++) {
      const i = r + xs[x];
      const top = mask[i] + (mask[i + 1] - mask[i]) * fx[x];
      const low = mask[i + MASK] + (mask[i + MASK + 1] - mask[i + MASK]) * fx[x];
      if (top + (low - top) * fy > 0) inside[y * w + x] = 1;
    }
  }
  if (!edgeOnly) {
    for (let i = 0; i < inside.length; i++) if (inside[i]) px[i] = paint;
  } else {
    const t = Math.max(1, Math.round(Math.max(w, h) / 480));
    for (let y = t; y < h - t; y++)
      for (let x = t; x < w - t; x++) {
        const i = y * w + x;
        if (inside[i] && !(inside[i - t] && inside[i + t] && inside[i - t * w] && inside[i + t * w])) px[i] = paint;
      }
  }
  ctx.putImageData(img, 0, 0);
  return maskCanvas;
}

const steps: HTMLCanvasElement[] = [];
/** Smooth blur by halving the picture `levels` times and doubling it back. Canvas filters are missing in Safari. */
function soften(source: HTMLCanvasElement, levels: number): HTMLCanvasElement {
  let from = source;
  const pass = (n: number, w: number, h: number) => {
    const to = (steps[n] ??= document.createElement('canvas'));
    to.width = w;
    to.height = h;
    const c = to.getContext('2d')!;
    c.imageSmoothingQuality = 'high';
    c.drawImage(from, 0, 0, w, h);
    from = to;
  };
  const size = (n: number): [number, number] => [
    Math.max(1, Math.round(source.width / 2 ** n)),
    Math.max(1, Math.round(source.height / 2 ** n)),
  ];
  for (let n = 1; n <= levels; n++) pass(n, ...size(n));
  for (let n = levels - 1; n >= 0; n--) pass(20 + n, ...size(n));
  return from;
}

/** Fits a blur to the picture, so preview and export look the same. */
const levelsFor = (w: number, h: number, share: number) => Math.max(1, Math.round(Math.log2(Math.max(w, h) * share)));

function clear(canvas: HTMLCanvasElement, w: number, h: number): CanvasRenderingContext2D {
  canvas.width = w;
  canvas.height = h;
  return canvas.getContext('2d')!;
}
const tint = (c: CanvasRenderingContext2D, color: string) => {
  c.globalCompositeOperation = 'source-in';
  c.fillStyle = color;
  c.fillRect(0, 0, c.canvas.width, c.canvas.height);
};

const halo = document.createElement('canvas');

/**
 * A soft white-pink light in the shape of the mask. Inside it is fully opaque and made from the mask alone, so nothing
 * of the picture shows through. The light around it stays off person B.
 */
function drawGlow(ctx: CanvasRenderingContext2D, hide: Int8Array, b: Int8Array | null): void {
  const { width: w, height: h } = ctx.canvas;
  const l = clear(layer, w, h);
  l.drawImage(stencil(hide, w, h, [255, 255, 255]), 0, 0);
  const soft = soften(layer, levelsFor(w, h, 0.02));

  const o = clear(halo, w, h);
  o.drawImage(soft, 0, 0);
  o.drawImage(soft, 0, 0); // twice, for a stronger light close to the edge
  tint(o, '#ffc9da');
  if (b) {
    o.globalCompositeOperation = 'destination-out';
    o.drawImage(stencil(b, w, h, [0, 0, 0]), 0, 0);
  }
  ctx.drawImage(halo, 0, 0);

  tint(l, '#ffd6e3');
  const core = clear(halo, w, h);
  core.drawImage(soft, 0, 0);
  tint(core, '#fffafb');
  l.globalCompositeOperation = 'source-atop'; // the opaque pink below keeps the inside solid
  l.drawImage(halo, 0, 0);
  ctx.drawImage(layer, 0, 0);
}

function drawMosaic(ctx: CanvasRenderingContext2D, frame: CanvasImageSource, hide: Int8Array, blocks: number): void {
  const { width: w, height: h } = ctx.canvas;
  const block = Math.max(w, h) / blocks;
  const s = clear(small, Math.max(1, Math.round(w / block)), Math.max(1, Math.round(h / block)));
  s.imageSmoothingQuality = 'high';
  s.drawImage(frame, 0, 0, small.width, small.height);
  const l = clear(layer, w, h);
  l.drawImage(stencil(hide, w, h, [12, 12, 14]), 0, 0);
  l.globalCompositeOperation = 'source-in';
  l.imageSmoothingEnabled = false;
  l.drawImage(small, 0, 0, w, h);
  ctx.drawImage(layer, 0, 0);
}

/** Draws the frame with person A hidden and, if asked, everything except person B blurred. */
export function drawCensored(ctx: CanvasRenderingContext2D, frame: CanvasImageSource, m: FrameMasks, look: Look): void {
  const { width: w, height: h } = ctx.canvas;
  const hide = hideMask(m, look.margin);
  const cover = () => {
    if (!hide) return;
    if (look.style === 'glow') drawGlow(ctx, hide, m.b);
    else drawMosaic(ctx, frame, hide, look.blocks);
  };
  ctx.drawImage(frame, 0, 0, w, h);
  cover();
  if (look.blur > 0) {
    // A is covered before the blur, so A's colours cannot bleed into the background.
    ctx.drawImage(soften(ctx.canvas, levelsFor(w, h, 0.006 * 2 ** (look.blur - 1))), 0, 0);
    const keep = keepMask(m);
    if (keep) {
      const l = clear(layer, w, h);
      l.drawImage(stencil(keep, w, h, [0, 0, 0]), 0, 0);
      l.globalCompositeOperation = 'source-in';
      l.drawImage(frame, 0, 0, w, h);
      ctx.drawImage(layer, 0, 0);
    }
    cover();
  }
  if (look.outlines) drawOutlines(ctx, m);
}

export function drawOutlines(ctx: CanvasRenderingContext2D, m: FrameMasks): void {
  const { width: w, height: h } = ctx.canvas;
  if (m.b) ctx.drawImage(stencil(m.b, w, h, COLORS.b, true), 0, 0);
  if (m.a) ctx.drawImage(stencil(m.a, w, h, COLORS.a, true), 0, 0);
}

/** Tints both people, for the marking step. */
export function drawTint(ctx: CanvasRenderingContext2D, m: FrameMasks): void {
  const { width: w, height: h } = ctx.canvas;
  ctx.globalAlpha = 0.5;
  if (m.b) ctx.drawImage(stencil(m.b, w, h, COLORS.b), 0, 0);
  if (m.a) ctx.drawImage(stencil(m.a, w, h, COLORS.a), 0, 0);
  ctx.globalAlpha = 1;
  drawOutlines(ctx, m);
}
