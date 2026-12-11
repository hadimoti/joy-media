/** Verification, update approval, tier gate, sandbox, and safe-mode policy (§24.5, §29.7). */

import { createHash, sign, verify } from 'node:crypto';
import { validatePluginManifest } from './manifest.js';
import type { PluginManifestV1, PluginPermission } from './manifest.js';
export type { PluginExecutionDecision, PluginExecutionPolicy } from './policy.js';
export { decidePluginExecution } from './policy.js';
export * from './sandbox.js';
export * from './sandbox-node.js';

export interface PluginPackageSignatureV1 {
  readonly algorithm: 'ed25519';
  readonly keyId: string;
  readonly packageSha256: string;
  readonly signatureBase64: string;
}

export interface PluginPackageV1 {
  readonly manifest: unknown;
  /** Every package-relative file except signature.json, as original bytes. */
  readonly files: Readonly<Record<string, Uint8Array>>;
  readonly signature: PluginPackageSignatureV1;
}

export interface PluginTrustStore {
  readonly keys: Readonly<Record<string, string>>;
}

export interface PluginVerificationResult {
  readonly verified: boolean;
  readonly manifest?: PluginManifestV1;
  readonly packageSha256: string;
  readonly issues: readonly string[];
}

export interface PluginPermissionDiff {
  readonly added: readonly PluginPermission[];
  readonly removed: readonly PluginPermission[];
  /** Any added permission requires an explicit update approval. */
  readonly requiresApproval: boolean;
}

/** SHA-256 over a domain tag followed by sorted, 64-bit length-framed UTF-8 paths and file bytes.
 * This format intentionally invalidates signatures made with the legacy delimiter-based hash.
 */
export function hashPluginPackage(files: Readonly<Record<string, Uint8Array>>): string {
  const digest = createHash('sha256');
  digest.update('\0joy-media/plugin-package/sha256/length-framed/v1\0', 'utf8');
  const updateLength = (length: number) => {
    const frame = Buffer.alloc(8);
    frame.writeBigUInt64BE(BigInt(length));
    digest.update(frame);
  };
  for (const path of Object.keys(files).sort()) {
    if (!isPackageFilePath(path)) throw new RangeError(`invalid plugin package path "${path}"`);
    if (path === 'signature.json')
      throw new RangeError('signature.json must not be part of signed files');
    const pathBytes = Buffer.from(path, 'utf8');
    const contents = files[path]!;
    updateLength(pathBytes.length);
    digest.update(pathBytes);
    updateLength(contents.byteLength);
    digest.update(contents);
  }
  return digest.digest('hex');
}

/** Creates an Ed25519 signature over the canonical immutable package hash. */
export function signPluginPackage(
  files: Readonly<Record<string, Uint8Array>>,
  keyId: string,
  privateKey: string,
): PluginPackageSignatureV1 {
  const packageSha256 = hashPluginPackage(files);
  return {
    algorithm: 'ed25519',
    keyId,
    packageSha256,
    signatureBase64: sign(null, Buffer.from(packageSha256, 'utf8'), privateKey).toString('base64'),
  };
}

/** Validates manifest, immutable hash, and trusted Ed25519 package signature. */
export function verifyPluginPackage(
  pluginPackage: PluginPackageV1,
  trustStore: PluginTrustStore,
): PluginVerificationResult {
  const issues: string[] = [];
  let signedManifest: unknown;
  const manifestBytes = pluginPackage.files['plugin.json'];
  if (manifestBytes === undefined) issues.push('plugin/manifest-file-missing');
  else {
    try {
      signedManifest = JSON.parse(new TextDecoder().decode(manifestBytes));
    } catch {
      issues.push('plugin/manifest-file-invalid-json');
    }
  }
  if (signedManifest !== undefined && !sameJson(signedManifest, pluginPackage.manifest))
    issues.push('plugin/manifest-file-mismatch');
  const validated = validatePluginManifest(signedManifest);
  issues.push(...validated.issues.map((entry) => `${entry.code}: ${entry.message}`));
  let packageSha256 = '';
  try {
    packageSha256 = hashPluginPackage(pluginPackage.files);
  } catch (error) {
    issues.push(error instanceof Error ? error.message : String(error));
  }
  if (packageSha256 !== pluginPackage.signature.packageSha256)
    issues.push('plugin/package-hash-mismatch');
  const publicKey = trustStore.keys[pluginPackage.signature.keyId];
  if (publicKey === undefined) issues.push('plugin/signature-key-untrusted');
  if (pluginPackage.signature.algorithm !== 'ed25519')
    issues.push('plugin/signature-algorithm-unsupported');
  if (
    publicKey !== undefined &&
    packageSha256.length > 0 &&
    pluginPackage.signature.algorithm === 'ed25519'
  ) {
    try {
      const signatureValid = verify(
        null,
        Buffer.from(packageSha256, 'utf8'),
        publicKey,
        Buffer.from(pluginPackage.signature.signatureBase64, 'base64'),
      );
      if (!signatureValid) issues.push('plugin/signature-invalid');
    } catch {
      issues.push('plugin/signature-invalid');
    }
  }
  return {
    verified: issues.length === 0,
    ...(validated.manifest === undefined ? {} : { manifest: validated.manifest }),
    packageSha256,
    issues,
  };
}

export function diffPluginPermissions(
  installed: Pick<PluginManifestV1, 'permissions'>,
  candidate: Pick<PluginManifestV1, 'permissions'>,
): PluginPermissionDiff {
  const previous = new Set(installed.permissions);
  const next = new Set(candidate.permissions);
  const added = [...next].filter((permission) => !previous.has(permission)).sort();
  const removed = [...previous].filter((permission) => !next.has(permission)).sort();
  return { added, removed, requiresApproval: added.length > 0 };
}

function isPackageFilePath(value: string): boolean {
  return (
    value.length > 0 &&
    !value.startsWith('/') &&
    !/^[a-z]:/i.test(value) &&
    !value.includes('\0') &&
    Buffer.from(value, 'utf8').toString('utf8') === value &&
    !value.includes('\\') &&
    !value.split('/').some((part) => part === '' || part === '.' || part === '..')
  );
}

function sameJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}
function canonicalJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}
