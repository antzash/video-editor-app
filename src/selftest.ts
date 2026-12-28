/** Runs the model on a drawn scene with a known answer: ?selftest */
import { MASK, SIDE, type MaskResult, type Tracker } from './tracker';

function scene(step: number): { image: ImageData; truth: Uint8Array } {
  const c = document.createElement('canvas');
  c.width = c.height = SIDE;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  const figure = (x: number, y: number) => {
    g.beginPath();
    g.arc(x, y - 190, 80, 0, 7);
    g.fill();
    g.beginPath();
    g.roundRect(x - 100, y - 100, 200, 400, 50);
    g.fill();
  };
  const x = 300 + step * 12;
  g.fillStyle = '#fff';
  figure(x, 520);
  const small = document.createElement('canvas');
  small.width = small.height = MASK;
  const s = small.getContext('2d')!;
  s.drawImage(c, 0, 0, MASK, MASK);
  const alpha = s.getImageData(0, 0, MASK, MASK).data;
  const truth = new Uint8Array(MASK * MASK).map((_, i) => (alpha[i * 4 + 3] > 127 ? 1 : 0));
  const sky = g.createLinearGradient(0, 0, 0, SIDE);
  sky.addColorStop(0, '#9fb7a8');
  sky.addColorStop(1, '#5d6f5f');
  g.fillStyle = sky;
  g.fillRect(0, 0, SIDE, SIDE);
  g.fillStyle = '#2f55c8';
  figure(740, 540);
  g.fillStyle = '#d8602f';
  figure(x, 520);
  return { image: g.getImageData(0, 0, SIDE, SIDE), truth };
}

function overlap(m: MaskResult, truth: Uint8Array): number {
  let both = 0;
  let either = 0;
  for (let i = 0; i < truth.length; i++) {
    const on = m.score > 0 && m.logits[i] > 0;
    if (on && truth[i]) both++;
    if (on || truth[i]) either++;
  }
  return both / either;
}

export async function selfTest(tracker: Tracker, say: (text: string) => void, frames = 5): Promise<string> {
  const lines: string[] = [];
  const first = scene(0);
  await tracker.encode(first.image);
  const { track, mask } = await tracker.seed([
    { x: 300 / SIDE, y: 560 / SIDE, label: 1 },
    { x: 740 / SIDE, y: 580 / SIDE, label: 0 },
  ]);
  const add = (i: number, m: MaskResult, truth: Uint8Array) => {
    const t = tracker.timing;
    lines.push(
      `Frame ${i}: match ${(overlap(m, truth) * 100).toFixed(1)}%, score ${m.score.toFixed(1)}, ` +
        `encode ${t.encode.toFixed(0)} attend ${t.attend.toFixed(0)} decode ${t.decode.toFixed(0)} remember ${t.remember.toFixed(0)} ms`,
    );
    say(lines.join('\n'));
  };
  add(0, mask, first.truth);
  for (let i = 1; i < frames; i++) {
    const s = scene(i);
    await tracker.encode(s.image);
    add(i, await tracker.step(track), s.truth);
  }
  tracker.release();
  return lines.join('\n');
}
