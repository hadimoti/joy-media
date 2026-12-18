// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JoyComposerDraftStore } from './composer-draft-store.js';
import { computeFloatingComposerPlacement } from './floating-composer-placement.js';
import { JoyContextualPauseIsland } from './JoyContextualPauseIsland.js';

describe('CI-3-01..05: Contextual Pause island, geometry placement & shared floating JoyComposer', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    container?.remove();
    root = null;
    container = null;
    vi.restoreAllMocks();
  });

  it('CI-3-02: resolves physical left/right/center placement, flips above near bottom, freezes while typing, handles popout & target-loss fallback', () => {
    const viewport = { width: 1200, height: 800, ownerDocumentId: 'doc-main' };

    const left = computeFloatingComposerPlacement({
      badge: { left: 40, top: 200, width: 28, height: 28, ownerDocumentId: 'doc-main' },
      viewport,
    });
    expect(left.visible).toBe(true);
    expect(left.region).toBe('left');
    expect(left.arrangementDir).toBe('ltr');
    expect(left.vertical).toBe('below');
    expect(left.top).toBe(236); // 200 + 28 + 8px gap

    const right = computeFloatingComposerPlacement({
      badge: { left: 1120, top: 200, width: 28, height: 28, ownerDocumentId: 'doc-main' },
      viewport,
    });
    expect(right.region).toBe('right');
    expect(right.arrangementDir).toBe('rtl');
    expect(right.left + right.width).toBeLessThanOrEqual(viewport.width - 8);

    const centerBottom = computeFloatingComposerPlacement({
      badge: { left: 580, top: 740, width: 28, height: 28, ownerDocumentId: 'doc-main' },
      viewport,
    });
    expect(centerBottom.region).toBe('center');
    expect(centerBottom.vertical).toBe('above');

    // Freeze arrangement during typing when no collision forces change.
    const frozen = computeFloatingComposerPlacement({
      badge: { left: 500, top: 200, width: 28, height: 28, ownerDocumentId: 'doc-main' },
      viewport,
      isTyping: true,
      frozenRegion: 'left',
    });
    expect(frozen.region).toBe('left');

    // Cross-window anchor is rejected cleanly and falls back to live-turn anchor in same doc.
    const crossWindow = computeFloatingComposerPlacement({
      badge: { left: 100, top: 100, width: 28, height: 28, ownerDocumentId: 'doc-popout' },
      liveTurnFallback: {
        left: 820,
        top: 400,
        width: 240,
        height: 48,
        ownerDocumentId: 'doc-main',
      },
      viewport,
    });
    expect(crossWindow.crossWindowRejected).toBe(true);
    expect(crossWindow.anchorSource).toBe('live-turn-fallback');
    expect(crossWindow.visible).toBe(true);

    // Target loss with no fallback hides instead of floating over an unrelated target.
    const lost = computeFloatingComposerPlacement({
      badge: null,
      viewport,
    });
    expect(lost.visible).toBe(false);
    expect(lost.anchorSource).toBe('none');
  });

  it('CI-3-01/03/04: opens shared floating composer ONLY on authoritative paused state, preserves draft on Escape dismiss/reopen, and blocks Space from transport', async () => {
    const store = new JoyComposerDraftStore();
    const onRequestPause = vi.fn();
    const onResume = vi.fn();
    const transportSpaceSpy = vi.fn();
    const badgeBox = { left: 100, top: 180, width: 28, height: 28 };
    const viewport = { width: 1200, height: 800 };

    // 1. Running: Pause SVG button visible with aria-label & title; floating composer NOT open yet.
    await act(async () => {
      root?.render(
        <div onKeyDown={(e) => e.key === ' ' && transportSpaceSpy()}>
          <JoyContextualPauseIsland
            pauseStatus="running"
            badgeBox={badgeBox}
            viewport={viewport}
            draftStore={store}
            draftScopeKey="proj-1::sess-1"
            onRequestPause={onRequestPause}
            onResume={onResume}
          />
        </div>,
      );
    });
    const pauseBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="joy-pause-trigger"]',
    )!;
    expect(pauseBtn.getAttribute('aria-label')).toBe('Pause Joy Code');
    expect(pauseBtn.getAttribute('title')).toBe('Pause Joy Code');
    expect(pauseBtn.closest('[aria-hidden="true"]')).toBeNull();
    expect(container!.querySelector('[data-testid="joy-floating-composer-host"]')).toBeNull();

    await act(async () => {
      pauseBtn.click();
    });
    expect(onRequestPause).toHaveBeenCalledTimes(1);

    // 2. pauseRequested: stays pending without prematurely opening composer!
    await act(async () => {
      root?.render(
        <JoyContextualPauseIsland
          pauseStatus="pauseRequested"
          badgeBox={badgeBox}
          viewport={viewport}
          draftStore={store}
          draftScopeKey="proj-1::sess-1"
          onRequestPause={onRequestPause}
          onResume={onResume}
        />,
      );
    });
    expect(container!.querySelector('[data-testid="joy-floating-composer-host"]')).toBeNull();
    expect(
      container!.querySelector<HTMLButtonElement>('[data-testid="joy-pause-trigger"]')?.disabled,
    ).toBe(true);

    // 3. Authoritative paused: shared JoyComposer opens with dir="auto", accepts Persian/English + Space safely!
    await act(async () => {
      root?.render(
        <div onKeyDown={(e) => e.key === ' ' && transportSpaceSpy()}>
          <JoyContextualPauseIsland
            pauseStatus="paused"
            contextSummary="clip-intro · 00:00:02:00"
            badgeBox={badgeBox}
            viewport={viewport}
            draftStore={store}
            draftScopeKey="proj-1::sess-1"
            onRequestPause={onRequestPause}
            onResume={onResume}
          />
        </div>,
      );
    });
    const floatingHost = container!.querySelector('[data-testid="joy-floating-composer-host"]');
    expect(floatingHost).not.toBeNull();
    expect(
      floatingHost
        ?.querySelector('[data-testid="joy-composer-shell"]')
        ?.getAttribute('data-composer-variant'),
    ).toBe('floating');

    const ta = floatingHost!.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(ta.getAttribute('dir')).toBe('auto');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(ta, 'کمی روشن‌تر کن warm grade');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    });
    expect(transportSpaceSpy).not.toHaveBeenCalled();

    // 4. Escape dismisses composer WITHOUT resuming, cancelling, or losing draft text; reopen button exposes joy-reopen-paused-composer and restores exact draft!
    await act(async () => {
      ta.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(container!.querySelector('[data-testid="joy-floating-composer-host"]')).toBeNull();
    expect(onResume).not.toHaveBeenCalled();

    const reopenBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="joy-reopen-paused-composer"]',
    );
    expect(reopenBtn).not.toBeNull();
    await act(async () => {
      reopenBtn?.click();
    });
    const reopenedTa = container!.querySelector<HTMLTextAreaElement>(
      '[data-testid="joy-floating-composer-host"] textarea',
    )!;
    expect(reopenedTa.value).toBe('کمی روشن‌تر کن warm grade');

    // 5. Clicking floating Send-and-Resume button triggers onResume with exact steering draft.
    const sendResumeBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="joy-floating-send-resume"]',
    );
    expect(sendResumeBtn).not.toBeNull();
    await act(async () => {
      sendResumeBtn?.click();
    });
    expect(onResume).toHaveBeenCalledWith('کمی روشن‌تر کن warm grade');
  });
});
