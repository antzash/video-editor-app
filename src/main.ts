import { drawCensored, drawTint, type FrameMasks, type Look, MASK } from './censor';
import { Engine, type Tap, type Who } from './engine';
import { exportVideo } from './export';
import { MODES, isDownloaded, isMode, loadModel, type Mode } from './models';
import { Project } from './project';
import { clearResults, describe, saveResult, savedResults, selfTest } from './selftest';
import { lastCrash, stage } from './trail';
import { MAX_FPS, openClip, type Clip } from './video';
import { Zoom } from './zoom';

const VERSION = '0.6';
const MAX_TAPS = 8;
/** Mosaic blocks along the longer side, from fine to coarse. */
const BLOCKS = [40, 32, 24, 18, 13, 9];

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const picked = (name: string) => document.querySelector<HTMLInputElement>(`input[name=${name}]:checked`)!.value;
const view = $<HTMLCanvasElement>('view');
const ctx = view.getContext('2d')!;
const from = $<HTMLInputElement>('from');
const to = $<HTMLInputElement>('to');
const scrub = $<HTMLInputElement>('scrub');

type Panel = 'model' | 'pick' | 'mark' | 'run' | 'result' | 'brush' | 'done' | 'test' | 'error';
let panel: Panel = 'model';

let engine: Engine | null = null;
let clip: Clip | null = null;
let project = new Project();
let taps: Tap[] = [];
let report = '';
let loadMs = 0;
/** Milliseconds a frame takes on this phone; replaced by the real figure after the first tracking. */
let pace = 80;
/** The frame index from which people are being tapped again, or null when tapping for the first time. */
let retapAt: number | null = null;

/** The frame being marked. */
const still = document.createElement('canvas');
let stillTime = 0;
let stillMasks: FrameMasks = { a: null, b: null };

function show(next: Panel): void {
  panel = next;
  for (const p of ['model', 'pick', 'mark', 'run', 'result', 'brush', 'done', 'test', 'error']) $(`p-${p}`).hidden = p !== next;
  $('stage').hidden = !['mark', 'run', 'result', 'brush'].includes(next);
  $('nav').hidden = next !== 'result' && next !== 'brush';
  $('stage').classList.toggle('touch', next === 'mark' || next === 'brush');
  if (next !== 'brush' && next !== 'mark') zoom.reset();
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
  report = `Censor ${VERSION}: ${title}\n${e.stack ?? e.message}\n${navigator.userAgent}`;
  busy(null);
  stage(null);
  status('Stopped');
  $('errBack').hidden = !project.shots.length;
  show('error');
}
const median = (v: number[]) => [...v].sort((p, q) => p - q)[v.length >> 1] ?? 0;
const ms = (v: number) => `${Math.round(v)} ms`;
const span = (s: number) => (s < 90 ? `${Math.max(1, Math.round(s))} s` : `${(s / 60).toFixed(1)} min`);
const clock = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;

/** One job at a time: the tracker follows one sequence of frames. */
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job);
  queue = run.catch(() => {});
  return run;
}

async function awake<T>(job: () => Promise<T>): Promise<T> {
  let lock: WakeLockSentinel | undefined;
  try {
    lock = await navigator.wakeLock?.request('screen');
  } catch {
    /* Not essential. */
  }
  try {
    return await job();
  } finally {
    void lock?.release();
    stage(null);
  }
}

// ---- Model ------------------------------------------------------------------------------------------------------

const params = new URLSearchParams(location.search);
const asked = params.get('mode');
const mode: Mode = isMode(asked) ? asked : 'gpu512';

async function prepare(): Promise<void> {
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
  show('pick');
}

// ---- Marking ----------------------------------------------------------------------------------------------------

async function choose(file: File): Promise<void> {
  status('Opening the video');
  releaseResult();
  clip?.close();
  clip = null;
  project = new Project();
  retapAt = null;
  try {
    clip = await openClip(file);
  } catch (e) {
    return fail(e, 'This video could not be opened');
  }
  view.width = still.width = clip.width;
  view.height = still.height = clip.height;
  from.max = to.max = String(clip.duration);
  from.value = '0';
  to.value = String(clip.duration);
  zoom.reset();
  openMark();
  await goTo(clip.start);
}

function openMark(): void {
  const again = retapAt !== null;
  $('range').hidden = again;
  $('track').textContent = again ? 'Track again from here' : 'Track';
  $('back').textContent = again ? 'Cancel' : 'Choose another video';
  document.querySelector<HTMLInputElement>('input[name=who][value=a]')!.checked = true;
  taps = [];
  stillMasks = { a: null, b: null };
  status(again ? `From ${clock(project.shots[retapAt!].time - clip!.start)}` : 'Tap the people');
  show('mark');
}

let markVersion = 0;
let seekTarget: number | null = null;
let seeking = false;
/** Shows the frame at this time in the file, dropping requests that a newer one replaced. */
async function goTo(time: number): Promise<void> {
  seekTarget = time;
  if (seeking) return;
  seeking = true;
  try {
    while (seekTarget !== null && clip) {
      const t: number = seekTarget;
      seekTarget = null;
      const f = await clip.frameAt(t);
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

function framesToTrack(): number {
  if (!clip) return 0;
  const seconds = Number(to.value) - Number(from.value);
  return Math.max(1, Math.round(seconds * Math.min(MAX_FPS, clip.fps || MAX_FPS)));
}

function drawMark(): void {
  ctx.drawImage(still, 0, 0);
  drawTint(ctx, stillMasks);
  const r = Math.max(view.width, view.height) / 110;
  for (const t of taps) {
    ctx.beginPath();
    ctx.arc(t.x * view.width, t.y * view.height, r, 0, 7);
    ctx.fillStyle = t.who === 'a' ? '#ff6b4a' : '#52c4ff';
    ctx.fill();
    ctx.lineWidth = r / 3;
    ctx.strokeStyle = '#fff';
    ctx.stroke();
  }
  $('fromOut').textContent = clock(Number(from.value));
  $('toOut').textContent = clock(Number(to.value));
  $<HTMLButtonElement>('track').disabled = !tapped('a') && (retapAt === null || !tapped('b'));
  $<HTMLButtonElement>('undo').disabled = $<HTMLButtonElement>('clear').disabled = !taps.length;
  $('hint').textContent =
    taps.length >= MAX_TAPS
      ? 'That is all 8 taps. Undo one to move it. Small misses can be fixed by brush later.'
      : retapAt !== null
        ? 'Tap the person that went wrong, or both. Anyone you do not tap keeps their tracking from before.'
      : !tapped('a')
        ? 'Tap Person A: face, top, legs and each hand. Use two fingers to zoom in.'
        : !tapped('b')
          ? 'Tap any part of A that is not coloured yet, then switch to Person B and tap them.'
          : 'Tap A’s hands if they are not coloured. If a colour spills, pick the right person and tap that spot.';
  const count = retapAt === null ? framesToTrack() : project.shots.length - retapAt;
  $('estimate').textContent = `${count} frames, roughly ${span((count * pace) / 1000)}`;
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
      if (panel === 'mark') drawMark();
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

function openRun(text: string, button: string): void {
  stopRequested = false;
  $<HTMLProgressElement>('runBar').value = 0;
  $('runText').textContent = text;
  $('stop').textContent = button;
  show('run');
}
function progress(done: number, total: number, perFrame: number): void {
  $<HTMLProgressElement>('runBar').value = done / total;
  $('runText').textContent = `Frame ${done} of ${done > total ? done : total}, ${span((Math.max(0, total - done) * perFrame) / 1000)} left`;
}

async function track(): Promise<void> {
  if (!clip || !engine) return;
  const c = clip;
  const model = engine;
  const first = retapAt ?? 0;
  const old = project.shots;
  const expected = retapAt === null ? framesToTrack() : old.length - first;
  const followed = { a: tapped('a'), b: tapped('b') };
  const people = Number(followed.a) + Number(followed.b);
  openRun('Starting', 'Stop here');
  status('Tracking');
  if (retapAt === null) project = new Project();
  else project.forgetUndo();
  const target = project;

  const total: number[] = [];
  const read: number[] = [];
  const follow: number[] = [];
  let index = first;
  let drawn = 0;
  await awake(async () => {
    model.start(taps);
    let mark = performance.now();
    const step = async (picture: HTMLCanvasElement | OffscreenCanvas, time: number) => {
      read.push(performance.now() - mark);
      if (index % 10 === 0) stage(`tracking, frame ${index + 1} of ${c.sourceWidth}x${c.sourceHeight} ${c.codec}`);
      const masks = await model.next(picture);
      follow.push(model.took);
      target.add(index++, time, masks, followed);
      total.push(performance.now() - mark);
      // The preview is only refreshed now and then: drawing it costs time too.
      if (performance.now() - drawn > 400) {
        drawCensored(ctx, picture, masks, { ...look(), outlines: true });
        progress(index - first, expected, median(total.slice(-15)) * 1.1);
        drawn = performance.now();
        await new Promise((r) => setTimeout(r));
      }
      mark = performance.now();
    };
    if (retapAt === null) {
      for await (const f of c.frames(stillTime, c.start + Number(to.value) + 0.001)) {
        await step(f.canvas, f.time);
        if (stopRequested) break;
      }
    } else {
      const times = old.slice(first).map((s) => s.time);
      let i = 0;
      for await (const picture of c.at(times)) {
        const time = times[i++];
        if (picture) await step(picture, time);
        else index++;
        if (stopRequested) break;
      }
    }
  });
  if (!project.shots.length) throw new Error('No frames could be read from this part of the video.');
  pace = median(total.slice(3)) * 1.1 || pace;
  describeSpeed(total, read, follow, people, c);
  scrub.max = String(project.shots.length - 1);
  scrub.value = String(first);
  retapAt = null;
  openResult();
}

function describeSpeed(total: number[], read: number[], follow: number[], people: number, c: Clip): void {
  const skip = total.length > 12 ? 5 : 0;
  const mid = median(total.slice(skip));
  const third = Math.max(1, Math.floor((total.length - skip) / 3));
  const rows: [string, string][] = [
    ['Each frame', ms(mid)],
    ['A 1-minute video at 30 fps', span((1800 * mid) / 1000)],
    ['People tracked', String(people)],
    ['Reading the video', ms(median(read.slice(skip)))],
    ['Following the people', ms(median(follow.slice(skip)))],
    ['Start of clip, end of clip', `${ms(median(total.slice(skip, skip + third)))}, ${ms(median(total.slice(-third)))}`],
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
  const g = engine!.gpuLog;
  report = [
    `Censor ${VERSION}, ${mode}`,
    ...rows.map(([k, v]) => `${k}: ${v}`),
    `Frames: ${total.length}, A not found in: ${project.shots.filter((s) => !s.a).length}`,
    `Model start: ${ms(loadMs)}, GPU errors: ${g ? [g.errorCount, ...g.errors].join(' | ') : 'none, no GPU'}`,
    `Video: ${c.sourceWidth}x${c.sourceHeight} ${c.codec} ${c.fps.toFixed(1)} fps`,
    navigator.userAgent,
  ].join('\n');
}

// ---- Reviewing --------------------------------------------------------------------------------------------------

function refreshLook(): void {
  $('blockBox').hidden = picked('style') !== 'mosaic';
  $('blurBox').hidden = !blurOn();
  $('brushBlur').hidden = !blurOn();
  if (!blurOn() && picked('brush') === '3') document.querySelector<HTMLInputElement>('input[name=brush][value="1"]')!.checked = true;
}

function openResult(): void {
  show('result');
  status('Check, then export');
  $<HTMLInputElement>('blurOn').disabled = !project.hasB;
  $('blurHint').hidden = project.hasB;
  $('blurNote').hidden = !project.hasB;
  refreshLook();
  refreshLost();
  void drawShot();
}

/** Yellow: nothing hidden. Dim yellow: a short gap covered from its neighbours. */
function refreshLost(): void {
  const strip = $<HTMLCanvasElement>('strip');
  const n = project.shots.length;
  strip.width = n;
  const s = strip.getContext('2d')!;
  let open = 0;
  let covered = 0;
  for (let i = 0; i < n; i++) {
    const lost = project.isLost(i);
    const ok = project.isCovered(i);
    if (!ok) open++;
    else if (lost) covered++;
    s.fillStyle = !ok ? '#ffc857' : lost ? '#8a7440' : project.shots[i].paint ? '#ff6b4a' : '#4a4a52';
    s.fillRect(i, 0, 1, 10);
  }
  let withoutB = 0;
  if (blurOn()) for (let i = 0; i < n; i++) if (!project.masks(i).b) withoutB++;
  $('lostBox').hidden = !open && !covered && !withoutB;
  $('lostNext').hidden = !open;
  $('lost').textContent = [
    open && `Nothing is hidden in ${open} of ${n} frames, yellow in the bar, because Person A was not found. That is fine if A is out of the picture.`,
    withoutB && `Person B was not found in ${withoutB} ${withoutB === 1 ? 'frame' : 'frames'}, so everything is blurred there.`,
    covered && `${covered} more ${covered === 1 ? 'frame is' : 'frames are'} covered using the frames around ${covered === 1 ? 'it' : 'them'}.`,
  ]
    .filter(Boolean)
    .join(' ');
}

const blurOn = () => $<HTMLInputElement>('blurOn').checked && project.hasB;

function look(): Look {
  return {
    style: picked('style') as Look['style'],
    margin: Number($<HTMLInputElement>('margin').value),
    blocks: BLOCKS[Number($<HTMLInputElement>('blocks').value)],
    blur: blurOn() ? Number($<HTMLInputElement>('blur').value) : 0,
    outlines: panel === 'brush' || $<HTMLInputElement>('outlines').checked,
  };
}

/** The picture now on screen, kept so that a brush stroke or a new look needs no new read. */
const current = document.createElement('canvas');
let currentIndex = -1;
let drawing = false;
let redraw = false;
async function drawShot(): Promise<void> {
  if (drawing) {
    redraw = true;
    return;
  }
  drawing = true;
  try {
    do {
      redraw = false;
      const i = Number(scrub.value);
      const shot = project.shots[i];
      if (!shot || !clip) break;
      if (currentIndex !== i) {
        const f = await clip.frameAt(shot.time);
        if (!f) break;
        current.width = clip.width;
        current.height = clip.height;
        current.getContext('2d')!.drawImage(f.canvas, 0, 0);
        currentIndex = i;
      }
      if (panel === 'result' || panel === 'brush') drawCensored(ctx, current, withStroke(project.masks(i)), look());
    } while (redraw);
  } catch (e) {
    fail(e, 'This frame could not be read');
  } finally {
    drawing = false;
  }
}

let playing = false;
async function play(): Promise<void> {
  if (playing) {
    playing = false;
    return;
  }
  if (!clip) return;
  playing = true;
  $('play').textContent = 'Pause';
  const { shots } = project;
  if (Number(scrub.value) >= shots.length - 1) scrub.value = '0';
  const first = Number(scrub.value);
  const zero = performance.now();
  let i = first;
  try {
    for await (const picture of clip.at(shots.slice(first).map((s) => s.time))) {
      if (!playing) break;
      const due = zero + (shots[i].time - shots[first].time) * 1000;
      const late = performance.now() - due;
      // Late frames are skipped, but never more than a few in a row.
      if (picture && (late < 60 || i % 4 === 0)) {
        if (late < 0) await new Promise((r) => setTimeout(r, -late));
        if (!playing) break;
        drawCensored(ctx, picture, project.masks(i), look());
        scrub.value = String(i);
        await new Promise(requestAnimationFrame);
      }
      i++;
    }
  } catch (e) {
    fail(e, 'Playback stopped');
  }
  playing = false;
  currentIndex = -1;
  $('play').textContent = 'Play';
  if (panel === 'result' || panel === 'brush') void drawShot();
}

function jump(index: number): void {
  playing = false;
  scrub.value = String(Math.max(0, Math.min(project.shots.length - 1, index)));
  void drawShot();
}

// ---- Brush ------------------------------------------------------------------------------------------------------

let stroke: Uint8Array | null = null;
let lastPoint: [number, number] | null = null;

function withStroke(m: FrameMasks): FrameMasks {
  if (!stroke) return m;
  const paint = m.paint ?? new Int8Array(MASK * MASK);
  for (let i = 0; i < stroke.length; i++) if (stroke[i]) paint[i] = stroke[i];
  return { ...m, paint };
}

function dab(x: number, y: number): void {
  if (!stroke) return;
  const value = Number(picked('brush'));
  const radius = Number($<HTMLInputElement>('size').value) / 200; // of the longer side
  const long = Math.max(view.width, view.height);
  const rx = Math.max(0.6, (radius * long * MASK) / view.width);
  const ry = Math.max(0.6, (radius * long * MASK) / view.height);
  const [px, py] = lastPoint ?? [x, y];
  const steps = Math.max(1, Math.ceil(Math.hypot(((x - px) * MASK) / rx, ((y - py) * MASK) / ry) * 2));
  for (let s = 1; s <= steps; s++) {
    const cx = (px + ((x - px) * s) / steps) * MASK - 0.5;
    const cy = (py + ((y - py) * s) / steps) * MASK - 0.5;
    for (let j = Math.max(0, Math.ceil(cy - ry)); j <= Math.min(MASK - 1, cy + ry); j++)
      for (let i = Math.max(0, Math.ceil(cx - rx)); i <= Math.min(MASK - 1, cx + rx); i++)
        if (((i - cx) / rx) ** 2 + ((j - cy) / ry) ** 2 <= 1) stroke[j * MASK + i] = value;
  }
  lastPoint = [x, y];
  void drawShot();
}

let press: [number, number] | null = null;
const zoom = new Zoom(view, $('stage'), {
  active: () => panel === 'mark' || panel === 'brush',
  down(x, y) {
    if (panel === 'mark') press = [x, y];
    else {
      playing = false;
      stroke = new Uint8Array(MASK * MASK);
      lastPoint = null;
      dab(x, y);
    }
  },
  move(x, y) {
    if (panel === 'brush') dab(x, y);
  },
  up() {
    if (panel === 'mark') {
      if (!press || seeking || taps.length >= MAX_TAPS) return;
      taps.push({ who: picked('who') as Who, x: press[0], y: press[1] });
      press = null;
      refreshMarks();
    } else if (stroke) {
      project.paint(Number(scrub.value), Number($<HTMLSelectElement>('span').value), stroke);
      stroke = null;
      $<HTMLButtonElement>('brushUndo').disabled = false;
      refreshLost();
      void drawShot();
    }
  },
  cancel() {
    press = null;
    stroke = null;
    if (panel === 'brush') void drawShot();
  },
});

// ---- Export -----------------------------------------------------------------------------------------------------

let resultFile: File | null = null;
let resultUrl = '';
function releaseResult(): void {
  $<HTMLVideoElement>('result').removeAttribute('src');
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = '';
  resultFile = null;
}

async function runExport(): Promise<void> {
  if (!clip) return;
  const c = clip;
  const settings = look();
  playing = false;
  releaseResult();
  openRun('Starting', 'Cancel export');
  status('Exporting');
  const start = performance.now();
  let shown = 0;
  const blob = await awake(() =>
    exportVideo(c, project, {
      look: settings,
      sound: picked('sound') === 'on',
      stopped: () => stopRequested,
      onProgress(done, total) {
        if (done % 10 === 1) stage(`exporting, frame ${done} of ${total}`);
        if (performance.now() - shown < 250) return;
        shown = performance.now();
        progress(done, total, (shown - start) / done);
      },
    }),
  );
  if (!blob) return openResult();
  resultFile = new File([blob], 'censored.mp4', { type: 'video/mp4' });
  resultUrl = URL.createObjectURL(blob);
  $<HTMLVideoElement>('result').src = resultUrl;
  $('doneText').textContent = `${(blob.size / 1e6).toFixed(1)} MB, made in ${span((performance.now() - start) / 1000)}. Watch it once before you share it. Location and other details from the original file are not in it.`;
  status('Done');
  show('done');
}

async function save(): Promise<void> {
  if (!resultFile) return;
  if (navigator.canShare?.({ files: [resultFile] })) {
    try {
      await navigator.share({ files: [resultFile] });
      return;
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
    }
  }
  const a = document.createElement('a');
  a.href = resultUrl;
  a.download = resultFile.name;
  a.click();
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

const on = (id: string, type: string, f: (e: Event) => void) => $(id).addEventListener(type, f);
on('from', 'input', () => {
  if (Number(to.value) < Number(from.value) + 0.2) to.value = String(Number(from.value) + 0.2);
  if (Number(to.value) < Number(from.value) + 0.2) from.value = String(Math.max(0, Number(to.value) - 0.2));
  $('fromOut').textContent = clock(Number(from.value));
  void goTo(clip!.start + Number(from.value));
});
on('to', 'input', () => {
  if (Number(to.value) < Number(from.value) + 0.2) to.value = String(Number(from.value) + 0.2);
  drawMark();
});
on('undo', 'click', () => { taps.pop(); refreshMarks(); });
on('clear', 'click', () => { taps = []; refreshMarks(); });
on('track', 'click', () => {
  markVersion++; // drop outline jobs still waiting
  exclusive(track).catch((e) => fail(e, 'Tracking stopped'));
});
on('back', 'click', () => {
  markVersion++;
  if (retapAt === null) return show('pick');
  retapAt = null;
  openResult();
});
on('stop', 'click', () => (stopRequested = true));
on('play', 'click', () => void play());
on('prev', 'click', () => jump(Number(scrub.value) - 1));
on('next', 'click', () => jump(Number(scrub.value) + 1));
on('scrub', 'input', () => jump(Number(scrub.value)));
on('lostNext', 'click', () => {
  const n = project.shots.length;
  for (let k = 1; k <= n; k++) {
    const i = (Number(scrub.value) + k) % n;
    if (!project.isCovered(i)) return jump(i);
  }
});
on('brush', 'click', () => {
  playing = false;
  $<HTMLButtonElement>('brushUndo').disabled = !project.canUndo;
  status('Fix by brush');
  show('brush');
  void drawShot();
});
on('brushUndo', 'click', () => {
  const i = project.undo();
  $<HTMLButtonElement>('brushUndo').disabled = !project.canUndo;
  refreshLost();
  if (i !== null) jump(i);
});
on('brushDone', 'click', openResult);
on('retap', 'click', () => {
  playing = false;
  retapAt = Number(scrub.value);
  openMark();
  void goTo(project.shots[retapAt].time);
});
for (const el of document.querySelectorAll('input[name=style], #outlines, #blurOn'))
  el.addEventListener('change', () => {
    refreshLook();
    refreshLost();
    void drawShot();
  });
on('blocks', 'input', () => void drawShot());
on('blur', 'input', () => void drawShot());
on('margin', 'input', () => {
  $('marginOut').textContent = $<HTMLInputElement>('margin').value;
  void drawShot();
});
on('export', 'click', () => {
  runExport().catch((e) => fail(e, 'The export stopped'));
});
on('save', 'click', () => void save());
on('doneBack', 'click', () => {
  $<HTMLVideoElement>('result').pause();
  openResult();
});
on('copy', 'click', (e) => void copy(e.currentTarget as HTMLElement));
on('errCopy', 'click', (e) => void copy(e.currentTarget as HTMLElement));
on('errBack', 'click', openResult);
on('reload', 'click', () => location.reload());
on('other', 'click', () => {
  playing = false;
  show('pick');
});
on('file', 'change', (e) => {
  const input = e.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) void choose(file);
});

// ---- Self-test --------------------------------------------------------------------------------------------------

function showResults(now = ''): void {
  const done = describe(savedResults());
  $('testText').textContent = [done, now].filter(Boolean).join('\n\n') || 'Tries three ways of running the tracker on this phone.';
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
