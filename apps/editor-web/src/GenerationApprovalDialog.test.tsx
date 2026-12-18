// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GenerationApprovalDialog,
  type GenerationApprovalSummary,
} from './GenerationApprovalDialog.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_SUMMARY: GenerationApprovalSummary = {
  approvalDigest: 'digest-v1',
  providerLabel: 'Personal Media Provider',
  accountLabel: 'Studio A (Gen 2)',
  destinationRootLabel: 'Secondary SSD Root',
  modelLabel: 'Video Gen 1',
  mediaKind: 'video',
  inputFileLabels: ['ref-frame.png'],
  count: 1,
  durationLabel: '5s',
  resolutionLabel: '1920×1080',
  estimatedCostLabel: '25 credits (max 30)',
  priceKnown: true,
  eligibleBalanceLabel: '140 credits',
  quoteAgeLabel: '12s ago',
  cancellationChargeDisclosure:
    'Cancelling after remote acceptance may still incur provider credits.',
};

describe('GenerationApprovalDialog (PA-U-02 / PA-U-04)', () => {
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

  it('requires explicit confirmation bound to exact approval digest, resets on digest change, and blocks unknown price', () => {
    const onApprove = vi.fn();
    const onCancel = vi.fn();

    const mount = (summary: GenerationApprovalSummary) =>
      act(() => {
        root.render(
          <GenerationApprovalDialog
            open={true}
            summary={summary}
            onApprove={onApprove}
            onCancel={onCancel}
          />,
        );
      });

    // Unknown price blocks approval completely.
    mount({ ...BASE_SUMMARY, priceKnown: false, estimatedCostLabel: undefined });
    const blockedSubmit = host.querySelector<HTMLButtonElement>(
      '[data-testid="pa-approval-submit"]',
    )!;
    const blockedCheck = host.querySelector<HTMLInputElement>(
      '[data-testid="pa-approval-confirm-checkbox"]',
    )!;
    expect(blockedCheck.disabled).toBe(true);
    expect(blockedSubmit.disabled).toBe(true);
    expect(host.querySelector('[data-testid="pa-approval-unknown-price"]')).not.toBeNull();

    // Known price still keeps Approve disabled until user checks confirmation box.
    mount(BASE_SUMMARY);
    const submit = host.querySelector<HTMLButtonElement>('[data-testid="pa-approval-submit"]')!;
    const check = host.querySelector<HTMLInputElement>(
      '[data-testid="pa-approval-confirm-checkbox"]',
    )!;
    expect(submit.disabled).toBe(true);
    act(() => check.click());
    expect(submit.disabled).toBe(false);

    // Changing any request field (new digest) invalidates prior checkbox and requires fresh approval!
    mount({ ...BASE_SUMMARY, approvalDigest: 'digest-v2', estimatedCostLabel: '40 credits' });
    expect(
      host.querySelector<HTMLInputElement>('[data-testid="pa-approval-confirm-checkbox"]')!.checked,
    ).toBe(false);
    expect(
      host.querySelector<HTMLButtonElement>('[data-testid="pa-approval-submit"]')!.disabled,
    ).toBe(true);

    // Fresh explicit confirmation approves exact digest-v2.
    act(() => {
      host.querySelector<HTMLInputElement>('[data-testid="pa-approval-confirm-checkbox"]')!.click();
    });
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="pa-approval-submit"]')!.click();
    });
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith('digest-v2');
  });
});
