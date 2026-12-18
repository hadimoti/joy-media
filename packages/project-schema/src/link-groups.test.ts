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

  it('validates identityVersion and memberIdentities bindings when present', () => {
    const valid: SpikeProject = {
      ...project,
      linkGroups: [
        {
          id: 'g1',
          compositionId: 'root',
          clipIds: ['a', 'b'],
          identityVersion: 1,
          memberIdentities: [
            { clipId: 'a', identity: 'id-a' },
            { clipId: 'b', identity: 'id-b' },
          ],
        },
      ],
    };
    expect(validateSpikeProject(valid)).toEqual([]);

    const malformed: unknown[] = [
      { id: 'g', compositionId: 'root', clipIds: ['a', 'b'], identityVersion: 1 },
      {
        id: 'g',
        compositionId: 'root',
        clipIds: ['a', 'b'],
        memberIdentities: [
          { clipId: 'a', identity: 'id-a' },
          { clipId: 'b', identity: 'id-b' },
        ],
      },
      {
        id: 'g',
        compositionId: 'root',
        clipIds: ['a', 'b'],
        identityVersion: 2,
        memberIdentities: [
          { clipId: 'a', identity: 'id-a' },
          { clipId: 'b', identity: 'id-b' },
        ],
      },
      {
        id: 'g',
        compositionId: 'root',
        clipIds: ['a', 'b'],
        identityVersion: 1,
        memberIdentities: [
          { clipId: 'a', identity: 'same' },
          { clipId: 'b', identity: 'same' },
        ],
      },
      {
        id: 'g',
        compositionId: 'root',
        clipIds: ['a', 'b'],
        identityVersion: 1,
        memberIdentities: [
          { clipId: 'a', identity: 'id-a' },
          { clipId: 'c', identity: 'id-c' },
        ],
      },
    ];
    for (const group of malformed) {
      expect(validateSpikeProject({ ...project, linkGroups: [group] } as SpikeProject)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'PROJECT_SCHEMA_BAD_LINK_GROUP' }),
        ]),
      );
    }

    const crossGroupConflict: SpikeProject = {
      ...project,
      linkGroups: [
        {
          id: 'g1',
          compositionId: 'root',
          clipIds: ['a', 'b'],
          identityVersion: 1,
          memberIdentities: [
            { clipId: 'a', identity: 'shared-token' },
            { clipId: 'b', identity: 'id-b' },
          ],
        },
        {
          id: 'g2',
          compositionId: 'root',
          clipIds: ['c', 'd'],
          identityVersion: 1,
          memberIdentities: [
            { clipId: 'c', identity: 'shared-token' },
            { clipId: 'd', identity: 'id-d' },
          ],
        },
      ],
    };
    expect(validateSpikeProject(crossGroupConflict).map((d) => d.code)).toContain(
      'PROJECT_SCHEMA_LINK_MEMBER_CONFLICT',
    );
  });
});
