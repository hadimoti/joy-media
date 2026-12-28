import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildPresetSceneDocument, EMPTY_ARTIFACT_STORE } from '@joy-media/commands';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  EMPTY_WORKFLOW_GRAPH,
} from '@joy-media/project-schema';
import { createJoyMcpServer, JOY_MCP_TOOL_NAMES } from '@joy-media/agent-tools';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deliverOrStatusFilmJob,
  runWorkprintRender,
  submitMasterRenderJob,
  WORKPRINT_IN_APP_STAGE_LIMIT_MS,
} from './film-render.js';
import {
  buildAssSubtitleScript,
  composeFilmFrameAtIndex,
  extractTextOverlayEvents,
  planFilmProgramAndRange,
  predecodeMediaAssetsAndAudio,
} from './film-render-compositor.js';
import { executeFilmRenderPipeline } from './film-render-worker.js';
import { selectWorkprintSeamFrames, evaluateEncodedStreamTiming } from './film-render-qc.js';
import { createNodeJoyMcpAdapter } from '../mcp/stdio-mcp-host.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

function createSandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'joy-film-render-'));
  tempDirs.push(dir);
  return dir;
}

function buildMultiLayerTestBundle(options: {
  readonly projectId: string;
  readonly width?: number;
  readonly height?: number;
  readonly durationUs?: number;
  readonly fpsNum?: number;
  readonly fpsDen?: number;
  readonly scenePreset?: 'default-cube' | 'proportioned-human';
}) {
  const w = options.width ?? 1920;
  const h = options.height ?? 1080;
  const durationUs = options.durationUs ?? 4_000_000;
  const fpsNum = options.fpsNum ?? 24;
  const fpsDen = options.fpsDen ?? 1;

  const created = createEmptyEditorProject({
    projectId: options.projectId,
    title: 'Film Render Test',
    now: '2026-12-11T00:00:00Z',
    width: w,
    height: h,
    fps: Math.max(1, Math.round(fpsNum / fpsDen)),
    durationUs,
  });
  const base = created.visual;
  const sceneDoc = buildPresetSceneDocument(options.scenePreset ?? 'default-cube', {
    sceneId: 'scene-main',
  });

  const faText = 'چراغ روشن می\u200Cشود';
  const enTitle = 'JOY Studio Workprint';

  const visual = {
    ...base,
    compositions: {
      ...base.compositions,
      [base.rootCompositionId]: {
        ...base.compositions[base.rootCompositionId]!,
        width: w,
        height: h,
        durationUs,
        frameRate: { num: fpsNum, den: fpsDen },
        tracks: [
          {
            id: 't-video-1',
            kind: 'video' as const,
            family: 'visual' as const,
            name: 'V1',
            order: 0,
            enabled: true,
            locked: false,
            clips: [
              {
                id: 'clip-v-1',
                kind: 'video' as const,
                assetId: 'asset-a',
                startUs: 0,
                durationUs: Math.min(2_000_000, Math.floor(durationUs / 2)),
                sourceInUs: 0,
              },
              {
                id: 'clip-v-2',
                kind: 'video' as const,
                assetId: 'asset-b',
                startUs: Math.min(2_000_000, Math.floor(durationUs / 2)),
                durationUs: durationUs - Math.min(2_000_000, Math.floor(durationUs / 2)),
                sourceInUs: 0,
              },
            ],
          },
          {
            id: 't-caption-1',
            kind: 'caption' as const,
            family: 'visual' as const,
            name: 'Captions',
            order: 2,
            enabled: true,
            locked: false,
            clips: [
              {
                id: 'cap-clip-1',
                kind: 'caption' as const,
                captionDocumentId: 'cap-doc-1',
                startUs: 250_000,
                durationUs: Math.max(500_000, durationUs - 500_000),
              },
            ],
          },
          {
            id: 't-audio-1',
            kind: 'video' as const,
            family: 'audio' as const,
            name: 'Audio',
            order: 3,
            enabled: true,
            locked: false,
            clips: [
              {
                id: 'audio-clip-1',
                kind: 'video' as const,
                assetId: 'asset-audio-cue',
                startUs: 0,
                durationUs,
                sourceInUs: 0,
              },
            ],
          },
        ],
      },
    },
    assets: {
      'asset-a': { id: 'asset-a', kind: 'image' as const, displayName: 'Shot A' },
      'asset-b': { id: 'asset-b', kind: 'image' as const, displayName: 'Shot B' },
      'asset-audio-cue': { id: 'asset-audio-cue', kind: 'audio' as const, displayName: 'Cue PCM' },
    },
    sceneDocuments: { 'scene-main': sceneDoc },
    sceneClips: {
      'clip-v-1': {
        id: 'clip-v-1',
        compositionId: base.rootCompositionId,
        trackId: 't-video-1',
        sceneId: 'scene-main',
        startUs: 0,
        durationUs,
        sourceInUs: 0,
      },
    },
    visualObjects: {
      'title-en': {
        id: 'title-en',
        kind: 'text' as const,
        transform: {
          x: Math.round(w / 2),
          y: Math.round(h * 0.2),
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
        },
        text: enTitle,
        textStyle: {
          fontFamily: 'Vazirmatn Variable',
          fontSizePx: 44,
          fontWeight: 700,
          italic: false,
          lineHeight: 1.25,
          tracking: 0,
          direction: 'auto' as const,
          align: 'center' as const,
          fill: { kind: 'solid' as const, color: '#FFFFFF' },
          blendMode: 'normal' as const,
          opacity: 1,
        },
      },
      'shape-bg': {
        id: 'shape-bg',
        kind: 'shape' as const,
        transform: {
          x: 80,
          y: 80,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 0.7,
        },
        shape: 'rectangle' as const,
      },
    },
    captionDocuments: {
      'cap-doc-1': {
        id: 'cap-doc-1',
        language: 'fa-IR',
        direction: 'rtl' as const,
        speakers: [],
        words: {
          w1: { id: 'w1', text: faText, startUs: 0, endUs: durationUs },
        },
        segments: [
          {
            id: 'seg-1',
            startUs: 0,
            endUs: durationUs,
            wordIds: ['w1'],
            textOverride: faText,
          },
        ],
      },
    },
    audio: {
      clips: {
        'audio-clip-1': {
          gain: 0.5,
          pan: 0,
          mute: false,
          solo: false,
          fadeInUs: 10_000,
          fadeOutUs: 10_000,
        },
      },
      buses: [{ id: 'master', name: 'Master', gain: 1, pan: 0, mute: false }],
      effects: [],
    },
    pluginData: {
      'joy.html.scenes.v1': {
        overlays: [
          {
            id: 'html-bar-1',
            startUs: 0,
            durationUs,
            x: 60,
            y: 60,
            width: 480,
            height: 90,
            accentRgb: [56, 189, 248],
          },
        ],
      },
    },
  };

  return {
    visual: visual as never,
    timeline: {
      schemaVersion: 0,
      id: options.projectId,
      rootCompositionId: base.rootCompositionId,
      compositions: {
        [base.rootCompositionId]: {
          id: base.rootCompositionId,
          name: 'Root',
          width: w,
          height: h,
          durationUs,
          frameRate: { num: fpsNum, den: fpsDen },
          tracks: [
            {
              id: 't-video-1',
              kind: 'video',
              name: 'V1',
              order: 0,
              enabled: true,
              clips: [
                {
                  id: 'clip-v-1',
                  kind: 'video',
                  assetId: 'asset-a',
                  startUs: 0,
                  durationUs: Math.min(2_000_000, Math.floor(durationUs / 2)),
                  sourceInUs: 0,
                },
                {
                  id: 'clip-v-2',
                  kind: 'video',
                  assetId: 'asset-b',
                  startUs: Math.min(2_000_000, Math.floor(durationUs / 2)),
                  durationUs: durationUs - Math.min(2_000_000, Math.floor(durationUs / 2)),
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    },
    graph: EMPTY_WORKFLOW_GRAPH,
    artifacts: EMPTY_ARTIFACT_STORE,
    lookInstances: emptyLookInstancesDocument(options.projectId),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup lock
    }
  }
});

describe('S4 film workprint, master & anti-stall qualification', () => {
  it('matches editor-web qc-sampler seam selection and export decoder timing semantics', async () => {
    const qcSamplerUrl = new URL(
      '../../../editor-web/src/media-observation/qc-sampler.ts',
      import.meta.url,
    ).href;
    const decoderUrl = new URL(
      '../../../editor-web/src/media-observation/final-encoded-export-decoder.ts',
      import.meta.url,
    ).href;
    const qcMod = (await import(qcSamplerUrl)) as {
      selectWorkprintSeamFrames: typeof selectWorkprintSeamFrames;
    };
    const decMod = (await import(decoderUrl)) as {
      evaluateEncodedStreamTiming: typeof evaluateEncodedStreamTiming;
    };

    const manyCuts = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    const cliSel = selectWorkprintSeamFrames({
      frameCount: 120,
      cutFrameIndices: manyCuts,
      proofFrameIndex: 55,
      fastestMotionFrameIndex: 25,
      smallestTextFrameIndex: 35,
    });
    const webSel = qcMod.selectWorkprintSeamFrames({
      frameCount: 120,
      cutFrameIndices: manyCuts,
      proofFrameIndex: 55,
      fastestMotionFrameIndex: 25,
      smallestTextFrameIndex: 35,
    });

    expect(cliSel).toEqual(webSel);
    expect(cliSel.selected.length).toBeLessThanOrEqual(12);
    expect(cliSel.omittedSeams.length).toBeGreaterThan(0);
    expect(cliSel.selected.some((s) => s.frameIndex === 0)).toBe(true);
    expect(cliSel.selected.some((s) => s.frameIndex === 119)).toBe(true);
    expect(cliSel.selected.some((s) => s.frameIndex === 55)).toBe(true);

    const timingInput = {
      frameRate: { num: 24000, den: 1001 },
      expectedFrameCount: 96,
      actualFrameCount: 96,
      videoFirstPtsUs: 0,
      videoEndPtsUs: 4_004_000,
      audioFirstPtsUs: 21_333,
      audioPrimingSamples: 1024,
      audioSampleRate: 48_000,
    };
    expect(evaluateEncodedStreamTiming(timingInput)).toEqual(
      decMod.evaluateEncodedStreamTiming(timingInput),
    );
    expect(evaluateEncodedStreamTiming(timingInput).avSyncWithinOneFrame).toBe(true);
  });

  it('synchronously renders 4s 3D+HTML+EN/FA+audio workprint in one pass with idempotent replay', async () => {
    const sandbox = createSandbox();
    const sqlitePath = join(sandbox, 'profile.sqlite');
    const store = new SqliteProjectHeadStore(sqlitePath);
    const bundle = buildMultiLayerTestBundle({ projectId: 'wp-sync-1' });
    const commit = store.commit({
      projectId: 'wp-sync-1',
      expectedRevision: null,
      requestKey: 'seed-1',
      bundle: bundle as never,
      policyDigest: 'seed',
      operationDigest: createHash('sha256').update('seed-1').digest('hex'),
    });
    store.close();

    const outMp4 = join(sandbox, 'outputs', 'workprint.mp4');
    const cold = await runWorkprintRender({
      sqlitePath,
      projectId: 'wp-sync-1',
      outputPath: outMp4,
      expectedRevision: commit.resultingRevision,
    });

    expect(cold.replayed).toBe(false);
    expect(cold.frameCount).toBe(96);
    expect(cold.dimensions).toEqual({ width: 640, height: 360 });
    expect(cold.rate).toBe('24/1');
    expect(cold.durationUs).toBe(4_000_000);
    expect(cold.audioChannels).toBe(2);
    expect(cold.audioSampleRate).toBe(48_000);
    expect(cold.audioPeakDb).toBeGreaterThan(-40);
    expect(cold.avSyncWithinOneFrame).toBe(true);
    expect(cold.maxQueueDepth).toBeLessThanOrEqual(2);
    expect(cold.seamFrames.length).toBeLessThanOrEqual(12);
    expect(cold.seamFrames.some((s) => s.frameIndex === 47 && s.reason === 'cut-out')).toBe(true);
    expect(cold.seamFrames.some((s) => s.frameIndex === 48)).toBe(true);
    expect(cold.textCrops.length).toBeGreaterThanOrEqual(1);
    expect(cold.textCrops.length).toBeLessThanOrEqual(2);
    expect(existsSync(cold.workprintPath)).toBe(true);
    expect(existsSync(cold.contactSheetPath)).toBe(true);
    expect(existsSync(cold.proofFrame.path)).toBe(true);
    for (const crop of cold.textCrops) {
      expect(existsSync(crop)).toBe(true);
    }

    const warm = await runWorkprintRender({
      sqlitePath,
      projectId: 'wp-sync-1',
      outputPath: outMp4,
      expectedRevision: commit.resultingRevision,
    });
    expect(warm.replayed).toBe(true);
    expect(warm.workprintSha256).toBe(cold.workprintSha256);

    const portraitBundle = buildMultiLayerTestBundle({
      projectId: 'wp-portrait',
      width: 1080,
      height: 1920,
      durationUs: 1_000_000,
    });
    const store2 = new SqliteProjectHeadStore(sqlitePath);
    store2.commit({
      projectId: 'wp-portrait',
      expectedRevision: null,
      requestKey: 'seed-2',
      bundle: portraitBundle as never,
      policyDigest: 'seed',
      operationDigest: createHash('sha256').update('seed-2').digest('hex'),
    });
    store2.close();

    const portraitOut = await runWorkprintRender({
      sqlitePath,
      projectId: 'wp-portrait',
      outputPath: join(sandbox, 'outputs', 'portrait-960.mp4'),
      quality: '960x540',
    });
    expect(portraitOut.dimensions).toEqual({ width: 540, height: 960 });
  }, 45_000);

  it('rejects oversized explicit workprint range on --strict-range and produces bounded excerpt otherwise', async () => {
    const sandbox = createSandbox();
    const sqlitePath = join(sandbox, 'profile.sqlite');
    const store = new SqliteProjectHeadStore(sqlitePath);
    const longBundle = buildMultiLayerTestBundle({
      projectId: 'wp-long-1',
      durationUs: 9_000_000,
    });
    store.commit({
      projectId: 'wp-long-1',
      expectedRevision: null,
      requestKey: 'seed-long',
      bundle: longBundle as never,
      policyDigest: 'seed',
      operationDigest: createHash('sha256').update('seed-long').digest('hex'),
    });
    store.close();

    await expect(
      runWorkprintRender({
        sqlitePath,
        projectId: 'wp-long-1',
        outputPath: join(sandbox, 'outputs', 'strict-fail.mp4'),
        startSec: 0,
        endSec: 8,
        strictRange: true,
      }),
    ).rejects.toThrow(/exceeds workprint limits/i);

    const excerpt = await runWorkprintRender({
      sqlitePath,
      projectId: 'wp-long-1',
      outputPath: join(sandbox, 'outputs', 'excerpt.mp4'),
    });
    expect(excerpt.excerptOnly).toBe(true);
    expect(excerpt.frameCount).toBeLessThanOrEqual(180);
    expect(excerpt.durationUs).toBeLessThanOrEqual(6_000_000);
    expect(excerpt.programSeamInventory.length).toBeGreaterThan(0);
  }, 45_000);

  it('submits async master and delivers fractional-rate 1080p verification in one bounded wait', async () => {
    const sandbox = createSandbox();
    const sqlitePath = join(sandbox, 'profile.sqlite');
    const store = new SqliteProjectHeadStore(sqlitePath);
    const bundle = buildMultiLayerTestBundle({
      projectId: 'master-frac-1',
      durationUs: 1_001_000,
      fpsNum: 24000,
      fpsDen: 1001,
    });
    const commit = store.commit({
      projectId: 'master-frac-1',
      expectedRevision: null,
      requestKey: 'seed-master',
      bundle: bundle as never,
      policyDigest: 'seed',
      operationDigest: createHash('sha256').update('seed-master').digest('hex'),
    });
    store.close();

    const masterOut = join(sandbox, 'outputs', 'master.mp4');
    const tSubmit = Date.now();
    const request = {
      sqlitePath,
      projectId: 'master-frac-1',
      outputPath: masterOut,
      expectedRevision: commit.resultingRevision,
      idempotencyKey: 'master-req-1',
    };
    const submitted = await submitMasterRenderJob(request);
    expect(Date.now() - tSubmit).toBeLessThanOrEqual(2_500);
    expect(submitted.status).toBe('running');

    const delivered = await deliverOrStatusFilmJob({
      sqlitePath,
      jobId: submitted.jobId,
      deliver: true,
      maxWaitMs: 60_000,
      expectedRevision: commit.resultingRevision,
    });
    if (!('outputSha256' in delivered)) {
      throw new Error('Expected decoded delivery receipt');
    }
    expect(delivered.dimensions).toEqual({ width: 1920, height: 1080 });
    expect(delivered.rate).toBe('24000/1001');
    expect(delivered.frameCount).toBe(24);
    expect(delivered.audioSampleRate).toBe(48_000);
    expect(delivered.audioChannels).toBe(2);
    expect(delivered.avSyncWithinOneFrame).toBe(true);
    expect(delivered.maxQueueDepth).toBeLessThanOrEqual(2);
    expect(existsSync(delivered.outputPath)).toBe(true);
    expect(createHash('sha256').update(readFileSync(delivered.outputPath)).digest('hex')).toBe(
      delivered.outputSha256,
    );
    const lateCancel = await deliverOrStatusFilmJob({
      sqlitePath,
      jobId: submitted.jobId,
      cancel: true,
    });
    expect(lateCancel.status).toBe('completed');
    expect(createHash('sha256').update(readFileSync(delivered.outputPath)).digest('hex')).toBe(
      delivered.outputSha256,
    );
    const checkReplay = async () => {
      const stale = { code: 'RENDER_PUBLICATION_UNVERIFIED' };
      await expect(submitMasterRenderJob(request)).rejects.toMatchObject(stale);
      for (const deliver of [false, true])
        await expect(
          deliverOrStatusFilmJob({ sqlitePath, jobId: submitted.jobId, deliver }),
        ).rejects.toMatchObject(stale);
    };
    for (const file of new Set([
      delivered.contactSheetPath,
      ...delivered.checkedFrames,
      ...delivered.textCrops,
      masterOut,
    ])) {
      const original = readFileSync(file);
      writeFileSync(file, 'new content');
      await checkReplay();
      expect(readFileSync(file, 'utf8')).toBe('new content');
      rmSync(file);
      await checkReplay();
      writeFileSync(file, original);
    }
    expect(await submitMasterRenderJob(request)).toMatchObject({
      status: 'completed',
      replayed: true,
    });
    const legacy = new DatabaseSync(sqlitePath);
    try {
      legacy
        .prepare("UPDATE local_film_jobs SET request_digest='v1', receipt_json=? WHERE job_id=?")
        .run(
          JSON.stringify({ ...delivered, qcSha256: undefined, requestDigest: 'v1' }),
          submitted.jobId,
        );
    } finally {
      legacy.close();
    }
    for (const attempt of [
      () => submitMasterRenderJob(request),
      () => deliverOrStatusFilmJob({ sqlitePath, jobId: submitted.jobId, deliver: true }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        code: 'RENDER_LEGACY_RECEIPT_UNVERIFIED',
        message: expect.stringMatching(/new idempotency key/),
      });
    }
    expect(createHash('sha256').update(readFileSync(masterOut)).digest('hex')).toBe(
      delivered.outputSha256,
    );
  }, 60_000);

  it('maintains 9-tool MCP parity with CLI and fences output to partialFilePresent=false on error/cancel', async () => {
    const sandbox = createSandbox();
    const sqlitePath = join(sandbox, 'profile.sqlite');
    const outRoot = join(sandbox, 'outputs');
    mkdirSync(outRoot, { recursive: true });
    const store = new SqliteProjectHeadStore(sqlitePath);
    const bundle = buildMultiLayerTestBundle({
      projectId: 'mcp-film-1',
      durationUs: 1_000_000,
    });
    const commit = store.commit({
      projectId: 'mcp-film-1',
      expectedRevision: null,
      requestKey: 'seed-mcp',
      bundle: bundle as never,
      policyDigest: 'seed',
      operationDigest: createHash('sha256').update('seed-mcp').digest('hex'),
    });
    store.close();

    const adapter = createNodeJoyMcpAdapter({
      sqlitePath,
      allowedProjectRoots: [sandbox],
      allowedOutputRoots: [outRoot],
    });
    const server = createJoyMcpServer(adapter);
    await server.handleRequest({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'film-render-test', version: '1.0' },
      },
    });
    await server.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const toolsList = await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    const toolNames = (
      toolsList as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((t) => t.name);
    expect(toolNames).toEqual([
      ...JOY_MCP_TOOL_NAMES,
      'joy_scene_write_html',
      'joy_bridges_status',
      'joy_generation_models',
      'joy_generation_submit',
      'joy_generation_status',
    ]);
    expect(toolNames).toHaveLength(14);

    const mcpWpPath = join(outRoot, 'mcp-workprint.mp4');
    const cliWpPath = join(outRoot, 'cli-workprint.mp4');

    const mcpReply = (await server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'joy_render',
        arguments: {
          projectId: 'mcp-film-1',
          expectedRevision: commit.resultingRevision,
          idempotencyKey: 'mcp-wp-1',
          preset: 'workprint',
          outputPath: mcpWpPath,
        },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const mcpWp = JSON.parse(mcpReply.result.content[0]!.text) as Record<string, unknown>;

    const cliWp = await runWorkprintRender({
      sqlitePath,
      projectId: 'mcp-film-1',
      outputPath: cliWpPath,
      expectedRevision: commit.resultingRevision,
      stageLimitMs: WORKPRINT_IN_APP_STAGE_LIMIT_MS,
    });

    expect(mcpWp.frameCount).toBe(cliWp.frameCount);
    expect(mcpWp.dimensions).toEqual(cliWp.dimensions);
    expect(mcpWp.rate).toBe(cliWp.rate);
    expect(mcpWp.durationUs).toBe(cliWp.durationUs);
    expect(mcpWp.audioChannels).toBe(cliWp.audioChannels);
    expect(mcpWp.audioSampleRate).toBe(cliWp.audioSampleRate);

    // Simulated disk-full ENOSPC must leave zero partial output at destination and project intact.
    const enospcTarget = join(outRoot, 'failed-enospc.mp4');
    await expect(
      executeFilmRenderPipeline({
        runId: 'fail-enospc',
        projectId: 'mcp-film-1',
        expectedRevision: commit.resultingRevision,
        preset: 'workprint',
        quality: 'standard',
        outputPath: enospcTarget,
        artifactsDir: join(outRoot, '.fail-qc'),
        artifactPrefix: '',
        deadlineMs: 20_000,
        simulateWriteErrorCode: 'ENOSPC',
        bundle: bundle as never,
      }),
    ).rejects.toThrow(/ENOSPC/);
    expect(existsSync(enospcTarget)).toBe(false);

    const verifyStore = new SqliteProjectHeadStore(sqlitePath);
    const savedHead = verifyStore.readHead('mcp-film-1');
    verifyStore.close();
    expect(savedHead?.revision).toBe(commit.resultingRevision);
  }, 45_000);

  it('aligns caption backing-box end boundary rationally without 1us overhang across cut-out frame', async () => {
    const bundle = buildMultiLayerTestBundle({
      projectId: 'caption-boundary-1',
      durationUs: 4_000_000,
      fpsNum: 24,
      fpsDen: 1,
    });
    const plan = planFilmProgramAndRange(bundle as never, {
      preset: 'workprint',
      quality: 'standard',
    });
    const events = extractTextOverlayEvents(bundle as never, plan);
    const capEvent = events.find((e) => e.id.startsWith('caption:'));
    expect(capEvent).toBeDefined();
    expect(capEvent!.startUs).toBe(250_000);
    expect(capEvent!.endUs).toBe(3_750_000);

    const predecoded = await predecodeMediaAssetsAndAudio(bundle as never, undefined);
    // Strip 3D scene clip & background shape so pixel probe measures caption backing rect purely over [0,0,0].
    const visualRecord = bundle.visual as unknown as {
      readonly visualObjects: Record<string, unknown>;
    };
    const cleanCanvasBundle = {
      ...bundle,
      visual: {
        ...visualRecord,
        sceneClips: {},
        visualObjects: { 'title-en': visualRecord.visualObjects['title-en'] },
      },
    };
    const frame89 = composeFilmFrameAtIndex(
      cleanCanvasBundle as never,
      plan,
      predecoded,
      events,
      89,
    );
    const frame90 = composeFilmFrameAtIndex(
      cleanCanvasBundle as never,
      plan,
      predecoded,
      events,
      90,
    );
    const cx = Math.round(capEvent!.xCenterPx);
    const cy = Math.round(capEvent!.yCenterPx);
    const off = (cy * plan.dimensions.width + cx) * 4;
    // Unrequested opaque plates are omitted for transparent captions; activeTextBoxes tracks rational boundary.
    expect([frame89.rgba[off], frame89.rgba[off + 1], frame89.rgba[off + 2]]).toEqual([0, 0, 0]);
    expect([frame90.rgba[off], frame90.rgba[off + 1], frame90.rgba[off + 2]]).toEqual([0, 0, 0]);
    expect(frame89.activeTextBoxes.some((b) => b.id === capEvent!.id)).toBe(true);
    expect(frame90.activeTextBoxes.some((b) => b.id === capEvent!.id)).toBe(false);

    // Explicit backgroundColor plates still align rationally on frame 89 vs frame 90.
    const eventsWithBg = events.map((ev) =>
      ev.id === capEvent!.id ? { ...ev, backgroundColor: { r: 14, g: 16, b: 22, a: 200 } } : ev,
    );
    const bg89 = composeFilmFrameAtIndex(
      cleanCanvasBundle as never,
      plan,
      predecoded,
      eventsWithBg,
      89,
    );
    const bg90 = composeFilmFrameAtIndex(
      cleanCanvasBundle as never,
      plan,
      predecoded,
      eventsWithBg,
      90,
    );
    expect(bg89.rgba[off]).toBeGreaterThan(0);
    expect([bg90.rgba[off], bg90.rgba[off + 1], bg90.rgba[off + 2]]).toEqual([0, 0, 0]);
  });

  it('floors ASS subtitle timestamps so sub-centisecond starts (125_000us) never lag their backing plate', () => {
    const bundle = buildMultiLayerTestBundle({
      projectId: 'caption-boundary-subcs',
      durationUs: 4_000_000,
      fpsNum: 24,
      fpsDen: 1,
    });
    const plan = planFilmProgramAndRange(bundle as never, {
      preset: 'workprint',
      quality: 'standard',
    });
    const script = buildAssSubtitleScript(plan, [
      {
        id: 'cap-subcs',
        text: 'چراغ روشن می‌شود',
        direction: 'rtl',
        startUs: 125_000,
        endUs: 1_125_000,
        xCenterPx: 320,
        yCenterPx: 300,
        fontSizePx: 24,
        widthPx: 260,
        heightPx: 48,
        colorHexBgr: 'FFFFFF',
      },
    ]);
    expect(script).toBeDefined();
    expect(script).toContain('Dialogue: 10,0:00:00.12,0:00:01.12,JoyText,');
    expect(script).toContain('چراغ روشن می‌شود');
  });

  it('classifies compiled Worker deadline abort as RENDER_TIMEOUT with zero leaked stage dirs and surfaces terminal master replay status', async () => {
    const sandbox = createSandbox();
    const outRoot = join(sandbox, 'out');
    mkdirSync(outRoot, { recursive: true });
    const sqlitePath = join(sandbox, 'profile.sqlite');
    const store = new SqliteProjectHeadStore(sqlitePath);
    const bundle = buildMultiLayerTestBundle({
      projectId: 'timeout-worker-1',
      durationUs: 6_000_000,
      scenePreset: 'proportioned-human',
    });
    const commit = store.commit({
      projectId: 'timeout-worker-1',
      expectedRevision: null,
      requestKey: 'seed-timeout',
      bundle: bundle as never,
      policyDigest: 'seed',
      operationDigest: createHash('sha256').update('seed-timeout').digest('hex'),
    });
    store.close();

    const cliBin = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '..',
      'bin',
      'joy-media.mjs',
    );
    const timeoutOut = join(outRoot, 'wp-timeout.mp4');
    writeFileSync(timeoutOut, 'prior-timeout-export');
    mkdirSync(join(sandbox, 'temp'), { recursive: true });
    let stdout = '';
    let exitCode = 0;
    try {
      const res = await execFileAsync(
        process.execPath,
        [
          cliBin,
          'render',
          'workprint',
          '--project',
          'timeout-worker-1',
          '--out',
          timeoutOut,
          '--sqlite-path',
          sqlitePath,
          '--budget-ms',
          '15',
          '--json',
        ],
        {
          env: {
            ...process.env,
            HOME: sandbox,
            USERPROFILE: sandbox,
            APPDATA: join(sandbox, 'appdata'),
            LOCALAPPDATA: join(sandbox, 'localappdata'),
            JOY_MEDIA_HOME: join(sandbox, 'joy-home'),
            TEMP: join(sandbox, 'temp'),
            TMP: join(sandbox, 'temp'),
          },
          timeout: 15_000,
          windowsHide: true,
        },
      );
      stdout = res.stdout;
    } catch (err) {
      const e = err as { code?: number; stdout?: string };
      exitCode = typeof e.code === 'number' ? e.code : 1;
      stdout = String(e.stdout ?? '');
    }

    expect(exitCode).toBe(1);
    const payload = JSON.parse(stdout) as {
      ok: boolean;
      code?: string;
      errorCode?: string;
      partialFilePresent?: boolean;
    };
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe('RENDER_TIMEOUT');
    expect(payload.errorCode).toBe('RENDER_TIMEOUT');
    expect(payload.partialFilePresent).toBe(false);
    expect(readFileSync(timeoutOut, 'utf8')).toBe('prior-timeout-export');
    const leakedStages = readdirSync(outRoot).filter((name) => name.startsWith('.joy-film-stage-'));
    expect(leakedStages).toEqual([]);

    // Replaying failed or cancelled master idempotencyKey must surface terminal status cleanly, never 'running'.
    const mOut1 = join(outRoot, 'm-fail.mp4');
    const mOut2 = join(outRoot, 'm-cancel.mp4');
    writeFileSync(mOut1, 'prior-master-1');
    writeFileSync(mOut2, 'prior-master-2');
    const subFail = await submitMasterRenderJob({
      sqlitePath,
      projectId: 'timeout-worker-1',
      outputPath: mOut1,
      expectedRevision: commit.resultingRevision,
      idempotencyKey: 'replay-failed-key',
    });
    const subCancel = await submitMasterRenderJob({
      sqlitePath,
      projectId: 'timeout-worker-1',
      outputPath: mOut2,
      expectedRevision: commit.resultingRevision,
      idempotencyKey: 'replay-cancelled-key',
    });
    // Wait briefly or cancel cleanly, then force terminal states in SQLite to test exact replay mapping.
    for (const job of [subFail, subCancel]) {
      expect(
        await deliverOrStatusFilmJob({ sqlitePath, jobId: job.jobId, cancel: true }),
      ).toMatchObject({ status: 'cancelled', partialFilePresent: false });
    }
    const rawDb = new DatabaseSync(sqlitePath);
    try {
      rawDb
        .prepare(
          "UPDATE local_film_jobs SET status = 'failed', error_code = 'ENOSPC', error_message = 'Disk full' WHERE job_id = ?",
        )
        .run(subFail.jobId);
      rawDb
        .prepare(
          "UPDATE local_film_jobs SET status = 'cancelled', error_code = 'JOB_CANCELED', error_message = 'User cancelled' WHERE job_id = ?",
        )
        .run(subCancel.jobId);
    } finally {
      rawDb.close();
    }

    const replayFail = await submitMasterRenderJob({
      sqlitePath,
      projectId: 'timeout-worker-1',
      outputPath: mOut1,
      expectedRevision: commit.resultingRevision,
      idempotencyKey: 'replay-failed-key',
    });
    expect(replayFail.replayed).toBe(true);
    expect(replayFail.ok).toBe(false);
    expect(replayFail.status).toBe('failed');
    expect(replayFail.errorCode).toBe('ENOSPC');

    const replayCancel = await submitMasterRenderJob({
      sqlitePath,
      projectId: 'timeout-worker-1',
      outputPath: mOut2,
      expectedRevision: commit.resultingRevision,
      idempotencyKey: 'replay-cancelled-key',
    });
    expect(replayCancel.replayed).toBe(true);
    expect(replayCancel.ok).toBe(false);
    expect(replayCancel.status).toBe('cancelled');
    expect(readFileSync(mOut1, 'utf8')).toBe('prior-master-1');
    expect(readFileSync(mOut2, 'utf8')).toBe('prior-master-2');
    expect(replayCancel.partialFilePresent).toBe(false);
  }, 45_000);

  it('renders deformed rigged humanoids with isolated SceneClipV1.take curves cleanly through film workprint compositor', () => {
    createSandbox();
    const created = createEmptyEditorProject({
      projectId: 'film-humanoid-takes',
      title: 'Humanoid Take Film',
      now: '2026-12-11T00:00:00Z',
      width: 640,
      height: 360,
      fps: 24,
      durationUs: 2_000_000,
    });
    const humanScene = buildPresetSceneDocument('proportioned-human', {
      sceneId: 'scene-humanoid',
      camera: 'full-body-three-quarter',
    });
    const baseClip = {
      id: 'scene-clip-human',
      sceneId: 'scene-humanoid',
      compositionId: created.visual.rootCompositionId,
      trackId: 't-3d',
      startUs: 0,
      durationUs: 2_000_000,
      sourceInUs: 0,
      playbackRate: 1,
      playbackMode: 'loop' as const,
      activeCameraNodeId: humanScene.activeCameraNodeId!,
    };
    const makeBundle = (takeId: 'idle' | 'walk' | 'gesture') => ({
      visual: {
        ...created.visual,
        compositions: {
          ...created.visual.compositions,
          [created.visual.rootCompositionId]: {
            ...created.visual.compositions[created.visual.rootCompositionId]!,
            tracks: [
              {
                id: 't-3d',
                kind: 'video' as const,
                family: 'visual' as const,
                name: 'V1',
                order: 0,
                enabled: true,
                locked: false,
                clips: [
                  {
                    id: baseClip.id,
                    kind: 'video' as const,
                    assetId: 'scene-placeholder',
                    startUs: 0,
                    durationUs: 2_000_000,
                    sourceInUs: 0,
                  },
                ],
              },
            ],
          },
        },
        sceneDocuments: { 'scene-humanoid': humanScene },
        sceneClips: {
          [baseClip.id]: { ...baseClip, take: { animationId: takeId } },
        },
      },
      timeline: {
        ...created.timeline,
        compositions: {
          ...created.timeline.compositions,
          [created.visual.rootCompositionId]: {
            ...created.timeline.compositions[created.visual.rootCompositionId]!,
            tracks: [
              {
                id: 't-3d',
                kind: 'video' as const,
                name: 'V1',
                order: 0,
                enabled: true,
                locked: false,
                clips: [
                  {
                    id: baseClip.id,
                    kind: 'video' as const,
                    assetId: 'scene-placeholder',
                    startUs: 0,
                    durationUs: 2_000_000,
                    sourceInUs: 0,
                  },
                ],
              },
            ],
          },
        },
      },
      graph: EMPTY_WORKFLOW_GRAPH,
      artifacts: EMPTY_ARTIFACT_STORE,
      lookInstances: emptyLookInstancesDocument(created.visual.id),
    });

    const walkBundle = makeBundle('walk');
    const gestureBundle = makeBundle('gesture');
    const planWalk = planFilmProgramAndRange(walkBundle, {
      preset: 'workprint',
      startSec: 0,
      endSec: 2,
      width: 320,
      height: 180,
    });
    const planGest = planFilmProgramAndRange(gestureBundle, {
      preset: 'workprint',
      startSec: 0,
      endSec: 2,
      width: 320,
      height: 180,
    });
    const emptyPredecoded = {
      images: new Map(),
      audioStereo: new Map(),
      sceneTextures: new Map(),
    };
    const walkFrame = composeFilmFrameAtIndex(walkBundle, planWalk, emptyPredecoded, [], 22);
    const gestFrame = composeFilmFrameAtIndex(gestureBundle, planGest, emptyPredecoded, [], 22);

    let nonBgPixels = 0;
    let diffBytes = 0;
    for (let i = 0; i < walkFrame.rgba.length; i += 4) {
      if (walkFrame.rgba[i]! > 5 || walkFrame.rgba[i + 1]! > 5 || walkFrame.rgba[i + 2]! > 5) {
        nonBgPixels += 1;
      }
      diffBytes +=
        Math.abs(walkFrame.rgba[i]! - gestFrame.rgba[i]!) +
        Math.abs(walkFrame.rgba[i + 1]! - gestFrame.rgba[i + 1]!) +
        Math.abs(walkFrame.rgba[i + 2]! - gestFrame.rgba[i + 2]!);
    }
    expect(nonBgPixels).toBeGreaterThan(1_800);
    expect(diffBytes).toBeGreaterThan(20_000);
  });
});
