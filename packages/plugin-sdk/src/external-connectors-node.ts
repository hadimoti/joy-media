/**
 * Node-only external connector materializers (`OF-138` Dropbox scoped asset import).
 * Uses `lstatSync` (ENOENT-only) + `O_NOFOLLOW` descriptor writes + SHA-256 checksum verification.
 * NEVER import this module from `./browser.ts`.
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { ConnectorConsentError } from './connector-guard.js';
import {
  evaluateExternalConnectorRole,
  type ExternalConnectorConfig,
  type ExternalConnectorRoleEvaluation,
} from './external-connectors.js';
import { isWithinCanonicalRoot, resolveConfinedPluginPath } from './sandbox-node.js';

export interface DropboxImportResult {
  readonly ok: true;
  readonly dropboxPath: string;
  readonly localPath: string;
  readonly relativePath: string;
  readonly bytesWritten: number;
  readonly sha256: string;
  readonly checksumVerified: true;
  readonly redactedDiagnostics: readonly string[];
}

export interface DropboxLocalCopyVerification {
  readonly exists: boolean;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly matchesExpected: boolean;
}

export interface DropboxConnector {
  getStatus(): ExternalConnectorRoleEvaluation;
  importScopedAsset(input: {
    readonly contentEndpointUrl: string;
    readonly dropboxPath: string;
    readonly allowedScopedPaths: readonly string[];
    readonly projectMediaDir: string;
    readonly targetRelativePath: string;
    readonly expectedSha256?: string;
    readonly overwriteExisting?: boolean;
    readonly signal?: AbortSignal;
    readonly idempotencyKey?: string;
  }): Promise<DropboxImportResult>;
  fetchRemoteMetadata(input: {
    readonly metadataEndpointUrl: string;
    readonly dropboxPath: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly ok: true;
    readonly dropboxPath: string;
    readonly metadata: unknown;
    readonly redactedDiagnostics: readonly string[];
  }>;
  verifyLocalMaterializedCopy(
    projectMediaDir: string,
    targetRelativePath: string,
    expectedSha256: string,
  ): DropboxLocalCopyVerification;
}

function lstatEnoentOnly(targetPath: string, connectorId: string) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return undefined;
    }
    throw new ConnectorConsentError(
      'connector/access-denied',
      `Unable to inspect target path "${targetPath}" safely.`,
      connectorId,
    );
  }
}

function normalizeDropboxScopedPath(rawPath: string): string | undefined {
  if (
    typeof rawPath !== 'string' ||
    !rawPath.startsWith('/') ||
    rawPath.includes('\\') ||
    rawPath.includes('\0') ||
    /%2e|%5c|%00/i.test(rawPath)
  ) {
    return undefined;
  }
  const segments = rawPath.slice(1).split('/');
  if (segments.some((s) => s.length === 0 || s === '.' || s === '..')) {
    return undefined;
  }
  return `/${segments.join('/')}`;
}

function isDropboxPathInScope(
  normalizedPath: string,
  allowedScopedPaths: readonly string[],
): boolean {
  for (const allowedRaw of allowedScopedPaths) {
    const allowed = normalizeDropboxScopedPath(allowedRaw);
    if (allowed === undefined) continue;
    if (normalizedPath === allowed || normalizedPath.startsWith(`${allowed}/`)) {
      return true;
    }
  }
  return false;
}

function resolveDropboxConfinedPath(
  projectMediaDir: string,
  targetRelativePath: string,
  allowNonExistentLeaf = false,
) {
  try {
    return resolveConfinedPluginPath(
      projectMediaDir,
      targetRelativePath,
      'connector:dropbox',
      { allowNonExistentLeaf },
    );
  } catch (error) {
    throw new ConnectorConsentError(
      'connector/access-denied',
      error instanceof Error ? error.message : String(error),
      'dropbox',
    );
  }
}

function readConfinedFileSha256(
  projectMediaDir: string,
  targetRelativePath: string,
): { readonly sha256: string; readonly bytes: number } | undefined {
  const { canonicalRoot, resolvedPath } = resolveDropboxConfinedPath(
    projectMediaDir,
    targetRelativePath,
  );
  const lst = lstatEnoentOnly(resolvedPath, 'dropbox');
  if (lst === undefined) return undefined;
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new ConnectorConsentError(
      'connector/access-denied',
      `Refusing symlink or non-regular file at "${targetRelativePath}".`,
      'dropbox',
    );
  }
  const realTarget = realpathSync(resolvedPath);
  if (!isWithinCanonicalRoot(canonicalRoot, realTarget)) {
    throw new ConnectorConsentError(
      'connector/access-denied',
      `Local file "${targetRelativePath}" resolves outside project media root.`,
      'dropbox',
    );
  }
  const noFollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const fd = openSync(realTarget, constants.O_RDONLY | noFollow);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new ConnectorConsentError(
        'connector/access-denied',
        `Target "${targetRelativePath}" is not a regular file.`,
        'dropbox',
      );
    }
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let totalBytes = 0;
    while (true) {
      const readBytes = readSync(fd, chunk, 0, chunk.byteLength, null);
      if (readBytes === 0) break;
      totalBytes += readBytes;
      hash.update(chunk.subarray(0, readBytes));
    }
    return { sha256: hash.digest('hex'), bytes: totalBytes };
  } finally {
    closeSync(fd);
  }
}

export function createDropboxConnector(config?: ExternalConnectorConfig): DropboxConnector {
  return {
    getStatus: () => evaluateExternalConnectorRole('dropbox', config),

    async importScopedAsset(input) {
      if (config?.consentGuard === undefined) {
        const evalRes = evaluateExternalConnectorRole('dropbox', config);
        throw new ConnectorConsentError('connector/not-configured', evalRes.reason, 'dropbox');
      }
      const guard = config.consentGuard;

      const normalizedDropboxPath = normalizeDropboxScopedPath(input.dropboxPath);
      if (
        normalizedDropboxPath === undefined ||
        !isDropboxPathInScope(normalizedDropboxPath, input.allowedScopedPaths)
      ) {
        throw new ConnectorConsentError(
          'connector/scope-denied',
          `Dropbox path "${input.dropboxPath}" is outside the user's scoped file selection.`,
          'dropbox',
        );
      }

      const { canonicalRoot, resolvedPath, segments } = resolveDropboxConfinedPath(
        input.projectMediaDir,
        input.targetRelativePath,
        true,
      );

      const response = await guard.executeFetch({
        url: input.contentEndpointUrl,
        method: 'POST',
        requiredScope: 'dropbox.files.read',
        headers: {
          'dropbox-api-arg': JSON.stringify({ path: normalizedDropboxPath }),
        },
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
      });

      if (!response.ok) {
        throw new ConnectorConsentError(
          response.status === 401 || response.status === 403
            ? 'connector/access-denied'
            : 'connector/network-error',
          guard.redact(`Dropbox scoped import failed (HTTP ${response.status}).`),
          'dropbox',
          response.status,
        );
      }

      const downloadedSha256 = createHash('sha256').update(response.bodyBytes).digest('hex');
      const headerSha = response.headers['x-content-sha256']?.trim().toLowerCase();
      if (headerSha !== undefined && headerSha.length > 0 && headerSha !== downloadedSha256) {
        throw new ConnectorConsentError(
          'connector/checksum-mismatch',
          'Downloaded Dropbox asset failed server x-content-sha256 integrity verification.',
          'dropbox',
        );
      }
      if (
        input.expectedSha256 !== undefined &&
        input.expectedSha256.toLowerCase() !== downloadedSha256
      ) {
        throw new ConnectorConsentError(
          'connector/checksum-mismatch',
          'Downloaded Dropbox asset SHA-256 did not match expected checksum.',
          'dropbox',
        );
      }

      // Inspect every parent segment with lstatSync (ENOENT-only), refusing symlinks/junctions.
      let cur = canonicalRoot;
      for (let i = 0; i < segments.length - 1; i++) {
        cur = join(cur, segments[i]!);
        let lst = lstatEnoentOnly(cur, 'dropbox');
        if (lst === undefined) {
          try {
            mkdirSync(cur);
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
              throw new ConnectorConsentError(
                'connector/access-denied',
                `Failed to create project directory for "${input.targetRelativePath}".`,
                'dropbox',
              );
            }
          }
          lst = lstatEnoentOnly(cur, 'dropbox');
        }
        if (lst === undefined || lst.isSymbolicLink() || !lst.isDirectory()) {
          throw new ConnectorConsentError(
            'connector/access-denied',
            `Refused symlink or non-directory segment while materializing "${input.targetRelativePath}".`,
            'dropbox',
          );
        }
        if (!isWithinCanonicalRoot(canonicalRoot, realpathSync(cur))) {
          throw new ConnectorConsentError(
            'connector/access-denied',
            `Parent directory escapes project media root for "${input.targetRelativePath}".`,
            'dropbox',
          );
        }
      }

      const leafStat = lstatEnoentOnly(resolvedPath, 'dropbox');
      if (leafStat !== undefined) {
        if (leafStat.isSymbolicLink()) {
          throw new ConnectorConsentError(
            'connector/access-denied',
            `Refusing to write through symlink or dangling link "${input.targetRelativePath}".`,
            'dropbox',
          );
        }
        if (!leafStat.isFile()) {
          throw new ConnectorConsentError(
            'connector/access-denied',
            `Target "${input.targetRelativePath}" is not a regular file.`,
            'dropbox',
          );
        }
        if (input.overwriteExisting !== true) {
          throw new ConnectorConsentError(
            'connector/target-exists',
            `Project-owned target "${input.targetRelativePath}" already exists; refusing overwrite.`,
            'dropbox',
          );
        }
      }

      const parentReal = realpathSync(dirname(resolvedPath));
      const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
      const normParent = process.platform === 'win32' ? parentReal.toLowerCase() : parentReal;
      if (normParent !== normRoot && !isWithinCanonicalRoot(canonicalRoot, parentReal)) {
        throw new ConnectorConsentError(
          'connector/access-denied',
          `Target parent escapes project media root.`,
          'dropbox',
        );
      }

      const noFollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
      const flags =
        (input.overwriteExisting === true
          ? constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC
          : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL) | noFollow;
      const fd = openSync(resolvedPath, flags, 0o644);
      try {
        const fdStat = fstatSync(fd);
        if (!fdStat.isFile()) {
          throw new ConnectorConsentError(
            'connector/access-denied',
            `Opened target "${input.targetRelativePath}" is not a regular file.`,
            'dropbox',
          );
        }
        writeFileSync(fd, response.bodyBytes);
      } finally {
        closeSync(fd);
      }

      const verified = readConfinedFileSha256(input.projectMediaDir, input.targetRelativePath);
      if (verified === undefined || verified.sha256 !== downloadedSha256) {
        throw new ConnectorConsentError(
          'connector/checksum-mismatch',
          'Materialized Dropbox file SHA-256 verification failed after write.',
          'dropbox',
        );
      }

      return {
        ok: true,
        dropboxPath: normalizedDropboxPath,
        localPath: resolvedPath,
        relativePath: input.targetRelativePath,
        bytesWritten: verified.bytes,
        sha256: verified.sha256,
        checksumVerified: true,
        redactedDiagnostics: response.redactedDiagnostics,
      };
    },

    async fetchRemoteMetadata(input) {
      if (config?.consentGuard === undefined) {
        const evalRes = evaluateExternalConnectorRole('dropbox', config);
        throw new ConnectorConsentError('connector/not-configured', evalRes.reason, 'dropbox');
      }
      const guard = config.consentGuard;
      const normalizedDropboxPath = normalizeDropboxScopedPath(input.dropboxPath);
      if (normalizedDropboxPath === undefined) {
        throw new ConnectorConsentError(
          'connector/scope-denied',
          `Invalid Dropbox path "${input.dropboxPath}".`,
          'dropbox',
        );
      }
      const res = await guard.executeFetch({
        url: input.metadataEndpointUrl,
        method: 'POST',
        requiredScope: 'dropbox.files.read',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: normalizedDropboxPath }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      if (!res.ok) {
        throw new ConnectorConsentError(
          res.status === 401 || res.status === 403
            ? 'connector/access-denied'
            : 'connector/network-error',
          guard.redact(`Dropbox metadata request failed (HTTP ${res.status}).`),
          'dropbox',
          res.status,
        );
      }
      let metadata: unknown = res.bodyText;
      try {
        metadata = guard.redactObject(JSON.parse(res.bodyText));
      } catch {
        // Keep redacted text if non-JSON.
      }
      return {
        ok: true,
        dropboxPath: normalizedDropboxPath,
        metadata,
        redactedDiagnostics: res.redactedDiagnostics,
      };
    },

    verifyLocalMaterializedCopy(projectMediaDir, targetRelativePath, expectedSha256) {
      try {
        const res = readConfinedFileSha256(projectMediaDir, targetRelativePath);
        if (res === undefined) {
          return { exists: false, matchesExpected: false };
        }
        return {
          exists: true,
          sha256: res.sha256,
          bytes: res.bytes,
          matchesExpected: res.sha256 === expectedSha256.toLowerCase(),
        };
      } catch {
        return { exists: false, matchesExpected: false };
      }
    },
  };
}
