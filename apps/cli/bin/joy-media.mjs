#!/usr/bin/env node
/* global process, console */
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// node:sqlite prints an ExperimentalWarning that AI callers read as trouble. Older Node 22 releases emit it while the CLI
// modules are still being linked, before dist/bin.js can install its own filter, so the same filter runs here first.
// Only that one warning is dropped; every other warning still reaches stderr.
const originalEmit = process.emit;
process.emit = function filteredEmit(event, ...args) {
  const warning = args[0];
  if (
    event === 'warning' &&
    warning instanceof Error &&
    warning.name === 'ExperimentalWarning' &&
    /sqlite/i.test(warning.message)
  ) {
    return false;
  }
  return originalEmit.call(this, event, ...args);
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const cliRoot = join(__dirname, '..');
const distBundle = join(cliRoot, 'dist', 'joy-media-bundle.mjs');
const distBin = join(cliRoot, 'dist', 'bin.js');
const tsbuildInfo = join(cliRoot, 'tsconfig.tsbuildinfo');

function safeMtimeMs(filePath) {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

const bundleMtime = process.env.JOY_MEDIA_CLI_UNBUNDLED === '1' ? 0 : safeMtimeMs(distBundle);
const binMtime = safeMtimeMs(distBin);
const tsbuildMtime = safeMtimeMs(tsbuildInfo);

const entryPath =
  bundleMtime > 0 && bundleMtime >= Math.max(binMtime, tsbuildMtime)
    ? distBundle
    : existsSync(distBin)
      ? distBin
      : bundleMtime > 0
        ? distBundle
        : null;

if (entryPath !== null) {
  // pathToFileURL (not string concatenation) so install paths containing
  // '#', '%', '?' or spaces still resolve. Both entrypoints run the CLI directly.
  await import(pathToFileURL(entryPath).href);
} else {
  console.error('JOY Media CLI is not built yet. Run: pnpm --filter @joy-media/cli build');
  process.exit(1);
}
