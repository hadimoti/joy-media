// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SPACE_HOLD_MS,
  createSpaceGesture,
  createSpaceKeyHandlers,
  doubleClickReturnsToFit,
  effectiveMonitorTool,
  hasKeyModifier,
  monitorCursor,
  resolveSpaceIntent,
} from './monitor-tools.js';

describe('resolveSpaceIntent', () => {
  it('is a tap under 250 ms with no pointer down', () => {
    expect(resolveSpaceIntent({ textEditing: false, heldMs: 0, pointerDown: false })).toBe('tap');
    expect(resolveSpaceIntent({ textEditing: false, heldMs: 249, pointerDown: false })).toBe('tap');
  });

  it('is a hold from 250 ms, or as soon as a pointer goes down', () => {
    expect(resolveSpaceIntent({ textEditing: false, heldMs: 250, pointerDown: false })).toBe(
      'hold',
    );
    expect(resolveSpaceIntent({ textEditing: false, heldMs: 10, pointerDown: true })).toBe('hold');
  });

  it('types a space while a text field has focus, whatever else happens', () => {
    expect(resolveSpaceIntent({ textEditing: true, heldMs: 0, pointerDown: false })).toBe('type');
    expect(resolveSpaceIntent({ textEditing: true, heldMs: 900, pointerDown: true })).toBe('type');
  });
});

describe('the Space gesture with fake timers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a quick tap is a tap and never lends the Hand', () => {
    const gesture = createSpaceGesture();
    const heard = vi.fn();
    gesture.subscribe(heard);
    gesture.press();
    vi.advanceTimersByTime(SPACE_HOLD_MS - 1);
    expect(gesture.isHolding()).toBe(false);
    expect(gesture.release()).toBe('tap');
    vi.advanceTimersByTime(1000);
    expect(heard).not.toHaveBeenCalled();
    expect(gesture.isDown()).toBe(false);
  });

  it('a press held for 250 ms becomes a hold (open hand) and release gives the tool back', () => {
    const gesture = createSpaceGesture();
    const heard = vi.fn();
    gesture.subscribe(heard);
    gesture.press();
    vi.advanceTimersByTime(SPACE_HOLD_MS);
    expect(gesture.isHolding()).toBe(true);
    expect(effectiveMonitorTool('select', gesture.isHolding())).toBe('hand');
    expect(gesture.release()).toBe('hold');
    expect(gesture.isHolding()).toBe(false);
    expect(effectiveMonitorTool('select', gesture.isHolding())).toBe('select');
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('a pointer going down while Space is held makes it a hold at once', () => {
    const gesture = createSpaceGesture();
    gesture.press();
    vi.advanceTimersByTime(40);
    gesture.pointerDown();
    expect(gesture.isHolding()).toBe(true);
    vi.advanceTimersByTime(40);
    expect(gesture.release()).toBe('hold');
  });

  it('ignores a pointer down when Space is not held, and cancel never taps', () => {
    const gesture = createSpaceGesture();
    gesture.pointerDown();
    expect(gesture.isHolding()).toBe(false);
    gesture.press();
    gesture.cancel();
    expect(gesture.release()).toBeUndefined();
  });

  it('key repeat does not restart the clock', () => {
    const gesture = createSpaceGesture();
    gesture.press();
    vi.advanceTimersByTime(200);
    gesture.press();
    vi.advanceTimersByTime(60);
    expect(gesture.release()).toBe('hold');
  });
});

// jsdom does not compute isContentEditable, so set it like a browser would.
function editableDiv(): HTMLElement {
  const div = document.createElement('div');
  div.setAttribute('contenteditable', 'true');
  Object.defineProperty(div, 'isContentEditable', { value: true });
  return div;
}

describe('Space key handlers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(permitsTarget?: (target: EventTarget | null) => boolean) {
    const gesture = createSpaceGesture();
    const onTap = vi.fn();
    const handlers = createSpaceKeyHandlers(gesture, onTap, permitsTarget);
    const down = (target: EventTarget, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key: ' ', cancelable: true, ...init });
      Object.defineProperty(event, 'target', { value: target });
      handlers.keyDown(event);
      return event;
    };
    const up = (target: EventTarget, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keyup', { key: ' ', cancelable: true, ...init });
      Object.defineProperty(event, 'target', { value: target });
      handlers.keyUp(event);
      return event;
    };
    return { gesture, onTap, down, up };
  }

  it('a tap plays or pauses on key-up, not on key-down', () => {
    const { onTap, down, up } = setup();
    const pressed = down(document.body);
    expect(pressed.defaultPrevented).toBe(true);
    expect(onTap).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    up(document.body);
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it('uses the editor pointer handoff for both halves of a Space tap', () => {
    const button = document.createElement('button');
    let ownsSpace = true;
    const { down, up, onTap } = setup((target) => ownsSpace && target === button);
    expect(down(button).defaultPrevented).toBe(true);
    expect(down(button, { repeat: true }).defaultPrevented).toBe(true);
    expect(up(button).defaultPrevented).toBe(true);
    expect(onTap).toHaveBeenCalledOnce();

    ownsSpace = false;
    expect(down(button).defaultPrevented).toBe(false);
    expect(up(button).defaultPrevented).toBe(false);
    expect(onTap).toHaveBeenCalledOnce();
  });

  it('a hold does not play', () => {
    const { onTap, down, up, gesture } = setup();
    down(document.body);
    vi.advanceTimersByTime(300);
    expect(gesture.isHolding()).toBe(true);
    down(document.body, { repeat: true });
    up(document.body);
    expect(onTap).not.toHaveBeenCalled();
  });

  it('a repeated-key flood still produces one tap toggle', () => {
    const { onTap, down, up } = setup();
    down(document.body);
    for (let repeat = 0; repeat < 8; repeat += 1) down(document.body, { repeat: true });
    up(document.body);
    expect(onTap).toHaveBeenCalledTimes(1);
  });

  it('Space in a text field types a space: nothing is prevented and nothing plays', () => {
    const { onTap, down, up, gesture } = setup();
    for (const field of [
      document.createElement('input'),
      document.createElement('textarea'),
      editableDiv(),
    ]) {
      document.body.append(field);
      const pressed = down(field);
      expect(pressed.defaultPrevented).toBe(false);
      expect(gesture.isDown()).toBe(false);
      vi.advanceTimersByTime(400);
      expect(gesture.isHolding()).toBe(false);
      const released = up(field);
      expect(released.defaultPrevented).toBe(false);
    }
    expect(onTap).not.toHaveBeenCalled();
  });

  it('typing "a b" into a title keeps the space', () => {
    const { onTap, down } = setup();
    const title = document.createElement('input');
    document.body.append(title);
    title.focus();
    let value = '';
    for (const key of ['a', ' ', 'b']) {
      if (key === ' ') {
        if (!down(title).defaultPrevented) value += ' ';
      } else value += key;
    }
    expect(value).toBe('a b');
    expect(onTap).not.toHaveBeenCalled();
  });

  for (const modifier of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey'] as const) {
    it(`Space with ${modifier} does nothing: no play, no hold, nothing prevented`, () => {
      const { onTap, down, up, gesture } = setup();
      const pressed = down(document.body, { [modifier]: true });
      expect(pressed.defaultPrevented).toBe(false);
      expect(gesture.isDown()).toBe(false);
      vi.advanceTimersByTime(400);
      expect(gesture.isHolding()).toBe(false);
      up(document.body);
      expect(onTap).not.toHaveBeenCalled();
    });
  }

  it('hasKeyModifier sees each modifier and none', () => {
    const none = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };
    expect(hasKeyModifier(none)).toBe(false);
    for (const modifier of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey'] as const)
      expect(hasKeyModifier({ ...none, [modifier]: true })).toBe(true);
  });

  it('a focused button keeps Space for itself', () => {
    const { onTap, down, up } = setup();
    const button = document.createElement('button');
    document.body.append(button);
    expect(down(button).defaultPrevented).toBe(false);
    up(button);
    expect(onTap).not.toHaveBeenCalled();
  });

  it('selected clip Space reaches playback while unselected clip Space remains selection-owned', () => {
    const { gesture, onTap, down, up } = setup();
    const clip = document.createElement('div');
    clip.setAttribute('role', 'button');
    clip.setAttribute('aria-roledescription', 'timeline clip');
    clip.setAttribute('aria-pressed', 'true');
    clip.setAttribute('data-clip-id', 'clip-1');
    const pressed = down(clip);
    expect(pressed.defaultPrevented).toBe(true);
    up(clip);
    expect(onTap).toHaveBeenCalledTimes(1);

    onTap.mockClear();
    clip.setAttribute('aria-pressed', 'false');
    expect(down(clip).defaultPrevented).toBe(false);
    expect(gesture.isDown()).toBe(false);
    expect(onTap).not.toHaveBeenCalled();
  });

  it('does not start on IME or repeated Space and cancels if a modifier appears on release', () => {
    const { gesture, onTap, down, up } = setup();
    const composing = down(document.body, { isComposing: true });
    expect(composing.defaultPrevented).toBe(false);
    expect(gesture.isDown()).toBe(false);
    down(document.body);
    down(document.body, { repeat: true });
    expect(gesture.isDown()).toBe(true);
    up(document.body, { shiftKey: true });
    expect(gesture.isDown()).toBe(false);
    expect(onTap).not.toHaveBeenCalled();
  });
});

describe('double-click in the Monitor', () => {
  it('returns to Fit on the background in any tool', () => {
    for (const tool of ['select', 'hand'] as const)
      expect(doubleClickReturnsToFit({ tool, onElement: false, onControl: false })).toBe(true);
  });

  it('with Select, a double-click on an element keeps its own meaning', () => {
    expect(doubleClickReturnsToFit({ tool: 'select', onElement: true, onControl: false })).toBe(
      false,
    );
    expect(doubleClickReturnsToFit({ tool: 'hand', onElement: true, onControl: false })).toBe(true);
  });

  it('a double-click on a control belongs to the control', () => {
    for (const tool of ['select', 'hand'] as const)
      expect(doubleClickReturnsToFit({ tool, onElement: false, onControl: true })).toBe(false);
  });
});

describe('Monitor cursor', () => {
  it('shows an open hand for the Hand and a closed hand while dragging', () => {
    expect(monitorCursor('select', false)).toBe('default');
    expect(monitorCursor('hand', false)).toBe('grab');
    expect(monitorCursor('hand', true)).toBe('grabbing');
    expect(monitorCursor('select', true)).toBe('grabbing');
  });
});
