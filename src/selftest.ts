/**
 * ?selftest tries each way of running the tracker on a drawn scene with a known answer. Results are kept between
 * visits, so when Safari closes the page the crash is recorded and the test goes on with the next one.
 */
import { MASK, drawCensored, type FrameMasks } from './censor';
import { Engine } from './engine';
import { MODES, isMode, loadModel, type Mode } from './models';
import { stage } from './trail';

const KEY = 'censor-selftest-4'; // new number when results of older versions no longer count
const W = 720;
const H = 1280;
const FRAMES: Record<Mode, number> = { gpu512: 40, gpu512full: 40, cpu512: 8, gpu1024: 40 };
/** Most promising first, most memory-hungry last. */
const ORDER: Mode[] = ['gpu512', 'gpu512full', 'gpu1024', 'cpu512'];

export type Results = Partial<Record<Mode, string>>;
export function savedResults(): Results {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Results;
  } catch {
    return {};
  }
}
export function saveResult(mode: Mode, text: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...savedResults(), [mode]: text }));
  } catch {
    /* Private browsing. */
  }
}
export const clearResults = () => localStorage.removeItem(KEY);
export const describe = (r: Results) =>
  ORDER.filter((m) => r[m]).map((m) => `${MODES[m].label} (${m}): ${r[m]}`).join('\n\n');

/** Two people whose hands meet; A's arm lies across B. Both share a skin tone, as real hands do. */
function scene(step: number): { canvas: HTMLCanvasElement; truth: Uint8Array } {
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext('2d', { willReadFrequently: true })!;
  const near = Math.min(1, step / 5);
  const ax = 170 + 50 * near;
  const bx = W - 170 - 50 * near;
  const person = (x: number, dir: number, shirt: string, trousers: string, hair: string, skin: string) => {
    g.fillStyle = trousers;
    g.beginPath();
    g.roundRect(x - 80, 760, 160, 400, 24);
    g.fill();
    g.fillStyle = shirt;
    g.beginPath();
    g.roundRect(x - 100, 440, 200, 360, 50);
    g.fill();
    g.fillStyle = skin;
    g.beginPath();
    g.ellipse(x, 340, 66, 86, 0, 0, 7);
    g.fill();
    g.fillStyle = hair;
    g.beginPath();
    g.ellipse(x, 296, 72, 56, 0, 0, 7);
    g.fill();
    g.lineCap = 'round';
    g.lineWidth = 56;
    g.strokeStyle = shirt;
    g.beginPath();
    g.moveTo(x + dir * 70, 500);
    g.lineTo(x + dir * 130, 640);
    g.stroke();
    g.lineWidth = 40;
    g.strokeStyle = skin;
    g.beginPath();
    g.moveTo(x + dir * 130, 640);
    g.lineTo(x + dir * 190, 660);
    g.stroke();
  };
  const a = (flat?: string) =>
    person(ax, 1, flat ?? '#b5532c', flat ?? '#34302e', flat ?? '#2a1c14', flat ?? '#b98363');
  a('#fff');
  const small = document.createElement('canvas');
  small.width = small.height = MASK;
  const s = small.getContext('2d')!;
  s.imageSmoothingQuality = 'high';
  s.drawImage(canvas, 0, 0, MASK, MASK);
  const px = s.getImageData(0, 0, MASK, MASK).data;
  const truth = new Uint8Array(MASK * MASK).map((_, i) => (px[i * 4 + 3] > 127 ? 1 : 0));
  g.clearRect(0, 0, W, H);
  const wall = g.createLinearGradient(0, 0, 0, H);
  wall.addColorStop(0, '#c9cdc4');
  wall.addColorStop(1, '#7f867a');
  g.fillStyle = wall;
  g.fillRect(0, 0, W, H);
  person(bx, -1, '#2d4f8f', '#4a4436', '#4d3a28', '#c08d6c');
  a();
  return { canvas, truth };
}

function match(m: FrameMasks, truth: Uint8Array): number {
  let both = 0;
  let either = 0;
  for (let i = 0; i < truth.length; i++) {
    const on = m.a !== null && m.a[i] > 0;
    if (on && truth[i]) both++;
    if (on || truth[i]) either++;
  }
  return (both / either) * 100;
}
const median = (v: number[]) => [...v].sort((p, q) => p - q)[v.length >> 1];

async function one(mode: Mode, say: (text: string) => void): Promise<string> {
  const { label } = MODES[mode];
  stage(`selftest:${mode}:downloading`);
  const model = await loadModel(mode, (f) => say(`${label}: downloading ${Math.round(f * 100)}%`));
  say(`${label}: starting`);
  stage(`selftest:${mode}:starting`);
  const t = performance.now();
  const engine = await Engine.create(model, mode);
  const start = performance.now() - t;
  const picture = document.createElement('canvas');
  picture.width = W;
  picture.height = H / 2;
  picture.setAttribute('role', 'img');
  picture.setAttribute('aria-label', `${label}: first and last test frame`);
  document.getElementById('testPictures')!.append(picture);
  const times: number[] = [];
  const matches: number[] = [];
  const scores: number[] = [];
  const total = FRAMES[mode];
  try {
    for (let i = 0; i < total; i++) {
      const s = scene(i);
      stage(`selftest:${mode}:frame ${i + 1} of ${total}`);
      if (i === 0)
        engine.start([
          { who: 'a', x: 170 / W, y: 620 / H },
          { who: 'a', x: 170 / W, y: 370 / H },
          { who: 'a', x: 170 / W, y: 980 / H },
          { who: 'b', x: 1 - 170 / W, y: 620 / H },
          { who: 'b', x: 1 - 170 / W, y: 980 / H },
        ]);
      const m = await engine.next(s.canvas);
      times.push(engine.took);
      matches.push(match(m, s.truth));
      scores.push(engine.scoreA);
      if (i === 0 || i === total - 1) {
        // First and last frame side by side: A hidden, both outlines on.
        const out = document.createElement('canvas');
        out.width = W / 2;
        out.height = H / 2;
        drawCensored(out.getContext('2d')!, s.canvas, m, { style: 'mosaic', margin: 2, outlines: true });
        picture.getContext('2d')!.drawImage(out, i === 0 ? 0 : W / 2, 0);
      }
      say(`${label}: frame ${i + 1} of ${total}, ${Math.round(engine.took)} ms`);
      await new Promise((r) => setTimeout(r));
    }
  } finally {
    engine.close();
  }
  const rest = times.slice(3);
  const end = times.slice(-Math.max(3, total >> 2));
  const good = matches[0] > 80 && matches.at(-1)! > 80;
  const g = engine.gpuLog;
  return (
    `${good ? 'WORKS' : 'runs, but tracks wrongly'}. ${Math.round(median(rest))} ms a frame for two people (first ${Math.round(times[0])}, last quarter ` +
    `${Math.round(median(end))}), start ${Math.round(start)} ms, match first ${matches[0].toFixed(1)}%, ` +
    `lowest ${Math.min(...matches).toFixed(1)}%, last ${matches.at(-1)!.toFixed(1)}%, score ${scores[0].toFixed(1)} to ${scores.at(-1)!.toFixed(1)}` +
    (g ? `, shaders ${g.shaders}, cleaned ${g.cleaned}, GPU errors ${g.errorCount}${g.errors.map((e) => `\n  ${e}`).join('')}` : '')
  );
}

/** Runs what has no result yet. `only` limits it, as in ?selftest=cpu512 */
export async function selfTest(only: string | null, say: (now: string) => void): Promise<void> {
  const modes = isMode(only) ? [only] : ORDER;
  for (const mode of modes) {
    if (savedResults()[mode]) continue;
    try {
      saveResult(mode, await one(mode, say));
    } catch (e) {
      saveResult(mode, `failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    stage(null);
    say('');
    await new Promise((r) => setTimeout(r, 1500)); // time for Safari to take back memory
  }
}
