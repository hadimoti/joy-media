import { resolve } from 'node:path';
import { builtinModules } from 'node:module';
import { writeFreshBundle } from './fresh-bundle-file.mjs';

const esbuildPath = resolve(
  import.meta.dirname,
  '../../../node_modules/.pnpm/esbuild@0.28.1/node_modules/esbuild/lib/main.js',
);
const { build } = await import(`file://${esbuildPath.replace(/\\/g, '/')}`);

const nodeExternals = [...builtinModules, ...builtinModules.map((m) => `node:${m}`)];

const cliRoot = resolve(import.meta.dirname, '..');
const bundlePath = resolve(cliRoot, 'dist', 'joy-media-bundle.mjs');
const preserveBuildOutputs = process.env.JOY_MEDIA_PRESERVE_BUILD_OUTPUTS === '1';

const result = await build({
  entryPoints: [resolve(cliRoot, 'src', 'bin.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: bundlePath,
  write: !preserveBuildOutputs,
  packages: 'bundle',
  banner: {
    js: `#!/usr/bin/env node
import { createRequire as __createRequire } from "node:module";
const require = __createRequire(import.meta.url);
`,
  },
  external: nodeExternals,
});

if (preserveBuildOutputs) {
  if (result.outputFiles?.length !== 1) {
    throw new Error('Expected exactly one CLI bundle in preserve mode.');
  }
  await writeFreshBundle(bundlePath, result.outputFiles[0].contents);
}

console.log('Successfully bundled @joy-media/cli to dist/joy-media-bundle.mjs');
