/** The tracked clip: one entry per frame, small enough to hold minutes of video. Pictures are re-read when needed. */
import { MASK, type FrameMasks } from './censor';

const CELLS = MASK * MASK;
/** Gaps up to this many frames are covered with the masks on both sides of them. */
const SHORT_GAP = 15;

export interface Shot {
  time: number;
  a: Uint8Array | null;
  b: Uint8Array | null;
  /** Brush strokes: 1 hides, 2 shows, 3 blurs, 0 leaves the tracker's choice. */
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

  /** Stores a tracked frame. A person who was not followed this time keeps the mask from before. */
  add(index: number, time: number, masks: FrameMasks, followed: { a: boolean; b: boolean }): void {
    const old = this.shots[index];
    this.shots[index] = {
      time,
      a: followed.a ? squeeze(masks.a) : (old?.a ?? null),
      b: followed.b ? squeeze(masks.b) : (old?.b ?? null),
      paint: old?.paint ?? null,
    };
  }

  /** Neither tracked nor painted: nothing is hidden here unless the gap is short. */
  isLost(i: number): boolean {
    const s = this.shots[i];
    return !s.a && !s.paint?.some((v, k) => k % 2 === 0 && v === 1);
  }

  private neighbour(i: number, step: 1 | -1, who: 'a' | 'b' = 'a'): Uint8Array | null {
    for (let k = 1; k <= SHORT_GAP; k++) {
      const s = this.shots[i + k * step];
      if (!s) return null;
      if (s[who]) return s[who];
    }
    return null;
  }

  isCovered(i: number): boolean {
    return Boolean(this.shots[i].a || (this.neighbour(i, -1) && this.neighbour(i, 1))) || !this.isLost(i);
  }

  masks(i: number): FrameMasks {
    const s = this.shots[i];
    const get = (who: 'a' | 'b'): Int8Array | null => {
      const own = s[who];
      if (own) return expand(own);
      const before = this.neighbour(i, -1, who);
      const after = this.neighbour(i, 1, who);
      if (!before || !after) return null;
      const other = expand(after);
      return expand(before).map((v, k) => Math.max(v, other[k]));
    };
    return { a: get('a'), b: get('b'), paint: s.paint && expand(s.paint) };
  }

  get hasB(): boolean {
    return this.shots.some((s) => s.b);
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
