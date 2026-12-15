// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  beginEditorPointerDrag,
  registerEditorPointerDndRoot,
  type EditorPointerDragPayload,
} from './editor-pointer-dnd.js';

const payload: EditorPointerDragPayload = {
  kind: 'media',
  asset: {
    assetId: 'original',
    kind: 'video',
    displayName: 'Original',
    sha256: 'a'.repeat(64),
    bytes: 42,
    descriptor: { mimeType: 'video/mp4' },
  },
};

const disposers: Array<() => void> = [];
afterEach(() => {
  window.dispatchEvent(new FocusEvent('blur'));
  for (const dispose of disposers.splice(0)) dispose();
  document.body.replaceChildren();
});

function fixture() {
  const card = document.createElement('div');
  card.tabIndex = -1;
  const root = document.createElement('div');
  root.dataset.editorPointerDndRoot = '';
  const clip = document.createElement('button');
  clip.dataset.editorPointerDndTarget = 'timeline-clip';
  clip.dataset.trackId = 'track';
  clip.dataset.clipId = 'target';
  root.append(clip);
  document.body.append(card, root);

  const descriptor = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => clip });
  disposers.push(() => {
    if (descriptor) Object.defineProperty(document, 'elementFromPoint', descriptor);
    else Reflect.deleteProperty(document, 'elementFromPoint');
  });
  const onDrop = vi.fn();
  disposers.push(registerEditorPointerDndRoot(root, { onMove: vi.fn(), onDrop }));
  card.addEventListener('pointerdown', (event) => {
    beginEditorPointerDrag(event, card, payload);
  });
  return { card, clip, onDrop };
}

function pointer(type: string, position: number): PointerEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: position,
    clientY: position,
    altKey: true,
  });
  return Object.assign(event, { pointerId: 1 }) as PointerEvent;
}

it('allows the first asset drag when pointer focus leaves a timeline clip for the card', () => {
  const { card, clip, onDrop } = fixture();
  clip.focus();
  expect(document.activeElement).toBe(clip);
  card.dispatchEvent(pointer('pointerdown', 10));
  // The browser's default pointer-down action focuses the card after the handler arms the drag.
  card.focus();
  expect(document.activeElement).toBe(card);
  document.dispatchEvent(pointer('pointermove', 60));
  expect(document.body.dataset.editorPointerDragging).toBe('media');
  const up = pointer('pointerup', 60);
  document.dispatchEvent(up);
  expect(onDrop).toHaveBeenCalledExactlyOnceWith(
    payload,
    { kind: 'timeline-clip', element: clip, trackId: 'track', clipId: 'target' },
    up,
  );
  expect(document.body.dataset.editorPointerDragging).toBeUndefined();
});

it('cancels the armed drag when the editor window loses focus', () => {
  const { card, onDrop } = fixture();
  card.dispatchEvent(pointer('pointerdown', 10));
  document.dispatchEvent(pointer('pointermove', 60));
  expect(document.body.dataset.editorPointerDragging).toBe('media');
  window.dispatchEvent(new FocusEvent('blur'));
  expect(document.body.dataset.editorPointerDragging).toBeUndefined();
  document.dispatchEvent(pointer('pointerup', 60));
  expect(onDrop).not.toHaveBeenCalled();
});
