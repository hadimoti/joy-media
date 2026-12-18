import { resolve } from 'node:path';

export default {
  base: './',
  build: {
    emptyOutDir: false,
    minify: false,
    modulePreload: false,
    rollupOptions: {
      input: resolve(import.meta.dirname, 'worker-pixi-probe.mjs'),
      output: {
        entryFileNames: 'qa-pixi-worker.js',
        chunkFileNames: 'qa-pixi-worker-[hash].js',
      },
    },
    target: 'esnext',
  },
};
