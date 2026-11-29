import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createHostHealth } from './host-health.js';

it.each([
  ['renderer array', { renderer: { state: ['loaded'] } }],
  ['worker array', { worker: { state: ['connected'] } }],
  ['renderer count over limit', { renderer: { failures: 10000 } }],
  ['worker count over limit', { worker: { failures: 10000 } }],
  ['schedule count over limit', { worker: { restartSchedules: 10000 } }],
  ['gone without failure', { renderer: { state: 'gone', failures: 0, lastFailureAt: null } }],
])('discards prior counters with %s', async (_name, changes) => {
  const root = mkdtempSync(join(tmpdir(), 'joy-strict-history-'));
  try {
    const folder = join(root, 'diagnostics');
    mkdirSync(folder);
    const file = join(folder, 'host-health-v1.json');
    const renderer = {
      state: 'loaded',
      failures: 1,
      lastFailureAt: '2026-11-29T00:00:00.000Z',
      loadedAfterFailure: false,
    };
    const worker = { state: 'connected', failures: 1, restartSchedules: 1, reconnected: false };
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        observation: 'last-sample-not-live',
        sampledAt: '2026-11-29T00:01:00.000Z',
        app: { id: 'joy-media-desktop', version: '1.1.4' },
        renderer: { ...renderer, ...('renderer' in changes ? changes.renderer : {}) },
        worker: { ...worker, ...('worker' in changes ? changes.worker : {}) },
        versions: { electron: '35.1.0', node: '22.14.0' },
      }),
    );
    const health = createHostHealth(root, '1.1.4', async () => true);
    await health.ready;
    const result = JSON.parse(readFileSync(file, 'utf8'));
    expect(result.renderer.failures).toBe(0);
    expect(result.worker.failures).toBe(0);
    expect(result.worker.restartSchedules).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
