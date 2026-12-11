import { assertNotRemovedJoyAccount, isRemovedJoyAccountProvider } from './connections-hub.js';
import { isPrivateOrInternalHost } from './internal-address.js';
import {
  evaluateEndpoint,
  findRegistryProvider,
  isCustomProviderId,
  isLoopbackHostname,
} from './registry.js';

export const VISUAL_GENERATION_MODES = [
  'text-to-image',
  'mask-aware-inpaint',
  'reference-guided',
  'image-to-video',
] as const;

export type VisualGenerationMode = (typeof VISUAL_GENERATION_MODES)[number];

export type VisualGenerationAspect = '1:1' | '4:3' | '3:4' | '16:9' | '9:16';

export type VisualGenerationModeSupport =
  | {
      readonly supported: true;
      readonly mode: VisualGenerationMode;
      readonly routeLabel: string;
      readonly modelId: string;
      readonly localOnly: boolean;
      readonly billable: boolean;
    }
  | {
      readonly supported: false;
      readonly mode: VisualGenerationMode;
      readonly reasonCode:
        'MODE_UNSUPPORTED_BY_PROVIDER' | 'PROVIDER_UNCONFIGURED' | 'REMOVED_JOY_ACCOUNT';
      readonly reason: string;
    };

export interface VisualGenerationCapabilityMatrix {
  readonly providerId: string;
  readonly configured: boolean;
  readonly modes: Readonly<Record<VisualGenerationMode, VisualGenerationModeSupport>>;
}

export interface VisualGenerationCapabilityOptions {
  readonly configured?: boolean;
  readonly localOnly?: boolean;
  readonly customSupportedModes?: readonly VisualGenerationMode[];
  readonly customModelIds?: Readonly<Partial<Record<VisualGenerationMode, string>>>;
}

export interface MaskPreservationCheck {
  readonly preserved: boolean;
  readonly totalPixels: number;
  readonly maskedPixels: number;
  readonly unmaskedPixels: number;
  readonly outsideMaskMaxDiff: number;
  readonly changedOutsideMaskPixels: number;
  readonly changedInsideMaskPixels: number;
}

export interface MaskPreservationEnforcement {
  readonly rgba: Uint8Array;
  readonly outsideMaskMaxDiff: number;
  readonly rawOutsideMaskMaxDiff: number;
  readonly clampedPixels: number;
}

export interface ProjectMediaWriteInput {
  readonly relativePath: string;
  readonly bytes: Uint8Array;
  readonly expectedSha256: string;
  readonly mimeType: string;
}

export interface ProjectMediaWriteReceipt {
  readonly storagePath: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ProjectMediaStorageSink {
  writeAtomic(input: ProjectMediaWriteInput): Promise<ProjectMediaWriteReceipt>;
}

export interface VisualGenerationReferenceImage {
  readonly id: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly subjectKind: 'face' | 'picture';
  readonly consentGranted: boolean;
}

export interface VisualGenerationBaseRequest {
  readonly providerId: string;
  readonly endpointUrl: string;
  readonly configured?: boolean;
  readonly enabled?: boolean;
  readonly localOnly?: boolean;
  readonly consentGranted: boolean;
  readonly costAcknowledged?: boolean;
  readonly prompt: string;
  readonly modelId?: string;
  readonly allowLoopbackFixture?: boolean;
  readonly customSupportedModes?: readonly VisualGenerationMode[];
  readonly rejectProviderOutsideMaskDrift?: boolean;
  readonly now?: () => string;
}

export interface TextToImageGenerationRequest extends VisualGenerationBaseRequest {
  readonly mode: 'text-to-image';
  readonly aspect: VisualGenerationAspect;
  readonly width?: number;
  readonly height?: number;
}

export interface MaskAwareInpaintGenerationRequest extends VisualGenerationBaseRequest {
  readonly mode: 'mask-aware-inpaint';
  readonly sourceImage: {
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
    readonly mimeType: string;
  };
  readonly mask: {
    readonly width: number;
    readonly height: number;
    readonly alpha: Uint8Array;
  };
}

export interface ReferenceGuidedGenerationRequest extends VisualGenerationBaseRequest {
  readonly mode: 'reference-guided';
  readonly aspect: VisualGenerationAspect;
  readonly referenceImages: readonly VisualGenerationReferenceImage[];
}

export interface ImageToVideoGenerationRequest extends VisualGenerationBaseRequest {
  readonly mode: 'image-to-video';
  readonly sourceImage: {
    readonly width: number;
    readonly height: number;
    readonly bytes: Uint8Array;
    readonly mimeType: string;
  };
  readonly durationSeconds: number;
}

export type VisualGenerationRequest =
  | TextToImageGenerationRequest
  | MaskAwareInpaintGenerationRequest
  | ReferenceGuidedGenerationRequest
  | ImageToVideoGenerationRequest;

export interface VisualGenerationAdapterOutput {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly durationUs?: number;
  readonly rgba?: Uint8Array;
  readonly modelId?: string;
}

export interface VisualGenerationAdapter {
  generate(
    request: VisualGenerationRequest,
    signal?: AbortSignal,
  ): Promise<VisualGenerationAdapterOutput>;
  encodeRgba?(
    rgba: Uint8Array,
    width: number,
    height: number,
    mimeType: string,
  ): Uint8Array | Promise<Uint8Array>;
}

export interface VisualGenerationProvenance {
  readonly providerId: string;
  readonly modelId: string;
  readonly mode: VisualGenerationMode;
  readonly prompt: string;
  readonly inputImageSha256?: string;
  readonly maskSha256?: string;
  readonly referenceImageSha256s: readonly string[];
  readonly referenceSubjectKinds: readonly ('face' | 'picture')[];
  readonly consentGranted: true;
  readonly outputSha256: string;
  readonly storagePath: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly durationUs?: number;
  readonly outsideMaskMaxDiff?: number;
  readonly rawOutsideMaskMaxDiff?: number;
  readonly createdAt: string;
}

export type VisualGenerationErrorCode =
  | 'REMOVED_JOY_ACCOUNT'
  | 'PROVIDER_UNCONFIGURED'
  | 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK'
  | 'ENDPOINT_REFUSED'
  | 'MODE_UNSUPPORTED_BY_PROVIDER'
  | 'GENERATION_CONSENT_REQUIRED'
  | 'REFERENCE_CONSENT_REQUIRED'
  | 'INVALID_GENERATION_INPUT'
  | 'INVALID_MASK_INPUT'
  | 'OUTSIDE_MASK_MODIFIED'
  | 'STORAGE_CONFINEMENT_VIOLATION'
  | 'CHECKSUM_MISMATCH'
  | 'ADAPTER_FAILED';

export type VisualGenerationResult =
  | {
      readonly ok: true;
      readonly assetId: string;
      readonly storagePath: string;
      readonly sha256: string;
      readonly bytes: number;
      readonly mimeType: string;
      readonly width: number;
      readonly height: number;
      readonly durationUs?: number;
      readonly mode: VisualGenerationMode;
      readonly providerId: string;
      readonly modelId: string;
      readonly outsideMaskMaxDiff?: number;
      readonly rawOutsideMaskMaxDiff?: number;
      readonly providerDispatched: true;
      readonly storageWritten: true;
      readonly provenance: VisualGenerationProvenance;
    }
  | {
      readonly ok: false;
      readonly code: VisualGenerationErrorCode;
      readonly message: string;
      readonly providerDispatched: boolean;
      readonly storageWritten: false;
    };

interface NodeCryptoHashInstance {
  update(data: Uint8Array): NodeCryptoHashInstance;
  digest(encoding: 'hex'): string;
}

interface NodeCryptoHashModule {
  createHash(algorithm: 'sha256'): NodeCryptoHashInstance;
}

interface NodeFsSyncModule {
  readonly constants: {
    readonly O_CREAT: number;
    readonly O_EXCL: number;
    readonly O_WRONLY: number;
    readonly O_RDONLY: number;
    readonly O_NOFOLLOW?: number;
  };
  mkdirSync(path: string, options?: { readonly recursive?: boolean }): void;
  openSync(path: string, flags: number, mode?: number): number;
  fstatSync(fd: number): { isFile(): boolean; size: number };
  writeSync(
    fd: number,
    buffer: Uint8Array,
    offset?: number,
    length?: number,
    position?: number,
  ): number;
  readSync(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): number;
  fsyncSync(fd: number): void;
  closeSync(fd: number): void;
  renameSync(oldPath: string, newPath: string): void;
  lstatSync(path: string): { isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean };
  realpathSync(path: string): string;
  unlinkSync(path: string): void;
}

interface NodePathSyncModule {
  resolve(...segments: string[]): string;
  join(...segments: string[]): string;
  sep: string;
}

const MINIMAX_MODE_MODELS: Readonly<Partial<Record<VisualGenerationMode, string>>> = {
  'text-to-image': 'MiniMax-H3-Image',
  'reference-guided': 'MiniMax-H3-SubjectRef',
  'image-to-video': 'MiniMax-H3-Lite',
};

const VALID_ASPECTS = new Set<VisualGenerationAspect>(['1:1', '4:3', '3:4', '16:9', '9:16']);

function getNodeModule<T>(name: string): T | undefined {
  const proc = (
    globalThis as {
      readonly process?: { readonly getBuiltinModule?: (moduleName: string) => unknown };
    }
  ).process;
  return proc?.getBuiltinModule?.(name) as T | undefined;
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle !== undefined) {
    const view = new Uint8Array(bytes.byteLength);
    view.set(bytes);
    const digest = await subtle.digest('SHA-256', view.buffer);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
      '',
    );
  }
  const nodeCrypto = getNodeModule<NodeCryptoHashModule>('node:crypto');
  if (nodeCrypto !== undefined) {
    return nodeCrypto.createHash('sha256').update(bytes).digest('hex');
  }
  throw new Error('SHA-256 implementation is unavailable in this runtime.');
}

function isCustomOrLocalEngine(providerId: string): boolean {
  return (
    isCustomProviderId(providerId) ||
    providerId === 'local-comfyui' ||
    providerId === 'local-diffusion'
  );
}

/**
 * Honest capability matrix per provider across text-to-image, mask-aware-inpaint,
 * reference-guided, and image-to-video. Unsupported modes report explicit
 * diagnostics instead of silently pretending capability or falling back.
 */
export function getVisualGenerationCapabilities(
  providerId: string,
  options: VisualGenerationCapabilityOptions = {},
): VisualGenerationCapabilityMatrix {
  const configured = options.configured !== false;
  if (isRemovedJoyAccountProvider(providerId)) {
    const modes = Object.fromEntries(
      VISUAL_GENERATION_MODES.map((mode) => [
        mode,
        {
          supported: false,
          mode,
          reasonCode: 'REMOVED_JOY_ACCOUNT',
          reason: `Provider '${providerId}' was removed (EXT-02); JOY-owned accounts are disallowed.`,
        },
      ]),
    ) as Record<VisualGenerationMode, VisualGenerationModeSupport>;
    return { providerId, configured: false, modes };
  }

  if (!configured) {
    const modes = Object.fromEntries(
      VISUAL_GENERATION_MODES.map((mode) => [
        mode,
        {
          supported: false,
          mode,
          reasonCode: 'PROVIDER_UNCONFIGURED',
          reason: `Provider '${providerId}' is not configured by the user.`,
        },
      ]),
    ) as Record<VisualGenerationMode, VisualGenerationModeSupport>;
    return { providerId, configured: false, modes };
  }

  if (providerId === 'minimax') {
    const modes = Object.fromEntries(
      VISUAL_GENERATION_MODES.map((mode) => {
        const modelId = MINIMAX_MODE_MODELS[mode];
        if (modelId === undefined) {
          return [
            mode,
            {
              supported: false,
              mode,
              reasonCode: 'MODE_UNSUPPORTED_BY_PROVIDER',
              reason:
                'MiniMax does not support pixel-exact mask-aware inpainting in JOY Media; configure a local or mask-capable engine.',
            },
          ];
        }
        return [
          mode,
          {
            supported: true,
            mode,
            routeLabel: 'MiniMax H3 Generation API',
            modelId,
            localOnly: false,
            billable: true,
          },
        ];
      }),
    ) as Record<VisualGenerationMode, VisualGenerationModeSupport>;
    return { providerId, configured: true, modes };
  }

  if (isCustomOrLocalEngine(providerId)) {
    const declared = new Set<VisualGenerationMode>(options.customSupportedModes ?? []);
    const localOnly = options.localOnly ?? providerId.startsWith('local-');
    const modes = Object.fromEntries(
      VISUAL_GENERATION_MODES.map((mode) => {
        if (!declared.has(mode)) {
          return [
            mode,
            {
              supported: false,
              mode,
              reasonCode: 'MODE_UNSUPPORTED_BY_PROVIDER',
              reason: `Configured engine '${providerId}' does not advertise '${mode}' support.`,
            },
          ];
        }
        return [
          mode,
          {
            supported: true,
            mode,
            routeLabel: localOnly
              ? `Local engine (${providerId})`
              : `Custom endpoint (${providerId})`,
            modelId: options.customModelIds?.[mode] ?? `${providerId}-${mode}`,
            localOnly,
            billable: !localOnly,
          },
        ];
      }),
    ) as Record<VisualGenerationMode, VisualGenerationModeSupport>;
    return { providerId, configured: true, modes };
  }

  const registered = findRegistryProvider(providerId);
  const label = registered?.label ?? providerId;
  const modes = Object.fromEntries(
    VISUAL_GENERATION_MODES.map((mode) => [
      mode,
      {
        supported: false,
        mode,
        reasonCode: 'MODE_UNSUPPORTED_BY_PROVIDER',
        reason:
          registered?.signInOnly === true
            ? `${label} sign-in cannot execute '${mode}' generation in JOY Media.`
            : `${label} does not support '${mode}' visual generation in JOY Media.`,
      },
    ]),
  ) as Record<VisualGenerationMode, VisualGenerationModeSupport>;
  return { providerId, configured: true, modes };
}

/** Verify exact pixel preservation outside the binary/alpha mask (`maskAlpha[p] === 0`). */
export function verifyOutsideMaskPreservation(
  sourceRgba: Uint8Array,
  outputRgba: Uint8Array,
  maskAlpha: Uint8Array,
): MaskPreservationCheck {
  if (
    maskAlpha.byteLength === 0 ||
    sourceRgba.byteLength !== maskAlpha.byteLength * 4 ||
    outputRgba.byteLength !== maskAlpha.byteLength * 4
  ) {
    throw new RangeError('RGBA buffers must match 4 * maskAlpha length and be non-empty.');
  }
  const totalPixels = maskAlpha.byteLength;
  let maskedPixels = 0;
  let unmaskedPixels = 0;
  let outsideMaskMaxDiff = 0;
  let changedOutsideMaskPixels = 0;
  let changedInsideMaskPixels = 0;

  for (let pixel = 0; pixel < totalPixels; pixel += 1) {
    const base = pixel * 4;
    const dr = Math.abs((outputRgba[base] ?? 0) - (sourceRgba[base] ?? 0));
    const dg = Math.abs((outputRgba[base + 1] ?? 0) - (sourceRgba[base + 1] ?? 0));
    const db = Math.abs((outputRgba[base + 2] ?? 0) - (sourceRgba[base + 2] ?? 0));
    const da = Math.abs((outputRgba[base + 3] ?? 0) - (sourceRgba[base + 3] ?? 0));
    const maxChannelDiff = Math.max(dr, dg, db, da);

    if ((maskAlpha[pixel] ?? 0) === 0) {
      unmaskedPixels += 1;
      if (maxChannelDiff > outsideMaskMaxDiff) outsideMaskMaxDiff = maxChannelDiff;
      if (maxChannelDiff > 0) changedOutsideMaskPixels += 1;
    } else {
      maskedPixels += 1;
      if (maxChannelDiff > 0) changedInsideMaskPixels += 1;
    }
  }

  return {
    preserved: outsideMaskMaxDiff === 0,
    totalPixels,
    maskedPixels,
    unmaskedPixels,
    outsideMaskMaxDiff,
    changedOutsideMaskPixels,
    changedInsideMaskPixels,
  };
}

/** Composite candidate output with strict original-pixel preservation everywhere `maskAlpha[p] === 0`. */
export function enforceOutsideMaskPreservation(
  sourceRgba: Uint8Array,
  candidateRgba: Uint8Array,
  maskAlpha: Uint8Array,
): MaskPreservationEnforcement {
  const rawCheck = verifyOutsideMaskPreservation(sourceRgba, candidateRgba, maskAlpha);
  const rgba = new Uint8Array(sourceRgba.byteLength);
  let clampedPixels = 0;

  for (let pixel = 0; pixel < maskAlpha.byteLength; pixel += 1) {
    const base = pixel * 4;
    const alpha = maskAlpha[pixel] ?? 0;
    if (alpha === 0) {
      rgba[base] = sourceRgba[base] ?? 0;
      rgba[base + 1] = sourceRgba[base + 1] ?? 0;
      rgba[base + 2] = sourceRgba[base + 2] ?? 0;
      rgba[base + 3] = sourceRgba[base + 3] ?? 0;
      if (
        candidateRgba[base] !== sourceRgba[base] ||
        candidateRgba[base + 1] !== sourceRgba[base + 1] ||
        candidateRgba[base + 2] !== sourceRgba[base + 2] ||
        candidateRgba[base + 3] !== sourceRgba[base + 3]
      ) {
        clampedPixels += 1;
      }
    } else if (alpha >= 255) {
      rgba[base] = candidateRgba[base] ?? 0;
      rgba[base + 1] = candidateRgba[base + 1] ?? 0;
      rgba[base + 2] = candidateRgba[base + 2] ?? 0;
      rgba[base + 3] = candidateRgba[base + 3] ?? 0;
    } else {
      const weight = alpha / 255;
      rgba[base] = Math.round(
        (sourceRgba[base] ?? 0) * (1 - weight) + (candidateRgba[base] ?? 0) * weight,
      );
      rgba[base + 1] = Math.round(
        (sourceRgba[base + 1] ?? 0) * (1 - weight) + (candidateRgba[base + 1] ?? 0) * weight,
      );
      rgba[base + 2] = Math.round(
        (sourceRgba[base + 2] ?? 0) * (1 - weight) + (candidateRgba[base + 2] ?? 0) * weight,
      );
      rgba[base + 3] = Math.round(
        (sourceRgba[base + 3] ?? 0) * (1 - weight) + (candidateRgba[base + 3] ?? 0) * weight,
      );
    }
  }

  const finalCheck = verifyOutsideMaskPreservation(sourceRgba, rgba, maskAlpha);
  return {
    rgba,
    outsideMaskMaxDiff: finalCheck.outsideMaskMaxDiff,
    rawOutsideMaskMaxDiff: rawCheck.outsideMaskMaxDiff,
    clampedPixels,
  };
}

function assertConfinedRelativeMediaPath(relativePath: string): string {
  const normalized = relativePath.replaceAll('\\', '/').trim();
  if (
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    normalized.includes('\0') ||
    normalized.includes(':') ||
    normalized.includes('..') ||
    (!normalized.startsWith('media/generated/') && !normalized.startsWith('media/acquired/'))
  ) {
    throw new RangeError(`Unsafe project media storage path '${relativePath}'.`);
  }
  return normalized;
}

/** Browser- and test-safe atomic in-memory project media sink verifying SHA-256 before commit. */
export function createInMemoryProjectMediaSink(): ProjectMediaStorageSink & {
  readonly files: ReadonlyMap<
    string,
    { readonly bytes: Uint8Array; readonly sha256: string; readonly mimeType: string }
  >;
} {
  const files = new Map<
    string,
    { readonly bytes: Uint8Array; readonly sha256: string; readonly mimeType: string }
  >();
  return {
    files,
    async writeAtomic(input) {
      const safePath = assertConfinedRelativeMediaPath(input.relativePath);
      if (input.bytes.byteLength === 0) {
        throw new Error('Cannot commit empty media bytes to project storage.');
      }
      const actualSha = await sha256HexBytes(input.bytes);
      if (actualSha !== input.expectedSha256) {
        throw new Error(`Checksum mismatch writing '${safePath}'.`);
      }
      const copy = new Uint8Array(input.bytes.byteLength);
      copy.set(input.bytes);
      files.set(safePath, { bytes: copy, sha256: actualSha, mimeType: input.mimeType });
      return { storagePath: safePath, sha256: actualSha, bytes: copy.byteLength };
    },
  };
}

/** Node-only atomic stage-then-rename project storage sink confined to `<projectRoot>/media/{generated,acquired}/`. */
export function createAtomicNodeProjectMediaSink(projectRoot: string): ProjectMediaStorageSink {
  const fs = getNodeModule<NodeFsSyncModule>('node:fs');
  const path = getNodeModule<NodePathSyncModule>('node:path');
  const nodeCrypto = getNodeModule<NodeCryptoHashModule>('node:crypto');
  if (fs === undefined || path === undefined) {
    throw new Error('Node filesystem sink requires a Node.js runtime.');
  }
  const resolvedRoot = path.resolve(projectRoot);
  const rootStat = fs.lstatSync(resolvedRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Storage confinement blocked symbolic link or non-directory projectRoot.');
  }
  const canonicalRoot = fs.realpathSync(resolvedRoot);
  const isWithinCanonicalRoot = (candidatePath: string): boolean =>
    candidatePath === canonicalRoot || candidatePath.startsWith(`${canonicalRoot}${path.sep}`);
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;

  return {
    async writeAtomic(input) {
      const safeRel = assertConfinedRelativeMediaPath(input.relativePath);
      if (input.bytes.byteLength === 0) {
        throw new Error('Cannot commit empty media bytes to project storage.');
      }
      const actualSha = await sha256HexBytes(input.bytes);
      if (actualSha !== input.expectedSha256) {
        throw new Error(`Checksum mismatch writing '${safeRel}'.`);
      }

      const segments = safeRel.split('/');
      const dirSegments = segments.slice(0, -1);
      const fileName = segments[segments.length - 1]!;
      let currentDir = canonicalRoot;
      for (const segment of dirSegments) {
        currentDir = path.join(currentDir, segment);
        let exists = false;
        try {
          const segStat = fs.lstatSync(currentDir);
          if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
            throw new Error(
              `Storage confinement refused symbolic link or non-directory ancestor '${segment}'.`,
            );
          }
          exists = true;
        } catch (error) {
          if ((error as { readonly code?: string }).code !== 'ENOENT') throw error;
        }
        if (!exists) {
          fs.mkdirSync(currentDir);
        }
        const canonicalSegment = fs.realpathSync(currentDir);
        if (!isWithinCanonicalRoot(canonicalSegment)) {
          throw new Error(
            `Storage confinement blocked directory junction or symlink escape at '${segment}'.`,
          );
        }
        currentDir = canonicalSegment;
      }

      const targetPath = path.join(currentDir, fileName);
      const tmpPath = path.join(currentDir, `${fileName}.tmp-${actualSha.slice(0, 8)}`);

      const assertLeafSafe = (candidatePath: string, allowRegularFile: boolean): void => {
        try {
          const leafStat = fs.lstatSync(candidatePath);
          if (leafStat.isSymbolicLink()) {
            throw new Error(`Refusing symbolic link path '${safeRel}'.`);
          }
          if (!allowRegularFile || !leafStat.isFile()) {
            throw new Error(
              `Storage confinement refused unexpected existing entry for '${safeRel}'.`,
            );
          }
        } catch (error) {
          if ((error as { readonly code?: string }).code !== 'ENOENT') throw error;
        }
      };

      assertLeafSafe(targetPath, true);
      assertLeafSafe(tmpPath, false);

      let renamed = false;
      try {
        const writeFd = fs.openSync(
          tmpPath,
          fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | noFollow,
          0o600,
        );
        try {
          if (!fs.fstatSync(writeFd).isFile()) {
            throw new Error(
              `Storage confinement refused non-regular staging descriptor for '${safeRel}'.`,
            );
          }
          let offset = 0;
          while (offset < input.bytes.byteLength) {
            const written = fs.writeSync(
              writeFd,
              input.bytes,
              offset,
              input.bytes.byteLength - offset,
              offset,
            );
            if (written <= 0) {
              throw new Error(`Short write while staging '${safeRel}'.`);
            }
            offset += written;
          }
          fs.fsyncSync(writeFd);
        } finally {
          fs.closeSync(writeFd);
        }

        fs.renameSync(tmpPath, targetPath);
        renamed = true;

        const readFd = fs.openSync(targetPath, fs.constants.O_RDONLY | noFollow);
        let verifiedSha: string;
        let totalRead = 0;
        try {
          const readStat = fs.fstatSync(readFd);
          if (!readStat.isFile()) {
            throw new Error(
              `Storage confinement refused non-regular destination descriptor for '${safeRel}'.`,
            );
          }
          const chunk = new Uint8Array(65_536);
          if (nodeCrypto !== undefined) {
            const hasher = nodeCrypto.createHash('sha256');
            for (;;) {
              const bytesRead = fs.readSync(readFd, chunk, 0, chunk.byteLength, totalRead);
              if (bytesRead <= 0) break;
              hasher.update(chunk.subarray(0, bytesRead));
              totalRead += bytesRead;
            }
            verifiedSha = hasher.digest('hex');
          } else {
            const parts: Uint8Array[] = [];
            for (;;) {
              const bytesRead = fs.readSync(readFd, chunk, 0, chunk.byteLength, totalRead);
              if (bytesRead <= 0) break;
              const copy = new Uint8Array(bytesRead);
              copy.set(chunk.subarray(0, bytesRead));
              parts.push(copy);
              totalRead += bytesRead;
            }
            const combined = new Uint8Array(totalRead);
            let pos = 0;
            for (const part of parts) {
              combined.set(part, pos);
              pos += part.byteLength;
            }
            verifiedSha = await sha256HexBytes(combined);
          }
        } finally {
          fs.closeSync(readFd);
        }

        if (verifiedSha !== actualSha || totalRead !== input.bytes.byteLength) {
          throw new Error(`Post-rename verification failed for '${safeRel}'.`);
        }
        return { storagePath: safeRel, sha256: actualSha, bytes: totalRead };
      } catch (error) {
        if (!renamed) {
          try {
            fs.unlinkSync(tmpPath);
          } catch {
            // Best-effort cleanup of temp staging file.
          }
        }
        throw error;
      }
    },
  };
}

function validateVisualEndpoint(request: VisualGenerationRequest): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(request.endpointUrl);
  } catch {
    return 'Generation endpoint URL must be a valid absolute URL.';
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return 'Generation endpoint URL must not contain embedded credentials.';
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (request.allowLoopbackFixture === true && (isLoopbackHostname(host) || host === '::1')) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'Loopback generation fixture must use http:// or https://.';
    }
    return undefined;
  }
  const providerForPolicy = isCustomOrLocalEngine(request.providerId)
    ? 'openai-compatible'
    : request.providerId;
  const verdict = evaluateEndpoint(providerForPolicy, request.endpointUrl, {
    consentToPublicEndpoint: request.consentGranted,
  });
  if (!verdict.allowed) {
    return verdict.reason;
  }
  if (!isLoopbackHostname(host) && isPrivateOrInternalHost(host)) {
    return 'Private or internal network addresses are refused for generation endpoints.';
  }
  return undefined;
}

function extensionForMime(mimeType: string, mode: VisualGenerationMode): string {
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'video/mp4') return 'mp4';
  if (mimeType === 'video/webm') return 'webm';
  if (mimeType === 'application/octet-stream' && mode === 'mask-aware-inpaint') return 'rgba';
  return mode === 'image-to-video' ? 'mp4' : 'png';
}

function failPreflight(
  code: VisualGenerationErrorCode,
  message: string,
): Extract<VisualGenerationResult, { readonly ok: false }> {
  return { ok: false, code, message, providerDispatched: false, storageWritten: false };
}

/**
 * Preflight + execute a user-configured visual generation job (`OF-140`),
 * landing verified bytes atomically into project-owned storage with pre-call
 * consent/cost checks, honest capability matrices, and exact outside-mask pixel
 * preservation (`outsideMaskMaxDiff === 0`).
 */
export async function executeVisualGeneration(options: {
  readonly request: VisualGenerationRequest;
  readonly adapter: VisualGenerationAdapter;
  readonly storageSink: ProjectMediaStorageSink;
  readonly signal?: AbortSignal;
}): Promise<VisualGenerationResult> {
  const { request, adapter, storageSink, signal } = options;

  try {
    assertNotRemovedJoyAccount(request.providerId);
  } catch (error) {
    return failPreflight(
      'REMOVED_JOY_ACCOUNT',
      error instanceof Error ? error.message : 'JOY-owned accounts are removed.',
    );
  }

  if (request.configured !== true || request.enabled === false) {
    return failPreflight(
      'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
      `Visual generation route '${request.providerId}' is not configured/enabled; no paid fallback was attempted.`,
    );
  }

  const endpointProblem = validateVisualEndpoint(request);
  if (endpointProblem !== undefined) {
    return failPreflight('ENDPOINT_REFUSED', endpointProblem);
  }

  const matrix = getVisualGenerationCapabilities(request.providerId, {
    configured: request.configured,
    ...(request.localOnly === undefined ? {} : { localOnly: request.localOnly }),
    ...(request.customSupportedModes === undefined
      ? {}
      : { customSupportedModes: request.customSupportedModes }),
  });
  const modeSupport = matrix.modes[request.mode];
  if (!modeSupport.supported) {
    return failPreflight(
      modeSupport.reasonCode === 'PROVIDER_UNCONFIGURED'
        ? 'PROVIDER_UNCONFIGURED'
        : 'MODE_UNSUPPORTED_BY_PROVIDER',
      modeSupport.reason,
    );
  }

  if (request.consentGranted !== true) {
    return failPreflight(
      'GENERATION_CONSENT_REQUIRED',
      'Explicit user consent is required before sending media or prompts to a generation provider.',
    );
  }
  if (modeSupport.billable && request.costAcknowledged !== true) {
    return failPreflight(
      'GENERATION_CONSENT_REQUIRED',
      'Explicit cost card approval is required before calling a metered provider.',
    );
  }
  if (request.prompt.trim().length === 0 || request.prompt.length > 2_000) {
    return failPreflight(
      'INVALID_GENERATION_INPUT',
      'Prompt must be non-empty and at most 2,000 characters.',
    );
  }

  let inputImageSha256: string | undefined;
  let maskSha256: string | undefined;
  const referenceImageSha256s: string[] = [];
  const referenceSubjectKinds: ('face' | 'picture')[] = [];

  if (request.mode === 'text-to-image') {
    if (!VALID_ASPECTS.has(request.aspect)) {
      return failPreflight('INVALID_GENERATION_INPUT', 'Unsupported aspect ratio.');
    }
  } else if (request.mode === 'mask-aware-inpaint') {
    const { sourceImage, mask } = request;
    if (
      !Number.isSafeInteger(sourceImage.width) ||
      sourceImage.width <= 0 ||
      !Number.isSafeInteger(sourceImage.height) ||
      sourceImage.height <= 0 ||
      mask.width !== sourceImage.width ||
      mask.height !== sourceImage.height
    ) {
      return failPreflight(
        'INVALID_MASK_INPUT',
        'Source image and mask dimensions must be positive integers and match exactly.',
      );
    }
    const expectedPixels = sourceImage.width * sourceImage.height;
    if (
      mask.alpha.byteLength !== expectedPixels ||
      sourceImage.rgba.byteLength !== expectedPixels * 4
    ) {
      return failPreflight(
        'INVALID_MASK_INPUT',
        'Source RGBA buffer and mask alpha length must match width * height.',
      );
    }
    const activeMasked = mask.alpha.some((value) => value > 0);
    if (!activeMasked) {
      return failPreflight('INVALID_MASK_INPUT', 'Mask must select at least one pixel.');
    }
    inputImageSha256 = await sha256HexBytes(sourceImage.rgba);
    maskSha256 = await sha256HexBytes(mask.alpha);
  } else if (request.mode === 'reference-guided') {
    if (!VALID_ASPECTS.has(request.aspect)) {
      return failPreflight('INVALID_GENERATION_INPUT', 'Unsupported aspect ratio.');
    }
    if (request.referenceImages.length === 0) {
      return failPreflight(
        'INVALID_GENERATION_INPUT',
        'Reference-guided generation requires at least one reference image.',
      );
    }
    for (const ref of request.referenceImages) {
      if (ref.consentGranted !== true) {
        return failPreflight(
          'REFERENCE_CONSENT_REQUIRED',
          `Explicit subject consent is required for ${ref.subjectKind} reference '${ref.id}'.`,
        );
      }
      if (ref.bytes.byteLength === 0) {
        return failPreflight('INVALID_GENERATION_INPUT', `Reference image '${ref.id}' is empty.`);
      }
      referenceImageSha256s.push(await sha256HexBytes(ref.bytes));
      referenceSubjectKinds.push(ref.subjectKind);
    }
  } else if (request.mode === 'image-to-video') {
    if (
      !Number.isFinite(request.durationSeconds) ||
      request.durationSeconds < 1 ||
      request.durationSeconds > 15
    ) {
      return failPreflight(
        'INVALID_GENERATION_INPUT',
        'Image-to-video duration must be between 1 and 15 seconds.',
      );
    }
    if (request.sourceImage.bytes.byteLength === 0) {
      return failPreflight(
        'INVALID_GENERATION_INPUT',
        'Image-to-video requires a non-empty source image.',
      );
    }
    inputImageSha256 = await sha256HexBytes(request.sourceImage.bytes);
  }

  let output: VisualGenerationAdapterOutput;
  try {
    output = await adapter.generate(request, signal);
  } catch (error) {
    return {
      ok: false,
      code: 'ADAPTER_FAILED',
      message: error instanceof Error ? error.message : 'Generation adapter failed.',
      providerDispatched: true,
      storageWritten: false,
    };
  }

  if (output.bytes.byteLength === 0) {
    return {
      ok: false,
      code: 'ADAPTER_FAILED',
      message: 'Generation adapter returned empty media bytes.',
      providerDispatched: true,
      storageWritten: false,
    };
  }

  let finalBytes = output.bytes;
  let outsideMaskMaxDiff: number | undefined;
  let rawOutsideMaskMaxDiff: number | undefined;

  if (request.mode === 'mask-aware-inpaint') {
    const expectedRgbaLength = request.sourceImage.rgba.byteLength;
    const isRawRgbaBytes =
      output.bytes.byteLength === expectedRgbaLength &&
      (output.mimeType === 'application/octet-stream' || output.mimeType === 'image/x-rgba');
    const candidateRgba = output.rgba ?? (isRawRgbaBytes ? output.bytes : undefined);
    if (candidateRgba === undefined || candidateRgba.byteLength !== expectedRgbaLength) {
      return {
        ok: false,
        code: 'INVALID_MASK_INPUT',
        message: 'Mask-aware inpaint output must provide RGBA pixels matching source dimensions.',
        providerDispatched: true,
        storageWritten: false,
      };
    }
    const rawCheck = verifyOutsideMaskPreservation(
      request.sourceImage.rgba,
      candidateRgba,
      request.mask.alpha,
    );
    rawOutsideMaskMaxDiff = rawCheck.outsideMaskMaxDiff;
    if (request.rejectProviderOutsideMaskDrift === true && rawCheck.outsideMaskMaxDiff > 0) {
      return {
        ok: false,
        code: 'OUTSIDE_MASK_MODIFIED',
        message: `Provider modified ${rawCheck.changedOutsideMaskPixels} pixel(s) outside the mask (max diff ${rawCheck.outsideMaskMaxDiff}).`,
        providerDispatched: true,
        storageWritten: false,
      };
    }
    const enforced = enforceOutsideMaskPreservation(
      request.sourceImage.rgba,
      candidateRgba,
      request.mask.alpha,
    );
    outsideMaskMaxDiff = enforced.outsideMaskMaxDiff;
    if (output.rgba !== undefined && !isRawRgbaBytes) {
      if (rawCheck.outsideMaskMaxDiff > 0) {
        if (adapter.encodeRgba !== undefined) {
          finalBytes = await adapter.encodeRgba(
            enforced.rgba,
            request.sourceImage.width,
            request.sourceImage.height,
            output.mimeType,
          );
        } else {
          return {
            ok: false,
            code: 'OUTSIDE_MASK_MODIFIED',
            message: `Encoded mask-aware output modified ${rawCheck.changedOutsideMaskPixels} pixel(s) outside the mask and no RGBA re-encoder was supplied.`,
            providerDispatched: true,
            storageWritten: false,
          };
        }
      }
    } else {
      finalBytes = enforced.rgba;
    }
  }

  const outputSha256 = await sha256HexBytes(finalBytes);
  const ext = extensionForMime(output.mimeType, request.mode);
  const relativePath = `media/generated/${request.mode}-${outputSha256.slice(0, 12)}.${ext}`;
  const modelId = output.modelId ?? request.modelId ?? modeSupport.modelId;

  let receipt: ProjectMediaWriteReceipt;
  try {
    receipt = await storageSink.writeAtomic({
      relativePath,
      bytes: finalBytes,
      expectedSha256: outputSha256,
      mimeType: output.mimeType,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Storage write failed.';
    return {
      ok: false,
      code: msg.includes('Checksum')
        ? 'CHECKSUM_MISMATCH'
        : msg.includes('Unsafe') || msg.includes('confinement') || msg.includes('symbolic link')
          ? 'STORAGE_CONFINEMENT_VIOLATION'
          : 'ADAPTER_FAILED',
      message: msg,
      providerDispatched: true,
      storageWritten: false,
    };
  }

  const createdAt = (request.now ?? (() => new Date().toISOString()))();
  const assetId = `generated-${receipt.sha256}`;
  const durationUs =
    request.mode === 'image-to-video'
      ? (output.durationUs ?? Math.round(request.durationSeconds * 1_000_000))
      : undefined;

  return {
    ok: true,
    assetId,
    storagePath: receipt.storagePath,
    sha256: receipt.sha256,
    bytes: receipt.bytes,
    mimeType: output.mimeType,
    width: output.width,
    height: output.height,
    ...(durationUs === undefined ? {} : { durationUs }),
    mode: request.mode,
    providerId: request.providerId,
    modelId,
    ...(outsideMaskMaxDiff === undefined ? {} : { outsideMaskMaxDiff }),
    ...(rawOutsideMaskMaxDiff === undefined ? {} : { rawOutsideMaskMaxDiff }),
    providerDispatched: true,
    storageWritten: true,
    provenance: {
      providerId: request.providerId,
      modelId,
      mode: request.mode,
      prompt: request.prompt,
      ...(inputImageSha256 === undefined ? {} : { inputImageSha256 }),
      ...(maskSha256 === undefined ? {} : { maskSha256 }),
      referenceImageSha256s,
      referenceSubjectKinds,
      consentGranted: true,
      outputSha256: receipt.sha256,
      storagePath: receipt.storagePath,
      bytes: receipt.bytes,
      width: output.width,
      height: output.height,
      ...(durationUs === undefined ? {} : { durationUs }),
      ...(outsideMaskMaxDiff === undefined ? {} : { outsideMaskMaxDiff }),
      ...(rawOutsideMaskMaxDiff === undefined ? {} : { rawOutsideMaskMaxDiff }),
      createdAt,
    },
  };
}
