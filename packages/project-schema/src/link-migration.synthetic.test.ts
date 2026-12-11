import { describe, expect, it } from 'vitest';
import { migrateToLatest, migrateV0ToV1 } from './migration.js';
import type { SpikeProject } from './model.js';

describe('synthetic link metadata migration', () => {
  it('preserves stale members and unknown group metadata through every version and JSON', () => {
    const groups = [
      {
        id: 'g',
        compositionId: 'root',
        clipIds: ['missing-a', 'missing-b'],
        note: { preserve: true },
      },
    ];
    const source: SpikeProject = {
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
          durationUs: 1000000,
          tracks: [],
        },
      },
      linkGroups: groups,
    };
    const v1 = migrateV0ToV1(source).project;
    const latest = migrateToLatest(v1);
    expect(JSON.parse(JSON.stringify(latest)).linkGroups).toEqual(source.linkGroups);
    expect(source.linkGroups![0]!.clipIds).toEqual(['missing-a', 'missing-b']);
  });
});
