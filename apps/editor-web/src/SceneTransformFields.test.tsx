// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  createDefaultEditableSceneDocument,
  updateSceneNodeTransform,
  type SceneDocumentV1,
} from '@joy-media/project-schema';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SceneTransformFields } from './SceneTransformFields.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('3D transform fields', () => {
  let host: HTMLDivElement;
  let root: Root;
  let scene: SceneDocumentV1;
  let nodeId: string;
  let otherId: string;
  let selectedNodeId: string;
  const commits = vi.fn<(next: SceneDocumentV1, label: string) => void>();

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    scene = createDefaultEditableSceneDocument();
    [nodeId, otherId] = Object.keys(scene.nodes) as [string, string];
    selectedNodeId = nodeId;
    commits.mockClear();
    commits.mockImplementation((next) => {
      scene = next;
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
      },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function render() {
    await act(async () =>
      root.render(
        <SceneTransformFields
          sceneId={scene.id}
          node={scene.nodes[selectedNodeId]!}
          readCurrent={() => ({ scene, selectedNodeId })}
          onCommitScene={commits}
        />,
      ),
    );
  }

  function field(axis: 'X' | 'Y' | 'Z' = 'X'): HTMLInputElement {
    return host.querySelector<HTMLInputElement>(`[aria-label="Position ${axis}"]`)!;
  }

  async function input(field: HTMLInputElement, text: string) {
    await act(async () => {
      field.focus();
      field.value = text;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function press(field: HTMLInputElement, key: string) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    await act(async () => {
      field.dispatchEvent(event);
    });
    return event.defaultPrevented;
  }

  it('keeps nine named axes in three full rows and commits only on Enter or blur', async () => {
    await render();
    const groups = Array.from(host.querySelectorAll('.joy-code-3d-transform-row'));
    expect(groups.map((group) => group.firstElementChild?.textContent)).toEqual([
      'Position',
      'Rotation',
      'Scale',
    ]);
    for (const group of groups) {
      expect(group.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
      expect(group.querySelector('[role="group"]')?.getAttribute('aria-label')).toBe(
        group.firstElementChild?.textContent,
      );
    }
    expect(
      Array.from(
        host.querySelectorAll('.compact-field-group-row'),
        (row) => row.querySelectorAll('input').length,
      ),
    ).toEqual([3, 3, 3]);
    const savedZ = scene.nodes[nodeId]!.translation[2];
    const x = field();
    await input(x, '-12.345');
    expect(commits).not.toHaveBeenCalled();
    scene = updateSceneNodeTransform(scene, nodeId, {
      translation: [scene.nodes[nodeId]!.translation[0], 42, savedZ],
    });
    await render();
    expect(x.value).toBe('-12.345');
    expect(await press(x, 'Enter')).toBe(true);
    await act(async () => x.blur());
    expect(commits).toHaveBeenCalledOnce();
    expect(scene.nodes[nodeId]!.translation).toEqual([-12.345, 42, savedZ]);
    await render();
    await input(x, '0.142857');
    await act(async () => x.blur());
    expect(commits).toHaveBeenCalledTimes(2);
    expect(scene.nodes[nodeId]!.translation).toEqual([0.142857, 42, savedZ]);
  });

  it('discards incomplete and cancelled edits and yields a subsequent Escape', async () => {
    await render();
    const x = field();
    const previous = x.value;
    await input(x, '-12.345');
    expect(await press(x, 'Escape')).toBe(true);
    expect(await press(x, 'Escape')).toBe(false);
    await act(async () => x.blur());
    expect(x.value).toBe(previous);
    await input(x, '');
    await act(async () => x.blur());
    expect(x.value).toBe(previous);
    expect(commits).not.toHaveBeenCalled();
  });

  it('drops stale selections and same-axis edits but leaves the new edit value visible', async () => {
    await render();
    const x = field();
    await input(x, '21');
    const [, y, z] = scene.nodes[nodeId]!.translation;
    scene = updateSceneNodeTransform(scene, nodeId, { translation: [88, y, z] });
    await render();
    await press(x, 'Enter');
    expect(x.value).toBe('88');
    await input(x, '21');
    selectedNodeId = otherId;
    await press(x, 'Enter');
    expect(commits).not.toHaveBeenCalled();
    await render();
    expect(field()).not.toBe(x);
    expect(scene.nodes[nodeId]!.translation[0]).toBe(88);
  });
});
