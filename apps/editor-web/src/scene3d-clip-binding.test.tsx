// @vitest-environment jsdom
import { applyTransaction, type CommandTransaction } from '@joy-media/commands';
import type { JoyProjectV1 } from '@joy-media/project-schema';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditorSession } from './editor-session.js';
import { Scene3DPanel } from './Scene3DPanel.js';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';
import { audioStateFromProject, prepareTimelinePresentation } from './timeline-presentation.js';
import {
  addThreeDRenderLayer,
  buildThreeDRenderLayerInsertion,
  resolveThreeDSceneForSelection,
  THREE_D_CLIP_SCENES_PLUGIN_KEY,
  THREE_D_PLUGIN_KEY,
} from './three-d-render-layer.js';

const viewer = vi.hoisted(() => ({ mounts: 0 }));
vi.mock('./JoyCode3DViewer.js', async () => {
  const { createElement, useState } = await import('react');
  return {
    JoyCode3DViewer: ({ savedScene }: { savedScene?: { sceneId: string } }) => {
      const [mount] = useState(() => ++viewer.mounts);
      return createElement('div', {
        'data-scene': savedScene?.sceneId ?? 'none',
        'data-mount': mount,
      });
    },
  };
});

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function scene(sceneId: string) {
  return {
    version: 1 as const,
    sceneId,
    sourceRefs: [`models/${sceneId}.glb`],
    camera: { position: [1, 2, 6] as const, target: [0, 0, 0] as const },
    model: {
      position: [0, 0, 0] as const,
      rotation: [0, 0, 0] as const,
      scale: [1, 1, 1] as const,
    },
    light: { intensity: 1, color: '#ffffff' },
    material: { colors: [] },
    futureSceneData: { preserve: true },
  };
}

function asset(sceneId: string) {
  return {
    assetId: `asset-${sceneId}`,
    displayName: 'render.png',
    bytes: 1,
    mimeType: 'image/png',
    scene: scene(sceneId),
  };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.restoreAllMocks();
});

describe('3D scene clip bindings', () => {
  it('round-trips two explicit bindings without dropping unknown project data', () => {
    const seed = buildTimelineElementsShowcase();
    const project = {
      ...seed.visual,
      futureProjectData: { preserve: true },
      pluginData: {
        ...seed.visual.pluginData,
        'future.plugin': { preserve: [1, 2] },
        'joy.clipObjects': { futureObject: { unknown: true } },
        'joy.timelineElementKinds': { futureKind: { unknown: true } },
        [THREE_D_PLUGIN_KEY]: { futureScene: { unknown: true } },
        [THREE_D_CLIP_SCENES_PLUGIN_KEY]: { futureClip: { unknown: true } },
      },
    };
    const original = structuredClone(project);
    const first = buildThreeDRenderLayerInsertion({
      timeline: seed.timeline,
      project,
      playheadUs: 0,
      token: 'one',
      asset: asset('one'),
    });
    const timeline = applyTransaction(seed.timeline, first.timeline).project;
    const second = buildThreeDRenderLayerInsertion({
      timeline,
      project: first.project,
      playheadUs: 0,
      token: 'two',
      asset: asset('two'),
    });
    const restored = JSON.parse(JSON.stringify(second.project)) as JoyProjectV1;
    const finalTimeline = applyTransaction(timeline, second.timeline).project;

    expect(project).toEqual(original);
    expect(
      finalTimeline.compositions.root?.tracks
        .flatMap((track) => track.clips)
        .filter((clip) => clip.id === first.clipId || clip.id === second.clipId),
    ).toHaveLength(2);
    expect(restored.pluginData[THREE_D_CLIP_SCENES_PLUGIN_KEY]).toEqual({
      futureClip: { unknown: true },
      [first.clipId]: 'one',
      [second.clipId]: 'two',
    });
    expect(restored.pluginData[THREE_D_PLUGIN_KEY]).toMatchObject({
      futureScene: { unknown: true },
      one: { futureSceneData: { preserve: true } },
      two: { futureSceneData: { preserve: true } },
    });
    expect(restored.pluginData['future.plugin']).toEqual({ preserve: [1, 2] });
    expect(restored.pluginData['joy.clipObjects']).toMatchObject({
      futureObject: { unknown: true },
    });
    expect(restored.pluginData['joy.timelineElementKinds']).toMatchObject({
      futureKind: { unknown: true },
    });
    expect(restored).toMatchObject({ futureProjectData: { preserve: true } });
    expect(resolveThreeDSceneForSelection(restored, [first.clipId])?.sceneId).toBe('one');
    expect(resolveThreeDSceneForSelection(restored, [second.clipId])?.sceneId).toBe('two');
  });

  it('fails closed for selected unbound, dangling, malformed, and ambiguous scenes', () => {
    const seed = buildTimelineElementsShowcase();
    const project = {
      ...seed.visual,
      pluginData: {
        ...seed.visual.pluginData,
        [THREE_D_PLUGIN_KEY]: { one: scene('one'), two: scene('two') },
        [THREE_D_CLIP_SCENES_PLUGIN_KEY]: {
          good: 'one',
          dangling: 'missing',
          malformed: { sceneId: 'one' },
          mismatch: 'wrong-key',
        },
      },
    };
    expect(resolveThreeDSceneForSelection(project, [])).toBeUndefined();
    expect(resolveThreeDSceneForSelection(project, ['legacy'])).toBeUndefined();
    expect(resolveThreeDSceneForSelection(project, ['good', 'legacy'])).toBeUndefined();
    expect(resolveThreeDSceneForSelection(project, ['dangling'])).toBeUndefined();
    expect(resolveThreeDSceneForSelection(project, ['malformed'])).toBeUndefined();
    const mismatch = {
      ...project,
      pluginData: { ...project.pluginData, [THREE_D_PLUGIN_KEY]: { 'wrong-key': scene('one') } },
    };
    expect(resolveThreeDSceneForSelection(mismatch, ['mismatch'])).toBeUndefined();
    const legacy = { ...project, pluginData: { [THREE_D_PLUGIN_KEY]: { one: scene('one') } } };
    expect(resolveThreeDSceneForSelection(legacy, [])?.sceneId).toBe('one');
    expect(resolveThreeDSceneForSelection(legacy, ['legacy'])).toBeUndefined();
    const withOpaqueEntry = {
      ...legacy,
      pluginData: {
        [THREE_D_PLUGIN_KEY]: {
          one: scene('one'),
          future: { unknown: true },
        },
      },
    };
    expect(resolveThreeDSceneForSelection(withOpaqueEntry, [])).toBeUndefined();
  });

  it('carries an explicit binding through editor split and duplicate without binding legacy clips', () => {
    const seed = buildTimelineElementsShowcase();
    const project = {
      ...seed.visual,
      pluginData: {
        ...seed.visual.pluginData,
        'joy.clipObjects': { futureObject: { unknown: true } },
        'joy.timelineElementKinds': { futureKind: { unknown: true } },
        [THREE_D_CLIP_SCENES_PLUGIN_KEY]: { futureClip: { unknown: true } },
      },
    };
    const inserted = buildThreeDRenderLayerInsertion({
      timeline: seed.timeline,
      project,
      playheadUs: 0,
      token: 'one',
      asset: asset('one'),
    });
    const timeline = applyTransaction(seed.timeline, inserted.timeline).project;
    const transaction: CommandTransaction = {
      label: 'Split and duplicate',
      commands: [
        {
          type: 'timeline.splitClip',
          payload: {
            compositionId: 'root',
            trackId: '3D-one',
            clipId: inserted.clipId,
            newClipId: 'right',
            atUs: 2_000_000,
          },
        },
        {
          type: 'timeline.duplicateClip',
          payload: {
            compositionId: 'root',
            trackId: '3D-one',
            clipId: 'right',
            newClipId: 'copy',
            newStartUs: 5_000_000,
          },
        },
      ],
    };
    const result = prepareTimelinePresentation(
      inserted.project,
      audioStateFromProject(inserted.project),
      timeline,
      transaction,
    ).project;
    expect(result.pluginData[THREE_D_CLIP_SCENES_PLUGIN_KEY]).toMatchObject({
      futureClip: { unknown: true },
      [inserted.clipId]: 'one',
      right: 'one',
      copy: 'one',
    });
    expect(result.pluginData['joy.clipObjects']).toMatchObject({ futureObject: { unknown: true } });
    expect(result.pluginData['joy.timelineElementKinds']).toMatchObject({
      futureKind: { unknown: true },
    });
    expect(resolveThreeDSceneForSelection(result, ['right'])?.sceneId).toBe('one');
    expect(resolveThreeDSceneForSelection(result, ['copy'])?.sceneId).toBe('one');
    const legacy = {
      ...inserted.project,
      pluginData: { ...inserted.project.pluginData, [THREE_D_CLIP_SCENES_PLUGIN_KEY]: {} },
    };
    const unbound = prepareTimelinePresentation(legacy, audioStateFromProject(legacy), timeline, {
      ...transaction,
      commands: [transaction.commands[0]!],
    }).project;
    expect(resolveThreeDSceneForSelection(unbound, ['right'])).toBeUndefined();
    const conflict = {
      ...inserted.project,
      pluginData: {
        ...inserted.project.pluginData,
        [THREE_D_CLIP_SCENES_PLUGIN_KEY]: {
          ...(inserted.project.pluginData[THREE_D_CLIP_SCENES_PLUGIN_KEY] as object),
          right: { unknown: true },
        },
      },
    };
    const before = structuredClone(conflict);
    expect(() =>
      prepareTimelinePresentation(conflict, audioStateFromProject(conflict), timeline, {
        ...transaction,
        commands: [transaction.commands[0]!],
      }),
    ).toThrow(/binding/i);
    expect(conflict).toEqual(before);
  });

  it.each(['', '  ', 'x'.repeat(257), '\ud800'])(
    'rejects invalid scene IDs before media persistence (%s)',
    async (sceneId) => {
      const seed = buildTimelineElementsShowcase();
      const persist = vi.fn(async () => ({ sha256: 'a'.repeat(64) }));
      const session = {
        timelineProject: seed.timeline,
        visualProject: seed.visual,
        dispatchCompound: vi.fn(),
      } as unknown as EditorSession;
      await expect(
        addThreeDRenderLayer({
          session,
          playheadUs: 0,
          token: 'one',
          asset: asset(sceneId),
          persist,
        }),
      ).rejects.toThrow(/invalid.*scene|scene.*invalid/i);
      expect(persist).not.toHaveBeenCalled();
      expect(session.dispatchCompound).not.toHaveBeenCalled();
    },
  );

  it('validates the whole supplied scene and binds a generated fallback scene ID', async () => {
    const seed = buildTimelineElementsShowcase();
    const persist = vi.fn(async () => ({ sha256: 'a'.repeat(64) }));
    const session = {
      timelineProject: seed.timeline,
      visualProject: seed.visual,
      dispatchCompound: vi.fn(),
    } as unknown as EditorSession;
    await expect(
      addThreeDRenderLayer({
        session,
        playheadUs: 0,
        token: 'bad',
        asset: {
          ...asset('bad'),
          scene: { ...scene('bad'), light: { intensity: NaN, color: '#fff' } },
        },
        persist,
      }),
    ).rejects.toThrow(/invalid.*scene|scene.*invalid/i);
    expect(persist).not.toHaveBeenCalled();
    const fallback = buildThreeDRenderLayerInsertion({
      timeline: seed.timeline,
      project: seed.visual,
      playheadUs: 0,
      token: 'fallback',
      asset: {
        assetId: 'fallback',
        displayName: 'fallback.png',
        bytes: 1,
        mimeType: 'image/png',
      },
    });
    expect(fallback.project.pluginData[THREE_D_CLIP_SCENES_PLUGIN_KEY]).toMatchObject({
      [fallback.clipId]: 'scene-fallback',
    });
    expect(resolveThreeDSceneForSelection(fallback.project, [fallback.clipId])?.sceneId).toBe(
      'scene-fallback',
    );
  });

  it('refuses malformed binding containers and existing opaque clip entries', () => {
    const seed = buildTimelineElementsShowcase();
    for (const value of [null, 'future', ['future'], { 'clip-scene3d-one': { unknown: true } }]) {
      const project = {
        ...seed.visual,
        pluginData: { ...seed.visual.pluginData, [THREE_D_CLIP_SCENES_PLUGIN_KEY]: value },
      };
      const before = structuredClone(project);
      expect(() =>
        buildThreeDRenderLayerInsertion({
          timeline: seed.timeline,
          project,
          playheadUs: 0,
          token: 'one',
          asset: asset('one'),
        }),
      ).toThrow();
      expect(project).toEqual(before);
    }
  });

  it('passes the selected scene to the panel and clears the viewer on an unbound selection', async () => {
    await import('./JoyCode3DViewer.js');
    const seed = buildTimelineElementsShowcase();
    const first = buildThreeDRenderLayerInsertion({
      timeline: seed.timeline,
      project: seed.visual,
      playheadUs: 0,
      token: 'one',
      asset: asset('one'),
    });
    const timeline = applyTransaction(seed.timeline, first.timeline).project;
    const second = buildThreeDRenderLayerInsertion({
      timeline,
      project: first.project,
      playheadUs: 0,
      token: 'two',
      asset: asset('two'),
    });
    const project = JSON.parse(JSON.stringify(second.project)) as JoyProjectV1;
    const session = { visualProject: project } as unknown as EditorSession;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const render = async (selectedClipIds: readonly string[]) => {
      await act(async () => {
        root?.render(
          <Scene3DPanel
            session={session}
            selectedClipIds={selectedClipIds}
            onAdd3DRender={async () => undefined}
          />,
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    await render([second.clipId]);
    expect(container.querySelector('[data-scene]')?.getAttribute('data-scene')).toBe('two');
    await render([first.clipId]);
    expect(container.querySelector('[data-scene]')?.getAttribute('data-scene')).toBe('one');
    const previousMount = container.querySelector('[data-scene]')?.getAttribute('data-mount');
    await render(['legacy']);
    expect(container.querySelector('[data-scene]')?.getAttribute('data-scene')).toBe('none');
    expect(container.querySelector('[data-scene]')?.getAttribute('data-mount')).not.toBe(
      previousMount,
    );
    await render([]);
    expect(container.querySelector('[data-scene]')?.getAttribute('data-scene')).toBe('none');
  });
});
