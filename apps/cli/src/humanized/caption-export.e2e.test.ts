import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { parseSrt } from '@joy-media/captions-core';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  normalizeUniversalTimeline,
} from '@joy-media/project-schema';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import { createSandbox, type Sandbox } from './harness.js';

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = createSandbox('caption-export');
});
afterEach(() => sandbox.cleanup());

// Exercise the normal bin on the first export, import and approved undo. Run
// follow-up checks in fresh CLI processes using the shipped single-file bundle
// so repeated module loading does not dominate the two long scenarios.
const runBundled = (args: readonly string[]) => sandbox.run(args, { entry: 'bundle' });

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
    const unchanged = await runBundled(['caption', 'export', '--output', srtFile, ...scope]);
    expect(unchanged.code).toBe(1);
    expect(unchanged.json()).toMatchObject({ error: { code: 'OUTPUT_EXISTS' } });
    expect(readFileSync(srtFile, 'utf8')).toBe(srt);

    const vttFile = sandbox.path('Saved Persian captions.vtt');
    const stale = await runBundled([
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
    const vtt = await runBundled(['caption', 'export', '--output', vttFile, ...scope]);
    expect(vtt.code, vtt.all).toBe(0);
    const file = readFileSync(vttFile, 'utf8');
    expect(file).toMatch(/^WEBVTT\n\n/u);
    expect(file).toContain('00:00:00.400 --> 00:00:01.240\nحالا می‌رویم');
    const assFile = sandbox.path('Saved Persian captions.ass');
    const ass = await runBundled([
      'caption',
      'export',
      '--output',
      assFile,
      '--expected-revision',
      before.resultingRevision,
      ...scope,
    ]);
    expect(ass.code, ass.all).toBe(0);
    const assText = readFileSync(assFile, 'utf8');
    expect(assText).toContain('Dialogue: 0,0:00:00.40,0:00:01.24,Default,,0,0,0,,حالا می‌رویم');
    expect(ass.json()).toMatchObject({
      result: {
        revision: before.resultingRevision,
        format: 'ass',
        sha256: createHash('sha256').update(assText).digest('hex'),
      },
    });
    const timelineSrtPath = sandbox.path('timeline captions.srt');
    const timelineSrt = await runBundled([
      'caption',
      'export',
      '--output',
      timelineSrtPath,
      '--timeline-relative',
      ...scope,
    ]);
    expect(timelineSrt.code, timelineSrt.all).toBe(0);
    expect(timelineSrt.json()).toMatchObject({ result: { timeBase: 'timeline-relative' } });
    expect(readFileSync(timelineSrtPath, 'utf8')).toBe(
      '1\n00:00:02,400 --> 00:00:03,240\nحالا می‌رویم\n',
    );
    const timelineVttPath = sandbox.path('timeline captions.vtt');
    const timelineVtt = await runBundled([
      'caption',
      'export',
      '--output',
      timelineVttPath,
      '--timeline-relative',
      ...scope,
    ]);
    expect(timelineVtt.code, timelineVtt.all).toBe(0);
    expect(timelineVtt.json()).toMatchObject({ result: { timeBase: 'timeline-relative' } });
    expect(readFileSync(timelineVttPath, 'utf8')).toContain(
      '00:00:02.400 --> 00:00:03.240\nحالا می‌رویم',
    );
    expect(store.readHead(projectId)?.revision).toBe(before.resultingRevision);
    expect(
      readdirSync(dirname(srtFile)).filter((entry) => entry.startsWith('.joy-caption-')),
    ).toEqual([]);

    const divergent = store.commit({
      projectId,
      expectedRevision: before.resultingRevision,
      requestKey: 'seed-divergent-caption',
      policyDigest: 'fixture',
      operationDigest: 'seed-divergent-caption',
      bundle: {
        timeline,
        visual: {
          ...render,
          universalTimeline: {
            schemaVersion: 1,
            items: [
              {
                id: 'saved-clip',
                compositionId: root.id,
                trackId: 'caption-track',
                elementKind: 'caption',
                startUs: 5_000_000,
                durationUs: 1_500_000,
                source: { kind: 'caption', id: captionDocument.id },
                withinTrackOrder: 0,
              },
            ],
          },
        },
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
    const divergentFile = sandbox.path('divergent-timeline.srt');
    const divergentExport = await runBundled([
      'caption',
      'export',
      '--output',
      divergentFile,
      '--timeline-relative',
      ...scope,
    ]);
    expect(divergentExport.code, divergentExport.all).toBe(1);
    expect(divergentExport.json()).toMatchObject({
      error: { code: 'CAPTION_EXPORT_TIMELINE_SCOPE' },
    });
    expect(existsSync(divergentFile)).toBe(false);
    expect(store.readHead(projectId)?.revision).toBe(divergent.resultingRevision);

    const outsideClip = {
      ...captionDocument,
      segments: captionDocument.segments.map((segment) => ({ ...segment, endUs: 2_000_000 })),
    };
    const invalid = store.commit({
      projectId,
      expectedRevision: divergent.resultingRevision,
      requestKey: 'seed-out-of-clip-cue',
      policyDigest: 'fixture',
      operationDigest: 'seed-out-of-clip-cue',
      bundle: {
        timeline,
        visual: { ...render, captionDocuments: { [captionDocument.id]: outsideClip } },
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
    const invalidFile = sandbox.path('out-of-clip.srt');
    const invalidExport = await runBundled([
      'caption',
      'export',
      '--output',
      invalidFile,
      '--timeline-relative',
      ...scope,
    ]);
    expect(invalidExport.code).toBe(1);
    expect(invalidExport.json()).toMatchObject({
      error: { code: 'CAPTION_EXPORT_TIMING_INVALID' },
    });
    expect(existsSync(invalidFile)).toBe(false);
    expect(store.readHead(projectId)?.revision).toBe(invalid.resultingRevision);
    const invalidUse = await runBundled([
      'caption',
      'cues',
      '--project',
      projectId,
      '--clip',
      'saved-clip',
      '--sqlite-path',
      database,
      '--timeline-relative',
      '--format=json',
    ]);
    expect(invalidUse.code).toBe(2);
    expect(invalidUse.json()).toMatchObject({ error: { code: 'USAGE' } });

    const savedRoot = render.compositions[root.id]!;
    const nested = store.commit({
      projectId,
      expectedRevision: invalid.resultingRevision,
      requestKey: 'seed-nested-caption',
      policyDigest: 'fixture',
      operationDigest: 'seed-nested-caption',
      bundle: {
        timeline,
        visual: {
          ...render,
          compositions: {
            ...render.compositions,
            [root.id]: {
              ...savedRoot,
              tracks: savedRoot.tracks.map((track) =>
                track.kind === 'caption' ? { ...track, clips: [] } : track,
              ),
            },
            child: { ...savedRoot, id: 'child', name: 'Child captions' },
          },
        },
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
    const nestedFile = sandbox.path('nested-caption.srt');
    const nestedExport = await runBundled([
      'caption',
      'export',
      '--output',
      nestedFile,
      '--timeline-relative',
      ...scope,
    ]);
    expect(nestedExport.code).toBe(1);
    expect(nestedExport.json()).toMatchObject({ error: { code: 'CAPTION_EXPORT_TIMELINE_SCOPE' } });
    expect(existsSync(nestedFile)).toBe(false);
    expect(store.readHead(projectId)?.revision).toBe(nested.resultingRevision);

    const unsafeDocument = {
      ...captionDocument,
      segments: captionDocument.segments.map((segment) => ({
        ...segment,
        textOverride: 'literal {\\i1} text',
      })),
    };
    const unsafe = store.commit({
      projectId,
      expectedRevision: nested.resultingRevision,
      requestKey: 'seed-unsafe-ass-caption',
      policyDigest: 'fixture',
      operationDigest: 'seed-unsafe-ass-caption',
      bundle: {
        timeline,
        visual: { ...render, captionDocuments: { [unsafeDocument.id]: unsafeDocument } },
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
    const unsafeFile = sandbox.path('unsupported-ass-text.ass');
    const unsafeExport = await runBundled([
      'caption',
      'export',
      '--output',
      unsafeFile,
      '--expected-revision',
      unsafe.resultingRevision,
      ...scope,
    ]);
    expect(unsafeExport.code).toBe(1);
    expect(unsafeExport.json()).toMatchObject({
      error: { code: 'CAPTION_EXPORT_ASS_UNREPRESENTABLE' },
    });
    expect(existsSync(unsafeFile)).toBe(false);

    const collapsedDocument = {
      ...captionDocument,
      segments: captionDocument.segments.map((segment) => ({
        ...segment,
        startUs: 0,
        endUs: 4_000,
      })),
    };
    const collapsed = store.commit({
      projectId,
      expectedRevision: unsafe.resultingRevision,
      requestKey: 'seed-ass-centisecond-collapse',
      policyDigest: 'fixture',
      operationDigest: 'seed-ass-centisecond-collapse',
      bundle: {
        timeline,
        visual: { ...render, captionDocuments: { [collapsedDocument.id]: collapsedDocument } },
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
    const collapsedFile = sandbox.path('collapsed-ass-timing.ass');
    const collapsedExport = await runBundled([
      'caption',
      'export',
      '--output',
      collapsedFile,
      '--expected-revision',
      collapsed.resultingRevision,
      ...scope,
    ]);
    expect(collapsedExport.code).toBe(1);
    expect(collapsedExport.json()).toMatchObject({
      error: { code: 'CAPTION_EXPORT_ASS_UNREPRESENTABLE' },
    });
    expect(existsSync(collapsedFile)).toBe(false);
  } finally {
    store.close();
  }
});

it('lists bounded saved cue IDs and clip-relative text through the normal process route', async () => {
  const projectId = 'caption-cues-project';
  const database = sandbox.path('caption-cues.sqlite3');
  const source = '1\n00:00:00,400 --> 00:00:01,240\nحالا می‌رویم\n';
  const captionDocument = parseSrt(source, {
    documentId: 'cues-doc',
    language: 'fa-IR',
  }).document;
  const { timeline, visual } = createEmptyEditorProject({
    projectId,
    title: 'Cue query fixture',
    width: 640,
    height: 360,
    fps: 30,
    now: '2026-11-24T10:00:00.000Z',
  });
  const root = visual.compositions[visual.rootCompositionId]!;
  const savedVisual = {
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
                    id: 'cue-clip',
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
    const saved = store.commit({
      projectId,
      expectedRevision: null,
      requestKey: 'seed-cues',
      policyDigest: 'fixture',
      operationDigest: 'fixture',
      bundle: {
        timeline,
        visual: savedVisual,
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
    const result = await sandbox.run([
      'caption',
      'cues',
      '--project',
      projectId,
      '--clip',
      'cue-clip',
      '--expected-revision',
      saved.resultingRevision,
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(result.code, result.all).toBe(0);
    expect(result.json()).toMatchObject({
      result: {
        kind: 'caption-cues',
        baseRevision: saved.resultingRevision,
        clipId: 'cue-clip',
        documentId: 'cues-doc',
        timeBase: 'clip-relative',
        timeUnit: 'microseconds',
        cueCount: 1,
        cues: [
          {
            id: captionDocument.segments[0]!.id,
            startUs: 400_000,
            endUs: 1_240_000,
            text: 'حالا می‌رویم',
          },
        ],
      },
    });
    const stale = await sandbox.run([
      'caption',
      'cues',
      '--project',
      projectId,
      '--clip',
      'cue-clip',
      '--expected-revision',
      'stale',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(stale.code).toBe(1);
    expect(stale.json()).toMatchObject({ error: { code: 'STALE_REVISION' } });
    const missing = await sandbox.run([
      'caption',
      'cues',
      '--project',
      projectId,
      '--clip',
      'missing-clip',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(missing.code).toBe(1);
    expect(missing.json()).toMatchObject({ error: { code: 'CAPTION_CLIP_NOT_FOUND' } });
    expect(store.readHead(projectId)?.revision).toBe(saved.resultingRevision);
  } finally {
    store.close();
  }
});

it('rejects an unscoped cue query before creating a local profile', async () => {
  const before = readdirSync(sandbox.home).sort();
  const result = await sandbox.run(['caption', 'cues', '--clip', 'some-clip', '--format=json']);
  expect(result.code).toBe(2);
  expect(result.json()).toMatchObject({ error: { code: 'USAGE' } });
  expect(readdirSync(sandbox.home).sort()).toEqual(before);
});

it('imports a bounded UTF-8 SRT file through saved-head CAS and preserves unrelated project data', async () => {
  const projectId = 'caption-import-project';
  const database = sandbox.path('import.sqlite3');
  const { timeline, visual } = createEmptyEditorProject({
    projectId,
    title: 'Import fixture',
    width: 640,
    height: 360,
    fps: 30,
    now: '2026-11-24T10:00:00.000Z',
  });
  const existingCaptionDocument = parseSrt('1\n00:00:00,000 --> 00:00:01,000\nExisting caption\n', {
    documentId: 'existing-caption-document',
  }).document;
  const root = visual.compositions[visual.rootCompositionId]!;
  const visualWithExistingCaption = {
    ...visual,
    timelineTrackDeck: {
      schemaVersion: 1 as const,
      rows: [
        {
          compositionId: root.id,
          trackId: 'preserved-manual-row',
          family: 'visual' as const,
          name: 'Preserved manual row',
          order: 8,
          enabled: false,
          locked: true,
        },
      ],
    },
    pluginData: {
      ...visual.pluginData,
      'test.unrelated': { keep: 'exact' },
      'joy.timelineElementKinds': { 'preexisting-clip': 'video' },
      'joy.clipObjects': { 'preexisting-clip': 'preexisting-object' },
    },
    captionDocuments: { [existingCaptionDocument.id]: existingCaptionDocument },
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
                    id: 'existing-caption-clip',
                    startUs: 20_000_000,
                    durationUs: 1_000_000,
                    captionDocumentId: existingCaptionDocument.id,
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
      requestKey: 'seed-caption-import',
      policyDigest: 'fixture',
      operationDigest: 'fixture',
      bundle: {
        timeline,
        visual: {
          ...visualWithExistingCaption,
          universalTimeline: normalizeUniversalTimeline(visualWithExistingCaption).document,
        },
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
    const source = sandbox.path('from-file.srt');
    const srt = '\uFEFF1\r\n00:00:00,100 --> 00:00:01,250\r\nسلام دنیا\r\n';
    writeFileSync(source, srt, 'utf8');
    const result = await sandbox.run([
      'caption',
      'import',
      source,
      '--project',
      projectId,
      '--start',
      '2',
      '--expected-revision',
      before.resultingRevision,
      '--idempotency-key',
      'import-1',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(result.code, result.all).toBe(0);
    expect(result.json()).toMatchObject({
      result: {
        kind: 'caption-imported',
        projectId,
        baseRevision: before.resultingRevision,
        cueCount: 1,
        durationUs: 1_250_000,
      },
    });
    const saved = store.readHead(projectId)!;
    const savedRoot = saved.bundle.visual.compositions[saved.bundle.visual.rootCompositionId]!;
    const captionTrack = savedRoot.tracks.find((track) => track.kind === 'caption')!;
    expect(captionTrack.clips).toHaveLength(2);
    const imported = captionTrack.clips.find((clip) => clip.id !== 'existing-caption-clip')!;
    expect(imported).toMatchObject({ kind: 'caption', startUs: 2_000_000, durationUs: 1_250_000 });
    expect(
      saved.bundle.visual.captionDocuments[
        imported.kind === 'caption' ? imported.captionDocumentId : ''
      ]?.segments[0],
    ).toMatchObject({
      startUs: 100_000,
      endUs: 1_250_000,
    });
    expect(saved.bundle.lookInstances).toEqual(emptyLookInstancesDocument(projectId));
    expect(saved.bundle.visual.title).toBe('Import fixture');
    expect(saved.bundle.visual.captionDocuments[existingCaptionDocument.id]).toEqual(
      existingCaptionDocument,
    );
    expect(saved.bundle.visual.pluginData['test.unrelated']).toEqual({ keep: 'exact' });
    expect(saved.bundle.visual.pluginData['joy.captions.burnIn']).toBe(true);
    expect(saved.bundle.visual.pluginData['joy.timelineElementKinds']).toMatchObject({
      'preexisting-clip': 'video',
    });
    expect(saved.bundle.visual.pluginData['joy.clipObjects']).toMatchObject({
      'preexisting-clip': 'preexisting-object',
    });
    expect(captionTrack.clips.find((clip) => clip.id === 'existing-caption-clip')).toMatchObject({
      startUs: 20_000_000,
      durationUs: 1_000_000,
    });
    const importedDocument =
      saved.bundle.visual.captionDocuments[
        imported.kind === 'caption' ? imported.captionDocumentId : ''
      ]!;
    expect(
      importedDocument.segments[0]!.wordIds.map((id) => importedDocument.words[id]!.text),
    ).toEqual(['سلام', 'دنیا']);
    const timelineRoot =
      saved.bundle.timeline.compositions[saved.bundle.timeline.rootCompositionId]!;
    const legacyCaptionTrack = timelineRoot.tracks.find((track) =>
      track.clips.some((clip) => clip.id === imported.id),
    );
    expect(legacyCaptionTrack).toMatchObject({
      kind: 'video',
      family: 'visual',
      name: 'Captions',
      enabled: true,
      locked: false,
    });
    const legacyCaptionClip = legacyCaptionTrack?.clips.find((clip) => clip.id === imported.id);
    expect(legacyCaptionClip).toMatchObject({
      kind: 'video',
      id: imported.id,
      startUs: 2_000_000,
      durationUs: 1_250_000,
      assetId: 'joy-caption-layer',
      sourceInUs: 0,
    });
    expect(saved.bundle.visual.timelineTrackDeck?.rows).toContainEqual({
      compositionId: timelineRoot.id,
      trackId: legacyCaptionTrack?.id,
      family: 'visual',
      name: 'Captions',
      order: expect.any(Number),
      enabled: true,
      locked: false,
    });
    expect(saved.bundle.visual.timelineTrackDeck?.rows).toContainEqual({
      compositionId: root.id,
      trackId: 'preserved-manual-row',
      family: 'visual',
      name: 'Preserved manual row',
      order: 8,
      enabled: false,
      locked: true,
    });
    const captionDeckRow = saved.bundle.visual.timelineTrackDeck?.rows.find(
      (row) => row.trackId === legacyCaptionTrack?.id && row.compositionId === timelineRoot.id,
    );
    expect(captionDeckRow?.order).toBeGreaterThan(8);
    expect(
      saved.bundle.visual.timelineTrackDeck?.rows.filter((row) => row !== captionDeckRow),
    ).toEqual([
      {
        compositionId: root.id,
        trackId: 'preserved-manual-row',
        family: 'visual',
        name: 'Preserved manual row',
        order: 8,
        enabled: false,
        locked: true,
      },
    ]);
    const resolvedCaption = normalizeUniversalTimeline(saved.bundle.visual);
    expect(resolvedCaption.diagnostics).not.toContainEqual(
      expect.objectContaining({ code: 'UNIVERSAL_TIMELINE_DANGLING_TRACK' }),
    );
    expect(resolvedCaption.items.find((item) => item.id === imported.id)).toMatchObject({
      trackId: legacyCaptionTrack?.id,
      trackEnabled: true,
      trackLocked: false,
    });
    expect(resolvedCaption.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'existing-caption-clip' }),
        ...timelineRoot.tracks
          .filter((track) => track.id !== legacyCaptionTrack?.id)
          .flatMap((track) => track.clips.map((clip) => expect.objectContaining({ id: clip.id }))),
      ]),
    );
    const objectMap = saved.bundle.visual.pluginData['joy.clipObjects'] as Record<string, unknown>;
    const elementKinds = saved.bundle.visual.pluginData['joy.timelineElementKinds'] as Record<
      string,
      unknown
    >;
    const controllerId = objectMap[imported.id];
    expect(typeof controllerId).toBe('string');
    expect(elementKinds[imported.id]).toBe('caption');
    expect(saved.bundle.visual.visualObjects[controllerId as string]).toMatchObject({
      kind: 'null',
      assetId: 'joy-caption-layer',
    });
    expect(saved.bundle.visual.assets['joy-caption-layer']).toMatchObject({
      kind: 'other',
      displayName: 'CC Captions',
    });
    expect(saved.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: imported.id,
        compositionId: timelineRoot.id,
        trackId: legacyCaptionTrack?.id,
        elementKind: 'caption',
        startUs: 2_000_000,
        durationUs: 1_250_000,
        source: { kind: 'caption', id: importedDocument.id },
      }),
    );
    expect(timelineRoot.tracks.filter((track) => track.id !== legacyCaptionTrack?.id)).toEqual(
      timeline.compositions[timeline.rootCompositionId]!.tracks,
    );
    const query = await runBundled([
      'timeline',
      'query',
      '--project',
      projectId,
      '--clip',
      imported.id,
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(query.code, query.all).toBe(0);
    expect(query.json()).toMatchObject({
      result: {
        baseRevision: saved.revision,
        items: [
          {
            id: imported.id,
            elementKind: 'caption',
            startUs: 2_000_000,
            durationUs: 1_250_000,
            source: { kind: 'caption', id: importedDocument.id },
          },
        ],
      },
    });
    expect(saved.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({ id: 'existing-caption-clip', startUs: 20_000_000 }),
    );

    const laterEdit = store.commit({
      projectId,
      expectedRevision: saved.revision,
      requestKey: 'unrelated-later-edit',
      policyDigest: 'fixture',
      operationDigest: 'fixture-later',
      bundle: { ...saved.bundle, visual: { ...saved.bundle.visual, title: 'Later title' } },
    });

    const replay = await runBundled([
      'caption',
      'import',
      source,
      '--project',
      projectId,
      '--start',
      '2',
      '--expected-revision',
      before.resultingRevision,
      '--idempotency-key',
      'import-1',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(replay.code, replay.all).toBe(0);
    expect(replay.json()).toMatchObject({
      result: {
        kind: 'caption-imported',
        replayed: true,
        clipId: imported.id,
        documentId: importedDocument.id,
        resultingRevision: saved.revision,
      },
    });
    expect(store.readHead(projectId)?.revision).toBe(laterEdit.resultingRevision);

    const staleUndo = await runBundled([
      'caption',
      'undo',
      '--project',
      projectId,
      '--expected-revision',
      saved.revision,
      '--idempotency-key',
      'import-1',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(staleUndo.code).toBe(1);
    expect(staleUndo.json()).toMatchObject({ error: { code: 'STALE_REVISION' } });
    expect(store.readHead(projectId)?.revision).toBe(laterEdit.resultingRevision);

    const stale = await runBundled([
      'caption',
      'import',
      source,
      '--project',
      projectId,
      '--start',
      '8',
      '--expected-revision',
      before.resultingRevision,
      '--idempotency-key',
      'stale-import',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(stale.code).toBe(1);
    expect(stale.json()).toMatchObject({ error: { code: 'STALE_REVISION' } });
    expect(store.readHead(projectId)?.revision).toBe(laterEdit.resultingRevision);

    const wrongFormatSource = sandbox.path('wrong-format.vtt');
    writeFileSync(
      wrongFormatSource,
      '1\n00:00:00,100 --> 00:00:01,250\nSRT under VTT extension\n',
      'utf8',
    );
    const wrongFormat = await runBundled([
      'caption',
      'import',
      wrongFormatSource,
      '--project',
      projectId,
      '--start',
      '8',
      '--expected-revision',
      laterEdit.resultingRevision,
      '--idempotency-key',
      'wrong-format',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(wrongFormat.code).toBe(1);
    expect(wrongFormat.json()).toMatchObject({ error: { code: 'CAPTION_IMPORT_INVALID' } });
    expect(store.readHead(projectId)?.revision).toBe(laterEdit.resultingRevision);

    const denied = await runBundled([
      'caption',
      'import',
      sandbox.path('does-not-exist.srt'),
      '--project',
      projectId,
      '--start',
      '5',
      '--expected-revision',
      laterEdit.resultingRevision,
      '--idempotency-key',
      'denied',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(denied.json()).toMatchObject({ error: { code: 'APPROVAL_REQUIRED' } });
    expect(store.readHead(projectId)?.revision).toBe(laterEdit.resultingRevision);

    const changedSource = sandbox.path('changed.srt');
    writeFileSync(changedSource, '1\n00:00:00,100 --> 00:00:01,250\nمتن دیگر\n', 'utf8');
    const conflict = await runBundled([
      'caption',
      'import',
      changedSource,
      '--project',
      projectId,
      '--start',
      '2',
      '--expected-revision',
      before.resultingRevision,
      '--idempotency-key',
      'import-1',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(conflict.code).toBe(1);
    expect(conflict.json()).toMatchObject({ error: { code: 'PROJECT_HEAD_REQUEST_CONFLICT' } });
    expect(store.readHead(projectId)?.revision).toBe(laterEdit.resultingRevision);

    const overlappingSource = sandbox.path('overlap.srt');
    writeFileSync(overlappingSource, '1\n00:00:00,100 --> 00:00:01,250\nOverlapping\n', 'utf8');
    const overlap = await runBundled([
      'caption',
      'import',
      overlappingSource,
      '--project',
      projectId,
      '--start',
      '2',
      '--expected-revision',
      laterEdit.resultingRevision,
      '--idempotency-key',
      'import-2',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(overlap.code).toBe(1);
    expect(overlap.json()).toMatchObject({ error: { code: 'CAPTION_IMPORT_OVERLAP' } });
    expect(store.readHead(projectId)?.revision).toBe(laterEdit.resultingRevision);

    const malformedSource = sandbox.path('malformed.srt');
    writeFileSync(malformedSource, 'not a cue\n', 'utf8');
    const malformed = await runBundled([
      'caption',
      'import',
      malformedSource,
      '--project',
      projectId,
      '--start',
      '5',
      '--expected-revision',
      laterEdit.resultingRevision,
      '--idempotency-key',
      'malformed',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(malformed.code).toBe(1);
    expect(malformed.json()).toMatchObject({ error: { code: 'CAPTION_IMPORT_INVALID' } });

    const invalidTimingSource = sandbox.path('invalid-timing.srt');
    writeFileSync(
      invalidTimingSource,
      '1\n00:00:61,000 --> 00:01:02,000\ninvalid\n\n2\n00:01:03,000 --> 00:01:04,000\nمی‌رویم\n',
      'utf8',
    );
    const beforeInvalidTiming = store.readHead(projectId)!;
    const invalidTiming = await runBundled([
      'caption',
      'import',
      invalidTimingSource,
      '--project',
      projectId,
      '--start',
      '5',
      '--expected-revision',
      beforeInvalidTiming.revision,
      '--idempotency-key',
      'invalid-timing',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(invalidTiming.code, invalidTiming.all).toBe(1);
    expect(invalidTiming.json()).toMatchObject({ error: { code: 'CAPTION_IMPORT_INVALID' } });
    expect(store.readHead(projectId)).toEqual(beforeInvalidTiming);

    const longSource = sandbox.path('too-long.srt');
    writeFileSync(longSource, '1\n00:00:00,000 --> 03:00:00,001\nToo long\n', 'utf8');
    const tooLong = await runBundled([
      'caption',
      'import',
      longSource,
      '--project',
      projectId,
      '--start',
      '5',
      '--expected-revision',
      laterEdit.resultingRevision,
      '--idempotency-key',
      'too-long',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(tooLong.code).toBe(1);
    expect(tooLong.json()).toMatchObject({ error: { code: 'CAPTION_IMPORT_DURATION_LIMIT' } });

    const oversizedSource = sandbox.path('oversized.srt');
    writeFileSync(oversizedSource, Buffer.alloc(8 * 1024 * 1024 + 1, 0x61));
    const oversized = await runBundled([
      'caption',
      'import',
      oversizedSource,
      '--project',
      projectId,
      '--start',
      '5',
      '--expected-revision',
      laterEdit.resultingRevision,
      '--idempotency-key',
      'oversized',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(oversized.code).toBe(1);
    expect(oversized.json()).toMatchObject({ error: { code: 'CAPTION_IMPORT_FILE_INVALID' } });
    expect(store.readHead(projectId)?.revision).toBe(laterEdit.resultingRevision);

    const vttSource = sandbox.path('second.vtt');
    writeFileSync(vttSource, '\uFEFFWEBVTT\n\n00:00:00.000 --> 00:00:00.500\nSecond cue\n', 'utf8');
    const beforeExplicitFalse = store.readHead(projectId)!;
    const explicitFalse = store.commit({
      projectId,
      expectedRevision: beforeExplicitFalse.revision,
      requestKey: 'disable-caption-burn-in',
      policyDigest: 'fixture',
      operationDigest: 'disable-burn-in',
      bundle: {
        ...beforeExplicitFalse.bundle,
        visual: {
          ...beforeExplicitFalse.bundle.visual,
          pluginData: {
            ...beforeExplicitFalse.bundle.visual.pluginData,
            'joy.captions.burnIn': false,
          },
        },
      },
    });
    const vttImport = await runBundled([
      'caption',
      'import',
      vttSource,
      '--project',
      projectId,
      '--start',
      '5',
      '--expected-revision',
      explicitFalse.resultingRevision,
      '--idempotency-key',
      'import-vtt',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(vttImport.code, vttImport.all).toBe(0);
    expect(vttImport.json()).toMatchObject({
      result: { kind: 'caption-imported', cueCount: 1, durationUs: 500_000 },
    });
    expect(store.readHead(projectId)?.bundle.visual.pluginData['joy.captions.burnIn']).toBe(false);
    const vttRevision = store.readHead(projectId)!.revision;
    const undoArgs = [
      'caption',
      'undo',
      '--project',
      projectId,
      '--expected-revision',
      vttRevision,
      '--sqlite-path',
      database,
      '--format=json',
    ];
    const deniedUndo = await runBundled([...undoArgs, '--idempotency-key', 'import-vtt']);
    expect(deniedUndo.json()).toMatchObject({ error: { code: 'APPROVAL_REQUIRED' } });
    const differentPolicy = await runBundled([
      ...undoArgs,
      '--idempotency-key',
      'disable-caption-burn-in',
      '--apply',
    ]);
    expect(differentPolicy.json()).toMatchObject({ error: { code: 'CAPTION_IMPORT_NOT_FOUND' } });
    expect(store.readHead(projectId)?.revision).toBe(vttRevision);
    const approvedUndo = [
      ...undoArgs,
      '--idempotency-key',
      'import-vtt',
      '--request-id',
      'replay-caption-undo',
      '--apply',
    ];
    const undone = await sandbox.run(approvedUndo);
    expect(undone.code, undone.all).toBe(0);
    expect(undone.json()).toMatchObject({
      result: {
        kind: 'caption-import-undone',
        receipt: { projectId, baseRevision: vttRevision },
      },
    });
    const restored = store.readHead(projectId)!;
    expect(restored.revision).not.toBe(vttRevision);
    expect(restored.bundle).toEqual({
      ...beforeExplicitFalse.bundle,
      visual: {
        ...beforeExplicitFalse.bundle.visual,
        pluginData: {
          ...beforeExplicitFalse.bundle.visual.pluginData,
          'joy.captions.burnIn': false,
        },
      },
    });
    const exactReplay = await runBundled(approvedUndo);
    expect(exactReplay.code).toBe(0);
    expect(exactReplay.json()).toEqual(undone.json());
  } finally {
    store.close();
  }
});

it('refuses caption import when the saved root has ambiguous caption-track topology', async () => {
  const projectId = 'caption-import-ambiguous';
  const database = sandbox.path('ambiguous.sqlite3');
  const source = sandbox.path('ambiguous.srt');
  writeFileSync(source, '1\n00:00:00,000 --> 00:00:00,500\nCue\n', 'utf8');
  const { timeline, visual } = createEmptyEditorProject({
    projectId,
    title: 'Ambiguous fixture',
    width: 640,
    height: 360,
    fps: 30,
    now: '2026-11-24T10:00:00.000Z',
  });
  const root = visual.compositions[visual.rootCompositionId]!;
  const ambiguousVisual = {
    ...visual,
    compositions: {
      ...visual.compositions,
      [root.id]: {
        ...root,
        tracks: [
          ...root.tracks,
          {
            ...root.tracks.find((track) => track.kind === 'caption')!,
            id: 'caption-track-2',
            order: 1,
          },
        ],
      },
    },
  };
  const store = new SqliteProjectHeadStore(database);
  try {
    const seeded = store.commit({
      projectId,
      expectedRevision: null,
      requestKey: 'seed-ambiguous',
      policyDigest: 'fixture',
      operationDigest: 'fixture',
      bundle: {
        timeline,
        visual: ambiguousVisual,
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
    const result = await sandbox.run([
      'caption',
      'import',
      source,
      '--project',
      projectId,
      '--start',
      '0',
      '--expected-revision',
      seeded.resultingRevision,
      '--idempotency-key',
      'ambiguous-import',
      '--apply',
      '--sqlite-path',
      database,
      '--format=json',
    ]);
    expect(result.code).toBe(1);
    expect(result.json()).toMatchObject({ error: { code: 'CAPTION_IMPORT_TOPOLOGY_UNSUPPORTED' } });
    expect(store.readHead(projectId)?.revision).toBe(seeded.resultingRevision);
  } finally {
    store.close();
  }
});
