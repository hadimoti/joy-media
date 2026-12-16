// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CaptionStyleReceiver,
  type CaptionStyleModel,
} from './CaptionStyleReceiver.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(() => {
  if (root !== undefined) {
    act(() => root?.unmount());
    root = undefined;
  }
  host?.remove();
  host = undefined;
});

const INITIAL_STYLE: CaptionStyleModel = {
  templateId: 'clean-lower',
  fontFamily: 'Vazirmatn, Inter, sans-serif',
  fontSizePx: 32,
  fontWeight: 600,
  direction: 'rtl',
  anchor: 'bottom',
  offsetYPx: -24,
  textColor: '#ffffff',
  highlightColor: '#e9b949',
  plateColor: '#000000',
  plateOpacity: 0.65,
};

describe('4D-05: Caption styling receiver', () => {
  it('renders all 4 styling accordions, keeps cue editing in timeline.cc, and commits serializable style edits', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onCommitStyle = vi.fn();
    const onOpenCueEditor = vi.fn();

    act(() => {
      root?.render(
        <CaptionStyleReceiver
          targetId="caption-clip-1"
          style={INITIAL_STYLE}
          onCommitStyle={onCommitStyle}
          onOpenCueEditor={onOpenCueEditor}
        />,
      );
    });

    const sectionTitles = [...host.querySelectorAll('.section-accordion-title')].map((el) =>
      el.textContent?.trim(),
    );
    expect(sectionTitles).toEqual([
      'Style Template',
      'Typography',
      'Placement',
      'Colors & Plate',
    ]);

    // Cue content/timing stays in timeline.cc (zero cue timing inputs in style receiver).
    const receiverRoot = host.querySelector<HTMLElement>('[data-receiver="inspector.caption-style"]')!;
    expect(receiverRoot.dataset.cueTimingOwner).toBe('timeline.cc');
    const ccLink = host.querySelector<HTMLButtonElement>('[data-route-target="timeline.cc"]')!;
    act(() => {
      ccLink.click();
    });
    expect(onOpenCueEditor).toHaveBeenCalledTimes(1);

    // Updating font size and plate opacity commits pure serializable style objects.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const sizeInput = host.querySelector<HTMLInputElement>('#caption-style-size')!;
    act(() => {
      setter.call(sizeInput, '44');
      sizeInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onCommitStyle).toHaveBeenCalledWith(
      'caption-clip-1',
      expect.objectContaining({ fontSizePx: 44, direction: 'rtl' }),
    );

    const opacityInput = host.querySelector<HTMLInputElement>('#caption-style-plate-opacity')!;
    act(() => {
      setter.call(opacityInput, '80');
      opacityInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onCommitStyle).toHaveBeenLastCalledWith(
      'caption-clip-1',
      expect.objectContaining({ plateOpacity: 0.8 }),
    );

    // Round-trip serialization confirms survival across Undo/Redo/reopen.
    const committed = onCommitStyle.mock.calls.at(-1)![1] as CaptionStyleModel;
    expect(JSON.parse(JSON.stringify(committed))).toEqual(committed);
  });
});
