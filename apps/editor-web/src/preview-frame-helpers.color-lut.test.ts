import { describe, expect, it } from 'vitest';
import {
  canonicalBindingKey,
  colorPropertyBinding,
  createEmptyEditorProject,
  createIdentityColorGrade,
  type JoyProjectV1,
  type VideoClip,
} from '@joy-media/project-schema';
import { colorGradeForClipAtTime, renderFrameOptions } from './preview-frame-helpers.js';

const clip: VideoClip = {
  id: 'picture',
  kind: 'video',
  assetId: 'source',
  startUs: 2_000_000,
  durationUs: 3_000_000,
  sourceInUs: 0,
};
function fixture(scope: 'clip' | 'output', next: string, available = false) {
  const created = createEmptyEditorProject({
    projectId: 'lut-hold-frame',
    title: 'LUT hold frame',
    now: '2026-11-28T00:00:00.000Z',
    width: 320,
    height: 180,
    fps: 30,
    durationUs: 5_000_000,
  });
  const grade = {
    ...createIdentityColorGrade(),
    lut: { builtIn: 'clean-contrast' as const, intensity: 0.4 },
  };
  const binding = colorPropertyBinding(
    scope,
    'lut.reference',
    scope === 'clip' ? clip.id : undefined,
  );
  const project: JoyProjectV1 = {
    ...created.visual,
    ...(scope === 'output' ? { colorGrade: grade } : { clipColorGrades: { [clip.id]: grade } }),
    ...(available
      ? {
          assets: {
            cube: {
              id: 'cube',
              kind: 'lut',
              displayName: 'Verified metadata.cube',
              sha256: 'a'.repeat(64),
            },
          },
        }
      : {}),
    propertyAnimations: {
      [canonicalBindingKey(binding)]: {
        binding,
        value: {
          kind: 'string',
          keys: [
            { timeUs: 0, value: 'builtin:warm-cinema' },
            { timeUs: 1_000_000, value: next },
          ],
        },
      },
    },
  };
  return { project, timeline: created.timeline };
}
function at(scope: 'clip' | 'output', value: ReturnType<typeof fixture>, localTimeUs: number) {
  return scope === 'clip'
    ? colorGradeForClipAtTime(value.project, clip, clip.startUs + localTimeUs)
    : renderFrameOptions(value.project, value.timeline, localTimeUs).colorGrade;
}

describe.each(['clip', 'output'] as const)(
  'actual preview/export %s LUT hold evaluation',
  (scope) => {
    it('selects available built-ins at the correct hold boundary and retains intensity', () => {
      const value = fixture(scope, 'builtin:monochrome'),
        before = structuredClone(value.project);
      expect(at(scope, value, 999_999)).toMatchObject({
        lut: { builtIn: 'warm-cinema', intensity: 0.4 },
      });
      expect(at(scope, value, 1_000_000)).toMatchObject({
        lut: { builtIn: 'monochrome', intensity: 0.4 },
      });
      expect(at(scope, value, 1_500_000)).toMatchObject({
        lut: { builtIn: 'monochrome', intensity: 0.4 },
      });
      expect(value.project).toEqual(before);
    });
    it.each(['', 'invalid-reference', 'asset:missing:invalid-hash'])(
      'keeps static fallback for an unresolvable animated reference %j',
      (reference) => {
        const value = fixture(scope, reference),
          before = structuredClone(value.project);
        expect(at(scope, value, 1_500_000)).toMatchObject({
          lut: { builtIn: 'clean-contrast', intensity: 0.4 },
        });
        expect(value.project).toEqual(before);
      },
    );
    it('selects a custom hold reference only when the project retains the exact asset/hash', () => {
      const value = fixture(scope, 'asset:cube:' + 'a'.repeat(64), true);
      expect(at(scope, value, 1_500_000)).toMatchObject({
        lut: { assetId: 'cube', sha256: 'a'.repeat(64), intensity: 0.4 },
      });
    });
    it.each(['missing', 'changed-hash'] as const)(
      'preserves static fallback and saved keys for %s custom reference',
      (fault) => {
        const value = fixture(
          scope,
          'asset:cube:' + (fault === 'changed-hash' ? 'b' : 'a').repeat(64),
          fault === 'changed-hash',
        );
        const before = structuredClone(value.project);
        expect(at(scope, value, 1_500_000)).toMatchObject({
          lut: { builtIn: 'clean-contrast', intensity: 0.4 },
        });
        expect(value.project).toEqual(before);
      },
    );
  },
);
