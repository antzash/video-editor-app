/** Fetches the EdgeTAM graphs once from a pinned revision and keeps them in the browser's Cache Storage. */

const REVISION = '8ca3d3e4169938e65b552cdf14542fde25e8badb';
const BASE: string =
  import.meta.env.VITE_MODEL_BASE ??
  `https://huggingface.co/jax-image-tools/edgetam-video-onnx/resolve/${REVISION}/`;
const CACHE = `edgetam-${REVISION.slice(0, 8)}`;

export const GRAPHS = ['vision_encoder', 'mask_decoder', 'memory_attention', 'memory_encoder'] as const;
export type GraphName = (typeof GRAPHS)[number];

/** Approximate bytes, used for the progress bar until the server states the real size. */
const APPROX: Record<GraphName, number> = {
  vision_encoder: 18.9e6,
  mask_decoder: 17.0e6,
  memory_attention: 19.9e6,
  memory_encoder: 6.4e6,
};

const url = (name: GraphName) => new URL(`${name}.onnx`, new URL(BASE, location.href)).href;

async function openCache(): Promise<Cache | null> {
  try {
    return await caches.open(CACHE);
  } catch {
    return null; // Private browsing can refuse storage; the model is then downloaded each visit.
  }
}

export async function modelsAreCached(): Promise<boolean> {
  const cache = await openCache();
  if (!cache) return false;
  const hits = await Promise.all(GRAPHS.map((g) => cache.match(url(g))));
  return hits.every(Boolean);
}

/** Reads one graph's bytes. Only graphs the cache refused are held in memory, so starting the model stays small. */
export type GraphSource = (name: GraphName) => Promise<Uint8Array>;

export async function loadModels(onProgress: (fraction: number) => void): Promise<GraphSource> {
  const cache = await openCache();
  const done: Record<string, number> = {};
  const size: Record<string, number> = { ...APPROX };
  const report = () => {
    const total = GRAPHS.reduce((s, g) => s + size[g], 0);
    onProgress(Math.min(1, GRAPHS.reduce((s, g) => s + (done[g] ?? 0), 0) / total));
  };

  const held = new Map<GraphName, Uint8Array>();
  for (const name of GRAPHS) {
    if (await cache?.match(url(name))) {
      done[name] = size[name];
      report();
      continue;
    }
    const res = await fetch(url(name), { credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!res.ok || !res.body) throw new Error(`Model download failed (${name}: HTTP ${res.status})`);
    const stated = Number(res.headers.get('content-length'));
    if (stated > 0) size[name] = stated;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let bytes = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      chunks.push(value);
      bytes += value.length;
      done[name] = bytes;
      report();
    }
    const blob = new Blob(chunks);
    try {
      if (!cache) throw new Error('no cache');
      await cache.put(url(name), new Response(blob));
    } catch {
      held.set(name, new Uint8Array(await blob.arrayBuffer()));
    }
    done[name] = size[name] = bytes;
    report();
  }
  void navigator.storage?.persist?.().catch(() => false);
  return async (name) => {
    const data = held.get(name);
    held.delete(name);
    if (data) return data;
    const hit = await cache?.match(url(name));
    if (!hit) throw new Error(`The browser dropped part of the model (${name}). Reload to download it again.`);
    return new Uint8Array(await hit.arrayBuffer());
  };
}
