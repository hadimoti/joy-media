// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { InspectorPanel } from './InspectorPanel.js';
import { ColorPanel } from './ColorPanel.js';
import type { VisualObjectTransaction } from '@joy-media/property-system';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('InspectorPanel embedded ColorPanel (Color Wheels / Curves / HSL / Looks / Scopes)', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('opens embedded ColorPanel with circular 3-way wheels in 1 click and dispatches real color.setGrade', async () => {
    const dispatched: VisualObjectTransaction[] = [];
    const onDispatch = vi.fn((tx: VisualObjectTransaction) => {
      dispatched.push(tx);
    });
    const visualObject = Object.values(INITIAL_EDITOR_PROJECT.visualObjects)[0]!;

    const renderWithSelection = (selectedClipId?: string) => (
      <InspectorPanel
        object={selectedClipId === undefined ? undefined : visualObject}
        allObjects={INITIAL_EDITOR_PROJECT.visualObjects}
        {...(selectedClipId === undefined
          ? {}
          : { selectedClipId, selectedKind: 'Video', selectedName: 'Hero 3D' })}
        project={INITIAL_EDITOR_PROJECT}
        playheadUs={0}
        onSetStatic={() => undefined}
        onDispatch={onDispatch}
        tabRequest={{ tab: 'color', serial: 1 }}
        outputColorControls={
          <ColorPanel
            embedded
            project={INITIAL_EDITOR_PROJECT}
            onChange={() => undefined}
            onDispatch={onDispatch}
          />
        }
        clipColorControls={
          <ColorPanel
            embedded
            project={INITIAL_EDITOR_PROJECT}
            onChange={() => undefined}
            onDispatch={onDispatch}
            {...(selectedClipId === undefined
              ? {}
              : { selectedClipId, selectedClipName: 'Hero 3D' })}
          />
        }
      />
    );

    await act(async () => {
      root.render(renderWithSelection('clip-hero-1'));
    });

    // Embedded ColorPanel mounts directly without a collapsed outer accordion.
    expect(host.querySelector('.color-panel--embedded')).not.toBeNull();
    const tabLabels = [...host.querySelectorAll('.color-panel--embedded [role="tab"]')].map((el) =>
      el.textContent?.trim(),
    );
    expect(tabLabels).toEqual(['Adjust', 'Wheels', 'Curves', 'HSL', 'Looks', 'Scopes']);

    // Switch to Wheels tab and confirm all 4 circular color wheels render.
    const wheelsTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (btn) => btn.textContent?.trim() === 'Wheels',
    )!;
    await act(async () => wheelsTab.click());
    expect(host.querySelectorAll('[data-color-wheel]').length).toBe(4);
    expect(host.querySelector('[data-color-wheel="lift"]')).not.toBeNull();
    expect(host.querySelector('[data-color-wheel="gamma"]')).not.toBeNull();
    expect(host.querySelector('[data-color-wheel="gain"]')).not.toBeNull();
    expect(host.querySelector('[data-color-wheel="offset"]')).not.toBeNull();

    // Commit a Lift master wheel change -> dispatches real clip-scoped color.setGrade.
    const liftMaster = host
      .querySelector('[data-color-wheel="lift"]')
      ?.closest('.cw-card')
      ?.querySelector<HTMLInputElement>('input[type="range"]');
    expect(liftMaster).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(liftMaster!, '0.25');
      liftMaster!.dispatchEvent(new Event('input', { bubbles: true }));
      liftMaster!.dispatchEvent(new Event('change', { bubbles: true }));
      liftMaster!.dispatchEvent(new Event('pointerup', { bubbles: true }));
    });
    expect(
      dispatched.some(
        (tx) =>
          tx.commands[0]?.type === 'color.setGrade' &&
          tx.commands[0].payload.target.scope === 'clip' &&
          tx.commands[0].payload.target.clipId === 'clip-hero-1',
      ),
    ).toBe(true);

    // Deselecting clips automatically falls back to Output scope cleanly.
    await act(async () => {
      root.render(renderWithSelection(undefined));
    });
    const outputBtn = [
      ...host.querySelectorAll<HTMLButtonElement>('.color-target-bar button'),
    ].find((btn) => btn.textContent?.trim() === 'Output');
    expect(outputBtn?.classList.contains('is-active')).toBe(true);
  });
});
