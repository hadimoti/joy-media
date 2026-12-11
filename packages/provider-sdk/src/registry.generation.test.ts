import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  PROVIDER_REGISTRY,
  generationSupport,
  REGISTRY_PROVIDER_IDS,
  evaluateEndpoint,
} from './registry.js';
import {
  createAtomicNodeProjectMediaSink,
  createInMemoryProjectMediaSink,
  executeVisualGeneration,
  getVisualGenerationCapabilities,
  verifyOutsideMaskPreservation,
  type VisualGenerationAdapter,
} from './registry.generation.js';

describe('generation support in the registry', () => {
  it('offers MiniMax pictures and videos in both regions, through the provider', () => {
    const minimax = PROVIDER_REGISTRY.find((provider) => provider.id === 'minimax');

    expect(minimax?.regions.map((region) => region.id)).toEqual(['international', 'china']);
    expect(generationSupport('minimax', 'image')).toMatchObject({
      supported: true,
      capability: { api: 'minimax-h3' },
    });
    expect(generationSupport('minimax', 'video')).toMatchObject({
      supported: true,
      capability: { api: 'minimax-h3' },
    });
  });

  it('refuses every other provider with a plain reason that names it', () => {
    for (const id of REGISTRY_PROVIDER_IDS.filter(
      (item) => item !== 'minimax' && item !== 'chatgpt',
    )) {
      const label = PROVIDER_REGISTRY.find((provider) => provider.id === id)?.label ?? id;
      const picture = generationSupport(id, 'image');
      const video = generationSupport(id, 'video');

      expect(picture).toMatchObject({ supported: false });
      expect(video).toMatchObject({ supported: false });
      if (!picture.supported)
        expect(picture.reason).toBe(
          `${label} cannot make pictures in JOY Media. Only MiniMax can.`,
        );
      if (!video.supported)
        expect(video.reason).toBe(`${label} cannot make videos in JOY Media. Only MiniMax can.`);
    }
  });

  it('refuses the ChatGPT sign-in and says why', () => {
    expect(generationSupport('chatgpt', 'image')).toEqual({
      supported: false,
      reason:
        'The ChatGPT sign-in cannot make pictures: OpenAI refuses image and video tools for a ChatGPT sign-in.',
    });
    expect(generationSupport('chatgpt', 'video')).toMatchObject({
      supported: false,
      reason: expect.stringContaining('cannot make videos'),
    });
  });

  it('refuses a custom endpoint and an unknown id', () => {
    expect(generationSupport('openai-compatible', 'image')).toEqual({
      supported: false,
      reason: 'A custom endpoint cannot make pictures in JOY Media.',
    });
    expect(generationSupport('no-such-provider', 'video')).toEqual({
      supported: false,
      reason: 'This provider cannot make videos in JOY Media.',
    });
  });
});

describe('generation route cost boundary', () => {
  it.each(['image', 'video'] as const)(
    'limits %s support to the configured provider and regions',
    (kind) => {
      expect(generationSupport('minimax', kind).supported).toBe(true);
      expect(evaluateEndpoint('minimax', 'https://api.minimax.io/v1').allowed).toBe(true);
      expect(evaluateEndpoint('minimax', 'https://api.minimax.cn/v1').allowed).toBe(true);
      expect(
        evaluateEndpoint('minimax', 'https://unrelated.example/v1', {
          consentToPublicEndpoint: true,
        }).allowed,
      ).toBe(false);
      expect(generationSupport('openai-compatible', kind).supported).toBe(false);
    },
  );
});

describe('OF-140 user-configured visual generation modes, consent guard & mask preservation', () => {
  const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const mp4Bytes = new Uint8Array([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
  ]);

  it('discloses honest capability matrices without faking mask or video support', () => {
    const minimax = getVisualGenerationCapabilities('minimax', { configured: true });
    expect(minimax.modes['text-to-image'].supported).toBe(true);
    expect(minimax.modes['reference-guided'].supported).toBe(true);
    expect(minimax.modes['image-to-video'].supported).toBe(true);
    expect(minimax.modes['mask-aware-inpaint']).toMatchObject({
      supported: false,
      reasonCode: 'MODE_UNSUPPORTED_BY_PROVIDER',
    });

    const localMaskOnly = getVisualGenerationCapabilities('local-comfyui', {
      configured: true,
      localOnly: true,
      customSupportedModes: ['text-to-image', 'mask-aware-inpaint'],
    });
    expect(localMaskOnly.modes['mask-aware-inpaint'].supported).toBe(true);
    expect(localMaskOnly.modes['image-to-video'].supported).toBe(false);

    const chatgpt = getVisualGenerationCapabilities('chatgpt', { configured: true });
    expect(chatgpt.modes['text-to-image'].supported).toBe(false);
  });

  it('refuses unconfigured routes and unconsented calls before any provider dispatch', async () => {
    const generate = vi.fn(async () => ({
      bytes: pngHeader,
      mimeType: 'image/png',
      width: 512,
      height: 512,
    }));
    const adapter: VisualGenerationAdapter = { generate };
    const sink = createInMemoryProjectMediaSink();

    const unconfigured = await executeVisualGeneration({
      request: {
        mode: 'text-to-image',
        providerId: 'minimax',
        endpointUrl: 'https://api.minimax.io/v1',
        configured: false,
        consentGranted: true,
        prompt: 'A brass teapot on walnut wood',
        aspect: '1:1',
      },
      adapter,
      storageSink: sink,
    });
    expect(unconfigured).toMatchObject({
      ok: false,
      code: 'ROUTE_UNAVAILABLE_NO_PAID_FALLBACK',
      providerDispatched: false,
      storageWritten: false,
    });

    const unconsented = await executeVisualGeneration({
      request: {
        mode: 'text-to-image',
        providerId: 'minimax',
        endpointUrl: 'https://api.minimax.io/v1',
        configured: true,
        consentGranted: false,
        costAcknowledged: true,
        prompt: 'A brass teapot on walnut wood',
        aspect: '1:1',
      },
      adapter,
      storageSink: sink,
    });
    expect(unconsented).toMatchObject({
      ok: false,
      code: 'GENERATION_CONSENT_REQUIRED',
      providerDispatched: false,
      storageWritten: false,
    });

    const missingCostAck = await executeVisualGeneration({
      request: {
        mode: 'text-to-image',
        providerId: 'minimax',
        endpointUrl: 'https://api.minimax.io/v1',
        configured: true,
        consentGranted: true,
        prompt: 'A brass teapot on walnut wood',
        aspect: '1:1',
      },
      adapter,
      storageSink: sink,
    });
    expect(missingCostAck).toMatchObject({
      ok: false,
      code: 'GENERATION_CONSENT_REQUIRED',
      providerDispatched: false,
      storageWritten: false,
    });

    const declinedCostAck = await executeVisualGeneration({
      request: {
        mode: 'text-to-image',
        providerId: 'minimax',
        endpointUrl: 'https://api.minimax.io/v1',
        configured: true,
        consentGranted: true,
        costAcknowledged: false,
        prompt: 'A brass teapot on walnut wood',
        aspect: '1:1',
      },
      adapter,
      storageSink: sink,
    });
    expect(declinedCostAck).toMatchObject({
      ok: false,
      code: 'GENERATION_CONSENT_REQUIRED',
      providerDispatched: false,
      storageWritten: false,
    });

    const userinfoLoopback = await executeVisualGeneration({
      request: {
        mode: 'text-to-image',
        providerId: 'local-comfyui',
        endpointUrl: 'http://user:pass@127.0.0.1:8188',
        allowLoopbackFixture: true,
        configured: true,
        localOnly: true,
        consentGranted: true,
        customSupportedModes: ['text-to-image'],
        prompt: 'Local test',
        aspect: '1:1',
      },
      adapter,
      storageSink: sink,
    });
    expect(userinfoLoopback).toMatchObject({
      ok: false,
      code: 'ENDPOINT_REFUSED',
      providerDispatched: false,
    });

    expect(generate).not.toHaveBeenCalled();
    expect(sink.files.size).toBe(0);
  });

  it('enforces exact pixel preservation outside the mask (outsideMaskMaxDiff === 0) and lands atomically in project storage', async () => {
    const width = 4;
    const height = 4;
    const sourceRgba = new Uint8Array(width * height * 4);
    for (let i = 0; i < sourceRgba.length; i += 4) {
      sourceRgba[i] = 20 + i;
      sourceRgba[i + 1] = 40 + (i % 60);
      sourceRgba[i + 2] = 90;
      sourceRgba[i + 3] = 255;
    }
    // Mask only center 2x2 pixels (rows 1..2, cols 1..2).
    const maskAlpha = new Uint8Array(width * height);
    for (const idx of [5, 6, 9, 10]) maskAlpha[idx] = 255;

    // Adapter tries to alter ALL pixels, including outside-mask pixel 0.
    const noisyCandidate = new Uint8Array(sourceRgba);
    for (let p = 0; p < width * height; p += 1) {
      noisyCandidate[p * 4] = (noisyCandidate[p * 4]! + 77) & 0xff;
    }

    const tempProjectRoot = mkdtempSync(join(tmpdir(), 'joy-of140-'));
    try {
      const nodeSink = createAtomicNodeProjectMediaSink(tempProjectRoot);
      const result = await executeVisualGeneration({
        request: {
          mode: 'mask-aware-inpaint',
          providerId: 'local-comfyui',
          endpointUrl: 'http://127.0.0.1:8188',
          allowLoopbackFixture: true,
          configured: true,
          localOnly: true,
          consentGranted: true,
          customSupportedModes: ['mask-aware-inpaint'],
          prompt: 'Replace center object with terracotta mug',
          sourceImage: { width, height, rgba: sourceRgba, mimeType: 'application/octet-stream' },
          mask: { width, height, alpha: maskAlpha },
          now: () => '2026-12-10T12:00:00.000Z',
        },
        adapter: {
          generate: async () => ({
            bytes: noisyCandidate,
            mimeType: 'application/octet-stream',
            width,
            height,
          }),
        },
        storageSink: nodeSink,
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.outsideMaskMaxDiff).toBe(0);
      expect(result.rawOutsideMaskMaxDiff).toBeGreaterThan(0);
      expect(result.storagePath).toMatch(
        /^media\/generated\/mask-aware-inpaint-[a-f0-9]{12}\.rgba$/,
      );

      const stored = readFileSync(join(tempProjectRoot, result.storagePath));
      const check = verifyOutsideMaskPreservation(sourceRgba, stored, maskAlpha);
      expect(check.preserved).toBe(true);
      expect(check.outsideMaskMaxDiff).toBe(0);
      expect(check.changedOutsideMaskPixels).toBe(0);
      expect(check.changedInsideMaskPixels).toBe(4);
    } finally {
      rmSync(tempProjectRoot, { recursive: true, force: true });
    }
  });

  it('requires explicit subject consent for face/picture references and completes reference-guided and image-to-video runs', async () => {
    const sink = createInMemoryProjectMediaSink();
    const faceBytes = new Uint8Array([10, 20, 30, 40]);
    const adapter: VisualGenerationAdapter = {
      generate: async (req) =>
        req.mode === 'image-to-video'
          ? {
              bytes: mp4Bytes,
              mimeType: 'video/mp4',
              width: 1280,
              height: 720,
              durationUs: 4_000_000,
            }
          : {
              bytes: pngHeader,
              mimeType: 'image/png',
              width: 1024,
              height: 1024,
            },
    };

    const noSubjectConsent = await executeVisualGeneration({
      request: {
        mode: 'reference-guided',
        providerId: 'minimax',
        endpointUrl: 'https://api.minimax.io/v1',
        configured: true,
        consentGranted: true,
        costAcknowledged: true,
        prompt: 'Portrait in warm cinema lighting',
        aspect: '3:4',
        referenceImages: [
          {
            id: 'ref-face-1',
            mimeType: 'image/png',
            bytes: faceBytes,
            subjectKind: 'face',
            consentGranted: false,
          },
        ],
      },
      adapter,
      storageSink: sink,
    });
    expect(noSubjectConsent).toMatchObject({
      ok: false,
      code: 'REFERENCE_CONSENT_REQUIRED',
      providerDispatched: false,
    });

    const refOk = await executeVisualGeneration({
      request: {
        mode: 'reference-guided',
        providerId: 'minimax',
        endpointUrl: 'https://api.minimax.io/v1',
        configured: true,
        consentGranted: true,
        costAcknowledged: true,
        prompt: 'Portrait in warm cinema lighting',
        aspect: '3:4',
        referenceImages: [
          {
            id: 'ref-face-1',
            mimeType: 'image/png',
            bytes: faceBytes,
            subjectKind: 'face',
            consentGranted: true,
          },
        ],
      },
      adapter,
      storageSink: sink,
    });
    expect(refOk).toMatchObject({
      ok: true,
      mode: 'reference-guided',
      providerId: 'minimax',
      modelId: 'MiniMax-H3-SubjectRef',
    });

    const i2vOk = await executeVisualGeneration({
      request: {
        mode: 'image-to-video',
        providerId: 'minimax',
        endpointUrl: 'https://api.minimax.io/v1',
        configured: true,
        consentGranted: true,
        costAcknowledged: true,
        prompt: 'Gentle handheld push-in',
        sourceImage: { width: 1280, height: 720, bytes: pngHeader, mimeType: 'image/png' },
        durationSeconds: 4,
      },
      adapter,
      storageSink: sink,
    });
    expect(i2vOk).toMatchObject({
      ok: true,
      mode: 'image-to-video',
      durationUs: 4_000_000,
      modelId: 'MiniMax-H3-Lite',
    });
    expect(sink.files.size).toBe(2);
  });

  it('refuses un-reencodable drifted encoded mask output and supports encodeRgba clamping', async () => {
    const width = 2;
    const height = 2;
    const sourceRgba = new Uint8Array([
      10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255,
    ]);
    const maskAlpha = new Uint8Array([0, 255, 0, 0]);
    const driftedRgba = new Uint8Array(sourceRgba);
    driftedRgba[0] = 250; // unmasked pixel modified!
    driftedRgba[4] = 200; // masked pixel modified!

    const sink = createInMemoryProjectMediaSink();
    const refused = await executeVisualGeneration({
      request: {
        mode: 'mask-aware-inpaint',
        providerId: 'local-comfyui',
        endpointUrl: 'http://127.0.0.1:8188',
        allowLoopbackFixture: true,
        configured: true,
        localOnly: true,
        consentGranted: true,
        customSupportedModes: ['mask-aware-inpaint'],
        prompt: 'Inpaint pixel 1',
        sourceImage: { width, height, rgba: sourceRgba, mimeType: 'image/png' },
        mask: { width, height, alpha: maskAlpha },
      },
      adapter: {
        generate: async () => ({
          bytes: pngHeader,
          rgba: driftedRgba,
          mimeType: 'image/png',
          width,
          height,
        }),
      },
      storageSink: sink,
    });
    expect(refused).toMatchObject({
      ok: false,
      code: 'OUTSIDE_MASK_MODIFIED',
      storageWritten: false,
    });
    expect(sink.files.size).toBe(0);

    const encodedTag = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const clamped = await executeVisualGeneration({
      request: {
        mode: 'mask-aware-inpaint',
        providerId: 'local-comfyui',
        endpointUrl: 'http://127.0.0.1:8188',
        allowLoopbackFixture: true,
        configured: true,
        localOnly: true,
        consentGranted: true,
        customSupportedModes: ['mask-aware-inpaint'],
        prompt: 'Inpaint pixel 1',
        sourceImage: { width, height, rgba: sourceRgba, mimeType: 'image/png' },
        mask: { width, height, alpha: maskAlpha },
      },
      adapter: {
        generate: async () => ({
          bytes: pngHeader,
          rgba: driftedRgba,
          mimeType: 'image/png',
          width,
          height,
        }),
        encodeRgba: (rgba) => {
          const out = new Uint8Array(encodedTag.byteLength + rgba.byteLength);
          out.set(encodedTag, 0);
          out.set(rgba, encodedTag.byteLength);
          return out;
        },
      },
      storageSink: sink,
    });
    expect(clamped).toMatchObject({
      ok: true,
      outsideMaskMaxDiff: 0,
      rawOutsideMaskMaxDiff: 240,
      storageWritten: true,
    });
    if (!clamped.ok) throw new Error('expected clamped ok');
    const saved = sink.files.get(clamped.storagePath)!;
    const decodedRgba = saved.bytes.subarray(encodedTag.byteLength);
    expect(
      verifyOutsideMaskPreservation(sourceRgba, decodedRgba, maskAlpha).outsideMaskMaxDiff,
    ).toBe(0);
  });

  it('blocks ancestor directory junction / symlink escape in createAtomicNodeProjectMediaSink', async () => {
    const outer = mkdtempSync(join(tmpdir(), 'joy-junction-outer-'));
    const projectRoot = join(outer, 'project');
    const escapedTarget = join(outer, 'escaped');
    mkdirSync(join(projectRoot, 'media'), { recursive: true });
    mkdirSync(escapedTarget, { recursive: true });
    const junctionPath = join(projectRoot, 'media', 'generated');
    symlinkSync(escapedTarget, junctionPath, process.platform === 'win32' ? 'junction' : 'dir');

    try {
      const sink = createAtomicNodeProjectMediaSink(projectRoot);
      const bytes = new Uint8Array([1, 2, 3, 4]);
      const result = await executeVisualGeneration({
        request: {
          mode: 'text-to-image',
          providerId: 'local-comfyui',
          endpointUrl: 'http://127.0.0.1:8188',
          allowLoopbackFixture: true,
          configured: true,
          localOnly: true,
          consentGranted: true,
          customSupportedModes: ['text-to-image'],
          prompt: 'Junction confinement check',
          aspect: '1:1',
        },
        adapter: {
          generate: async () => ({
            bytes,
            mimeType: 'image/png',
            width: 64,
            height: 64,
          }),
        },
        storageSink: sink,
      });
      expect(result).toMatchObject({
        ok: false,
        code: 'STORAGE_CONFINEMENT_VIOLATION',
        storageWritten: false,
      });
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });
});
