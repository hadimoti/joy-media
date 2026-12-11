import {
  DEFAULT_VISION_MODEL_CATALOG,
  recoveryActionForModelState,
  summarizeVisionFeatureStatuses,
  type VerifiedVisionModelRecord,
  type VisionFeatureStatus,
  type VisionModelCatalogEntry,
  type VisionModelVerificationState,
} from '@joy-media/visual-effects';
import type { BrowserWorker } from './control-plane-client.js';

export interface MaskVisionModelInventoryStatus {
  readonly hasWorkerInventory: boolean;
  readonly hasIssues: boolean;
  readonly networkRequestsMade: 0;
  readonly backgroundPaidGeneration: false;
  readonly models: readonly VerifiedVisionModelRecord[];
  readonly features: readonly VisionFeatureStatus[];
}

export type WorkerModelInventoryItem = NonNullable<
  BrowserWorker['modelInventory']
>['models'][number];

function isPinnedDigest(value: string | undefined): value is string {
  return value !== undefined && /^[a-f0-9]{64}$/i.test(value);
}

/**
 * Classifies one Worker-reported model item against the pinned catalog entry.
 * Worker-supplied `expectedSha256`, `sourceUrl`, and `license` NEVER override
 * the catalog entry, and pinned catalog digests fail closed whenever actual
 * SHA-256 differs or is missing.
 */
export function verifyWorkerModelAgainstCatalog(
  item: WorkerModelInventoryItem | undefined,
  entry: VisionModelCatalogEntry | undefined,
): VisionModelVerificationState {
  if (entry?.revoked === true) {
    return 'revoked';
  }
  if (item === undefined) {
    return 'missing';
  }
  if (item.revoked === true || item.state === 'revoked' || item.errorCode === 'MODEL_REVOKED') {
    return 'revoked';
  }
  if (item.errorCode === 'SYMLINK_REJECTED') {
    return 'symlink-rejected';
  }
  if (item.errorCode === 'DIGEST_MISMATCH' || item.state === 'incompatible') {
    return 'digest-mismatch';
  }

  const actualDigest = (item.actualSha256 ?? item.sha256)?.toLowerCase();
  const pinnedDigest = isPinnedDigest(entry?.expectedSha256)
    ? entry!.expectedSha256.toLowerCase()
    : undefined;
  const reportedReady = item.state === 'ready' || item.state === 'installed';

  if (pinnedDigest !== undefined) {
    if (actualDigest !== undefined && actualDigest !== pinnedDigest) {
      return 'digest-mismatch';
    }
    if (reportedReady && actualDigest !== pinnedDigest) {
      return 'digest-mismatch';
    }
  } else if (
    actualDigest !== undefined &&
    isPinnedDigest(item.expectedSha256) &&
    actualDigest !== item.expectedSha256.toLowerCase()
  ) {
    return 'digest-mismatch';
  }

  if (reportedReady) {
    return 'ready';
  }
  if (item.state === 'failed') {
    return 'unreadable';
  }
  return 'missing';
}

/**
 * Inspects Worker-reported local vision/matte model inventory against the
 * pinned provenance catalog (`OF-063`), returning recoverable per-feature
 * status (`ready` / `missing` / `digest-mismatch` / `revoked`) with zero
 * network calls and zero background paid generation.
 */
export function inspectMaskVisionModelInventory(
  workers: readonly BrowserWorker[],
  freshnessWindowMs: number,
  nowMs = Date.now(),
  catalog: readonly VisionModelCatalogEntry[] = DEFAULT_VISION_MODEL_CATALOG,
): MaskVisionModelInventoryStatus {
  const onlineWorkers = workers.filter(
    (worker) =>
      worker.paired &&
      !worker.revoked &&
      worker.lastSeenAt !== undefined &&
      nowMs - worker.lastSeenAt >= 0 &&
      nowMs - worker.lastSeenAt < freshnessWindowMs,
  );
  const inventories = onlineWorkers
    .map((worker) => worker.modelInventory)
    .filter((inv): inv is NonNullable<BrowserWorker['modelInventory']> => inv !== undefined);

  const hasWorkerInventory = inventories.length > 0;
  const models: VerifiedVisionModelRecord[] = catalog.map((entry) => {
    const matchedItems = inventories.flatMap((inv) =>
      inv.models.filter((item) => item.modelId === entry.modelId),
    );
    const chosen = matchedItems[0];
    let state: VisionModelVerificationState;
    if (entry.revoked === true) {
      state = 'revoked';
    } else if (!hasWorkerInventory) {
      state = 'missing';
    } else {
      state = verifyWorkerModelAgainstCatalog(chosen, entry);
    }

    const observedSha256 = chosen?.actualSha256 ?? chosen?.sha256;
    const revoked = state === 'revoked';
    const diagnosticCode =
      state === 'revoked'
        ? (chosen?.errorCode ?? 'MODEL_REVOKED')
        : state === 'digest-mismatch'
          ? (chosen?.errorCode ?? 'DIGEST_MISMATCH')
          : chosen?.errorCode;

    return {
      modelId: entry.modelId,
      displayName: entry.displayName,
      version: entry.version,
      state,
      ...(entry.expectedSha256 === undefined ? {} : { expectedSha256: entry.expectedSha256 }),
      ...(observedSha256 === undefined ? {} : { observedSha256 }),
      ...(entry.expectedBytes === undefined ? {} : { expectedBytes: entry.expectedBytes }),
      ...(chosen?.installedBytes === undefined ? {} : { observedBytes: chosen.installedBytes }),
      provisioned: entry.provisioned ?? isPinnedDigest(entry.expectedSha256),
      sourceUrl: entry.sourceUrl,
      license: entry.license,
      commercialAllowed: entry.commercialAllowed,
      features: entry.features,
      revoked,
      ...(entry.revocationReason !== undefined
        ? { revocationReason: entry.revocationReason }
        : chosen?.revocationReason !== undefined
          ? { revocationReason: chosen.revocationReason }
          : {}),
      ...(diagnosticCode === undefined ? {} : { diagnosticCode }),
      recoveryAction: recoveryActionForModelState(state, entry.displayName),
    };
  });

  const features = summarizeVisionFeatureStatuses(models);
  const hasIssues = models.some((model) => model.state !== 'ready');

  return {
    hasWorkerInventory,
    hasIssues,
    networkRequestsMade: 0,
    backgroundPaidGeneration: false,
    models,
    features,
  };
}

export function visionModelStateBadge(state: VisionModelVerificationState): string {
  switch (state) {
    case 'ready':
      return 'Ready';
    case 'missing':
      return 'Missing';
    case 'digest-mismatch':
      return 'Digest mismatch';
    case 'revoked':
      return 'Revoked';
    case 'symlink-rejected':
      return 'Symlink blocked';
    case 'unreadable':
      return 'Unreadable';
  }
}
