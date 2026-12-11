/**
 * Node-only canonical filesystem confinement for capability-sandboxed plugins
 * (EXT-01-T1, OF-114). Never import this module from `./browser.ts`.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { PluginPermission } from './manifest.js';
import {
  PluginCapabilityDeniedError,
  principalIdForPlugin,
  type PluginPrincipalSandboxHost,
} from './sandbox.js';

const BIDI_ONLY = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function hasControlOrBidiChar(value: string): boolean {
  if (BIDI_ONLY.test(value)) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function lstatIfPresent(
  targetPath: string,
  principalId: string,
  capability?: PluginPermission,
) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return undefined;
    }
    throw new PluginCapabilityDeniedError(
      'plugin/fs-escape-denied',
      `Unable to inspect confined path "${targetPath}".`,
      principalId,
      capability,
    );
  }
}

export function isWithinCanonicalRoot(canonicalRoot: string, canonicalTarget: string): boolean {
  const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
  const normTarget = process.platform === 'win32' ? canonicalTarget.toLowerCase() : canonicalTarget;
  if (normRoot === normTarget) return false; // Must be strictly inside root, not root itself.
  const rel = relative(normRoot, normTarget);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Validates and resolves a plugin-supplied relative path against `rootDir`,
 * rejecting traversal (`..`), absolute/UNC/drive paths, null/control/bidi chars,
 * and symlinks/junctions escaping `rootDir`.
 */
export function resolveConfinedPluginPath(
  rootDir: string,
  relativePath: string,
  principalId: string,
  options: { readonly allowNonExistentLeaf?: boolean } = {},
): { readonly canonicalRoot: string; readonly resolvedPath: string; readonly segments: readonly string[] } {
  if (
    typeof relativePath !== 'string' ||
    relativePath.length === 0 ||
    relativePath.length > 1024 ||
    hasControlOrBidiChar(relativePath) ||
    hasLoneSurrogate(relativePath) ||
    relativePath.startsWith('/') ||
    relativePath.startsWith('\\') ||
    relativePath.includes('\\') ||
    /^[a-z]:/i.test(relativePath)
  ) {
    throw new PluginCapabilityDeniedError(
      'plugin/fs-escape-denied',
      `Refused unsafe plugin path "${relativePath}".`,
      principalId,
    );
  }
  const segments = relativePath.split('/');
  if (
    segments.some(
      (part) =>
        part.length === 0 ||
        part.length > 255 ||
        part === '.' ||
        part === '..' ||
        /[<>:"|?*]/.test(part) ||
        /[. ]$/.test(part) ||
        WINDOWS_RESERVED_NAME.test(part),
    )
  ) {
    throw new PluginCapabilityDeniedError(
      'plugin/fs-escape-denied',
      `Refused traversal or reserved segment in plugin path "${relativePath}".`,
      principalId,
    );
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(rootDir);
    if (!statSync(canonicalRoot).isDirectory()) {
      throw new Error('root is not a directory');
    }
  } catch {
    throw new PluginCapabilityDeniedError(
      'plugin/fs-escape-denied',
      `Confined root directory is unavailable for principal "${principalId}".`,
      principalId,
    );
  }

  let current = canonicalRoot;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]!;
    current = join(current, segment);
    const isLeaf = i === segments.length - 1;
    const lst = lstatIfPresent(current, principalId);
    if (lst === undefined) {
      if (options.allowNonExistentLeaf === true) {
        continue;
      }
      throw new PluginCapabilityDeniedError(
        'plugin/fs-escape-denied',
        `Confined path "${relativePath}" does not exist inside root.`,
        principalId,
      );
    }
    if (lst.isSymbolicLink()) {
      throw new PluginCapabilityDeniedError(
        'plugin/fs-escape-denied',
        `Symlink segment "${segment}" is forbidden in confined plugin root.`,
        principalId,
      );
    }
    const canonicalCurrent = realpathSync(current);
    if (!isWithinCanonicalRoot(canonicalRoot, canonicalCurrent)) {
      throw new PluginCapabilityDeniedError(
        'plugin/fs-escape-denied',
        `Path "${relativePath}" escapes confined plugin root.`,
        principalId,
      );
    }
    if (!isLeaf && !lst.isDirectory()) {
      throw new PluginCapabilityDeniedError(
        'plugin/fs-escape-denied',
        `Parent segment "${segment}" is not a directory.`,
        principalId,
      );
    }
  }

  const candidate = resolve(canonicalRoot, ...segments);
  if (!isWithinCanonicalRoot(canonicalRoot, candidate)) {
    throw new PluginCapabilityDeniedError(
      'plugin/fs-escape-denied',
      `Resolved path escapes confined root.`,
      principalId,
    );
  }
  return { canonicalRoot, resolvedPath: candidate, segments };
}

export function readConfinedPluginFile(
  host: PluginPrincipalSandboxHost,
  pluginId: string,
  capability: PluginPermission,
  rootDir: string,
  relativePath: string,
): Uint8Array {
  const principalId = principalIdForPlugin(pluginId);
  host.requireCapability(principalId, capability);
  const { canonicalRoot, resolvedPath } = resolveConfinedPluginPath(
    rootDir,
    relativePath,
    principalId,
  );
  const canonicalTarget = realpathSync(resolvedPath);
  if (!isWithinCanonicalRoot(canonicalRoot, canonicalTarget)) {
    throw new PluginCapabilityDeniedError(
      'plugin/fs-escape-denied',
      `Target "${relativePath}" resolves outside confined root.`,
      principalId,
      capability,
    );
  }
  const noFollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const fd = openSync(canonicalTarget, constants.O_RDONLY | noFollow);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new PluginCapabilityDeniedError(
        'plugin/fs-escape-denied',
        `Target "${relativePath}" is not a regular file.`,
        principalId,
        capability,
      );
    }
    return new Uint8Array(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

export function writeConfinedPluginFile(
  host: PluginPrincipalSandboxHost,
  pluginId: string,
  capability: PluginPermission,
  rootDir: string,
  relativePath: string,
  bytes: Uint8Array,
): string {
  const principalId = principalIdForPlugin(pluginId);
  host.requireCapability(principalId, capability);
  const { canonicalRoot, resolvedPath, segments } = resolveConfinedPluginPath(
    rootDir,
    relativePath,
    principalId,
    { allowNonExistentLeaf: true },
  );
  let cur = canonicalRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    cur = join(cur, segments[i]!);
    let lst = lstatIfPresent(cur, principalId, capability);
    if (lst === undefined) {
      try {
        mkdirSync(cur);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          throw new PluginCapabilityDeniedError(
            'plugin/fs-escape-denied',
            `Failed to create confined directory for "${relativePath}".`,
            principalId,
            capability,
          );
        }
      }
      lst = lstatIfPresent(cur, principalId, capability);
    }
    if (lst === undefined || lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new PluginCapabilityDeniedError(
        'plugin/fs-escape-denied',
        `Symlink or non-directory encountered while preparing write path "${relativePath}".`,
        principalId,
        capability,
      );
    }
    const realCur = realpathSync(cur);
    if (!isWithinCanonicalRoot(canonicalRoot, realCur)) {
      throw new PluginCapabilityDeniedError(
        'plugin/fs-escape-denied',
        `Directory "${segments[i]}" escapes confined root.`,
        principalId,
        capability,
      );
    }
  }
  const leafStat = lstatIfPresent(resolvedPath, principalId, capability);
  if (leafStat !== undefined) {
    if (leafStat.isSymbolicLink()) {
      throw new PluginCapabilityDeniedError(
        'plugin/fs-escape-denied',
        `Refusing to write through symlink "${relativePath}".`,
        principalId,
        capability,
      );
    }
    if (!leafStat.isFile()) {
      throw new PluginCapabilityDeniedError(
        'plugin/fs-escape-denied',
        `Target "${relativePath}" is not a regular file.`,
        principalId,
        capability,
      );
    }
  }
  const parentReal = realpathSync(dirname(resolvedPath));
  const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
  const normParent = process.platform === 'win32' ? parentReal.toLowerCase() : parentReal;
  if (normParent !== normRoot && !isWithinCanonicalRoot(canonicalRoot, parentReal)) {
    throw new PluginCapabilityDeniedError(
      'plugin/fs-escape-denied',
      `Target parent for "${relativePath}" escapes confined root.`,
      principalId,
      capability,
    );
  }
  const noFollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  const fd = openSync(
    resolvedPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | noFollow,
    0o644,
  );
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new PluginCapabilityDeniedError(
        'plugin/fs-escape-denied',
        `Target "${relativePath}" is not a regular file.`,
        principalId,
        capability,
      );
    }
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
  return resolvedPath;
}

export interface NodePluginFsSandbox {
  readProjectFile(relativePath: string): Uint8Array;
  readLibraryFile(relativePath: string): Uint8Array;
  readScratchFile(relativePath: string): Uint8Array;
  writeScratchFile(relativePath: string, bytes: Uint8Array): string;
}

export function createNodePluginFsSandbox(
  host: PluginPrincipalSandboxHost,
  pluginId: string,
  roots: {
    readonly projectRoot?: string;
    readonly libraryRoot?: string;
    readonly scratchRoot?: string;
  },
): NodePluginFsSandbox {
  const principalId = principalIdForPlugin(pluginId);
  const requireRoot = (root: string | undefined, label: string): string => {
    if (root === undefined || root.length === 0) {
      throw new PluginCapabilityDeniedError(
        'plugin/fs-escape-denied',
        `${label} root is not configured for "${pluginId}".`,
        principalId,
      );
    }
    return root;
  };
  return Object.freeze({
    readProjectFile: (relativePath: string) =>
      readConfinedPluginFile(
        host,
        pluginId,
        'fs.project-read',
        requireRoot(roots.projectRoot, 'project'),
        relativePath,
      ),
    readLibraryFile: (relativePath: string) =>
      readConfinedPluginFile(
        host,
        pluginId,
        'fs.library-read',
        requireRoot(roots.libraryRoot, 'library'),
        relativePath,
      ),
    readScratchFile: (relativePath: string) =>
      readConfinedPluginFile(
        host,
        pluginId,
        'worker.files:scratch',
        requireRoot(roots.scratchRoot, 'scratch'),
        relativePath,
      ),
    writeScratchFile: (relativePath: string, bytes: Uint8Array) =>
      writeConfinedPluginFile(
        host,
        pluginId,
        'worker.files:scratch',
        requireRoot(roots.scratchRoot, 'scratch'),
        relativePath,
        bytes,
      ),
  });
}
