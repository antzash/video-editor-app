import { drawCensored, drawTint, type FrameMasks, type Look } from './censor';
import { Engine, type Tap, type Who } from './engine';
import { MODES, isDownloaded, isMode, loadModel, type Mode } from './models';
import { clearResults, describe, saveResult, savedResults, selfTest } from './selftest';
import { lastCrash, stage } from './trail';
import { openClip, type Clip } from './video';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const view = $<HTMLCanvasElement>('view');
const ctx = view.getContext('2d')!;
const seek = $<HTMLInputElement>('seek');
const scrub = $<HTMLInputElement>('scrub');

const VERSION = '0.3';
type Panel = 'model' | 'pick' | 'mark' | 'run' | 'result' | 'test' | 'error';
interface Shot { jpeg: Blob; masks: FrameMasks; time: number }

let engine: Engine | null = null;
let clip: Clip | null = null;
let taps: Tap[] = [];
let shots: Shot[] = [];
let report = '';
let loadMs = 0;

/** The frame being marked. */
const still = document.createElement('canvas');
let stillTime = 0;
let stillMasks: FrameMasks = { a: null, b: null };

function show(panel: Panel): void {
  for (const p of ['model', 'pick', 'mark', 'run', 'result', 'test', 'error']) $(`p-${p}`).hidden = p !== panel;
  $('stage').hidden = !['mark', 'run', 'result'].includes(panel);
}
const status = (text: string) => ($('status').textContent = text);
function busy(text: string | null): void {
  $('busy').hidden = !text;
  $('busy').textContent = text ?? '';
}
function fail(error: unknown, title = 'Something went wrong'): void {
  console.error(error);
  const e = error instanceof Error ? error : new Error(String(error));
  $('errTitle').textContent = title;
  $('errText').textContent = e.message;
  report = `${title}\n${e.stack ?? e.message}\n${navigator.userAgent}`;
  busy(null);
  stage(null);
  status('Stopped');
  show('error');
}
const median = (v: number[]) => [...v].sort((p, q) => p - q)[v.length >> 1] ?? 0;
const ms = (v: number) => `${Math.round(v)} ms`;
const span = (s: number) => (s < 90 ? `${Math.round(s)} s` : `${(s / 60).toFixed(1)} min`);

/** One job at a time: the model's graphs cannot overlap. */
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job);
  queue = run.catch(() => {});
  return run;
}

// ---- Model ------------------------------------------------------------------------------------------------------

const params = new URLSearchParams(location.search);
const MODE_KEY = 'censor-mode';
let mode: Mode = 'gpu512';
try {
  const saved = localStorage.getItem(MODE_KEY);
  if (isMode(saved)) mode = saved;
} catch {
  /* Private browsing. */
}

async function prepare(): Promise<void> {
  engine?.close();
  engine = null;
  show('model');
  $('crash').hidden = $('download').hidden = true;
  const bar = $<HTMLProgressElement>('bar');
  bar.hidden = false;
  bar.value = 0;
  status('Loading the model');
  stage(`downloading the model (${mode})`);
  const model = await loadModel(mode, (f) => {
    bar.value = f;
    status(`Loading ${Math.round(f * 100)}%`);
  });
  bar.value = 1;
  status('Starting the model');
  stage(`starting the model (${mode})`);
  const start = performance.now();
  engine = await Engine.create(model, mode);
  loadMs = performance.now() - start;
  stage(null);
  status('Ready');
  $<HTMLSelectElement>('mode').value = mode;
  show('pick');
}

// ---- Marking ----------------------------------------------------------------------------------------------------

async function choose(file: File): Promise<void> {
  status('Opening the video');
  clip?.close();
  clip = null;
  try {
    clip = await openClip(file);
  } catch (e) {
    return fail(e, 'This video could not be opened');
  }
  view.width = still.width = clip.width;
  view.height = still.height = clip.height;
  seek.max = String(Math.max(0, clip.duration - 0.1));
  seek.value = '0';
  taps = [];
  shots = [];
  show('mark');
  status('Ready');
  await goTo(0);
}

let markVersion = 0;
let seekTarget: number | null = null;
let seeking = false;
async function goTo(seconds: number): Promise<void> {
  $('seekOut').textContent = `${seconds.toFixed(1)} s`;
  seekTarget = seconds;
  if (seeking) return;
  seeking = true;
  try {
    while (seekTarget !== null && clip) {
      const t: number = seekTarget;
      seekTarget = null;
      const f = await clip.frameAt(clip.start + t);
      if (!f) continue;
      still.getContext('2d')!.drawImage(f.canvas, 0, 0);
      stillTime = f.time;
      markVersion++;
      stillMasks = { a: null, b: null };
      taps = [];
      drawMark();
    }
  } catch (e) {
    fail(e, 'This video could not be read');
  } finally {
    seeking = false;
  }
}

function drawMark(): void {
  ctx.drawImage(still, 0, 0);
  drawTint(ctx, stillMasks);
  const r = Math.max(view.width, view.height) / 90;
  for (const t of taps) {
    ctx.beginPath();
    ctx.arc(t.x * view.width, t.y * view.height, r, 0, 7);
    ctx.fillStyle = t.who === 'a' ? '#ff6b4a' : '#52c4ff';
    ctx.fill();
    ctx.lineWidth = r / 3;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
  }
  const has = (w: Who) => taps.some((t) => t.who === w);
  $<HTMLButtonElement>('track').disabled = !has('a');
  $<HTMLButtonElement>('undo').disabled = $<HTMLButtonElement>('clear').disabled = !taps.length;
  $('hint').textContent = !has('a')
    ? 'Tap Person A in the picture. Add taps until the colour covers all of them.'
    : !has('b')
      ? 'Now switch to Person B and tap them, so the tracker can tell the two apart.'
      : 'If a colour spills onto the wrong person, pick the right person and tap that spot.';
}

const tapped = (who: Who) => taps.some((t) => t.who === who);

function refreshMarks(): void {
  drawMark();
  const version = ++markVersion;
  void exclusive(async () => {
    if (version !== markVersion || !engine) return;
    try {
      busy('Finding outline');
      stage('finding an outline');
      let masks: FrameMasks = { a: null, b: null };
      if (taps.length) {
        engine.start(taps);
        masks = await engine.next(still);
      }
      if (version !== markVersion) return;
      stillMasks = masks;
      drawMark();
    } catch (e) {
      fail(e, 'The tracker stopped');
    } finally {
      busy(null);
      stage(null);
    }
  });
}

// ---- Tracking ---------------------------------------------------------------------------------------------------

let stopRequested = false;

async function run(): Promise<void> {
  if (!clip || !engine) return;
  const theClip = clip;
  const model = engine;
  const seconds = Number($<HTMLSelectElement>('length').value);
  const expected = Math.max(1, Math.round(Math.min(seconds, theClip.start + theClip.duration - stillTime) * Math.min(30, theClip.fps || 30)));
  const bar = $<HTMLProgressElement>('runBar');
  stopRequested = false;
  shots = [];
  bar.value = 0;
  $('runText').textContent = 'Starting';
  show('run');
  status('Tracking');

  let lock: WakeLockSentinel | undefined;
  try {
    lock = await navigator.wakeLock?.request('screen');
  } catch {
    /* Not essential. */
  }

  const total: number[] = [];
  const parts: { read: number; track: number }[] = [];
  const people = (['a', 'b'] as const).filter(tapped);
  const look: Look = { style: 'solid', margin: 2, outlines: true };
  try {
    model.start(taps);
    let mark = performance.now();
    for await (const frame of theClip.frames(stillTime, seconds)) {
      const read = performance.now() - mark;
      stage(`tracking, frame ${shots.length + 1} of ${theClip.sourceSize} ${theClip.codec}`);
      const masks = await model.next(frame.canvas);
      parts.push({ read, track: model.took });
      total.push(performance.now() - mark);

      // Not counted: keeping the frame and drawing the live preview.
      still.getContext('2d')!.drawImage(frame.canvas, 0, 0);
      const jpeg = await new Promise<Blob>((ok, no) =>
        still.toBlob((b) => (b ? ok(b) : no(new Error('Could not keep a frame'))), 'image/jpeg', 0.88),
      );
      shots.push({ jpeg, masks, time: frame.time });
      drawCensored(ctx, still, masks, look);
      bar.value = shots.length / expected;
      const left = Math.max(0, expected - shots.length) * median(total.slice(-15));
      $('runText').textContent = `Frame ${shots.length} of about ${expected}, ${span(left / 1000)} left`;
      if (stopRequested) break;
      await new Promise((r) => setTimeout(r));
      mark = performance.now();
    }
  } finally {
    stage(null);
    void lock?.release();
  }
  if (!shots.length) throw new Error('No frames could be read from this part of the video.');
  finish(total, parts, people.length, theClip);
}

function finish(total: number[], parts: { read: number; track: number }[], people: number, c: Clip): void {
  // The first frames set up GPU programs, so they are left out of the averages.
  const skip = total.length > 12 ? 8 : 0;
  const steady = total.slice(skip);
  const mid = median(steady);
  const third = Math.max(1, Math.floor(steady.length / 3));
  const early = median(steady.slice(0, third));
  const late = median(steady.slice(-third));
  const part = (k: 'read' | 'track') => median(parts.slice(skip).map((p) => p[k]));
  const lost = shots.map((s, i) => (s.masks.a ? -1 : i)).filter((i) => i >= 0);
  const rows: [string, string][] = [
    ['Each frame', ms(mid)],
    ['Frames per second', (1000 / mid).toFixed(1)],
    ['A 1-minute video at 30 fps would take', span((1800 * mid) / 1000)],
    ['People tracked', String(people)],
    ['Reading the video', ms(part('read'))],
    ['Following the people', ms(part('track'))],
    ['Start of clip, end of clip', `${ms(early)}, ${ms(late)}`],
  ];
  $('stats').replaceChildren(
    ...rows.flatMap(([k, v]) => {
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');
      dt.textContent = k;
      dd.textContent = v;
      return [dt, dd];
    }),
  );
  report = [
    `Censor tracking test ${VERSION}, ${mode}`,
    ...rows.map(([k, v]) => `${k}: ${v}`),
    `Frames: ${shots.length}, A not found in: ${lost.length}`,
    `First frame: ${ms(total[0])}, slowest after that: ${ms(Math.max(...total.slice(1), 0))}`,
    `Model start: ${ms(loadMs)}, mask: ${engine!.maskSize}`,
    `Video: ${c.sourceSize} ${c.codec} ${c.fps.toFixed(1)} fps, used at ${c.width}x${c.height}`,
    navigator.userAgent,
  ].join('\n');
  $('lost').hidden = !lost.length;
  $('lost').textContent = `Person A was not found in ${lost.length} of ${shots.length} frames, so nothing is hidden there. They are yellow in the bar above.`;
  scrub.max = String(shots.length - 1);
  scrub.value = '0';
  drawStrip();
  show('result');
  status('Done');
  void drawShot();
}

// ---- Result -----------------------------------------------------------------------------------------------------

function drawStrip(): void {
  const strip = $<HTMLCanvasElement>('strip');
  strip.width = shots.length;
  const s = strip.getContext('2d')!;
  shots.forEach((shot, i) => {
    s.fillStyle = shot.masks.a ? '#4a4a52' : '#ffc857';
    s.fillRect(i, 0, 1, 10);
  });
}

function look(): Look {
  return {
    style: document.querySelector<HTMLInputElement>('input[name=style]:checked')!.value as Look['style'],
    margin: Number($<HTMLInputElement>('margin').value),
    outlines: $<HTMLInputElement>('outlines').checked,
  };
}

let drawing = false;
let redraw = false;
async function drawShot(): Promise<void> {
  if (drawing) {
    redraw = true;
    return;
  }
  drawing = true;
  do {
    redraw = false;
    const shot = shots[Number(scrub.value)];
    if (!shot) break;
    const img = await createImageBitmap(shot.jpeg);
    drawCensored(ctx, img, shot.masks, look());
    img.close();
  } while (redraw);
  drawing = false;
}

let playing = false;
async function play(): Promise<void> {
  if (playing) {
    playing = false;
    return;
  }
  playing = true;
  $('play').textContent = 'Pause';
  if (Number(scrub.value) >= shots.length - 1) scrub.value = '0';
  const from = Number(scrub.value);
  const zero = performance.now() - (shots[from].time - shots[0].time) * 1000;
  while (playing && Number(scrub.value) < shots.length - 1) {
    const t = shots[0].time + (performance.now() - zero) / 1000;
    let i = Number(scrub.value);
    while (i < shots.length - 1 && shots[i + 1].time <= t) i++;
    if (i !== Number(scrub.value)) {
      scrub.value = String(i);
      await drawShot();
    }
    await new Promise(requestAnimationFrame);
  }
  playing = false;
  $('play').textContent = 'Play';
}

function nudge(by: number): void {
  playing = false;
  scrub.value = String(Number(scrub.value) + by);
  void drawShot();
}

async function copy(button: HTMLElement): Promise<void> {
  const was = button.textContent;
  try {
    await navigator.clipboard.writeText(report);
    button.textContent = 'Copied';
  } catch {
    button.textContent = 'Could not copy';
  }
  setTimeout(() => (button.textContent = was), 1500);
}

// ---- Wiring -----------------------------------------------------------------------------------------------------

view.addEventListener('click', (e) => {
  if ($('p-mark').hidden || seeking) return;
  const box = view.getBoundingClientRect();
  const who = document.querySelector<HTMLInputElement>('input[name=who]:checked')!.value as Who;
  taps.push({ who, x: (e.clientX - box.left) / box.width, y: (e.clientY - box.top) / box.height });
  refreshMarks();
});
seek.addEventListener('input', () => void goTo(Number(seek.value)));
$('undo').addEventListener('click', () => { taps.pop(); refreshMarks(); });
$('clear').addEventListener('click', () => { taps = []; refreshMarks(); });
$('track').addEventListener('click', () => {
  markVersion++; // drop outline jobs still waiting
  exclusive(run).catch((e) => fail(e, 'Tracking stopped'));
});
$('stop').addEventListener('click', () => (stopRequested = true));
$('play').addEventListener('click', () => void play());
$('prev').addEventListener('click', () => nudge(-1));
$('next').addEventListener('click', () => nudge(1));
scrub.addEventListener('input', () => { playing = false; void drawShot(); });
for (const el of document.querySelectorAll('input[name=style], #outlines')) el.addEventListener('change', () => void drawShot());
$('margin').addEventListener('input', () => {
  $('marginOut').textContent = $<HTMLInputElement>('margin').value;
  void drawShot();
});
$('copy').addEventListener('click', (e) => void copy(e.currentTarget as HTMLElement));
$('errCopy').addEventListener('click', (e) => void copy(e.currentTarget as HTMLElement));
$('reload').addEventListener('click', () => location.reload());
$('again').addEventListener('click', async () => {
  playing = false;
  const keep = taps;
  show('mark');
  status('Ready');
  await goTo(stillTime - clip!.start + 0.0005);
  taps = keep;
  refreshMarks();
});
const other = () => {
  playing = false;
  show('pick');
};
$('other').addEventListener('click', other);
$('other2').addEventListener('click', other);
$('file').addEventListener('change', (e) => {
  const input = e.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) void choose(file);
});

$('mode').addEventListener('change', (e) => {
  const value = (e.currentTarget as HTMLSelectElement).value;
  if (!isMode(value)) return;
  mode = value;
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    /* Private browsing. */
  }
  exclusive(prepare).catch((err) => fail(err, 'The model did not start'));
});

// ---- Self-test --------------------------------------------------------------------------------------------------

function showResults(now = ''): void {
  const done = describe(savedResults());
  $('testText').textContent = [done, now].filter(Boolean).join('\n\n') || 'Three ways of running the tracker, about 85 MB to download.';
  report = `Censor self-test ${VERSION}\n${done}\n${navigator.userAgent}`;
  $<HTMLButtonElement>('testCopy').disabled = !done;
}

function openSelfTest(crash: string | null): void {
  const [, at, where] = crash?.match(/^selftest:(\w+):(.*)$/) ?? [];
  if (isMode(at ?? null)) saveResult(at as Mode, `closed by Safari while ${where}`);
  const only = params.get('selftest');
  const left = () => (isMode(only) ? !savedResults()[only] : Object.keys(savedResults()).length < Object.keys(MODES).length);
  const go = $<HTMLButtonElement>('testGo');
  const refresh = () => {
    showResults();
    go.textContent = !left() ? 'Run again' : at ? 'Continue' : 'Start';
    status(left() ? 'Self-test' : 'Self-test done');
  };
  go.addEventListener('click', async () => {
    if (!left()) clearResults();
    go.disabled = true;
    status('Self-test running');
    await selfTest(only, showResults);
    go.disabled = false;
    refresh();
  });
  $('testCopy').addEventListener('click', (e) => void copy(e.currentTarget as HTMLElement));
  show('test');
  refresh();
}

// ---- Start ------------------------------------------------------------------------------------------------------

const crashed = lastCrash();
(async () => {
  if (!('Suspending' in WebAssembly)) {
    return fail(
      'The tracker needs iOS 27 or later (or a current Chrome or Edge on a computer). On older versions Safari runs out of memory and crashes. Check Settings, General, Software Update.',
      'This phone needs a newer iOS',
    );
  }
  if (params.has('selftest')) return openSelfTest(crashed);
  if (typeof VideoDecoder === 'undefined') return fail('This browser cannot read video frames (no WebCodecs).', 'This browser cannot run the tracker');
  show('model');
  $('download').addEventListener('click', () => exclusive(prepare).catch((e) => fail(e, 'The model did not start')));
  if (crashed) {
    report = `Censor ${VERSION} crashed while ${crashed}\n${navigator.userAgent}`;
    $('crash').hidden = false;
    $('crashText').textContent = `Last time, Safari closed the page while ${crashed}. Copy the details, or try again.`;
    $('crashCopy').addEventListener('click', (e) => void copy(e.currentTarget as HTMLElement));
    $('download').textContent = 'Try again';
    status('Stopped last time');
  } else if (await isDownloaded(mode)) {
    await prepare().catch((e) => fail(e, 'The model did not start'));
  } else status('Model needed');
})().catch((e) => fail(e));
