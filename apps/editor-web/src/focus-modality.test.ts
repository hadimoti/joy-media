// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPointerFocusOwner,
  installPointerFocusModality,
  pointerClickedFocusTarget,
  POINTER_FOCUS_ATTRIBUTE,
} from './focus-modality.js';
import { canUseEditorSpaceTarget, editorPointerSpaceButton } from './keyboard-shortcuts.js';

const disposers: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function fixture(markup = '<button><svg><path /></svg></button>') {
  document.body.insertAdjacentHTML('beforeend', markup);
  const target = document.body.lastElementChild as HTMLElement;
  const owner = createPointerFocusOwner(document);
  const focusIn = (event: FocusEvent) => owner.focusIn(event);
  const focusOut = (event: FocusEvent) => owner.focusOut(event);
  document.addEventListener('focusin', focusIn);
  document.addEventListener('focusout', focusOut);
  disposers.push(() => {
    document.removeEventListener('focusin', focusIn);
    document.removeEventListener('focusout', focusOut);
    owner.dispose();
  });
  return { target, owner };
}
function pointerClick(
  owner: ReturnType<typeof createPointerFocusOwner>,
  target: HTMLElement,
  descendant: Element = target,
) {
  owner.pointerDown({ target: descendant, isTrusted: true, button: 0 });
  target.focus();
  owner.pointerEnd();
  owner.click({ target: descendant, isTrusted: true, detail: 1 });
}

describe('pointer-retained focus ownership', () => {
  it('resolves a nested SVG to its focused button and retains it across Space', () => {
    const { target, owner } = fixture();
    pointerClick(owner, target, target.querySelector('path')!);
    expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(true);
    owner.keyDown({ key: ' ', isComposing: false });
    expect(owner.clickedTarget()).toBe(target);
    expect(document.activeElement).toBe(target);
  });

  it('marks pointer focus before click but grants no click-based Space handoff yet', () => {
    const { target, owner } = fixture();
    owner.pointerDown({ target, isTrusted: true, button: 0 });
    target.focus();
    expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(true);
    expect(owner.clickedTarget()).toBeUndefined();
    owner.pointerEnd();
    expect(owner.clickedTarget()).toBeUndefined();
  });

  it.each(['Tab', 'ArrowDown', 'ArrowLeft', 'Home', 'PageUp', 'Escape', 'Enter', 'F6'])(
    'returns to visible keyboard focus on deliberate %s navigation',
    (key) => {
      const { target, owner } = fixture();
      pointerClick(owner, target);
      owner.keyDown({ key, isComposing: false });
      expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(false);
      expect(owner.clickedTarget()).toBeUndefined();
      expect(document.activeElement).toBe(target);
    },
  );

  it('does not reinterpret IME navigation or a modifier alone as keyboard navigation', () => {
    const { target, owner } = fixture();
    pointerClick(owner, target);
    owner.keyDown({ key: 'ArrowDown', isComposing: true });
    owner.keyDown({ key: 'Shift', isComposing: false });
    expect(owner.clickedTarget()).toBe(target);
  });

  it('retires the exact owner on focus transfer and never revives it on programmatic return', () => {
    const { target, owner } = fixture();
    pointerClick(owner, target);
    const second = document.createElement('button');
    document.body.append(second);
    second.focus();
    expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(false);
    expect(owner.clickedTarget()).toBeUndefined();
    target.focus();
    expect(owner.clickedTarget()).toBeUndefined();
    expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(false);
  });

  it('does not carry pointer ownership into a dialog opened by the button', () => {
    const { target, owner } = fixture();
    owner.pointerDown({ target, isTrusted: true, button: 0 });
    target.focus();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.innerHTML = '<button>Confirm</button>';
    document.body.append(dialog);
    const confirm = dialog.querySelector('button')!;
    confirm.focus();
    owner.click({ target, isTrusted: true, detail: 1 });
    expect(owner.clickedTarget()).toBeUndefined();
    expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(false);
    expect(confirm.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(false);
    expect(canUseEditorSpaceTarget(confirm)).toBe(false);
  });

  it('does not turn a semantic or untrusted click into pointer ownership', () => {
    const { target, owner } = fixture();
    target.focus();
    owner.pointerDown({ target, isTrusted: false, button: 0 });
    owner.click({ target, isTrusted: false, detail: 1 });
    owner.click({ target, isTrusted: true, detail: 0 });
    expect(owner.clickedTarget()).toBeUndefined();
    expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(false);
  });

  it('keeps native checkbox Space separate from editor transport', () => {
    const { target, owner } = fixture('<input type="checkbox" />');
    pointerClick(owner, target);
    owner.keyDown({ key: ' ', isComposing: false });
    owner.click({ target, isTrusted: true, detail: 0 });
    expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(true);
    expect(
      canUseEditorSpaceTarget(target, editorPointerSpaceButton(owner.clickedTarget() ?? null)),
    ).toBe(false);
  });

  it.each([
    '<input type="text" />',
    '<input type="number" />',
    '<textarea></textarea>',
    '<select><option>One</option></select>',
    '<div tabindex="0" contenteditable="true"></div>',
    '<div tabindex="0" class="monitor-canvas-wrap"></div>',
  ])('preserves ordinary field/Monitor focus for %s', (markup) => {
    const { target, owner } = fixture(markup);
    pointerClick(owner, target);
    expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(false);
    expect(owner.clickedTarget()).toBeUndefined();
  });

  it('tracks custom portal buttons and the ruler without changing their semantics', () => {
    const { target, owner } = fixture(
      '<div role="slider" tabindex="0" class="timeline-ruler" data-editor-space-surface></div>',
    );
    pointerClick(owner, target);
    expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(true);
    expect(canUseEditorSpaceTarget(target)).toBe(true);
    const portal = document.createElement('div');
    portal.innerHTML = '<div role="button" tabindex="0"><svg><path /></svg></div>';
    document.body.append(portal);
    const button = portal.firstElementChild as HTMLElement;
    pointerClick(owner, button, button.querySelector('path')!);
    expect(owner.clickedTarget()).toBe(button);
    expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(false);
    expect(button.getAttribute('role')).toBe('button');
  });

  it('releases a removed ancestor even if the same node is reattached before delivery', async () => {
    const { target, owner } = fixture();
    const wrapper = document.createElement('div');
    document.body.append(wrapper);
    wrapper.append(target);
    pointerClick(owner, target);
    wrapper.remove();
    document.body.append(wrapper);
    await Promise.resolve();
    expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(false);
    expect(owner.clickedTarget()).toBeUndefined();
  });

  it('clears markers and references when the owner is disposed', () => {
    const { target, owner } = fixture();
    pointerClick(owner, target);
    owner.dispose();
    expect(target.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(false);
    expect(owner.clickedTarget()).toBeUndefined();
  });
});

describe('document installation and transport consumption', () => {
  it('shares one owner, retires stale Space authority, and removes all listeners on final disposal', () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const disposeA = installPointerFocusModality(document);
    const firstRegistrationCount = add.mock.calls.length;
    const disposeB = installPointerFocusModality(document);
    disposers.push(disposeA, disposeB);
    expect(add.mock.calls.length).toBe(firstRegistrationCount);
    const invoke = (name: string, event: object) => {
      const listener = add.mock.calls.find(([type]) => type === name)?.[1] as EventListener;
      listener(event as Event);
    };
    const button = document.createElement('button');
    document.body.append(button);
    invoke('pointerdown', { target: button, isTrusted: true, button: 0 });
    button.focus();
    invoke('click', { target: button, isTrusted: true, detail: 1 });
    expect(pointerClickedFocusTarget(document)).toBe(button);
    expect(
      canUseEditorSpaceTarget(
        button,
        editorPointerSpaceButton(pointerClickedFocusTarget(document) ?? null),
      ),
    ).toBe(true);
    disposeA();
    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    button.dispatchEvent(space);
    expect(space.defaultPrevented).toBe(false);
    expect(pointerClickedFocusTarget(document)).toBe(button);
    window.dispatchEvent(new Event('blur'));
    expect(pointerClickedFocusTarget(document)).toBeUndefined();
    expect(button.hasAttribute(POINTER_FOCUS_ATTRIBUTE)).toBe(false);
    button.focus();
    expect(
      canUseEditorSpaceTarget(
        button,
        editorPointerSpaceButton(pointerClickedFocusTarget(document) ?? null),
      ),
    ).toBe(false);
    disposeB();
    expect(remove.mock.calls.length).toBe(firstRegistrationCount);
  });
});
