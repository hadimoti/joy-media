import {
  assertOffline3dBudgetPreflight,
  Offline3dBudgetError,
  type Offline3dBudgetPreflightInput,
  type Offline3dBudgetPreflightResult,
  type Offline3dReconstructionClass,
} from '@joy-media/project-schema';
import type { OpfsDirectoryHandle } from './opfs-asset-cache.js';

export interface ThreeDSourceStore {
  put(sceneId: string, files: readonly File[], signal?: AbortSignal): Promise<readonly string[]>;
  get(sourceRef: string): Promise<Blob | undefined>;
  getContentAddressed?(cacheKey: string): Promise<readonly Blob[] | undefined>;
  putContentAddressed?(
    cacheKey: string,
    files: readonly File[],
    signal?: AbortSignal,
  ): Promise<readonly string[]>;
}

export interface OfflineReconstructionCacheKeyInput {
  readonly sourceSha256: string;
  readonly mode: Offline3dReconstructionClass;
  readonly seed: number;
  readonly rigParamsDigest: string;
}

export interface OfflineLocalWeightsStatus {
  readonly available: boolean;
  readonly missingFiles?: readonly string[];
  readonly checkpointId?: string;
}

export interface MissingLocalWeightsDiagnostic {
  readonly code: 'SETUP_REQUIRED_MISSING_LOCAL_WEIGHTS';
  readonly cloudFallbackAttempted: false;
  readonly noCloudModelFallback: true;
  readonly missingFiles: readonly string[];
  readonly message: string;
}

export interface CachedOfflineReconstructionResult<T> {
  readonly cacheHit: boolean;
  readonly cacheKey: string;
  readonly sourceRefs: readonly string[];
  readonly preflight: Offline3dBudgetPreflightResult;
  readonly value: T;
  readonly cloudFallbackAttempted: false;
  readonly noCloudModelFallback: true;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX_SHA256 = /^[a-f0-9]{16,64}$/i;

function safeName(name: string): string {
  const base = name.replaceAll('\\', '/').split('/').at(-1)?.trim() ?? '';
  const encoded = encodeURIComponent(base);
  // Keep the ref bounded without truncating a percent-encoded UTF-8 byte
  // sequence. A truncated `%E2`-style suffix cannot be decoded on restore and
  // makes an otherwise valid GLTF dependency permanently unavailable.
  let bounded = '';
  for (let index = 0; index < encoded.length;) {
    const token = encoded[index] === '%' ? encoded.slice(index, index + 3) : encoded[index]!;
    if (bounded.length + token.length > 180) break;
    bounded += token;
    index += token.length;
  }
  return bounded || 'source.bin';
}

export function createThreeDSourceRef(sceneId: string, index: number, name: string): string {
  if (!SAFE_ID.test(sceneId) || !Number.isInteger(index) || index < 0)
    throw new Error('invalid 3D source reference');
  return `${sceneId}/${index}-${safeName(name)}`;
}

export function sourceRefDisplayName(sourceRef: string): string {
  const encoded = sourceRef.slice(sourceRef.indexOf('/') + 1).replace(/^\d+-/, '');
  try {
    return decodeURIComponent(encoded) || 'source.bin';
  } catch {
    return 'source.bin';
  }
}

export function missingThreeDSourceDiagnostic(sourceRefs: readonly string[]): string {
  const names = sourceRefs.map(sourceRefDisplayName);
  return `Saved 3D scene is missing local source file${names.length === 1 ? '' : 's'}: ${names.join(', ')}. Import the model and its required source files again to recover it.`;
}

export function createOfflineReconstructionCacheKey(
  input: OfflineReconstructionCacheKeyInput,
): string {
  const sha = input.sourceSha256.trim().toLowerCase();
  const params = input.rigParamsDigest.trim().toLowerCase();
  if (!HEX_SHA256.test(sha) || !HEX_SHA256.test(params)) {
    throw new RangeError('sourceSha256 and rigParamsDigest must be valid hex digests');
  }
  if (!Number.isSafeInteger(input.seed) || input.seed < 0) {
    throw new RangeError('seed must be a non-negative safe integer');
  }
  return `ca-${input.mode}-${sha.slice(0, 20)}-s${input.seed}-${params.slice(0, 16)}`;
}

export function missingLocalWeightsDiagnostic(
  missingFiles: readonly string[] = [],
): MissingLocalWeightsDiagnostic {
  const list =
    missingFiles.length > 0 ? missingFiles.join(', ') : 'offline-3d-weights-manifest.json';
  return {
    code: 'SETUP_REQUIRED_MISSING_LOCAL_WEIGHTS',
    cloudFallbackAttempted: false,
    noCloudModelFallback: true,
    missingFiles: [...missingFiles],
    message: `Local offline 3D weights/checkpoint missing (${list}). Provision local weights to continue; cloud model fallback is disabled (SETUP_REQUIRED_MISSING_LOCAL_WEIGHTS).`,
  };
}

export class OpfsThreeDSourceStore implements ThreeDSourceStore {
  constructor(private readonly root: OpfsDirectoryHandle | undefined) {}

  private async sceneDir(sceneId: string, create: boolean): Promise<OpfsDirectoryHandle> {
    if (!SAFE_ID.test(sceneId)) throw new Error('invalid 3D scene ID');
    if (this.root === undefined) throw new Error('OPFS is unavailable in this browser');
    const media = await this.root.getDirectoryHandle('joy-media-assets', { create });
    const models = await media.getDirectoryHandle('joycode-3d', { create });
    return models.getDirectoryHandle(sceneId, { create });
  }

  async put(
    sceneId: string,
    files: readonly File[],
    signal?: AbortSignal,
  ): Promise<readonly string[]> {
    if (files.length === 0) throw new Error('at least one 3D source file is required');
    if (!SAFE_ID.test(sceneId)) throw new Error('invalid 3D scene ID');
    for (const file of files) {
      if (file.size <= 0 || file.size > 100 * 1024 * 1024)
        throw new Error(`3D source ${file.name} is empty or too large`);
    }
    const locks = globalThis.navigator?.locks;
    if (locks === undefined || typeof globalThis.crypto?.randomUUID !== 'function')
      throw new Error('safe 3D source allocation is unavailable');
    if (signal?.aborted) throw abortError();

    // OPFS has no exclusive directory creation. Cooperating writers hold this
    // origin-wide lock across the existence check and all writes. Never reuse
    // an existing directory, including an incomplete allocation.
    const allocate = async () => {
      if (signal?.aborted) throw abortError();
      const allocationId = `3d-${globalThis.crypto.randomUUID()}`;
      try {
        await this.sceneDir(allocationId, false);
        throw new Error('3D source allocation already exists');
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
      }
      const directory = await this.sceneDir(allocationId, true);
      const refs: string[] = [];
      for (const [index, file] of files.entries()) {
        const ref = createThreeDSourceRef(allocationId, index, file.name);
        const writable = await (
          await directory.getFileHandle(`${index}.bin`, { create: true })
        ).createWritable();
        try {
          await writable.write(file);
        } finally {
          await writable.close();
        }
        refs.push(ref);
      }
      return refs;
    };
    return signal === undefined
      ? locks.request('joycode-3d-source-allocation', allocate)
      : locks.request('joycode-3d-source-allocation', { signal }, allocate);
  }

  async get(sourceRef: string): Promise<Blob | undefined> {
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(\d+)-/.exec(sourceRef);
    if (match === null) return undefined;
    try {
      const directory = await this.sceneDir(match[1]!, false);
      return await (
        await directory.getFileHandle(`${Number(match[2])}.bin`, { create: false })
      ).getFile();
    } catch {
      return undefined;
    }
  }

  async getContentAddressed(cacheKey: string): Promise<readonly Blob[] | undefined> {
    if (!SAFE_ID.test(cacheKey)) return undefined;
    try {
      const directory = await this.sceneDir(cacheKey, false);
      const commitBlob = await (
        await directory.getFileHandle('commit.json', { create: false })
      ).getFile();
      const meta = JSON.parse(await commitBlob.text()) as { count?: unknown };
      if (typeof meta.count !== 'number' || !Number.isSafeInteger(meta.count) || meta.count <= 0) {
        return undefined;
      }
      const blobs: Blob[] = [];
      for (let i = 0; i < meta.count; i += 1) {
        blobs.push(await (await directory.getFileHandle(`${i}.bin`, { create: false })).getFile());
      }
      return blobs;
    } catch {
      return undefined;
    }
  }

  async putContentAddressed(
    cacheKey: string,
    files: readonly File[],
    signal?: AbortSignal,
  ): Promise<readonly string[]> {
    if (!SAFE_ID.test(cacheKey) || files.length === 0) {
      throw new Error('invalid content-addressed 3D cache payload');
    }
    for (const file of files) {
      if (file.size <= 0 || file.size > 100 * 1024 * 1024) {
        throw new Error(`3D source ${file.name} is empty or too large`);
      }
    }
    const locks = globalThis.navigator?.locks;
    if (locks === undefined) throw new Error('safe 3D source allocation is unavailable');
    if (signal?.aborted) throw abortError();

    const commit = async (): Promise<readonly string[]> => {
      if (signal?.aborted) throw abortError();
      const directory = await this.sceneDir(cacheKey, true);
      const refs: string[] = [];
      for (const [index, file] of files.entries()) {
        if (signal?.aborted) throw abortError();
        const writable = await (
          await directory.getFileHandle(`${index}.bin`, { create: true })
        ).createWritable();
        try {
          await writable.write(file);
        } finally {
          await writable.close();
        }
        refs.push(createThreeDSourceRef(cacheKey, index, file.name));
      }
      if (signal?.aborted) throw abortError();
      const commitWriter = await (
        await directory.getFileHandle('commit.json', { create: true })
      ).createWritable();
      try {
        await commitWriter.write(
          new Blob([JSON.stringify({ cacheKey, count: files.length })], {
            type: 'application/json',
          }),
        );
      } finally {
        await commitWriter.close();
      }
      return refs;
    };
    return signal === undefined
      ? locks.request(`joycode-3d-cache-${cacheKey}`, commit)
      : locks.request(`joycode-3d-cache-${cacheKey}`, { signal }, commit);
  }
}

export async function runCachedOfflineReconstruction<T>(options: {
  readonly store: ThreeDSourceStore;
  readonly key: OfflineReconstructionCacheKeyInput;
  readonly preflightInput: Offline3dBudgetPreflightInput;
  readonly localWeights: OfflineLocalWeightsStatus;
  readonly signal?: AbortSignal;
  readonly generate: (
    signal?: AbortSignal,
  ) => Promise<{ readonly value: T; readonly files: readonly File[] }>;
  readonly decodeCached: (blobs: readonly Blob[]) => Promise<T>;
}): Promise<CachedOfflineReconstructionResult<T>> {
  if (options.signal?.aborted) throw abortError();

  if (!options.localWeights.available) {
    const diag = missingLocalWeightsDiagnostic(options.localWeights.missingFiles);
    const failedPreflight = (() => {
      try {
        return assertOffline3dBudgetPreflight({
          ...options.preflightInput,
          localWeightsAvailable: false,
        });
      } catch (err) {
        if (err instanceof Offline3dBudgetError) {
          throw new Offline3dBudgetError(diag.message, err.preflight);
        }
        throw err;
      }
    })();
    throw new Offline3dBudgetError(diag.message, failedPreflight);
  }

  const preflight = assertOffline3dBudgetPreflight({
    ...options.preflightInput,
    localWeightsAvailable: true,
  });
  const cacheKey = createOfflineReconstructionCacheKey(options.key);

  if (options.store.getContentAddressed !== undefined) {
    const cachedBlobs = await options.store.getContentAddressed(cacheKey);
    if (options.signal?.aborted) throw abortError();
    if (cachedBlobs !== undefined && cachedBlobs.length > 0) {
      const value = await options.decodeCached(cachedBlobs);
      return {
        cacheHit: true,
        cacheKey,
        sourceRefs: cachedBlobs.map((_, idx) =>
          createThreeDSourceRef(cacheKey, idx, `cached-${idx}.bin`),
        ),
        preflight,
        value,
        cloudFallbackAttempted: false,
        noCloudModelFallback: true,
      };
    }
  }

  const generated = await options.generate(options.signal);
  if (options.signal?.aborted) throw abortError();

  const sourceRefs =
    options.store.putContentAddressed !== undefined
      ? await options.store.putContentAddressed(cacheKey, generated.files, options.signal)
      : await options.store.put(cacheKey, generated.files, options.signal);

  return {
    cacheHit: false,
    cacheKey,
    sourceRefs,
    preflight,
    value: generated.value,
    cloudFallbackAttempted: false,
    noCloudModelFallback: true,
  };
}

function abortError(): DOMException {
  return new DOMException('3D source caching was cancelled', 'AbortError');
}

export async function openThreeDSourceStore(): Promise<OpfsThreeDSourceStore> {
  const getDirectory = (
    globalThis.navigator?.storage as
      (StorageManager & { readonly getDirectory?: () => Promise<OpfsDirectoryHandle> }) | undefined
  )?.getDirectory;
  return new OpfsThreeDSourceStore(
    getDirectory === undefined ? undefined : await getDirectory.call(navigator.storage),
  );
}
