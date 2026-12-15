// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as focusModality from '../focus-modality.js';
import { EffectStudioShell } from './EffectStudioShell.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Effect Studio Space ownership', () => {
  let host: HTMLDivElement;
  let root: Root;
  let opener: HTMLButtonElement;
  const editorKeyDown = vi.fn();

  beforeEach(() => {
    host = document.createElement('div');
    root = createRoot(host);
    opener = document.createElement('button');
    document.body.append(opener, host);
    opener.focus();
    editorKeyDown.mockClear();
    window.addEventListener('keydown', editorKeyDown);
    act(() =>
      root.render(
        <EffectStudioShell
          recipeId="keyboard-test"
          storage={{ getItem: () => null, setItem: () => {} }}
          canApply={false}
          onApply={() => {}}
          onClose={() => {}}
        />,
      ),
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    opener.remove();
    window.removeEventListener('keydown', editorKeyDown);
    vi.restoreAllMocks();
  });

  function space(target: Element, options: KeyboardEventInit = {}): KeyboardEvent {
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: ' ',
      ...options,
    });
    act(() => target.dispatchEvent(event));
    return event;
  }

  function playing(): boolean {
    return host.querySelector('.es-play-button')?.getAttribute('aria-label') === 'Pause';
  }

  it('handles one Space on the studio surface and leaves outside Space to the editor', () => {
    const surface = host.querySelector('.effect-studio-overlay')!;
    expect(document.activeElement).toBe(surface);
    expect(space(surface).defaultPrevented).toBe(true);
    expect(playing()).toBe(true);
    expect(space(surface, { repeat: true }).defaultPrevented).toBe(true);
    expect(playing()).toBe(true);
    expect(editorKeyDown).not.toHaveBeenCalled();

    expect(space(host).defaultPrevented).toBe(false);
    expect(editorKeyDown).toHaveBeenCalledOnce();
    expect(playing()).toBe(true);

    act(() => root.render(null));
    expect(document.activeElement).toBe(opener);
  });

  it('preserves native Space on a keyboard-focused button and protects text and IME', () => {
    const button = host.querySelector<HTMLButtonElement>('.es-compare-button')!;
    button.focus();
    expect(space(button).defaultPrevented).toBe(false);
    expect(playing()).toBe(false);
    const text = host.querySelector('input[aria-label="Recipe name"]')!;
    expect(space(text).defaultPrevented).toBe(false);
    const surface = host.querySelector('.effect-studio-overlay')!;
    expect(space(surface, { isComposing: true }).defaultPrevented).toBe(false);
    expect(space(surface, { shiftKey: true }).defaultPrevented).toBe(false);
    expect(playing()).toBe(false);
    expect(editorKeyDown).not.toHaveBeenCalled();
  });

  it('hands a pointer-clicked action back to studio transport without repeating the action', () => {
    const compare = host.querySelector<HTMLButtonElement>('.es-compare-button')!;
    compare.focus();
    act(() => compare.click());
    vi.spyOn(focusModality, 'pointerClickedFocusTarget').mockReturnValue(compare);
    expect(compare.getAttribute('aria-pressed')).toBe('false');
    expect(space(compare).defaultPrevented).toBe(true);
    expect(playing()).toBe(true);
    expect(compare.getAttribute('aria-pressed')).toBe('false');
    expect(editorKeyDown).not.toHaveBeenCalled();
  });
});
