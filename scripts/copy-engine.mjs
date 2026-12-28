// Puts MediaPipe's mask tracker engine where the site serves it, so no other host is contacted for code.
import { copyFileSync, mkdirSync } from 'node:fs';
const from = 'node_modules/@mediapipe/tasks-vision/wasm/';
mkdirSync('public/engine', { recursive: true });
for (const f of ['LICENSE', 'NOTICE']) copyFileSync(`node_modules/@mediapipe/tasks-vision/${f}`, `public/engine/${f}`);
for (const f of ['mask_tracker_wasm_module_internal.js', 'mask_tracker_wasm_module_internal.wasm'])
  copyFileSync(from + f, `public/engine/${f}`);
