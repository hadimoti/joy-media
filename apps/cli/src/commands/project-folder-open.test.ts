import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  type TrackV1,
} from '@joy-media/project-schema';
import {
  createProjectFolder,
  openProjectFolder,
  captureProjectFolderBinding,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';
import { loadProject } from '../utils/project-loader.js';

const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('CLI folder project open', () => {
  it.each([
    { visualSeconds: 2, nativeSeconds: 5, clipStart: 3, clipDuration: 1, expected: 5 },
    { visualSeconds: 60, nativeSeconds: 60, clipStart: 65, clipDuration: 5, expected: 70 },
  ])(
    'round-trips an exported folder timeline with an effective duration of $expected seconds',
    async ({ visualSeconds, nativeSeconds, clipStart, clipDuration, expected }) => {
      const parent = mkdtempSync(join(tmpdir(), 'joy-cli-folder-export-'));
      fixtures.push(parent);
      const id = 'extended-folder-timeline';
      const profile = join(parent, 'profile.sqlite');
      const file = join(parent, 'export.json');
      const created = await createProjectFolder(parent, 'Extended timeline', id);
      if (!created.ok) throw new Error(created.message);
      const { timeline, visual } = createEmptyEditorProject({
        projectId: id,
        title: 'Extended timeline',
        now: '2026-01-01T00:00:00.000Z',
        width: 640,
        height: 360,
        fps: 30,
        exportPreset: 'custom',
      });
      const compId = timeline.rootCompositionId;
      const native = timeline.compositions[compId]!;
      const projected = visual.compositions[compId]!;
      const clip = {
        id: 'later-native-clip',
        kind: 'video' as const,
        assetId: 'native-video',
        startUs: clipStart * 1_000_000,
        durationUs: clipDuration * 1_000_000,
        sourceInUs: 0,
      };
      const mirror = { ...clip, id: 'mirrored-clip', startUs: 1_000_000, durationUs: 500_000 };
      const staleMirror = { ...mirror, startUs: 90_000_000 };
      const tracks = native.tracks.map((track, index) =>
        index === 0 ? { ...track, clips: [clip, mirror] } : { ...track, locked: false },
      );
      const visualCollision = { ...clip, assetId: 'different-visual-video', startUs: 0 };
      const legacyTracks: TrackV1[] = tracks.map((track, index) => ({
        id: track.id,
        kind: index === 0 ? 'video' : 'audio',
        name: `Legacy track ${index + 1}`,
        order: track.order,
        enabled: true,
        locked: true,
        clips: index === 0 ? [visualCollision, staleMirror] : [],
      }));
      const nestedClip = {
        id: 'nested-placement',
        kind: 'composition' as const,
        compositionId: 'visual-child',
        startUs: 1_000_000,
        durationUs: 1_000_000,
        childOffsetUs: 0,
      };
      const visualTrack: TrackV1 = {
        id: 'visual-only-track',
        kind: 'video',
        name: 'Visual-only',
        order: 2,
        enabled: true,
        locked: false,
        clips: [nestedClip],
      };
      const childClip = {
        ...clip,
        id: clip.id + ':native',
        startUs: 74_000_000,
        durationUs: 1_000_000,
      };
      try {
        const saved = await withProjectFolderOperation(created.value, id, true, (db) => {
          const store = new SqliteProjectHeadStore({ database: db });
          try {
            return store.commit({
              projectId: id,
              requestKey: 'fixture',
              expectedRevision: null,
              policyDigest: 'test',
              operationDigest: 'test',
              bundle: {
                timeline: {
                  ...timeline,
                  compositions: {
                    [compId]: { ...native, durationUs: nativeSeconds * 1_000_000, tracks },
                  },
                },
                visual: {
                  ...visual,
                  compositions: {
                    [compId]: {
                      ...projected,
                      durationUs: visualSeconds * 1_000_000,
                      tracks: [...projected.tracks, ...legacyTracks, visualTrack],
                    },
                    'visual-child': {
                      ...projected,
                      id: 'visual-child',
                      durationUs: 60_000_000,
                      tracks: [{ ...visualTrack, clips: [childClip] }],
                    },
                  },
                  assets: {
                    'different-visual-video': {
                      id: 'different-visual-video',
                      kind: 'video',
                      displayName: 'Visual-only fixture video',
                    },
                    'native-video': {
                      id: 'native-video',
                      kind: 'video',
                      displayName: 'Fixture video',
                    },
                  },
                },
                lookInstances: emptyLookInstancesDocument(id),
              },
            });
          } finally {
            store.close();
          }
        });
        if (!saved.ok) throw new Error(saved.message);
      } finally {
        await created.value.close();
      }

      vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      expect(
        await runCli([
          'project',
          'export',
          '--project-folder',
          created.value.root,
          '--output',
          file,
          '--sqlite-path',
          profile,
          '--json',
        ]),
      ).toBe(0);
      const document = JSON.parse(readFileSync(file, 'utf8'));
      expect(document.source.compositions[compId]).toMatchObject({
        durationUs: expected * 1_000_000,
        tracks: [
          {
            id: tracks[0]!.id,
            locked: true,
            clips: [{ ...clip, id: expect.any(String) }, mirror, visualCollision],
          },
          { id: tracks[1]!.id, locked: false, clips: [] },
          { id: 'caption-track', clips: [] },
          { id: visualTrack.id, clips: [nestedClip] },
        ],
      });
      const exportedTracks = document.source.compositions[compId].tracks;
      expect(exportedTracks[0].clips[0].id).toBe(clip.id + ':native:2');
      expect(document.timeline.compositions[compId].tracks[0].clips).toEqual([clip, mirror]);
      expect(document.source.compositions['visual-child']).toMatchObject({
        durationUs: 75_000_000,
        tracks: [{ id: visualTrack.id, clips: [childClip] }],
      });
      expect(await runCli(['project', 'import', file, '--sqlite-path', profile, '--json'])).toBe(0);
      expect(loadProject(id, profile).project.compositions).toEqual(document.source.compositions);
    },
  );

  it('opens the catalog-located folder through its verified embedded identity', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'joy-cli-folder-open-'));
    fixtures.push(parent);
    const id = 'folder-cli-project';
    const profile = join(parent, 'profile.sqlite');
    const created = await createProjectFolder(parent, 'نمونه', id);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const handle = created.value;
    const { timeline, visual } = createEmptyEditorProject({
      projectId: id,
      title: 'نمونه',
      now: '2026-01-01T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
      exportPreset: 'custom',
    });
    const saved = await withProjectFolderOperation(handle, id, true, (db) => {
      const store = new SqliteProjectHeadStore({ database: db });
      try {
        return store.commit({
          projectId: id,
          requestKey: 'initial',
          expectedRevision: null,
          policyDigest: 'test',
          operationDigest: 'test',
          bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(id) },
        });
      } finally {
        store.close();
      }
    });
    expect(saved.ok).toBe(true);
    const binding = captureProjectFolderBinding(handle);
    expect(binding.ok).toBe(true);
    if (!binding.ok) {
      await handle.close();
      return;
    }
    await handle.close();
    const directOutput = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(
      await runCli([
        'project',
        'open',
        '--project-folder',
        handle.root,
        '--sqlite-path',
        profile,
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(String(directOutput.mock.calls[0]?.[0]))).toMatchObject({
      projectId: id,
      title: 'نمونه',
    });
    expect(existsSync(profile)).toBe(false);
    directOutput.mockClear();
    expect(
      await runCli([
        'timeline',
        'query',
        '--project-folder',
        handle.root,
        '--sqlite-path',
        profile,
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(String(directOutput.mock.calls[0]?.[0]))).toMatchObject({
      kind: 'timeline-query',
      projectId: id,
    });
    expect(existsSync(profile)).toBe(false);
    directOutput.mockClear();
    expect(
      await runCli([
        'project',
        'open',
        'wrong-id',
        '--project-folder',
        handle.root,
        '--sqlite-path',
        profile,
        '--json',
      ]),
    ).toBe(1);
    expect(JSON.parse(String(directOutput.mock.calls[0]?.[0]))).toMatchObject({
      code: 'PROJECT_FOLDER_WRONG_PROJECT',
    });
    expect(existsSync(profile)).toBe(false);
    directOutput.mockRestore();
    const catalog = new SqliteProjectFolderCatalog(profile);
    try {
      expect(
        catalog.register({ projectId: id, root: handle.root, binding: binding.value }).kind,
      ).toBe('registered');
    } finally {
      catalog.close();
    }
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(await runCli(['project', 'open', id, '--sqlite-path', profile, '--json'])).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      kind: 'project-head',
      projectId: id,
      title: 'نمونه',
    });
    output.mockClear();
    expect(await runCli(['project', 'show', id, '--sqlite-path', profile, '--json'])).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      id,
      title: 'نمونه',
      source: 'folder',
      path: handle.root,
      tracks: [
        { id: 'track-0', family: 'visual' },
        { id: 'track-1', family: 'audio' },
      ],
    });
    output.mockClear();
    expect(await runCli(['project', 'list', '--sqlite-path', profile, '--json'])).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toEqual([
      expect.objectContaining({ id, title: 'نمونه', status: 'ready', path: handle.root }),
    ]);
    const active = await openProjectFolder(handle.root, id, 'write');
    expect(active.ok).toBe(true);
    if (!active.ok) return;
    try {
      const changed = await withProjectFolderOperation(active.value, id, true, (db) => {
        const store = new SqliteProjectHeadStore({ database: db });
        try {
          if (!saved.ok) throw new Error('Missing fixture revision');
          return store.commit({
            projectId: id,
            requestKey: 'active-writer',
            expectedRevision: saved.value.resultingRevision,
            policyDigest: 'test',
            operationDigest: 'test',
            bundle: {
              timeline,
              visual: { ...visual, title: 'Edited while open' },
              lookInstances: emptyLookInstancesDocument(id),
            },
          });
        } finally {
          store.close();
        }
      });
      expect(changed.ok).toBe(true);
      if (!changed.ok) throw new Error(changed.message);
      output.mockClear();
      expect(await runCli(['project', 'list', '--sqlite-path', profile, '--json'])).toBe(0);
      expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toEqual([
        expect.objectContaining({
          id,
          title: 'Edited while open',
          status: 'open',
          path: handle.root,
          revision: changed.value.resultingRevision,
          trackCount: 2,
          clipCount: 0,
        }),
      ]);
    } finally {
      await active.value.close();
    }
    output.mockClear();
    expect(await runCli(['project', 'status', id, '--sqlite-path', profile, '--json'])).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      projectId: id,
      status: 'found',
    });
    rmSync(handle.root, { recursive: true, force: true });
    output.mockClear();
    expect(await runCli(['project', 'list', '--sqlite-path', profile, '--json'])).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toEqual([
      expect.objectContaining({ id, status: 'unavailable', path: handle.root }),
    ]);
  });
});
