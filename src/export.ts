/** Writes the censored clip as an MP4 on the device. Nothing from the original file's metadata is copied. */
import {
  AudioSampleSink,
  AudioSampleSource,
  BufferTarget,
  CanvasSource,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  Mp4OutputFormat,
  Output,
  getFirstEncodableVideoCodec,
} from 'mediabunny';
import { drawCensored, type Look } from './censor';
import type { Project } from './project';
import type { Clip } from './video';

const LONGEST = 1920;

export interface ExportOptions {
  look: Look;
  sound: boolean;
  onProgress(done: number, total: number): void;
  stopped(): boolean;
}

/** Returns null when stopped. */
export async function exportVideo(clip: Clip, project: Project, o: ExportOptions): Promise<Blob | null> {
  const { shots } = project;
  const k = Math.min(1, LONGEST / Math.max(clip.sourceWidth, clip.sourceHeight));
  const width = Math.round((clip.sourceWidth * k) / 2) * 2;
  const height = Math.round((clip.sourceHeight * k) / 2) * 2;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;

  const bitrate = Math.round(Math.min(12e6, width * height * 30 * 0.13));
  const codec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9'], { width, height, bitrate });
  if (!codec) throw new Error('This browser cannot write video at this size.');

  const format = new Mp4OutputFormat({ fastStart: 'in-memory' });
  const target = new BufferTarget();
  const output = new Output({ format, target });
  const video = new CanvasSource(canvas, { codec, bitrate, keyFrameInterval: 2 });
  output.addVideoTrack(video);

  const zero = shots[0].time;
  const step = shots.length > 1 ? (shots.at(-1)!.time - zero) / (shots.length - 1) : 1 / 30;
  const end = shots.at(-1)!.time + step;
  const audio = o.sound ? await openSound(clip, output, format, zero, end) : null;
  await output.start();

  try {
    let i = 0;
    for await (const frame of clip.at(shots.map((s) => s.time), width, height)) {
      if (o.stopped()) {
        await output.cancel();
        return null;
      }
      const shot = shots[i];
      // A frame that cannot be read is left out: the one before it stays on screen, already censored.
      if (frame) {
        drawCensored(ctx, frame, project.masks(i), { ...o.look, outlines: false });
        const until = shots[i + 1]?.time ?? end;
        await video.add(shot.time - zero, until - shot.time);
      }
      await audio?.upTo(shot.time - zero);
      i++;
      o.onProgress(i, shots.length);
      await new Promise((r) => setTimeout(r));
    }
    await audio?.upTo(Infinity);
    await output.finalize();
  } catch (e) {
    await output.cancel().catch(() => {});
    throw e;
  }
  return new Blob([target.buffer!], { type: 'video/mp4' });
}

interface Sound { upTo(time: number): Promise<void> }

async function openSound(clip: Clip, output: Output, format: Mp4OutputFormat, zero: number, end: number): Promise<Sound | null> {
  const track = await clip.audioTrack();
  if (!track) return null;
  const codec = await track.getCodec();

  if (codec && format.getSupportedAudioCodecs().includes(codec)) {
    // Copied as it is, so no quality is lost.
    const config = await track.getDecoderConfig();
    const source = new EncodedAudioPacketSource(codec);
    output.addAudioTrack(source);
    const sink = new EncodedPacketSink(track);
    const first = (await sink.getPacket(zero)) ?? (await sink.getFirstPacket());
    const packets = first ? sink.packets(first) : null;
    let held = packets ? (await packets.next()).value ?? null : null;
    let begun = false;
    return {
      async upTo(time) {
        while (held && held.timestamp < end && held.timestamp - zero <= time) {
          if (held.timestamp >= zero) {
            await source.add(held.clone({ timestamp: held.timestamp - zero }), begun ? undefined : { decoderConfig: config ?? undefined });
            begun = true;
          }
          held = (await packets!.next()).value ?? null;
        }
        if (time === Infinity) await packets?.return();
      },
    };
  }

  if (!(await track.canDecode())) throw new Error('The sound in this video cannot be read. Choose "No sound" and export again.');
  const source = new AudioSampleSource({ codec: 'aac', bitrate: 160_000 });
  output.addAudioTrack(source);
  const samples = new AudioSampleSink(track).samples(zero, end);
  let held = (await samples.next()).value ?? null;
  return {
    async upTo(time) {
      while (held && held.timestamp - zero <= time) {
        held.setTimestamp(Math.max(0, held.timestamp - zero));
        await source.add(held);
        held.close();
        held = (await samples.next()).value ?? null;
      }
      if (time === Infinity) await samples.return();
    },
  };
}
