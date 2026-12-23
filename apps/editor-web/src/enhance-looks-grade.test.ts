import { describe, expect, it } from 'vitest';
import { createEmptyEditorProject, IDENTITY_COLOR_ADJUSTMENTS } from '@joy-media/project-schema';
import {
  buildGradeForLookAssignment,
  buildGradeForLookBypassToggle,
  readEnhanceLookState,
} from './enhance-looks-grade.js';

const BASE_OPTS = {
  projectId: 'p-look',
  title: 'Look Test',
  now: '2026-12-23T00:00:00.000Z',
  width: 1920,
  height: 1080,
  fps: 30,
};

describe('enhance-looks-grade', () => {
  it('writes a real built-in LUT grade for clip and output targets while preserving existing adjustments', () => {
    const project = {
      ...createEmptyEditorProject(BASE_OPTS).visual,
      clipColorGrades: {
        'clip-v1': {
          version: 2 as const,
          enabled: true,
          adjust: {
            ...IDENTITY_COLOR_ADJUSTMENTS,
            exposure: 0.35,
            contrast: 0.1,
            saturation: 1.15,
          },
        },
      },
    };

    const clipResult = buildGradeForLookAssignment(project, {
      targetScope: 'clip',
      targetClipId: 'clip-v1',
      lookId: 'warm-cinema',
      intensity: 0.85,
      bypassed: false,
      comparing: false,
      revisionId: 'rev-1',
    });
    expect(clipResult).toBeDefined();
    expect(clipResult?.target).toEqual({ scope: 'clip', clipId: 'clip-v1' });
    expect(clipResult?.grade.enabled).toBe(true);
    expect(clipResult?.grade.lut).toEqual({ builtIn: 'warm-cinema', intensity: 0.85 });
    expect(clipResult?.grade.adjust?.exposure).toBe(0.35);

    const savedProject = {
      ...project,
      clipColorGrades: { 'clip-v1': clipResult!.grade },
    };
    expect(readEnhanceLookState(savedProject, 'clip', 'clip-v1')).toEqual({
      activeLookId: 'warm-cinema',
      intensity: 0.85,
      bypassed: false,
    });

    const outputResult = buildGradeForLookAssignment(savedProject, {
      targetScope: 'output',
      lookId: 'monochrome',
      intensity: 1,
      bypassed: false,
      comparing: false,
      revisionId: 'rev-2',
    });
    expect(outputResult?.target).toEqual({ scope: 'output' });
    expect(outputResult?.grade.lut).toEqual({ builtIn: 'monochrome', intensity: 1 });
  });

  it('refuses clip-scoped assignment when no clip is selected and toggles bypass cleanly', () => {
    const project = createEmptyEditorProject({ ...BASE_OPTS, projectId: 'p-look-2' }).visual;
    expect(
      buildGradeForLookAssignment(project, {
        targetScope: 'clip',
        lookId: 'monochrome',
        intensity: 1,
        bypassed: false,
        comparing: false,
        revisionId: 'rev-1',
      }),
    ).toBeUndefined();

    const bypassed = buildGradeForLookBypassToggle(project, 'output', true);
    expect(bypassed?.target).toEqual({ scope: 'output' });
    expect(bypassed?.grade.enabled).toBe(false);
  });
});
