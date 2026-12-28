/**
 * Follows people through a video with MediaPipe's Mask Tracker (EdgeTAM, half precision).
 *
 * It needs WebAssembly JSPI. Engines built the older way ("asyncify") make Safari's compiler use so much memory that
 * iOS closes the page (WebKit bug 304810), and a full-precision 1024 px model went over the same limit.
 */
import { FilesetResolver, MaskTracker, type ObjectSelection } from '@mediapipe/tasks-vision';
import { openGpu, type Gpu, type GpuLog } from './gpu';
import { MASK, type FrameMasks } from './censor';
import { MODES, type Mode } from './models';

export type Who = 'a' | 'b';
/** A tap in 0..1 video coordinates. */
export interface Tap { who: Who; x: number; y: number }

const ID: Record<Who, number> = { a: 1, b: 2 };
const MAX_POINTS = 8;

/** A tap on one person also tells the tracker "not this" about the other. */
function selection(taps: Tap[], who: Who): ObjectSelection {
  const pick = (own: boolean) => taps.filter((t) => (t.who === who) === own).map(({ x, y }) => ({ x, y }));
  const positivePoints = pick(true).slice(-MAX_POINTS);
  const room = MAX_POINTS - positivePoints.length;
  return { positivePoints, negativePoints: room ? pick(false).slice(-room) : [] };
}

/**
 * Averages the tracker's mask into MASK x MASK cells: +127 fully inside, -127 fully outside, 0 on the edge.
 * Null when the person is not there.
 */
export function toCells(mask: ImageData | undefined): Int8Array | null {
  if (!mask) return null;
  const { width: w, height: h, data } = mask;
  // The mask is either cut out in the alpha channel or white on black.
  let channel = 0;
  for (let i = 3; i < data.length; i += 4)
    if (data[i] < 128) {
      channel = 3;
      break;
    }
  const sum = new Float32Array(MASK * MASK);
  const count = new Float32Array(MASK * MASK);
  let any = false;
  if (w >= MASK && h >= MASK) {
    for (let y = 0; y < h; y++) {
      const row = ((y * MASK / h) | 0) * MASK;
      for (let x = 0; x < w; x++) {
        const cell = row + ((x * MASK / w) | 0);
        const v = data[(y * w + x) * 4 + channel];
        sum[cell] += v;
        count[cell]++;
        if (v > 127) any = true;
      }
    }
  } else {
    for (let y = 0; y < MASK; y++)
      for (let x = 0; x < MASK; x++) {
        const v = data[(((y * h / MASK) | 0) * w + ((x * w / MASK) | 0)) * 4 + channel];
        sum[y * MASK + x] = v;
        count[y * MASK + x] = 1;
        if (v > 127) any = true;
      }
  }
  if (!any) return null;
  return Int8Array.from(sum, (v, i) => Math.round((v / count[i] / 255) * 254 - 127));
}

export class Engine {
  /** Milliseconds the last frame took inside the tracker. */
  took = 0;
  maskSize = '';
  private clock = 0;

  /** The tracker's own confidence in person A on the last frame, for reports. */
  scoreA = NaN;

  private constructor(private tracker: MaskTracker, readonly mode: Mode, private gpu: Gpu | null) {}

  get gpuLog(): GpuLog | null {
    return this.gpu?.log ?? null;
  }

  static async create(model: Uint8Array, mode: Mode): Promise<Engine> {
    const files = await FilesetResolver.forMaskTracker(new URL('./engine', document.baseURI).href);
    const gpu = MODES[mode].delegate === 'GPU' ? await openGpu(mode !== 'gpu512full') : null;
    try {
      const tracker = await MaskTracker.createFromOptions(files, {
        baseOptions: { modelAssetBuffer: model, delegate: MODES[mode].delegate },
        maskType: 'OBJECT_MASKS',
        ...(gpu ? { gpuOptions: { device: gpu.device } } : {}),
      });
      return new Engine(tracker, mode, gpu);
    } catch (e) {
      const seen = gpu?.log.errors.join(' | ');
      gpu?.device.destroy();
      throw seen ? new Error(`${e instanceof Error ? e.message : String(e)} [${seen}]`) : e;
    }
  }

  /** Forgets everyone and starts again from these taps, which belong to the next frame given to `next`. */
  start(taps: Tap[]): void {
    this.tracker.reset();
    for (const who of ['a', 'b'] as const)
      if (taps.some((t) => t.who === who)) this.tracker.addObject(ID[who], selection(taps, who));
  }

  async next(frame: HTMLCanvasElement | OffscreenCanvas): Promise<FrameMasks> {
    const start = performance.now();
    this.clock += 33;
    const { objects } = await this.tracker.trackForVideo(frame, this.clock);
    this.took = performance.now() - start;
    this.scoreA = objects.find((p) => p.id === ID.a)?.score ?? NaN;
    const get = (who: Who) => {
      const o = objects.find((p) => p.id === ID[who]);
      if (o?.mask) this.maskSize = `${o.mask.width}x${o.mask.height}`;
      return o && o.score > 0 ? toCells(o.mask) : null;
    };
    return { a: get('a'), b: get('b') };
  }

  close(): void {
    this.tracker.close();
    this.gpu?.device.destroy();
  }
}
