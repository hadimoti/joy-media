// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TextContentReceiver } from './TextContentReceiver.js';

const receiversCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'receivers.css'),
  'utf8',
);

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

describe('4D-01: Text content receiver with bidi editing preserved', () => {
  it('edits Persian/Arabic/English copy with IME composition safety, preserves handoff drafts, and separates Create -> Text presets', () => {
    expect(receiversCss).toContain('background: #000000;');
    expect(receiversCss).toContain(':focus-visible:not([data-joy-pointer-focus])');
    expect(receiversCss).toContain('.section-accordion-content[hidden]');

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onCommitText = vi.fn();
    const onDraftChange = vi.fn();
    const onOpenCreateTextPresets = vi.fn();

    act(() => {
      root?.render(
        <TextContentReceiver
          target={{ objectId: 'text-obj-1', text: 'Original Title', direction: 'auto' }}
          initialDraft={{
            objectId: 'text-obj-1',
            text: 'Draft survived handoff',
            direction: 'rtl',
          }}
          onDraftChange={onDraftChange}
          onCommitText={onCommitText}
          onOpenCreateTextPresets={onOpenCreateTextPresets}
        />,
      );
    });

    const textarea = host.querySelector<HTMLTextAreaElement>('#receiver-text-content-input')!;
    expect(textarea.value).toBe('Draft survived handoff');
    expect(textarea.getAttribute('dir')).toBe('rtl');

    // During IME composition, intermediate keystrokes update draft ONLY (never commit partial composition).
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      setter.call(textarea, 'سل');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onCommitText).not.toHaveBeenCalled();

    // On compositionend, finalized Persian text commits cleanly with direction preserved.
    act(() => {
      setter.call(textarea, 'سلام دنیا');
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    expect(onCommitText).toHaveBeenCalledTimes(1);
    expect(onCommitText).toHaveBeenCalledWith('text-obj-1', {
      text: 'سلام دنیا',
      direction: 'rtl',
    });

    // Text creation stays explicitly separate in Create -> Text (`create.text`).
    const createBtn = host.querySelector<HTMLButtonElement>('[data-route-target="create.text"]')!;
    act(() => {
      createBtn.click();
    });
    expect(onOpenCreateTextPresets).toHaveBeenCalledTimes(1);
  });
});
