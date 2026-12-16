// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScenePrimitiveFields } from '../ScenePrimitiveFields.js';
import { AccessibleSelect } from './AccessibleSelect.js';
import { CompactField, CompactFieldGroup } from './CompactField.js';
import { InspectorSliderRow } from './InspectorSliderRow.js';
import { compactFieldRows, compactGroupMinimum } from './compact-field-layout.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('compact field row partition', () => {
  it.each([
    [0, []],
    [1, [1]],
    [2, [2]],
    [3, [3]],
    [4, [2, 2]],
    [5, [3, 2]],
    [6, [3, 3]],
    [7, [3, 2, 2]],
    [8, [3, 3, 2]],
    [10, [3, 3, 2, 2]],
  ] as const)('keeps %i controls in balanced whole rows', (count, expected) => {
    expect(compactFieldRows(count)).toEqual(expected);
  });

  it('uses the complete measured row, including gaps and the longest row', () => {
    expect(compactGroupMinimum([64, 82, 115], [3], 6)).toBe(273);
    expect(compactGroupMinimum([64, 82, 115, 77, 80], [3, 2], 6)).toBe(273);
    expect(compactGroupMinimum([64, 82, 115, 177], [2, 2], 6)).toBe(298);
  });
});

// These tests cover state/focus ownership; real top-layer rendering and scaling
// are deliberately reserved for candidate-bound native verification.
describe('compact field whole-group sheet state', () => {
  let container: HTMLDivElement;
  let root: Root;
  let availableWidth = 500;
  let resize: () => void;
  let disconnect: ReturnType<typeof vi.fn>;
  let showModal: ReturnType<typeof vi.fn>;
  let style: HTMLStyleElement;

  beforeEach(() => {
    availableWidth = 500;
    disconnect = vi.fn();
    resize = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    vi.spyOn(HTMLDivElement.prototype, 'clientWidth', 'get').mockImplementation(function (
      this: HTMLDivElement,
    ) {
      return this.classList.contains('compact-field-group') ? availableWidth : 0;
    });
    const context = {
      font: '',
      measureText: (text: string) => ({ width: Array.from(text).length * 7 }),
    } as unknown as CanvasRenderingContext2D;
    const canvasPrototype: {
      getContext: (contextId: '2d') => CanvasRenderingContext2D | null;
    } = HTMLCanvasElement.prototype;
    vi.spyOn(canvasPrototype, 'getContext').mockReturnValue(context);
    showModal = vi.fn(function (this: HTMLDialogElement) {
      this.open = true;
      (
        this.querySelector<HTMLElement>('[autofocus]') ??
        this.querySelector<HTMLElement>('button, input, select')
      )?.focus();
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value: showModal,
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
      },
    });
    style = document.createElement('style');
    style.textContent = `
      .compact-field-group-row { column-gap: 6px; }
      .compact-field-label, input, select { font: 12px Arial; }
      input, select { padding: 2px 6px; border: 1px solid; }
      .compact-field-control { column-gap: 4px; }
      [hidden], dialog:not([open]) { display: none; }
    `;
    document.head.append(style);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    style.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function renderGroup(control?: React.ReactNode, count = 3) {
    act(() =>
      root.render(
        <CompactFieldGroup label="Geometry">
          {Array.from({ length: count }, (_, index) => (
            <CompactField key={index} label={`Axis ${index}`} controlId={`axis-${index}`}>
              {index === 0 && control !== undefined ? (
                control
              ) : (
                <select id={`axis-${index}`} defaultValue="long">
                  <option value="short">Auto</option>
                  <option value="long">Long value</option>
                </select>
              )}
            </CompactField>
          ))}
        </CompactFieldGroup>,
      ),
    );
  }

  it('reserves the same width for narrow and wide digits in a tabular input', () => {
    const context = document.createElement('canvas').getContext('2d')!;
    vi.spyOn(context, 'measureText').mockImplementation(
      (text) =>
        ({
          width: [...text].reduce((sum, ch) => sum + (ch === '1' ? 4 : 8), 0),
        }) as TextMetrics,
    );
    const minimum = (value: string) => {
      renderGroup(
        <input
          id="axis-0"
          type="number"
          style={{ fontVariantNumeric: 'tabular-nums' }}
          value={value}
          readOnly
        />,
        1,
      );
      return container.querySelector<HTMLElement>('.compact-field-group')!.dataset.compactMinWidth;
    };
    expect(minimum('11111111')).toBe(minimum('00000000'));
  });

  it('keeps a triplet as one full row, using all option labels for its minimum', () => {
    renderGroup();
    const group = container.querySelector<HTMLElement>('.compact-field-group')!;
    expect(group.dataset.compactLayout).toBe('3');
    expect(group.dataset.compactFallback).toBe('false');
    expect(Number(group.dataset.compactMinWidth)).toBeGreaterThan(270);
    expect(container.querySelectorAll('.compact-field-group-row')).toHaveLength(1);
    expect(container.querySelector('dialog')!.open).toBe(true);
    expect(document.activeElement).toBe(document.body);
    expect(showModal).not.toHaveBeenCalled();
  });

  it('opens the complete narrow group without duplicate controls and returns to the opener', () => {
    availableWidth = 140;
    renderGroup();
    const dialog = container.querySelector('dialog')!;
    const originalControls = Array.from(container.querySelectorAll('select'));
    const expand = container.querySelector<HTMLButtonElement>('[aria-label="Expand Geometry"]')!;
    expect(dialog.open).toBe(false);
    expect(expand.closest<HTMLElement>('.compact-field-group-fallback')!.hidden).toBe(false);
    expand.focus();
    act(() => expand.click());
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.open).toBe(true);
    expect(Array.from(container.querySelectorAll('select'))).toEqual(originalControls);
    const close = container.querySelector<HTMLButtonElement>('[aria-label="Close Geometry"]')!;
    act(() => close.click());
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(expand);
    expect(Array.from(container.querySelectorAll('select'))).toEqual(originalControls);
  });

  it('retains the input node, component draft, caret and focus when resize requires a sheet', () => {
    const mounted = vi.fn();
    const unmounted = vi.fn();
    const blur = vi.fn();
    function Draft() {
      const [draft, setDraft] = useState('12.5');
      useEffect(() => {
        mounted();
        return unmounted;
      }, []);
      return (
        <input
          id="axis-0"
          value={draft}
          onInput={(event) => setDraft(event.currentTarget.value)}
          onChange={() => {}}
          onBlur={blur}
        />
      );
    }
    renderGroup(<Draft />);
    const input = container.querySelector('input')!;
    input.focus();
    input.value = 'draft-12.';
    act(() => input.dispatchEvent(new Event('input', { bubbles: true })));
    input.setSelectionRange(3, 5);
    availableWidth = 140;
    act(() => resize());
    expect(showModal).toHaveBeenCalledOnce();
    expect(container.querySelector('input')).toBe(input);
    expect(input.value).toBe('draft-12.');
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 5]);
    expect(mounted).toHaveBeenCalledOnce();
    expect(unmounted).not.toHaveBeenCalled();
    expect(blur).not.toHaveBeenCalled();
  });

  it('leaves the first Escape with a child edit and keeps IME composition in the sheet', () => {
    availableWidth = 140;
    const cancelDraft = vi.fn();
    renderGroup(
      <input
        id="axis-0"
        defaultValue="12."
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            cancelDraft();
          }
        }}
      />,
    );
    act(() =>
      container.querySelector<HTMLButtonElement>('[aria-label="Expand Geometry"]')!.click(),
    );
    const dialog = container.querySelector('dialog')!;
    const input = container.querySelector('input')!;
    input.focus();
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => input.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(true);
    expect(cancelDraft).toHaveBeenCalledOnce();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    act(() => input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
    act(() => dialog.dispatchEvent(new Event('cancel', { cancelable: true })));
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    act(() => input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
    act(() => dialog.dispatchEvent(new Event('cancel', { cancelable: true })));
    expect(dialog.getAttribute('aria-modal')).toBeNull();
  });

  it('keeps the numeric value, unit, action and slider in the same measured sheet', () => {
    availableWidth = 80;
    const adapter = { begin: vi.fn(), preview: vi.fn(), commit: vi.fn(), cancel: vi.fn() };
    act(() =>
      root.render(
        <InspectorSliderRow
          label="Opacity"
          value={17.25}
          min={0}
          max={100}
          step={0.25}
          unit="%"
          adapter={adapter}
          actions={
            <button type="button" aria-label="Reset Opacity">
              Reset
            </button>
          }
        />,
      ),
    );
    const dialog = container.querySelector('dialog')!;
    const numeric = dialog.querySelector('input[type="number"]')!;
    const slider = dialog.querySelector('input[type="range"]')!;
    expect(dialog.open).toBe(false);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Expand Opacity"]')!.click());
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('input[type="number"]')).toBe(numeric);
    expect(dialog.querySelector('input[type="range"]')).toBe(slider);
    expect(dialog.querySelector('.compact-field-unit')!.textContent).toBe('%');
    expect(dialog.querySelector('[aria-label="Reset Opacity"]')).not.toBeNull();
    expect(document.activeElement).toBe(numeric);
    expect(adapter.commit).not.toHaveBeenCalled();
  });

  it('measures a closed group with its text action and keeps all 3D primitive inputs reachable', () => {
    availableWidth = 80;
    style.textContent += `
      input { padding-inline-start: 6px; padding-inline-end: 6px; }
      input { border-inline-start-width: 1px; border-inline-end-width: 1px; }
    `;
    const add = vi.fn();
    act(() => root.render(<ScenePrimitiveFields onAdd={add} />));
    const [cube, cylinder] = container.querySelectorAll<HTMLElement>('.compact-field-group');
    expect(cube!.dataset.compactLayout).toBe('3');
    expect(cylinder!.dataset.compactLayout).toBe('2+2');
    expect(cube!.dataset.compactFallback).toBe('true');
    expect(cylinder!.dataset.compactFallback).toBe('true');
    const minimumWithAction = Number(cube!.dataset.compactMinWidth);
    // Three 44px numbers, three 7px labels, two 6px grid gaps, one 4px
    // control gap and the 42px text action. The closed dialog has no boxes.
    expect(minimumWithAction).toBe(211);
    const dialog = cube!.querySelector('dialog')!;
    const originalInputs = dialog.querySelectorAll('input');
    act(() =>
      cube!.querySelector<HTMLButtonElement>('[aria-label="Expand Cube dimensions"]')!.click(),
    );
    expect(dialog.open).toBe(true);
    expect(Array.from(dialog.querySelectorAll('input'))).toEqual(Array.from(originalInputs));
    expect(Number(cube!.dataset.compactMinWidth)).toBe(minimumWithAction);
    const setInputValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    act(() => {
      setInputValue.call(originalInputs[0], '0.142857');
      originalInputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(add).not.toHaveBeenCalled();
    act(() => dialog.querySelector<HTMLButtonElement>('[aria-label="Add cube"]')!.click());
    expect(add).toHaveBeenNthCalledWith(1, { kind: 'cube', width: 0.142857, height: 1, depth: 1 });
    act(() =>
      dialog.querySelector<HTMLButtonElement>('[aria-label="Close Cube dimensions"]')!.click(),
    );
    act(() =>
      cylinder!
        .querySelector<HTMLButtonElement>('[aria-label="Expand Cylinder dimensions"]')!
        .click(),
    );
    const cylinderDialog = cylinder!.querySelector('dialog')!;
    expect(cylinderDialog.open).toBe(true);
    expect(cylinderDialog.querySelectorAll('input')).toHaveLength(4);
    act(() =>
      cylinderDialog.querySelector<HTMLButtonElement>('[aria-label="Add cylinder"]')!.click(),
    );
    expect(add).toHaveBeenNthCalledWith(2, {
      kind: 'cylinder',
      radiusTop: 0.5,
      radiusBottom: 0.5,
      height: 1.5,
      radialSegments: 24,
    });
    act(() =>
      cylinderDialog
        .querySelector<HTMLButtonElement>('[aria-label="Close Cylinder dimensions"]')!
        .click(),
    );
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Add plane"]')!.click());
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Add sphere"]')!.click());
    expect(add).toHaveBeenNthCalledWith(3, { kind: 'plane', width: 2, height: 2 });
    expect(add).toHaveBeenNthCalledWith(4, {
      kind: 'sphere',
      radius: 0.75,
      widthSegments: 16,
      heightSegments: 12,
    });
  });

  it('retains the open sheet after widening until the user closes it', () => {
    availableWidth = 140;
    renderGroup(undefined, 4);
    act(() =>
      container.querySelector<HTMLButtonElement>('[aria-label="Expand Geometry"]')!.click(),
    );
    const dialog = container.querySelector('dialog')!;
    const controls = Array.from(container.querySelectorAll('select'));
    availableWidth = 700;
    act(() => resize());
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close Geometry"]')!.click());
    expect(dialog.open).toBe(true);
    expect(dialog.getAttribute('role')).toBe('group');
    expect(
      container.querySelector<HTMLElement>('.compact-field-group')!.dataset.compactLayout,
    ).toBe('2+2');
    expect(Array.from(container.querySelectorAll('select'))).toEqual(controls);
    expect(disconnect).not.toHaveBeenCalled();
  });

  it('measures AccessibleSelect combobox option widths and focuses the combobox in the expanded sheet', () => {
    availableWidth = 140;
    const onChange = vi.fn();
    act(() =>
      root.render(
        <CompactFieldGroup label="Codec settings">
          <CompactField label="Codec" controlId="codec-select">
            <AccessibleSelect
              id="codec-select"
              ariaLabel="Codec"
              value="h264"
              onChange={onChange}
              options={[
                { value: 'h264', label: 'H.264 MP4' },
                { value: 'prores', label: 'ProRes 422 High Quality' },
              ]}
            />
          </CompactField>
          <CompactField label="FPS" controlId="fps-input">
            <input id="fps-input" type="number" defaultValue={30} />
          </CompactField>
          <CompactField label="Quality" controlId="quality-input">
            <input id="quality-input" type="number" defaultValue={85} />
          </CompactField>
        </CompactFieldGroup>,
      ),
    );
    const group = container.querySelector<HTMLElement>('.compact-field-group')!;
    expect(group.dataset.compactLayout).toBe('3');
    expect(group.dataset.compactFallback).toBe('true');
    // Option label "ProRes 422 High Quality" (23 chars * 7 = 161px + arrow + padding) drives minimum width.
    expect(Number(group.dataset.compactMinWidth)).toBeGreaterThan(260);
    act(() =>
      container.querySelector<HTMLButtonElement>('[aria-label="Expand Codec settings"]')!.click(),
    );
    const combobox = container.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(document.activeElement).toBe(combobox);
  });

  it('hides native number spinners and removes legacy narrow field width caps in app.css', () => {
    const cssPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'app.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toMatch(/input\[type='number'\]\s*\{[^}]*appearance:\s*textfield/s);
    expect(css).toMatch(/input\[type='number'\]::-webkit-inner-spin-button/);
    expect(css).toMatch(/input\[type='number'\]::-webkit-outer-spin-button/);
    expect(css).not.toMatch(/width:\s*min\(100%,\s*[68]rem\)/);
    expect(css).not.toMatch(/\.joy-code-3d-row\s+input\[type='number'\]\s*\{\s*width:\s*3\.4rem;/);
  });

  it('preserves typing, scrub cancel via Escape, and single commit on InspectorSliderRow', () => {
    availableWidth = 420;
    let current = 50;
    const commits: number[] = [];
    const previews: number[] = [];
    const cancels = vi.fn(() => {
      current = 50;
    });
    const adapter = {
      begin: vi.fn(),
      preview: vi.fn((next: number) => {
        current = next;
        previews.push(next);
      }),
      commit: vi.fn(() => {
        commits.push(current);
      }),
      cancel: cancels,
    };

    act(() =>
      root.render(
        <InspectorSliderRow
          label="Exposure"
          value={50}
          min={0}
          max={100}
          step={1}
          unit="%"
          adapter={adapter}
        />,
      ),
    );
    const input = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    input.setPointerCapture = vi.fn();
    input.hasPointerCapture = vi.fn(() => true);
    input.releasePointerCapture = vi.fn();

    // Drag scrub then cancel with Escape: previews fire, cancel fires, zero commits.
    act(() => {
      input.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100 }),
      );
      input.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 120 }));
    });
    expect(previews.length).toBeGreaterThan(0);
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(cancels).toHaveBeenCalledOnce();
    expect(commits).toEqual([]);

    // Drag scrub then release pointerup: exactly one commit.
    act(() => {
      input.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100 }),
      );
      input.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 112 }));
      input.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 112 }));
    });
    expect(commits).toHaveLength(1);
    expect(commits[0]).toBe(53);
  });
});
