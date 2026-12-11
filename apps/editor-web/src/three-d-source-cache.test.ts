import { afterEach, describe, expect, it, vi } from 'vitest';
import { Offline3dBudgetError } from '@joy-media/project-schema';
import type { OpfsDirectoryHandle, OpfsFileHandle } from './opfs-asset-cache.js';
import {
  createOfflineReconstructionCacheKey,
  createThreeDSourceRef,
  missingLocalWeightsDiagnostic,
  missingThreeDSourceDiagnostic,
  OpfsThreeDSourceStore,
  runCachedOfflineReconstruction,
  sourceRefDisplayName,
} from './three-d-source-cache.js';

describe('3D source references', () => {
  it('bounds long Unicode names without creating an undecodable reference', () => {
    const ref = createThreeDSourceRef('scene-1', 0, `${'模型'.repeat(200)}.bin`);
    expect(ref.length).toBeLessThanOrEqual('scene-1/'.length + 4 + 180);
    expect(() => sourceRefDisplayName(ref)).not.toThrow();
    expect(sourceRefDisplayName(ref)).not.toBe('source.bin');
  });

  it('strips path components before persisting a dependency name', () => {
    const ref = createThreeDSourceRef('scene-1', 2, 'textures\\../albedo.png');
    expect(sourceRefDisplayName(ref)).toBe('albedo.png');
  });

  it('names missing local source files in the restore diagnostic', () => {
    expect(
      missingThreeDSourceDiagnostic(['scene/0-character.gltf', 'scene/1-skin-weights.bin']),
    ).toContain('character.gltf, skin-weights.bin');
  });
});

afterEach(() => vi.unstubAllGlobals());

function memoryOpfs() {
  const directories = new Map<string, OpfsDirectoryHandle>();
  const files = new Map<string, Blob>();
  function directory(path: string): OpfsDirectoryHandle {
    const handle: OpfsDirectoryHandle = {
      async getDirectoryHandle(name, options) {
        const key = `${path}/${name}`;
        if (!directories.has(key)) {
          if (!options?.create) throw new DOMException('missing', 'NotFoundError');
          directories.set(key, directory(key));
        }
        return directories.get(key)!;
      },
      async getFileHandle(name, options) {
        const key = `${path}/${name}`;
        if (!files.has(key)) {
          if (!options?.create) throw new DOMException('missing', 'NotFoundError');
          files.set(key, new Blob());
        }
        const file: OpfsFileHandle = {
          async getFile() {
            return files.get(key)! as File;
          },
          async createWritable() {
            let pending = new Blob();
            return {
              async write(data) {
                pending = data;
              },
              async close() {
                files.set(key, pending);
              },
            };
          },
        };
        return file;
      },
      async removeEntry() {
        throw new Error('unexpected deletion');
      },
    };
    return handle;
  }
  return { root: directory(''), files };
}

function installAllocator(ids: string[], firstRequestGate?: Promise<void>) {
  let queue = Promise.resolve();
  let firstRequest = true;
  vi.stubGlobal('navigator', {
    locks: {
      request: async (
        _name: string,
        optionsOrAction: { signal?: AbortSignal } | (() => Promise<unknown>),
        maybeAction?: () => Promise<unknown>,
      ) => {
        const options = typeof optionsOrAction === 'function' ? undefined : optionsOrAction;
        const action = typeof optionsOrAction === 'function' ? optionsOrAction : maybeAction!;
        const result = queue.then(async () => {
          if (firstRequest && firstRequestGate !== undefined) {
            firstRequest = false;
            await firstRequestGate;
          }
          if (options?.signal?.aborted)
            throw new DOMException('lock request aborted', 'AbortError');
          return action();
        });
        queue = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      },
    },
  });
  vi.stubGlobal('crypto', { randomUUID: () => ids.shift() ?? 'collision' });
}

describe('3D source persistence', () => {
  it('preserves every prior file on repeat and concurrent puts across store instances', async () => {
    installAllocator(['one', 'two', 'three', 'four']);
    const memory = memoryOpfs();
    const first = new OpfsThreeDSourceStore(memory.root);
    const second = new OpfsThreeDSourceStore(memory.root);
    const prior = await first.put('scene', [
      new File(['old'], 'model.gltf'),
      new File(['old texture'], 'a.png'),
    ]);
    const next = await first.put('scene', [new File(['new'], 'model.gltf')]);
    const [third, fourth] = await Promise.all([
      first.put('scene', [new File(['three'], 'model.gltf')]),
      second.put('scene', [new File(['four'], 'model.gltf')]),
    ]);
    expect(new Set([prior[0], next[0], third[0], fourth[0]]).size).toBe(4);
    expect(
      await Promise.all(
        [prior[0], prior[1], next[0], third[0], fourth[0]].map(async (ref) =>
          (await first.get(ref!))?.text(),
        ),
      ),
    ).toEqual(['old', 'old texture', 'new', 'three', 'four']);
    expect(sourceRefDisplayName(prior[0]!)).toBe('model.gltf');
  });

  it('reads legacy references and refuses a colliding allocation without touching its bytes', async () => {
    installAllocator(['same', 'same']);
    const memory = memoryOpfs();
    const media = await memory.root.getDirectoryHandle('joy-media-assets', { create: true });
    const models = await media.getDirectoryHandle('joycode-3d', { create: true });
    const legacy = await models.getDirectoryHandle('legacy-scene', { create: true });
    const writer = await (await legacy.getFileHandle('0.bin', { create: true })).createWritable();
    await writer.write(new Blob(['legacy']));
    await writer.close();
    const store = new OpfsThreeDSourceStore(memory.root);
    const refs = await store.put('legacy-scene', [new File(['first'], 'model.glb')]);
    await expect(
      store.put('legacy-scene', [new File(['replacement'], 'model.glb')]),
    ).rejects.toThrow('already exists');
    expect(await (await store.get('legacy-scene/0-old.glb'))?.text()).toBe('legacy');
    expect(await (await store.get(refs[0]!))?.text()).toBe('first');
  });

  it('reports a missing cached weight source without throwing during restore lookup', async () => {
    const store = new OpfsThreeDSourceStore(memoryOpfs().root);
    const missing = createThreeDSourceRef('missing-scene', 1, 'skin-weights.bin');
    expect(await store.get(missing)).toBeUndefined();
    expect(missingThreeDSourceDiagnostic([missing])).toContain('skin-weights.bin');
  });

  it('fails closed without a lock and validates all files before writing', async () => {
    const memory = memoryOpfs();
    const store = new OpfsThreeDSourceStore(memory.root);
    vi.stubGlobal('navigator', {});
    await expect(store.put('scene', [new File(['x'], 'x')])).rejects.toThrow(
      'allocation is unavailable',
    );
    installAllocator(['unused']);
    await expect(store.put('scene', [new File(['x'], 'x'), new File([], 'empty')])).rejects.toThrow(
      'empty or too large',
    );
    expect(memory.files.size).toBe(0);
  });

  it('serializes concurrent colliding allocations and preserves the winner', async () => {
    installAllocator(['same', 'same']);
    const store = new OpfsThreeDSourceStore(memoryOpfs().root);
    const results = await Promise.allSettled([
      store.put('scene', [new File(['winner'], 'model.glb')]),
      store.put('scene', [new File(['other'], 'model.glb')]),
    ]);
    expect(results[0]!.status).toBe('fulfilled');
    expect(results[1]!.status).toBe('rejected');
    if (results[0]!.status !== 'fulfilled') throw new Error('first allocation failed');
    expect(await (await store.get(results[0]!.value[0]!))?.text()).toBe('winner');
  });

  it('cancels a queued cache write before allocating source files', async () => {
    let releaseFirst!: () => void;
    const blocked = new Promise<void>((resolve) => (releaseFirst = resolve));
    installAllocator(['first', 'must-not-allocate'], blocked);
    const memory = memoryOpfs();
    const store = new OpfsThreeDSourceStore(memory.root);
    const first = store.put('scene', [new File(['kept'], 'model.glb')]);
    const controller = new AbortController();
    const cancelled = store.put('scene', [new File(['discarded'], 'model.glb')], controller.signal);
    controller.abort();
    releaseFirst();
    await first;
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    expect(memory.files.size).toBe(1);
  });

  it('caches offline rigged-humanoid outputs by content key (cold miss -> warm hit), blocks missing weights without cloud fallback, and recovers cleanly from abort', async () => {
    installAllocator(['unused']);
    const memory = memoryOpfs();
    const store = new OpfsThreeDSourceStore(memory.root);
    const key = {
      sourceSha256: 'a'.repeat(64),
      mode: 'rigged-humanoid' as const,
      seed: 101,
      rigParamsDigest: 'b'.repeat(64),
    };
    const cacheKey = createOfflineReconstructionCacheKey(key);
    expect(cacheKey).toContain('rigged-humanoid');

    // 1. Missing local weights fails with SETUP_REQUIRED_MISSING_LOCAL_WEIGHTS and zero cloud fallback
    const missingDiag = missingLocalWeightsDiagnostic(['humanoid-rig-v1.safetensors']);
    expect(missingDiag.code).toBe('SETUP_REQUIRED_MISSING_LOCAL_WEIGHTS');
    expect(missingDiag.cloudFallbackAttempted).toBe(false);
    await expect(
      runCachedOfflineReconstruction({
        store,
        key,
        preflightInput: {
          mode: 'rigged-humanoid',
          inputWidth: 512,
          inputHeight: 512,
          imageConsentGranted: true,
        },
        localWeights: { available: false, missingFiles: ['humanoid-rig-v1.safetensors'] },
        generate: async () => {
          throw new Error('should not run without weights');
        },
        decodeCached: async () => ({ id: 'unused' }),
      }),
    ).rejects.toMatchObject({
      code: 'SETUP_REQUIRED_MISSING_LOCAL_WEIGHTS',
      cloudFallbackAttempted: false,
      noCloudModelFallback: true,
    });

    // 2. 16 GB budget exceeded fails closed with LOCAL_BUDGET_EXCEEDED_NO_CLOUD_FALLBACK
    await expect(
      runCachedOfflineReconstruction({
        store,
        key,
        preflightInput: {
          mode: 'rigged-humanoid',
          inputWidth: 4096,
          inputHeight: 4096,
          availableVramMiB: 512,
          imageConsentGranted: true,
        },
        localWeights: { available: true },
        generate: async () => {
          throw new Error('should not run over 16GB budget');
        },
        decodeCached: async () => ({ id: 'unused' }),
      }),
    ).rejects.toBeInstanceOf(Offline3dBudgetError);

    // 3. Cooperative mid-run abort leaves zero corrupt partial entries (commit.json absent -> not a cache hit)
    const abortCtrl = new AbortController();
    const abortedRun = runCachedOfflineReconstruction({
      store,
      key,
      preflightInput: {
        mode: 'rigged-humanoid',
        inputWidth: 256,
        inputHeight: 256,
        imageConsentGranted: true,
      },
      localWeights: { available: true },
      signal: abortCtrl.signal,
      generate: async (signal) => {
        abortCtrl.abort();
        if (signal?.aborted) throw new DOMException('cancelled', 'AbortError');
        return { value: { sceneId: 'bad' }, files: [new File(['partial'], 'scene.json')] };
      },
      decodeCached: async () => ({ sceneId: 'bad' }),
    });
    await expect(abortedRun).rejects.toMatchObject({ name: 'AbortError' });
    expect(await store.getContentAddressed(cacheKey)).toBeUndefined();

    // 4. Clean retry after abort populates cold miss, and repeat lookup yields warm hit without re-running generator
    let generateCalls = 0;
    const cold = await runCachedOfflineReconstruction({
      store,
      key,
      preflightInput: {
        mode: 'rigged-humanoid',
        inputWidth: 256,
        inputHeight: 256,
        imageConsentGranted: true,
      },
      localWeights: { available: true },
      generate: async () => {
        generateCalls += 1;
        const payload = JSON.stringify({ sceneId: 'hero-char', seed: 101 });
        return {
          value: { sceneId: 'hero-char', seed: 101 },
          files: [new File([payload], 'scene.json', { type: 'application/json' })],
        };
      },
      decodeCached: async (blobs) => JSON.parse(await blobs[0]!.text()),
    });
    expect(cold.cacheHit).toBe(false);
    expect(cold.cloudFallbackAttempted).toBe(false);
    expect(generateCalls).toBe(1);

    const warm = await runCachedOfflineReconstruction({
      store,
      key,
      preflightInput: {
        mode: 'rigged-humanoid',
        inputWidth: 256,
        inputHeight: 256,
        imageConsentGranted: true,
      },
      localWeights: { available: true },
      generate: async () => {
        generateCalls += 1;
        throw new Error('warm cache hit must not invoke generate');
      },
      decodeCached: async (blobs) => JSON.parse(await blobs[0]!.text()),
    });
    expect(warm.cacheHit).toBe(true);
    expect(warm.value).toEqual({ sceneId: 'hero-char', seed: 101 });
    expect(generateCalls).toBe(1);
  });
});
