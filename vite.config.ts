import { defineConfig } from 'vite';

// The built site goes to docs/, which GitHub Pages serves from the main branch.
export default defineConfig({
  base: './',
  build: { outDir: process.env.OUT_DIR ?? 'docs', emptyOutDir: true, target: 'es2022', assetsInlineLimit: 0 },
});
