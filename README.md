# Censor

Hides one person in a video while leaving another visible. Everything runs in the browser on your device.

**Status: tracking test (0.2).** It tracks a short clip, shows the censored preview and measures speed. Export and
hand correction are not built yet.

## Privacy

- Videos are read with WebCodecs and tracked with WebGPU on the device. No code uploads anything.
- The page's Content Security Policy only allows connections to this site and to Hugging Face, which serves the model.
- Never commit videos to this repository. It is public.

## Run

    npm install
    npm run dev      # local
    npm run build    # type-checks, writes docs/ (served by GitHub Pages)

Needs WebGPU and WebAssembly JSPI: iOS 27 or later, or a current Chrome or Edge. The engine's other WebGPU build
crashes iPhones (WebKit bug 304810), so it is not used.

`?selftest` runs the model on a drawn scene and reports accuracy and speed. `?backend=wasm` runs on the CPU. It is slow and only for checking.

## Layout

- `src/tracker.ts` EdgeTAM: encoder, memory bank, decoder
- `src/censor.ts` mask rules and drawing
- `src/video.ts` frame reading
- `src/models.ts` model download and cache
- `src/main.ts` screens

## Credits

- [EdgeTAM](https://github.com/facebookresearch/EdgeTAM) (Apache-2.0), ONNX export by
  [jax-image-tools](https://huggingface.co/jax-image-tools/edgetam-video-onnx)
- Memory-bank logic and the constants in `src/constants.json` follow
  [jutsuhq/edgetam-onnx](https://github.com/jutsuhq/edgetam-onnx). MIT License, Copyright (c) 2026 edgetam-onnx contributors:
  see `THIRD_PARTY_LICENSES.txt`
- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (MIT), [Mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0)
