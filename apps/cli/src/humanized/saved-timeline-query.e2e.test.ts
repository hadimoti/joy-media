import {
  readSavedProjectHead,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSandbox, type Sandbox } from './harness.js';

describe('saved timeline CLI queries', () => {
  let sandbox: Sandbox;
  beforeEach(() => {
    sandbox = createSandbox('saved-query');
  });
  afterEach(() => sandbox.cleanup());

  it('lists both editor rows before the first edit on a native project', async () => {
    const database = sandbox.path('unedited native project.sqlite3');
    const flags = ['--sqlite-path', database, '--format=json'];
    const created = await sandbox.run([
      'project',
      'create',
      'Empty editor',
      '--native',
      '--idempotency-key',
      'synthetic-empty-editor',
      ...flags,
    ]);
    expect(created.code, created.all).toBe(0);
    const { projectId, revision } = created.json<{
      result: { projectId: string; revision: string };
    }>().result;
    const queried = await sandbox.run(['track', 'list', '--project', projectId, ...flags]);
    expect(queried.code, queried.all).toBe(0);
    expect(queried.json()).toMatchObject({
      result: {
        baseRevision: revision,
        items: expect.arrayContaining([
          expect.objectContaining({ id: 'track-0', family: 'visual', enabled: true }),
          expect.objectContaining({ id: 'track-1', family: 'audio', enabled: true }),
        ]),
      },
    });
    expect(readSavedProjectHead(database, projectId)?.revision).toBe(revision);
  });

  it('lists saved Desktop projects independently of the legacy snapshot listing', async () => {
    const database = sandbox.path('project list.sqlite3');
    const flags = ['--sqlite-path', database];
    for (const title of ['Synthetic A', 'Synthetic B']) {
      const created = await sandbox.run([
        'project',
        'create',
        title,
        '--native',
        '--idempotency-key',
        `synthetic-list-${title}`,
        ...flags,
        '--format=json',
      ]);
      expect(created.code, created.all).toBe(0);
    }
    const query = ['project', 'list', '--native', '--limit', '1', '--format=json'];
    type Page = {
      result: { items: Array<{ projectId: string; title: string }>; nextCursor: string | null };
    };
    const first = (await sandbox.run([...query, ...flags])).json<Page>().result;
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toBeTruthy();
    const second = (
      await sandbox.run([...query, ...flags, '--cursor', first.nextCursor!])
    ).json<Page>().result;
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map(({ title }) => title))).toEqual(
      new Set(['Synthetic A', 'Synthetic B']),
    );
    expect(first.items[0]!.projectId < second.items[0]!.projectId).toBe(true);
    const wrongProfile = await sandbox.run([
      ...query,
      '--sqlite-path',
      sandbox.path('unrelated.sqlite3'),
      '--cursor',
      first.nextCursor!,
    ]);
    expect(wrongProfile.code).toBe(2);
    const legacy = await sandbox.run(['project', 'list', ...flags, '--json']);
    expect(legacy.code).toBe(0);
    expect(legacy.json()).toEqual([]);
  });

  it('pages a 1,000-clip revision with exact filters, then rejects its stale cursor', async () => {
    const database = sandbox.path('native.sqlite3');
    const db = ['--sqlite-path', database];
    const created = await sandbox.run([
      'project',
      'create',
      'Synthetic pages',
      '--native',
      '--json',
      ...db,
    ]);
    expect(created.code, created.all).toBe(0);
    const { projectId } = created.json<{ projectId: string }>();
    const scope = ['--project', projectId, ...db];
    const plan = await sandbox.run([
      'edit',
      'prepare',
      'text.insertTemplate',
      'clean-title',
      'Pagination fixture',
      '--start',
      '0',
      '--duration',
      '1',
      '--format=json',
      ...scope,
    ]);
    expect(plan.code, plan.all).toBe(0);
    const applied = await sandbox.run(['edit', 'apply', '--input=-', '--apply', ...scope], {
      input: plan.stdout,
    });
    expect(applied.code, applied.all).toBe(0);
    const head = readSavedProjectHead(database, projectId)!;
    const original = head.bundle.visual.universalTimeline!;
    const template = original.items[0]!;
    const items = Array.from({ length: 1000 }, (_, index) => ({
      ...template,
      id: 'clip-' + String(index).padStart(4, '0'),
      startUs: index * 1_000_000,
      durationUs: 1_000_000,
      withinTrackOrder: index,
    }));
    const store = new SqliteProjectHeadStore(database);
    try {
      const seeded = store.commit({
        projectId,
        requestKey: 'seed-query-fixture',
        expectedRevision: head.revision,
        policyDigest: 'synthetic-test',
        operationDigest: 'query-fixture',
        bundle: {
          ...head.bundle,
          visual: {
            ...head.bundle.visual,
            universalTimeline: { ...original, items },
          },
        },
      });
      const query = [
        'timeline',
        'query',
        '--limit',
        '200',
        '--format=json',
        '--track',
        template.trackId,
        ...scope,
      ];
      let nextCursor: string | null = null;
      const actual: string[] = [];
      for (let page = 0; page < 5; page++) {
        const result = await sandbox.run(
          nextCursor === null ? query : [...query, '--cursor', nextCursor],
        );
        expect(result.code, result.all).toBe(0);
        const envelope = result.json<{
          baseRevision: string;
          result: {
            total: number;
            nextCursor: string | null;
            items: Array<{ id: string; startUs: number; endUs: number }>;
          };
        }>();
        expect(envelope.baseRevision).toBe(seeded.resultingRevision);
        expect(envelope.result.items).toHaveLength(200);
        expect(envelope.result.total).toBe(1000);
        if (page === 0) {
          expect(envelope.result.items[0]).toMatchObject({
            id: 'clip-0000',
            startUs: 0,
            endUs: 1_000_000,
          });
        }
        nextCursor = envelope.result.nextCursor;
        actual.push(...envelope.result.items.map(({ id }) => id));
      }
      expect(nextCursor).toBeNull();
      expect(actual).toEqual(items.map(({ id }) => id));

      const filtered = await sandbox.run([
        ...query,
        '--start',
        '5',
        '--end',
        '6',
        '--expected-revision',
        seeded.resultingRevision,
      ]);
      expect(filtered.code, filtered.all).toBe(0);
      expect(filtered.json()).toMatchObject({ result: { total: 1, items: [{ id: 'clip-0005' }] } });
      const trackQuery = ['track', 'list', '--limit', '3', '--format=json', ...scope];
      const rows = await sandbox.run(trackQuery);
      expect(rows.code, rows.all).toBe(0);
      type TrackPage = {
        result: {
          kind: 'track-list';
          items: Array<{ id: string; family: string; locked: boolean }>;
          nextCursor: string | null;
        };
      };
      const firstTracks = rows.json<TrackPage>().result;
      expect(firstTracks.kind).toBe('track-list');
      expect(firstTracks.items).toHaveLength(3);
      expect(firstTracks.nextCursor).toBeTruthy();
      const nextTracks = await sandbox.run([...trackQuery, '--cursor', firstTracks.nextCursor!]);
      expect(nextTracks.code, nextTracks.all).toBe(0);
      expect([...firstTracks.items, ...nextTracks.json<TrackPage>().result.items]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: template.trackId, family: 'visual', locked: false }),
          expect.objectContaining({ id: 'track-1', family: 'audio' }),
        ]),
      );

      const initial = await sandbox.run(query);
      const cursor = initial.json<{ result: { nextCursor: string } }>().result.nextCursor;
      const incompatible = await sandbox.run([...query, '--cursor', cursor, '--start', '7']);
      expect(incompatible.code).toBe(2);
      const newer = store.commit({
        projectId,
        requestKey: 'newer-query-fixture',
        expectedRevision: seeded.resultingRevision,
        policyDigest: 'synthetic-test',
        operationDigest: 'query-stale-fixture',
        bundle: head.bundle,
      });
      const stale = await sandbox.run([...query, '--cursor', cursor]);
      expect(stale.code).toBe(1);
      expect(stale.json()).toMatchObject({
        error: { code: 'STALE_REVISION', currentRevision: newer.resultingRevision },
      });
    } finally {
      store.close();
    }
  });

  it('falls back to Classic solo only when a matching creative row omits solo', async () => {
    const database = sandbox.path('solo authority.sqlite3');
    const db = ['--sqlite-path', database];
    const created = await sandbox.run([
      'project',
      'create',
      'Solo fallback',
      '--native',
      '--json',
      ...db,
    ]);
    expect(created.code, created.all).toBe(0);
    const { projectId } = created.json<{ projectId: string }>();
    const head = readSavedProjectHead(database, projectId)!;
    const timeline = head.bundle.timeline;
    const visual = head.bundle.visual;
    const creativeRoot = visual.compositions[visual.rootCompositionId]!;
    const classicRoot = timeline.compositions[visual.rootCompositionId]!;
    const targetId = classicRoot.tracks[0]!.id;
    const matchingCreative = {
      ...creativeRoot.tracks[0]!,
      id: targetId,
      kind: 'video' as const,
      family: 'visual' as const,
    };
    const store = new SqliteProjectHeadStore(database);
    try {
      const seed = (creativeSolo: boolean | undefined) =>
        store.commit({
          projectId,
          requestKey: `seed-solo-${String(creativeSolo)}`,
          expectedRevision: readSavedProjectHead(database, projectId)!.revision,
          policyDigest: 'synthetic-test',
          operationDigest: `solo-fallback-${String(creativeSolo)}`,
          bundle: {
            ...head.bundle,
            timeline: {
              ...timeline,
              compositions: {
                ...timeline.compositions,
                [visual.rootCompositionId]: {
                  ...classicRoot,
                  tracks: classicRoot.tracks.map((track) =>
                    track.id === targetId ? { ...track, solo: true } : track,
                  ),
                },
              },
            },
            visual: {
              ...visual,
              ...(visual.timelineTrackDeck === undefined
                ? {}
                : {
                    timelineTrackDeck: {
                      ...visual.timelineTrackDeck,
                      rows: visual.timelineTrackDeck.rows.filter((row) => row.trackId !== targetId),
                    },
                  }),
              compositions: {
                ...visual.compositions,
                [visual.rootCompositionId]: {
                  ...creativeRoot,
                  tracks: [
                    ...creativeRoot.tracks.filter((track) => track.id !== targetId),
                    (() => {
                      const updated = { ...matchingCreative };
                      delete updated.solo;
                      if (creativeSolo !== undefined) updated.solo = creativeSolo;
                      return updated;
                    })(),
                  ],
                },
              },
            },
          },
        });
      seed(undefined);
      const fallback = await sandbox.run([
        'track',
        'list',
        '--project',
        projectId,
        '--json',
        ...db,
      ]);
      expect(fallback.code, fallback.all).toBe(0);
      expect(fallback.json<{ items: Array<{ id: string; solo: boolean }> }>().items).toContainEqual(
        expect.objectContaining({ id: targetId, solo: true }),
      );
      seed(false);
      const explicitFalse = await sandbox.run([
        'track',
        'list',
        '--project',
        projectId,
        '--json',
        ...db,
      ]);
      expect(explicitFalse.code, explicitFalse.all).toBe(0);
      expect(
        explicitFalse.json<{ items: Array<{ id: string; solo: boolean }> }>().items,
      ).toContainEqual(expect.objectContaining({ id: targetId, solo: false }));
    } finally {
      store.close();
    }
  });
});
