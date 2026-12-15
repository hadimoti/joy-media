import type { CommandTransaction } from '@joy-media/commands';
import type { VideoClip } from '@joy-media/project-schema';
import type { EditorSession } from './editor-session.js';
import type { ProjectMediaResolver } from './project-media-resolver.js';

/** Prepare and verify against one saved owner, then commit only while it remains current. */
export async function replaceSavedCurveSource(options: {
  session: EditorSession;
  projectId: string;
  trackId: string;
  clip: VideoClip;
  assetId: string;
  signal: AbortSignal;
  isCurrent: () => boolean;
  readRevision: () => string | undefined;
  matchesSavedDraft: (revision: string) => Promise<boolean>;
  owner: () => { session: EditorSession; projectId: string };
  instancePath: () => readonly string[];
  trackLocked: (trackId: string) => boolean;
  forkResolver: (
    visual: EditorSession['visualProject'],
    revision: string,
  ) => Pick<
    ProjectMediaResolver,
    'loadExportOriginalBlob' | 'assertExportOriginalsCurrent' | 'clear'
  >;
  dispatch: (transaction: CommandTransaction) => void;
}) {
  const { session, projectId, trackId, clip, assetId, signal } = options;
  const visual = session.visualProject;
  const timeline = session.timelineProject;
  const revision = options.readRevision();
  const history = session.historyCursorSequence;
  if (!revision)
    throw new Error('Save the project in its folder before replacing a speed curve source.');
  const assertCurrent = () => {
    signal.throwIfAborted();
    const owner = options.owner();
    if (
      !options.isCurrent() ||
      owner.session !== session ||
      owner.projectId !== projectId ||
      options.readRevision() !== revision ||
      history !== session.historyCursorSequence ||
      visual !== session.visualProject ||
      timeline !== session.timelineProject ||
      options.instancePath().length !== 0 ||
      options.trackLocked(trackId) ||
      timeline.linkGroups?.some(
        (group) =>
          group.compositionId === timeline.rootCompositionId && group.clipIds.includes(clip.id),
      )
    )
      throw new Error('The saved project or target clip changed.');
  };
  const resolver = options.forkResolver(visual, revision);
  try {
    assertCurrent();
    const { prepareAuthoredCurveSourceReplacement } = await import('./inspector-speed-curve.js');
    const transaction = prepareAuthoredCurveSourceReplacement(
      visual,
      timeline.rootCompositionId,
      trackId,
      clip,
      assetId,
    );
    if (!(await options.matchesSavedDraft(revision)))
      throw new Error('Wait for the project to finish saving.');
    assertCurrent();
    const [old, replacement] = await Promise.all([
      resolver.loadExportOriginalBlob(clip.assetId, signal),
      resolver.loadExportOriginalBlob(assetId, signal),
    ]);
    assertCurrent();
    const proof = (await import('./speed-source-clocks.js')).assertEquivalentSpeedSourceTiming;
    await proof(
      old,
      replacement,
      clip.speedCurve!,
      signal,
      clip.speedCurve!.placement.source.mediaDurationUs,
    );
    assertCurrent();
    if (!(await options.matchesSavedDraft(revision)))
      throw new Error('The saved project changed before replacement.');
    await resolver.assertExportOriginalsCurrent(signal);
    assertCurrent();
    options.dispatch(transaction);
  } finally {
    resolver.clear();
  }
}
