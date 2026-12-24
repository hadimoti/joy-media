import { resolve } from 'node:path';
import { writeFile, mkdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { collectCliEvidence } from './cli-sbom.mjs';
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
const repoRoot = resolve(cliRoot, '../..');
const evidencePath =
  process.env.JOY_MEDIA_CLI_SBOM_OUTPUT ||
  resolve(cliRoot, 'dist', `joy-media-cli-sbom-${randomBytes(12).toString('hex')}`);
const preserveBuildOutputs = process.env.JOY_MEDIA_PRESERVE_BUILD_OUTPUTS === '1';

const result = await build({
  metafile: true,
  absWorkingDir: repoRoot,
  entryPoints: [resolve(cliRoot, 'src', 'bin.ts')],
  bundle: true,
  minify: true,
  treeShaking: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: bundlePath,
  write: false,
  packages: 'bundle',
  banner: {
    js: `#!/usr/bin/env node
import { createRequire as __createRequire } from "node:module";
const require = __createRequire(import.meta.url);
`,
  },
  external: nodeExternals,
});

if (result.outputFiles?.length !== 1) {
  throw new Error('Expected exactly one CLI bundle output.');
}
const bundle = result.outputFiles[0].contents;
if (preserveBuildOutputs) await writeFreshBundle(bundlePath, bundle);
else {
  await mkdir(resolve(cliRoot, 'dist'), { recursive: true });
  await writeFile(bundlePath, bundle);
}

const outputKeys = Object.keys(result.metafile.outputs);
if (outputKeys.length !== 1) throw new Error('Expected one CLI bundle output graph');
await collectCliEvidence({
  metafile: result.metafile,
  outputKey: outputKeys[0],
  bundle,
  dependencyRoots: JSON.parse(process.env.JOY_MEDIA_CLI_SBOM_DEPENDENCY_ROOTS || '[]'),
  root: repoRoot,
  destination: evidencePath,
  warningCount: result.warnings.length,
});
console.log(`CLI dependency evidence written to ${evidencePath}`);

console.log('Successfully bundled @joy-media/cli to dist/joy-media-bundle.mjs');
