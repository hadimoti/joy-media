import { repointClipsTransaction, type CommandTransaction } from '@joy-media/commands';
import type { AssetRecordV1, SpikeProject, VideoClip } from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { describe, expect, it, vi } from 'vitest';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import { readVideoMaskSourceMap, writeVideoMaskSource } from './masking.js';

const asset: AssetRecordV1 = {
  id: 'media',
  kind: 'video',
  displayName: 'Media',
  sha256: 'a'.repeat(64),
  bytes: 42,
  descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000, width: 1920, height: 1080 },
};
const target = { compositionId: 'root', trackId: 'track-0', clipId: 'clip' };
const maskDurationUs = 3_000_000;
const mask: AssetRecordV1 = {
  id: 'short-mask',
  kind: 'video',
  displayName: 'Mask result',
  sha256: 'b'.repeat(64),
  bytes: 11,
  descriptor: { mimeType: 'video/webm', durationUs: maskDurationUs },
};
const sourceError = expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' });

function clipWithDuration(durationUs: number): VideoClip {
  return makeVideoClip('clip', 0, durationUs, { assetId: asset.id, sourceInUs: 0 });
}

function withDuration(durationUs: number): AssetRecordV1 {
  return { ...asset, descriptor: { ...asset.descriptor!, durationUs } };
}

function fixture(clip: VideoClip, media = asset, timeline?: SpikeProject) {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
    removeItem: vi.fn((key: string) => values.delete(key)),
  };
  const initial = timeline ?? withClips(emptySpikeProject(), target.trackId, [clip]);
  const document = {
    ...INITIAL_EDITOR_PROJECT,
    assets: { ...INITIAL_EDITOR_PROJECT.assets, [media.id]: media },
  };
  const open = () => new EditorSession(storage, initial, document);
  const session = open();
  const snapshot = () => ({
    revision: session.projectRevisionId,
    timeline: session.timelineProject,
    document: session.visualProject,
    history: session.historyEntries,
    historyCursor: session.historyCursorSequence,
    redo: session.canRedo,
    storage: [...values],
  });
  const expectAtomicRejection = (operation: () => void) => {
    const before = snapshot();
    storage.setItem.mockClear();
    storage.removeItem.mockClear();
    expect(operation).toThrow(sourceError);
    expect(snapshot()).toStrictEqual(before);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
  };
  return { session, open, expectAtomicRejection };
}

describe('saved transition source handles', () => {
  it('refuses a transition-only overrun atomically while allowing the exact last sample', () => {
    const incoming: VideoClip = {
      ...clipWithDuration(1_000_000),
      startUs: 2_000_000,
      reversed: true,
      sourceInUs: 4_499_999,
    };
    const left = makeVideoClip('left', 0, 2_000_000, { assetId: asset.id, sourceInUs: 0 });
    const timeline = withClips(emptySpikeProject(), target.trackId, [left, incoming]);
    const { session, expectAtomicRejection } = fixture(incoming, asset, timeline);
    const withHandle = (durationUs: number) => ({
      ...session.visualProject,
      transitions: [
        {
          id: 'fade',
          type: 'dissolve',
          trackId: target.trackId,
          leftClipId: left.id,
          rightClipId: incoming.id,
          durationUs,
        },
      ],
    });
    expectAtomicRejection(() => session.replaceVisualProject(withHandle(500_001)));
    session.replaceVisualProject(withHandle(500_000));
    expect(session.visualProject.transitions?.[0]?.durationUs).toBe(500_000);
    expectAtomicRejection(() =>
      session.dispatchCompound('Longer dissolve', { document: withHandle(500_001) }),
    );
  });
});

function trimEnd(newEndUs: number): CommandTransaction {
  return {
    label: 'Trim media',
    commands: [{ type: 'timeline.trimClipEnd', payload: { ...target, newEndUs } }],
  };
}

function holdAt(sourceTimeUs: number, clipId = target.clipId): CommandTransaction {
  return {
    label: 'Hold source sample',
    commands: [
      {
        type: 'timeline.setTimeRemap',
        payload: {
          ...target,
          clipId,
          timeRemap: {
            version: 2,
            direction: 'forward',
            keyframes: [{ timeUs: 0, sourceTimeUs, interpolation: 'hold' }],
          },
        },
      },
    ],
  };
}

function withMaskRecord(session: EditorSession) {
  return {
    ...session.visualProject,
    assets: { ...session.visualProject.assets, [mask.id]: mask },
  };
}

describe('paired effective video mask coverage', () => {
  it('refuses different original bytes under the same ID while a mask result remains linked', () => {
    const { session, expectAtomicRejection } = fixture(clipWithDuration(maskDurationUs));
    const doc = writeVideoMaskSource(withMaskRecord(session), target.clipId, mask.id);
    session.replaceVisualProject(doc);
    expectAtomicRejection(() =>
      session.replaceVisualProject({
        ...doc,
        assets: { ...doc.assets, [asset.id]: { ...asset, sha256: 'c'.repeat(64) } },
      }),
    );
  });

  it('rejects a raw source swap that silently retains a result from the old video', () => {
    const { session, expectAtomicRejection } = fixture(clipWithDuration(maskDurationUs));
    const replacement = { ...asset, id: 'new-video', sha256: 'c'.repeat(64) };
    const doc = withMaskRecord(session);
    session.replaceVisualProject(
      writeVideoMaskSource(
        {
          ...doc,
          assets: { ...doc.assets, [replacement.id]: replacement },
        },
        target.clipId,
        mask.id,
      ),
    );
    const swap = repointClipsTransaction(session.timelineProject, asset.id, replacement.id, 'Swap');
    expectAtomicRejection(() => session.dispatchTimeline(swap));
  });

  it.each([maskDurationUs - 1, maskDurationUs])(
    'checks a remap that holds at source time %i us',
    (sourceTimeUs) => {
      const { session, open, expectAtomicRejection } = fixture(clipWithDuration(maskDurationUs));
      session.replaceVisualProject(
        writeVideoMaskSource(withMaskRecord(session), target.clipId, mask.id),
      );
      const original = session.timelineProject;
      if (sourceTimeUs === maskDurationUs) {
        expectAtomicRejection(() => session.dispatchTimeline(holdAt(sourceTimeUs)));
        return;
      }

      session.dispatchTimeline(holdAt(sourceTimeUs));
      const saved = session.timelineProject;
      expect(open().timelineProject).toEqual(saved);
      expect(open().visualProject.assets[mask.id]).toEqual(mask);
      session.undo();
      expect(session.timelineProject).toEqual(original);
      session.redo();
      expect(session.timelineProject).toEqual(saved);
    },
  );

  it.each(['replaceVisualProject', 'synchronizeVisualProject'] as const)(
    'checks map-only attachment through %s even with the same asset map',
    (method) => {
      const { session, expectAtomicRejection } = fixture(clipWithDuration(4_000_000));
      session.replaceVisualProject(withMaskRecord(session));
      const attach = () => writeVideoMaskSource(session.visualProject, target.clipId, mask.id);
      expect(attach().assets).toBe(session.visualProject.assets);
      expectAtomicRejection(() => session[method](attach()));

      session.dispatchTimeline(trimEnd(maskDurationUs));
      session[method](attach());
      expect(readVideoMaskSourceMap(session.visualProject)[target.clipId]).toBe(mask.id);
    },
  );

  it('checks a mask attached by the same compound that introduces a remap', () => {
    const { session, expectAtomicRejection } = fixture(clipWithDuration(maskDurationUs));
    const document = writeVideoMaskSource(withMaskRecord(session), target.clipId, mask.id);
    expectAtomicRejection(() =>
      session.dispatchCompound('Attach mask and retime', {
        timeline: holdAt(4_000_000),
        document,
      }),
    );
    session.dispatchCompound('Attach mask and hold its last sample', {
      timeline: holdAt(maskDurationUs - 1),
      document,
    });
    expect(readVideoMaskSourceMap(session.visualProject)[target.clipId]).toBe(mask.id);
  });

  it('rejects a metadata-only mask shrink after a valid attachment', () => {
    const { session, expectAtomicRejection } = fixture(clipWithDuration(maskDurationUs));
    session.replaceVisualProject(
      writeVideoMaskSource(withMaskRecord(session), target.clipId, mask.id),
    );
    expectAtomicRejection(() =>
      session.replaceVisualProject({
        ...session.visualProject,
        assets: {
          ...session.visualProject.assets,
          [mask.id]: {
            ...mask,
            descriptor: { ...mask.descriptor!, durationUs: maskDurationUs - 1 },
          },
        },
      }),
    );
  });

  it('does not impose a masked clip’s bound on another clip using the same original', () => {
    const clip = clipWithDuration(maskDurationUs);
    const timeline = withClips(emptySpikeProject(), target.trackId, [
      clip,
      { ...clip, id: 'unmasked-sibling', startUs: maskDurationUs },
    ]);
    const { session } = fixture(clip, asset, timeline);
    session.replaceVisualProject(
      writeVideoMaskSource(withMaskRecord(session), target.clipId, mask.id),
    );
    expect(() => session.dispatchTimeline(holdAt(4_000_000, 'unmasked-sibling'))).not.toThrow();
  });
});

function split(atUs: number): CommandTransaction {
  return {
    label: 'Split media',
    commands: [{ type: 'timeline.splitClip', payload: { ...target, atUs, newClipId: 'right' } }],
  };
}

describe('paired editor source coverage', () => {
  it('allows a source-neutral split of an old overrun with exact Undo and Redo', () => {
    const clip = clipWithDuration(6_000_000);
    const { session, open } = fixture(clip);
    const before = session.timelineProject;
    const after = session.dispatchTimeline(split(3_000_000));
    expect(after.compositions.root!.tracks[0]!.clips).toEqual([
      { ...clip, durationUs: 3_000_000 },
      { ...clip, id: 'right', startUs: 3_000_000, durationUs: 3_000_000, sourceInUs: 3_000_000 },
    ]);
    expect(session.historyEntries.at(-1)?.label).toBe('Split media');
    session.undo();
    expect(session.timelineProject).toEqual(before);
    session.redo();
    expect(open().timelineProject).toEqual(after);
  });

  it('still rejects a fractional split that adds a sample beyond the old overrun', () => {
    const clip = { ...clipWithDuration(23), playbackRate: 0.5 };
    const { session, expectAtomicRejection } = fixture(clip, withDuration(11));
    expectAtomicRejection(() => session.dispatchTimeline(split(1)));
  });
  it.each(['missing-record', 'folder-different-file-no-duration'] as const)(
    'refuses a timed repoint with no proven coverage (%s)',
    (route) => {
      const clip = clipWithDuration(4_000_000);
      const { session, expectAtomicRejection } = fixture(clip);
      session.dispatchTimeline(trimEnd(3_000_000));
      session.undo();
      expect(session.canRedo).toBe(true);
      const newId = 'different-file';
      const transaction = repointClipsTransaction(
        session.timelineProject,
        asset.id,
        newId,
        'Relink',
      );
      const replacement: AssetRecordV1 = {
        id: newId,
        kind: 'video',
        displayName: 'Different file',
        sha256: 'b'.repeat(64),
        bytes: 3,
        descriptor: { mimeType: 'video/mp4' },
      };
      expectAtomicRejection(() => {
        if (route === 'missing-record') {
          session.dispatchTimeline(transaction);
          return;
        }
        session.dispatchCompound(transaction.label, {
          timeline: transaction,
          document: {
            ...session.visualProject,
            assets: { ...session.visualProject.assets, [newId]: replacement },
          },
        });
      });
    },
  );

  it('refuses a remap that adds unproved samples when a same-source duration is unknown', () => {
    const { descriptor, ...identity } = asset;
    const { session, expectAtomicRejection } = fixture(clipWithDuration(4_000_000), {
      ...identity,
      descriptor: { mimeType: descriptor!.mimeType },
    });
    expectAtomicRejection(() =>
      session.dispatchTimeline({
        label: 'Remap to unverified sample',
        commands: [
          {
            type: 'timeline.setTimeRemap',
            payload: {
              ...target,
              timeRemap: {
                version: 2,
                direction: 'forward',
                keyframes: [{ timeUs: 0, sourceTimeUs: 7_000_000, interpolation: 'hold' }],
              },
            },
          },
        ],
      }),
    );
  });
  it.each(['replaceVisualProject', 'synchronizeVisualProject'] as const)(
    'refuses a metadata shrink that worsens an old overrun through %s',
    (method) => {
      const { session, expectAtomicRejection } = fixture(clipWithDuration(6_000_000));
      expectAtomicRejection(() =>
        session[method]({
          ...session.visualProject,
          assets: { ...session.visualProject.assets, [asset.id]: withDuration(4_000_000) },
        }),
      );
    },
  );

  it('allows a paired descriptor shrink and corrective trim that do not worsen old coverage', () => {
    const { session, open } = fixture(clipWithDuration(6_000_000));
    const original = session.timelineProject;
    const oldVisual = session.visualProject;
    const trim = trimEnd(5_000_000);
    session.dispatchCompound(trim.label, {
      timeline: trim,
      document: {
        ...oldVisual,
        assets: { ...oldVisual.assets, [asset.id]: withDuration(4_000_000) },
      },
    });
    expect(session.timelineProject.compositions.root!.tracks[0]!.clips[0]!.durationUs).toBe(
      5_000_000,
    );
    expect(open().visualProject.assets[asset.id]?.descriptor?.durationUs).toBe(4_000_000);
    const changed = session.timelineProject;
    session.undo();
    expect(session.timelineProject).toEqual(original);
    expect(session.visualProject).toEqual(oldVisual);
    session.redo();
    expect(session.timelineProject).toEqual(changed);
  });
});
