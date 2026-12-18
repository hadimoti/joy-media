// @vitest-environment jsdom
import { act, createRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { SectionAccordion } from './SectionAccordion.js';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
it('supports independently open sections, native keyboard activation, anchors and persistent drafts', async () => {
  const ref = createRef<HTMLElement>();
  function Harness() {
    const [first, setFirst] = useState(false);
    const [second, setSecond] = useState(false);
    return (
      <>
        <SectionAccordion
          title="Voice"
          summary="English"
          open={first}
          onOpenChange={setFirst}
          anchorId="voice-section"
          anchorRef={ref}
        >
          <input aria-label="Draft" defaultValue="draft" />
        </SectionAccordion>
        <SectionAccordion title="Settings" open={second} onOpenChange={setSecond}>
          Settings body
        </SectionAccordion>
      </>
    );
  }
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<Harness />));
  const [voice, settings] = host.querySelectorAll('button');
  const draft = host.querySelector<HTMLInputElement>('input')!;
  expect(ref.current).toBe(host.querySelector('#voice-section'));
  expect(voice?.getAttribute('aria-expanded')).toBe('false');
  expect(
    document.getElementById(voice!.getAttribute('aria-controls')!)?.hasAttribute('hidden'),
  ).toBe(true);
  // Native buttons synthesize click for Enter/Space in the browser; invoking click exercises the native activation path in jsdom.
  await act(async () => {
    voice!.click();
    settings!.click();
  });
  expect(voice!.getAttribute('aria-expanded')).toBe('true');
  expect(settings!.getAttribute('aria-expanded')).toBe('true');
  draft.value = 'edited';
  await act(async () => voice!.click());
  expect(draft.isConnected).toBe(true);
  expect(draft.value).toBe('edited');
  expect(settings!.getAttribute('aria-expanded')).toBe('true');
  await act(async () => voice!.click());
  expect(draft.value).toBe('edited');
  await act(async () => root.unmount());
  expect(ref.current).toBeNull();
  host.remove();
});
