import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type AssetRecordV1,
  type VideoClip,
} from '@joy-media/project-schema';
import { emptySpikeProject, withClips } from '@joy-media/test-fixtures';
import { qualifyRetimeAuthoringLifecycle } from './retime-lifecycle-qualification.js';

const asset: AssetRecordV1 = {
  id: 'media-1',
  kind: 'video',
  displayName: 'Original',
  sha256: 'a'.repeat(64),
  bytes: 4096,
  descriptor: { mimeType: 'video/mp4', durationUs: 8_000_000 },
};
const assets = { [asset.id]: asset };
const clocks = { sourceFrameRate: { num: 30, den: 1 }, audioSampleRate: 48_000 };

describe('one-history-entry retime lifecycle qualification across authoring routes (4C.2-08)', () => {
  it('qualifies UI, CLI, MCP, and Agent routes through one shared command path with 1 history entry, exact Undo/Redo, reopen & stale rejection', () => {
    const before: VideoClip = {
      id: 'clip-1',
      kind: 'video',
      assetId: asset.id,
      startUs: 1_000_000,
      durationUs: 4_000_000,
      sourceInUs: 0,
    };
    const placement = createSpeedCurvePlacement(
      {
        version: 1,
        preservePitch: false,
        points: [
          { at: 0, speed: 1, easing: 'smooth' },
          { at: 1, speed: 2, easing: 'linear' },
        ],
      },
      { startUs: 0, endUs: 4_000_000, mediaDurationUs: 8_000_000, direction: 'forward' },
      2_500_000,
    );
    const compiled = resolveSpeedCurveEdit(placement, clocks);
    if (!compiled.ok) throw new Error(compiled.reason);
    const after: VideoClip = {
      id: before.id,
      kind: 'video',
      assetId: asset.id,
      startUs: 1_000_000,
      durationUs: compiled.placement.durationUs,
      sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
      timeRemap: compiled.remap,
      speedCurve: {
        version: 1,
        placement: compiled.placement,
        effectiveSpeedScale: compiled.effectiveSpeedScale,
        pitchMode: 'follow-rate',
        assetId: asset.id,
        kind: 'video',
        sha256: asset.sha256!,
        bytes: asset.bytes!,
        ...clocks,
      },
    };
    const initial = withClips(emptySpikeProject({ durationUs: 10_000_000 }), 'track-0', [before]);
    const tx = {
      label: 'Author speed curve',
      commands: [
        {
          type: 'timeline.retimeClip' as const,
          payload: { compositionId: 'root', trackId: 'track-0', clipId: before.id, before, after },
        },
      ],
    };

    const report = qualifyRetimeAuthoringLifecycle({
      initial,
      compositionId: 'root',
      trackId: 'track-0',
      clipId: before.id,
      assets,
      submissions: [
        { route: 'ui', requiresApproval: false, approved: true, transaction: tx },
        { route: 'cli', requiresApproval: true, approved: true, transaction: tx },
        { route: 'mcp', requiresApproval: true, approved: true, transaction: tx },
        { route: 'agent', requiresApproval: true, approved: true, transaction: tx },
      ],
    });
    expect(report.ok).toBe(true);
    expect(report.allRoutesIdenticalSerializedResult).toBe(true);
    expect(report.outcomes).toHaveLength(4);
    for (const outcome of report.outcomes) {
      expect(outcome.committed).toBe(true);
      expect(outcome.historyEntriesAdded).toBe(1);
      expect(outcome.duplicateRetryHistoryEntriesAdded).toBe(0);
      expect(outcome.exactUndoRestored).toBe(true);
      expect(outcome.exactRedoRestored).toBe(true);
      expect(outcome.exactReopenShapeAndMapPreserved).toBe(true);
      expect(outcome.staleTargetRejected).toBe(true);
    }

    // Unapproved agent request must never write history or mutate project.
    const unapproved = qualifyRetimeAuthoringLifecycle({
      initial,
      compositionId: 'root',
      trackId: 'track-0',
      clipId: before.id,
      assets,
      submissions: [{ route: 'agent', requiresApproval: true, approved: false, transaction: tx }],
    });
    expect(unapproved.ok).toBe(true);
    expect(unapproved.outcomes[0]).toMatchObject({
      committed: false,
      historyEntriesAdded: 0,
      exactUndoRestored: true,
    });
  });
});
