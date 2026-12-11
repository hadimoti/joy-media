import { expect, it } from 'vitest';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { FontReadinessError, waitForProjectContentFonts } from './font-readiness.js';

it('rejects a project font family absent from the saved project declaration', async () => {
  const project = createEmptyEditorProject({
    projectId: 'synthetic',
    title: 'Synthetic',
    now: '2026-12-02T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
  }).visual;
  await expect(
    waitForProjectContentFonts([`joy-project-${'a'.repeat(64)}`], project),
  ).rejects.toBeInstanceOf(FontReadinessError);
});
