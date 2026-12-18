/**
 * Settings-scoped facade for Personal AI Provider Account, Approval, and Recovery UI
 * (`PA-U-01..PA-U-04`).
 *
 * Strictly uses local synthetic fixtures for qualification — Runway & Kling remain
 * DISABLED under signed HOLD with zero outbound calls.
 */

export {
  PersonalProviderAccountPanel,
  type PersonalProviderAccountPanelProps,
  type PersonalProviderAccountEntry,
  type PersonalProviderAccountOption,
} from '../PersonalProviderAccountPanel.js';
export {
  GenerationApprovalDialog,
  type GenerationApprovalDialogProps,
  type GenerationApprovalSummary,
} from '../GenerationApprovalDialog.js';
export {
  GenerationJobRecoveryBar,
  type GenerationJobRecoveryBarProps,
  type GenerationJobRecoveryView,
  type GenerationJobUiPhase,
} from '../GenerationJobRecoveryBar.js';

import type { PersonalProviderAccountEntry } from '../PersonalProviderAccountPanel.js';
import type { GenerationApprovalSummary } from '../GenerationApprovalDialog.js';
import type { GenerationJobRecoveryView } from '../GenerationJobRecoveryBar.js';

/**
 * Local synthetic UI fixtures for PA-U-02..04 offline/native qualification.
 * Runway & Kling are strictly `hold-disabled` with zero outbound network access.
 */
export function createSyntheticPersonalProviderUiFixtures(): {
  readonly providers: readonly PersonalProviderAccountEntry[];
  readonly approvalSummary: GenerationApprovalSummary;
  readonly unknownPriceApproval: GenerationApprovalSummary;
  readonly activeJob: GenerationJobRecoveryView;
  readonly completedJob: GenerationJobRecoveryView;
} {
  return {
    providers: [
      {
        providerId: 'runway',
        displayName: 'Runway (Personal)',
        status: 'hold-disabled',
        accounts: [],
        oauthDisclosure: 'OAuth disabled while provider eligibility is on HOLD.',
        creditDisclosure: 'No personal credit spending authorized.',
        reason: 'Signed PA-FR HOLD active — connector disabled.',
      },
      {
        providerId: 'kling',
        displayName: 'Kling (Personal)',
        status: 'hold-disabled',
        accounts: [],
        oauthDisclosure: 'OAuth disabled while provider eligibility is on HOLD.',
        creditDisclosure: 'No personal credit spending authorized.',
        reason: 'Signed PA-FK HOLD active — connector disabled.',
      },
    ],
    approvalSummary: {
      approvalDigest: 'pa-dig-0001a2b3c4d5e6f7',
      providerLabel: 'Synthetic Local Provider',
      accountLabel: 'Synthetic Workspace A (g1)',
      destinationRootLabel: 'Approved Secondary Root (D:\\JOY-Lib)',
      modelLabel: 'synth-video-v1',
      mediaKind: 'video',
      inputFileLabels: ['ref-frame.png'],
      count: 1,
      durationLabel: '5s',
      resolutionLabel: '1920×1080',
      estimatedCostLabel: '4 credits',
      priceKnown: true,
      eligibleBalanceLabel: '120 credits',
      quoteAgeLabel: 'Quoted 12s ago',
      cancellationChargeDisclosure:
        'Cancelling after remote start may still incur provider charges.',
    },
    unknownPriceApproval: {
      approvalDigest: 'pa-dig-unknownprice0001',
      providerLabel: 'Synthetic Local Provider',
      accountLabel: 'Synthetic Workspace A (g1)',
      destinationRootLabel: 'Approved Secondary Root (D:\\JOY-Lib)',
      modelLabel: 'synth-video-v1',
      mediaKind: 'video',
      inputFileLabels: [],
      count: 1,
      estimatedCostLabel: undefined,
      priceKnown: false,
      quoteAgeLabel: 'Quoted 2s ago',
      cancellationChargeDisclosure:
        'Submission blocked until a credible price estimate is available.',
    },
    activeJob: {
      durableJobId: 'job-synth-01',
      label: 'Generate hero shot (Synthetic)',
      phase: 'downloading',
      progressPercent: undefined,
      libraryAssetId: undefined,
      canCancel: true,
      canStopTracking: true,
      canRetryDownload: true,
    },
    completedJob: {
      durableJobId: 'job-synth-02',
      label: 'Generate B-roll clip (پروژه ۷۶)',
      phase: 'completed',
      libraryAssetId: 'lib-opaque-991',
      canCancel: false,
      canStopTracking: false,
      canRetryDownload: false,
    },
  };
}
