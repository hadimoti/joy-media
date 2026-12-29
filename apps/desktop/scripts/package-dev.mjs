import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { stdout, stderr } from 'node:process';
import { pathToFileURL } from 'node:url';
import { copyDesktopStaticFiles } from './copy-static.mjs';
import { writeTextFileIfChanged } from './incremental-sync.mjs';

const desktopRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(desktopRoot, '..', '..');
const output = resolve(desktopRoot, 'dist', 'joy-media-desktop-dev.json');

export const DEV_PACKAGE_MANIFEST = {
  format: 'joy-media-desktop-dev-package/v1',
  appId: 'ir.joyteam.joy-media',
  platform: 'windows-x64',
  shell: 'electron-main-preload-bootstrap',
  runtime: { node: '>=22', nativeHost: 'electron@44 (unsigned, dev-only)' },
  signing: {
    status: 'blocked',
    reason: 'No owner-approved code-signing certificate/toolchain is declared (wave 7).',
  },
  boundaries: {
    origins: 'allowlisted',
    ipc: 'allowlisted-versioned-channels',
    files: 'opaque-references',
    deepLinks: 'joy://open/project/<uuid>',
    worker: 'supervised-child-process-status-and-preference',
  },
};

export function parsePackageDevArgs(argv) {
  const allowed = new Set(['--sync', '--build', '--worker', '--smoke', '--json']);
  for (const flag of argv) {
    if (!allowed.has(flag)) {
      throw new Error(
        `Unknown package-dev flag '${flag}'. Supported flags: ${[...allowed].join(', ')}`,
      );
    }
  }
  const hasAction = argv.some((flag) => flag !== '--json');
  return {
    sync: argv.includes('--sync') || hasAction,
    build: argv.includes('--build'),
    worker: argv.includes('--worker'),
    smoke: argv.includes('--smoke'),
    json: argv.includes('--json'),
  };
}

function runNodeStep(label, args, cwd) {
  const startedAt = performance.now();
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: process.env,
    encoding: 'utf8',
    windowsHide: true,
  });
  const elapsedMs = Math.round(performance.now() - startedAt);
  if (result.status !== 0) {
    if (result.stdout) stderr.write(result.stdout);
    if (result.stderr) stderr.write(result.stderr);
    throw new Error(`${label} failed with exit code ${String(result.status)}`);
  }
  return { label, elapsedMs, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export async function writeDevPackageManifest(manifestOutput = output) {
  await writeTextFileIfChanged(
    manifestOutput,
    `${JSON.stringify(DEV_PACKAGE_MANIFEST, null, 2)}\n`,
  );
  stdout.write(`Wrote unsigned development package manifest: ${manifestOutput}\n`);
}

export async function runDesktopDevPipeline(options) {
  const startedAt = performance.now();
  /** @type {Array<{ label: string, elapsedMs: number }>} */
  const stages = [];

  if (options.build) {
    const tscBin = resolve(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    if (!existsSync(tscBin)) {
      throw new Error(`TypeScript CLI not found at ${tscBin}. Run 'pnpm install' first.`);
    }
    const tscRes = runNodeStep('tsc -b apps/desktop', [tscBin, '-b', desktopRoot], repoRoot);
    stages.push({ label: tscRes.label, elapsedMs: tscRes.elapsedMs });
  }

  const staticStart = performance.now();
  await copyDesktopStaticFiles({
    desktopRoot,
    stdout: options.json ? { write() {} } : stdout,
  });
  stages.push({
    label: 'copy-static',
    elapsedMs: Math.round(performance.now() - staticStart),
  });

  const manifestStart = performance.now();
  await writeTextFileIfChanged(output, `${JSON.stringify(DEV_PACKAGE_MANIFEST, null, 2)}\n`);
  stages.push({
    label: 'dev-manifest',
    elapsedMs: Math.round(performance.now() - manifestStart),
  });

  if (options.sync) {
    const unpackRes = runNodeStep(
      'package:unpacked (incremental)',
      [resolve(desktopRoot, 'scripts', 'package-release.mjs'), '--unpacked'],
      desktopRoot,
    );
    if (!options.json && unpackRes.stderr) stderr.write(unpackRes.stderr);
    stages.push({ label: unpackRes.label, elapsedMs: unpackRes.elapsedMs });
  }

  if (options.worker) {
    const workerRes = runNodeStep(
      'worker:exe (--if-needed)',
      [resolve(repoRoot, 'scripts', 'build-worker-exe.mjs'), '--if-needed'],
      repoRoot,
    );
    if (!options.json && workerRes.stdout) stdout.write(workerRes.stdout);
    stages.push({ label: workerRes.label, elapsedMs: workerRes.elapsedMs });
  }

  if (options.smoke) {
    const smokeRes = runNodeStep(
      'smoke-packaged (mirror)',
      [resolve(desktopRoot, 'scripts', 'smoke-packaged.mjs')],
      desktopRoot,
    );
    if (!options.json && smokeRes.stdout) stdout.write(smokeRes.stdout);
    if (!options.json && smokeRes.stderr) stderr.write(smokeRes.stderr);
    stages.push({ label: smokeRes.label, elapsedMs: smokeRes.elapsedMs });
  }

  const totalElapsedMs = Math.round(performance.now() - startedAt);
  const summary = {
    ok: true,
    manifest: output,
    totalElapsedMs,
    stages,
  };
  if (options.json) {
    stdout.write(`${JSON.stringify(summary)}\n`);
  } else {
    stdout.write(
      `Desktop dev sync completed in ${totalElapsedMs} ms (` +
        `${stages.map((stage) => `${stage.label}: ${stage.elapsedMs}ms`).join(', ')})\n`,
    );
  }
  return summary;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0) {
    await writeDevPackageManifest();
  } else {
    const parsed = parsePackageDevArgs(rawArgs);
    await runDesktopDevPipeline(parsed);
  }
}
