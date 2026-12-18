// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GenerationApprovalDialog,
  GenerationJobRecoveryBar,
  PersonalProviderAccountPanel,
  createSyntheticPersonalProviderUiFixtures,
} from './PersonalProviderAccountPanel.js';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

describe('PA-U-02..04 Personal AI Provider Account, Immutable Approval & Unified Recovery UI Qualification', () => {
  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
  });

  it('PA-U-02 & PA-U-04: requires immutable digest confirmation, resets on digest change, and blocks unknown price fail-closed', () => {
    const fixtures = createSyntheticPersonalProviderUiFixtures();
    const onApprove = vi.fn();
    const onCancel = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // 1. Unknown price keeps Approve strictly disabled.
    act(() => {
      root?.render(
        <GenerationApprovalDialog
          open
          summary={fixtures.unknownPriceApproval}
          onApprove={onApprove}
          onCancel={onCancel}
        />,
      );
    });
    const approveBtn1 = [...container.querySelectorAll('button')].find((b) =>
      /Approve/i.test(b.textContent || ''),
    ) as HTMLButtonElement;
    expect(approveBtn1.disabled).toBe(true);

    // 2. Known credible estimate requires explicit checkbox confirmation bound to exact digest.
    act(() => {
      root?.render(
        <GenerationApprovalDialog
          open
          summary={fixtures.approvalSummary}
          onApprove={onApprove}
          onCancel={onCancel}
        />,
      );
    });
    expect(container.textContent).toContain('Synthetic Workspace A (g1)');
    expect(container.textContent).toContain('4 credits');
    expect(container.textContent).toContain('120 credits');
    expect(container.textContent).toContain('Cancelling after remote start');

    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    const approveBtn2 = [...container.querySelectorAll('button')].find((b) =>
      /Approve/i.test(b.textContent || ''),
    ) as HTMLButtonElement;
    expect(approveBtn2.disabled).toBe(true);

    act(() => {
      checkbox.click();
    });
    expect(approveBtn2.disabled).toBe(false);

    // 3. Changing quote/model changes approvalDigest -> confirmation resets immediately!
    const changedSummary = {
      ...fixtures.approvalSummary,
      approvalDigest: 'pa-dig-changed-quote-9999',
      estimatedCostLabel: '6 credits',
    };
    act(() => {
      root?.render(
        <GenerationApprovalDialog
          open
          summary={changedSummary}
          onApprove={onApprove}
          onCancel={onCancel}
        />,
      );
    });
    const approveBtn3 = [...container.querySelectorAll('button')].find((b) =>
      /Approve/i.test(b.textContent || ''),
    ) as HTMLButtonElement;
    expect(approveBtn3.disabled).toBe(true);

    const checkboxAfterChange = container.querySelector(
      'input[type="checkbox"]',
    ) as HTMLInputElement;
    act(() => {
      checkboxAfterChange.click();
    });
    act(() => {
      approveBtn3.click();
    });
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith('pa-dig-changed-quote-9999');
  });

  it('PA-U-03 & PA-U-04: renders unified Jobs/JoyCode recovery controls, blocks unverified completion, and preserves HOLD provider lock', () => {
    const fixtures = createSyntheticPersonalProviderUiFixtures();
    const onCancelJob = vi.fn();
    const onStopTracking = vi.fn();
    const onRetryDownload = vi.fn();
    const onRevealInLibrary = vi.fn();
    const onPlaceOnTimeline = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <div>
          <PersonalProviderAccountPanel
            providers={fixtures.providers}
            onConnect={() => {}}
            onRefresh={() => {}}
            onReconnect={() => {}}
            onSwitchAccount={() => {}}
            onDisconnect={() => {}}
          />
          <GenerationJobRecoveryBar
            job={{ ...fixtures.completedJob, libraryAssetId: undefined }}
            onCancelJob={onCancelJob}
            onStopTracking={onStopTracking}
            onRetryDownload={onRetryDownload}
            onRevealInLibrary={onRevealInLibrary}
            onPlaceOnTimeline={onPlaceOnTimeline}
          />
          <GenerationJobRecoveryBar
            job={fixtures.activeJob}
            onCancelJob={onCancelJob}
            onStopTracking={onStopTracking}
            onRetryDownload={onRetryDownload}
            onRevealInLibrary={onRevealInLibrary}
            onPlaceOnTimeline={onPlaceOnTimeline}
          />
          <GenerationJobRecoveryBar
            job={fixtures.completedJob}
            onCancelJob={onCancelJob}
            onStopTracking={onStopTracking}
            onRetryDownload={onRetryDownload}
            onRevealInLibrary={onRevealInLibrary}
            onPlaceOnTimeline={onPlaceOnTimeline}
          />
        </div>,
      );
    });

    // Runway & Kling stay strictly hold-disabled in Settings panel.
    const holdCards = container.querySelectorAll('[data-provider-status="hold-disabled"]');
    expect(holdCards).toHaveLength(2);

    // Completed job WITHOUT opaque libraryAssetId must NOT show completed/reveal buttons.
    const bars = container.querySelectorAll('.pa-job-recovery');
    expect(bars).toHaveLength(3);
    expect(bars[0]?.getAttribute('data-verified-complete')).toBe('false');
    expect(bars[0]?.textContent).toContain('importing');
    expect(bars[0]?.textContent).not.toContain('Reveal in Library');

    // Active job exposes separate Cancel / Stop Tracking / Retry Download with unknown progress kept phase-only.
    expect(bars[1]?.textContent).toContain('downloading');
    expect(bars[1]?.textContent).not.toContain('%');
    const retryBtn = [...(bars[1]?.querySelectorAll('button') || [])].find((b) =>
      /Retry Download/i.test(b.textContent || ''),
    ) as HTMLButtonElement;
    act(() => {
      retryBtn.click();
    });
    expect(onRetryDownload).toHaveBeenCalledWith('job-synth-01');

    // Verified completed job exposes Reveal in Library + separate Undoable Place on Timeline with non-refund disclosure.
    const revealBtn = [...(bars[2]?.querySelectorAll('button') || [])].find((b) =>
      /Reveal in Library/i.test(b.textContent || ''),
    ) as HTMLButtonElement;
    const placeBtn = [...(bars[2]?.querySelectorAll('button') || [])].find((b) =>
      /Place on Timeline/i.test(b.textContent || ''),
    ) as HTMLButtonElement;
    act(() => {
      revealBtn.click();
      placeBtn.click();
    });
    expect(onRevealInLibrary).toHaveBeenCalledWith('lib-opaque-991');
    expect(onPlaceOnTimeline).toHaveBeenCalledWith('lib-opaque-991');
    expect(bars[2]?.textContent).toMatch(/refund/i);
  });
});
