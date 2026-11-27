import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

/** Reserve the standard output before Vite can touch it, or fail without replacing it. */
export function reservePreservedEditorOutput(config) {
  const expected = resolve(config.root, 'dist');
  if (resolve(config.root, config.build.outDir) !== expected) {
    throw new Error('Preserved editor builds require the standard fresh dist directory.');
  }
  const outputs = Array.isArray(config.build.rollupOptions.output)
    ? config.build.rollupOptions.output
    : [config.build.rollupOptions.output];
  if (
    config.build.emptyOutDir !== false ||
    config.build.ssr ||
    config.build.watch ||
    outputs.some((output) => output?.dir !== undefined || output?.file !== undefined)
  ) {
    throw new Error('Preserved editor builds require the standard non-watching output settings.');
  }
  try {
    mkdirSync(expected);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new Error(
        `Editor output already exists; preserve mode refuses to replace it: ${expected}`,
      );
    }
    throw error;
  }
}
