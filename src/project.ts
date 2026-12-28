/** The tracked clip: one entry per frame, small enough to hold minutes of video. Pictures are re-read when needed. */
import { MASK, type FrameMasks } from './censor';

const CELLS = MASK * MASK;
/** Gaps up to this many frames are covered with the masks on both sides of them. */
const SHORT_GAP = 15;

export interface Shot {
  time: number;
  a: Uint8Array | null;
  b: Uint8Array | null;
  /** Brush strokes: 1 hides, 2 shows, 0 leaves the tracker's choice. */
  paint: Uint8Array | null;
}

/** Run-length packing, value then length. A mask shrinks from 64 KB to a few KB, without loss. */
export function squeeze(cells: Int8Array | Uint8Array | null): Uint8Array | null {
  if (!cells) return null;
  const out: number[] = [];
  for (let i = 0; i < cells.length; ) {
    const v = cells[i];
    let n = 1;
    while (n < 255 && i + n < cells.length && cells[i + n] === v) n++;
    out.push(v & 255, n);
    i += n;
  }
  return Uint8Array.from(out);
}

export function expand(packed: Uint8Array): Int8Array {
  const out = new Int8Array(CELLS);
  for (let i = 0, at = 0; i < packed.length; i += 2) {
    out.fill((packed[i] << 24) >> 24, at, at + packed[i + 1]);
    at += packed[i + 1];
  }
  return out;
}

export class Project {
  shots: Shot[] = [];
  private undoStack: { index: number; paint: Uint8Array | null }[][] = [];

  add(index: number, time: number, masks: FrameMasks): void {
    this.shots[index] = { time, a: squeeze(masks.a), b: squeeze(masks.b), paint: this.shots[index]?.paint ?? null };
  }

  /** Neither tracked nor painted: nothing is hidden here unless the gap is short. */
  isLost(i: number): boolean {
    const s = this.shots[i];
    return !s.a && !s.paint?.some((v, k) => k % 2 === 0 && v === 1);
  }

  private neighbour(i: number, step: 1 | -1): Uint8Array | null {
    for (let k = 1; k <= SHORT_GAP; k++) {
      const s = this.shots[i + k * step];
      if (!s) return null;
      if (s.a) return s.a;
    }
    return null;
  }

  isCovered(i: number): boolean {
    return Boolean(this.shots[i].a || (this.neighbour(i, -1) && this.neighbour(i, 1))) || !this.isLost(i);
  }

  masks(i: number): FrameMasks {
    const s = this.shots[i];
    let a = s.a && expand(s.a);
    if (!a) {
      const before = this.neighbour(i, -1);
      const after = this.neighbour(i, 1);
      if (before && after) {
        const other = expand(after);
        a = expand(before).map((v, k) => Math.max(v, other[k]));
      }
    }
    return { a, b: s.b && expand(s.b), paint: s.paint && expand(s.paint) };
  }

  /** Puts one brush stroke on `count` frames from `index`. */
  paint(index: number, count: number, stroke: Uint8Array): void {
    const undo: { index: number; paint: Uint8Array | null }[] = [];
    for (let i = index; i < Math.min(this.shots.length, index + count); i++) {
      const s = this.shots[i];
      undo.push({ index: i, paint: s.paint });
      const cells = s.paint ? expand(s.paint) : new Int8Array(CELLS);
      for (let k = 0; k < CELLS; k++) if (stroke[k]) cells[k] = stroke[k];
      s.paint = squeeze(cells);
    }
    this.undoStack.push(undo);
    if (this.undoStack.length > 40) this.undoStack.shift();
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  undo(): number | null {
    const last = this.undoStack.pop();
    if (!last) return null;
    for (const { index, paint } of last) if (this.shots[index]) this.shots[index].paint = paint;
    return last[0]?.index ?? null;
  }

  forgetUndo(): void {
    this.undoStack = [];
  }
}
