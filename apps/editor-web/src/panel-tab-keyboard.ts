import type { KeyboardEvent } from 'react';

/** Automatic tab activation, shared by Dockview and the sections inside a panel. */
export function navigatePanelTabs(event: KeyboardEvent<HTMLButtonElement>): void {
  const { currentTarget, key } = event;
  if (event.defaultPrevented || event.nativeEvent.isComposing) return;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.repeat && (key === 'Enter' || key === ' ')) {
    event.preventDefault();
    return;
  }
  const list = currentTarget.closest('[role="tablist"]');
  if (list === null) return;
  const vertical = list.getAttribute('aria-orientation') === 'vertical';
  const isStepKey = vertical
    ? key === 'ArrowUp' || key === 'ArrowDown'
    : key === 'ArrowLeft' || key === 'ArrowRight';
  if (!isStepKey && key !== 'Home' && key !== 'End') return;
  const tabs = Array.from(list.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).filter(
    (tab) => tab.closest('[role="tablist"]') === list && canFocusPanelControl(tab),
  );
  const current = tabs.indexOf(currentTarget);
  if (current < 0) return;
  const rtl = !vertical && getComputedStyle(list).direction === 'rtl';
  const forward = vertical ? key === 'ArrowDown' : key === 'ArrowRight';
  const step = (forward ? 1 : -1) * (rtl ? -1 : 1);
  const next =
    key === 'Home'
      ? tabs[0]
      : key === 'End'
        ? tabs.at(-1)
        : tabs[(current + step + tabs.length) % tabs.length];
  if (next === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  if (next !== currentTarget) {
    next.focus();
    next.click();
  }
}

function canFocusPanelControl(element: HTMLElement): boolean {
  return (
    !element.matches(':disabled,[aria-disabled="true"]') &&
    element.getClientRects().length > 0 &&
    element.closest('[hidden],[inert],[aria-hidden="true"]') === null &&
    getComputedStyle(element).visibility !== 'hidden'
  );
}

/** F6 needs an entry point in the destination body, even if it has no active section. */
export function focusPanelEntry(root: HTMLElement): void {
  const candidates = Array.from(
    root.querySelectorAll<HTMLElement>(
      'button, a[href], input, select, textarea, summary, [role="combobox"], [tabindex]',
    ),
  ).filter((element) => element.tabIndex >= 0 && canFocusPanelControl(element));
  const section = candidates.find((candidate) =>
    candidate.matches('[role="tab"][aria-selected="true"]'),
  );
  for (const target of [...(section === undefined ? [] : [section]), ...candidates]) {
    target.focus({ preventScroll: true });
    if (root.ownerDocument.activeElement === target) return;
  }
  root.tabIndex = -1;
  root.focus({ preventScroll: true });
}
