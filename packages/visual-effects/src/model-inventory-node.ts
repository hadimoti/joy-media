import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, dirname, join, relative, resolve } from 'node:path';
import {
  recoveryActionForModelState,
  summarizeVisionFeatureStatuses,
  type VerifiedVisionModelRecord,
  type VisionFeatureStatus,
  type VisionModelCatalogEntry,
  type VisionModelVerificationState,
} from './model-inventory.js';

export interface VisionModelInventoryReport {
  readonly checkedAt: string;
  readonly modelRootConfined: boolean;
  readonly networkRequestsMade: 0;
  readonly backgroundPaidGeneration: false;
  readonly models: readonly VerifiedVisionModelRecord[];
  readonly featureStatuses: readonly VisionFeatureStatus[];
}

export interface VerifyModelInventoryOptions {
  readonly revokedModelIds?: ReadonlySet<string>;
}

function sameRegularFile(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.isFile() &&
    b.isFile() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === code
  );
}

function isPinnedDigest(digest: string | undefined): digest is string {
  return digest !== undefined && /^[a-f0-9]{64}$/i.test(digest);
}

function baseRecordMetadata(entry: VisionModelCatalogEntry) {
  return {
    modelId: entry.modelId,
    displayName: entry.displayName,
    version: entry.version,
    ...(entry.expectedSha256 === undefined ? {} : { expectedSha256: entry.expectedSha256 }),
    ...(entry.expectedBytes === undefined ? {} : { expectedBytes: entry.expectedBytes }),
    provisioned: entry.provisioned ?? isPinnedDigest(entry.expectedSha256),
    sourceUrl: entry.sourceUrl,
    license: entry.license,
    commercialAllowed: entry.commercialAllowed,
    features: entry.features,
  };
}

function resolveConfinedModelPath(
  rootReal: string,
  relativePath: string,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string } {
  if (!relativePath || relativePath.includes('\0') || isAbsolute(relativePath)) {
    return { ok: false, reason: 'Model relativePath must be a bounded relative path' };
  }
  const candidate = resolve(rootReal, relativePath);
  const rel = relative(rootReal, candidate);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, reason: 'Model relativePath escapes confined model root' };
  }
  return { ok: true, path: candidate };
}

async function verifySingleModelEntry(
  entry: VisionModelCatalogEntry,
  rootReal: string | undefined,
  revokedIds: ReadonlySet<string> | undefined,
): Promise<VerifiedVisionModelRecord> {
  const base = baseRecordMetadata(entry);
  const isRevoked = entry.revoked === true || revokedIds?.has(entry.modelId) === true;
  if (isRevoked) {
    return {
      ...base,
      state: 'revoked',
      revoked: true,
      revocationReason: entry.revocationReason ?? 'Model asset revoked by local policy.',
      diagnosticCode: 'MODEL_REVOKED',
      recoveryAction: recoveryActionForModelState('revoked', entry.displayName),
    };
  }

  if (rootReal === undefined) {
    return {
      ...base,
      state: 'missing',
      revoked: false,
      diagnosticCode: 'MODEL_ROOT_MISSING',
      recoveryAction: recoveryActionForModelState('missing', entry.displayName),
    };
  }

  const confined = resolveConfinedModelPath(rootReal, entry.relativePath);
  if (!confined.ok) {
    return {
      ...base,
      state: 'unreadable',
      revoked: false,
      diagnosticCode: 'MODEL_PATH_ESCAPED',
      recoveryAction: confined.reason,
    };
  }

  let before: BigIntStats;
  try {
    const parentPath = dirname(confined.path);
    const parentRel = relative(rootReal, parentPath);
    if (parentRel.startsWith('..') || isAbsolute(parentRel)) {
      return {
        ...base,
        state: 'symlink-rejected',
        revoked: false,
        diagnosticCode: 'SYMLINK_REJECTED',
        recoveryAction: recoveryActionForModelState('symlink-rejected', entry.displayName),
      };
    }
    let cursor = rootReal;
    for (const part of parentRel.split(/[\\/]+/).filter(Boolean)) {
      cursor = join(cursor, part);
      const segStat = await lstat(cursor);
      if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
        return {
          ...base,
          state: 'symlink-rejected',
          revoked: false,
          diagnosticCode: 'SYMLINK_REJECTED',
          recoveryAction: recoveryActionForModelState('symlink-rejected', entry.displayName),
        };
      }
    }
    const parentReal = await realpath(parentPath);
    const parentRealRel = relative(rootReal, parentReal);
    if (parentRealRel.startsWith('..') || isAbsolute(parentRealRel)) {
      return {
        ...base,
        state: 'symlink-rejected',
        revoked: false,
        diagnosticCode: 'SYMLINK_REJECTED',
        recoveryAction: recoveryActionForModelState('symlink-rejected', entry.displayName),
      };
    }
    before = await lstat(confined.path, { bigint: true });
  } catch (error) {
    const state: VisionModelVerificationState =
      isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR') ? 'missing' : 'unreadable';
    return {
      ...base,
      state,
      revoked: false,
      diagnosticCode: state === 'missing' ? 'MODEL_MISSING' : 'MODEL_UNREADABLE',
      recoveryAction: recoveryActionForModelState(state, entry.displayName),
    };
  }

  if (before.isSymbolicLink() || !before.isFile()) {
    const state: VisionModelVerificationState = before.isSymbolicLink()
      ? 'symlink-rejected'
      : 'unreadable';
    return {
      ...base,
      state,
      revoked: false,
      diagnosticCode: state === 'symlink-rejected' ? 'SYMLINK_REJECTED' : 'NOT_REGULAR_FILE',
      recoveryAction: recoveryActionForModelState(state, entry.displayName),
    };
  }

  const noFollow = (constants as { readonly O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(confined.path, constants.O_RDONLY | noFollow);
    const opened = await handle.stat({ bigint: true });
    if (!sameRegularFile(before, opened)) {
      return {
        ...base,
        state: 'unreadable',
        revoked: false,
        diagnosticCode: 'FILE_CHANGED_DURING_READ',
        recoveryAction: recoveryActionForModelState('unreadable', entry.displayName),
      };
    }

    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(256 * 1024);
    let totalBytes = 0;
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, totalBytes);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }

    const afterHandle = await handle.stat({ bigint: true });
    const afterLstat = await lstat(confined.path, { bigint: true });
    if (
      afterLstat.isSymbolicLink() ||
      !sameRegularFile(opened, afterHandle) ||
      !sameRegularFile(opened, afterLstat)
    ) {
      return {
        ...base,
        state: 'unreadable',
        revoked: false,
        diagnosticCode: 'FILE_CHANGED_DURING_READ',
        recoveryAction: recoveryActionForModelState('unreadable', entry.displayName),
      };
    }

    const observedSha256 = hash.digest('hex');
    if (!isPinnedDigest(entry.expectedSha256)) {
      return {
        ...base,
        state: 'digest-mismatch',
        observedSha256,
        observedBytes: totalBytes,
        revoked: false,
        diagnosticCode: 'UNPINNED_CATALOG_DIGEST',
        recoveryAction: recoveryActionForModelState('digest-mismatch', entry.displayName),
      };
    }

    const bytesMatch = entry.expectedBytes === undefined || totalBytes === entry.expectedBytes;
    const digestMatches = observedSha256 === entry.expectedSha256.toLowerCase() && bytesMatch;
    const state: VisionModelVerificationState = digestMatches ? 'ready' : 'digest-mismatch';
    return {
      ...base,
      state,
      observedSha256,
      observedBytes: totalBytes,
      revoked: false,
      ...(digestMatches ? {} : { diagnosticCode: 'DIGEST_MISMATCH' }),
      recoveryAction: recoveryActionForModelState(state, entry.displayName),
    };
  } catch (error) {
    const state: VisionModelVerificationState = isErrno(error, 'ELOOP')
      ? 'symlink-rejected'
      : 'unreadable';
    return {
      ...base,
      state,
      revoked: false,
      diagnosticCode: state === 'symlink-rejected' ? 'SYMLINK_REJECTED' : 'MODEL_UNREADABLE',
      recoveryAction: recoveryActionForModelState(state, entry.displayName),
    };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Verifies local vision/matte models under `modelRootDir` using `O_NOFOLLOW`
 * and streaming SHA-256 verification. Never makes network calls or triggers
 * background downloads.
 */
export async function verifyLocalVisionModelInventory(
  catalog: readonly VisionModelCatalogEntry[],
  modelRootDir: string,
  options: VerifyModelInventoryOptions = {},
): Promise<VisionModelInventoryReport> {
  let rootReal: string | undefined;
  let confined = false;
  try {
    const resolvedRoot = resolve(modelRootDir);
    const rootLstat = await lstat(resolvedRoot);
    if (rootLstat.isDirectory() && !rootLstat.isSymbolicLink()) {
      rootReal = await realpath(resolvedRoot);
      confined = true;
    }
  } catch {
    rootReal = undefined;
  }

  const models = await Promise.all(
    catalog.map((entry) => verifySingleModelEntry(entry, rootReal, options.revokedModelIds)),
  );
  return {
    checkedAt: new Date().toISOString(),
    modelRootConfined: confined,
    networkRequestsMade: 0,
    backgroundPaidGeneration: false,
    models,
    featureStatuses: summarizeVisionFeatureStatuses(models),
  };
}
