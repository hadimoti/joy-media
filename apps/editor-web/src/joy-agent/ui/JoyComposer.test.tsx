// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  JOY_COMPOSER_MAX_HEIGHT_PX,
  JOY_COMPOSER_MIN_HEIGHT_PX,
  JoyComposer,
  computeComposerHeightPx,
} from './JoyComposer.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('6C-01 shared compact black JoyComposer', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('enforces 36px one-row default, 156px max growth cap, clean shrink on submit, and single scroller CSS contract', () => {
    expect(JOY_COMPOSER_MIN_HEIGHT_PX).toBe(36);
    expect(JOY_COMPOSER_MAX_HEIGHT_PX).toBe(156);
    expect(computeComposerHeightPx(20, true)).toBe(36);
    expect(computeComposerHeightPx(84, false)).toBe(84);
    expect(computeComposerHeightPx(320, false)).toBe(156);

    const css = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'JoyComposer.css'),
      'utf8',
    );
    expect(css).toContain('min-height: 36px');
    expect(css).toContain('max-height: 156px');
    expect(css).toContain('background: var(--joy-bg-input, #000000)');
    expect(css).toContain('background: var(--joy-bg-control)');
    // Zero unguarded :focus-visible rules.
    const focusMatches = css.match(/:focus-visible[^\n{]*/g) ?? [];
    expect(focusMatches.length).toBeGreaterThanOrEqual(4);
    for (const sel of focusMatches) {
      expect(sel).toContain(':not([data-joy-pointer-focus])');
    }
  });

  it('renders inline SVG Send/Stop, bottom-left Provider/Model/Effort, bottom-right Attach, and shrinks to 36px on submit', async () => {
    const onSubmit = vi.fn();
    const onStop = vi.fn();
    const onOpenModelPicker = vi.fn();
    const onOpenAttach = vi.fn();

    function ControlledHarness({ running }: { readonly running: boolean }) {
      const [draft, setDraft] = useState('Trim the intro clip to 5 seconds.');
      return (
        <JoyComposer
          value={draft}
          onChange={setDraft}
          onSubmit={(text) => {
            onSubmit(text);
            setDraft('');
          }}
          onStop={onStop}
          isRunning={running}
          providerId="claude"
          modelLabel="claude-sonnet-4-5"
          reasoningEffort="high"
          onOpenModelPicker={onOpenModelPicker}
          onOpenAttach={onOpenAttach}
        />
      );
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(<ControlledHarness running={false} />);
    });

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea');
    expect(textarea).not.toBeNull();
    expect(textarea?.getAttribute('aria-label')).toBe('Prompt Joy Code');

    const modelTrigger = container.querySelector<HTMLButtonElement>('.joy-composer-model-trigger');
    expect(modelTrigger?.textContent).toContain('claude-sonnet-4-5');
    expect(modelTrigger?.textContent).toContain('High');
    expect(modelTrigger?.getAttribute('aria-label')).toBe(
      'Model selector: Claude (Anthropic) claude-sonnet-4-5 High',
    );
    await act(async () => modelTrigger?.click());
    expect(onOpenModelPicker).toHaveBeenCalledTimes(1);

    const attachBtn = container.querySelector<HTMLButtonElement>('.joy-composer-attach-btn');
    expect(attachBtn?.getAttribute('aria-label')).toBe('Attach files');
    await act(async () => attachBtn?.click());
    expect(onOpenAttach).toHaveBeenCalledTimes(1);

    // Clicking Send submits and shrinks textarea cleanly back to 36px.
    const sendBtn = container.querySelector<HTMLButtonElement>('[data-composer-action="send"]');
    expect(sendBtn?.disabled).toBe(false);
    await act(async () => sendBtn?.click());
    expect(onSubmit).toHaveBeenCalledWith('Trim the intro clip to 5 seconds.');
    expect(textarea?.value).toBe('');
    expect(textarea?.style.height).toBe('36px');
    expect(textarea?.style.overflowY).toBe('hidden');

    // Switching to running exposes Stop button cleanly.
    await act(async () => {
      root?.render(<ControlledHarness running />);
    });
    const stopBtn = container.querySelector<HTMLButtonElement>('[data-composer-action="stop"]');
    expect(stopBtn?.getAttribute('aria-label')).toBe('Stop response');
    await act(async () => stopBtn?.click());
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('uses active ACP harness display name and effort level in composer model selector aria-label (BUG-P11-JC-16)', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <JoyComposer
          value=""
          onChange={() => undefined}
          onSubmit={() => undefined}
          providerId="grok"
          harnessLabel="Grok Build"
          modelLabel="Grok 4.7"
          reasoningEffort="high"
        />,
      );
    });

    const modelTrigger = container.querySelector<HTMLButtonElement>('.joy-composer-model-trigger');
    // BUG-P13-JC-20: Keep provider name out of visible bottom pill text while preserving aria-label.
    expect(modelTrigger?.textContent).not.toContain('Grok Build');
    expect(modelTrigger?.textContent).toContain('Grok 4.7');
    expect(modelTrigger?.textContent).toContain('High');
    expect(modelTrigger?.getAttribute('aria-label')).toBe(
      'Model selector: Grok Build Grok 4.7 High',
    );
  });

  it('uses official Antigravity SVG and deduplicates embedded effort suffix (BUG-P13-JC-01, BUG-P13-JC-19)', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <JoyComposer
          value=""
          onChange={() => undefined}
          onSubmit={() => undefined}
          providerId="antigravity"
          harnessLabel="Google Antigravity"
          modelLabel="Gemini Helium (High)"
          reasoningEffort="high"
        />,
      );
    });

    const modelTrigger = container.querySelector<HTMLButtonElement>('.joy-composer-model-trigger');
    const logoImg = modelTrigger?.querySelector<HTMLImageElement>(
      'img[data-provider-logo="antigravity"]',
    );
    expect(logoImg?.getAttribute('src')).toBe('/assets/ai-icons/antigravity.svg');
    expect(modelTrigger?.textContent).not.toContain('Google Antigravity');
    expect(modelTrigger?.textContent).not.toContain('(High)');
    expect(modelTrigger?.textContent?.match(/High/g)).toHaveLength(1);
    expect(modelTrigger?.textContent).toContain('Gemini Helium');
  });
});
