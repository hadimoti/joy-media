import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  VIDEO_MASK_SOURCE_PLUGIN_KEY,
} from '@joy-media/project-schema';
import type {
  CreativeArtifactV2,
  LookInstancesDocument,
  WorkflowGraphV2,
} from '@joy-media/project-schema';
import {
  createLegacyAnimationFixture,
  emptySpikeProject,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import type { ProjectDocumentBundle } from './project-package.js';
import {
  executeSqliteProjectCommand,
  undoSqliteProjectCommand,
  redoSqliteProjectCommand,
} from './command-head-writer.js';
import { SqliteJoyCodeSessionStore } from './joy-code-session-store.js';
import { verifyCanonicalProjectIdPositions } from './project-bundle-identity.js';
import { migrateLegacyProjectToFolder } from './project-folder-migration.js';
import {
  InvalidProjectHeadInputError,
  ProjectHeadPublicationInProgressError,
  ProjectHeadTrashedError,
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  ProjectLifecycleConflictError,
  SqliteProjectHeadStore,
  readSavedProjectHeadFromDatabase,
  readSavedProjectLifecycleFromDatabase,
  StaleProjectHeadError,
  ProjectLifecycleUnsupportedError,
} from './project-head-store.js';

function bundle(title = 'Initial'): ProjectDocumentBundle {
  const timeline = { ...emptySpikeProject(), id: 'embedded-timeline-id' };
  const visual = { ...createLegacyAnimationFixture(), id: 'embedded-visual-id', title };
  const artifact: CreativeArtifactV2 = {
    id: 'script-a',
    kind: 'script',
    schemaVersion: 1,
    revision: 1,
    label: 'Opening line',
    contentRef: { type: 'inline', value: title },
    binding: { type: 'none' },
    provenance: {
      sourceArtifactIds: [],
      inputHashes: [],
      createdBy: { type: 'human', id: 'test' },
    },
    createdAt: '2026-11-24T00:00:00.000Z',
    updatedAt: '2026-11-24T00:00:00.000Z',
  };
  const graph: WorkflowGraphV2 = {
    schemaVersion: 1,
    nodes: [
      {
        id: 'trim-a',
        type: 'transform.trim',
        schemaVersion: 1,
        label: 'Trim opening',
        inputs: [],
        outputs: [],
        config: {},
        executionPolicy: { requiredCapabilities: [], requiresApproval: false },
      },
    ],
    edges: [],
  };
  const lookInstances: LookInstancesDocument = {
    id: 'embedded-looks-id',
    schemaVersion: 1,
    instances: {
      'look-a': {
        id: 'look-a',
        definitionId: 'editorial-clean',
        definitionVersion: 1,
        compositionId: 'root',
        entityBindings: { headline: 'title-a' },
        controlValues: { energy: 0.5 },
        overriddenBindingIds: [],
        createdEntityIds: ['title-a'],
      },
    },
  };
  return {
    timeline,
    visual,
    graph,
    artifacts: {
      artifacts: { [artifact.id]: artifact },
      versions: {
        [artifact.id]: [
          {
            id: 'script-a-version-0',
            artifactId: artifact.id,
            revision: 0,
            contentRef: { type: 'inline', value: 'Earlier line' },
            provenance: artifact.provenance,
            createdAt: '2026-11-23T00:00:00.000Z',
          },
        ],
      },
    },
    lookInstances,
  };
}

function request(
  projectId: string,
  bundleValue: ProjectDocumentBundle,
  requestKey: string,
  expectedRevision: string | null,
) {
  return {
    projectId,
    bundle: bundleValue,
    requestKey,
    expectedRevision,
    policyDigest: 'policy-sha256',
    operationDigest: 'operation-sha256',
  };
}

function authoredSpeedFixture() {
  const sourceFrameRate = { num: 30, den: 1 };
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'hold' },
        { at: 1, speed: 1, easing: 'hold' },
      ],
    },
    { startUs: 0, endUs: 4_000_000, mediaDurationUs: 12_000_000, direction: 'forward' },
    4_000_000,
  );
  const compiled = resolveSpeedCurveEdit(placement, { sourceFrameRate });
  if (!compiled.ok) throw new Error(compiled.reason);
  const originalBytes = Buffer.alloc(123, 1);
  const asset = {
    id: 'authored-source',
    kind: 'video' as const,
    displayName: 'Authored media',
    sha256: createHash('sha256').update(originalBytes).digest('hex'),
    bytes: originalBytes.length,
    descriptor: { mimeType: 'video/mp4', durationUs: 12_000_000 },
  };
  const clip = makeVideoClip('authored-clip', 0, placement.durationUs, {
    assetId: asset.id,
    sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
    timeRemap: compiled.remap,
    speedCurve: {
      version: 1,
      placement,
      effectiveSpeedScale: compiled.effectiveSpeedScale,
      pitchMode: 'follow-rate',
      assetId: asset.id,
      kind: asset.kind,
      sha256: asset.sha256,
      bytes: asset.bytes,
      sourceFrameRate,
    },
  });
  return { asset, clip, originalBytes };
}

describe('SqliteProjectHeadStore', () => {
  it.each(['mask', 'transition', 'replacement-audio'] as const)(
    'refuses a new saved retime with %s and permits cleanup and its exact inverse',
    (kind) => {
      const database = new DatabaseSync(':memory:');
      try {
        const store = new SqliteProjectHeadStore({ database });
        const projectId = `authored-companion-${kind}`;
        const { asset, clip } = authoredSpeedFixture();
        const before = makeVideoClip(clip.id, clip.startUs, clip.durationUs, {
          assetId: asset.id,
          sourceInUs: clip.sourceInUs,
        });
        const companion = {
          ...asset,
          id: 'companion',
          kind: kind === 'mask' ? ('video' as const) : ('audio' as const),
          sha256: 'b'.repeat(64),
          descriptor: {
            ...asset.descriptor,
            mimeType: kind === 'mask' ? 'video/mp4' : 'audio/wav',
          },
        };
        const legacy = bundle();
        const visual = {
          ...legacy.visual,
          assets: { ...legacy.visual.assets, [asset.id]: asset, [companion.id]: companion },
          ...(kind === 'mask'
            ? {
                pluginData: {
                  ...legacy.visual.pluginData,
                  [VIDEO_MASK_SOURCE_PLUGIN_KEY]: { [clip.id]: companion.id },
                },
              }
            : {}),
          ...(kind === 'transition'
            ? {
                transitions: [
                  {
                    id: 'cut-companion',
                    trackId: 'track-0',
                    leftClipId: clip.id,
                    rightClipId: 'neighbor',
                    type: 'crossfade',
                    durationUs: 200_000,
                  },
                ],
              }
            : {}),
          ...(kind === 'replacement-audio'
            ? {
                audio: {
                  clips: {
                    [clip.id]: {
                      sourceAssetId: companion.id,
                      gain: 1,
                      pan: 0,
                      mute: false,
                      solo: false,
                    },
                  },
                  buses: [],
                  effects: [],
                },
              }
            : {}),
        };
        const neighbor = makeVideoClip('neighbor', clip.durationUs, 2_000_000, {
          assetId: asset.id,
        });
        const timeline = withClips(legacy.timeline, 'track-0', [before, neighbor]);
        const original = { ...legacy, timeline, visual };
        const meta = { projectId, actor: { type: 'human' as const, id: 'qa' } };
        const seed = store.commit(request(projectId, original, 'seed', null));
        const payload = { compositionId: 'root', trackId: 'track-0', clipId: clip.id };
        const snapshot = store.readHead(projectId);
        const counters = () => ({
          receipts: database.prepare('SELECT count(*) AS count FROM project_head_receipts').get(),
          history: database
            .prepare('SELECT count(*) AS count FROM project_head_command_history')
            .get(),
        });
        const priorCounts = counters();
        expect(() =>
          executeSqliteProjectCommand(store, {
            ...meta,
            requestId: 'blocked',
            expectedRevision: seed.resultingRevision,
            command: { type: 'timeline.retimeClip', payload: { ...payload, before, after: clip } },
          }),
        ).toThrow(/requires a standalone clip/);
        expect(store.readHead(projectId)).toEqual(snapshot);
        expect(counters()).toEqual(priorCounts);

        const oldSavedState = store.commit(
          request(
            projectId,
            {
              ...original,
              timeline: withClips(timeline, 'track-0', [clip, neighbor]),
            },
            'historical',
            seed.resultingRevision,
          ),
        );
        const historical = store.readHead(projectId)!.bundle;
        const clean = executeSqliteProjectCommand(store, {
          ...meta,
          requestId: 'cleanup',
          expectedRevision: oldSavedState.resultingRevision,
          command: {
            type: 'timeline.retimeClip',
            payload: { ...payload, before: clip, after: before },
          },
        });
        expect(
          store.readHead(projectId)?.bundle.timeline.compositions.root!.tracks[0]!.clips[0],
        ).toEqual(before);
        undoSqliteProjectCommand(store, {
          ...meta,
          requestId: 'restore-existing',
          expectedRevision: clean.resultingRevision,
        });
        expect(store.readHead(projectId)?.bundle).toEqual(historical);
      } finally {
        database.close();
      }
    },
  );

  it('saves paired retime direction and restores the exact pair through native history', () => {
    const database = new DatabaseSync(':memory:');
    try {
      const store = new SqliteProjectHeadStore({ database });
      const projectId = 'authored-retime-pair';
      const { asset, clip } = authoredSpeedFixture();
      const before = makeVideoClip(clip.id, clip.startUs, clip.durationUs, {
        assetId: asset.id,
        sourceInUs: 0,
      });
      const authored = clip.speedCurve!;
      const compiled = resolveSpeedCurveEdit(
        { ...authored.placement, source: { ...authored.placement.source, direction: 'reverse' } },
        { sourceFrameRate: authored.sourceFrameRate! },
      );
      if (!compiled.ok) throw new Error(compiled.reason);
      const after = {
        ...before,
        sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
        timeRemap: compiled.remap,
        speedCurve: {
          ...authored,
          placement: compiled.placement,
          effectiveSpeedScale: compiled.effectiveSpeedScale,
        },
      };
      const baseline = bundle();
      const item = {
        id: before.id,
        compositionId: 'root',
        trackId: 'track-0',
        elementKind: 'video' as const,
        startUs: before.startUs,
        durationUs: before.durationUs,
        source: { kind: 'asset' as const, id: asset.id },
        sourceInUs: 0,
        withinTrackOrder: 11,
      };
      const initial: ProjectDocumentBundle = {
        ...baseline,
        timeline: withClips(baseline.timeline, 'track-0', [before]),
        visual: {
          ...baseline.visual,
          assets: { ...baseline.visual.assets, [asset.id]: asset },
          universalTimeline: { schemaVersion: 2, items: [item] },
        },
      };
      const meta = { projectId, actor: { type: 'human' as const, id: 'qa' } };
      const seed = store.commit(request(projectId, initial, 'seed', null));
      const savedBefore = store.readHead(projectId)!.bundle;
      const changed = executeSqliteProjectCommand(store, {
        ...meta,
        requestId: 'reverse-curve',
        expectedRevision: seed.resultingRevision,
        command: {
          type: 'timeline.retimeClip',
          payload: { compositionId: 'root', trackId: 'track-0', clipId: before.id, before, after },
        },
      });
      const savedAfter = store.readHead(projectId)!.bundle;
      expect(savedAfter.timeline.compositions.root!.tracks[0]!.clips).toEqual([after]);
      expect(savedAfter.visual.universalTimeline).toEqual({
        schemaVersion: 2,
        items: [{ ...item, sourceInUs: 3_999_999 }],
      });
      const undo = undoSqliteProjectCommand(store, {
        ...meta,
        requestId: 'undo-reverse',
        expectedRevision: changed.resultingRevision,
      });
      expect(store.readHead(projectId)!.bundle).toEqual(savedBefore);
      redoSqliteProjectCommand(store, {
        ...meta,
        requestId: 'redo-reverse',
        expectedRevision: undo.resultingRevision,
      });
      expect(store.readHead(projectId)!.bundle).toEqual(savedAfter);

      const beforeNoop = store.readHead(projectId)!;
      const counters = () => ({
        receipts: database.prepare('SELECT count(*) AS count FROM project_head_receipts').get(),
        history: database
          .prepare('SELECT count(*) AS count FROM project_head_command_history')
          .get(),
      });
      const beforeCounters = counters();
      expect(() =>
        executeSqliteProjectCommand(store, {
          ...meta,
          requestId: 'identical-curve',
          expectedRevision: beforeNoop.revision,
          command: {
            type: 'timeline.retimeClip',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clipId: before.id,
              before: after,
              after,
            },
          },
        }),
      ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_NO_CHANGE' }));
      expect(store.readHead(projectId)).toEqual(beforeNoop);
      expect(counters()).toEqual(beforeCounters);
    } finally {
      database.close();
    }
  });

  it('reopens the exact authored speed pair and rejects changed identity before saving', () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-authored-speed-head-'));
    const filename = join(directory, 'head.sqlite3');
    const projectId = 'authored-speed-native';
    try {
      const { asset, clip, originalBytes } = authoredSpeedFixture();
      const seed = bundle();
      const original = {
        ...seed,
        timeline: withClips(seed.timeline, 'track-0', [clip]),
        visual: { ...seed.visual, assets: { ...seed.visual.assets, [asset.id]: asset } },
      };
      // The project head validates saved identity. The source file need not be online.
      const sourceFile = join(directory, 'offline-source.mp4');
      writeFileSync(sourceFile, originalBytes);
      const first = new SqliteProjectHeadStore(filename);
      let revision: string;
      try {
        revision = first.commit(request(projectId, original, 'seed', null)).resultingRevision;
      } finally {
        first.close();
      }
      rmSync(sourceFile);
      const database = new DatabaseSync(filename);
      try {
        const store = new SqliteProjectHeadStore({ database });
        const before = store.readHead(projectId)!;
        expect(before.revision).toBe(revision);
        expect(before.bundle.timeline.compositions.root!.tracks[0]!.clips).toEqual(
          original.timeline.compositions.root!.tracks[0]!.clips,
        );
        const receiptsBefore = database
          .prepare('SELECT count(*) AS count FROM project_head_receipts')
          .get();
        const historyBefore = database
          .prepare('SELECT count(*) AS count FROM project_head_undo')
          .get();
        expect(() => store.commit(request(projectId, before.bundle, 'stale', 'stale'))).toThrow(
          StaleProjectHeadError,
        );
        const canonical = before.bundle.visual.assets[asset.id]!;
        for (const [key, changed] of [
          ['hash', { ...canonical, sha256: 'b'.repeat(64) }],
          ['bytes', { ...canonical, bytes: asset.bytes + 1 }],
          [
            'duration',
            { ...canonical, descriptor: { ...asset.descriptor, durationUs: 11_000_000 } },
          ],
        ] as const) {
          const invalid = {
            ...before.bundle,
            visual: {
              ...before.bundle.visual,
              assets: { ...before.bundle.visual.assets, [asset.id]: changed },
            },
          };
          // The 4s map still fits the 11s descriptor. Exact source authority is the refusal.
          expect(() => store.commitWithUndo(request(projectId, invalid, key, revision))).toThrow(
            /Authored speed source changed for clip authored-clip/,
          );
        }
        expect(store.readHead(projectId)).toEqual(before);
        expect(
          database.prepare('SELECT count(*) AS count FROM project_head_receipts').get(),
        ).toEqual(receiptsBefore);
        expect(database.prepare('SELECT count(*) AS count FROM project_head_undo').get()).toEqual(
          historyBefore,
        );
        const offlineSave = {
          ...before.bundle,
          visual: { ...before.bundle.visual, title: 'Source offline' },
        };
        expect(
          store.commit(request(projectId, offlineSave, 'offline-title', revision))
            .resultingRevision,
        ).not.toBe(revision);
        expect(store.readHead(projectId)?.bundle).toEqual(offlineSave);
      } finally {
        database.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses a known-duration trim or mixed asset shrink without advancing the head, receipts or history', () => {
    const database = new DatabaseSync(':memory:');
    try {
      const store = new SqliteProjectHeadStore({ database });
      const projectId = 'known-media-boundary';
      const asset = {
        id: 'media',
        kind: 'video' as const,
        displayName: 'Synthetic media',
        descriptor: { mimeType: 'video/mp4', durationUs: 12_000_000 },
      };
      const clip = { ...makeVideoClip('clip', 0, 12_000_000), assetId: asset.id };
      const initial = bundle();
      const original = {
        ...initial,
        timeline: withClips(initial.timeline, 'track-0', [clip]),
        visual: { ...initial.visual, assets: { ...initial.visual.assets, [asset.id]: asset } },
      };
      const seeded = store.commit(request(projectId, original, 'seed', null));
      const revision = seeded.resultingRevision;
      const before = store.readHead(projectId);
      const retime = (durationUs: number) =>
        withClips(original.timeline, 'track-0', [{ ...clip, durationUs }]);
      const overrun = { ...original, timeline: retime(13_000_000) };
      const smaller = {
        ...original,
        timeline: retime(11_000_000),
        visual: {
          ...original.visual,
          assets: {
            ...original.visual.assets,
            [asset.id]: {
              ...asset,
              descriptor: { ...asset.descriptor, durationUs: 10_000_000 },
            },
          },
        },
      };
      for (const [key, rejected] of [
        ['overrun', overrun],
        ['mixed-shrink', smaller],
      ] as const) {
        expect(() => store.commitWithUndo(request(projectId, rejected, key, revision))).toThrow(
          expect.objectContaining({ code: 'PROJECT_HEAD_INVALID_INPUT' }),
        );
        expect(store.readHead(projectId)).toEqual(before);
        expect(store.readReceipt(projectId, key)).toBeUndefined();
      }
      expect(database.prepare('SELECT COUNT(*) AS count FROM project_head_undo').get()).toEqual({
        count: 0,
      });
      expect(database.prepare('SELECT COUNT(*) AS count FROM project_head_receipts').get()).toEqual(
        { count: 1 },
      );
    } finally {
      database.close();
    }
  });

  it('only lets exact recorded Undo restore an existing legacy media overrun', () => {
    const database = new DatabaseSync(':memory:');
    try {
      const store = new SqliteProjectHeadStore({ database });
      const projectId = 'legacy-trim-undo';
      const source = {
        id: 'media',
        kind: 'audio' as const,
        displayName: 'Synthetic audio',
        descriptor: { mimeType: 'audio/wav', durationUs: 12_000_000 },
      };
      const clip = { ...makeVideoClip('clip', 0, 13_000_000), assetId: source.id };
      const initial = bundle();
      const legacy = {
        ...initial,
        timeline: withClips(initial.timeline, 'track-0', [clip]),
        visual: { ...initial.visual, assets: { ...initial.visual.assets, [source.id]: source } },
      };
      const meta = { projectId, actor: { type: 'human' as const, id: 'qa' } };
      const seed = store.commit(request(projectId, legacy, 'seed', null));
      const shortened = executeSqliteProjectCommand(store, {
        ...meta,
        requestId: 'legal-repair',
        expectedRevision: seed.resultingRevision,
        command: {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: clip.id,
            newEndUs: 11_000_000,
          },
        },
      });
      const fixed = store.readHead(projectId)!;
      const forged = {
        ...legacy,
        timeline: withClips(legacy.timeline, 'track-0', [{ ...clip, durationUs: 14_000_000 }]),
      };
      expect(() =>
        store.commitWithUndo(request(projectId, forged, 'forged', shortened.resultingRevision), {
          kind: 'undo',
          position: 1,
        }),
      ).toThrow(expect.objectContaining({ code: 'PROJECT_HEAD_INVALID_INPUT' }));
      expect(store.readHead(projectId)).toEqual(fixed);
      expect(store.readReceipt(projectId, 'forged')).toBeUndefined();

      const undone = undoSqliteProjectCommand(store, {
        ...meta,
        requestId: 'exact-undo',
        expectedRevision: shortened.resultingRevision,
      });
      expect(store.readHead(projectId)?.bundle).toEqual(legacy);
      const redone = redoSqliteProjectCommand(store, {
        ...meta,
        requestId: 'exact-redo',
        expectedRevision: undone.resultingRevision,
      });
      expect(store.readHead(projectId)?.bundle).toEqual(fixed.bundle);

      expect(() =>
        store.commitWithUndo(
          request(projectId, legacy, 'unproved-restore', redone.resultingRevision),
        ),
      ).toThrow(expect.objectContaining({ code: 'PROJECT_HEAD_INVALID_INPUT' }));

      const carry = store.commit(
        request(projectId, legacy, 'snapshot-history-exact', redone.resultingRevision),
      );
      expect(store.readHead(projectId)).toMatchObject({
        revision: carry.resultingRevision,
        bundle: legacy,
      });
      // An approved legal change stores the legacy state as its exact snapshot inverse.
      const saved = store.commitWithUndo(
        request(projectId, fixed.bundle, 'approved-repair', carry.resultingRevision),
      );
      expect(() =>
        store.commit(request(projectId, forged, 'snapshot-forged', saved.resultingRevision)),
      ).toThrow(expect.objectContaining({ code: 'PROJECT_HEAD_INVALID_INPUT' }));
      const snapshotUndo = store.commit(
        request(projectId, legacy, 'snapshot-exact', saved.resultingRevision),
      );
      expect(store.readHead(projectId)).toMatchObject({
        revision: snapshotUndo.resultingRevision,
        bundle: legacy,
      });
    } finally {
      database.close();
    }
  });

  it('trashes and restores atomically, blocks old SQL writers, and preserves exact replay', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-lifecycle-')), 'head.sqlite3');
    const first = new SqliteProjectHeadStore(filePath);
    const reopened = new SqliteProjectHeadStore(filePath);
    const projectId = 'lifecycle-native';
    const seeded = first.commit(request(projectId, bundle(), 'seed', null));
    const trashRequest = {
      projectId,
      requestKey: 'trash-review-1',
      expectedRevision: seeded.resultingRevision,
      expectedGeneration: 0,
      policyDigest: 'native-project-lifecycle-v1',
      operationDigest: JSON.stringify({ operation: 'project.trash', projectId }),
      action: 'trash' as const,
    };
    try {
      const trashed = first.transitionProjectLifecycle(trashRequest);
      expect(trashed).toMatchObject({ action: 'trash', state: 'trashed', replayed: false });
      expect(reopened.transitionProjectLifecycle(trashRequest)).toMatchObject({
        action: 'trash',
        state: 'trashed',
        replayed: true,
      });
      expect(reopened.projectLifecycle(projectId)).toMatchObject({
        state: 'trashed',
        generation: 1,
        headRevision: seeded.resultingRevision,
      });
      const olderWriter = new DatabaseSync(filePath);
      try {
        expect(() =>
          olderWriter
            .prepare('UPDATE project_heads SET revision = ? WHERE project_id = ?')
            .run('revision-old-writer', projectId),
        ).toThrow(/PROJECT_TRASHED/u);
      } finally {
        olderWriter.close();
      }
      expect(reopened.readHead(projectId)).toMatchObject({
        revision: seeded.resultingRevision,
        bundle: bundle(),
      });
      expect(() =>
        reopened.commit(
          request(
            projectId,
            { ...bundle(), visual: { ...bundle().visual, title: 'Old writer' } },
            'older-writer-edit',
            seeded.resultingRevision,
          ),
        ),
      ).toThrow(ProjectHeadTrashedError);

      const restoreRequest = {
        ...trashRequest,
        requestKey: 'restore-review-1',
        expectedGeneration: 1,
        action: 'restore' as const,
        operationDigest: JSON.stringify({ operation: 'project.restore', projectId }),
      };
      const restored = reopened.transitionProjectLifecycle(restoreRequest);
      expect(restored).toMatchObject({ action: 'restore', state: 'active', replayed: false });
      expect(first.transitionProjectLifecycle(trashRequest)).toMatchObject({
        action: 'trash',
        state: 'trashed',
        replayed: true,
      });
      expect(first.projectLifecycle(projectId)).toMatchObject({ state: 'active', generation: 2 });
      expect(first.readHead(projectId)?.bundle).toEqual(bundle());
      expect(() =>
        first.transitionProjectLifecycle({
          ...trashRequest,
          requestKey: 'restore-review-1',
          operationDigest: 'different-lifecycle-operation',
        }),
      ).toThrow(ProjectHeadRequestConflictError);
    } finally {
      first.close();
      reopened.close();
    }
  });

  it('refuses trash purge when another writer restored the project after the lifecycle snapshot', () => {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-project-lifecycle-purge-cas-')),
      'head.sqlite3',
    );
    const first = new SqliteProjectHeadStore(filePath);
    const peer = new SqliteProjectHeadStore(filePath);
    const projectId = 'lifecycle-purge-race';
    const saved = first.commit(request(projectId, bundle(), 'seed', null));
    try {
      first.transitionProjectLifecycle({
        action: 'trash',
        projectId,
        requestKey: 'trash',
        expectedRevision: saved.resultingRevision,
        expectedGeneration: 0,
        policyDigest: 'policy',
        operationDigest: 'trash',
      });
      peer.transitionProjectLifecycle({
        action: 'restore',
        projectId,
        requestKey: 'restore',
        expectedRevision: saved.resultingRevision,
        expectedGeneration: 1,
        policyDigest: 'policy',
        operationDigest: 'restore',
      });
      expect(() => first.purgeHead(projectId, saved.resultingRevision, 1)).toThrow(
        ProjectLifecycleConflictError,
      );
      expect(first.readHead(projectId)?.revision).toBe(saved.resultingRevision);
      expect(first.projectLifecycle(projectId)).toMatchObject({ state: 'active', generation: 2 });
    } finally {
      first.close();
      peer.close();
    }
  });

  it('compares the expected head and preserves the trashed marker across an older-writer revision', () => {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-project-lifecycle-cas-')),
      'head.sqlite3',
    );
    const store = new SqliteProjectHeadStore(filePath);
    const projectId = 'lifecycle-concurrent';
    const seeded = store.commit(request(projectId, bundle(), 'seed', null));
    const transition = {
      projectId,
      requestKey: 'trash-cas',
      expectedRevision: seeded.resultingRevision,
      expectedGeneration: 0,
      policyDigest: 'native-project-lifecycle-v1',
      operationDigest: 'project-trash-v1',
      action: 'trash' as const,
    };
    try {
      store.transitionProjectLifecycle(transition);
      expect(() =>
        store.transitionProjectLifecycle({
          ...transition,
          requestKey: 'stale',
          expectedRevision: 'stale',
        }),
      ).toThrow(StaleProjectHeadError);
      expect(store.projectLifecycle(projectId)).toMatchObject({ state: 'trashed' });
      expect(() =>
        store.commit(request(projectId, bundle('blocked'), 'blocked', seeded.resultingRevision)),
      ).toThrow(ProjectHeadTrashedError);
    } finally {
      store.close();
    }
  });

  it('rolls back lifecycle metadata when the same-transaction receipt insert fails', () => {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-project-lifecycle-rollback-')),
      'head.sqlite3',
    );
    const store = new SqliteProjectHeadStore(filePath);
    const seeded = store.commit(request('lifecycle-rollback', bundle(), 'seed', null));
    const fault = new DatabaseSync(filePath);
    fault.exec(`CREATE TRIGGER fail_lifecycle_receipt BEFORE INSERT ON project_head_receipts
      WHEN NEW.request_key_digest = '${createHash('sha256').update('trash-rollback').digest('hex')}'
      BEGIN SELECT RAISE(ABORT, 'injected lifecycle receipt fault'); END`);
    try {
      expect(() =>
        store.transitionProjectLifecycle({
          action: 'trash',
          projectId: 'lifecycle-rollback',
          requestKey: 'trash-rollback',
          expectedRevision: seeded.resultingRevision,
          expectedGeneration: 0,
          policyDigest: 'policy',
          operationDigest: 'operation',
        }),
      ).toThrow('injected lifecycle receipt fault');
      expect(store.projectLifecycle('lifecycle-rollback')).toMatchObject({
        kind: 'found',
        state: 'active',
        generation: 0,
      });
      expect(
        store.readOperationReceipt({
          projectId: 'lifecycle-rollback',
          requestKey: 'trash-rollback',
          expectedRevision: seeded.resultingRevision,
          policyDigest: 'policy',
          operationDigest: 'operation',
        }),
      ).toBeUndefined();
    } finally {
      fault.close();
      store.close();
    }
  });

  it('preserves a newer saved head when trash was approved against an older revision', () => {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-project-lifecycle-peer-')),
      'head.sqlite3',
    );
    const first = new SqliteProjectHeadStore(filePath);
    const peer = new SqliteProjectHeadStore(filePath);
    const seeded = first.commit(request('lifecycle-peer', bundle(), 'seed', null));
    const updatedBundle = { ...bundle('Peer edit'), timeline: { ...bundle().timeline } };
    const updated = peer.commit(
      request('lifecycle-peer', updatedBundle, 'peer-edit', seeded.resultingRevision),
    );
    const staleTrash = {
      action: 'trash' as const,
      projectId: 'lifecycle-peer',
      requestKey: 'stale-trash',
      expectedRevision: seeded.resultingRevision,
      expectedGeneration: 0,
      policyDigest: 'policy',
      operationDigest: 'trash',
    };
    try {
      expect(() => first.transitionProjectLifecycle(staleTrash)).toThrow(
        new StaleProjectHeadError(updated.resultingRevision),
      );
      expect(first.projectLifecycle('lifecycle-peer')).toMatchObject({ state: 'active' });
      expect(first.readHead('lifecycle-peer')?.bundle).toEqual(updatedBundle);
      const approved = first.transitionProjectLifecycle({
        ...staleTrash,
        requestKey: 'current-trash',
        expectedRevision: updated.resultingRevision,
        expectedGeneration: 0,
      });
      expect(approved.state).toBe('trashed');
      const restored = first.transitionProjectLifecycle({
        ...staleTrash,
        action: 'restore',
        requestKey: 'current-restore',
        expectedRevision: updated.resultingRevision,
        expectedGeneration: 1,
        operationDigest: 'restore',
      });
      expect(restored.state).toBe('active');
      expect(first.readHead('lifecycle-peer')?.bundle).toEqual(updatedBundle);
    } finally {
      first.close();
      peer.close();
    }
  });

  it('fails closed on a future lifecycle metadata version without changing the head', () => {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-project-lifecycle-future-')),
      'head.sqlite3',
    );
    const store = new SqliteProjectHeadStore(filePath);
    const seeded = store.commit(request('lifecycle-future', bundle(), 'seed', null));
    const fault = new DatabaseSync(filePath);
    try {
      store.transitionProjectLifecycle({
        action: 'trash',
        projectId: 'lifecycle-future',
        requestKey: 'trash-v1',
        expectedRevision: seeded.resultingRevision,
        expectedGeneration: 0,
        policyDigest: 'policy',
        operationDigest: 'trash-v1',
      });
      fault
        .prepare('UPDATE project_lifecycle_v1 SET schema_version = 2 WHERE project_id = ?')
        .run('lifecycle-future');
      expect(store.projectLifecycle('lifecycle-future')).toMatchObject({ state: 'unsupported' });
      expect(() =>
        store.transitionProjectLifecycle({
          action: 'restore',
          projectId: 'lifecycle-future',
          requestKey: 'restore-v1',
          expectedRevision: seeded.resultingRevision,
          expectedGeneration: 1,
          policyDigest: 'policy',
          operationDigest: 'restore-v1',
        }),
      ).toThrow(ProjectLifecycleUnsupportedError);
      expect(() =>
        store.commit(
          request('lifecycle-future', bundle('Must Stay'), 'edit-v1', seeded.resultingRevision),
        ),
      ).toThrow(ProjectLifecycleUnsupportedError);
      expect(store.readHead('lifecycle-future')?.revision).toBe(seeded.resultingRevision);
    } finally {
      fault.close();
      store.close();
    }
  });

  it('does not reuse a request key retired by an approved project-head operation', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    const seeded = store.commit(request('lifecycle-retired-key', bundle(), 'seed', null));
    const retired = request(
      'lifecycle-retired-key',
      bundle('Unresolved edit'),
      'shared-request-key',
      seeded.resultingRevision,
    );
    try {
      expect(store.retireApproved(retired)).toEqual({ kind: 'retired' });
      expect(() =>
        store.transitionProjectLifecycle({
          action: 'trash',
          projectId: retired.projectId,
          requestKey: retired.requestKey,
          expectedRevision: seeded.resultingRevision,
          expectedGeneration: 0,
          policyDigest: retired.policyDigest,
          operationDigest: retired.operationDigest,
        }),
      ).toThrow(ProjectHeadRequestRetiredError);
      expect(store.projectLifecycle(retired.projectId)).toMatchObject({ state: 'active' });
      expect(store.readHead(retired.projectId)?.revision).toBe(seeded.resultingRevision);
    } finally {
      store.close();
    }
  });

  it('guards the source revision in the same transaction that creates a duplicate head', () => {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-project-duplicate-cas-')),
      'head.sqlite3',
    );
    const first = new SqliteProjectHeadStore(filePath);
    const peer = new SqliteProjectHeadStore(filePath);
    try {
      const sourceId = 'duplicate-source';
      const targetId = 'duplicate-copy';
      const sourceReceipt = first.commit(request(sourceId, bundle(), 'source-seed', null));
      const preflightSource = first.readHead(sourceId)!;

      peer.commit(
        request(
          sourceId,
          {
            ...preflightSource.bundle,
            visual: { ...preflightSource.bundle.visual, title: 'Newer' },
          },
          'concurrent-source-edit',
          sourceReceipt.resultingRevision,
        ),
      );

      expect(() =>
        first.duplicateProjectFromSource({
          sourceProjectId: sourceId,
          expectedSourceRevision: sourceReceipt.resultingRevision,
          projectId: targetId,
          requestKey: 'copy-request',
          title: 'Copy',
        }),
      ).toThrow(StaleProjectHeadError);
      expect(first.readHead(targetId)).toBeUndefined();
      expect(first.readReceipt(targetId, 'copy-request')).toBeUndefined();
      expect(first.readHead(sourceId)?.bundle.visual.title).toBe('Newer');
    } finally {
      peer.close();
      first.close();
    }
  });

  it('replays the original duplicate receipt after later source edits', () => {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-project-duplicate-replay-')),
      'head.sqlite3',
    );
    const first = new SqliteProjectHeadStore(filePath);
    const peer = new SqliteProjectHeadStore(filePath);
    try {
      const sourceId = 'replay-source';
      const targetId = 'replay-copy';
      const sourceReceipt = first.commit(request(sourceId, bundle(), 'source-seed', null));
      const duplicateRequest = {
        sourceProjectId: sourceId,
        expectedSourceRevision: sourceReceipt.resultingRevision,
        projectId: targetId,
        requestKey: 'copy-request',
        title: 'Copy',
      };
      const original = first.duplicateProjectFromSource(duplicateRequest);
      const committedCopy = first.readHead(targetId)!;
      peer.commit(
        request(
          sourceId,
          { ...bundle(), visual: { ...bundle().visual, title: 'Later source edit' } },
          'later-source-edit',
          sourceReceipt.resultingRevision,
        ),
      );

      expect(first.duplicateProjectFromSource(duplicateRequest)).toEqual({
        ...original,
        replayed: true,
      });
      expect(first.readHead(targetId)).toEqual(committedCopy);
    } finally {
      peer.close();
      first.close();
    }
  });

  it('purges the scoped Joy Code record and receipt with the native project', () => {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-project-session-purge-')),
      'head.sqlite3',
    );
    const heads = new SqliteProjectHeadStore(filePath);
    const sessions = new SqliteJoyCodeSessionStore(filePath);
    try {
      for (const projectId of ['target', 'other']) {
        const saved = heads.commit(request(projectId, bundle(), 'create', null));
        expect(
          sessions.commit({
            projectId,
            sessionId: 'session-one',
            operationId: 'seed',
            expectedRevision: null,
            revision: 'session-revision',
            expectedProjectRevision: saved.resultingRevision,
            payload: '{"fixture":true}',
          }),
        ).toMatchObject({ status: 'committed' });
      }
      expect(() => heads.purgeHead('target', 'stale')).toThrow(StaleProjectHeadError);
      expect(sessions.read('target', 'session-one')).toBeDefined();
      heads.purgeHead('target', heads.readHead('target')!.revision);
      expect(sessions.read('target', 'session-one')).toBeUndefined();
      expect(sessions.read('other', 'session-one')).toBeDefined();
      const audit = new DatabaseSync(filePath, { readOnly: true });
      try {
        const receiptOwnerIds = audit
          .prepare('SELECT project_id FROM joy_code_session_receipts')
          .all();
        expect(receiptOwnerIds).toEqual([{ project_id: 'other' }]);
      } finally {
        audit.close();
      }
    } finally {
      sessions.close();
      heads.close();
    }
  });

  it('keeps projects and their job status until active publication has settled', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-publishing-')), 'head.sqlite3');
    const store = new SqliteProjectHeadStore(filePath);
    const db = new DatabaseSync(filePath);
    try {
      const active = store.commit(request('project-publishing', bundle(), 'create', null));
      const peer = store.commit(request('unrelated-project', bundle(), 'create', null));
      db.exec(`CREATE TABLE local_render_jobs(
        project_id TEXT, state TEXT, publication_claimed INTEGER, worker_pid INTEGER
      );`);
      const addJob = db.prepare('INSERT INTO local_render_jobs VALUES (?, ?, ?, ?)');
      addJob.run(active.projectId, 'running', 1, process.pid);
      addJob.run(peer.projectId, 'running', 0, process.pid);
      expect(() => store.purgeHead(active.projectId, active.resultingRevision)).toThrow(
        ProjectHeadPublicationInProgressError,
      );
      expect(store.readHead(active.projectId)?.revision).toBe(active.resultingRevision);
      expect(db.prepare('SELECT project_id FROM local_render_jobs').all()).toHaveLength(2);

      store.purgeHead(peer.projectId, peer.resultingRevision);
      expect(store.inspectHead(peer.projectId)).toEqual({ kind: 'purged' });
      db.prepare("UPDATE local_render_jobs SET state = 'succeeded'").run();
      store.purgeHead(active.projectId, active.resultingRevision);
      expect(store.inspectHead(active.projectId)).toEqual({ kind: 'purged' });
      expect(db.prepare('SELECT project_id FROM local_render_jobs').all()).toHaveLength(0);
    } finally {
      db.close();
      store.close();
    }
  });

  it('permanently removes the checked head, undo state and receipts without allowing resurrection', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-head-purge-')), 'head.sqlite3');
    const store = new SqliteProjectHeadStore(filePath);
    const initial = request('catalog-purge', bundle(), 'initial', null);
    const first = store.commit(initial);
    const peer = store.commit(request('catalog-peer', bundle('Peer'), 'peer', null));
    const second = store.commitWithUndo(
      request(initial.projectId, bundle('Newer'), 'next', first.resultingRevision),
    );
    expect(() => store.purgeHead(initial.projectId, first.resultingRevision)).toThrow(
      StaleProjectHeadError,
    );
    expect(store.readHead(initial.projectId)?.revision).toBe(second.resultingRevision);
    expect(store.readUndoHead(initial.projectId, second.resultingRevision)?.revision).toBe(
      first.resultingRevision,
    );
    store.purgeHead(initial.projectId, second.resultingRevision);
    store.close();

    const reopened = new SqliteProjectHeadStore(filePath);
    try {
      reopened.purgeHead(initial.projectId, null);
      expect(reopened.readHead(initial.projectId)).toBeUndefined();
      expect(reopened.inspectHead(initial.projectId)).toEqual({ kind: 'purged' });
      expect(reopened.inspectHead('catalog-peer')).toEqual({
        kind: 'found',
        revision: peer.resultingRevision,
      });
      expect(reopened.inspectHead('unknown')).toEqual({ kind: 'missing' });
      expect(reopened.readReceipt(initial.projectId, initial.requestKey)).toBeUndefined();
      expect(reopened.readReceipt(initial.projectId, 'next')).toBeUndefined();
      expect(reopened.readUndoHead(initial.projectId, second.resultingRevision)).toBeUndefined();
      expect(() => reopened.commit(initial)).toThrow(StaleProjectHeadError);
      expect(reopened.readHead('catalog-peer')?.revision).toBe(peer.resultingRevision);
      const olderWriter = new DatabaseSync(filePath);
      try {
        expect(() =>
          olderWriter
            .prepare(
              'INSERT INTO project_heads (project_id, revision, bundle_json) VALUES (?, ?, ?)',
            )
            .run(initial.projectId, 'revision-older-writer', JSON.stringify(bundle())),
        ).toThrow(/PROJECT_TRASHED/u);
      } finally {
        olderWriter.close();
      }
    } finally {
      reopened.close();
    }
  });

  it('can inspect and purge a damaged bundle using just its stored identity', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-head-damaged-')), 'head.sqlite3');
    const store = new SqliteProjectHeadStore(filePath);
    const saved = store.commit(request('catalog-damaged', bundle(), 'initial', null));
    const db = new DatabaseSync(filePath);
    try {
      db.prepare('UPDATE project_heads SET bundle_json = ? WHERE project_id = ?').run(
        '{',
        saved.projectId,
      );
      expect(() => store.readHead(saved.projectId)).toThrow();
      expect(store.inspectHead(saved.projectId)).toEqual({
        kind: 'found',
        revision: saved.resultingRevision,
      });
      store.purgeHead(saved.projectId, saved.resultingRevision);
      expect(store.inspectHead(saved.projectId)).toEqual({ kind: 'purged' });
    } finally {
      db.close();
      store.close();
    }
  });

  it('reopens a complete bundle and replays the original receipt without mutation', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-head-')), 'head.sqlite3');
    const first = new SqliteProjectHeadStore(filePath);
    const initial = bundle();
    const receipt1 = first.commit(request('catalog-a', initial, 'request-one', null));
    const receipt2 = first.commit(
      request('catalog-a', bundle('Later'), 'request-two', receipt1.resultingRevision),
    );

    expect(first.commit(request('catalog-a', initial, 'request-one', null))).toEqual(receipt1);
    expect(first.readHead('catalog-a')).toMatchObject({
      revision: receipt2.resultingRevision,
      bundle: bundle('Later'),
    });
    first.close();

    const reopened = new SqliteProjectHeadStore(filePath);
    expect(reopened.readHead('catalog-a')).toEqual({
      projectId: 'catalog-a',
      revision: receipt2.resultingRevision,
      bundle: bundle('Later'),
    });
    expect(reopened.readReceipt('catalog-a', 'request-one')).toEqual(receipt1);
    reopened.close();
  });

  it('rejects reuse of a project request key with changed input', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    store.commit(request('catalog-a', bundle(), 'request-one', null));

    expect(() =>
      store.commit(request('catalog-a', bundle('Changed'), 'request-one', null)),
    ).toThrow(ProjectHeadRequestConflictError);
    expect(() =>
      store.commit({
        ...request('catalog-a', bundle(), 'request-one', null),
        policyDigest: 'different-policy',
      }),
    ).toThrow(ProjectHeadRequestConflictError);
    expect(() =>
      store.commit({
        ...request('catalog-a', bundle(), 'request-one', null),
        operationDigest: 'different-operation',
      }),
    ).toThrow(ProjectHeadRequestConflictError);
    store.close();
  });

  it('atomically retires an unresolved approved request across connections and prevents replay', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-head-retire-')), 'head.sqlite3');
    const first = new SqliteProjectHeadStore(filePath);
    const second = new SqliteProjectHeadStore(filePath);
    const seed = first.commit(request('catalog-retire', bundle(), 'seed', null));
    const approved = request(
      'catalog-retire',
      bundle('Approved'),
      'approved-key',
      seed.resultingRevision,
    );
    try {
      expect(first.retireApproved(approved)).toEqual({ kind: 'retired' });
      expect(second.readReceiptForRequest(approved)).toEqual({ kind: 'retired' });
      expect(second.retireApproved(approved)).toEqual({ kind: 'retired' });
      expect(() => second.commitWithUndo(approved)).toThrow(ProjectHeadRequestRetiredError);
      expect(() => second.commit(approved)).toThrow(ProjectHeadRequestRetiredError);
      expect(() =>
        second.readReceiptForRequest({ ...approved, bundle: bundle('Changed') }),
      ).toThrow(ProjectHeadRequestConflictError);
      expect(() => second.retireApproved({ ...approved, operationDigest: 'different' })).toThrow(
        ProjectHeadRequestConflictError,
      );
      expect(second.readHead('catalog-retire')?.revision).toBe(seed.resultingRevision);
      expect(() =>
        second.readOperationReceipt({
          projectId: approved.projectId,
          requestKey: approved.requestKey,
          expectedRevision: approved.expectedRevision,
          policyDigest: approved.policyDigest,
          operationDigest: approved.operationDigest,
        }),
      ).toThrow(ProjectHeadRequestRetiredError);
      const audit = new DatabaseSync(filePath, { readOnly: true });
      try {
        const marker = audit
          .prepare(
            `SELECT project_id, request_key_digest, base_revision, input_digest,
                    policy_digest_hash, operation_digest_hash
             FROM project_head_retired_requests WHERE project_id = ?`,
          )
          .get('catalog-retire') as Record<string, string>;
        expect(Object.keys(marker).sort()).toEqual(
          [
            'project_id',
            'request_key_digest',
            'base_revision',
            'input_digest',
            'policy_digest_hash',
            'operation_digest_hash',
          ].sort(),
        );
        for (const digest of [
          marker['request_key_digest'],
          marker['input_digest'],
          marker['policy_digest_hash'],
          marker['operation_digest_hash'],
        ]) {
          expect(digest).toMatch(/^[a-f0-9]{64}$/);
        }
        expect(JSON.stringify(marker)).not.toContain('Approved');
      } finally {
        audit.close();
      }
    } finally {
      first.close();
      second.close();
    }
  });

  it('returns an existing exact receipt during retirement and purges retired markers by project', () => {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-project-head-retire-purge-')),
      'head.sqlite3',
    );
    const first = new SqliteProjectHeadStore(filePath);
    const second = new SqliteProjectHeadStore(filePath);
    const seed = first.commit(request('catalog-retire', bundle(), 'seed', null));
    const committedRequest = request(
      'catalog-retire',
      bundle('Committed'),
      'committed-key',
      seed.resultingRevision,
    );
    const saved = first.commit(committedRequest);
    const unresolved = request(
      'catalog-retire',
      bundle('Unresolved'),
      'retire-key',
      saved.resultingRevision,
    );
    const otherSeed = first.commit(request('catalog-other', bundle(), 'other-seed', null));
    const other = request(
      'catalog-other',
      bundle('Other retired'),
      'retire-key',
      otherSeed.resultingRevision,
    );
    try {
      expect(second.retireApproved(committedRequest)).toEqual({
        kind: 'saved',
        receipt: saved,
      });
      expect(second.retireApproved(unresolved)).toEqual({ kind: 'retired' });
      expect(second.retireApproved(other)).toEqual({ kind: 'retired' });
      first.purgeHead('catalog-retire', saved.resultingRevision);
      expect(second.readReceiptForRequest(unresolved)).toEqual({ kind: 'missing' });
      expect(second.readReceiptForRequest(other)).toEqual({ kind: 'retired' });
      expect(() => second.commit(unresolved)).toThrow(StaleProjectHeadError);
    } finally {
      first.close();
      second.close();
    }
  });

  it('retirement returns the already committed receipt for an exact request', () => {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-project-head-commit-first-')),
      'head.sqlite3',
    );
    const first = new SqliteProjectHeadStore(filePath);
    const second = new SqliteProjectHeadStore(filePath);
    try {
      const initial = first.commit(request('catalog-commit-first', bundle(), 'initial', null));
      const approved = request(
        'catalog-commit-first',
        bundle('Approved'),
        'approved-key',
        initial.resultingRevision,
      );
      const receipt = first.commitWithUndo(approved);
      expect(second.retireApproved(approved)).toEqual({ kind: 'saved', receipt });
      expect(second.readReceiptForRequest(approved)).toEqual({ kind: 'found', receipt });
    } finally {
      first.close();
      second.close();
    }
  });

  it('serializes competing stores and reports the winning head to a stale writer', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-race-')), 'head.sqlite3');
    const first = new SqliteProjectHeadStore(filePath);
    const second = new SqliteProjectHeadStore(filePath);
    const initialReceipt = first.commit(request('catalog-a', bundle(), 'initial', null));
    const winner = first.commit(
      request('catalog-a', bundle('Winner'), 'winner', initialReceipt.resultingRevision),
    );

    let staleError: unknown;
    try {
      second.commit(
        request('catalog-a', bundle('Loser'), 'loser', initialReceipt.resultingRevision),
      );
    } catch (error) {
      staleError = error;
    }
    expect(staleError).toBeInstanceOf(StaleProjectHeadError);
    expect(staleError).toMatchObject({ currentRevision: winner.resultingRevision });
    expect(second.readHead('catalog-a')?.revision).toBe(winner.resultingRevision);
    first.close();
    second.close();
  });

  it('keeps a catalog project identity distinct from embedded document IDs and isolates scope', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    const receiptA = store.commit(request('catalog-a', bundle(), 'same-key', null));
    const receiptB = store.commit(request('catalog-b', bundle('Other'), 'same-key', null));

    expect(receiptA.resultingRevision).not.toBe(receiptB.resultingRevision);
    expect(store.readHead('catalog-a')?.bundle.timeline.id).toBe('embedded-timeline-id');
    expect(store.readHead('catalog-a')?.bundle.visual.id).toBe('embedded-visual-id');
    expect(store.readReceipt('catalog-b', 'same-key')).toEqual(receiptB);
    store.close();
  });

  it('R4-04 clears reused attribution after a stale commit', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-attribution-')), 'head.sqlite3');
    const store = new SqliteProjectHeadStore(filePath);
    try {
      const first = store.commit(request('catalog-a', bundle(), 'first', null));
      const attribution: { disposition?: 'new' | 'replay' } = {};
      store.commitWithUndo(
        request('catalog-a', bundle('Current'), 'second', first.resultingRevision),
        undefined,
        attribution,
      );
      expect(attribution.disposition).toBe('new');
      expect(() =>
        store.commitWithUndo(
          request('catalog-a', bundle('Stale'), 'third', first.resultingRevision),
          undefined,
          attribution,
        ),
      ).toThrow();
      expect(attribution.disposition).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('rolls back the head and keeps the prior inverse when receipt insertion fails', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-rollback-')), 'head.sqlite3');
    const store = new SqliteProjectHeadStore(filePath);
    const first = store.commit(request('catalog-a', bundle(), 'first', null));
    const second = store.commitWithUndo(
      request('catalog-a', bundle('Current'), 'second', first.resultingRevision),
    );
    const fault = new DatabaseSync(filePath);
    fault.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON project_head_receipts
      WHEN 1
      BEGIN SELECT RAISE(ABORT, 'injected receipt fault'); END`);

    expect(() =>
      store.commitWithUndo(
        request('catalog-a', bundle('Must Roll Back'), 'fault', second.resultingRevision),
      ),
    ).toThrow('injected receipt fault');
    expect(store.readHead('catalog-a')).toMatchObject({
      revision: second.resultingRevision,
      bundle: bundle('Current'),
    });
    expect(store.readUndoHead('catalog-a', second.resultingRevision)).toMatchObject({
      revision: first.resultingRevision,
      bundle: bundle(),
    });
    expect(store.readReceipt('catalog-a', 'fault')).toBeUndefined();
    fault.close();
    store.close();
  });

  it('rejects invalid targets and bundles without writing either table', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    expect(() => store.commit(request('', bundle(), 'bad-target', null))).toThrow(
      InvalidProjectHeadInputError,
    );
    expect(() =>
      store.commit(request('C:\\Users\\private', bundle(), 'path-target', null)),
    ).toThrow(InvalidProjectHeadInputError);
    expect(() =>
      store.commit(
        request('catalog-a', { ...bundle(), timeline: {} } as never, 'bad-bundle', null),
      ),
    ).toThrow(InvalidProjectHeadInputError);
    expect(store.readHead('catalog-a')).toBeUndefined();
    expect(store.readReceipt('catalog-a', 'bad-bundle')).toBeUndefined();
    store.close();
  });

  it('rejects future and malformed timeline shapes without changing the current head', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    const first = store.commit(request('catalog-a', bundle(), 'first', null));
    const futureTimeline = { ...bundle().timeline, schemaVersion: 999 };
    const malformedTimeline = { ...bundle().timeline, rootCompositionId: 'missing-root' };

    expect(() =>
      store.commit(
        request(
          'catalog-a',
          { ...bundle('Future'), timeline: futureTimeline } as never,
          'future-version',
          first.resultingRevision,
        ),
      ),
    ).toThrow(InvalidProjectHeadInputError);
    expect(() =>
      store.commit(
        request(
          'catalog-a',
          { ...bundle('Malformed'), timeline: malformedTimeline } as never,
          'missing-root',
          first.resultingRevision,
        ),
      ),
    ).toThrow(InvalidProjectHeadInputError);
    expect(store.readHead('catalog-a')).toMatchObject({
      revision: first.resultingRevision,
      bundle: bundle(),
    });
    store.close();
  });

  it('rejects ill-formed Unicode in every key or digest before SQLite can alias it', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    const loneHigh = '\ud800';
    const otherLoneHigh = '\ud801';

    for (const malformed of [loneHigh, otherLoneHigh]) {
      expect(() => store.commit(request('catalog-a', bundle(), `key-${malformed}`, null))).toThrow(
        InvalidProjectHeadInputError,
      );
      expect(() =>
        store.commit({
          ...request('catalog-a', bundle(), 'valid-key', null),
          policyDigest: `policy-${malformed}`,
        }),
      ).toThrow(InvalidProjectHeadInputError);
      expect(() =>
        store.commit({
          ...request('catalog-a', bundle(), 'valid-key', null),
          operationDigest: `operation-${malformed}`,
        }),
      ).toThrow(InvalidProjectHeadInputError);
    }
    expect(() => store.commit(request(loneHigh, bundle(), 'valid-key', null))).toThrow(
      InvalidProjectHeadInputError,
    );

    const initial = store.commit(request('catalog-a', bundle(), 'normal-key', null));
    expect(() =>
      store.commit(request('catalog-a', bundle('Changed'), 'next-key', `revision-${loneHigh}`)),
    ).toThrow(InvalidProjectHeadInputError);
    expect(store.readHead('catalog-a')?.revision).toBe(initial.resultingRevision);
    store.close();
  });

  it('accepts a well-formed supplementary Unicode pair in opaque request identity', () => {
    const store = new SqliteProjectHeadStore(':memory:');
    const result = store.commit({
      ...request('catalog-a', bundle(), 'request-😀', null),
      policyDigest: 'policy-😀',
      operationDigest: 'operation-😀',
    });
    expect(store.readReceipt('catalog-a', 'request-😀')).toEqual(result);
    store.close();
  });
});

describe('native SQLite automatic transaction rollback', () => {
  function readDurableRows(filePath: string) {
    const reader = new DatabaseSync(filePath, { readOnly: true });
    try {
      expect(reader.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
      return {
        heads: reader.prepare('SELECT * FROM project_heads ORDER BY project_id').all(),
        undo: reader.prepare('SELECT * FROM project_head_undo ORDER BY project_id').all(),
        receipts: reader
          .prepare('SELECT * FROM project_head_receipts ORDER BY project_id, request_key_digest')
          .all(),
      };
    } finally {
      reader.close();
    }
  }

  it('preserves a real SQLITE_FULL error and durable state from a bounded native commit', () => {
    const filePath = join(mkdtempSync(join(tmpdir(), 'joy-project-native-full-')), 'head.sqlite3');
    const store = new SqliteProjectHeadStore(filePath);
    const first = store.commit(request('catalog-a', bundle(), 'first', null));
    const second = store.commitWithUndo(
      request('catalog-a', bundle('Current'), 'second', first.resultingRevision),
    );
    const before = readDurableRows(filePath);
    const nativeExec = DatabaseSync.prototype.exec;
    let boundedTransactionActive: (() => boolean) | undefined;
    let boundedBytes: number | undefined;
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql === 'BEGIN IMMEDIATE' && boundedTransactionActive === undefined) {
        const main = this.prepare('PRAGMA database_list')
          .all()
          .find((row) => row['name'] === 'main');
        if (typeof main?.['file'] === 'string' && resolve(main['file']) === resolve(filePath)) {
          const pages = Number(this.prepare('PRAGMA page_count').get()?.['page_count']);
          const pageSize = Number(this.prepare('PRAGMA page_size').get()?.['page_size']);
          expect(Number.isSafeInteger(pages) && pages > 0).toBe(true);
          boundedBytes = pages * pageSize;
          expect(boundedBytes).toBeLessThanOrEqual(512 * 1024);
          const cap = this.prepare('PRAGMA max_page_count = ' + pages).get()?.['max_page_count'];
          expect(cap).toBe(pages);
          boundedTransactionActive = () => this.isTransaction;
        }
      }
      return nativeExec.call(this, sql);
    });
    let escaped: unknown;
    try {
      const original = bundle('Must Roll Back');
      const next = {
        ...original,
        visual: {
          ...original.visual,
          pluginData: {
            ...original.visual.pluginData,
            'joy.test.capacity': 'x'.repeat(1024 * 1024),
          },
        },
      };
      try {
        store.commitWithUndo(request('catalog-a', next, 'native-full', second.resultingRevision));
      } catch (error) {
        escaped = error;
      }
      // Independent read-only observation precedes error classification or store closure.
      const after = readDurableRows(filePath);
      expect(after).toEqual(before);
      expect(boundedTransactionActive).toBeDefined();
      expect(boundedBytes).toBeGreaterThan(0);
      expect(boundedTransactionActive?.()).toBe(false);
      expect(escaped).toMatchObject({
        code: 'ERR_SQLITE_ERROR',
        errcode: 13,
        errstr: 'database or disk is full',
      });
      expect(store.readHead('catalog-a')).toMatchObject({
        revision: second.resultingRevision,
        bundle: bundle('Current'),
      });
      expect(store.readUndoHead('catalog-a', second.resultingRevision)).toMatchObject({
        revision: first.resultingRevision,
        bundle: bundle(),
      });
      expect(store.readReceipt('catalog-a', 'native-full')).toBeUndefined();
    } finally {
      exec.mockRestore();
      store.close();
    }
  });

  it('preserves a native RAISE ROLLBACK fault after head and inverse writes', () => {
    const filePath = join(
      mkdtempSync(join(tmpdir(), 'joy-project-native-rollback-')),
      'head.sqlite3',
    );
    const store = new SqliteProjectHeadStore(filePath);
    const first = store.commit(request('catalog-a', bundle(), 'first', null));
    const second = store.commitWithUndo(
      request('catalog-a', bundle('Current'), 'second', first.resultingRevision),
    );
    const fault = new DatabaseSync(filePath);
    try {
      fault.exec(
        'CREATE TRIGGER fail_receipt_rollback BEFORE INSERT ON project_head_receipts ' +
          "BEGIN SELECT RAISE(ROLLBACK, 'owned receipt transaction rollback'); END",
      );
      const before = readDurableRows(filePath);
      let escaped: unknown;
      try {
        store.commitWithUndo(
          request(
            'catalog-a',
            bundle('Must Roll Back'),
            'native-rollback',
            second.resultingRevision,
          ),
        );
      } catch (error) {
        escaped = error;
      }
      const after = readDurableRows(filePath);
      expect(after).toEqual(before);
      expect(escaped).toMatchObject({
        code: 'ERR_SQLITE_ERROR',
        message: 'owned receipt transaction rollback',
      });
      expect(store.readHead('catalog-a')).toMatchObject({
        revision: second.resultingRevision,
        bundle: bundle('Current'),
      });
      expect(store.readUndoHead('catalog-a', second.resultingRevision)).toMatchObject({
        revision: first.resultingRevision,
        bundle: bundle(),
      });
      expect(store.readReceipt('catalog-a', 'native-rollback')).toBeUndefined();
    } finally {
      fault.close();
      store.close();
    }
  });
});

it('borrows a canonical SQLite connection without closing it', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = new SqliteProjectHeadStore({ database: db });
    const receipt = store.commit({
      projectId: 'borrowed-project',
      requestKey: 'first',
      expectedRevision: null,
      policyDigest: 'policy',
      operationDigest: 'operation',
      bundle: bundle(),
    });
    expect(store.readHead('borrowed-project')?.revision).toBe(receipt.resultingRevision);
    store.close();
    expect(
      db.prepare('SELECT revision FROM project_heads WHERE project_id = ?').get('borrowed-project'),
    ).toMatchObject({ revision: receipt.resultingRevision });
  } finally {
    db.close();
  }
});

it('reads head and lifecycle from an existing connection without provisioning or closing it', () => {
  const db = new DatabaseSync(':memory:');
  try {
    expect(readSavedProjectHeadFromDatabase(db, 'p1')).toBeUndefined();
    expect(readSavedProjectLifecycleFromDatabase(db, 'p1')).toEqual({
      kind: 'missing',
      projectId: 'p1',
    });
    expect(
      db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type = 'table'").get(),
    ).toMatchObject({ count: 0 });
    const store = new SqliteProjectHeadStore({ database: db });
    const receipt = store.commit({
      projectId: 'p1',
      requestKey: 'first',
      expectedRevision: null,
      policyDigest: 'policy',
      operationDigest: 'op',
      bundle: bundle(),
    });
    expect(readSavedProjectHeadFromDatabase(db, 'p1')?.revision).toBe(receipt.resultingRevision);
    expect(readSavedProjectLifecycleFromDatabase(db, 'p1')).toMatchObject({
      kind: 'found',
      state: 'active',
    });
    store.close();
    expect(db.prepare('SELECT 1 AS value').get()).toMatchObject({ value: 1 });
  } finally {
    db.close();
  }
});

it('rewrites all canonical projectId positions on duplicateProjectFromSource so PORT-02 migration succeeds without wrong-project errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'joy-legacy-dup-v1232-'));
  try {
    const dbPath = join(dir, 'legacy.sqlite');
    const projectsRoot = join(dir, 'projects');
    const catalogPath = join(dir, 'catalog.sqlite');
    const backupDir = join(dir, 'backup');
    mkdirSync(projectsRoot);
    const sourceId = 'legacy-source-rich';
    const targetId = 'legacy-duplicate-rich';
    const mediaBytes = Buffer.from('legacy-v1232-media-bytes');
    const mediaSha = createHash('sha256').update(mediaBytes).digest('hex');
    const base = bundle('Populated Legacy');
    const richBundle = {
      ...base,
      projectId: sourceId,
      timeline: {
        ...base.timeline,
        id: sourceId,
        projectId: sourceId,
        compositions: {
          root: { ...base.timeline.compositions.root!, projectId: sourceId },
        },
      },
      visual: {
        ...base.visual,
        id: sourceId,
        projectId: sourceId,
        compositions: {
          root: { ...base.visual.compositions.root!, projectId: sourceId },
        },
        assets: {
          'clip-a': {
            id: 'clip-a',
            projectId: sourceId,
            kind: 'video' as const,
            displayName: 'clip.mp4',
            sha256: mediaSha,
            bytes: mediaBytes.byteLength,
          },
        },
        captionDocuments: {
          'cap-1': {
            id: 'cap-1',
            projectId: sourceId,
            language: 'fa-IR',
            direction: 'rtl' as const,
            speakers: [{ id: 's1', name: 'Speaker' }],
            words: { w1: { id: 'w1', text: 'Hi', startUs: 0, endUs: 500_000 } },
            segments: [{ id: 'seg1', startUs: 0, endUs: 500_000, wordIds: ['w1'] }],
            transcriptSource: {
              version: 1,
              sourceBytes: 'unverified' as const,
              projectId: sourceId,
              editorProjectId: sourceId,
              timelineProjectId: sourceId,
              visualProjectId: sourceId,
              controlPlaneProjectId: sourceId,
              compositionId: 'root',
              documentId: 'cap-1',
              media: {
                trackId: 'track-0',
                clip: {
                  id: 'v1',
                  kind: 'video' as const,
                  assetId: 'clip-a',
                  startUs: 0,
                  durationUs: 500_000,
                  sourceInUs: 0,
                },
                sourceEndUs: 500_000,
                asset: {
                  id: 'clip-a',
                  kind: 'video' as const,
                  sha256: mediaSha,
                  bytes: mediaBytes.byteLength,
                },
              },
              caption: {
                visualTrackId: 'caption-track',
                timelineTrackId: 'track-0',
                visualClip: {
                  id: 'c1',
                  kind: 'caption' as const,
                  captionDocumentId: 'cap-1',
                  startUs: 0,
                  durationUs: 500_000,
                },
                timelineClip: {
                  id: 'c1',
                  kind: 'video' as const,
                  assetId: 'joy-caption-layer',
                  startUs: 0,
                  durationUs: 500_000,
                  sourceInUs: 0,
                },
              },
              language: 'fa-IR',
              speakers: [{ id: 's1', name: 'Speaker' }],
              sourceWords: { w1: { id: 'w1', text: 'Hi', startUs: 0, endUs: 500_000 } },
              placedWords: { w1: { id: 'w1', text: 'Hi', startUs: 0, endUs: 500_000 } },
              placedSegments: [{ id: 'seg1', startUs: 0, endUs: 500_000, wordIds: ['w1'] }],
            },
          },
        },
      },
      lookInstances: { ...base.lookInstances, id: sourceId, projectId: sourceId },
      graph: {
        ...base.graph!,
        projectId: sourceId,
        nodes: base.graph!.nodes.map((n) => ({ ...n, projectId: sourceId })),
        groups: [{ id: 'g1', label: 'Grp', nodeIds: ['trim-a'], projectId: sourceId }],
      },
      artifacts: {
        projectId: sourceId,
        artifacts: {
          'script-a': {
            ...base.artifacts!.artifacts['script-a']!,
            projectId: sourceId,
            provenance: {
              ...base.artifacts!.artifacts['script-a']!.provenance,
              projectId: sourceId,
            },
          },
        },
        versions: {
          'script-a': base.artifacts!.versions['script-a']!.map((v) => ({
            ...v,
            projectId: sourceId,
            provenance: { ...v.provenance, projectId: sourceId },
          })),
        },
      },
    } as unknown as ProjectDocumentBundle;

    const mediaFile = join(dir, 'clip.mp4');
    writeFileSync(mediaFile, mediaBytes);

    const store = new SqliteProjectHeadStore(dbPath);
    let sourceRev: string;
    try {
      const seed = store.commit({
        projectId: sourceId,
        requestKey: 'seed-rich-legacy',
        expectedRevision: null,
        policyDigest: 'seed',
        operationDigest: 'seed',
        bundle: richBundle,
      });
      sourceRev = seed.resultingRevision;
      store.duplicateProjectFromSource({
        sourceProjectId: sourceId,
        expectedSourceRevision: sourceRev,
        projectId: targetId,
        requestKey: 'dup-rich-legacy',
        title: 'Duplicated Legacy',
      });
      const dupHead = store.readHead(targetId)!;
      expect(verifyCanonicalProjectIdPositions(dupHead.bundle, targetId)).toEqual({
        ok: true,
        value: true,
      });
    } finally {
      store.close();
    }

    const migrated = await migrateLegacyProjectToFolder({
      sourceDbPath: dbPath,
      projectId: targetId,
      backupDir,
      projectsRoot,
      catalogPath,
      mediaSourcePaths: { 'clip-a': mediaFile },
    });
    expect(migrated.ok).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

it('prunes project_head_command_history to 32 rows so snapshot carry and undo/redo stay healthy after 35 commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'joy-history-prune-'));
  try {
    const dbPath = join(dir, 'heads.sqlite');
    const store = new SqliteProjectHeadStore(dbPath);
    const projectId = 'proj-history-prune';
    try {
      const initialBundle = bundle();
      let revision = store.commit({
        projectId,
        requestKey: 'seed-history-prune',
        expectedRevision: null,
        policyDigest: 'seed',
        operationDigest: 'seed',
        bundle: initialBundle,
      }).resultingRevision;

      for (let i = 1; i <= 35; i += 1) {
        const result = executeSqliteProjectCommand(store, {
          projectId,
          expectedRevision: revision,
          requestId: `rename-track-${i}`,
          actor: { type: 'human', id: 'tester' },
          command: {
            type: 'timeline.renameTrack',
            payload: { compositionId: 'root', trackId: 'track-0', newName: `Track ${i}` },
          },
        });
        revision = result.resultingRevision;
      }

      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db
          .prepare(
            'SELECT COUNT(*) AS count FROM project_head_command_history WHERE project_id = ?',
          )
          .get(projectId) as { readonly count: number };
        expect(row.count).toBe(32);
      } finally {
        db.close();
      }

      // Snapshot edit changing only visual title should still carry history after 35 commands.
      const headAfter35 = store.readHead(projectId)!;
      const snapshotRev = store.commit({
        projectId,
        requestKey: 'snapshot-carry-after-35',
        expectedRevision: headAfter35.revision,
        policyDigest: 'desktop-editor-authority-v1',
        operationDigest: 'desktop-editor-snapshot-v1',
        bundle: {
          ...headAfter35.bundle,
          visual: { ...headAfter35.bundle.visual, title: 'Renamed via Snapshot' },
        },
      }).resultingRevision;

      const undone = undoSqliteProjectCommand(store, {
        projectId,
        expectedRevision: snapshotRev,
        requestId: 'undo-after-35-and-snapshot',
        actor: { type: 'human', id: 'tester' },
      });
      const afterUndo = store.readHead(projectId)!;
      expect(afterUndo.bundle.timeline.compositions.root!.tracks[0]!.name).toBe('Track 34');
      expect(afterUndo.bundle.visual.title).toBe('Renamed via Snapshot');

      const redone = redoSqliteProjectCommand(store, {
        projectId,
        expectedRevision: undone.resultingRevision,
        requestId: 'redo-after-35-and-snapshot',
        actor: { type: 'human', id: 'tester' },
      });
      expect(redone.resultingRevision).toBeTruthy();
      expect(store.readHead(projectId)!.bundle.timeline.compositions.root!.tracks[0]!.name).toBe(
        'Track 35',
      );
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
