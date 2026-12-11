import { describe, expect, it } from 'vitest';
import { validateSpikeProject, type SpikeProject } from './model.js';

const project: SpikeProject = {
  schemaVersion: 0,
  id: 'synthetic',
  rootCompositionId: 'root',
  compositions: {
    root: {
      id: 'root',
      name: 'Root',
      width: 1920,
      height: 1080,
      frameRate: { num: 30, den: 1 },
      durationUs: 10_000_000,
      tracks: [],
    },
  },
};

describe('timeline link group contract', () => {
  it('accepts legacy projects and explicit composition-scoped groups through JSON', () => {
    expect(validateSpikeProject(project)).toEqual([]);
    const linked: SpikeProject = {
      ...project,
      linkGroups: [{ id: 'group-1', compositionId: 'root', clipIds: ['video', 'audio'] }],
    };
    const restored = JSON.parse(JSON.stringify(linked)) as SpikeProject;
    expect(restored.linkGroups).toEqual(linked.linkGroups);
    expect(validateSpikeProject(restored)).toEqual([]);
  });

  it('rejects malformed groups and ambiguous membership', () => {
    const invalid: unknown[] = [
      null,
      {},
      { id: '', compositionId: 'root', clipIds: ['a', 'b'] },
      { id: 'g', compositionId: ' ', clipIds: ['a', 'b'] },
      { id: 'g', compositionId: 'root', clipIds: ['a'] },
      { id: 'g', compositionId: 'root', clipIds: ['a', ''] },
      { id: 'g', compositionId: 'root', clipIds: ['a', 'a'] },
    ];
    for (const group of invalid) {
      expect(validateSpikeProject({ ...project, linkGroups: [group] } as SpikeProject)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'PROJECT_SCHEMA_BAD_LINK_GROUP' }),
        ]),
      );
    }
    const groups = [
      { id: 'g', compositionId: 'root', clipIds: ['a', 'b'] },
      { id: 'g', compositionId: 'root', clipIds: ['c', 'd'] },
      { id: 'other', compositionId: 'root', clipIds: ['a', 'e'] },
    ];
    expect(validateSpikeProject({ ...project, linkGroups: groups }).map((d) => d.code)).toEqual(
      expect.arrayContaining([
        'PROJECT_SCHEMA_DUPLICATE_LINK_GROUP',
        'PROJECT_SCHEMA_LINK_MEMBER_CONFLICT',
      ]),
    );
    expect(
      validateSpikeProject({ ...project, linkGroups: 'invalid' } as unknown as SpikeProject),
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'PROJECT_SCHEMA_BAD_LINK_GROUPS' })]),
    );
  });

  it('scopes group IDs and membership by composition', () => {
    const groups = [
      { id: 'g', compositionId: 'root', clipIds: ['a', 'b'] },
      { id: 'g', compositionId: 'other', clipIds: ['a', 'b'] },
    ];
    expect(validateSpikeProject({ ...project, linkGroups: groups })).toEqual([]);
  });
});
