/** Keeps pointer-retained focus distinct from deliberate keyboard navigation. */
export const POINTER_FOCUS_ATTRIBUTE = 'data-joy-pointer-focus';

const FOCUS_TARGETS =
  'button, a[href], area[href], summary, input, [tabindex], [role="button"], ' +
  '[role="checkbox"], [role="radio"], [role="switch"], [role="tab"], ' +
  '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], ' +
  '[role="option"], [role="link"], [role="slider"], [role="treeitem"], [role="combobox"]';
const NAVIGATION_KEYS = new Set([
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Escape',
  'Enter',
  'F6',
]);

function eventElement(target: EventTarget | null, doc: Document): Element | undefined {
  const node = target as Node | null;
  if (node?.nodeType !== 1 || node.ownerDocument !== doc) return;
  return node as Element;
}

function pointerFocusTarget(target: EventTarget | null, doc: Document): Element | undefined {
  const element = eventElement(target, doc);
  if (element === undefined) return;
  const control = element.closest(FOCUS_TARGETS);
  if (control === null || control.matches(':disabled, [inert], [aria-disabled="true"]')) return;
  // Text entry keeps its normal field focus. Monitor transform graphics have
  // their own protected keyboard cue and are not button-focus paint.
  if (control.matches('textarea, select, .monitor-canvas-wrap')) return;
  if (control.closest('[inert], textarea, select, [role="textbox"], [role="searchbox"]')) return;
  const editable = control.closest('[contenteditable]');
  if (editable !== null && editable.getAttribute('contenteditable') !== 'false') return;
  if (
    control.tagName === 'INPUT' &&
    !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color'].includes(
      (control as HTMLInputElement).type,
    )
  )
    return;
  return control;
}

type PointerInput = Pick<PointerEvent, 'target' | 'isTrusted' | 'button'>;
type ClickInput = Pick<MouseEvent, 'target' | 'isTrusted' | 'detail'>;
type NavigationInput = Pick<KeyboardEvent, 'key' | 'isComposing'>;

/** Exported at the event boundary so deterministic tests need no fake trusted DOM events. */
export function createPointerFocusOwner(doc: Document) {
  let retained: Element | undefined;
  let pending: Element | undefined;
  let clicked = false;
  const Observer = doc.defaultView?.MutationObserver;
  const observer =
    Observer === undefined
      ? undefined
      : new Observer((records) => {
          if (retained === undefined) return;
          if (
            !retained.isConnected ||
            records.some((record) =>
              Array.from(record.removedNodes).some(
                (node) => node === retained || node.contains(retained ?? null),
              ),
            )
          )
            clearRetained();
        });

  function clearRetained() {
    retained?.removeAttribute(POINTER_FOCUS_ATTRIBUTE);
    retained = undefined;
    clicked = false;
    observer?.disconnect();
  }
  function retain(target: Element) {
    if (target === retained) return;
    clearRetained();
    retained = target;
    retained.setAttribute(POINTER_FOCUS_ATTRIBUTE, '');
    // Observe only the ancestor chain, not every descendant mutation while
    // playback is running. Removal/reparenting retires the same DOM identity.
    for (let parent = target.parentNode; parent !== null; parent = parent.parentNode) {
      observer?.observe(parent, { childList: true });
    }
  }
  function focusedTarget(): Element | undefined {
    if (
      retained !== undefined &&
      (!retained.isConnected ||
        doc.activeElement !== retained ||
        retained.matches(':disabled, [inert], [aria-disabled="true"]') ||
        retained.closest('[inert]') !== null)
    )
      clearRetained();
    return retained;
  }
  function clear() {
    pending = undefined;
    clearRetained();
  }
  return {
    pointerDown(event: PointerInput) {
      if (!event.isTrusted || event.button !== 0) return;
      pending = pointerFocusTarget(event.target, doc);
      if (pending !== undefined && doc.activeElement === pending) retain(pending);
    },
    pointerEnd() {
      pending = undefined;
    },
    click(event: ClickInput) {
      pending = undefined;
      if (!event.isTrusted || event.detail === 0) return;
      const target = pointerFocusTarget(event.target, doc);
      if (target === undefined || doc.activeElement !== target) return;
      retain(target);
      clicked = true;
    },
    focusIn(event: Pick<FocusEvent, 'target'>) {
      const target = eventElement(event.target, doc);
      if (pending !== undefined && target === pending) retain(pending);
      else if (target !== retained) clear();
    },
    focusOut(event: Pick<FocusEvent, 'target'>) {
      if (event.target === retained) clearRetained();
    },
    keyDown(event: NavigationInput) {
      if (!event.isComposing && NAVIGATION_KEYS.has(event.key)) clear();
    },
    focusedTarget,
    clickedTarget(): Element | undefined {
      const target = focusedTarget();
      return clicked ? target : undefined;
    },
    clear,
    dispose: clear,
  };
}

interface Installation {
  readonly owner: ReturnType<typeof createPointerFocusOwner>;
  readonly detach: () => void;
  references: number;
}
const installations = new WeakMap<Document, Installation>();

/** One shared owner per document covers React roots, portals and the library. */
export function installPointerFocusModality(doc: Document): () => void {
  let installation = installations.get(doc);
  if (installation === undefined) {
    const owner = createPointerFocusOwner(doc);
    const onVisibilityChange = () => {
      if (doc.visibilityState === 'hidden') owner.clear();
    };
    doc.addEventListener('pointerdown', owner.pointerDown, true);
    doc.addEventListener('pointerup', owner.pointerEnd, true);
    doc.addEventListener('pointercancel', owner.pointerEnd, true);
    doc.addEventListener('click', owner.click, true);
    doc.addEventListener('focusin', owner.focusIn, true);
    doc.addEventListener('focusout', owner.focusOut, true);
    doc.addEventListener('keydown', owner.keyDown, true);
    doc.addEventListener('visibilitychange', onVisibilityChange);
    doc.defaultView?.addEventListener('blur', owner.clear);
    installation = {
      owner,
      references: 0,
      detach() {
        doc.removeEventListener('pointerdown', owner.pointerDown, true);
        doc.removeEventListener('pointerup', owner.pointerEnd, true);
        doc.removeEventListener('pointercancel', owner.pointerEnd, true);
        doc.removeEventListener('click', owner.click, true);
        doc.removeEventListener('focusin', owner.focusIn, true);
        doc.removeEventListener('focusout', owner.focusOut, true);
        doc.removeEventListener('keydown', owner.keyDown, true);
        doc.removeEventListener('visibilitychange', onVisibilityChange);
        doc.defaultView?.removeEventListener('blur', owner.clear);
        owner.dispose();
      },
    };
    installations.set(doc, installation);
  }
  const current = installation;
  current.references += 1;
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    current.references -= 1;
    if (current.references !== 0) return;
    current.detach();
    installations.delete(doc);
  };
}

/** A Space handoff is valid only for the still-focused, actually pointer-clicked target. */
export function pointerClickedFocusTarget(doc: Document): Element | undefined {
  return installations.get(doc)?.owner.clickedTarget();
}
