import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { parseSrt } from '@joy-media/captions-core';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import { createSandbox, type Sandbox } from './harness.js';

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = createSandbox('caption-export');
});
afterEach(() => sandbox.cleanup());

it('exports saved clip-relative Persian captions without replacing a file or mutating the project', async () => {
  const projectId = 'caption-project';
  const database = sandbox.path('captions and titles.sqlite3');
  const srt = '1\n00:00:00,400 --> 00:00:01,240\nحالا می‌رویم\n';
  const captionDocument = parseSrt(srt, { documentId: 'captions-1', language: 'fa-IR' }).document;
  const { timeline, visual } = createEmptyEditorProject({
    projectId,
    title: 'Caption fixture',
    width: 640,
    height: 360,
    fps: 30,
    now: '2026-11-24T10:00:00.000Z',
  });
  const root = visual.compositions[visual.rootCompositionId]!;
  const render = {
    ...visual,
    captionDocuments: { [captionDocument.id]: captionDocument },
    compositions: {
      ...visual.compositions,
      [root.id]: {
        ...root,
        tracks: root.tracks.map((track) =>
          track.kind === 'caption'
            ? {
                ...track,
                clips: [
                  {
                    kind: 'caption' as const,
                    id: 'saved-clip',
                    startUs: 2_000_000,
                    durationUs: 1_500_000,
                    captionDocumentId: captionDocument.id,
                  },
                ],
              }
            : track,
        ),
      },
    },
  };
  const store = new SqliteProjectHeadStore(database);
  try {
    const before = store.commit({
      projectId,
      expectedRevision: null,
      requestKey: 'seed-caption',
      policyDigest: 'fixture',
      operationDigest: 'fixture',
      bundle: { timeline, visual: render, lookInstances: emptyLookInstancesDocument(projectId) },
    });
    const scope = [
      '--project',
      projectId,
      '--clip',
      'saved-clip',
      '--sqlite-path',
      database,
      '--format=json',
    ];
    const srtFile = sandbox.path('Saved Persian captions.srt');
    const first = await sandbox.run([
      'caption',
      'export',
      '--output',
      srtFile,
      '--expected-revision',
      before.resultingRevision,
      ...scope,
    ]);
    expect(first.code, first.all).toBe(0);
    expect(readFileSync(srtFile, 'utf8')).toBe(srt);
    expect(first.json()).toMatchObject({
      result: {
        kind: 'caption-exported',
        revision: before.resultingRevision,
        documentId: 'captions-1',
        cueCount: 1,
        format: 'srt',
        timeBase: 'clip-relative',
        sha256: createHash('sha256').update(srt).digest('hex'),
      },
    });
    const unchanged = await sandbox.run(['caption', 'export', '--output', srtFile, ...scope]);
    expect(unchanged.code).toBe(1);
    expect(unchanged.json()).toMatchObject({ error: { code: 'OUTPUT_EXISTS' } });
    expect(readFileSync(srtFile, 'utf8')).toBe(srt);

    const vttFile = sandbox.path('Saved Persian captions.vtt');
    const stale = await sandbox.run([
      'caption',
      'export',
      '--output',
      vttFile,
      '--expected-revision',
      'stale',
      ...scope,
    ]);
    expect(stale.code).toBe(1);
    expect(stale.json()).toMatchObject({
      error: { code: 'STALE_REVISION', currentRevision: before.resultingRevision },
    });
    expect(existsSync(vttFile)).toBe(false);
    const vtt = await sandbox.run(['caption', 'export', '--output', vttFile, ...scope]);
    expect(vtt.code, vtt.all).toBe(0);
    const file = readFileSync(vttFile, 'utf8');
    expect(file).toMatch(/^WEBVTT\n\n/u);
    expect(file).toContain('00:00:00.400 --> 00:00:01.240\nحالا می‌رویم');
    expect(store.readHead(projectId)?.revision).toBe(before.resultingRevision);
    expect(
      readdirSync(dirname(srtFile)).filter((entry) => entry.startsWith('.joy-caption-')),
    ).toEqual([]);
  } finally {
    store.close();
  }
});
