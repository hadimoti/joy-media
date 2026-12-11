import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InMemoryWorkerCoordinator,
  WorkerProtocolError,
  WORKER_PROTOCOL_VERSION,
} from './protocol.js';
import type { ThumbnailJob, WorkerHello } from './protocol.js';
import {
  buildExtrudedLogoMeshFromContours,
  buildLogoSceneDocumentFromContours,
  extractLogoContoursFromRgba,
  logoContoursFromSvgPath,
  parseSceneReconstructionJob,
  updateLogoContourAndRebuildScene,
  updateLogoContourVertex,
} from './index.js';
import type { SceneReconstructionJob } from './scene-reconstruction.js';
import {
  exportSceneDocumentToGlb,
  importGlbToSceneDocument,
  updateSceneLight,
} from '@joy-media/project-schema';

const hello: WorkerHello = {
  protocolVersion: WORKER_PROTOCOL_VERSION,
  workerId: 'worker-local-1',
  workerVersion: '0.0.0-spike',
  platform: 'win32',
  architecture: 'x64',
  capabilities: ['asset.thumbnail'],
  localAssetIds: ['asset-sha256-abc'],
  maxConcurrentJobs: 1,
};

const job = (id = 'thumbnail-1'): ThumbnailJob => ({
  protocolVersion: WORKER_PROTOCOL_VERSION,
  jobId: id,
  type: 'asset.thumbnail',
  payload: { assetId: 'asset-sha256-abc', maxEdgePx: 720 },
  requirements: { capabilities: ['asset.thumbnail'], privacy: 'local-only' },
  idempotencyKey: `idem-${id}`,
  maxAttempts: 2,
});

describe('offline image-to-logo job contract', () => {
  const reconstruction: SceneReconstructionJob = {
    protocolVersion: WORKER_PROTOCOL_VERSION,
    jobId: 'logo-1',
    type: 'scene.reconstructFromImage',
    payload: {
      schemaVersion: 1,
      imageAssetId: 'synthetic-image-1',
      mode: 'alpha-logo',
      alphaThreshold: 128,
      extrusionDepth: 0.2,
      bevelSize: 0.02,
      maxInputPixels: 1_048_576,
    },
    requirements: { capabilities: ['scene.reconstructFromImage'], privacy: 'local-only' },
    idempotencyKey: 'logo-request-1',
    maxAttempts: 1,
  };

  it('accepts a bounded local alpha-logo request without claiming execution', () => {
    expect(parseSceneReconstructionJob(JSON.parse(JSON.stringify(reconstruction)))).toEqual(
      reconstruction,
    );
    const { coordinator } = pairedCoordinator();
    expect(() => coordinator.enqueueThumbnail(reconstruction as unknown as ThumbnailJob)).toThrow(
      expect.objectContaining({ code: 'WORKER_JOB_INVALID' }),
    );
  });

  it('rejects paths, remote requests, unsupported modes and unknown fields', () => {
    const payload = reconstruction.payload;
    const invalid: unknown[] = [
      null,
      { ...reconstruction, payload: { ...payload, imageAssetId: '../logo.png' } },
      { ...reconstruction, payload: { ...payload, imageAssetId: 'https://example.com/a.png' } },
      { ...reconstruction, payload: { ...payload, mode: 'product' } },
      { ...reconstruction, payload: { ...payload, url: 'https://example.com' } },
      {
        ...reconstruction,
        requirements: { ...reconstruction.requirements, privacy: 'remote-api' },
      },
      { ...reconstruction, requirements: { ...reconstruction.requirements, capabilities: [] } },
      { ...reconstruction, protocolVersion: 2 },
    ];
    for (const value of invalid) {
      expect(() => parseSceneReconstructionJob(value)).toThrow(
        expect.objectContaining({ code: 'WORKER_JOB_INVALID' }),
      );
    }
  });

  it('rejects malformed and unbounded numeric settings', () => {
    const payload = reconstruction.payload;
    for (const change of [
      { alphaThreshold: 0 },
      { alphaThreshold: 256 },
      { alphaThreshold: 1.5 },
      { extrusionDepth: 0 },
      { extrusionDepth: Infinity },
      { bevelSize: -1 },
      { bevelSize: 0.11 },
      { maxInputPixels: 16_777_217 },
      { maxInputPixels: NaN },
    ]) {
      expect(() =>
        parseSceneReconstructionJob({ ...reconstruction, payload: { ...payload, ...change } }),
      ).toThrow(WorkerProtocolError);
    }
    expect(() => parseSceneReconstructionJob({ ...reconstruction, maxAttempts: 1.5 })).toThrow(
      WorkerProtocolError,
    );
  });

  it('accepts bounded local product-turntable jobs and rejects unsafe turntable options', () => {
    const productJob: SceneReconstructionJob = {
      protocolVersion: WORKER_PROTOCOL_VERSION,
      jobId: 'product-1',
      type: 'scene.reconstructFromImage',
      payload: {
        schemaVersion: 1,
        imageAssetId: 'synthetic-product-1',
        mode: 'product-turntable',
        alphaThreshold: 120,
        maxInputPixels: 1_048_576,
        depthScale: 0.4,
        turntableFrames: 12,
        turntableDurationSec: 4,
        cameraElevationDeg: 15,
        seed: 42,
      },
      requirements: { capabilities: ['scene.reconstructFromImage'], privacy: 'local-only' },
      idempotencyKey: 'product-request-1',
      maxAttempts: 1,
    };
    expect(parseSceneReconstructionJob(JSON.parse(JSON.stringify(productJob)))).toEqual(productJob);
    for (const bad of [
      { ...productJob.payload, depthScale: 0.01 },
      { ...productJob.payload, turntableFrames: 3 },
      { ...productJob.payload, turntableDurationSec: 0 },
      { ...productJob.payload, cameraElevationDeg: 90 },
      { ...productJob.payload, seed: -1 },
      { ...productJob.payload, remoteEndpoint: 'https://blocked.invalid' },
    ]) {
      expect(() => parseSceneReconstructionJob({ ...productJob, payload: bad })).toThrow(
        expect.objectContaining({ code: 'WORKER_JOB_INVALID' }),
      );
    }
  });
});

function renderSyntheticPersianLogoMask(): {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
} {
  // 72x48 transparent PNG mask depicting a stylized Persian logotype ("نور / جوی"):
  // 1) Ring-with-interior-hole loop (e.g. "و" / "م" eye)
  // 2) Sweeping main stroke bowl ("ن" / "ی")
  // 3) Two separate diacritic dot components
  const width = 72;
  const height = 48;
  const rgba = new Uint8Array(width * height * 4);
  const paint = (x: number, y: number, r = 240, g = 185, b = 70, a = 255) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const o = (y * width + x) * 4;
    rgba[o] = r;
    rgba[o + 1] = g;
    rgba[o + 2] = b;
    rgba[o + 3] = a;
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      // Loop with interior hole centered at (48, 22): outer r=11, hole r=4.5
      const dLoop = Math.hypot(x - 48, y - 22);
      if (dLoop <= 11 && dLoop >= 4.5) {
        paint(x, y);
      }
      // Tail extending down-left from loop
      if (x >= 39 && x <= 54 && y >= 27 && y <= 37 && x + y >= 68 && x + y <= 84) {
        paint(x, y);
      }
      // Curved bowl on left ("ن")
      const dxBowl = (x - 20) / 12;
      const dyBowl = (y - 25) / 10;
      const bowl = Math.hypot(dxBowl, dyBowl);
      if (y >= 20 && bowl <= 1.0 && bowl >= 0.48) {
        paint(x, y);
      }
      // Diacritic dot 1 above bowl (separate component)
      if (Math.hypot(x - 20, y - 10) <= 2.6) {
        paint(x, y);
      }
      // Diacritic dot 2 below bowl (separate component)
      if (Math.hypot(x - 20, y - 41) <= 2.6) {
        paint(x, y);
      }
    }
  }
  return { width, height, rgba };
}

function assertWatertightIndexedMesh(
  positions: readonly number[],
  indices: readonly number[],
): void {
  expect(positions.length).toBeGreaterThanOrEqual(9);
  expect(positions.length % 3).toBe(0);
  expect(indices.length).toBeGreaterThanOrEqual(3);
  expect(indices.length % 3).toBe(0);
  const vertexCount = positions.length / 3;
  for (const val of positions) expect(Number.isFinite(val)).toBe(true);
  for (const idx of indices) {
    expect(Number.isSafeInteger(idx)).toBe(true);
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(idx).toBeLessThan(vertexCount);
  }
  // Check closed 2-manifold: every directed position half-edge matches its opposite
  const quantKey = (vIdx: number): string =>
    `${Math.round(positions[vIdx * 3]! * 1e6)},${Math.round(positions[vIdx * 3 + 1]! * 1e6)},${Math.round(positions[vIdx * 3 + 2]! * 1e6)}`;
  const halfEdges = new Map<string, number>();
  for (let t = 0; t < indices.length; t += 3) {
    const tri = [indices[t]!, indices[t + 1]!, indices[t + 2]!] as const;
    for (let e = 0; e < 3; e += 1) {
      const a = quantKey(tri[e]!);
      const b = quantKey(tri[(e + 1) % 3]!);
      if (a === b) continue;
      const forward = `${a}->${b}`;
      const reverse = `${b}->${a}`;
      const revCount = halfEdges.get(reverse) ?? 0;
      if (revCount > 0) halfEdges.set(reverse, revCount - 1);
      else halfEdges.set(forward, (halfEdges.get(forward) ?? 0) + 1);
    }
  }
  const unmatched = [...halfEdges.values()].reduce((acc, n) => acc + n, 0);
  expect(unmatched).toBe(0);
}

describe('SCENE-03-T1 offline alpha-contour/holes logo bevel and extrusion (OF-124)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('extracts multi-component Persian outer+hole contours, builds watertight beveled 3D geometry, edits vertices, relights, and round-trips GLB offline', () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('Outbound fetch is forbidden in offline logo extrusion');
    });
    vi.stubGlobal('fetch', fetchSpy);

    const logo = renderSyntheticPersianLogoMask();
    expect(() =>
      extractLogoContoursFromRgba({
        width: logo.width,
        height: logo.height,
        rgba: logo.rgba,
        alphaThreshold: 128,
        maxInputPixels: logo.width * logo.height - 1,
        extrusionDepth: 0.22,
        bevelSize: 0.025,
      }),
    ).toThrow(/maxInputPixels/);

    const contour = extractLogoContoursFromRgba({
      width: logo.width,
      height: logo.height,
      rgba: logo.rgba,
      alphaThreshold: 128,
      maxInputPixels: 1_048_576,
      extrusionDepth: 0.22,
      bevelSize: 0.025,
    });
    const outers = contour.loops.filter((l) => l.kind === 'outer');
    const holes = contour.loops.filter((l) => l.kind === 'hole');
    expect(outers.length).toBeGreaterThanOrEqual(3);
    expect(holes.length).toBeGreaterThanOrEqual(1);
    expect(holes[0]!.parentOuterId).toBeDefined();

    const built = buildExtrudedLogoMeshFromContours(contour, { meshId: 'logo-mesh' });
    expect(built.outerLoopCount).toBe(outers.length);
    expect(built.holeLoopCount).toBe(holes.length);
    expect(built.triangleCount).toBeGreaterThan(20);
    expect(built.mesh.normals?.length).toBe(built.mesh.positions.length);
    expect(built.mesh.uvs?.length).toBe((built.mesh.positions.length / 3) * 2);
    expect(built.boundingBox.max[2] - built.boundingBox.min[2]).toBeCloseTo(0.22, 5);
    assertWatertightIndexedMesh(built.mesh.positions, built.mesh.indices!);

    const baseScene = {
      ...buildLogoSceneDocumentFromContours(contour, { sourceAssetId: 'persian-logo-1' }),
      futureLogoField: { kept: true },
    };
    expect(baseScene.materials['logo-material']).toMatchObject({
      metallicFactor: 0.65,
      roughnessFactor: 0.28,
    });

    // Edit one contour vertex and verify geometry & unknown fields update predictably
    const firstOuter = outers[0]!;
    const origPt = firstOuter.points[0]!;
    const editedContour = updateLogoContourVertex(contour, firstOuter.id, 0, [
      origPt[0] + 0.08,
      origPt[1] + 0.06,
    ]);
    const editedScene = updateLogoContourAndRebuildScene(baseScene, editedContour);
    expect((editedScene as unknown as Record<string, unknown>).futureLogoField).toEqual({
      kept: true,
    });
    expect(editedScene.meshes!['logo-mesh']!.positions).not.toEqual(
      baseScene.meshes!['logo-mesh']!.positions,
    );
    assertWatertightIndexedMesh(
      editedScene.meshes!['logo-mesh']!.positions,
      editedScene.meshes!['logo-mesh']!.indices!,
    );

    // Relight scene + GLB round-trip
    const relitScene = updateSceneLight(editedScene, 'key-light', {
      intensity: 2.6,
      color: [0.95, 0.85, 1.0],
      translation: [-4, 5, 4],
    });
    expect(relitScene.nodes['key-light']!.light!.intensity).toBe(2.6);
    const glb = exportSceneDocumentToGlb(relitScene);
    const reimported = importGlbToSceneDocument(glb);
    expect(reimported.parsedGlb.validationIssues).toEqual([]);
    expect(reimported.scene.meshes!['logo-mesh']!.indices!.length).toBe(
      relitScene.meshes!['logo-mesh']!.indices!.length,
    );
    expect(reimported.scene.nodes['key-light']!.light!.intensity).toBeCloseTo(2.6, 5);
    expect(
      (reimported.scene as unknown as Record<string, unknown>).reconstructionMetadata,
    ).toBeDefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('parses multi-component SVG contours with interior holes into extruded geometry', () => {
    const svgContour = logoContoursFromSvgPath(
      'M 0 0 L 100 0 L 100 100 L 0 100 Z M 30 30 L 70 30 L 70 70 L 30 70 Z',
      { extrusionDepth: 0.25, bevelSize: 0.03 },
    );
    expect(svgContour.loops.filter((l) => l.kind === 'outer')).toHaveLength(1);
    expect(svgContour.loops.filter((l) => l.kind === 'hole')).toHaveLength(1);
    const built = buildExtrudedLogoMeshFromContours(svgContour);
    assertWatertightIndexedMesh(built.mesh.positions, built.mesh.indices!);
  });
});

function pairedCoordinator(): { coordinator: InMemoryWorkerCoordinator; token: string } {
  const coordinator = new InMemoryWorkerCoordinator();
  coordinator.createPairingOffer('pair-123456', 1_000);
  const grant = coordinator.acceptOutboundPair(
    {
      workerId: hello.workerId,
      pairingCode: 'pair-123456',
      publicKeyFingerprint: 'sha256-public-key',
    },
    500,
  );
  coordinator.receiveHello(grant.sessionToken, hello, 500);
  return { coordinator, token: grant.sessionToken };
}

describe('Worker pairing and thumbnail job spike', () => {
  it('accepts an outbound pair then stores a normalized capability report', () => {
    const { coordinator } = pairedCoordinator();
    expect(coordinator.capabilitySnapshot('worker-local-1')).toEqual({ hello, observedAtMs: 500 });
  });

  it('rejects expired pairing offers', () => {
    const coordinator = new InMemoryWorkerCoordinator();
    coordinator.createPairingOffer('pair-123456', 1_000);
    expect(() =>
      coordinator.acceptOutboundPair(
        {
          workerId: hello.workerId,
          pairingCode: 'pair-123456',
          publicKeyFingerprint: 'fingerprint',
        },
        1_001,
      ),
    ).toThrow(expect.objectContaining({ code: 'WORKER_PAIRING_DENIED' }));
  });

  it('runs a local-only thumbnail job with progress and keeps paths/bytes out of the protocol', () => {
    const { coordinator, token } = pairedCoordinator();
    coordinator.enqueueThumbnail(job());
    expect(coordinator.claimNextThumbnail(token)).toEqual({ job: job(), attempt: 1 });
    coordinator.beginThumbnail(token, 'thumbnail-1');
    coordinator.reportThumbnailProgress(token, 'thumbnail-1', 1, 2, 'decode local asset');
    coordinator.reportThumbnailProgress(token, 'thumbnail-1', 2, 2, 'encode thumbnail');
    coordinator.succeedThumbnail(token, 'thumbnail-1', 'derivative-thumb-abc');
    expect(coordinator.jobSnapshot('thumbnail-1')).toMatchObject({
      state: 'succeeded',
      outputAssetId: 'derivative-thumb-abc',
      progress: { completed: 2, total: 2 },
    });
    expect(JSON.stringify({ hello, job: job(), events: coordinator.events() })).not.toContain(
      'C:\\Users\\Owner',
    );
  });

  it('delivers cancellation to the owning Worker and records cancellation', () => {
    const { coordinator, token } = pairedCoordinator();
    coordinator.enqueueThumbnail(job());
    coordinator.claimNextThumbnail(token);
    coordinator.beginThumbnail(token, 'thumbnail-1');
    coordinator.requestCancellation('thumbnail-1');
    expect(coordinator.isCancellationRequested(token, 'thumbnail-1')).toBe(true);
    coordinator.finishCanceled(token, 'thumbnail-1');
    expect(coordinator.jobSnapshot('thumbnail-1').state).toBe('canceled');
  });

  it('requeues a failed thumbnail only within its retry budget', () => {
    const { coordinator, token } = pairedCoordinator();
    coordinator.enqueueThumbnail(job());
    coordinator.claimNextThumbnail(token);
    coordinator.beginThumbnail(token, 'thumbnail-1');
    coordinator.failThumbnail(token, 'thumbnail-1', 'THUMBNAIL_DECODER_FAILED');
    coordinator.retryThumbnail('thumbnail-1');
    expect(coordinator.claimNextThumbnail(token)).toEqual({ job: job(), attempt: 2 });
    expect(coordinator.events().map((event) => event.type)).toEqual([
      'job.queued',
      'job.assigned',
      'job.failed',
      'job.retried',
      'job.assigned',
    ]);
  });

  it('rejects raw paths in either asset identity field', () => {
    const { coordinator } = pairedCoordinator();
    expect(() =>
      coordinator.enqueueThumbnail({
        ...job(),
        payload: { assetId: 'C:\\video.mp4', maxEdgePx: 720 },
      }),
    ).toThrow(expect.objectContaining({ code: 'WORKER_PROTOCOL_PATH_FORBIDDEN' }));
    expect(() =>
      coordinator.enqueueThumbnail({
        ...job(),
        payload: { assetId: '/video.mp4', maxEdgePx: 720 },
      }),
    ).toThrow(WorkerProtocolError);
  });
});
