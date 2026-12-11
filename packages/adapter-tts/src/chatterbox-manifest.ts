import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const PERSIAN_CHATTERBOX_CHECKPOINT_FILENAME = 't3_fa_expressive.safetensors' as const;
export const PERSIAN_CHATTERBOX_CHECKPOINT_SIZE_BYTES = 2_143_989_752;
export const PERSIAN_CHATTERBOX_CHECKPOINT_SHA256 =
  '6afe503b1b1202633ecaa3bc931358c26769d3532775cd4df1020ff014e53847';
export const PERSIAN_CHATTERBOX_MIT_COMMIT = 'db2ce3243b6e93af0b3e44bda1287cb530731a24';
export const PERSIAN_CHATTERBOX_CHECKPOINT_COMMIT = '036bc77f73899e38a068c011ab554ae4b073e77b';
export const PERSIAN_CHATTERBOX_MIT_NOTICE_SHA256 =
  '68e12dab572f868ea728c87953a9788053f7ebf73d51b7d4325bb81ce0fc400f';

export const PERSIAN_CHATTERBOX_MIT_ATTRIBUTION_TEXT = [
  'MIT License',
  '',
  'Copyright (c) 2026 Ramin Mahmoodi',
  '',
  'Permission is hereby granted, free of charge, to any person obtaining a copy',
  'of this software and associated documentation files (the "Software"), to deal',
  'in the Software without restriction, including without limitation the rights',
  'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
  'copies of the Software, and to permit persons to whom the Software is',
  'furnished to do so, subject to the following conditions:',
  '',
  'The above copyright notice and this permission notice shall be included in all',
  'copies or substantial portions of the Software.',
  '',
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
  'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
  'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
  'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
  'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
  'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
  'SOFTWARE.',
].join('\n');

export interface ChatterboxLicenseMetadata {
  readonly modelId: 'chatterbox-fa';
  readonly checkpointFilename: typeof PERSIAN_CHATTERBOX_CHECKPOINT_FILENAME;
  readonly checkpointSha256: typeof PERSIAN_CHATTERBOX_CHECKPOINT_SHA256;
  readonly checkpointBytes: typeof PERSIAN_CHATTERBOX_CHECKPOINT_SIZE_BYTES;
  readonly checkpointLicense: 'MIT';
  readonly redistributableWithNotice: true;
  readonly author: 'Ramin Mahmoodi';
  readonly upstreamRepoUrl: 'https://huggingface.co/ramin-mahmoodi/Chatterbox-Persian-Expressive';
  readonly upstreamMitCommit: typeof PERSIAN_CHATTERBOX_MIT_COMMIT;
  readonly upstreamCheckpointCommit: typeof PERSIAN_CHATTERBOX_CHECKPOINT_COMMIT;
  readonly upstreamMitNoticeSha256: typeof PERSIAN_CHATTERBOX_MIT_NOTICE_SHA256;
  readonly historicalLicense: 'CC-BY-NC-4.0';
  readonly historicalUsageRestriction: 'non-commercial-only';
  readonly productUsagePolicy: 'personal-noncommercial';
  readonly attributionNotice: string;
}

export const PERSIAN_CHATTERBOX_LICENSE_METADATA: ChatterboxLicenseMetadata = {
  modelId: 'chatterbox-fa',
  checkpointFilename: PERSIAN_CHATTERBOX_CHECKPOINT_FILENAME,
  checkpointSha256: PERSIAN_CHATTERBOX_CHECKPOINT_SHA256,
  checkpointBytes: PERSIAN_CHATTERBOX_CHECKPOINT_SIZE_BYTES,
  checkpointLicense: 'MIT',
  redistributableWithNotice: true,
  author: 'Ramin Mahmoodi',
  upstreamRepoUrl: 'https://huggingface.co/ramin-mahmoodi/Chatterbox-Persian-Expressive',
  upstreamMitCommit: PERSIAN_CHATTERBOX_MIT_COMMIT,
  upstreamCheckpointCommit: PERSIAN_CHATTERBOX_CHECKPOINT_COMMIT,
  upstreamMitNoticeSha256: PERSIAN_CHATTERBOX_MIT_NOTICE_SHA256,
  historicalLicense: 'CC-BY-NC-4.0',
  historicalUsageRestriction: 'non-commercial-only',
  productUsagePolicy: 'personal-noncommercial',
  attributionNotice: PERSIAN_CHATTERBOX_MIT_ATTRIBUTION_TEXT,
};

export interface NoticeReconciliationInput {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly noticeText: string;
  readonly declaredLicense?: string;
}

export interface NoticeReconciliationResult {
  readonly reconciled: boolean;
  readonly checkpointLicense: 'MIT' | 'unrecognized';
  readonly redistributable: boolean;
  readonly author: 'Ramin Mahmoodi';
  readonly upstreamMitCommit: string;
  readonly historicalLicense: 'CC-BY-NC-4.0';
  readonly productUsagePolicy: 'personal-noncommercial';
  readonly diagnostics: readonly string[];
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;

export function reconcilePersianChatterboxLicenseNotice(
  input: NoticeReconciliationInput,
): NoticeReconciliationResult {
  const diagnostics: string[] = [];
  const normalizedSha = input.sha256.trim().toLowerCase();
  const shaMatches = normalizedSha === PERSIAN_CHATTERBOX_CHECKPOINT_SHA256;
  const sizeMatches = input.sizeBytes === PERSIAN_CHATTERBOX_CHECKPOINT_SIZE_BYTES;
  const checkpointMatches = shaMatches && sizeMatches;

  if (!shaMatches) {
    diagnostics.push('CHECKPOINT_SHA256_MISMATCH');
  }
  if (!sizeMatches) {
    diagnostics.push('CHECKPOINT_SIZE_MISMATCH');
  }
  if (input.declaredLicense !== undefined && input.declaredLicense.trim().toUpperCase() !== 'MIT') {
    diagnostics.push('DECLARED_LICENSE_MISMATCH');
  }

  const notice = input.noticeText;
  const hasMitPhrase =
    /\bMIT License\b/iu.test(notice) &&
    /Permission is hereby granted, free of charge/iu.test(notice) &&
    /without restriction/iu.test(notice);
  const hasAttribution = /Ramin Mahmoodi/iu.test(notice);
  const hasProvenanceAnchor =
    notice.includes(PERSIAN_CHATTERBOX_MIT_COMMIT) ||
    notice.toLowerCase().includes(PERSIAN_CHATTERBOX_CHECKPOINT_SHA256);

  if (!hasMitPhrase) {
    diagnostics.push('MIT_LICENSE_TEXT_MISSING');
  }
  if (!hasAttribution) {
    diagnostics.push('UPSTREAM_ATTRIBUTION_MISSING');
  }
  if (!hasProvenanceAnchor) {
    diagnostics.push('UPSTREAM_PROVENANCE_ANCHOR_MISSING');
  }

  const reconciled = diagnostics.length === 0 && checkpointMatches;
  return {
    reconciled,
    checkpointLicense: checkpointMatches ? 'MIT' : 'unrecognized',
    redistributable: reconciled,
    author: PERSIAN_CHATTERBOX_LICENSE_METADATA.author,
    upstreamMitCommit: PERSIAN_CHATTERBOX_MIT_COMMIT,
    historicalLicense: PERSIAN_CHATTERBOX_LICENSE_METADATA.historicalLicense,
    productUsagePolicy: PERSIAN_CHATTERBOX_LICENSE_METADATA.productUsagePolicy,
    diagnostics,
  };
}

export type WeightRole = 'checkpoint' | 'base' | 'tokenizer' | 'engine' | 'notice';

export interface WeightManifestEntry {
  readonly relativePath: string;
  readonly expectedSha256: string;
  readonly expectedBytes: number;
  readonly role: WeightRole;
  readonly license: string;
  readonly redistributable: boolean;
  readonly requiresMitNotice?: boolean;
}

export interface WeightManifest {
  readonly schemaVersion: 1;
  readonly modelId: 'chatterbox-fa' | 'chatterbox-en' | 'kokoro-82m';
  readonly noticeRelativePath?: string;
  readonly entries: readonly WeightManifestEntry[];
}

export type WeightEntryStatus =
  | 'verified'
  | 'missing'
  | 'invalid-path'
  | 'symlink-rejected'
  | 'size-mismatch'
  | 'digest-mismatch'
  | 'changed-during-read'
  | 'license-notice-missing'
  | 'unreadable';

export interface VerifiedWeightEntryResult {
  readonly relativePath: string;
  readonly role: WeightRole;
  readonly status: WeightEntryStatus;
  readonly license: string;
  readonly redistributable: boolean;
  readonly observedBytes?: number;
  readonly observedSha256?: string;
}

export interface WeightManifestVerificationResult {
  readonly verified: boolean;
  readonly modelId: WeightManifest['modelId'];
  readonly noticeVerified: boolean;
  readonly redistributable: boolean;
  readonly entries: readonly VerifiedWeightEntryResult[];
  readonly diagnostics: readonly string[];
}

export function createPersianChatterboxManifest(options?: {
  readonly noticeRelativePath?: string;
  readonly companions?: readonly WeightManifestEntry[];
}): WeightManifest {
  return {
    schemaVersion: 1,
    modelId: 'chatterbox-fa',
    ...(options?.noticeRelativePath === undefined
      ? {}
      : { noticeRelativePath: options.noticeRelativePath }),
    entries: [
      {
        relativePath: PERSIAN_CHATTERBOX_CHECKPOINT_FILENAME,
        expectedSha256: PERSIAN_CHATTERBOX_CHECKPOINT_SHA256,
        expectedBytes: PERSIAN_CHATTERBOX_CHECKPOINT_SIZE_BYTES,
        role: 'checkpoint',
        license: 'MIT',
        redistributable: true,
        requiresMitNotice: true,
      },
      ...(options?.companions ?? []),
    ],
  };
}

function resolveConfinedPath(
  rootDirectory: string,
  relativePath: string,
  enforceRealParent = false,
): string | undefined {
  if (
    relativePath.length === 0 ||
    isAbsolute(relativePath) ||
    relativePath.includes('\0') ||
    relativePath.split(/[\\/]/u).some((segment) => segment === '..' || segment.length === 0)
  ) {
    return undefined;
  }
  const rootResolved = resolve(rootDirectory);
  const targetResolved = resolve(rootResolved, relativePath);
  const rel = relative(rootResolved, targetResolved);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return undefined;
  }
  if (!enforceRealParent) {
    return targetResolved;
  }
  try {
    const rootReal = realpathSync(rootResolved);
    const parentDirs = relative(rootResolved, dirname(targetResolved))
      .split(/[\\/]/u)
      .filter(Boolean);
    let cursor = rootResolved;
    for (const dirSegment of parentDirs) {
      cursor = join(cursor, dirSegment);
      const stat = lstatSync(cursor, { bigint: true });
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return undefined;
      }
    }
    const parentReal = realpathSync(dirname(targetResolved));
    const parentRel = relative(rootReal, parentReal);
    if (parentRel === '..' || parentRel.startsWith(`..${sep}`) || isAbsolute(parentRel)) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return targetResolved;
}

function readBoundedUtf8NoFollow(filePath: string, maxBytes: number): string | undefined {
  let before: BigIntStats;
  try {
    before = lstatSync(filePath, { bigint: true });
  } catch {
    return undefined;
  }
  if (before.isSymbolicLink() || !before.isFile() || before.size > BigInt(maxBytes)) {
    return undefined;
  }
  const expectedBytes = Number(before.size);
  let fd: number | undefined;
  try {
    const noFollow = constants.O_NOFOLLOW ?? 0;
    fd = openSync(filePath, constants.O_RDONLY | noFollow);
    const opened = fstatSync(fd, { bigint: true });
    if (!sameFileIdentity(before, opened)) {
      return undefined;
    }
    const buffer = Buffer.allocUnsafe(expectedBytes);
    let offset = 0;
    while (offset < expectedBytes) {
      const read = readSync(fd, buffer, offset, expectedBytes - offset, offset);
      if (read === 0) {
        return undefined;
      }
      offset += read;
    }
    const afterFd = fstatSync(fd, { bigint: true });
    const afterPath = lstatSync(filePath, { bigint: true });
    if (
      offset !== expectedBytes ||
      !sameFileIdentity(before, afterFd) ||
      !sameFileIdentity(before, afterPath)
    ) {
      return undefined;
    }
    return buffer.toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close failure */
      }
    }
  }
}

function sameFileIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.isFile() &&
    right.isFile() &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function streamFileDigest(
  filePath: string,
  expectedBytes: number,
):
  | { readonly ok: true; readonly sha256: string; readonly bytes: number }
  | {
      readonly ok: false;
      readonly status: Exclude<WeightEntryStatus, 'verified'>;
      readonly observedBytes?: number;
    } {
  let before;
  try {
    before = lstatSync(filePath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable',
    };
  }
  if (before.isSymbolicLink()) {
    return { ok: false, status: 'symlink-rejected' };
  }
  if (!before.isFile()) {
    return { ok: false, status: 'unreadable' };
  }
  if (before.size !== BigInt(expectedBytes)) {
    return { ok: false, status: 'size-mismatch', observedBytes: Number(before.size) };
  }

  let fd: number | undefined;
  try {
    const noFollow = constants.O_NOFOLLOW ?? 0;
    fd = openSync(filePath, constants.O_RDONLY | noFollow);
    const opened = fstatSync(fd, { bigint: true });
    if (!sameFileIdentity(before, opened)) {
      return { ok: false, status: 'changed-during-read' };
    }
    const hash = createHash('sha256');
    const chunkSize = Math.min(1024 * 1024, Math.max(1, expectedBytes));
    const buffer = Buffer.allocUnsafe(chunkSize);
    let offset = 0;
    while (offset < expectedBytes) {
      const read = readSync(fd, buffer, 0, Math.min(buffer.length, expectedBytes - offset), offset);
      if (read === 0) {
        return { ok: false, status: 'changed-during-read', observedBytes: offset };
      }
      hash.update(buffer.subarray(0, read));
      offset += read;
    }
    const afterFd = fstatSync(fd, { bigint: true });
    const afterPath = lstatSync(filePath, { bigint: true });
    if (
      offset !== expectedBytes ||
      !sameFileIdentity(before, afterFd) ||
      !sameFileIdentity(before, afterPath)
    ) {
      return { ok: false, status: 'changed-during-read' };
    }
    return { ok: true, sha256: hash.digest('hex'), bytes: offset };
  } catch {
    return { ok: false, status: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close failure */
      }
    }
  }
}

export interface VerifyWeightManifestOptions {
  readonly reader?: (
    relativePath: string,
    expectedBytes: number,
  ) => { readonly sha256: string; readonly bytes: number } | undefined;
  readonly readNoticeText?: (relativePath: string) => string | undefined;
}

export function verifyWeightManifest(
  rootDirectory: string,
  manifest: WeightManifest,
  options: VerifyWeightManifestOptions = {},
): WeightManifestVerificationResult {
  const diagnostics: string[] = [];
  const results: VerifiedWeightEntryResult[] = [];
  let noticeText: string | undefined;
  let noticeVerified = manifest.noticeRelativePath === undefined;

  if (manifest.noticeRelativePath !== undefined) {
    if (options.readNoticeText !== undefined) {
      noticeText = options.readNoticeText(manifest.noticeRelativePath);
    } else {
      const noticePath = resolveConfinedPath(rootDirectory, manifest.noticeRelativePath, true);
      if (noticePath !== undefined) {
        noticeText = readBoundedUtf8NoFollow(noticePath, 1024 * 1024);
      }
    }
    if (noticeText === undefined || noticeText.trim().length === 0) {
      noticeVerified = false;
      diagnostics.push(`MISSING_NOTICE:${manifest.noticeRelativePath}`);
    } else {
      noticeVerified = true;
    }
  }

  if (manifest.entries.length === 0) {
    diagnostics.push('EMPTY_WEIGHT_MANIFEST');
  }

  for (const entry of manifest.entries) {
    const expectedSha = entry.expectedSha256.trim().toLowerCase();
    if (
      !SHA256_HEX_RE.test(expectedSha) ||
      !Number.isSafeInteger(entry.expectedBytes) ||
      entry.expectedBytes < 0
    ) {
      diagnostics.push(`INVALID_MANIFEST_ENTRY:${entry.relativePath}`);
      results.push({
        relativePath: entry.relativePath,
        role: entry.role,
        status: 'unreadable',
        license: entry.license,
        redistributable: false,
      });
      continue;
    }

    const confined = resolveConfinedPath(
      rootDirectory,
      entry.relativePath,
      options.reader === undefined,
    );
    if (confined === undefined) {
      diagnostics.push(`INVALID_PATH:${entry.relativePath}`);
      results.push({
        relativePath: entry.relativePath,
        role: entry.role,
        status: 'invalid-path',
        license: entry.license,
        redistributable: false,
      });
      continue;
    }

    let measured:
      | { readonly ok: true; readonly sha256: string; readonly bytes: number }
      | {
          readonly ok: false;
          readonly status: Exclude<WeightEntryStatus, 'verified'>;
          readonly observedBytes?: number;
        };

    if (options.reader !== undefined) {
      const custom = options.reader(entry.relativePath, entry.expectedBytes);
      if (custom === undefined) {
        measured = { ok: false, status: 'missing' };
      } else if (custom.bytes !== entry.expectedBytes) {
        measured = { ok: false, status: 'size-mismatch', observedBytes: custom.bytes };
      } else {
        measured = { ok: true, sha256: custom.sha256.toLowerCase(), bytes: custom.bytes };
      }
    } else {
      measured = streamFileDigest(confined, entry.expectedBytes);
    }

    if (!measured.ok) {
      diagnostics.push(`${measured.status.toUpperCase()}:${entry.relativePath}`);
      results.push({
        relativePath: entry.relativePath,
        role: entry.role,
        status: measured.status,
        license: entry.license,
        redistributable: false,
        ...(measured.observedBytes === undefined ? {} : { observedBytes: measured.observedBytes }),
      });
      continue;
    }

    if (measured.sha256 !== expectedSha) {
      diagnostics.push(`DIGEST_MISMATCH:${entry.relativePath}`);
      results.push({
        relativePath: entry.relativePath,
        role: entry.role,
        status: 'digest-mismatch',
        license: entry.license,
        redistributable: false,
        observedBytes: measured.bytes,
        observedSha256: measured.sha256,
      });
      continue;
    }

    if (
      manifest.modelId === 'chatterbox-fa' &&
      entry.role === 'checkpoint' &&
      entry.requiresMitNotice !== false
    ) {
      const reconciled = reconcilePersianChatterboxLicenseNotice({
        sha256: measured.sha256,
        sizeBytes: measured.bytes,
        noticeText: noticeText ?? '',
        declaredLicense: entry.license,
      });
      if (!reconciled.reconciled) {
        noticeVerified = false;
        diagnostics.push(...reconciled.diagnostics);
        results.push({
          relativePath: entry.relativePath,
          role: entry.role,
          status: 'license-notice-missing',
          license: entry.license,
          redistributable: false,
          observedBytes: measured.bytes,
          observedSha256: measured.sha256,
        });
        continue;
      }
    }

    results.push({
      relativePath: entry.relativePath,
      role: entry.role,
      status: 'verified',
      license: entry.license,
      redistributable: entry.redistributable,
      observedBytes: measured.bytes,
      observedSha256: measured.sha256,
    });
  }

  const allEntriesVerified =
    results.length > 0 && results.every((entry) => entry.status === 'verified');
  const verified = allEntriesVerified && noticeVerified;
  return {
    verified,
    modelId: manifest.modelId,
    noticeVerified,
    redistributable:
      verified && results.length > 0 && results.every((entry) => entry.redistributable),
    entries: results,
    diagnostics,
  };
}
