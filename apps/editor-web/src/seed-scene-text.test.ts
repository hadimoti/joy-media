import { describe, expect, it } from 'vitest';
import { REFERENCE_PROJECT } from '@joy-media/test-fixtures';
import { seedsForCatalogEntry } from './project-factory.js';
import { planSeedSceneClip } from './seed-scene-clip.js';
import { EditorSession } from './editor-session.js';
import {
  editableSeedScene,
  seedSceneText,
  seedSceneVariables,
  updateSeedSceneText,
} from './seed-scene-text.js';

function session() {
  const seeds = seedsForCatalogEntry({
    id: 'local-editor-project',
    title: 'Local',
    createdAt: '1970-01-01T00:00:00.000Z',
    updatedAt: '1970-01-01T00:00:00.000Z',
    timelineProjectId: REFERENCE_PROJECT.id,
    visualProjectId: 'local-editor-project',
  });
  return new EditorSession(
    { getItem: () => null, setItem: () => {} },
    seeds.timeline,
    seeds.visual,
  );
}
describe('materialized sample scene words', () => {
  it('uses old defaults before edits and keeps the lower third independent', () => {
    const s = session();
    for (const id of ['intro', 'product']) {
      const plan = planSeedSceneClip(s.visualProject, s.timelineProject, id)!;
      s.dispatchCompound(plan.label, { document: plan.document, timeline: plan.timeline });
    }
    const original = s.visualProject;
    expect(seedSceneText(original, 'scene-title')).toEqual({
      title: 'JOY Media',
      subtitle: 'Make it memorable',
    });
    expect(seedSceneText(original, 'scene-lower-third')).toEqual({
      name: 'Alex Morgan',
      role: 'Creative Director',
    });
    const edited = updateSeedSceneText(original, 'scene-lower-third', 'role', 'Synthetic editor');
    expect(seedSceneVariables(edited)['scene-title']).toEqual({
      title: 'JOY Media',
      subtitle: 'Make it memorable',
    });
    expect(seedSceneVariables(edited)['scene-lower-third']).toEqual({
      name: 'Alex Morgan',
      role: 'Synthetic editor',
    });
    expect(edited.visualObjects).toEqual(original.visualObjects);
    expect(updateSeedSceneText(edited, 'scene-lower-third', 'accent', 'red')).toBe(edited);
  });
  it('ignores invalid persisted fields and will not overwrite malformed data or enable unmaterialized objects', () => {
    const s = session();
    const plan = planSeedSceneClip(s.visualProject, s.timelineProject, 'intro')!;
    s.dispatchCompound(plan.label, { document: plan.document, timeline: plan.timeline });
    const invalid = {
      ...s.visualProject,
      pluginData: {
        ...s.visualProject.pluginData,
        'joy.seedSceneText.v1': {
          'scene-title': { title: 123, subtitle: '<b>plain text</b>', accent: 'red' },
        },
      },
    };
    expect(seedSceneText(invalid, 'scene-title')).toEqual({
      title: 'JOY Media',
      subtitle: '<b>plain text</b>',
    });
    const broken = {
      ...s.visualProject,
      pluginData: { ...s.visualProject.pluginData, 'joy.seedSceneText.v1': 'bad' },
    };
    expect(updateSeedSceneText(broken, 'scene-title', 'title', 'changed')).toBe(broken);
    expect(
      editableSeedScene(s.visualProject, s.visualProject.visualObjects['scene-lower-third']),
    ).toBeUndefined();
  });
});
