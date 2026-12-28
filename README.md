# Censor

Hides one person in a video while leaving another visible. Everything runs in the browser on your device.

Pick a video, tap the person to hide (A) and the person to keep (B), track, fix misses by brush or by tapping again
from any frame, and export an MP4. Export is at most 1080p and 30 frames a second.

Censoring is a mosaic or a soft glow. “Focus on Person B” also blurs everything except B.

Version 0.6. The tracker can miss parts, hands above all. Watch the result before sharing it.

## Privacy

- Videos are read with WebCodecs and tracked with WebGPU on the device. No code uploads anything.
- The page's Content Security Policy only allows connections to this site and to Hugging Face, which serves the model.
- Never commit videos to this repository. It is public.

## Run

    npm install
    npm run dev      # local
    npm run build    # type-checks, writes docs/ (served by GitHub Pages)

Needs WebGPU and WebAssembly JSPI: iOS 27 or later, or a current Chrome or Edge. 

`?selftest` runs the tracker on a drawn scene and reports accuracy and speed.

## Layout

- `src/engine.ts` MediaPipe Mask Tracker (EdgeTAM)
- `src/gpu.ts` GPU device, with a fix for shaders Safari refuses
- `src/censor.ts` mask rules and drawing
- `src/project.ts` tracked frames, brush strokes, undo
- `src/video.ts` frame reading
- `src/export.ts` MP4 writing
- `src/zoom.ts` two-finger zoom
- `src/models.ts` model download, SHA-256 check and cache
- `src/selftest.ts` accuracy and speed check
- `src/trail.ts` crash notes
- `src/main.ts` screens

## Credits

- [MediaPipe Tasks Vision](https://www.npmjs.com/package/@mediapipe/tasks-vision) 1.5.0 (Apache-2.0). It tries to send
  usage statistics to Google; this page's Content Security Policy blocks that.
- [EdgeTAM](https://github.com/facebookresearch/EdgeTAM) (Apache-2.0), converted by
  [litert-community](https://huggingface.co/litert-community/MediaPipe-MaskTracker-EdgeTAM)
- [Mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0)
