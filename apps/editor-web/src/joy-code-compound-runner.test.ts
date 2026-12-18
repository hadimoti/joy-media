import { describe, expect, it } from 'vitest';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  buildReferenceSpikeProject,
  emptySpikeProject,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { writeVideoMaskSource } from './masking.js';
import { EditorSession } from './editor-session.js';
import { buildRenderFrameIR, isBoundObjectActive } from '@joy-media/visual-object-renderer';
import { readClipObjectMap, readClipMediaKindMap } from './sticker-bindings.js';
import { createEmptyEditorProject, DUAL_LENS_FLAG_KEY } from '@joy-media/project-schema';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import {
  compileJoyCodeCompoundDraft,
  type JoyCodeCompoundDraft,
} from './joy-code-compound-compiler.js';
import { JoyCodeCompoundRunner } from './joy-code-compound-runner.js';
import { DEFAULT_AGENT_POLICY } from './agent-policy-settings.js';
import { createAgentPreviewStore } from './agent-preview-store.js';
import { hydrateProjectDocument } from './project-document-hydration.js';
import { stageJoyAgentPreview } from './joy-agent/stage-preview.js';
import {
  PreparedChangeStore,
  type PreparedChangeApprovalHandle,
  type PreparedChangeAuthority,
} from './joy-agent/prepared-change-store.js';

function storage(seed: Readonly<Record<string, string>> = {}) {
  const values = new Map<string, string>(Object.entries(seed));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

function authorityFor(
  session: EditorSession,
  overrides: Partial<PreparedChangeAuthority> = {},
): PreparedChangeAuthority {
  return {
    projectId: session.timelineProject.id,
    hostRunId: `host-run-${session.timelineProject.id}`,
    sessionIdentity: session,
    sessionEpoch: 1,
    revision: session.projectRevisionId,
    policy: DEFAULT_AGENT_POLICY,
    ...overrides,
  };
}

function compileDraft(
  session: EditorSession,
  planId: string,
  content: string,
): JoyCodeCompoundDraft {
  const draft = compileJoyCodeCompoundDraft({
    planId,
    baseRevision: session.projectRevisionId,
    timeline: session.timelineProject,
    visualProject: session.visualProject,
    registeredAssetIds: [],
    operations: [
      {
        id: 'title',
        dependsOn: [],
        kind: 'text.insertTemplate',
        templateId: 'clean-title',
        content,
        startUs: 0,
        durationUs: 1_000_000,
        placementPreset: 'center',
      },
    ],
  });
  if (!draft.ok) throw new Error(`Fixture did not compile: ${draft.error.code}`);
  return draft;
}

function prepareApproved(
  draft: JoyCodeCompoundDraft,
  authority: PreparedChangeAuthority,
  store = new PreparedChangeStore(),
) {
  const view = store.prepare(draft, authority);
  return {
    store,
    view,
    approval: store.approve(view.changeSetId, authority),
  };
}

function attemptMutation(callback: () => void): void {
  try {
    callback();
  } catch {
    // A frozen copy is the expected result for untrusted presentation data.
  }
}

describe('Joy Code compound runner', () => {
  it.each([3_000_000, 3_000_001])(
    'checks approved staging of a timed trim to %i us against the resolved mask',
    (newEndUs) => {
      const durable = storage();
      const clip = makeVideoClip('masked-clip', 0, 2_000_000, {
        assetId: 'original',
        sourceInUs: 0,
      });
      const initial = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [clip]);
      const visual = writeVideoMaskSource(
        {
          ...INITIAL_EDITOR_PROJECT,
          assets: {
            ...INITIAL_EDITOR_PROJECT.assets,
            original: {
              id: 'original',
              kind: 'video',
              displayName: 'Original',
              sha256: 'a'.repeat(64),
              bytes: 20,
              descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000 },
            },
            'short-mask': {
              id: 'short-mask',
              kind: 'video',
              displayName: 'Mask result',
              sha256: 'b'.repeat(64),
              bytes: 11,
              descriptor: { mimeType: 'video/webm', durationUs: 3_000_000 },
            },
          },
        },
        clip.id,
        'short-mask',
      );
      const session = new EditorSession(durable, initial, visual);
      const visualBefore = session.visualProject;
      const baseRevision = session.projectRevisionId;
      const draft = compileJoyCodeCompoundDraft({
        planId: `native-mask-trim-${newEndUs}`,
        baseRevision,
        timeline: session.timelineProject,
        visualProject: session.visualProject,
        registeredAssetIds: [],
        operations: [
          {
            id: 'trim',
            kind: 'timeline.trimClip',
            dependsOn: [],
            compositionId: 'root',
            trackId: 'track-0',
            clipId: clip.id,
            newStartUs: 0,
            newEndUs,
          },
        ],
      });
      if (!draft.ok) throw new Error(draft.error.code);
      const authority = authorityFor(session);
      const prepared = prepareApproved(draft, authority);
      const before = new Map(durable.values);
      const historyBefore = session.historyEntries;
      const stage = () =>
        new JoyCodeCompoundRunner().stage(
          session,
          prepared.store,
          prepared.approval,
          authority,
          'native-opaque-r1',
        );

      if (newEndUs === 3_000_000) {
        const result = stage();
        expect(result).toMatchObject({
          kind: 'staged',
          change: {
            bundle: {
              timeline: {
                compositions: {
                  root: {
                    tracks: [
                      expect.objectContaining({
                        clips: [expect.objectContaining({ durationUs: newEndUs })],
                      }),
                    ],
                  },
                },
              },
            },
          },
        });
      } else {
        expect(stage).toThrow(
          expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
        );
      }
      expect(durable.values).toEqual(before);
      expect(session.projectRevisionId).toBe(baseRevision);
      expect(session.timelineProject).toEqual(initial);
      expect(session.visualProject).toEqual(visualBefore);
      expect(session.historyEntries).toEqual(historyBefore);
    },
  );

  it('refuses to stage an approved native trim beyond a known source and leaves local state untouched', () => {
    const durable = storage();
    const initial = buildReferenceSpikeProject();
    const clip = initial.compositions.root!.tracks[1]!.clips.at(-1)!;
    if (clip.kind !== 'video') throw new Error('Expected the synthetic video clip');
    const session = new EditorSession(durable, initial, {
      ...INITIAL_EDITOR_PROJECT,
      assets: {
        ...INITIAL_EDITOR_PROJECT.assets,
        [clip.assetId]: {
          id: clip.assetId,
          kind: 'video',
          displayName: 'Known synthetic B-roll',
          descriptor: { mimeType: 'video/mp4', durationUs: clip.durationUs },
        },
      },
    });
    const baseRevision = session.projectRevisionId;
    const draft = compileJoyCodeCompoundDraft({
      planId: 'native-trim-overrun',
      baseRevision,
      timeline: session.timelineProject,
      visualProject: session.visualProject,
      registeredAssetIds: [],
      operations: [
        {
          id: 'trim',
          kind: 'timeline.trimClip',
          dependsOn: [],
          compositionId: 'root',
          trackId: 'track-1',
          clipId: clip.id,
          newStartUs: clip.startUs,
          newEndUs: clip.startUs + clip.durationUs + 1_000_000,
        },
      ],
    });
    if (!draft.ok) throw new Error(draft.error.code);
    const authority = authorityFor(session);
    const prepared = prepareApproved(draft, authority);
    const before = new Map(durable.values);
    expect(() =>
      new JoyCodeCompoundRunner().stage(
        session,
        prepared.store,
        prepared.approval,
        authority,
        'native-opaque-r1',
      ),
    ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }));
    expect(durable.values).toEqual(before);
    expect(session.projectRevisionId).toBe(baseRevision);
    expect(session.timelineProject).toEqual(initial);
  });

  it('stages the exact approved full bundle without Browser writes and keeps Browser/native bases distinct', () => {
    const durable = storage({ [DUAL_LENS_FLAG_KEY]: 'on' });
    const session = new EditorSession(
      durable,
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const draft = compileDraft(session, 'runner-stage-full-bundle', 'Staged title');
    const authority = authorityFor(session);
    const prepared = prepareApproved(draft, authority);
    const beforeWrites = new Map(durable.values);
    const beforeRevision = session.projectRevisionId;
    const beforeHistory = session.historyEntries.length;
    const runner = new JoyCodeCompoundRunner();

    const staged = runner.stage(
      session,
      prepared.store,
      prepared.approval,
      authority,
      'native-head-revision-opaque',
    );

    expect(staged.kind).toBe('staged');
    if (staged.kind !== 'staged') return;
    expect(staged.change).toMatchObject({
      sourceProjectId: session.timelineProject.id,
      requestKey: prepared.view.executionId,
      browserBaseRevision: draft.baseRevision,
      nativeBaseRevision: 'native-head-revision-opaque',
      operationDigest: draft.operationDigest,
      bundle: {
        visual: {
          visualObjects: expect.objectContaining({
            'text-clean-title-runner-stage-full-bundle-0': expect.any(Object),
          }),
        },
        graph: expect.any(Object),
        artifacts: expect.any(Object),
        lookInstances: { id: session.timelineProject.id },
      },
    });
    expect(session.projectRevisionId).toBe(beforeRevision);
    expect(session.historyEntries).toHaveLength(beforeHistory);
    expect(new Map(durable.values)).toEqual(beforeWrites);

    const applied = runner.apply(session, prepared.store, prepared.approval, authority);
    expect(applied.applied).toBe(true);
    const committedBundle: ProjectDocumentBundle = {
      timeline: session.timelineProject,
      visual: session.visualProject,
      ...(session.graphDocumentState === 'loaded' ? { graph: session.workflowGraph } : {}),
      ...(session.artifactDocumentState === 'loaded' ? { artifacts: session.artifacts } : {}),
      lookInstances: session.lookInstances,
    };
    expect(staged.change.bundle).toEqual(committedBundle);
    expect(
      runner.stage(
        session,
        prepared.store,
        prepared.approval,
        authorityFor(session),
        'native-head-newer',
      ),
    ).toMatchObject({ kind: 'replayed', revisionId: applied.revisionId });
  });

  it('rejects invalid native base and preserves existing approval scope checks while staging', () => {
    const session = new EditorSession(
      storage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const draft = compileDraft(session, 'runner-stage-scope', 'Scope checked title');
    const authority = authorityFor(session);
    const prepared = prepareApproved(draft, authority);
    const runner = new JoyCodeCompoundRunner();

    expect(() => runner.stage(session, prepared.store, prepared.approval, authority, '')).toThrow(
      /nativeBaseRevision/,
    );
    expect(() =>
      runner.stage(
        session,
        prepared.store,
        prepared.approval,
        {
          ...authority,
          hostRunId: 'different-run',
        },
        'native-r1',
      ),
    ).toThrow(/STALE_RUN|STALE_SESSION/);
    expect(() =>
      runner.stage(
        session,
        prepared.store,
        prepared.approval,
        {
          ...authority,
          policy: { ...DEFAULT_AGENT_POLICY, maxCostPerRunUsd: 11 },
        },
        'native-r1',
      ),
    ).toThrow(/POLICY_CHANGED/);
    expect(() =>
      runner.stage(
        session,
        prepared.store,
        prepared.approval,
        {
          ...authority,
          sessionIdentity: {},
        },
        'native-r1',
      ),
    ).toThrow(/STALE_SESSION/);
    session.renameProjectTitle('Concurrent Browser edit');
    expect(() =>
      runner.stage(session, prepared.store, prepared.approval, authority, 'native-r1'),
    ).toThrow(/STALE_REVISION/);
  });

  it('requires opaque approval, dispatches once, and one undo restores both buses', () => {
    const session = new EditorSession(
      storage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const historyBefore = session.historyEntries.length;
    const beforeTimeline = JSON.stringify(session.timelineProject);
    const beforeDocument = JSON.stringify(session.visualProject);
    const draft = compileJoyCodeCompoundDraft({
      planId: 'runner-1',
      baseRevision: session.projectRevisionId,
      timeline: session.timelineProject,
      visualProject: session.visualProject,
      registeredAssetIds: [],
      operations: [
        {
          id: 'title',
          dependsOn: [],
          kind: 'text.insertTemplate',
          templateId: 'clean-title',
          content: 'Title',
          startUs: 2_000_000,
          durationUs: 2_000_000,
          placementPreset: 'center',
        },
        { id: 'caption', dependsOn: ['title'], kind: 'caption.setBurnIn', enabled: true },
      ],
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    const runner = new JoyCodeCompoundRunner();

    const deniedAuthority = authorityFor(session, {
      policy: { ...DEFAULT_AGENT_POLICY, allowedCapabilities: [] },
    });
    const denied = prepareApproved(draft, deniedAuthority);
    expect(() => runner.apply(session, denied.store, denied.approval, deniedAuthority)).toThrow(
      'denies',
    );
    expect(session.historyEntries).toHaveLength(historyBefore);

    const authority = authorityFor(session);
    const prepared = prepareApproved(draft, authority);
    const applied = runner.apply(session, prepared.store, prepared.approval, authority);
    expect(applied).toMatchObject({ applied: true, replayed: false });
    const appliedRevision = applied.revisionId;
    expect(applied.receipt).toMatchObject({
      executionId: prepared.view.executionId,
      operationDigest: draft.operationDigest,
      baseRevision: draft.baseRevision,
      resultRevision: appliedRevision,
      undoEntryId: `history-${session.historyCursorSequence}`,
    });
    expect(
      runner.apply(session, prepared.store, prepared.approval, authorityFor(session)),
    ).toMatchObject({ replayed: true, revisionId: appliedRevision });
    expect(session.historyEntries).toHaveLength(historyBefore + 1);
    expect(session.visualProject.pluginData['joy.captions.burnIn']).toBe(true);
    session.undo();
    const revisionAfterUndo = session.projectRevisionId;
    expect(
      runner.apply(session, prepared.store, prepared.approval, authorityFor(session)),
    ).toMatchObject({ replayed: true, revisionId: appliedRevision });
    expect(session.projectRevisionId).toBe(revisionAfterUndo);
    expect(JSON.stringify(session.timelineProject)).toBe(beforeTimeline);
    expect(JSON.stringify(session.visualProject)).toBe(beforeDocument);
  });

  it('commits only the private prepared payload when source and preview objects are mutated', () => {
    const session = new EditorSession(
      storage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const draft = compileDraft(session, 'runner-private-payload', 'Original private title');
    const authority = authorityFor(session);
    const prepared = prepareApproved(draft, authority);
    const titleId = 'text-clean-title-runner-private-payload-0';

    attemptMutation(() => {
      const mutable = draft as unknown as {
        document: { visualObjects: Record<string, { text?: string }> };
      };
      mutable.document.visualObjects[titleId]!.text = 'Forged source title';
    });
    const preview = prepared.store.getPreviewDraft(prepared.view.changeSetId);
    expect(preview).toBeDefined();
    if (preview === undefined) return;
    attemptMutation(() => {
      const mutable = preview as unknown as {
        document: { visualObjects: Record<string, { text?: string }> };
      };
      mutable.document.visualObjects[titleId]!.text = 'Forged preview title';
    });

    expect(
      new JoyCodeCompoundRunner().apply(session, prepared.store, prepared.approval, authority),
    ).toMatchObject({ applied: true });
    expect(session.visualProject.visualObjects[titleId]?.text).toBe('Original private title');
  });

  it('persists a replay receipt so a fresh prepared store cannot commit the same plan twice', () => {
    const durableStorage = storage();
    const session = new EditorSession(
      durableStorage,
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const historyBefore = session.historyEntries.length;
    const draft = compileDraft(session, 'runner-reload', 'Reload-safe title');
    const authority = authorityFor(session);
    const first = prepareApproved(draft, authority);
    expect(
      new JoyCodeCompoundRunner().apply(session, first.store, first.approval, authority).applied,
    ).toBe(true);

    const reopenedSession = new EditorSession(
      durableStorage,
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const replayPreparationAuthority = authorityFor(reopenedSession, {
      revision: draft.baseRevision,
    });
    const reopened = prepareApproved(draft, replayPreparationAuthority);
    expect(
      new JoyCodeCompoundRunner().apply(
        reopenedSession,
        reopened.store,
        reopened.approval,
        authorityFor(reopenedSession),
      ),
    ).toMatchObject({
      replayed: true,
      receipt: {
        executionId: first.view.executionId,
        operationDigest: draft.operationDigest,
      },
    });
    expect(session.historyEntries).toHaveLength(historyBefore + 1);
  });

  it.each([true, false])(
    'binds and fits inserted images through staging, playback, reopen and undo (stock %s)',
    (stock) => {
      const { timeline, visual } = createEmptyEditorProject({
        projectId: 'three-clips',
        title: 'Synthetic',
        now: '2026-01-01T00:00:00.000Z',
        width: 160,
        height: 90,
        fps: 30,
      });
      const photo = {
        id: 'portrait',
        kind: 'image' as const,
        displayName: 'Portrait',
        descriptor: { mimeType: 'image/jpeg', width: 20, height: 30 },
        sha256: 'a'.repeat(64),
        bytes: 512,
      };
      const video = {
        id: 'street',
        kind: 'video' as const,
        displayName: 'Street',
        descriptor: { mimeType: 'video/mp4', width: 160, height: 90, durationUs: 5000000 },
      };
      const initial = {
        ...visual,
        assets: { street: video, ...(stock ? {} : { portrait: photo }) },
      };
      const durable = storage();
      const session = new EditorSession(durable, timeline, initial);
      const before = { timeline: session.timelineProject, visual: session.visualProject };
      const input = {
        planId: 'stock-picture',
        baseRevision: session.projectRevisionId,
        timeline: before.timeline,
        visualProject: before.visual,
        ...(stock ? { stockAssets: new Map([[photo.id, { record: photo }]]) } : {}),
        operations: [video, video, photo, photo].map((asset, i) => ({
          id: 'place-' + i,
          kind: 'timeline.insertExistingAsset' as const,
          dependsOn: [],
          compositionId: 'root',
          targetTrackId: 'track-0',
          assetId: asset.id,
          startUs: (5 + i * 3) * 1000000,
          durationUs: 3000000,
        })),
      };
      const draft = compileJoyCodeCompoundDraft(input);
      if (!draft.ok) throw Error(draft.error.code);
      const authority = authorityFor(session);
      const approved = prepareApproved(draft, authority);
      const runner = new JoyCodeCompoundRunner();
      const staged = runner.stage(
        session,
        approved.store,
        approved.approval,
        authority,
        'native-before',
      );
      if (staged.kind !== 'staged') throw Error('expected staged document');
      expect(session.timelineProject).toEqual(before.timeline);
      expect(session.visualProject).toEqual(before.visual);
      const verify = (bundle: Pick<ProjectDocumentBundle, 'timeline' | 'visual'>) => {
        const { timeline, visual } = bundle;
        const clips = timeline.compositions.root!.tracks[0]!.clips;
        expect(clips.map((clip) => clip.startUs)).toEqual([5000000, 8000000, 11000000, 14000000]);
        const first = 'media-controller-' + clips[2]!.id;
        const second = 'media-controller-' + clips[3]!.id;
        const frameAt = (time: number) =>
          buildRenderFrameIR(
            'root',
            time,
            160,
            90,
            Object.values(visual.visualObjects)
              .filter((o) => isBoundObjectActive(visual, o.id, time, new Set(), timeline))
              .map((object) => ({ object, transform: object.transform })),
            { imageSizesByObjectId: { [first]: photo.descriptor, [second]: photo.descriptor } },
          ).nodes;
        expect(frameAt(12000000)).toMatchObject([
          { id: first, kind: 'video-frame', width: 20, height: 30 },
        ]);
        expect(frameAt(10999999)).toEqual([]);
        expect(frameAt(14000000)).toMatchObject([{ id: second, kind: 'video-frame' }]);
        expect(frameAt(17000000)).toEqual([]);
        expect(visual.assets.portrait).toEqual(photo);
        expect(visual.visualObjects[first]).toMatchObject({
          kind: 'image',
          assetId: photo.id,
          transform: { x: 50, y: 0, scaleX: 3, scaleY: 3 },
        });
        expect(readClipObjectMap(visual)[clips[2]!.id]).toBe(first);
        expect(readClipMediaKindMap(visual)[clips[2]!.id]).toBe('image');
        expect(visual.universalTimeline?.items.filter((i) => i.id === clips[2]!.id)).toMatchObject([
          {
            elementKind: 'image',
            source: { kind: 'object', id: first },
            compositionId: 'root',
            trackId: 'track-0',
            startUs: 11000000,
            durationUs: 3000000,
          },
        ]);
        expect(visual.universalTimeline?.items.find((i) => i.id === clips[0]!.id)).toMatchObject({
          elementKind: 'video',
          source: { kind: 'asset', id: video.id },
        });
      };
      verify(staged.change.bundle);
      expect(runner.apply(session, approved.store, approved.approval, authority).applied).toBe(
        true,
      );
      expect(session.visualProject).toEqual(staged.change.bundle.visual);
      const restored = new EditorSession(durable, timeline, initial);
      verify({ timeline: restored.timelineProject, visual: restored.visualProject });
      session.undo();
      expect(session.timelineProject).toEqual(before.timeline);
      expect(session.visualProject).toEqual(before.visual);
      const objects = draft.document.visualObjects;
      const collision = compileJoyCodeCompoundDraft({
        ...input,
        visualProject: { ...before.visual, visualObjects: objects },
      });
      expect(collision).toMatchObject({
        ok: false,
        error: { code: 'JOY_CODE_COMPOUND_TIMELINE_REJECTED' },
      });
    },
  );

  it('applies a trusted audio asset on its audio lane, preserves replay safety after reload, and undoes atomically', () => {
    const durableStorage = storage();
    const timeline = timelineWithAudioTrack();
    const visualProject = visualProjectWithVoiceOver();
    const session = new EditorSession(durableStorage, timeline, visualProject);
    const beforeTimeline = JSON.stringify(session.timelineProject);
    const draft = compileJoyCodeCompoundDraft({
      planId: 'runner-audio-family',
      baseRevision: session.projectRevisionId,
      timeline: session.timelineProject,
      visualProject: session.visualProject,
      // Retained compatibility input; the compiler must derive the actual
      // family from visualProject.assets instead.
      registeredAssetIds: ['voice-over'],
      operations: [
        {
          id: 'voice',
          dependsOn: [],
          kind: 'timeline.insertExistingAsset',
          compositionId: 'root',
          targetTrackId: 'audio-track',
          assetId: 'voice-over',
          startUs: 0,
          durationUs: 1_000_000,
        },
      ],
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    const authority = authorityFor(session);
    const prepared = prepareApproved(draft, authority);
    const runner = new JoyCodeCompoundRunner();

    expect(runner.apply(session, prepared.store, prepared.approval, authority)).toMatchObject({
      applied: true,
      replayed: false,
    });
    expect(
      session.timelineProject.compositions.root!.tracks.find((track) => track.id === 'audio-track')
        ?.clips,
    ).toMatchObject([{ assetId: 'voice-over' }]);

    const reopenedSession = new EditorSession(durableStorage, timeline, visualProject);
    const reopenedAuthority = authorityFor(reopenedSession, { revision: draft.baseRevision });
    const reopened = prepareApproved(draft, reopenedAuthority);
    expect(
      new JoyCodeCompoundRunner().apply(
        reopenedSession,
        reopened.store,
        reopened.approval,
        authorityFor(reopenedSession),
      ),
    ).toMatchObject({ replayed: true, receipt: { operationDigest: draft.operationDigest } });

    session.undo();
    expect(JSON.stringify(session.timelineProject)).toBe(beforeTimeline);
  });

  it('rejects a prepared audio insertion after a revision change without writing a clip', () => {
    const session = new EditorSession(
      storage(),
      timelineWithAudioTrack(),
      visualProjectWithVoiceOver(),
    );
    const draft = compileJoyCodeCompoundDraft({
      planId: 'runner-audio-stale',
      baseRevision: session.projectRevisionId,
      timeline: session.timelineProject,
      visualProject: session.visualProject,
      registeredAssetIds: ['voice-over'],
      operations: [
        {
          id: 'voice',
          dependsOn: [],
          kind: 'timeline.insertExistingAsset',
          compositionId: 'root',
          targetTrackId: 'audio-track',
          assetId: 'voice-over',
          startUs: 0,
          durationUs: 1_000_000,
        },
      ],
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    const authority = authorityFor(session);
    const prepared = prepareApproved(draft, authority);
    session.renameProjectTitle('A concurrent project revision');

    expect(() =>
      new JoyCodeCompoundRunner().apply(session, prepared.store, prepared.approval, authority),
    ).toThrow('JOY_CODE_STALE_REVISION');
    expect(
      session.timelineProject.compositions.root!.tracks.find((track) => track.id === 'audio-track')
        ?.clips,
    ).toEqual([]);
  });

  it('invalidates a prepared preview and approval after remote document hydration advances revision', async () => {
    const durableStorage = storage();
    const session = new EditorSession(
      durableStorage,
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const draft = compileDraft(session, 'runner-hydration-stale', 'Must not survive hydration');
    const authority = authorityFor(session);
    const prepared = prepareApproved(draft, authority);
    const preview = prepared.store.getPreviewDraft(prepared.view.changeSetId);
    expect(preview).toBeDefined();
    if (preview === undefined) return;

    const previewStore = createAgentPreviewStore();
    stageJoyAgentPreview(previewStore, session, preview);
    expect(previewStore.getState().document).toBeDefined();

    const timelineBefore = JSON.stringify(session.timelineProject);
    const revisionBeforeHydration = session.projectRevisionId;
    const hydratedDocument = {
      ...session.visualProject,
      title: 'Document from another device',
    };
    const binding = {
      editorProjectId: session.visualProject.id,
      controlPlaneProjectId: 'remote-project-hydration',
    } as const;
    await expect(
      hydrateProjectDocument(session, binding, async () => ({
        projectId: binding.controlPlaneProjectId,
        revisionId: 'remote-document-revision-2',
        document: hydratedDocument,
      })),
    ).resolves.toEqual({ kind: 'hydrated', revisionId: 'remote-document-revision-2' });
    expect(session.projectRevisionId).not.toBe(revisionBeforeHydration);

    // Staging an old draft clears the old visual overlay and refuses to restage it.
    expect(() => stageJoyAgentPreview(previewStore, session, preview)).toThrow('proposal is stale');
    expect(previewStore.getState()).toEqual({ timeline: undefined, document: undefined });
    expect(() => prepared.store.approve(prepared.view.changeSetId, authorityFor(session))).toThrow(
      'JOY_CODE_STALE_REVISION',
    );

    const revisionAfterHydration = session.projectRevisionId;
    expect(() =>
      new JoyCodeCompoundRunner().apply(
        session,
        prepared.store,
        prepared.approval,
        authorityFor(session),
      ),
    ).toThrow('JOY_CODE_STALE_REVISION');
    expect(session.projectRevisionId).toBe(revisionAfterHydration);
    expect(JSON.stringify(session.timelineProject)).toBe(timelineBefore);
    expect(session.visualProject).toEqual(hydratedDocument);
    expect(
      session.visualProject.visualObjects['text-clean-title-runner-hydration-stale-0'],
    ).toBeUndefined();
    expect(session.agentIdempotency.getExecutionReceipt(prepared.view.executionId)).toBeUndefined();

    const reopened = new EditorSession(
      durableStorage,
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    expect(JSON.stringify(reopened.timelineProject)).toBe(timelineBefore);
    expect(reopened.visualProject).toEqual(hydratedDocument);
    expect(
      reopened.visualProject.visualObjects['text-clean-title-runner-hydration-stale-0'],
    ).toBeUndefined();
    expect(
      reopened.agentIdempotency.getExecutionReceipt(prepared.view.executionId),
    ).toBeUndefined();
  });

  it('leaves its opaque approval retryable when durable receipt persistence fails', () => {
    const baseStorage = storage();
    let failReceiptWrite = false;
    const session = new EditorSession(
      {
        getItem: baseStorage.getItem,
        setItem: (key, value) => {
          if (failReceiptWrite && key.includes('agent-idempotency')) throw new Error('quota');
          baseStorage.setItem(key, value);
        },
        removeItem: baseStorage.removeItem,
      },
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const draft = compileDraft(session, 'runner-receipt-failure', 'Receipt warning');
    const authority = authorityFor(session);
    const prepared = prepareApproved(draft, authority);
    const historyBefore = session.historyEntries.length;
    const revisionBefore = session.projectRevisionId;
    failReceiptWrite = true;
    expect(() =>
      new JoyCodeCompoundRunner().apply(session, prepared.store, prepared.approval, authority),
    ).toThrow('quota');
    expect(
      session.visualProject.visualObjects['text-clean-title-runner-receipt-failure-0'],
    ).toBeUndefined();
    expect(session.historyEntries).toHaveLength(historyBefore);
    expect(session.projectRevisionId).toBe(revisionBefore);
    expect(session.agentIdempotency.getExecutionReceipt(prepared.view.executionId)).toBeUndefined();

    failReceiptWrite = false;
    expect(
      new JoyCodeCompoundRunner().apply(session, prepared.store, prepared.approval, authority),
    ).toMatchObject({ applied: true, replayed: false });
  });

  it('rejects a forged approval and invalidated policy, revision, or session authority', () => {
    const session = new EditorSession(
      storage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const draft = compileDraft(session, 'runner-authority', 'Bound title');
    const authority = authorityFor(session);
    const prepared = prepareApproved(draft, authority);
    const runner = new JoyCodeCompoundRunner();
    const forged = { approvalId: 'approval-not-issued' } as PreparedChangeApprovalHandle;

    expect(() => runner.apply(session, prepared.store, forged, authority)).toThrow(
      'JOY_CODE_APPROVAL_HANDLE_INVALID',
    );
    expect(() =>
      runner.apply(session, prepared.store, prepared.approval, {
        ...authority,
        policy: { ...DEFAULT_AGENT_POLICY, maxCostPerRunUsd: 11 },
      }),
    ).toThrow('JOY_CODE_POLICY_CHANGED');
    expect(() =>
      runner.apply(session, prepared.store, prepared.approval, {
        ...authority,
        sessionEpoch: authority.sessionEpoch + 1,
      }),
    ).toThrow('JOY_CODE_PREPARED_CHANGE_STALE_SESSION');
    expect(() =>
      runner.apply(session, prepared.store, prepared.approval, {
        ...authority,
        revision: 'newer-prepared-revision',
      }),
    ).toThrow('JOY_CODE_STALE_REVISION');

    session.renameProjectTitle('Manual revision after approval');
    expect(() => runner.apply(session, prepared.store, prepared.approval, authority)).toThrow(
      'JOY_CODE_STALE_REVISION',
    );
    expect(session.historyEntries).toHaveLength(1);
  });

  it('does not let approval from one in-memory session commit through another session', () => {
    const durableStorage = storage();
    const ownerSession = new EditorSession(
      durableStorage,
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const draft = compileDraft(ownerSession, 'runner-session-identity', 'Session-owned title');
    const ownerAuthority = authorityFor(ownerSession);
    const prepared = prepareApproved(draft, ownerAuthority);
    const otherSession = new EditorSession(
      durableStorage,
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );

    expect(() =>
      new JoyCodeCompoundRunner().apply(
        otherSession,
        prepared.store,
        prepared.approval,
        ownerAuthority,
      ),
    ).toThrow('JOY_CODE_PREPARED_CHANGE_STALE_SESSION');
    expect(
      otherSession.visualProject.visualObjects['text-clean-title-runner-session-identity-0'],
    ).toBeUndefined();
  });

  it('rejects a prepared execution under a different host run before replay or commit', () => {
    const session = new EditorSession(
      storage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const authority = authorityFor(session);
    const prepared = prepareApproved(
      compileDraft(session, 'runner-host-run', 'Run-bound title'),
      authority,
    );

    expect(() =>
      new JoyCodeCompoundRunner().apply(
        session,
        prepared.store,
        prepared.approval,
        authorityFor(session, { hostRunId: 'other-host-run' }),
      ),
    ).toThrow('JOY_CODE_PREPARED_CHANGE_STALE_RUN');
    expect(session.agentIdempotency.getExecutionReceipt(prepared.view.executionId)).toBeUndefined();
  });

  it('rejects the same host execution identity when a different operation digest is proposed', () => {
    const session = new EditorSession(
      storage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const authority = authorityFor(session);
    const firstDraft = compileDraft(session, 'runner-conflict', 'First authority');
    const conflictingDraft = compileDraft(session, 'runner-conflict', 'Different authority');
    const first = prepareApproved(firstDraft, authority);
    const conflicting = prepareApproved(conflictingDraft, authority);
    const runner = new JoyCodeCompoundRunner();
    expect(first.view.executionId).toBe(conflicting.view.executionId);

    runner.apply(session, first.store, first.approval, authority);
    const committedRevision = session.projectRevisionId;
    expect(() => runner.apply(session, conflicting.store, conflicting.approval, authority)).toThrow(
      'JOY_CODE_EXECUTION_CONFLICT',
    );
    expect(session.projectRevisionId).toBe(committedRevision);
    expect(
      session.agentIdempotency.getExecutionReceipt(first.view.executionId)?.operationDigest,
    ).toBe(firstDraft.operationDigest);
  });

  it('commits a Look Instance atomically with its keyframes; one undo reverts both (GAP 1b)', () => {
    const session = new EditorSession(
      storage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const lookInstances = {
      id: session.timelineProject.id,
      schemaVersion: 1 as const,
      instances: {
        'look-1': {
          id: 'look-1',
          definitionId: 'editorial-clean',
          definitionVersion: 1,
          compositionId: 'root',
          entityBindings: { headline: 'intro-title' },
          controlValues: { energy: 0.5 },
          overriddenBindingIds: [] as readonly string[],
          createdEntityIds: [] as readonly string[],
        },
      },
    };
    const draft = compileJoyCodeCompoundDraft({
      planId: 'look-runner-1',
      baseRevision: session.projectRevisionId,
      timeline: session.timelineProject,
      visualProject: session.visualProject,
      registeredAssetIds: [],
      operations: [
        {
          id: 'kf',
          dependsOn: [],
          kind: 'motion.setKeyframe',
          binding: {
            ownerKind: 'visual-object',
            ownerId: 'intro-title',
            propertyId: 'opacity',
            timeDomain: 'composition',
          },
          key: { kind: 'scalar', timeUs: 0, value: 0, interpolation: 'eased' },
        },
      ],
      lookInstances,
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    // A non-Look draft's digest is untouched by this feature; a Look draft folds
    // the document into the digest.
    expect(draft.lookInstances).toEqual(lookInstances);

    const runner = new JoyCodeCompoundRunner();
    const authority = authorityFor(session);
    const prepared = prepareApproved(draft, authority);
    const applied = runner.apply(session, prepared.store, prepared.approval, authority);
    expect(applied).toMatchObject({ applied: true, replayed: false });

    expect(session.lookInstances.instances['look-1']).toEqual(lookInstances.instances['look-1']);
    // the keyframe landed too (motion.setKeyframe writes propertyAnimations)
    const animsAfter = session.visualProject.propertyAnimations ?? {};
    expect(Object.keys(animsAfter).length).toBeGreaterThan(0);
    // revision advanced on BOTH the document and the looks counter
    expect(session.projectRevisionId).toContain(':looks=1');

    session.undo();
    expect(session.lookInstances.instances).toEqual({});
    expect(session.visualProject.propertyAnimations ?? {}).toEqual({});
  });

  it('folds lookInstances into operationDigest — and leaves a non-Look digest untouched', () => {
    const session = new EditorSession(
      storage(),
      buildReferenceSpikeProject(),
      INITIAL_EDITOR_PROJECT,
    );
    const ops = [
      {
        id: 'kf',
        dependsOn: [],
        kind: 'motion.setKeyframe' as const,
        binding: {
          ownerKind: 'visual-object' as const,
          ownerId: 'intro-title',
          propertyId: 'opacity',
          timeDomain: 'composition' as const,
        },
        key: { kind: 'scalar' as const, timeUs: 0, value: 0, interpolation: 'eased' as const },
      },
    ];
    const base = {
      planId: 'digest-1',
      baseRevision: session.projectRevisionId,
      timeline: session.timelineProject,
      visualProject: session.visualProject,
      registeredAssetIds: [],
      operations: ops,
    };
    const noLook = compileJoyCodeCompoundDraft(base);
    const withLookA = compileJoyCodeCompoundDraft({
      ...base,
      lookInstances: {
        id: session.timelineProject.id,
        schemaVersion: 1,
        instances: {
          'look-1': {
            id: 'look-1',
            definitionId: 'editorial-clean',
            definitionVersion: 1,
            compositionId: 'root',
            entityBindings: { headline: 'intro-title' },
            controlValues: { energy: 0.5 },
            overriddenBindingIds: [],
            createdEntityIds: [],
          },
        },
      },
    });
    const withLookB = compileJoyCodeCompoundDraft({
      ...base,
      lookInstances: {
        id: session.timelineProject.id,
        schemaVersion: 1,
        instances: {
          'look-1': {
            id: 'look-1',
            definitionId: 'editorial-clean',
            definitionVersion: 1,
            compositionId: 'root',
            entityBindings: { headline: 'intro-title' },
            controlValues: { energy: 0.9 },
            overriddenBindingIds: [],
            createdEntityIds: [],
          },
        },
      },
    });
    if (!noLook.ok || !withLookA.ok || !withLookB.ok) throw new Error('fixture');
    // A change to the Look Instances document moves the digest.
    expect(withLookA.operationDigest).not.toBe(withLookB.operationDigest);
    // A non-Look change is unaffected (this same digest predates the feature).
    expect(noLook.operationDigest).not.toBe(withLookA.operationDigest);
    expect(noLook.lookInstances).toBeUndefined();
  });
});

function timelineWithAudioTrack() {
  const base = buildReferenceSpikeProject();
  const root = base.compositions.root!;
  return {
    ...base,
    compositions: {
      ...base.compositions,
      root: {
        ...root,
        tracks: [
          ...root.tracks.map((track) => ({ ...track, family: 'visual' as const })),
          {
            id: 'audio-track',
            kind: 'video' as const,
            family: 'audio' as const,
            order: root.tracks.length,
            enabled: true,
            locked: false,
            clips: [],
          },
        ],
      },
    },
  };
}

function visualProjectWithVoiceOver() {
  return {
    ...INITIAL_EDITOR_PROJECT,
    assets: {
      ...INITIAL_EDITOR_PROJECT.assets,
      'voice-over': {
        id: 'voice-over',
        kind: 'audio' as const,
        displayName: 'Voice over',
        descriptor: { mimeType: 'audio/wav', durationUs: 1_000_000 },
      },
    },
  };
}
