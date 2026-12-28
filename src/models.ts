/** The tracking models: downloaded once, checked against their published SHA-256, kept in Cache Storage. */

const BASE: string =
  import.meta.env.VITE_MODEL_BASE ??
  'https://huggingface.co/litert-community/MediaPipe-MaskTracker-EdgeTAM/resolve/main/';
const CACHE = 'edgetam-mediapipe-1';

const S512 = {
  file: 'edgetam_S512_m2_fp16.task',
  bytes: 36_718_439,
  sha256: '7db57811cc546e85f6437bf84f99b32ed9d01da563e202fd9148124246aa8c5e',
};
const S1024 = {
  file: 'edgetam_S1024_m2_fp16.task',
  bytes: 45_524_584,
  sha256: '796b63ffc499f8efa3d00dba26da165102d50a385083794e9f627f7f5c522fe9',
};

export const MODES = {
  gpu512: { label: 'Standard', delegate: 'GPU', model: S512 },
  gpu1024: { label: 'Fine', delegate: 'GPU', model: S1024 },
  gpu512full: { label: 'Standard, full precision', delegate: 'GPU', model: S512 },
  cpu512: { label: 'Processor only', delegate: 'CPU', model: S512 },
} as const;
export type Mode = keyof typeof MODES;
export const isMode = (v: string | null): v is Mode => v !== null && v in MODES;

const url = (mode: Mode) => new URL(MODES[mode].model.file, new URL(BASE, location.href)).href;

async function openCache(): Promise<Cache | null> {
  try {
    // Left behind by versions before 0.3.
    for (const key of await caches.keys()) if (key !== CACHE && key.startsWith('edgetam-')) await caches.delete(key);
    return await caches.open(CACHE);
  } catch {
    return null; // Private browsing can refuse storage; the model is then downloaded each visit.
  }
}

export async function isDownloaded(mode: Mode): Promise<boolean> {
  return Boolean(await (await openCache())?.match(url(mode)));
}

export async function loadModel(mode: Mode, onProgress: (fraction: number) => void): Promise<Uint8Array> {
  const { bytes, sha256, file } = MODES[mode].model;
  const cache = await openCache();
  const hit = await cache?.match(url(mode));
  if (hit) return new Uint8Array(await hit.arrayBuffer());

  const res = await fetch(url(mode), { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!res.ok || !res.body) throw new Error(`Model download failed (HTTP ${res.status})`);
  // One buffer of the known size, so the file is never held twice.
  const data = new Uint8Array(bytes);
  let at = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.length > bytes) throw new Error(`${file} is larger than expected.`);
    data.set(value, at);
    at += value.length;
    onProgress(at / bytes);
  }
  if (at !== bytes) throw new Error('The model download was cut short. Try again.');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  if ([...digest].map((b) => b.toString(16).padStart(2, '0')).join('') !== sha256 && !import.meta.env.VITE_ANY_MODEL)
    throw new Error(`${file} is not the file this app was built for, so it was not used.`);
  try {
    await cache?.put(url(mode), new Response(data));
    void navigator.storage?.persist?.().catch(() => false);
  } catch {
    /* Storage full: carry on with the copy in memory. */
  }
  return data;
}
