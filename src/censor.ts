/** Turns the tracker's masks into the censored picture. */

/** Masks are kept as MASK x MASK cells stretched over the frame. */
export const MASK = 256;

export interface FrameMasks {
  /** Above 0 inside the person, up to 127; below 0 outside, down to -127. Null when not found. */
  a: Int8Array | null;
  b: Int8Array | null;
  /** Brush strokes: 1 hides, 2 shows. They win over everything else. */
  paint?: Int8Array | null;
}
export interface Look {
  style: 'mosaic' | 'solid';
  margin: number;
  /** Mosaic blocks along the longer side; fewer hides more. */
  blocks: number;
  outlines: boolean;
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
  for (let i = 0; i < out.length; i++) if (m.paint[i]) out[i] = m.paint[i] === 1 ? 127 : -127;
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

/** Draws the frame with person A hidden. */
export function drawCensored(ctx: CanvasRenderingContext2D, frame: CanvasImageSource, m: FrameMasks, look: Look): void {
  const { width: w, height: h } = ctx.canvas;
  ctx.drawImage(frame, 0, 0, w, h);
  const hide = hideMask(m, look.margin);
  if (hide) {
    const cut = stencil(hide, w, h, [12, 12, 14]);
    if (look.style === 'solid') {
      ctx.drawImage(cut, 0, 0);
    } else {
      const block = Math.max(w, h) / look.blocks;
      small.width = Math.max(1, Math.round(w / block));
      small.height = Math.max(1, Math.round(h / block));
      const s = small.getContext('2d')!;
      s.imageSmoothingQuality = 'high';
      s.drawImage(frame, 0, 0, small.width, small.height);
      layer.width = w;
      layer.height = h;
      const l = layer.getContext('2d')!;
      l.drawImage(cut, 0, 0);
      l.globalCompositeOperation = 'source-in';
      l.imageSmoothingEnabled = false;
      l.drawImage(small, 0, 0, w, h);
      ctx.drawImage(layer, 0, 0);
    }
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
