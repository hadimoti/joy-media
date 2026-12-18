import { describe, expect, it, vi } from 'vitest';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { editableSpeedPlacement, prepareInspectorCurve } from './inspector-speed-curve.js';
import { replaceSavedCurveSource } from './replace-saved-curve-source.js';
import * as clock from './speed-source-clocks.js';

function fixture() {
  const asset = {
    id: 'source',
    kind: 'video' as const,
    displayName: 'Source',
    sha256: 'a'.repeat(64),
    bytes: 42,
    descriptor: { mimeType: 'video/mp4', durationUs: 4_000_000 },
  };
  const replacement = { ...asset, id: 'replacement', sha256: 'b'.repeat(64) };
  const original = makeVideoClip('clip', 0, 2_000_000, { assetId: asset.id, sourceInUs: 0 });
  const base = editableSpeedPlacement(original, asset)!;
  const transaction = prepareInspectorCurve(
    'root',
    'track-0',
    original,
    asset,
    {
      ...base,
      curve: {
        ...base.curve,
        points: [
          { at: 0, speed: 1, easing: 'smooth' },
          { at: 1, speed: 2, easing: 'linear' },
        ],
      },
    },
    { sourceFrameRate: { num: 30, den: 1 } },
  )!;
  const clip =
    transaction.commands[0]!.type === 'timeline.retimeClip'
      ? transaction.commands[0]!.payload.after
      : undefined;
  if (!clip) throw new Error('Expected curve');
  const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [clip]);
  const visual = { ...INITIAL_EDITOR_PROJECT, assets: { source: asset, replacement } };
  const data = new Map<string, string>();
  const session = new EditorSession(
    {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => void data.set(k, v),
      removeItem: (k) => void data.delete(k),
    },
    timeline,
    visual,
  );
  return { session, clip, asset };
}

describe('saved curve replacement orchestration', () => {
  it.each(['saved-draft', 'original-verification'] as const)(
    'does not dispatch and clears the resolver when %s fails after proof',
    async (failure) => {
      const { session, clip } = fixture();
      const proof = vi.spyOn(clock, 'assertEquivalentSpeedSourceTiming').mockResolvedValue();
      const saved = vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(failure !== 'saved-draft');
      const resolver = {
        loadExportOriginalBlob: vi.fn(async () => new Blob(['media'])),
        assertExportOriginalsCurrent: vi.fn(async () => {
          if (failure === 'original-verification') throw new Error('Original changed');
        }),
        clear: vi.fn(),
      };
      const dispatch = vi.fn();
      const before = session.timelineProject;
      await expect(
        replaceSavedCurveSource({
          session,
          projectId: 'project',
          trackId: 'track-0',
          clip,
          assetId: 'replacement',
          signal: new AbortController().signal,
          isCurrent: () => true,
          readRevision: () => 'saved',
          matchesSavedDraft: saved,
          owner: () => ({ session, projectId: 'project' }),
          instancePath: () => [],
          trackLocked: () => false,
          forkResolver: () => resolver,
          dispatch,
        }),
      ).rejects.toThrow();
      expect(saved).toHaveBeenCalledTimes(2);
      expect(dispatch).not.toHaveBeenCalled();
      expect(session.timelineProject).toBe(before);
      expect(resolver.clear).toHaveBeenCalledOnce();
      proof.mockRestore();
    },
  );
  it('rejects a stale owner before loading originals and clears the resolver', async () => {
    const { session, clip } = fixture();
    let current = true;
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const resolver = {
      loadExportOriginalBlob: vi.fn(async () => new Blob(['media'])),
      assertExportOriginalsCurrent: vi.fn(async () => {}),
      clear: vi.fn(),
    };
    const dispatch = vi.fn();
    const task = replaceSavedCurveSource({
      session,
      projectId: 'project',
      trackId: 'track-0',
      clip,
      assetId: 'replacement',
      signal: new AbortController().signal,
      isCurrent: () => current,
      readRevision: () => 'saved',
      matchesSavedDraft: async () => {
        started();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return true;
      },
      owner: () => ({ session, projectId: 'project' }),
      instancePath: () => [],
      trackLocked: () => false,
      forkResolver: () => resolver,
      dispatch,
    });
    await entered;
    current = false;
    release();
    await expect(task).rejects.toThrow(/changed/);
    expect(resolver.loadExportOriginalBlob).not.toHaveBeenCalled();
    expect(resolver.clear).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('refuses replacement when only the curve shape changes during proof', async () => {
    const { session, clip, asset } = fixture();
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const proof = vi
      .spyOn(clock, 'assertEquivalentSpeedSourceTiming')
      .mockImplementation(async () => {
        started();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      });
    const resolver = {
      loadExportOriginalBlob: vi.fn(async () => new Blob(['media'])),
      assertExportOriginalsCurrent: vi.fn(async () => {}),
      clear: vi.fn(),
    };
    const dispatch = vi.fn((tx) => session.dispatchTimeline(tx));
    const controller = new AbortController();
    const task = replaceSavedCurveSource({
      session,
      projectId: 'project',
      trackId: 'track-0',
      clip,
      assetId: 'replacement',
      signal: controller.signal,
      isCurrent: () => true,
      readRevision: () => 'saved',
      matchesSavedDraft: async () => true,
      owner: () => ({ session, projectId: 'project' }),
      instancePath: () => [],
      trackLocked: () => false,
      forkResolver: () => resolver,
      dispatch,
    });
    try {
      await Promise.race([
        entered,
        task.then(() => {
          throw new Error('Replacement completed before the proof gate');
        }),
      ]);
      const placement = clip.speedCurve!.placement;
      const edit = prepareInspectorCurve(
        'root',
        'track-0',
        clip,
        asset,
        {
          ...placement,
          curve: {
            ...placement.curve,
            points: [
              { at: 0, speed: 2, easing: 'smooth' },
              { at: 1, speed: 1, easing: 'linear' },
            ],
          },
        },
        { sourceFrameRate: { num: 30, den: 1 } },
      )!;
      expect(edit.commands[0]!.type).toBe('timeline.retimeClip');
      session.dispatchTimeline(edit);
      const edited = session.timelineProject;
      const editedClip = edited.compositions.root!.tracks[0]!.clips[0]!;
      if (editedClip.kind !== 'video' || !editedClip.speedCurve)
        throw new Error('Expected edited video curve');
      expect(editedClip.speedCurve.placement.curve).not.toEqual(placement.curve);
      expect(editedClip.assetId).toBe(clip.assetId);
      expect(editedClip.durationUs).toBe(clip.durationUs);
      expect(editedClip.speedCurve.placement.source).toEqual(placement.source);
      const history = session.historyEntries;
      release();
      await expect(task).rejects.toThrow(/changed/);
      expect(dispatch).not.toHaveBeenCalled();
      expect(session.timelineProject).toBe(edited);
      expect(session.historyEntries).toEqual(history);
      expect(resolver.clear).toHaveBeenCalledOnce();
    } finally {
      release?.();
      controller.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          task.catch(() => {}),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Replacement cleanup timed out')), 1000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
        proof.mockRestore();
      }
    }
  });
  it.each(['valid', 'closed', 'selection', 'lock', 'revision', 'mapping', 'generation'] as const)(
    'checks %s after the real proof boundary and disposes its resolver',
    async (change) => {
      const { session, clip } = fixture();
      const before = session.timelineProject,
        history = session.historyEntries;
      const controller = new AbortController();
      let current = true,
        locked = false,
        revision = 'saved',
        ownerSession = session;
      let release!: () => void, started!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const proof = vi
        .spyOn(clock, 'assertEquivalentSpeedSourceTiming')
        .mockImplementation(async () => {
          started();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        });
      const resolver = {
        loadExportOriginalBlob: vi.fn(async () => new Blob(['media'])),
        assertExportOriginalsCurrent: vi.fn(async () => {}),
        clear: vi.fn(),
      };
      const dispatch = vi.fn((tx) => session.dispatchTimeline(tx));
      const saved = vi.fn(async () => true);
      const task = replaceSavedCurveSource({
        session,
        projectId: 'project',
        trackId: 'track-0',
        clip,
        assetId: 'replacement',
        signal: controller.signal,
        isCurrent: () => current,
        readRevision: () => revision,
        matchesSavedDraft: saved,
        owner: () => ({ session: ownerSession, projectId: 'project' }),
        instancePath: () => [],
        trackLocked: () => locked,
        forkResolver: () => resolver,
        dispatch,
      });
      await entered;
      if (change === 'closed')
        ownerSession = new EditorSession(
          { getItem: () => null, setItem: () => {} },
          emptySpikeProject(),
          INITIAL_EDITOR_PROJECT,
        );
      if (change === 'selection') current = false;
      if (change === 'lock') locked = true;
      if (change === 'revision') revision = 'new';
      if (change === 'mapping')
        session.dispatchTimeline({
          label: 'Trim the mapped clip',
          commands: [
            {
              type: 'timeline.trimClipEnd',
              payload: {
                compositionId: 'root',
                trackId: 'track-0',
                clipId: clip.id,
                newEndUs: 1_000_000,
              },
            },
          ],
        });
      if (change === 'generation') controller.abort();
      const savedCalls = saved.mock.calls.length;
      release();
      if (change === 'valid') {
        await task;
        expect(dispatch).toHaveBeenCalledOnce();
      } else {
        await expect(task).rejects.toThrow();
        expect(dispatch).not.toHaveBeenCalled();
        expect(saved).toHaveBeenCalledTimes(savedCalls);
      }
      expect(resolver.clear).toHaveBeenCalledOnce();
      proof.mockRestore();
      if (change !== 'valid' && change !== 'mapping') {
        expect(session.timelineProject).toBe(before);
        expect(session.historyEntries).toEqual(history);
      }
    },
  );
});
