// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpeechLibraryReference } from './speech-library-reference.js';
import type { DesktopProviderProfile } from './desktop-client.js';
import {
  SpeechGenerationPanel,
  type SpeechGenerationPanelProps,
  type SpeechGenerationResult,
} from './SpeechGenerationPanel.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const readyModels = [
  { modelId: 'faster-whisper-large-v3-turbo', state: 'preflight-ready' },
  { modelId: 'kokoro-82m', state: 'preflight-ready' },
  { modelId: 'chatterbox-en', state: 'preflight-ready' },
  { modelId: 'chatterbox-fa', state: 'preflight-ready' },
] as const;

const assets = [
  { id: 'asset-voice-one', label: 'Narration reference' },
  { id: 'asset-music', label: 'Music bed' },
] as const;

function makeProps(
  overrides: Partial<SpeechGenerationPanelProps> = {},
): SpeechGenerationPanelProps {
  return {
    modelStatus: readyModels,
    referenceAssets: assets,
    onGenerate: async () => ({ availability: 'ready' }),
    onAddCaptions: () => undefined,
    onOpenLocalAssets: () => undefined,
    ...overrides,
  };
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

async function render(props: SpeechGenerationPanelProps) {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<SpeechGenerationPanel {...props} />));
  return container;
}

async function clickButton(name: string) {
  const button = [...(container?.querySelectorAll('button') ?? [])].find(
    (candidate) =>
      candidate.textContent?.trim() === name || candidate.getAttribute('aria-label') === name,
  );
  if (button === undefined) throw new Error(`button not found: ${name}`);
  await act(async () => button.click());
}

async function setCheckbox(labelText: string, checked = true) {
  const label = [...(container?.querySelectorAll('label') ?? [])].find((candidate) =>
    candidate.textContent?.includes(labelText),
  );
  const input = label?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (input === null || input === undefined) throw new Error(`checkbox not found: ${labelText}`);
  await act(async () => {
    if (input.checked !== checked) input.click();
  });
}

async function setValue(
  element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
) {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : element instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  if (setter === undefined) throw new Error('native value setter unavailable');
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
});

describe('SpeechGenerationPanel', () => {
  it('imports a library reference into the project, selects it, and requires fresh consent', async () => {
    const selected = {
      id: `joylib-${'a'.repeat(64)}`,
      label: 'Voice.wav',
      sha256: 'a'.repeat(64),
      bytes: 8,
      mimeType: 'audio/wav',
    };
    const onGenerate = vi.fn<SpeechGenerationPanelProps['onGenerate']>(async () => ({
      availability: 'ready' as const,
    }));
    const onImport = vi.fn(async (_reference: SpeechLibraryReference) => ({
      id: selected.id,
      label: selected.label,
    }));
    const onLoad = async () => [selected];
    function Harness() {
      const [projectRefs, setProjectRefs] = useState<readonly { id: string; label: string }[]>([]);
      return (
        <SpeechGenerationPanel
          {...makeProps({ referenceAssets: projectRefs, onGenerate })}
          onLoadLibraryReferences={onLoad}
          onImportLibraryReference={async (ref) => {
            const value = await onImport(ref);
            setProjectRefs([value]);
            return value;
          }}
        />
      );
    }
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));
    const view = container;
    await setValue(view.querySelector<HTMLSelectElement>('select[name="language"]')!, 'fa-IR');
    await setValue(view.querySelector<HTMLTextAreaElement>('textarea[name="text"]')!, 'سلام');
    await setCheckbox('permission', true);
    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="libraryReference"]')!,
      selected.id,
    );
    await clickButton('Import reference');
    expect(onImport).toHaveBeenCalledWith(selected);
    expect(view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]')?.value).toBe(
      selected.id,
    );
    const consent = view.querySelector<HTMLInputElement>('.speech-consent-group input')!;
    expect(consent.checked).toBe(false);
    expect(onGenerate).not.toHaveBeenCalled();
    await setCheckbox('permission', true);
    await act(async () => view.querySelector<HTMLFormElement>('form')!.requestSubmit());
    expect(onGenerate).toHaveBeenCalledOnce();
    expect(onGenerate.mock.calls[0]?.[0]).toMatchObject({
      route: 'local',
      options: {
        referenceAssetId: selected.id,
        consent: { acknowledged: true, purpose: 'general' },
      },
    });
  });

  it('keeps existing selection and denies generation when a library import fails', async () => {
    const selected = {
      id: `joylib-${'a'.repeat(64)}`,
      label: 'Voice.wav',
      sha256: 'a'.repeat(64),
      bytes: 8,
      mimeType: 'audio/wav',
    };
    const onGenerate = vi.fn<SpeechGenerationPanelProps['onGenerate']>(async () => ({
      availability: 'ready' as const,
    }));
    const view = await render(
      makeProps({
        onGenerate,
        onLoadLibraryReferences: async () => [selected],
        onImportLibraryReference: async () => {
          throw new Error('The library audio changed.');
        },
      }),
    );
    await setValue(view.querySelector<HTMLSelectElement>('select[name="language"]')!, 'fa-IR');
    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]')!,
      'asset-voice-one',
    );
    await setCheckbox('permission', true);
    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="libraryReference"]')!,
      selected.id,
    );
    await clickButton('Import reference');
    expect(view.querySelector('[role="alert"]')?.textContent).toContain('audio changed');
    expect(view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]')?.value).toBe(
      'asset-voice-one',
    );
    expect(view.querySelector<HTMLInputElement>('.speech-consent-group input')?.checked).toBe(
      false,
    );
    expect(onGenerate).not.toHaveBeenCalled();
  });

  it('selects a compatible ready engine when the default engine needs setup', async () => {
    const view = await render(
      makeProps({
        modelStatus: [
          { modelId: 'faster-whisper-large-v3-turbo', state: 'preflight-ready' },
          { modelId: 'kokoro-82m', state: 'setup-required' },
          { modelId: 'chatterbox-en', state: 'preflight-ready' },
          { modelId: 'chatterbox-fa', state: 'incompatible' },
        ],
      }),
    );
    const engine = view.querySelector<HTMLSelectElement>('select[name="engine"]')!;
    expect(engine.value).toBe('chatterbox-en');
    expect([...engine.options].map((option) => option.value)).not.toContain('chatterbox-fa');
  });

  it('switches language and hides engines that do not support the selected language', async () => {
    const view = await render(makeProps());
    let options = [...view.querySelectorAll<HTMLSelectElement>('select[name="engine"] option')].map(
      (option) => option.textContent,
    );
    expect(options.join(' ')).toContain('Kokoro 82M');
    expect(options.join(' ')).toContain('Chatterbox English');
    expect(options.join(' ')).not.toContain('Chatterbox Persian');

    const language = view.querySelector<HTMLSelectElement>('select[name="language"]');
    expect(language).not.toBeNull();
    await act(async () => {
      language!.value = 'fa-IR';
      language!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    options = [...view.querySelectorAll<HTMLSelectElement>('select[name="engine"] option')].map(
      (option) => option.textContent,
    );
    expect(options.join(' ')).toContain('Chatterbox Persian');
    expect(options.join(' ')).not.toContain('Kokoro 82M');
    expect(options.join(' ')).not.toContain('Chatterbox English');
    expect(view.textContent).toContain('Chatterbox Persian Expressive by Ramin Mahmoodi');
    expect(view.textContent).toContain('MIT License (commercial-eligible)');
    expect(view.textContent).not.toContain('CC-BY-NC-4.0');
    expect(view.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    const textarea = view.querySelector<HTMLTextAreaElement>('textarea');
    expect(textarea?.dir).toBe('auto');
    expect(textarea?.lang).toBe('fa-IR');
  });

  it('keeps dir="auto" and lang="fa-IR" on the Text to speak textarea when Chatterbox Persian is selected', async () => {
    const view = await render(makeProps());
    const textarea = view.querySelector<HTMLTextAreaElement>('textarea[name="text"]')!;
    expect(textarea.getAttribute('dir')).toBe('auto');
    expect(textarea.getAttribute('lang')).toBe('en-US');

    await setValue(view.querySelector<HTMLSelectElement>('select[name="language"]')!, 'fa-IR');
    expect(view.querySelector<HTMLSelectElement>('select[name="engine"]')?.value).toBe(
      'chatterbox-fa',
    );
    expect(textarea.getAttribute('dir')).toBe('auto');
    expect(textarea.getAttribute('dir')).not.toBe('rtl');
    expect(textarea.getAttribute('lang')).toBe('fa-IR');

    await setValue(textarea, 'سلام دنیا');
    expect(textarea.getAttribute('dir')).toBe('auto');
    expect(textarea.getAttribute('lang')).toBe('fa-IR');
  });

  it('labels passed preflight without claiming inference readiness and gives local setup guidance', async () => {
    const view = await render(
      makeProps({
        modelStatus: [
          { modelId: 'faster-whisper-large-v3-turbo', state: 'setup-required' },
          { modelId: 'kokoro-82m', state: 'preflight-ready' },
        ],
      }),
    );

    expect(view.textContent).toContain('Kokoro 82M');
    expect(
      view.querySelector<HTMLOptionElement>('option[value="kokoro-82m"]')?.textContent,
    ).toContain('Preflight passed');
    expect(view.textContent).toContain('Speech-to-text setup required');
    expect(view.textContent?.toLowerCase()).toContain('local assets');
    expect(view.textContent).toContain('saved custom setup');
  });

  it('distinguishes an unavailable local Worker from a model that needs setup', async () => {
    const view = await render(
      makeProps({
        modelStatus: [
          { modelId: 'faster-whisper-large-v3-turbo', state: 'unavailable' },
          { modelId: 'kokoro-82m', state: 'preflight-ready' },
        ],
      }),
    );

    expect(view.textContent).toContain('Local Worker unavailable');
    expect(view.textContent).not.toContain('Speech-to-text setup required');
  });

  it('shows persisted speech capabilities as last-observed and keeps engines disabled', async () => {
    const view = await render(
      makeProps({
        modelStatus: [
          {
            modelId: 'faster-whisper-large-v3-turbo',
            state: 'last-observed',
            lastObservedState: 'preflight-ready',
            lastObservedAt: '2000-01-01T00:00:00.000Z',
          },
          { modelId: 'kokoro-82m', state: 'last-observed', lastObservedState: 'preflight-ready' },
        ],
      }),
    );

    const engine = view.querySelector<HTMLSelectElement>('select[name="engine"]');
    expect(view.textContent).toContain('Worker status unconfirmed');
    expect(view.textContent).toContain('Saved capabilities are from the last Worker hello');
    expect(view.textContent).toContain('Previously Preflight passed at 2000-01-01T00:00:00.000Z');
    expect(engine?.querySelector<HTMLOptionElement>('option[value="kokoro-82m"]')?.disabled).toBe(
      true,
    );
  });

  it('uses only registered audio assets and requires a reference for Persian speech', async () => {
    const view = await render(makeProps());
    const reference = view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]');
    expect(reference).not.toBeNull();
    expect([...reference!.options].map((option) => option.value)).toEqual([
      '',
      'asset-voice-one',
      'asset-music',
    ]);
    expect(view.textContent).toContain('Optional English reference');

    const language = view.querySelector<HTMLSelectElement>('select[name="language"]')!;
    await act(async () => {
      language.value = 'fa-IR';
      language.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(view.textContent).toContain('Persian reference required');
    expect(view.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);

    await act(async () => {
      reference!.value = 'asset-voice-one';
      reference!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(view.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
  });

  it('tells the user how to get a reference voice when the project has no audio', async () => {
    const view = await render(makeProps({ referenceAssets: [] }));
    // Kokoro is the default engine and takes no reference: no hint.
    expect(view.textContent).not.toContain('to the timeline, then choose it here');
    const language = view.querySelector<HTMLSelectElement>('select[name="language"]')!;
    await act(async () => {
      language.value = 'fa-IR';
      language.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(view.textContent).toContain('Persian needs a reference voice');
    expect(view.textContent).toContain('to the project');
  });

  it('advises a 5 to 10 second reference for engines that clone, not for Kokoro', async () => {
    const view = await render(makeProps());
    // Kokoro (the default) has no reference, so no length advice.
    expect(view.textContent).not.toContain('5 to 10 seconds');
    const language = view.querySelector<HTMLSelectElement>('select[name="language"]')!;
    await act(async () => {
      language.value = 'fa-IR';
      language.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // Persian with project audio available: the length advice shows, the "how to get a voice" part does not.
    expect(view.textContent).toContain('A clean recording of 5 to 10 seconds works best');
    expect(view.textContent).not.toContain('Persian needs a reference voice');
  });

  it('disables Kokoro references and clears reference consent when switching engines', async () => {
    const view = await render(makeProps());
    const engine = view.querySelector<HTMLSelectElement>('select[name="engine"]')!;
    await act(async () => {
      engine.value = 'chatterbox-en';
      engine.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const reference = view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]')!;
    await act(async () => {
      reference.value = 'asset-voice-one';
      reference.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await setCheckbox('I have permission');
    expect(reference.value).toBe('asset-voice-one');
    expect(reference.disabled).toBe(false);

    await act(async () => {
      engine.value = 'kokoro-82m';
      engine.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(reference.disabled).toBe(true);
    expect(reference.value).toBe('');
    const consent = [...view.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find(
      (input) => input.parentElement?.textContent?.includes('I have permission'),
    );
    expect(consent?.checked).toBe(false);
  });

  it('clears stale reference state when a ready engine becomes unavailable and Kokoro is selected automatically', async () => {
    const onGenerate = vi.fn<SpeechGenerationPanelProps['onGenerate']>(async () => ({
      availability: 'ready',
    }));
    const view = await render(makeProps({ onGenerate }));
    await setValue(view.querySelector<HTMLTextAreaElement>('textarea')!, 'Hello there');
    const engine = view.querySelector<HTMLSelectElement>('select[name="engine"]')!;
    await act(async () => {
      engine.value = 'chatterbox-en';
      engine.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]')!,
      'asset-voice-one',
    );
    await setCheckbox('I have permission');
    await act(async () =>
      root?.render(
        <SpeechGenerationPanel
          {...makeProps({
            onGenerate,
            modelStatus: [
              { modelId: 'faster-whisper-large-v3-turbo', state: 'preflight-ready' },
              { modelId: 'kokoro-82m', state: 'preflight-ready' },
              { modelId: 'chatterbox-en', state: 'setup-required' },
              { modelId: 'chatterbox-fa', state: 'preflight-ready' },
            ],
          })}
        />,
      ),
    );
    expect(engine.value).toBe('kokoro-82m');
    expect(view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]')!.value).toBe(
      '',
    );
    await setCheckbox('I have permission');
    await act(async () =>
      view
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    const generatedRequest = onGenerate.mock.calls[0]?.[0];
    expect(generatedRequest?.route).toBe('local');
    expect(
      generatedRequest?.route === 'local' ? generatedRequest.options.referenceAssetId : undefined,
    ).toBeUndefined();
  });

  it('requires fresh consent and drops the reference when model status changes the effective engine', async () => {
    const onGenerate = vi.fn<SpeechGenerationPanelProps['onGenerate']>(async () => ({
      availability: 'ready',
    }));
    const view = await render(makeProps({ onGenerate }));
    await setValue(view.querySelector<HTMLTextAreaElement>('textarea')!, 'Hello there');
    const engine = view.querySelector<HTMLSelectElement>('select[name="engine"]')!;
    await setValue(engine, 'chatterbox-en');
    const reference = view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]')!;
    await setValue(reference, 'asset-voice-one');
    await setCheckbox('I have permission');

    const renderStatus = async (chatterbox: 'preflight-ready' | 'setup-required') =>
      act(async () =>
        root?.render(
          <SpeechGenerationPanel
            {...makeProps({
              onGenerate,
              modelStatus: [
                { modelId: 'faster-whisper-large-v3-turbo', state: 'preflight-ready' },
                { modelId: 'kokoro-82m', state: 'preflight-ready' },
                { modelId: 'chatterbox-en', state: chatterbox },
                { modelId: 'chatterbox-fa', state: 'preflight-ready' },
              ],
            })}
          />,
        ),
      );

    await renderStatus('setup-required');
    expect(engine.value).toBe('kokoro-82m');
    await renderStatus('preflight-ready');
    expect(engine.value).toBe('chatterbox-en');
    expect(reference.value).toBe('');
    const consent = view.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(consent.checked).toBe(false);

    await act(async () =>
      view
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(onGenerate).not.toHaveBeenCalled();
  });

  it('requires reference voice rights consent before Generate', async () => {
    const onGenerate = vi.fn<SpeechGenerationPanelProps['onGenerate']>(async () => ({
      availability: 'ready',
    }));
    const view = await render(makeProps({ onGenerate }));
    const text = view.querySelector<HTMLTextAreaElement>('textarea')!;
    await setValue(text, 'Hello there');
    const form = view.querySelector('form')!;
    await act(async () =>
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(onGenerate).not.toHaveBeenCalled();

    await setCheckbox('I have permission');
    await act(async () =>
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(onGenerate).toHaveBeenCalledTimes(1);
    const [request] = onGenerate.mock.calls[0]!;
    expect(request).toMatchObject({
      route: 'local',
      synthesis: { schemaVersion: 1, language: 'en-US', modelId: 'kokoro-82m' },
      options: { consent: { acknowledged: true, purpose: 'general' } },
    });
    if (request.route !== 'local') throw new Error('expected local synthesis');
    expect(request.options.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends explicitly acknowledged Persian purpose unchanged through the actual form', async () => {
    const onGenerate = vi.fn<SpeechGenerationPanelProps['onGenerate']>(async () => ({
      availability: 'ready',
    }));
    const view = await render(makeProps({ onGenerate }));
    await setValue(view.querySelector<HTMLSelectElement>('select[name="language"]')!, 'fa-IR');
    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]')!,
      'asset-voice-one',
    );
    const persianText = '\u0645\u06cc\u200c\u0631\u0648\u0645';
    await setValue(view.querySelector<HTMLTextAreaElement>('textarea')!, persianText);
    const form = view.querySelector('form')!;
    await act(async () =>
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(onGenerate).not.toHaveBeenCalled();
    await setCheckbox('I have permission');
    await act(async () =>
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(onGenerate).toHaveBeenCalledTimes(1);
    const [request] = onGenerate.mock.calls[0]!;
    expect(request).toMatchObject({
      route: 'local',
      synthesis: {
        language: 'fa-IR',
        modelId: 'chatterbox-fa',
        text: persianText,
        purpose: 'general',
      },
      options: {
        referenceAssetId: 'asset-voice-one',
        consent: { acknowledged: true, purpose: 'general' },
      },
    });
    const consentLabel = view.querySelector('input[type="checkbox"]')?.closest('label');
    expect(consentLabel?.textContent).toContain('permission to use this reference voice');
  });

  it('sends only the selected text, bound profile and stock voice on the configured provider route', async () => {
    const active: DesktopProviderProfile = {
      id: 'tts-profile',
      name: 'Loopback TTS',
      provider: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1234/v1',
      modelId: 'tts-model',
      createdAt: 'T0',
      updatedAt: 'T0',
      bound: true,
      state: 'active',
    };
    const inactive: DesktopProviderProfile = {
      ...active,
      id: 'old-profile',
      state: 'credential-unavailable',
    };
    const unbound: DesktopProviderProfile = { ...active, id: 'unbound-profile', bound: false };
    const onGenerate = vi.fn<SpeechGenerationPanelProps['onGenerate']>(async () => ({
      availability: 'ready',
    }));
    const view = await render(
      makeProps({
        onGenerate,
        onLoadConfiguredProfiles: async () => [active, inactive, unbound],
      }),
    );

    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="speechRoute"]')!,
      'configured-provider',
    );
    await setValue(view.querySelector<HTMLSelectElement>('select[name="language"]')!, 'fa-IR');
    const profileSelect = view.querySelector<HTMLSelectElement>('select[name="providerProfile"]')!;
    expect([...profileSelect.options].map((option) => option.value)).toContain(active.id);
    expect([...profileSelect.options].map((option) => option.value)).not.toContain(inactive.id);
    expect([...profileSelect.options].map((option) => option.value)).not.toContain(unbound.id);
    await setValue(profileSelect, active.id);
    await setValue(view.querySelector<HTMLSelectElement>('select[name="providerVoice"]')!, 'nova');
    const text = '\u0645\u06cc\u200c\u0631\u0648\u0645';
    await setValue(view.querySelector<HTMLTextAreaElement>('textarea[name="text"]')!, text);
    expect(view.querySelector('select[name="referenceAssetId"]')).toBeNull();
    expect(view.textContent).toContain('Reference audio is never sent.');
    await setCheckbox('I authorize sending this text');
    await act(async () => view.querySelector<HTMLFormElement>('form')!.requestSubmit());

    expect(onGenerate).toHaveBeenCalledOnce();
    const request = onGenerate.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      route: 'configured-provider',
      profileId: active.id,
      text,
      voice: 'nova',
    });
    if (request?.route !== 'configured-provider') throw new Error('expected configured route');
    expect(request.signal).toBeInstanceOf(AbortSignal);
  });

  it('requires fresh configured-provider consent after text edits and IME composition', async () => {
    const active: DesktopProviderProfile = {
      id: 'tts-profile',
      name: 'Loopback TTS',
      provider: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1234/v1',
      modelId: 'tts-model',
      createdAt: 'T0',
      updatedAt: 'T0',
      bound: true,
      state: 'active',
    };
    const view = await render(makeProps({ onLoadConfiguredProfiles: async () => [active] }));
    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="speechRoute"]')!,
      'configured-provider',
    );
    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="providerProfile"]')!,
      active.id,
    );
    const text = view.querySelector<HTMLTextAreaElement>('textarea[name="text"]')!;
    const consent = view.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const generate = view.querySelector<HTMLButtonElement>('button[type="submit"]')!;

    await setValue(text, 'First text');
    await setCheckbox('I authorize sending this text');
    expect(consent.checked).toBe(true);
    expect(generate.disabled).toBe(false);

    await setValue(text, 'Edited text');
    expect(consent.checked).toBe(false);
    expect(generate.disabled).toBe(true);

    await setCheckbox('I authorize sending this text');
    await act(async () => {
      text.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    await act(async () => {
      text.value = 'Edited text after composition';
      text.dispatchEvent(
        new CompositionEvent('compositionend', {
          bubbles: true,
          data: ' after composition',
        }),
      );
    });

    expect(text.value).toBe('Edited text after composition');
    expect(consent.checked).toBe(false);
    expect(generate.disabled).toBe(true);
  });

  it('requires fresh consent when the selected reference asset changes', async () => {
    const view = await render(makeProps());
    await setValue(view.querySelector<HTMLTextAreaElement>('textarea')!, 'Hello there');
    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="engine"]')!,
      'chatterbox-en',
    );
    const reference = view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]')!;
    await setValue(reference, 'asset-voice-one');
    await setCheckbox('I have permission');
    const consent = view.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const generate = view.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(consent.checked).toBe(true);
    expect(generate.disabled).toBe(false);

    await setValue(reference, 'asset-music');

    expect(reference.value).toBe('asset-music');
    expect(consent.checked).toBe(false);
    expect(generate.disabled).toBe(true);
  });

  it('requires fresh consent when the language or engine changes', async () => {
    const view = await render(makeProps());
    await setValue(view.querySelector<HTMLTextAreaElement>('textarea')!, 'Hello there');
    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="engine"]')!,
      'chatterbox-en',
    );
    const reference = view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]')!;
    await setValue(reference, 'asset-voice-one');
    const consent = view.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const generate = view.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await setCheckbox('I have permission');

    await setValue(view.querySelector<HTMLSelectElement>('select[name="language"]')!, 'fa-IR');
    expect(consent.checked).toBe(false);
    expect(generate.disabled).toBe(true);
    await setValue(reference, 'asset-voice-one');
    await setCheckbox('I have permission');
    expect(generate.disabled).toBe(false);

    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="engine"]')!,
      'chatterbox-en',
    );
    expect(consent.checked).toBe(false);
  });

  it('keeps consent for the same reference when only the text changes', async () => {
    const view = await render(makeProps());
    const text = view.querySelector<HTMLTextAreaElement>('textarea')!;
    await setValue(text, 'Hello there');
    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="engine"]')!,
      'chatterbox-en',
    );
    await setValue(
      view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]')!,
      'asset-voice-one',
    );
    await setCheckbox('I have permission');

    await setValue(text, 'A different script for the same voice');

    expect(view.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true);
    expect(view.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
  });

  it('passes the selected reference once and aborts the in-flight request on Cancel', async () => {
    let finish: ((value: SpeechGenerationResult) => void) | undefined;
    const onGenerate = vi.fn<SpeechGenerationPanelProps['onGenerate']>(
      () =>
        new Promise<SpeechGenerationResult>((resolve) => {
          finish = resolve;
        }),
    );
    const view = await render(makeProps({ onGenerate }));
    const text = view.querySelector<HTMLTextAreaElement>('textarea')!;
    const engine = view.querySelector<HTMLSelectElement>('select[name="engine"]')!;
    await act(async () => {
      engine.value = 'chatterbox-en';
      engine.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const reference = view.querySelector<HTMLSelectElement>('select[name="referenceAssetId"]')!;
    await setValue(text, 'Hello there');
    await setValue(reference, 'asset-voice-one');
    await setCheckbox('I have permission');
    await act(async () =>
      view
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );

    expect(onGenerate).toHaveBeenCalledTimes(1);
    const request = onGenerate.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      route: 'local',
      options: { referenceAssetId: 'asset-voice-one' },
    });
    expect(view.textContent).toContain('Generating');
    await clickButton('Cancel generation');
    expect(view.textContent).toContain('Cancellation requested. Check Jobs for the final status.');
    if (request?.route !== 'local') throw new Error('expected local synthesis');
    expect(request.options.signal.aborted).toBe(true);
    await act(async () => finish?.({ availability: 'ready' }));
  });

  it('keeps IME composition text intact and does not submit while composing', async () => {
    const onGenerate = vi.fn<SpeechGenerationPanelProps['onGenerate']>(async () => ({
      availability: 'ready' as const,
    }));
    const view = await render(makeProps({ onGenerate }));
    const text = view.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      text.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        text,
        'こん',
      );
      text.dispatchEvent(
        new InputEvent('input', { bubbles: true, data: 'こん', isComposing: true }),
      );
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        text,
        'こんにちは',
      );
      text.dispatchEvent(
        new CompositionEvent('compositionend', { bubbles: true, data: 'こんにちは' }),
      );
      text.dispatchEvent(
        new InputEvent('input', { bubbles: true, data: 'は', isComposing: false }),
      );
    });
    expect(text.value).toBe('こんにちは');
    expect(onGenerate).not.toHaveBeenCalled();
  });

  it('offers Add captions only when completed output has trusted word timings', async () => {
    const onAddCaptions = vi.fn();
    const onGenerate = vi.fn(async () => ({
      availability: 'ready' as const,
      timing: {
        durationUs: 1_000_000,
        timingSource: 'aligned' as const,
        words: [{ text: 'Hello', startUs: 0, endUs: 500_000 }],
      },
    }));
    const view = await render(makeProps({ onGenerate, onAddCaptions }));
    const text = view.querySelector<HTMLTextAreaElement>('textarea')!;
    await setValue(text, 'Hello');
    await setCheckbox('I have permission');
    await act(async () =>
      view
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(view.textContent).toContain('Add captions');
    await clickButton('Add captions');
    expect(onAddCaptions).toHaveBeenCalledTimes(1);
    expect(onAddCaptions).toHaveBeenCalledWith({
      durationUs: 1_000_000,
      timingSource: 'aligned',
      words: [{ text: 'Hello', startUs: 0, endUs: 500_000 }],
    });
  });

  it('does not offer Add captions for unavailable timing metadata', async () => {
    const view = await render(
      makeProps({
        onGenerate: async () => ({
          availability: 'ready',
          timing: { durationUs: 1_000_000, timingSource: 'unavailable', words: [] },
        }),
      }),
    );
    const text = view.querySelector<HTMLTextAreaElement>('textarea')!;
    await setValue(text, 'Hello');
    await setCheckbox('I have permission');
    await act(async () =>
      view
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(view.textContent).not.toContain('Add captions');
  });
});
