import { expect, it } from 'vitest';
import { BrowserProjectStore, LocalProjectPersistence } from '@joy-media/project-persistence';
import { captureBrowserSources } from '@joy-media/project-persistence/browser';
import type { CommandTransaction } from '@joy-media/commands';
import type { SpikeProject } from '@joy-media/project-schema';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { captureLegacyBrowserFixture } from '../../../packages/project-persistence/src/legacy-browser-capture.js';
import { TIMELINE_PROJECT_LOG_KEY, timelineAdapter } from './editor-session.js';
import { recoverLegacyBrowserFixture } from './legacy-browser-fixture-recovery.js';

it('replays an explicitly synthetic capture through the fixture-only recovery contract', async () => {
  const values = new Map<string, string>();
  const writer = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  const project = { ...buildReferenceSpikeProject(), futureField: { retained: true } };
  new LocalProjectPersistence(
    new BrowserProjectStore<SpikeProject, CommandTransaction>(writer, TIMELINE_PROJECT_LOG_KEY),
    timelineAdapter,
  ).initialize(project);
  values.set('opaque-synthetic', 'unchanged\ud800');
  const storage = {
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
  };
  const bytes = new Uint8Array([0, 255, 42]);
  const leaf = {
    kind: 'file' as const,
    name: 'blob.bin',
    isSameEntry: async (other: unknown) => other === leaf,
    getFile: async () => ({
      size: bytes.length,
      lastModified: 1,
      stream: () => new Blob([bytes.buffer]).stream(),
    }),
  };
  const folder = {
    kind: 'directory' as const,
    name: 'future',
    isSameEntry: async (other: unknown) => other === folder,
    async *entries() {
      yield ['blob.bin', leaf];
    },
  };
  const root = {
    kind: 'directory' as const,
    async *entries() {
      yield ['future', folder];
    },
  };
  const capture = await captureBrowserSources({
    provenance: { origin: 'synthetic://renderer', profileId: 'synthetic-profile' },
    storage,
    opfsRoot: root,
  });
  expect(capture.status).toBe('captured');
  if (capture.status !== 'captured') throw new Error('synthetic capture incomplete');
  const analyzed = captureLegacyBrowserFixture({
    fixtureId: 'explicitly-synthetic',
    origin: 'synthetic://renderer',
    localStorage: capture.localStorage,
    opfs: capture.opfs,
  });
  const recovery = recoverLegacyBrowserFixture(analyzed);
  expect(recovery.migrationEligible).toBe(false);
  expect(recovery.documents).toHaveLength(1);
  expect(recovery.documents[0]).toMatchObject({
    status: 'recovered',
    projectId: project.id,
    project: { futureField: { retained: true } },
  });
  expect(recovery.source.localStorage.find(({ key }) => key === 'opaque-synthetic')?.value).toBe(
    'unchanged\ud800',
  );
  if (recovery.source.opfs.state !== 'available') throw new Error('synthetic files unavailable');
  expect([...recovery.source.opfs.files[0]!.bytes]).toEqual([0, 255, 42]);
  expect(capture.migrationEligible).toBe(false);
});
