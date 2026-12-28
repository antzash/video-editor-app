/**
 * EdgeTAM video tracking on ONNX Runtime Web.
 *
 * The model is four graphs; the steps between them (layouts, positions, the memory bank) follow
 * jutsuhq/edgetam-onnx (MIT), which mirrors transformers' EdgeTamVideoModel:
 *
 *   seed:  encode -> decode(features + "no memory" embedding, taps) -> remember(prompted)
 *   step:  encode -> attend(features, memory bank) -> decode(no taps)  -> remember
 *
 * One encoder pass per frame is shared by every tracked person.
 */
// The JSPI build, on purpose. The default WebGPU build ("asyncify") makes Safari's WebAssembly compiler use so much
// memory that iOS ends the page: WebKit bug 304810.
import * as ort from 'onnxruntime-web/jspi';
import constants from './constants.json';
import type { GraphName, GraphSource } from './models';

export const SIDE = 1024;
export const MASK = 256;
const TOKENS = 4096; // 64 x 64 image tokens
const DIM = 256;
const MEM = 64;
const BLOCK = 512; // tokens per remembered frame
const RECENT = 6; // remembered frames besides the seed
const POINTERS = 15; // object pointers besides the seed's

export type Backend = 'webgpu' | 'wasm';
/** A tap in 0..1 video coordinates; label 1 = on this person, 0 = not this person. */
export interface Tap { x: number; y: number; label: 0 | 1 }
export interface MaskResult {
  /** 256 x 256 logits, stretched over the frame; above 0 is the person. */
  logits: Float32Array;
  /** Above 0 while the person is in view. */
  score: number;
}
export interface Timing { encode: number; attend: number; decode: number; remember: number }

interface Encoded { feats0: ort.Tensor; feats1: ort.Tensor; feats2: Float32Array }
interface Memory { frame: number; tokens: Float32Array }

/** What the tracker remembers of one person. */
export class Track {
  seedTokens!: Float32Array;
  seedPointer!: Float32Array;
  recent: Memory[] = [];
  pointers: Float32Array[] = [];
  frame = 0;
}

const f32 = (data: Float32Array, dims: number[]) => new ort.Tensor('float32', data, dims);

/** [1, C, 64, 64] -> [4096, 1, C] */
function toSequence(map: Float32Array): Float32Array {
  const out = new Float32Array(TOKENS * DIM);
  for (let c = 0; c < DIM; c++) for (let i = 0, p = c * TOKENS; i < TOKENS; i++) out[i * DIM + c] = map[p + i];
  return out;
}

/** [.., 4096, C] -> [1, C, 64, 64] */
function toMap(seq: Float32Array): Float32Array {
  const out = new Float32Array(TOKENS * DIM);
  for (let c = 0; c < DIM; c++) for (let i = 0, p = c * TOKENS; i < TOKENS; i++) out[p + i] = seq[i * DIM + c];
  return out;
}

/** 1024 x 1024 -> 256 x 256, averaging each 4 x 4 square. */
function shrink(big: Float32Array): Float32Array<ArrayBuffer> {
  if (big.length !== SIDE * SIDE) throw new Error(`Unexpected mask size ${big.length}`);
  const out = new Float32Array(MASK * MASK);
  for (let y = 0; y < SIDE; y++)
    for (let x = 0; x < SIDE; x++) out[(y >> 2) * MASK + (x >> 2)] += big[y * SIDE + x] / 16;
  return out;
}

export class Tracker {
  timing: Timing = { encode: 0, attend: 0, decode: 0, remember: 0 };
  private encoded: Encoded | null = null;
  private imagePositions: Float32Array | null = null;
  private memoryPositions: Float32Array | null = null;
  private pixels = new Float32Array(3 * SIDE * SIDE);

  private constructor(
    private encoder: ort.InferenceSession,
    private decoder: ort.InferenceSession,
    private attention: ort.InferenceSession,
    private memory: ort.InferenceSession,
    readonly backend: Backend,
  ) {}

  static async create(
    source: GraphSource,
    backend: Backend,
    onStep: (name: GraphName) => void,
  ): Promise<Tracker> {
    ort.env.logLevel = 'error';
    ort.env.wasm.numThreads = 1; // GitHub Pages cannot send the headers that threads need.
    const gpu = backend === 'webgpu';
    const open = async (name: GraphName, onGpu: string[]) => {
      onStep(name);
      return ort.InferenceSession.create(await source(name), {
        executionProviders: gpu ? ['webgpu', 'wasm'] : ['wasm'],
        // Big tensors that only feed the next graph stay on the GPU.
        ...(gpu && onGpu.length
          ? { preferredOutputLocation: Object.fromEntries(onGpu.map((n) => [n, 'gpu-buffer' as const])) }
          : {}),
      });
    };
    const encoder = await open('vision_encoder', ['feats0', 'feats1']);
    const decoder = await open('mask_decoder', ['high_res_masks']);
    const attention = await open('memory_attention', []);
    const memory = await open('memory_encoder', []);
    return new Tracker(encoder, decoder, attention, memory, backend);
  }

  /** Runs the image encoder on a 1024 x 1024 frame. Everything after this works on that frame. */
  async encode(image: ImageData): Promise<void> {
    const start = performance.now();
    const px = image.data;
    const n = SIDE * SIDE;
    const mean = [0.485, 0.456, 0.406];
    const std = [0.229, 0.224, 0.225];
    for (let c = 0; c < 3; c++) {
      const k = 1 / (255 * std[c]);
      const b = mean[c] / std[c];
      for (let i = 0, p = c, o = c * n; i < n; i++, p += 4) this.pixels[o + i] = px[p] * k - b;
    }
    this.release();
    const wanted = ['feats0', 'feats1', 'feats2', ...(this.imagePositions ? [] : ['pos2'])];
    const out = await this.encoder.run({ pixel_values: f32(this.pixels, [1, 3, SIDE, SIDE]) }, wanted);
    if (!this.imagePositions) this.imagePositions = toSequence((await out.pos2.getData()) as Float32Array);
    this.encoded = {
      feats0: out.feats0,
      feats1: out.feats1,
      feats2: (await out.feats2.getData()) as Float32Array,
    };
    this.timing.encode = performance.now() - start;
    this.timing.attend = this.timing.decode = this.timing.remember = 0;
  }

  release(): void {
    this.encoded?.feats0.dispose();
    this.encoded?.feats1.dispose();
    this.encoded = null;
  }

  /** The mask the taps give on the encoded frame, without remembering it. */
  async preview(taps: Tap[]): Promise<MaskResult> {
    const { mask, highRes } = await this.decode(this.seedMap(), taps);
    highRes.dispose();
    return mask;
  }

  /** Starts following a person from taps on the encoded frame. */
  async seed(taps: Tap[]): Promise<{ track: Track; mask: MaskResult }> {
    const { mask, highRes, pointer } = await this.decode(this.seedMap(), taps);
    const track = new Track();
    track.seedTokens = await this.remember(highRes, true);
    track.seedPointer = pointer;
    return { track, mask };
  }

  /** Finds the person on the encoded frame, which must follow the last one. */
  async step(track: Track): Promise<MaskResult> {
    track.frame++;
    const features = await this.attend(track);
    const { mask, highRes, pointer } = await this.decode(features, []);
    const tokens = await this.remember(highRes, false);
    track.recent.push({ frame: track.frame, tokens });
    if (track.recent.length > RECENT) track.recent.shift();
    track.pointers.push(pointer);
    if (track.pointers.length > POINTERS) track.pointers.shift();
    return mask;
  }

  private current(): Encoded {
    if (!this.encoded) throw new Error('No frame has been encoded');
    return this.encoded;
  }

  private seedMap(): Float32Array {
    const map = this.current().feats2.slice();
    for (let c = 0; c < DIM; c++) {
      const add = constants.noMemory[c];
      for (let i = c * TOKENS, end = i + TOKENS; i < end; i++) map[i] += add;
    }
    return map;
  }

  private async attend(track: Track): Promise<Float32Array> {
    const start = performance.now();
    // Each remembered frame shares the same 512 positions plus a row for its age: 6 for the seed, k - 1 for k back.
    const slots = [
      { tokens: track.seedTokens, row: 6 },
      ...track.recent.map((m) => ({ tokens: m.tokens, row: track.frame - m.frame - 1 })),
    ];
    const spatial = new Float32Array(slots.length * BLOCK * MEM);
    const positions = new Float32Array(spatial.length);
    slots.forEach(({ tokens, row }, s) => {
      const at = s * BLOCK * MEM;
      spatial.set(tokens, at);
      const age = constants.temporal[row];
      for (let i = 0; i < BLOCK * MEM; i++) positions[at + i] = this.memoryPositions![i] + age[i % MEM];
    });
    const all = [track.seedPointer, ...track.pointers];
    const pointers = new Float32Array(all.length * DIM);
    all.forEach((p, i) => pointers.set(p, i * DIM));

    const out = await this.attention.run({
      current_vision_features: f32(toSequence(this.current().feats2), [TOKENS, 1, DIM]),
      current_vision_position_embeddings: f32(this.imagePositions!, [TOKENS, 1, DIM]),
      spatial_memory: f32(spatial, [slots.length * BLOCK, 1, MEM]),
      spatial_memory_position_embeddings: f32(positions, [slots.length * BLOCK, 1, MEM]),
      pointer_memory: f32(pointers, [all.length * 4, 1, MEM]),
      pointer_memory_position_embeddings: f32(new Float32Array(pointers.length), [all.length * 4, 1, MEM]),
    });
    const map = toMap((await out.conditioned_features.getData()) as Float32Array);
    this.timing.attend += performance.now() - start;
    return map;
  }

  private async decode(features: Float32Array, taps: Tap[]) {
    const start = performance.now();
    const { feats0, feats1 } = this.current();
    const n = Math.max(1, taps.length);
    const points = new Float32Array(n * 2);
    const labels = new Int32Array(n).fill(-1); // -1: no tap
    taps.forEach((t, i) => {
      points[i * 2] = t.x * SIDE;
      points[i * 2 + 1] = t.y * SIDE;
      labels[i] = t.label;
    });
    const out = await this.decoder.run({
      feats0,
      feats1,
      feats2: f32(features, [1, DIM, 64, 64]),
      input_points: f32(points, [1, 1, n, 2]),
      input_labels: new ort.Tensor('int32', labels, [1, 1, n]),
    });
    const score = ((await out.object_score_logits.getData()) as Float32Array)[0];
    let logits = ((await out.pred_masks.getData()) as Float32Array).slice();
    // Should the small mask come as several candidates, use the chosen one at full size instead.
    if (logits.length !== MASK * MASK) logits = shrink((await out.high_res_masks.getData()) as Float32Array);
    const pointer = ((await out.object_pointer.getData()) as Float32Array).slice();
    this.timing.decode += performance.now() - start;
    return { mask: { logits, score }, highRes: out.high_res_masks, pointer };
  }

  private async remember(highRes: ort.Tensor, prompted: boolean): Promise<Float32Array> {
    const start = performance.now();
    const out = await this.memory.run({
      vision_features: f32(this.current().feats2, [1, DIM, 64, 64]),
      pred_masks_high_res: highRes,
      is_mask_from_pts: new ort.Tensor('bool', new Uint8Array([prompted ? 1 : 0]), [1]),
    });
    highRes.dispose();
    this.memoryPositions ??= ((await out.memory_pos_enc.getData()) as Float32Array).slice();
    const tokens = ((await out.memory_tokens.getData()) as Float32Array).slice();
    this.timing.remember += performance.now() - start;
    return tokens;
  }
}
