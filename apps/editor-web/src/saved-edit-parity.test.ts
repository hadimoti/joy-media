import { describe, expect, it } from 'vitest';
import { planCurveAssetReplacement } from '@joy-media/commands';
import {
  createEmptyEditorProject,
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type AssetRecordV1,
  type JoyProjectV1,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';
import { EditorSession } from './editor-session.js';
import {
  captureSessionStateDigest,
  createIsolatedParityStorage,
  dispatchGuardedSavedEdit,
  readVideoClipSnapshot,
  runSavedTrimParityCase,
  verifySavedEditRejectionInvariance,
} from './saved-edit-parity.js';

const COMP_ID = 'comp-main';
const TRACK_ID = 'track-v1';
const CLIP_ID = 'clip-v1';
const ASSET_ID = 'asset-v1';
const ASSET_DURATION_US = 3_000_000; // 3.0s at 30fps

function makeAsset(id = ASSET_ID, durationUs = ASSET_DURATION_US, shaChar = 'a'): AssetRecordV1 {
  return {
    id,
    kind: 'video',
    displayName: `${id}.mp4`,
    sha256: shaChar.repeat(64),
    bytes: 4096,
    descriptor: {
      mimeType: 'video/mp4',
      durationUs,
      width: 1920,
      height: 1080,
    },
  };
}

function makeSeedDocs(options: { readonly locked?: boolean } = {}): {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly asset: AssetRecordV1;
} {
  const asset = makeAsset();
  const base = createEmptyEditorProject({
    projectId: 'proj-parity-5a10',
    title: 'Parity 5A-10',
    now: '2026-12-17T00:00:00.000Z',
    width: 1920,
    height: 1080,
    fps: 30,
  });
  const clip: VideoClip = {
    id: CLIP_ID,
    kind: 'video',
    assetId: ASSET_ID,
    startUs: 1_000_000,
    durationUs: 1_500_000,
    sourceInUs: 500_000,
  };
  const timeline: SpikeProject = {
    ...base.timeline,
    rootCompositionId: COMP_ID,
    compositions: {
      [COMP_ID]: {
        ...base.timeline.compositions[base.timeline.rootCompositionId]!,
        id: COMP_ID,
        tracks: [
          {
            id: TRACK_ID,
            kind: 'video',
            name: 'V1',
            order: 0,
            enabled: true,
            muted: false,
            locked: options.locked ?? false,
            clips: [clip],
          },
        ],
      },
    },
  };
  const visual: JoyProjectV1 = {
    ...base.visual,
    rootCompositionId: COMP_ID,
    assets: { [ASSET_ID]: asset },
    compositions: {
      [COMP_ID]: {
        ...base.visual.compositions[base.visual.rootCompositionId]!,
        id: COMP_ID,
      },
    },
  };
  return { timeline, visual, asset };
}

describe('5A-10: saved edit parity across UI, commands, approved edits, and agent/CLI routes', () => {
  it('agrees across pointer, keyboard, direct command, approved edit and agent/CLI routes including Undo/Redo/reopen', () => {
    const template = makeSeedDocs();
    // Clip starts at 1.0s with sourceIn=0.5s, duration=1.5s (source covers 0.5s..2.0s of 3.0s media).
    // Requesting end=5.0s exceeds the 3.0s source ceiling; legal end is 1.0s + (3.0s - 0.5s) = 3.5s.
    const report = runSavedTrimParityCase({
      seedTimeline: () => makeSeedDocs().timeline,
      seedVisual: () => makeSeedDocs().visual,
      compositionId: COMP_ID,
      trackId: TRACK_ID,
      clipId: CLIP_ID,
      edge: 'end',
      requestedUs: 5_000_000,
      asset: template.asset,
    });

    expect(report.legalBoundaryUs).toBe(3_500_000);
    expect(report.allRoutesAgree).toBe(true);
    expect(report.routes).toHaveLength(5);
    for (const entry of report.routes) {
      expect(entry.accepted).toBe(true);
      expect(entry.withinSourceBounds).toBe(true);
      expect(entry.clip.endUs).toBe(3_500_000);
      expect(entry.clip.sampledEndSourceUs).toBe(3_000_000);
      expect(entry.reopenedClip).toEqual(entry.clip);
      expect(entry.undoClip.endUs).toBe(2_500_000);
      expect(entry.redoClip).toEqual(entry.clip);
    }
  });

  it('leaves revision, bundle, and Undo/Redo history unchanged on out-of-range explicit requests, stale revisions, and locked tracks', () => {
    // 1. Out-of-range explicit command request (endUs=4.5s > 3.5s legal max for 3.0s source).
    const storage1 = createIsolatedParityStorage();
    const docs1 = makeSeedDocs();
    const session1 = new EditorSession(storage1, docs1.timeline, docs1.visual);
    const outOfRange = verifySavedEditRejectionInvariance(session1, () => {
      dispatchGuardedSavedEdit(session1, {
        expectedRevision: session1.projectRevisionId,
        compositionId: COMP_ID,
        trackId: TRACK_ID,
        label: 'Out-of-range explicit trim',
        commands: [
          {
            type: 'timeline.trimClipEnd',
            payload: {
              compositionId: COMP_ID,
              trackId: TRACK_ID,
              clipId: CLIP_ID,
              newEndUs: 4_500_000,
            },
          },
        ],
      });
    });
    expect(outOfRange.invariantHeld).toBe(true);

    // 2. Stale CAS revision guard on approved edit.
    const staleRev = verifySavedEditRejectionInvariance(session1, () => {
      dispatchGuardedSavedEdit(session1, {
        expectedRevision: 'stale-revision-id',
        compositionId: COMP_ID,
        trackId: TRACK_ID,
        label: 'Stale approved trim',
        commands: [
          {
            type: 'timeline.trimClipEnd',
            payload: {
              compositionId: COMP_ID,
              trackId: TRACK_ID,
              clipId: CLIP_ID,
              newEndUs: 2_000_000,
            },
          },
        ],
      });
    });
    expect(staleRev.invariantHeld).toBe(true);
    expect(staleRev.reason).toContain('STALE_REVISION');

    // 3. Locked track refusal via guarded saved edit route.
    const storage2 = createIsolatedParityStorage();
    const lockedDocs = makeSeedDocs({ locked: true });
    const lockedSession = new EditorSession(storage2, lockedDocs.timeline, lockedDocs.visual);
    const lockedRefusal = verifySavedEditRejectionInvariance(lockedSession, () => {
      dispatchGuardedSavedEdit(lockedSession, {
        expectedRevision: lockedSession.projectRevisionId,
        compositionId: COMP_ID,
        trackId: TRACK_ID,
        label: 'Trim on locked track',
        commands: [
          {
            type: 'timeline.trimClipEnd',
            payload: {
              compositionId: COMP_ID,
              trackId: TRACK_ID,
              clipId: CLIP_ID,
              newEndUs: 2_000_000,
            },
          },
        ],
      });
    });
    expect(lockedRefusal.invariantHeld).toBe(true);
    expect(lockedRefusal.reason).toContain('TRACK_LOCKED');
  });

  it('preserves authored speed-curve remap and asset-replacement source bounds across Undo, Redo, close and reopen', () => {
    const storage = createIsolatedParityStorage();
    const docs = makeSeedDocs();
    const replacementAsset = makeAsset('asset-replacement', 2_500_000, 'b');
    const visualWithBoth: JoyProjectV1 = {
      ...docs.visual,
      assets: { ...docs.visual.assets, [replacementAsset.id]: replacementAsset },
    };
    const session = new EditorSession(storage, docs.timeline, visualWithBoth);
    const initialClip = readVideoClipSnapshot(session.timelineProject, COMP_ID, TRACK_ID, CLIP_ID);

    // 1. Apply an authored speed curve via resolveSpeedCurveEdit -> timeline.retimeClip.
    const beforeClip = session.timelineProject.compositions[COMP_ID]!.tracks[0]!
      .clips[0] as VideoClip;
    const placement = createSpeedCurvePlacement(
      {
        version: 1,
        preservePitch: false,
        points: [
          { at: 0, speed: 1.5, easing: 'linear' },
          { at: 1, speed: 1.5, easing: 'linear' },
        ],
      },
      {
        startUs: 500_000,
        endUs: 2_000_000,
        mediaDurationUs: ASSET_DURATION_US,
        direction: 'forward',
      },
      1_000_000,
    );
    const compiled = resolveSpeedCurveEdit(placement, {
      sourceFrameRate: { num: 30, den: 1 },
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) throw new Error(compiled.reason);
    const retimedClip: VideoClip = {
      ...beforeClip,
      durationUs: compiled.placement.durationUs,
      sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
      timeRemap: compiled.remap,
      speedCurve: {
        version: 1,
        assetId: docs.asset.id,
        kind: 'video',
        sha256: docs.asset.sha256!,
        bytes: docs.asset.bytes!,
        sourceFrameRate: { num: 30, den: 1 },
        pitchMode: 'follow-rate',
        placement: compiled.placement,
        effectiveSpeedScale: compiled.effectiveSpeedScale,
      },
    };
    dispatchGuardedSavedEdit(session, {
      expectedRevision: session.projectRevisionId,
      compositionId: COMP_ID,
      trackId: TRACK_ID,
      label: 'Apply authored speed curve',
      commands: [
        {
          type: 'timeline.retimeClip',
          payload: {
            compositionId: COMP_ID,
            trackId: TRACK_ID,
            clipId: CLIP_ID,
            before: beforeClip,
            after: retimedClip,
          },
        },
      ],
    });
    const afterRetime = readVideoClipSnapshot(session.timelineProject, COMP_ID, TRACK_ID, CLIP_ID);
    expect(afterRetime.durationUs).toBe(1_000_000);

    // 2. Replace clip asset via canonical planCurveAssetReplacement (recompiles curve for 2.5s asset!).
    const liveRetimedClip = session.timelineProject.compositions[COMP_ID]!.tracks[0]!
      .clips[0] as VideoClip;
    const plan = planCurveAssetReplacement(
      { compositionId: COMP_ID, trackId: TRACK_ID, clipId: CLIP_ID },
      liveRetimedClip,
      replacementAsset,
    );
    expect(plan.action).toBe('recompile');
    dispatchGuardedSavedEdit(session, {
      expectedRevision: session.projectRevisionId,
      compositionId: COMP_ID,
      trackId: TRACK_ID,
      label: 'Replace retimed clip asset',
      commands: [plan.command],
    });
    const afterReplace = readVideoClipSnapshot(session.timelineProject, COMP_ID, TRACK_ID, CLIP_ID);
    const currentAfterReplace = session.timelineProject.compositions[COMP_ID]!.tracks[0]!
      .clips[0] as VideoClip;
    expect(currentAfterReplace.assetId).toBe(replacementAsset.id);
    expect(currentAfterReplace.speedCurve?.assetId).toBe(replacementAsset.id);
    expect(afterReplace.sourceInUs + afterReplace.durationUs).toBeLessThanOrEqual(2_500_000);

    // 3. Reopen from storage -> exact persisted bounds and asset identity survive close/reopen.
    const reopened = new EditorSession(storage, docs.timeline, visualWithBoth);
    expect(readVideoClipSnapshot(reopened.timelineProject, COMP_ID, TRACK_ID, CLIP_ID)).toEqual(
      afterReplace,
    );
    expect(captureSessionStateDigest(reopened).timelineJson).toBe(
      captureSessionStateDigest(session).timelineJson,
    );

    // 4. Undo replacement -> Undo retime -> Redo both restores exact saved bounds.
    session.undo();
    expect(
      (session.timelineProject.compositions[COMP_ID]!.tracks[0]!.clips[0] as VideoClip).assetId,
    ).toBe(ASSET_ID);
    expect(readVideoClipSnapshot(session.timelineProject, COMP_ID, TRACK_ID, CLIP_ID)).toEqual(
      afterRetime,
    );
    session.undo();
    expect(readVideoClipSnapshot(session.timelineProject, COMP_ID, TRACK_ID, CLIP_ID)).toEqual(
      initialClip,
    );
    session.redo();
    session.redo();
    expect(readVideoClipSnapshot(session.timelineProject, COMP_ID, TRACK_ID, CLIP_ID)).toEqual(
      afterReplace,
    );
  });
});
