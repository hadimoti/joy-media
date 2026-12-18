import { describe, expect, it } from 'vitest';
import { emptySpikeProject } from '@joy-media/test-fixtures';
import type { SpikeProject } from '@joy-media/project-schema';
import { applyCommand, type SpikeCommand } from './commands.js';

const root = { compositionId: 'root' } as const;
const target = { ...root, trackId: 'track-0' } as const;
const track = { id: 'extra', kind: 'video', order: 2, enabled: true, clips: [] } as const;

function fixture(): SpikeProject {
  const project = emptySpikeProject({ trackCount: 2 });
  const comp = project.compositions.root!;
  // Establish optional-field absence for exact history checks.
  return {
    ...project,
    compositions: {
      ...project.compositions,
      root: {
        ...comp,
        tracks: comp.tracks.map((t, i) => ({
          id: t.id,
          kind: t.kind,
          order: i,
          enabled: true,
          clips: [],
        })),
      },
    },
  };
}

const base = fixture();
const extra = applyCommand(base, {
  type: 'timeline.addTrack',
  payload: { ...root, track },
}).project;
const cases: {
  command: SpikeCommand;
  before: SpikeProject;
  observe: (project: SpikeProject) => unknown;
  expected: unknown;
}[] = [
  {
    before: base,
    command: {
      type: 'timeline.setCompositionFrameRate',
      payload: { ...root, frameRate: { num: 30000, den: 1001 } },
    },
    observe: (p) => p.compositions.root!.frameRate,
    expected: { num: 30000, den: 1001 },
  },
  {
    before: base,
    command: {
      type: 'timeline.setCompositionDimensions',
      payload: { ...root, width: 1080, height: 1920 },
    },
    observe: (p) => [p.compositions.root!.width, p.compositions.root!.height],
    expected: [1080, 1920],
  },
  {
    before: base,
    command: { type: 'timeline.addTrack', payload: { ...root, track } },
    observe: (p) => p.compositions.root!.tracks,
    expected: [...base.compositions.root!.tracks, track],
  },
  {
    before: extra,
    command: { type: 'timeline.removeTrack', payload: { ...root, trackId: 'extra' } },
    observe: (p) => p.compositions.root!.tracks,
    expected: base.compositions.root!.tracks,
  },
  {
    before: base,
    command: { type: 'timeline.reorderTrack', payload: { ...target, newOrder: 4 } },
    observe: (p) => p.compositions.root!.tracks[0]!.order,
    expected: 4,
  },
  {
    before: base,
    command: {
      type: 'timeline.reorderTracks',
      payload: {
        ...root,
        orders: [
          { trackId: 'track-0', newOrder: 1 },
          { trackId: 'track-1', newOrder: 0 },
        ],
      },
    },
    observe: (p) => p.compositions.root!.tracks.map((t) => [t.id, t.order]),
    expected: [
      ['track-0', 1],
      ['track-1', 0],
    ],
  },
  {
    before: base,
    command: { type: 'timeline.renameTrack', payload: { ...target, newName: '  Opening  ' } },
    observe: (p) => p.compositions.root!.tracks[0]!.name,
    expected: 'Opening',
  },
  {
    before: base,
    command: { type: 'timeline.setTrackFamily', payload: { ...target, family: 'visual' } },
    observe: (p) => p.compositions.root!.tracks[0]!.family,
    expected: 'visual',
  },
  {
    before: base,
    command: { type: 'timeline.setTrackLocked', payload: { ...target, locked: true } },
    observe: (p) => p.compositions.root!.tracks[0]!.locked,
    expected: true,
  },
  {
    before: base,
    command: { type: 'timeline.setTrackMuted', payload: { ...target, muted: true } },
    observe: (p) => p.compositions.root!.tracks[0]!.muted,
    expected: true,
  },
  {
    before: base,
    command: { type: 'timeline.setTrackSolo', payload: { ...target, solo: true } },
    observe: (p) => p.compositions.root!.tracks[0]!.solo,
    expected: true,
  },
  {
    before: base,
    command: { type: 'timeline.setTrackLabelColor', payload: { ...target, labelColor: 'forest' } },
    observe: (p) => p.compositions.root!.tracks[0]!.labelColor,
    expected: 'forest',
  },
  {
    before: base,
    command: { type: 'property.setTrackEnabled', payload: { ...target, enabled: false } },
    observe: (p) => p.compositions.root!.tracks[0]!.enabled,
    expected: false,
  },
];

describe('composition and track document command outcomes', () => {
  for (const { command, before, observe, expected } of cases) {
    it(command.type, () => {
      const snapshot = structuredClone(before);
      const applied = applyCommand(before, command);
      expect(observe(applied.project)).toEqual(expected);
      expect(before).toStrictEqual(snapshot);
      const undone = applyCommand(applied.project, applied.inverse);
      expect(undone.project).toStrictEqual(snapshot);
      expect(applyCommand(undone.project, undone.inverse).project).toStrictEqual(applied.project);
    });
  }
});
