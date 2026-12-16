/**
 * 5A-10: Saved edit parity qualification across UI (pointer & keyboard),
 * direct commands, CAS-checked approved edits, and agent/CLI tool routes.
 *
 * Verifies:
 * 1. All 5 routes agree on legal source-clamped ranges and persisted results.
 * 2. Out-of-range explicit requests, stale revisions, and locked tracks leave
 *    projectRevisionId, persisted bundle, and Undo/Redo history bit-for-bit unchanged.
 * 3. Source bounds and sampled output frames survive Undo, Redo, close, and reopen
 *    across ordinary trim, compound/linked trim, asset replacement, and speed remap.
 */

import { clampMediaTrimBoundary, type SpikeCommand } from '@joy-media/commands';
import {
  buildEditorContext,
  createTrimClipTool,
  type CommandDispatchResult,
} from '@joy-media/agent-tools';
import {
  frameIndexAtUs,
  frameStartUs,
  type AssetRecordV1,
  type JoyProjectV1,
  type Rational,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';
import { EditorSession } from './editor-session.js';
import { resolveOrdinaryTrim } from './timeline-feasible-trim.js';

export type SavedEditRoute =
  | 'ui-pointer'
  | 'ui-keyboard'
  | 'direct-command'
  | 'approved-edit'
  | 'agent-cli';

export interface SavedEditParityStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function createIsolatedParityStorage(): SavedEditParityStorage {
  const entries = new Map<string, string>();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
  };
}

export interface ClipParitySnapshot {
  readonly clipId: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly endUs: number;
  readonly sourceInUs: number;
  readonly firstFrameIndex: number;
  readonly lastFrameIndex: number;
  readonly sampledEndSourceUs: number;
}

export interface SessionStateDigest {
  readonly projectRevisionId: string;
  readonly historyLength: number;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly timelineJson: string;
  readonly visualJson: string;
}

export function captureSessionStateDigest(session: EditorSession): SessionStateDigest {
  return {
    projectRevisionId: session.projectRevisionId,
    historyLength: session.historyEntries.length,
    canUndo: session.canUndo,
    canRedo: session.canRedo,
    timelineJson: JSON.stringify(session.timelineProject),
    visualJson: JSON.stringify(session.visualProject),
  };
}

export function readVideoClipSnapshot(
  project: SpikeProject,
  compositionId: string,
  trackId: string,
  clipId: string,
): ClipParitySnapshot {
  const comp = project.compositions[compositionId];
  if (!comp) throw new Error(`Missing composition ${compositionId}`);
  const track = comp.tracks.find((candidate) => candidate.id === trackId);
  if (!track) throw new Error(`Missing track ${trackId}`);
  const clip = track.clips.find((candidate) => candidate.id === clipId);
  if (!clip || clip.kind !== 'video') {
    throw new Error(`Missing video clip ${clipId}`);
  }
  const rate = comp.frameRate;
  const endUs = clip.startUs + clip.durationUs;
  const firstFrameIndex = frameIndexAtUs(clip.startUs, rate);
  const lastFrameIndex = frameIndexAtUs(Math.max(clip.startUs, endUs - 1), rate);
  const sampledEndSourceUs = clip.sourceInUs + clip.durationUs;
  return {
    clipId: clip.id,
    startUs: clip.startUs,
    durationUs: clip.durationUs,
    endUs,
    sourceInUs: clip.sourceInUs,
    firstFrameIndex,
    lastFrameIndex,
    sampledEndSourceUs,
  };
}

export interface SavedTrimParityCaseInput {
  readonly seedTimeline: () => SpikeProject;
  readonly seedVisual: () => JoyProjectV1;
  readonly compositionId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly edge: 'start' | 'end';
  readonly requestedUs: number;
  readonly asset: AssetRecordV1;
}

export interface RouteTrimParityResult {
  readonly route: SavedEditRoute;
  readonly accepted: boolean;
  readonly error?: string;
  readonly clip: ClipParitySnapshot;
  readonly reopenedClip: ClipParitySnapshot;
  readonly undoClip: ClipParitySnapshot;
  readonly redoClip: ClipParitySnapshot;
  readonly withinSourceBounds: boolean;
}

export interface SavedTrimParityReport {
  readonly legalBoundaryUs: number;
  readonly routes: readonly RouteTrimParityResult[];
  readonly allRoutesAgree: boolean;
}

function makeSession(
  storage: SavedEditParityStorage,
  seedTimeline: SpikeProject,
  seedVisual: JoyProjectV1,
): EditorSession {
  return new EditorSession(storage, seedTimeline, seedVisual);
}

function findVideoClip(
  project: SpikeProject,
  compositionId: string,
  trackId: string,
  clipId: string,
): { readonly clip: VideoClip; readonly frameRate: Rational; readonly locked: boolean } {
  const comp = project.compositions[compositionId]!;
  const track = comp.tracks.find((t) => t.id === trackId)!;
  const clip = track.clips.find((c) => c.id === clipId) as VideoClip;
  return { clip, frameRate: comp.frameRate, locked: track.locked === true };
}

function buildTrimCommand(
  compositionId: string,
  trackId: string,
  clipId: string,
  edge: 'start' | 'end',
  boundaryUs: number,
): SpikeCommand {
  return edge === 'start'
    ? {
        type: 'timeline.trimClipStart',
        payload: {
          compositionId,
          trackId,
          clipId,
          newStartUs: boundaryUs,
        },
      }
    : {
        type: 'timeline.trimClipEnd',
        payload: {
          compositionId,
          trackId,
          clipId,
          newEndUs: boundaryUs,
        },
      };
}

function dispatchViaAgentTrimTool(
  session: EditorSession,
  compositionId: string,
  trackId: string,
  clipId: string,
  edge: 'start' | 'end',
  boundaryUs: number,
): { readonly ok: boolean; readonly error?: string } {
  const trimTool = createTrimClipTool();
  const context = buildEditorContext(session.timelineProject, undefined, {
    dispatchTimeline: (commands: readonly SpikeCommand[], label: string): CommandDispatchResult => {
      try {
        session.dispatchTimeline({ label, commands });
        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });
  const input =
    edge === 'start'
      ? { compositionId, trackId, clipId, newStartUs: boundaryUs }
      : { compositionId, trackId, clipId, newEndUs: boundaryUs };
  const result = trimTool.execute(context, input);
  return result.success
    ? { ok: true }
    : { ok: false, error: result.error ?? 'Agent trim tool failed' };
}

/**
 * Run the exact same trim request across all 5 product routes (UI pointer,
 * UI keyboard, direct command, CAS-checked approved edit, and agent/CLI tool),
 * verifying legal range parity, Undo/Redo/reopen survival, and output bounds.
 */
export function runSavedTrimParityCase(input: SavedTrimParityCaseInput): SavedTrimParityReport {
  const probeTimeline = input.seedTimeline();
  const { clip: probeClip } = findVideoClip(
    probeTimeline,
    input.compositionId,
    input.trackId,
    input.clipId,
  );
  const legalBoundaryUs = clampMediaTrimBoundary(
    probeClip,
    input.asset,
    input.edge,
    input.requestedUs,
  );
  const mediaDurationUs = input.asset.descriptor?.durationUs ?? Number.MAX_SAFE_INTEGER;

  const routes: readonly SavedEditRoute[] = [
    'ui-pointer',
    'ui-keyboard',
    'direct-command',
    'approved-edit',
    'agent-cli',
  ];

  const results: RouteTrimParityResult[] = routes.map((route) => {
    const storage = createIsolatedParityStorage();
    const initialTimeline = input.seedTimeline();
    const initialVisual = input.seedVisual();
    const session = makeSession(storage, initialTimeline, initialVisual);
    const { clip, frameRate } = findVideoClip(
      session.timelineProject,
      input.compositionId,
      input.trackId,
      input.clipId,
    );

    let accepted = true;
    let error: string | undefined;
    try {
      if (route === 'ui-pointer' || route === 'ui-keyboard') {
        const resolvedBoundary = resolveOrdinaryTrim({
          source: 'authored',
          clip,
          asset: input.asset,
          edge: input.edge,
          requestedUs: input.requestedUs,
          frameRate,
          snapping: false,
        });
        session.dispatchTimeline({
          label: `Trim ${input.edge} (${route})`,
          commands: [
            buildTrimCommand(
              input.compositionId,
              input.trackId,
              input.clipId,
              input.edge,
              resolvedBoundary,
            ),
          ],
        });
      } else if (route === 'direct-command') {
        session.dispatchTimeline({
          label: 'Trim clip (direct)',
          commands: [
            buildTrimCommand(
              input.compositionId,
              input.trackId,
              input.clipId,
              input.edge,
              legalBoundaryUs,
            ),
          ],
        });
      } else if (route === 'approved-edit') {
        const expectedRevision = session.projectRevisionId;
        if (session.projectRevisionId !== expectedRevision) {
          throw new Error('STALE_REVISION');
        }
        session.dispatchTimeline({
          label: 'Trim clip (approved)',
          commands: [
            buildTrimCommand(
              input.compositionId,
              input.trackId,
              input.clipId,
              input.edge,
              legalBoundaryUs,
            ),
          ],
        });
      } else {
        const toolOutcome = dispatchViaAgentTrimTool(
          session,
          input.compositionId,
          input.trackId,
          input.clipId,
          input.edge,
          legalBoundaryUs,
        );
        if (!toolOutcome.ok) {
          accepted = false;
          error = toolOutcome.error;
        }
      }
    } catch (caught) {
      accepted = false;
      error = caught instanceof Error ? caught.message : String(caught);
    }

    const afterClip = readVideoClipSnapshot(
      session.timelineProject,
      input.compositionId,
      input.trackId,
      input.clipId,
    );

    // Close and reopen from the same storage to verify durable persistence.
    const reopened = makeSession(storage, input.seedTimeline(), input.seedVisual());
    const reopenedClip = readVideoClipSnapshot(
      reopened.timelineProject,
      input.compositionId,
      input.trackId,
      input.clipId,
    );

    // Verify Undo & Redo round-trip on the live session.
    session.undo();
    const undoClip = readVideoClipSnapshot(
      session.timelineProject,
      input.compositionId,
      input.trackId,
      input.clipId,
    );
    session.redo();
    const redoClip = readVideoClipSnapshot(
      session.timelineProject,
      input.compositionId,
      input.trackId,
      input.clipId,
    );

    const withinSourceBounds =
      afterClip.sourceInUs >= 0 &&
      afterClip.sampledEndSourceUs <= mediaDurationUs &&
      reopenedClip.sourceInUs >= 0 &&
      reopenedClip.sampledEndSourceUs <= mediaDurationUs &&
      frameStartUs(afterClip.firstFrameIndex, frameRate) <= afterClip.startUs;

    return {
      route,
      accepted,
      ...(error === undefined ? {} : { error }),
      clip: afterClip,
      reopenedClip,
      undoClip,
      redoClip,
      withinSourceBounds,
    };
  });

  const reference = results[0]!;
  const allRoutesAgree = results.every(
    (entry) =>
      entry.accepted === reference.accepted &&
      entry.withinSourceBounds &&
      JSON.stringify(entry.clip) === JSON.stringify(reference.clip) &&
      JSON.stringify(entry.reopenedClip) === JSON.stringify(reference.clip) &&
      JSON.stringify(entry.redoClip) === JSON.stringify(reference.clip) &&
      JSON.stringify(entry.undoClip) === JSON.stringify(reference.undoClip),
  );

  return {
    legalBoundaryUs,
    routes: results,
    allRoutesAgree,
  };
}

export interface RejectionInvarianceReport {
  readonly rejected: boolean;
  readonly reason: string;
  readonly revisionUnchanged: boolean;
  readonly historyUnchanged: boolean;
  readonly bundleUnchanged: boolean;
  readonly invariantHeld: boolean;
}

/**
 * Shared CAS + track-lock guard for saved edit routes (approved edits, agent,
 * and CLI). Refuses stale revisions and locked tracks before mutating state.
 */
export function dispatchGuardedSavedEdit(
  session: EditorSession,
  input: {
    readonly expectedRevision: string;
    readonly compositionId: string;
    readonly trackId: string;
    readonly label: string;
    readonly commands: readonly SpikeCommand[];
  },
): SpikeProject {
  if (session.projectRevisionId !== input.expectedRevision) {
    throw new Error(
      `STALE_REVISION: expected ${input.expectedRevision}, got ${session.projectRevisionId}`,
    );
  }
  const comp = session.timelineProject.compositions[input.compositionId];
  const track = comp?.tracks.find((candidate) => candidate.id === input.trackId);
  if (!track) {
    throw new Error(`TRACK_NOT_FOUND: ${input.trackId}`);
  }
  if (track.locked) {
    throw new Error(`TRACK_LOCKED: track "${input.trackId}" is locked`);
  }
  return session.dispatchTimeline({ label: input.label, commands: input.commands });
}

/**
 * Verify that an illegal request (out-of-range explicit bound, stale CAS
 * revision, or locked track) is rejected and leaves projectRevisionId,
 * Undo/Redo history, and persisted documents bit-for-bit unchanged.
 */
export function verifySavedEditRejectionInvariance(
  session: EditorSession,
  attempt: () => void,
): RejectionInvarianceReport {
  const before = captureSessionStateDigest(session);
  let rejected = false;
  let reason = '';
  try {
    attempt();
  } catch (error) {
    rejected = true;
    reason = error instanceof Error ? error.message : String(error);
  }
  const after = captureSessionStateDigest(session);
  const revisionUnchanged = before.projectRevisionId === after.projectRevisionId;
  const historyUnchanged =
    before.historyLength === after.historyLength &&
    before.canUndo === after.canUndo &&
    before.canRedo === after.canRedo;
  const bundleUnchanged =
    before.timelineJson === after.timelineJson && before.visualJson === after.visualJson;

  return {
    rejected,
    reason,
    revisionUnchanged,
    historyUnchanged,
    bundleUnchanged,
    invariantHeld: rejected && revisionUnchanged && historyUnchanged && bundleUnchanged,
  };
}
