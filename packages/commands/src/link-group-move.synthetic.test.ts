import { describe, expect, it } from 'vitest';
import { emptySpikeProject, makeVideoClip, SECOND_US, withClips } from '@joy-media/test-fixtures';
import { applyCommand, applyCommandEnvelope, type SpikeCommand } from './commands.js';
import { applyRecordedTransaction, applyTransaction } from './history.js';

const fixture = () => {
  const video = { ...makeVideoClip('video', SECOND_US, SECOND_US), linkIdentity: 'identity-video' };
  const audio = {
    ...makeVideoClip('audio', 2 * SECOND_US, SECOND_US),
    linkIdentity: 'identity-audio',
  };
  const project = withClips(withClips(emptySpikeProject(), 'track-0', [video]), 'track-1', [audio]);
  return {
    ...project,
    linkGroups: [
      {
        id: 'g',
        compositionId: 'root',
        clipIds: ['video', 'audio'],
        identityVersion: 1 as const,
        memberIdentities: [
          { clipId: 'video', identity: 'identity-video' },
          { clipId: 'audio', identity: 'identity-audio' },
        ],
      },
    ],
  };
};

function move(project: ReturnType<typeof fixture>, deltaUs = SECOND_US): SpikeCommand {
  return {
    type: 'timeline.moveLinkedGroup',
    payload: {
      compositionId: 'root',
      expectedGroup: structuredClone(project.linkGroups[0]!),
      deltaUs,
      expectedMembers: project.compositions.root!.tracks.flatMap((track) =>
        track.clips
          .filter((clip) => ['video', 'audio'].includes(clip.id))
          .map((clip) => ({ trackId: track.id, clip: structuredClone(clip) })),
      ),
    },
  };
}

describe('synthetic linked-group authority boundary', () => {
  it('rejects fabricated matching identity assertions in direct, transaction, and history APIs', () => {
    const project = fixture();
    const before = structuredClone(project);
    const command = move(project);
    const error = expect.objectContaining({ code: 'COMMAND_CONFLICT_LINK_AUTHORITY_UNAVAILABLE' });
    expect(() => applyCommand(project, command)).toThrowError(error);
    expect(() => applyTransaction(project, { label: 'Move', commands: [command] })).toThrowError(
      error,
    );
    const record = JSON.parse(JSON.stringify({ commands: [command], inverses: [command] }));
    expect(() => applyRecordedTransaction(project, record, 'undo')).toThrowError(error);
    expect(() => applyRecordedTransaction(project, record, 'redo')).toThrowError(error);
    expect(project).toEqual(before);
  });

  it('rejects copied assertions in a serialized shared envelope', () => {
    const project = fixture();
    const command = move(project);
    const envelope = {
      projectId: project.id,
      expectedRevision: 'revision-1',
      requestId: 'request-1',
      actor: { type: 'human' as const, id: 'synthetic' },
      command,
    };
    expect(() => applyCommandEnvelope(project, JSON.parse(JSON.stringify(envelope)))).toThrowError(
      expect.objectContaining({ code: 'COMMAND_CONFLICT_LINK_AUTHORITY_UNAVAILABLE' }),
    );
  });

  it('does not publish earlier edits in a transaction when the linked move is rejected', () => {
    const project = fixture();
    const before = structuredClone(project);
    expect(() =>
      applyTransaction(project, {
        label: 'Mixed',
        commands: [
          {
            type: 'timeline.renameTrack',
            payload: { compositionId: 'root', trackId: 'track-0', newName: 'changed' },
          },
          move(project),
        ],
      }),
    ).toThrowError(
      expect.objectContaining({ code: 'COMMAND_CONFLICT_LINK_AUTHORITY_UNAVAILABLE' }),
    );
    expect(project).toEqual(before);
  });

  it('does not accept copied tokens on a replacement clip', () => {
    const base = fixture();
    const [video, audio] = base.compositions.root!.tracks.map((track) => track.clips[0]!);
    if (video?.kind !== 'video' || audio?.kind !== 'video')
      throw new Error('Expected synthetic video clips');
    const project = {
      ...withClips(
        withClips(base, 'track-0', [
          { ...video!, assetId: 'shared' },
          makeVideoClip('independent', 8 * SECOND_US, SECOND_US, { assetId: 'shared' }),
        ]),
        'track-1',
        [{ ...audio!, assetId: 'shared' }],
      ),
      linkGroups: base.linkGroups,
    };
    const before = structuredClone(project);
    expect(() => applyCommand(project, move(project, SECOND_US / 2))).toThrowError(
      expect.objectContaining({ code: 'COMMAND_CONFLICT_LINK_AUTHORITY_UNAVAILABLE' }),
    );
    expect(project).toEqual(before);
  });

  it('applies the authority boundary before collision, lock and range checks', () => {
    const base = fixture();
    const collision = withClips(base, 'track-1', [
      base.compositions.root!.tracks[1]!.clips[0]!,
      makeVideoClip('obstacle', 3 * SECOND_US, SECOND_US),
    ]);
    const original = structuredClone(collision);
    expect(() => applyCommand(collision, move(base))).toThrow(/provenance/i);
    expect(collision).toEqual(original);
    for (const index of [0, 1]) {
      const locked = {
        ...base,
        compositions: {
          ...base.compositions,
          root: {
            ...base.compositions.root!,
            tracks: base.compositions.root!.tracks.map((track, i) =>
              i === index ? { ...track, locked: true } : track,
            ),
          },
        },
      };
      expect(() => applyCommand(locked, move(base))).toThrow(/provenance/i);
    }
    expect(() => applyCommand(base, move(base, -2 * SECOND_US))).toThrow(/provenance/i);
  });

  it('rejects untrusted assertions across legacy and changed group states', () => {
    const base = fixture();
    const command = move(base);
    const legacy = {
      ...base,
      linkGroups: [{ id: 'g', compositionId: 'root', clipIds: ['video', 'audio'] }],
    };
    expect(() => applyCommand(legacy, command)).toThrow();
    const missing = withClips(base, 'track-1', []);
    expect(() => applyCommand(missing, command)).toThrow();
    const replaced = withClips(base, 'track-1', [
      { ...base.compositions.root!.tracks[1]!.clips[0]!, linkIdentity: 'replacement' },
    ]);
    expect(() => applyCommand(replaced, command)).toThrow();
    const duplicate = withClips(base, 'track-1', [
      base.compositions.root!.tracks[1]!.clips[0]!,
      { ...base.compositions.root!.tracks[0]!.clips[0]!, startUs: 5 * SECOND_US },
    ]);
    expect(() => applyCommand(duplicate, command)).toThrow();
    const changed = {
      ...base,
      linkGroups: [{ ...base.linkGroups[0]!, clipIds: ['video', 'different'] }],
    };
    expect(() => applyCommand(changed, command)).toThrow();
    const incomplete = {
      ...base,
      linkGroups: [
        { ...base.linkGroups[0]!, memberIdentities: [base.linkGroups[0]!.memberIdentities[0]!] },
      ],
    };
    expect(() => applyCommand(incomplete, move(incomplete))).toThrow(/provenance/i);
    const reusedToken = withClips(base, 'track-0', [
      base.compositions.root!.tracks[0]!.clips[0]!,
      { ...makeVideoClip('other', 8 * SECOND_US, SECOND_US), linkIdentity: 'identity-audio' },
    ]);
    expect(() => applyCommand(reusedToken, command)).toThrow(/provenance/i);
    const legacyCommand = {
      ...command,
      payload: { ...command.payload, expectedGroup: legacy.linkGroups[0] },
    } as SpikeCommand;
    expect(() => applyCommand(legacy, legacyCommand)).toThrow(/provenance/i);
  });

  it('rejects caller-fabricated history even after a member or group changes', () => {
    const project = fixture();
    const command = move(project);
    const record = { commands: [command], inverses: [command] };
    const movedAudio = project.compositions.root!.tracks[1]!.clips[0]!;
    if (movedAudio.kind !== 'video') throw new Error('Expected synthetic video clip');
    const changed = withClips(project, 'track-1', [{ ...movedAudio, assetId: 'replacement' }]);
    expect(() => applyRecordedTransaction(changed, record, 'undo')).toThrow(/provenance/i);
    expect(changed.compositions.root!.tracks[0]!.clips[0]!.startUs).toBe(SECOND_US);
    const blocked = withClips(project, 'track-1', [
      project.compositions.root!.tracks[1]!.clips[0]!,
      makeVideoClip('obstacle', 2 * SECOND_US, SECOND_US),
    ]);
    expect(() => applyRecordedTransaction(blocked, record, 'undo')).toThrow(/provenance/i);
  });
});
