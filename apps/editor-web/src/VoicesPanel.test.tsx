// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoicesPanel } from './VoicesPanel.js';

const voicesCss = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'VoicesPanel.css'),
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

describe('1C.2-05: Compact Record and Generate Voices surface', () => {
  it('renders black controls, honest Setup required -> Settings link, and zero embedded install prose', () => {
    expect(voicesCss).toContain('background: #000000;');
    expect(voicesCss).toContain(':focus-visible:not([data-joy-pointer-focus])');

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onOpenSettings = vi.fn();

    act(() => {
      root?.render(
        <VoicesPanel
          runtimeStatus="setup-required"
          onOpenRuntimeSettings={onOpenSettings}
          onGenerateSpeech={vi.fn()}
        />,
      );
    });

    expect(
      host.querySelector('[data-voices-runtime-status="setup-required"]')?.textContent,
    ).toContain('Setup required');
    expect(host.textContent).not.toMatch(/pip install|conda|python -m|download weights/i);

    const settingsBtn = host.querySelector<HTMLButtonElement>('.voices-settings-link')!;
    act(() => {
      settingsBtn.click();
    });
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(host.querySelector<HTMLButtonElement>('.voices-primary-btn')?.disabled).toBe(true);
  });

  it('supports EN/FA IME text, consent gate, actionable errors, Record toggle, and shared AssetCardAudition cards', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onGenerateSpeech = vi.fn();
    const onToggleRecording = vi.fn();

    act(() => {
      root?.render(
        <VoicesPanel
          runtimeStatus="ready"
          errorMessage="Voice model timed out; retry from Settings."
          onOpenRuntimeSettings={vi.fn()}
          onToggleRecording={onToggleRecording}
          onGenerateSpeech={onGenerateSpeech}
          referenceCard={{
            assetId: 'ref-voice-1',
            name: 'Host Reference',
            source: {
              owner: Symbol('voices-ref'),
              key: 'ref-voice-1',
              duration: 5,
              resolve: async () => ({ url: 'blob:ref', revoke: () => {} }),
            },
          }}
          resultCards={[
            {
              assetId: 'gen-take-1',
              name: 'Persian Intro Take 1',
              source: {
                owner: Symbol('voices-gen'),
                key: 'gen-take-1',
                duration: 4,
                resolve: async () => ({ url: 'blob:gen', revoke: () => {} }),
              },
            },
          ]}
        />,
      );
    });

    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Voice model timed out');
    expect(host.querySelector('[data-voices-group="reference"]')).not.toBeNull();
    expect(host.querySelector('[data-voices-group="results"]')).not.toBeNull();

    const textarea = host.querySelector<HTMLTextAreaElement>('.voices-script-input')!;
    const consent = host.querySelector<HTMLInputElement>('.voices-consent-checkbox')!;
    const submit = host.querySelector<HTMLButtonElement>('.voices-primary-btn')!;

    // Still disabled before text + consent.
    expect(submit.disabled).toBe(true);

    // Simulate IME composition in Persian: disabled during active composition, enabled on compositionend + consent.
    act(() => {
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(textarea, 'سلام به همه');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(submit.disabled).toBe(true);

    act(() => {
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      consent.click();
    });
    expect(submit.disabled).toBe(false);

    act(() => {
      submit.click();
    });
    expect(onGenerateSpeech).toHaveBeenCalledWith(
      expect.objectContaining({
        text: 'سلام به همه',
        consentAcknowledged: true,
      }),
    );

    // Switch to Record mode and trigger recording.
    const recordTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (tab) => tab.textContent === 'Record',
    )!;
    act(() => {
      recordTab.click();
    });
    const recBtn = host.querySelector<HTMLButtonElement>('.voices-primary-btn')!;
    act(() => {
      recBtn.click();
    });
    expect(onToggleRecording).toHaveBeenCalledTimes(1);
  });

  it('keeps dir="auto" and updates lang when switching to Persian unless direction is explicitly overridden', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    act(() => {
      root?.render(
        <VoicesPanel
          runtimeStatus="ready"
          onOpenRuntimeSettings={vi.fn()}
          onGenerateSpeech={vi.fn()}
        />,
      );
    });

    const textarea = host.querySelector<HTMLTextAreaElement>('.voices-script-input')!;
    expect(textarea.getAttribute('dir')).toBe('auto');
    expect(textarea.getAttribute('lang')).toBe('en-US');

    // Open Speech language AccessibleSelect and pick Persian (FA).
    const langTrigger = host.querySelector<HTMLButtonElement>('#voices-language-select')!;
    act(() => {
      langTrigger.click();
    });
    const faOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes('Persian (FA)'),
    )!;
    act(() => {
      faOption.click();
    });

    expect(textarea.getAttribute('dir')).toBe('auto');
    expect(textarea.getAttribute('lang')).toBe('fa-IR');

    // Explicit direction override via Text direction selector still works.
    const dirTrigger = host.querySelector<HTMLButtonElement>('#voices-direction-select')!;
    act(() => {
      dirTrigger.click();
    });
    const rtlOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (el) => el.textContent?.trim() === 'RTL',
    )!;
    act(() => {
      rtlOption.click();
    });

    expect(textarea.getAttribute('dir')).toBe('rtl');
  });

  it('preserves selected Persian voice presets such as hadi-persian when switching language', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const onGenerateSpeech = vi.fn();

    act(() => {
      root?.render(
        <VoicesPanel
          runtimeStatus="ready"
          voiceOptions={[
            { value: 'hadi-persian', label: 'Hadi Persian' },
            { value: 'chatterbox-fa', label: 'Chatterbox Persian' },
            { value: 'kokoro-en', label: 'Kokoro English' },
          ]}
          onOpenRuntimeSettings={vi.fn()}
          onGenerateSpeech={onGenerateSpeech}
        />,
      );
    });

    const langTrigger = host.querySelector<HTMLButtonElement>('#voices-language-select')!;
    act(() => {
      langTrigger.click();
    });
    const faOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes('Persian (FA)'),
    )!;
    act(() => {
      faOption.click();
    });

    const voiceTrigger = host.querySelector<HTMLButtonElement>('#voices-voice-select')!;
    expect(voiceTrigger.textContent).toContain('Hadi Persian');

    // Switching to English should switch away from the Persian preset to English.
    act(() => {
      langTrigger.click();
    });
    const enOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
      el.textContent?.includes('English (EN)'),
    )!;
    act(() => {
      enOption.click();
    });
    expect(voiceTrigger.textContent).toContain('Kokoro English');
  });
});
