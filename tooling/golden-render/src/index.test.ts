import http from 'node:http';
import https from 'node:https';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BILINGUAL_PERSIAN_ZWNJ_TITLE,
  createCreatorInterchangeFixture,
  createParitySpikeFrame,
  compareGoldenFrame,
  PACKAGE_NAME,
  runBilingual2dAndAudioStemsSmoke,
  runCreatorSmokeSuite,
  runOffline3dSceneClipSmoke,
  runTimelineInterchangeSidecarsSmoke,
} from './index.js';

describe('@joy-media/golden-render', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('exports its package name', () => {
    expect(PACKAGE_NAME).toBe('@joy-media/golden-render');
  });

  it.each([
    [0, 'a304eb627967deed'],
    [500_000, '4523a48a86817e81'],
    [1_000_000, '53265b3a365b6c91'],
  ])('matches preview and headless output against the pinned golden at %i us', (timeUs, digest) => {
    const frame = createParitySpikeFrame(timeUs);
    expect(frame.nodes.map((node) => node.kind)).toEqual(['sprite', 'video-frame', 'text']);
    const comparison = compareGoldenFrame(frame);
    expect(comparison.identical).toBe(true);
    expect(comparison.previewDigest).toBe(digest);
    expect(comparison.headlessDigest).toBe(digest);
  });

  it('has an evaluated transform animation rather than renderer-side animation state', () => {
    const start = createParitySpikeFrame(0).nodes[0]!;
    const end = createParitySpikeFrame(1_000_000).nodes[0]!;
    expect(start.transform).toEqual({ translateX: 2, translateY: 2, scaleX: 1, scaleY: 1 });
    expect(end.transform).toEqual({ translateX: 8, translateY: 2, scaleX: 1.5, scaleY: 1.5 });
  });

  it('reopens a serialized reference frame with the same preview/export result', () => {
    const original = createParitySpikeFrame(500_000);
    const reopened = JSON.parse(JSON.stringify(original)) as typeof original;
    expect(compareGoldenFrame(reopened)).toEqual(compareGoldenFrame(original));
  });

  it('runs REL-01-T2 Journey 1: bilingual EN/FA (U+200C ZWNJ) 2D edit and 3-bus audio stems', () => {
    const result = runBilingual2dAndAudioStemsSmoke();
    expect(result.passed).toBe(true);
    expect(result.preservedZwnj).toBe(true);
    expect(result.titleText).toBe(BILINGUAL_PERSIAN_ZWNJ_TITLE);
    expect(result.frameRate).toEqual({ num: 30_000, den: 1_001 });
    expect(result.rtlCaptionCount).toBeGreaterThan(0);
    expect(result.previewHeadlessParity).toEqual([true, true]);
    expect(result.stems.map((s) => s.busId)).toEqual(['dialogue', 'music', 'sfx']);
    expect(result.soloBusParity).toBe(true);
    expect(result.masterPeak).toBeGreaterThan(0);
    expect(result.masterPeak).toBeLessThanOrEqual(1);
    expect(runBilingual2dAndAudioStemsSmoke().masterMixDigestHex).toBe(result.masterMixDigestHex);
  });

  it('runs REL-01-T2 Journey 2: offline PNG-to-3D logo scene clip with 0 network egress and preview parity', () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('Outbound fetch forbidden in offline 3D creator smoke');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const httpSpy = vi.spyOn(http, 'request').mockImplementation(() => {
      throw new Error('Outbound http.request forbidden in offline 3D creator smoke');
    });
    const httpsSpy = vi.spyOn(https, 'request').mockImplementation(() => {
      throw new Error('Outbound https.request forbidden in offline 3D creator smoke');
    });

    const result = runOffline3dSceneClipSmoke();
    expect(result.passed).toBe(true);
    expect(result.networkRequestsAttempted).toBe(0);
    expect(result.glbValidationIssues).toEqual([]);
    expect(result.vertexCount).toBeGreaterThan(0);
    expect(result.triangleCount).toBeGreaterThan(0);
    expect(result.keyframeDiffers).toBe(true);
    expect(result.opaquePixelCount).toBeGreaterThan(200);
    expect(result.transparentPixelCount).toBeGreaterThan(200);
    expect(result.sampledCompositeColor.a).toBe(255);
    expect(
      result.sampledCompositeColor.r +
        result.sampledCompositeColor.g +
        result.sampledCompositeColor.b,
    ).toBeGreaterThan(0);
    expect(result.sampledCompositeBounds.width).toBeGreaterThanOrEqual(4);
    expect(result.sampledCompositeBounds.height).toBeGreaterThanOrEqual(4);
    expect(result.compositedParity).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(httpSpy).not.toHaveBeenCalled();
    expect(httpsSpy).not.toHaveBeenCalled();
  });

  it('runs REL-01-T2 Journey 3: FCPXML, XMEML, OTIO, and CapCut timeline interchange round-trips', () => {
    const fixture = createCreatorInterchangeFixture();
    expect(fixture.tracks).toHaveLength(3);
    const result = runTimelineInterchangeSidecarsSmoke();
    expect(result.passed).toBe(true);
    expect(result.fcpxml).toMatchObject({ ok: true, preservedZwnjTitle: true });
    expect(result.fcpxml.markerLabels).toContain('فصل_اول');
    expect(result.xmeml).toMatchObject({ ok: true, preservedZwnjTitle: true });
    expect(result.xmeml.markerLabels).toContain('فصل_اول');
    expect(result.otio).toMatchObject({
      ok: true,
      trackCount: 3,
      clipCount: 4,
      gapCount: 1,
      preservedZwnjTitle: true,
    });
    expect(result.otio.markerLabels).toContain('فصل_اول');
    expect(result.capcut).toMatchObject({
      ok: true,
      trackCount: 3,
      clipCount: 4,
      preservedZwnjTitle: true,
    });
    expect(result.capcut.markerLabels).toContain('فصل_اول');
  });

  it('passes the deterministic v1.1.4 creator golden smoke suite cleanly', () => {
    const suite = runCreatorSmokeSuite();
    expect(suite.version).toBe('1.1.4');
    expect(suite.passed).toBe(true);
    expect(suite.journeys.bilingual2dAudio.passed).toBe(true);
    expect(suite.journeys.offline3dScene.passed).toBe(true);
    expect(suite.journeys.timelineInterchange.passed).toBe(true);
  });
});
