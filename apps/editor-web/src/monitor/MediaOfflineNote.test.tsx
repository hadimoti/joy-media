// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MediaOfflineNote, MonitorFeedback } from './MediaOfflineNote.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

function render(element: ReactElement): HTMLDivElement {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root?.render(element));
  return container;
}

describe('MediaOfflineNote (T-R03)', () => {
  it('keeps recovery outside the font status and accessible in the same layer', () => {
    const onReview = vi.fn();
    const host = render(<MonitorFeedback fontUnavailable missingCount={1} onReview={onReview} />);
    const overlay = host.querySelector('.monitor-feedback');
    const statuses = overlay?.querySelectorAll('[role="status"]');
    expect(statuses).toHaveLength(2);
    expect(statuses?.[0]?.textContent).toContain('Project font unavailable');
    expect(statuses?.[1]?.textContent).toBe('1 asset offline');
    expect(overlay?.querySelector('[role="status"] button')).toBeNull();
    act(() => overlay?.querySelector('button')?.click());
    expect(onReview).toHaveBeenCalledOnce();
    act(() => root?.render(<MonitorFeedback fontUnavailable={false} missingCount={0} />));
    expect(host.childElementCount).toBe(0);
  });

  it('names the missing file in a status region and holds no interactive control', () => {
    const host = render(<MediaOfflineNote name="take-2.mov" />);
    const note = host.querySelector<HTMLElement>('[data-monitor-media-offline]');
    expect(note?.querySelector('[role="status"]')).not.toBeNull();
    expect(note?.textContent).toContain('Media offline');
    expect(note?.textContent).toContain('take-2.mov');
    expect(note?.querySelector('button, [role="button"], a, input')).toBeNull();
  });

  it('reports project-level missing assets and opens recovery with a separate button', () => {
    const onReview = vi.fn();
    const host = render(<MediaOfflineNote missingCount={2} onReview={onReview} />);
    expect(host.querySelector('[role="status"]')?.textContent).toContain('2 assets offline');
    const action = host.querySelector<HTMLButtonElement>('button');
    expect(action?.textContent).toBe('Review missing media');
    act(() => action?.click());
    expect(onReview).toHaveBeenCalledOnce();
  });
});
