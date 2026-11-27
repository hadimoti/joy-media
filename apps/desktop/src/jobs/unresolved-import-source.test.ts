import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createLocalOriginalWriter } from '../main/local-originals.js';
import { createMediaChannelHandlers } from '../main/media-channel.js';
import { LocalDatabase } from '../store/local-database.js';
import { createJobOrchestrator } from './job-orchestrator.js';
import { startLocalJobApi } from './local-job-api.js';

const WORKER = 'test-worker';
const RESERVED_ID = `unresolved-import-${'a'.repeat(64)}`;
const LEGACY_ID = 'legacy-source';
const REFUSAL = { ok: false, error: 'SOURCE_UNAVAILABLE' };

describe('unresolved imported originals in Desktop Worker jobs', () => {
  it('refuses new jobs before queuing or consulting the shared asset table', async () => {
    const database = new LocalDatabase({ filePath: ':memory:' });
    const directory = mkdtempSync(join(tmpdir(), 'joy-unresolved-originals-'));
    try {
      const orchestrator = createJobOrchestrator({ store: database.jobDispatch });
      orchestrator.hello(WORKER, ['media.qc', 'mask.image', 'render.export']);
      const submit = vi.spyOn(orchestrator, 'submit');
      const getAsset = vi.spyOn(database.localAssets, 'get');
      const handlers = createMediaChannelHandlers({
        orchestrator,
        jobStore: database.jobDispatch,
        projectDocuments: database.projectDocuments,
        assets: database.localAssets,
        originals: createLocalOriginalWriter({ directory, assets: database.localAssets }),
      });
      const source = { refId: RESERVED_ID, payload: {} };
      expect(handlers['desktop.media.qc.run'](source)).toEqual(REFUSAL);
      expect(handlers['desktop.media.mask.run']({ ...source, jobType: 'mask.image' })).toEqual(
        REFUSAL,
      );
      expect(handlers['desktop.media.render.enqueue'](source)).toEqual(REFUSAL);
      await expect(
        handlers['desktop.media.speech.run']({ ...source, jobType: 'speech.transcribe' }),
      ).resolves.toEqual(REFUSAL);
      await expect(
        handlers['desktop.media.speech.run']({ ...source, jobType: 'speech.synthesize' }),
      ).resolves.toEqual(REFUSAL);
      expect(submit).not.toHaveBeenCalled();
      expect(getAsset).not.toHaveBeenCalled();

      expect(handlers['desktop.media.qc.run']({ refId: LEGACY_ID, payload: {} })).toMatchObject({
        ok: true,
      });
    } finally {
      database.close();
      rmdirSync(directory);
    }
  });

  it('refuses a leased reserved source before measuring or opening it', async () => {
    const database = new LocalDatabase({ filePath: ':memory:' });
    const directory = mkdtempSync(join(tmpdir(), 'joy-unresolved-source-'));
    const orchestrator = createJobOrchestrator({ store: database.jobDispatch });
    const sourceSize = vi.fn(async () => 6);
    const openSource = vi.fn(() => Readable.from([Buffer.from('legacy')]));
    const token = 'test-token';
    const api = await startLocalJobApi({
      orchestrator,
      derivativeDirectory: directory,
      sourceSize,
      openSource,
      token,
    });
    try {
      orchestrator.hello(WORKER, ['media.qc']);
      async function requestSource(refId: string) {
        const submitted = orchestrator.submit({
          jobType: 'media.qc',
          kind: 'media.qc',
          refId,
          payload: {},
        });
        if (!submitted.ok) throw new Error(submitted.message);
        const lease = orchestrator.lease(WORKER);
        if (lease?.id !== submitted.jobId) throw new Error('The job was not leased');
        return fetch(`${api.url}/v1/workers/${WORKER}/jobs/${lease.id}/source`, {
          headers: {
            authorization: `Bearer ${token}`,
            'x-joy-lease-token': lease.leaseToken,
          },
        });
      }

      const refused = await requestSource(RESERVED_ID);
      await refused.text();
      expect(refused.status).toBe(409);
      expect(sourceSize).not.toHaveBeenCalled();
      expect(openSource).not.toHaveBeenCalled();

      const legacy = await requestSource(LEGACY_ID);
      expect(legacy.status).toBe(200);
      await expect(legacy.text()).resolves.toBe('legacy');
      expect(sourceSize).toHaveBeenCalledExactlyOnceWith(LEGACY_ID);
      expect(openSource).toHaveBeenCalledExactlyOnceWith(LEGACY_ID);
    } finally {
      await api.close();
      database.close();
      rmdirSync(directory);
    }
  });
});
