// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GenerationJobRecoveryBar,
  type GenerationJobRecoveryView,
} from './GenerationJobRecoveryBar.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('GenerationJobRecoveryBar (PA-U-03 / PA-U-04)', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('refuses to show completion without a verified Library asset ID and separates cancel/tracking/download-retry/reveal/placement', () => {
    const onCancelJob = vi.fn();
    const onStopTracking = vi.fn();
    const onRetryDownload = vi.fn();
    const onRevealInLibrary = vi.fn();
    const onPlaceOnTimeline = vi.fn();

    const renderJob = (job: GenerationJobRecoveryView) =>
      act(() => {
        root.render(
          <GenerationJobRecoveryBar
            job={job}
            onCancelJob={onCancelJob}
            onStopTracking={onStopTracking}
            onRetryDownload={onRetryDownload}
            onRevealInLibrary={onRevealInLibrary}
            onPlaceOnTimeline={onPlaceOnTimeline}
          />,
        );
      });

    // Completed phase WITHOUT libraryAssetId MUST NOT display verified complete!
    renderJob({
      durableJobId: 'job-1',
      label: 'Sunrise Clip',
      phase: 'completed',
      canCancel: false,
      canStopTracking: false,
      canRetryDownload: true,
    });
    const unverified = host.querySelector<HTMLElement>('[data-testid="pa-job-recovery-job-1"]')!;
    expect(unverified.dataset.verifiedComplete).toBe('false');
    expect(unverified.dataset.jobPhase).toBe('importing');
    expect(host.querySelector('[data-testid="pa-job-reveal-library"]')).toBeNull();

    // Retry download invokes download retry only.
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="pa-job-retry-download"]')!.click();
    });
    expect(onRetryDownload).toHaveBeenCalledWith('job-1');

    // Verified Library output unlocks Reveal in Library + separate Undoable Place on Timeline with non-refund disclosure.
    renderJob({
      durableJobId: 'job-1',
      label: 'Sunrise Clip · کلیپ طلوع',
      phase: 'completed',
      libraryAssetId: 'lib-opaque-42',
      canCancel: false,
      canStopTracking: false,
      canRetryDownload: false,
    });
    const verified = host.querySelector<HTMLElement>('[data-testid="pa-job-recovery-job-1"]')!;
    expect(verified.dataset.verifiedComplete).toBe('true');
    expect(host.querySelector('[data-testid="pa-job-refund-disclosure"]')?.textContent).toMatch(
      /Undo does not refund/i,
    );
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="pa-job-reveal-library"]')!.click();
      host.querySelector<HTMLButtonElement>('[data-testid="pa-job-place-timeline"]')!.click();
    });
    expect(onRevealInLibrary).toHaveBeenCalledWith('lib-opaque-42');
    expect(onPlaceOnTimeline).toHaveBeenCalledWith('lib-opaque-42');
  });
});
