/** Reads frames from a video on the device with WebCodecs. Nothing is uploaded. */
import { ALL_FORMATS, BlobSource, CanvasSink, Input, type InputAudioTrack } from 'mediabunny';

const LONGEST = 1280;
export const MAX_FPS = 30;
/** Asking slightly late makes sure rounding never returns the frame before. */
const NUDGE = 0.0005;

type Canvas = HTMLCanvasElement | OffscreenCanvas;
export interface Frame { canvas: Canvas; time: number }

export interface Clip {
  /** Size used for tracking and preview. */
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  codec: string;
  start: number;
  duration: number;
  fps: number;
  frameAt(time: number): Promise<Frame | null>;
  /** Frames from `from` up to `to`, at most MAX_FPS a second. */
  frames(from: number, to: number): AsyncGenerator<Frame>;
  /** Exactly these frames, in order. */
  at(times: number[], width?: number, height?: number): AsyncGenerator<Canvas | null>;
  audioTrack(): Promise<InputAudioTrack | null>;
  close(): void;
}

export async function openClip(file: File): Promise<Clip> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error('No video found in this file.');
  const codec = (await track.getCodec()) ?? 'unknown';
  if (!(await track.canDecode())) throw new Error(`This browser cannot decode this video (${codec}).`);
  const sourceWidth = await track.getDisplayWidth();
  const sourceHeight = await track.getDisplayHeight();
  const k = Math.min(1, LONGEST / Math.max(sourceWidth, sourceHeight));
  const width = Math.round((sourceWidth * k) / 2) * 2;
  const height = Math.round((sourceHeight * k) / 2) * 2;
  const start = await track.getFirstTimestamp();
  const end = await track.computeDuration();
  const { averagePacketRate } = await track.computePacketStats(120);
  const sink = (w = width, h = height) => new CanvasSink(track, { width: w, height: h, fit: 'fill', poolSize: 2 });
  const still = sink();

  return {
    width,
    height,
    sourceWidth,
    sourceHeight,
    codec,
    start,
    duration: end - start,
    fps: averagePacketRate,
    async frameAt(time) {
      const f = await still.getCanvas(Math.max(time, start) + NUDGE);
      return f && { canvas: f.canvas, time: f.timestamp };
    },
    async *frames(from, to) {
      let next = from;
      for await (const f of sink().canvases(from + NUDGE, to)) {
        if (f.timestamp < next - 0.004) continue;
        next = Math.max(next + 1 / MAX_FPS, f.timestamp + 0.5 / MAX_FPS);
        yield { canvas: f.canvas, time: f.timestamp };
      }
    },
    async *at(times, w, h) {
      for await (const f of sink(w, h).canvasesAtTimestamps(times.map((t) => t + NUDGE))) yield f?.canvas ?? null;
    },
    audioTrack: () => input.getPrimaryAudioTrack(),
    close: () => input.dispose(),
  };
}
