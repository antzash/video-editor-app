/** Reads frames from a video on the device with WebCodecs. Nothing is uploaded. */
import { ALL_FORMATS, BlobSource, CanvasSink, Input } from 'mediabunny';

const LONGEST = 1280;
export const MAX_FPS = 30;

export interface Clip {
  name: string;
  width: number;
  height: number;
  sourceSize: string;
  codec: string;
  start: number;
  duration: number;
  fps: number;
  frameAt(time: number): Promise<{ canvas: HTMLCanvasElement | OffscreenCanvas; time: number } | null>;
  /** Frames from start, at most MAX_FPS a second. */
  frames(start: number, seconds: number): AsyncGenerator<{ canvas: HTMLCanvasElement | OffscreenCanvas; time: number }>;
  close(): void;
}

export async function openClip(file: File): Promise<Clip> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error('No video found in this file.');
  const codec = (await track.getCodec()) ?? 'unknown';
  if (!(await track.canDecode())) throw new Error(`This browser cannot decode this video (${codec}).`);
  const w = await track.getDisplayWidth();
  const h = await track.getDisplayHeight();
  const k = Math.min(1, LONGEST / Math.max(w, h));
  const width = Math.round((w * k) / 2) * 2;
  const height = Math.round((h * k) / 2) * 2;
  const start = await track.getFirstTimestamp();
  const end = await track.computeDuration();
  const { averagePacketRate } = await track.computePacketStats(120);
  const make = () => new CanvasSink(track, { width, height, fit: 'fill', poolSize: 2 });
  const still = make();

  return {
    name: file.name,
    width,
    height,
    sourceSize: `${w}x${h}`,
    codec,
    start,
    duration: end - start,
    fps: averagePacketRate,
    async frameAt(time) {
      const f = await still.getCanvas(Math.max(time, start));
      return f && { canvas: f.canvas, time: f.timestamp };
    },
    async *frames(from, seconds) {
      let next = from;
      for await (const f of make().canvases(from, from + seconds)) {
        if (f.timestamp < next - 0.004) continue;
        next = Math.max(next + 1 / MAX_FPS, f.timestamp + 0.5 / MAX_FPS);
        yield { canvas: f.canvas, time: f.timestamp };
      }
    },
    close: () => input.dispose(),
  };
}
