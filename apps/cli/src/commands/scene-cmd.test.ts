import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EMPTY_ARTIFACT_STORE } from '@joy-media/commands';
import {
  readSavedProjectHead,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  exportSceneDocumentToGlb,
  EMPTY_WORKFLOW_GRAPH,
} from '@joy-media/project-schema';
import {
  exportSavedSceneToGlbFile,
  handleSceneCommand,
  inspectGlbFile,
  inspectSavedScene,
  resolveProjectFolderSceneResources,
} from './scene-cmd.js';
import {
  executeScenePlacementWithIntakeStore,
  readConfinedGlbFile,
  SceneIdempotencyConflictFailure,
  SceneRevisionConflictFailure,
  stageSceneEmbeddedImagesToCas,
  sweepAbandonedSceneStagingTemps,
} from './scene-intake-store.js';
import { buildPresetSceneDocument } from '@joy-media/commands';
import {
  createDefaultEditableSceneDocument,
  type ExtractedGlbImageBlob,
} from '@joy-media/project-schema';
import type { CliFlags } from '../cli.js';
import { handleProjectCommand } from './project-cmd.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('CLI scene inspection, GLB interchange, and project-folder containment', () => {
  it('inspects editable SceneDocumentV1, exports GLB, relocates to folder 2, and reports missing textures & symlink escapes', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'joy-scene-cmd-'));
    tempDirs.push(workDir);
    const dbPath = join(workDir, 'test.sqlite3');
    const store = new SqliteProjectHeadStore(dbPath);
    const projectId = 'proj-scene-cli';
    const base = createEmptyEditorProject({
      projectId,
      title: 'CLI Scene Project',
      now: '2026-01-01T00:00:00Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });

    const sceneDoc = {
      version: 1 as const,
      id: 'scene-cli-hero',
      activeCameraNodeId: 'cam-1',
      meshes: {
        wedge: {
          id: 'wedge',
          positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
          normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
          uvs: [0, 0, 1, 0, 0, 1],
          indices: [0, 1, 2],
          primitiveMode: 'triangles' as const,
        },
      },
      materials: {
        paint: {
          color: [0.8, 0.2, 0.2] as const,
          metallicFactor: 0.4,
          roughnessFactor: 0.6,
          baseColorTexture: 'textures/paint-albedo.png',
          normalTexture: 'textures/paint-normal.png',
        },
      },
      nodes: {
        wedgeNode: {
          id: 'wedgeNode',
          parentId: null,
          name: 'WedgeNode',
          translation: [1, 2, 3] as const,
          rotation: [0, 0, 0] as const,
          scale: [1, 1, 1] as const,
          meshId: 'wedge',
          materialId: 'paint',
        },
        'cam-1': {
          id: 'cam-1',
          parentId: null,
          name: 'Camera',
          translation: [0, 2, 6] as const,
          rotation: [0, 0, 0] as const,
          scale: [1, 1, 1] as const,
          camera: { verticalFovDeg: 50, near: 0.1, far: 500 },
        },
      },
    };

    const visual = {
      ...base.visual,
      sceneDocuments: { 'scene-cli-hero': sceneDoc },
      sceneClips: {
        'clip-cli-1': {
          id: 'clip-cli-1',
          sceneId: 'scene-cli-hero',
          compositionId: 'root',
          trackId: 'video-1',
          startUs: 0,
          durationUs: 2_000_000,
          sourceInUs: 0,
          playbackMode: 'clamp' as const,
        },
      },
    };

    store.commit({
      projectId,
      expectedRevision: null,
      requestKey: 'seed-cli-scene',
      policyDigest: 'fixture',
      operationDigest: 'seed-cli-scene',
      bundle: {
        timeline: base.timeline,
        visual,
        graph: EMPTY_WORKFLOW_GRAPH,
        artifacts: EMPTY_ARTIFACT_STORE,
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
    store.close();

    const inspected = inspectSavedScene(projectId, 'scene-cli-hero', dbPath, undefined);
    expect(inspected).toMatchObject({
      kind: 'scene-inspect',
      projectId,
      editableSceneDocument: {
        sceneId: 'scene-cli-hero',
        nodeCount: 2,
        materialCount: 1,
        meshCount: 1,
        linkedSceneClips: [expect.objectContaining({ clipId: 'clip-cli-1' })],
      },
    });

    const glbOut = join(workDir, 'hero.glb');
    const exported = exportSavedSceneToGlbFile({
      projectId,
      sceneId: 'scene-cli-hero',
      outputPath: glbOut,
      sqlitePath: dbPath,
    });
    expect(exported.byteLength).toBeGreaterThan(20);
    expect(exported.sha256).toMatch(/^[a-f0-9]{64}$/);

    // Simulate Machine 2 with one present texture and one missing texture
    const machine2Root = join(workDir, 'machine2-proj');
    const machine2Textures = join(machine2Root, 'textures');
    mkdirSync(machine2Textures, { recursive: true });
    writeFileSync(join(machine2Textures, 'paint-albedo.png'), Buffer.from('fake-png-bytes'));

    const glbInspected = inspectGlbFile(glbOut, { projectFolder: machine2Root });
    expect(glbInspected.sceneId).toBe('scene-cli-hero');
    expect(glbInspected.resourceReport.ok).toBe(false);
    expect(glbInspected.resourceReport.resolvedTextures).toHaveLength(1);
    expect(glbInspected.resourceReport.missingTextures).toEqual([
      expect.objectContaining({
        materialId: 'paint',
        slot: 'normalTexture',
        expectedRelativePath: 'textures/paint-normal.png',
        affectedNodeIds: ['wedgeNode'],
      }),
    ]);

    // Verify symlink escape outside projectFolder is caught and refused
    const outsideSecret = join(workDir, 'outside-secret.png');
    writeFileSync(outsideSecret, Buffer.from('secret'));
    let symlinkCreated = false;
    try {
      symlinkSync(outsideSecret, join(machine2Textures, 'paint-normal.png'));
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows environments without Developer Mode may forbid file symlinks
    }
    if (symlinkCreated) {
      const symlinkReport = resolveProjectFolderSceneResources(machine2Root, sceneDoc);
      expect(symlinkReport.ok).toBe(false);
      expect(symlinkReport.invalidReferences).toContainEqual(
        expect.objectContaining({
          ownerKind: 'material',
          ownerId: 'paint',
          reference: 'textures/paint-normal.png',
          reason: 'symlink-escape',
        }),
      );
    }
  });

  it('confines GLB intake, stages CAS blobs outside SQLite TX, handles idempotency & CAS conflicts, and cleans interrupted temps safely', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'joy-scene-intake-'));
    tempDirs.push(workDir);
    const dbPath = join(workDir, 'test.sqlite3');
    const store = new SqliteProjectHeadStore(dbPath);
    const projectId = 'proj-intake-1';
    const base = createEmptyEditorProject({
      projectId,
      title: 'Intake Project',
      now: '2026-01-01T00:00:00Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const seedReceipt = store.commit({
      projectId,
      expectedRevision: null,
      requestKey: 'seed-intake',
      policyDigest: 'fixture',
      operationDigest: 'seed-intake',
      bundle: {
        timeline: base.timeline,
        visual: base.visual,
        graph: EMPTY_WORKFLOW_GRAPH,
        artifacts: EMPTY_ARTIFACT_STORE,
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
    const rev1 = seedReceipt.resultingRevision;

    // Generate a valid deterministic GLB fixture with animation take
    const presetDoc = buildPresetSceneDocument('studio-pedestal', { sceneId: 'intake-src' });
    const glbBytes = exportSceneDocumentToGlb(presetDoc);
    const glbSha256 = createHash('sha256').update(glbBytes).digest('hex');
    const confinedRoot = join(workDir, 'confined');
    mkdirSync(confinedRoot, { recursive: true });
    const glbPath = join(confinedRoot, 'hero.glb');
    writeFileSync(glbPath, glbBytes);

    // Reject path traversal, remote URLs, and outside-root paths
    expect(() => readConfinedGlbFile('../escape.glb', { allowedRoots: [confinedRoot] })).toThrow();
    expect(() =>
      readConfinedGlbFile('https://example.com/evil.glb', { allowedRoots: [confinedRoot] }),
    ).toThrow();
    const outsideGlb = join(workDir, 'outside.glb');
    writeFileSync(outsideGlb, glbBytes);
    expect(() => readConfinedGlbFile(outsideGlb, { allowedRoots: [confinedRoot] })).toThrow();

    // Stage a real content-addressed blob + simulate an interrupted staging temp sweep
    const pngPayload = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
    const pngSha = createHash('sha256').update(pngPayload).digest('hex');
    const fakeBlob: ExtractedGlbImageBlob = {
      imageIndex: 0,
      mimeType: 'image/png',
      byteLength: pngPayload.byteLength,
      sha256: pngSha,
      relativePath: `assets/textures/glb-${pngSha}.png`,
      bytes: new Uint8Array(pngPayload),
    };
    const committedStage = stageSceneEmbeddedImagesToCas(workDir, [fakeBlob]);
    expect(existsSync(committedStage.stagedPaths[0]!)).toBe(true);
    const orphanTemp = join(committedStage.casDir, 'abandoned.scene-stage.tmp');
    writeFileSync(orphanTemp, Buffer.from('partial'));
    expect(() =>
      stageSceneEmbeddedImagesToCas(workDir, [fakeBlob], { injectAbortAfterStage: true }),
    ).toThrow();
    expect(sweepAbandonedSceneStagingTemps(workDir)).toBe(0);
    expect(existsSync(orphanTemp)).toBe(false);
    expect(existsSync(committedStage.stagedPaths[0]!)).toBe(true);
    expect(readdirSync(committedStage.casDir).some((n) => n.endsWith('.tmp'))).toBe(false);

    // Execute CLI scene import-glb + idempotent replay after deleting intake GLB + conflict checks
    const flagsBase: CliFlags = {
      project: projectId,
      sqlitePath: dbPath,
      projectsRoot: confinedRoot,
      track: 'new-visual-track',
      startUs: '1000000',
      durationUs: '4000000',
      camera: 'fit',
      lighting: 'three-point',
      take: 'turntable',
      loopDurationUs: '2000000',
      sha256: glbSha256,
      expectedRevision: rev1,
      idempotencyKey: 'cli-import-1',
      apply: false,
      name: undefined,
      provider: undefined,
      model: undefined,
      apiKey: undefined,
      baseUrl: undefined,
      output: undefined,
      width: undefined,
      height: undefined,
      fps: undefined,
      clip: undefined,
      asset: undefined,
      start: undefined,
      duration: undefined,
      end: undefined,
      at: undefined,
      scale: undefined,
      preset: undefined,
      out: undefined,
      concurrency: undefined,
      json: false,
      system: false,
      'media-engine': false,
      oauth: false,
    };

    const captureStdout = async (fn: () => Promise<number>) => {
      const chunks: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: unknown) => {
        chunks.push(
          typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'),
        );
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await fn();
        return { code, output: chunks.join('') };
      } finally {
        process.stdout.write = origWrite;
      }
    };

    try {
      const firstRun = await captureStdout(() =>
        handleSceneCommand(['import-glb', glbPath], { ...flagsBase, json: true }),
      );
      expect(firstRun.code).toBe(0);
      const receipt = JSON.parse(firstRun.output) as Record<string, unknown>;
      expect(receipt).toMatchObject({
        schemaVersion: 1,
        kind: 'scene-import-glb',
        projectId,
        previousRevision: rev1,
        sourceSha256: glbSha256,
        replayed: false,
      });
      const rev2 = receipt.revision as string;

      // Delete intake GLB on disk -> replay MUST succeed from receipt table without reopening glbPath
      unlinkSync(glbPath);
      const replayRun = await captureStdout(() =>
        handleSceneCommand(['import-glb', glbPath], { ...flagsBase, json: true }),
      );
      expect(replayRun.code).toBe(0);
      expect(JSON.parse(replayRun.output)).toMatchObject({
        revision: rev2,
        replayed: true,
      });

      // Reusing same idempotencyKey with a different sha256 fails with IDEMPOTENCY_CONFLICT
      const { DatabaseSync } = await import('node:sqlite');
      const checkDb = new DatabaseSync(dbPath);
      try {
        const conflictStore = new SqliteProjectHeadStore({ database: checkDb });
        expect(() =>
          executeScenePlacementWithIntakeStore({
            projectId,
            store: conflictStore,
            headDb: checkDb,
            storageRoot: workDir,
            allowedGlbRoots: [confinedRoot],
            toolName: 'cli_scene_import-glb',
            idempotencyKey: 'cli-import-1',
            expectedRevision: rev1,
            operation: {
              kind: 'scene.importAndPlace',
              glbPath,
              expectedSha256: '0'.repeat(64),
              targetTrack: 'new-visual-track',
              startUs: 1_000_000,
              durationUs: 4_000_000,
              camera: 'fit',
              lighting: 'three-point',
              take: { animationId: 'turntable', loopDurationUs: 2_000_000 },
            },
          }),
        ).toThrow(SceneIdempotencyConflictFailure);

        // Concurrent CAS conflict fails with REVISION_CONFLICT + actualRevision
        expect(() =>
          executeScenePlacementWithIntakeStore({
            projectId,
            store: conflictStore,
            headDb: checkDb,
            storageRoot: workDir,
            toolName: 'cli_scene_place-preset',
            idempotencyKey: 'preset-stale-1',
            expectedRevision: rev1,
            operation: {
              kind: 'scene.placePreset',
              presetId: 'product-stage',
              targetTrack: 'new-visual-track',
              startUs: 0,
              durationUs: 3_000_000,
            },
          }),
        ).toThrowError(SceneRevisionConflictFailure);
      } finally {
        checkDb.close();
      }

      // Fused Turn-1 CLI inspect (`project show --with-capabilities --json`)
      const showRun = await captureStdout(() =>
        handleProjectCommand(['show'], {
          ...flagsBase,
          projectsRoot: undefined,
          withCapabilities: true,
          json: true,
        }),
      );
      expect(showRun.code).toBe(0);
      const inspected = JSON.parse(showRun.output) as Record<string, unknown>;
      expect(inspected).toMatchObject({
        id: projectId,
        revision: rev2,
        composition: expect.objectContaining({ id: 'root', width: 1920, height: 1080 }),
        scenes: [expect.objectContaining({ sceneId: 'intake-src' })],
        capabilities: {
          supportedOperations: expect.arrayContaining([
            'scene.importAndPlace',
            'scene.placeScene',
            'scene.placePreset',
          ]),
          supports3dScenes: true,
          supportsHtmlScenes: true,
          geometry: expect.objectContaining({
            id: 'geometry',
            sidecar: 'sculta',
            tier: 'unavailable',
            available: false,
            probesAttempted: 0,
          }),
        },
        sidecars: {
          geometry: expect.objectContaining({
            id: 'geometry',
            sidecar: 'sculta',
            tier: 'unavailable',
            probesAttempted: 0,
          }),
        },
      });
      expect(
        (inspected.fonts as Array<{ family: string }>).some(
          (f) => f.family === 'Vazirmatn Variable',
        ),
      ).toBe(true);

      // Static GLB without animations rejects --take fail-closed with SCENE_ANIMATION_NOT_FOUND
      const staticScene = createDefaultEditableSceneDocument('static-src');
      const staticGlbBytes = exportSceneDocumentToGlb(staticScene);
      const staticGlbSha = createHash('sha256').update(staticGlbBytes).digest('hex');
      const staticGlbPath = join(confinedRoot, 'static-no-anim.glb');
      writeFileSync(staticGlbPath, staticGlbBytes);
      const badTakeRun = await captureStdout(() =>
        handleSceneCommand(['import-glb', staticGlbPath], {
          ...flagsBase,
          sha256: staticGlbSha,
          take: 'unknown-take-id',
          expectedRevision: rev2,
          idempotencyKey: 'cli-import-static-bad-take',
          json: true,
        }),
      );
      expect(badTakeRun.code).toBe(2);
      expect(JSON.parse(badTakeRun.output)).toMatchObject({
        type: 'error',
        code: 'SCENE_ANIMATION_NOT_FOUND',
      });

      // S5 CLI: scene generate-prop without fallback fails closed on unconfigured host with 0 probes
      const prevBin = process.env.JOY_SCULTA_BIN;
      const prevAllow = process.env.JOY_SCULTA_ALLOWLIST_DIRS;
      delete process.env.JOY_SCULTA_BIN;
      delete process.env.JOY_SCULTA_ALLOWLIST_DIRS;
      try {
        const genFail = await captureStdout(() =>
          handleSceneCommand(['generate-prop'], {
            ...flagsBase,
            inlineSource: 'cube([1, 1, 1]);',
            json: true,
          }),
        );
        expect(genFail.code).toBe(2);
        expect(JSON.parse(genFail.output)).toMatchObject({
          type: 'error',
          code: 'SIDECAR_UNAVAILABLE',
        });

        // S5 CLI: scene generate-prop with --preset-fallback emits verified MIT preset GLB offline
        const fallbackGlbPath = join(confinedRoot, 'prop-fallback.glb');
        const genFallback = await captureStdout(() =>
          handleSceneCommand(['generate-prop'], {
            ...flagsBase,
            inlineSource: 'cube([1, 1, 1]);',
            presetFallback: 'miniature-stage-set',
            out: fallbackGlbPath,
            json: true,
          }),
        );
        expect(genFallback.code).toBe(0);
        expect(JSON.parse(genFallback.output)).toMatchObject({
          ok: true,
          mode: 'preset-fallback',
          substitutedPreset: 'miniature-stage-set',
          probesAttempted: 0,
          capabilityTier: 'unavailable',
          outputPath: fallbackGlbPath,
        });

        // S5 CLI: fused scene import-glb --inline-source --preset-fallback commits offline cleanly
        const fusedFallbackRun = await captureStdout(() =>
          handleSceneCommand(['import-glb'], {
            ...flagsBase,
            inlineSource: 'prism(1, 2, 1);',
            presetFallback: 'wayfinder-beacon',
            track: 'new-visual-track',
            startUs: '5000000',
            durationUs: '3000000',
            expectedRevision: rev2,
            idempotencyKey: 'cli-fused-fallback-1',
            json: true,
          }),
        );
        expect(fusedFallbackRun.code).toBe(0);
        const fusedOut = JSON.parse(fusedFallbackRun.output) as { revision: string };
        expect(fusedOut).toMatchObject({
          operationKind: 'scene.importAndPlace',
          mode: 'preset-fallback',
          substitutedPreset: 'wayfinder-beacon',
          probesAttempted: 0,
          capabilityTier: 'unavailable',
          replayed: false,
        });

        const humanoidCliRun = await captureStdout(() =>
          handleSceneCommand(['place-preset', 'stylized-character'], {
            ...flagsBase,
            track: 'new-visual-track',
            startUs: '8000000',
            durationUs: '2400000',
            camera: 'medium-reaction',
            take: 'gesture',
            expectedRevision: fusedOut.revision,
            idempotencyKey: 'cli-place-humanoid-s6',
            json: true,
          }),
        );
        expect(humanoidCliRun.code).toBe(0);
        const humanoidOut = JSON.parse(humanoidCliRun.output) as {
          sceneId: string;
          clipId: string;
        };
        const inspectHumanoid = await captureStdout(() =>
          handleSceneCommand(['inspect', humanoidOut.sceneId], {
            ...flagsBase,
            expectedRevision: undefined,
            json: true,
          }),
        );
        expect(inspectHumanoid.code).toBe(0);
        const inspectedHumanoid = JSON.parse(inspectHumanoid.output) as {
          editableSceneDocument?: {
            rigCount: number;
            animationCount: number;
            linkedSceneClips: readonly { clipId: string }[];
          };
        };
        expect(inspectedHumanoid.editableSceneDocument?.rigCount).toBe(1);
        expect(inspectedHumanoid.editableSceneDocument?.animationCount).toBe(3);
        expect(
          inspectedHumanoid.editableSceneDocument?.linkedSceneClips.some(
            (c) => c.clipId === humanoidOut.clipId,
          ),
        ).toBe(true);
        const reloadedHead = readSavedProjectHead(dbPath, projectId)!;
        expect(reloadedHead.bundle.visual.sceneClips![humanoidOut.clipId]?.take?.animationId).toBe(
          'gesture',
        );
        expect(
          reloadedHead.bundle.visual.sceneDocuments![humanoidOut.sceneId]?.rigs?.[0]?.joints,
        ).toHaveLength(16);
      } finally {
        if (prevBin !== undefined) process.env.JOY_SCULTA_BIN = prevBin;
        if (prevAllow !== undefined) process.env.JOY_SCULTA_ALLOWLIST_DIRS = prevAllow;
      }
    } finally {
      store.close();
    }
  });

  it('validates openfilm-0.1 HTML scenes via scene validate and commits sidecars under CAS via scene write-html', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'joy-scene-html-cli-'));
    tempDirs.push(workDir);
    const dbPath = join(workDir, 'test.sqlite3');
    const store = new SqliteProjectHeadStore(dbPath);
    const projectId = 'proj-html-scene-cli';
    const base = createEmptyEditorProject({
      projectId,
      title: 'HTML Scene Project',
      now: '2026-12-27T00:00:00Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const seed = store.commit({
      projectId,
      expectedRevision: null,
      requestKey: 'seed-html-scene',
      policyDigest: 'fixture',
      operationDigest: 'seed-html-scene',
      bundle: {
        timeline: base.timeline,
        visual: base.visual,
        graph: EMPTY_WORKFLOW_GRAPH,
        artifacts: EMPTY_ARTIFACT_STORE,
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
    store.close();

    const validHtml = `<!doctype html>
<html lang="fa" dir="rtl">
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="/__joy/fonts/vazirmatn.css" />
  </head>
  <body>
    <h1>می‌سازد</h1>
    <script type="module">
      import { sampleBeatReaction } from '/__joy/libs/beat-reactive.js';
      window.film = { duration: 3, frame(t) { sampleBeatReaction(t, [0.5, 1.0]); } };
    </script>
  </body>
</html>`;
    const htmlFile = join(workDir, 'hero.html');
    writeFileSync(htmlFile, validHtml, 'utf8');

    const badHtmlFile = join(workDir, 'bad.html');
    writeFileSync(
      badHtmlFile,
      '<!doctype html><html><body><script src="https://cdn.example.com/x.js"></script></body></html>',
      'utf8',
    );

    const flagsBase: CliFlags = {
      project: projectId,
      sqlitePath: dbPath,
      apply: false,
      name: undefined,
      provider: undefined,
      model: undefined,
      apiKey: undefined,
      baseUrl: undefined,
      output: undefined,
      width: undefined,
      height: undefined,
      fps: undefined,
      track: undefined,
      clip: undefined,
      asset: undefined,
      start: undefined,
      duration: undefined,
      end: undefined,
      at: undefined,
      scale: undefined,
      preset: undefined,
      out: undefined,
      concurrency: undefined,
      json: true,
      system: false,
      'media-engine': false,
      oauth: false,
    };

    const captureStdout = async (fn: () => Promise<number>) => {
      const chunks: string[] = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: unknown) => {
        chunks.push(
          typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'),
        );
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await fn();
        return { code, output: chunks.join('') };
      } finally {
        process.stdout.write = origWrite;
      }
    };

    // 1. scene validate: valid (0), invalid (1), missing (2)
    const valOk = await captureStdout(() => handleSceneCommand(['validate', htmlFile], flagsBase));
    expect(valOk.code).toBe(0);
    expect(JSON.parse(valOk.output)).toMatchObject({ valid: true, kind: 'openfilm-html' });

    const valBad = await captureStdout(() =>
      handleSceneCommand(['validate', badHtmlFile], flagsBase),
    );
    expect(valBad.code).toBe(1);
    const badParsed = JSON.parse(valBad.output) as {
      valid: boolean;
      issues: Array<{ code: string }>;
    };
    expect(badParsed.valid).toBe(false);
    expect(badParsed.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(['SCENE_EXTERNAL_URL_FORBIDDEN', 'SCENE_CONTRACT_MISSING']),
    );

    const valMissing = await captureStdout(() =>
      handleSceneCommand(['validate', join(workDir, 'missing.html')], flagsBase),
    );
    expect(valMissing.code).toBe(2);
    expect(JSON.parse(valMissing.output)).toMatchObject({ valid: false, code: 'INPUT_UNREADABLE' });

    // 2. scene write-html rejects invalid HTML without mutating project head
    const badWrite = await captureStdout(() =>
      handleSceneCommand(['write-html'], {
        ...flagsBase,
        source: badHtmlFile,
        expectedRevision: seed.resultingRevision,
        idempotencyKey: 'bad-write-1',
      }),
    );
    expect(badWrite.code).toBe(1);
    expect(JSON.parse(badWrite.output)).toMatchObject({
      type: 'error',
      code: 'SCENE_VALIDATION_FAILED',
    });
    expect(readSavedProjectHead(dbPath, projectId)?.revision).toBe(seed.resultingRevision);

    // 3. scene write-html commits valid HTML file + places html-scene clip/object
    const firstWrite = await captureStdout(() =>
      handleSceneCommand(['write-html'], {
        ...flagsBase,
        source: htmlFile,
        sceneId: 'hero-html',
        name: 'Hero — می‌سازد',
        track: 'new-visual-track',
        startUs: '500000',
        durationUs: '3000000',
        expectedRevision: seed.resultingRevision,
        idempotencyKey: 'write-html-1',
      }),
    );
    expect(firstWrite.code).toBe(0);
    const receipt1 = JSON.parse(firstWrite.output) as {
      kind: string;
      revision: string;
      sceneId: string;
      clipId: string;
      objectId: string;
      trackId: string;
      placed: boolean;
      replayed: boolean;
      contentRevision: number;
    };
    expect(receipt1).toMatchObject({
      kind: 'scene-write-html',
      sceneId: 'hero-html',
      placed: true,
      replayed: false,
      contentRevision: 1,
    });
    const head1 = readSavedProjectHead(dbPath, projectId)!;
    const htmlScenes1 = (
      head1.bundle.visual as unknown as {
        readonly agentHtmlScenes?: Readonly<
          Record<
            string,
            {
              readonly id: string;
              readonly title: string;
              readonly runtime: string;
              readonly entryPath: string;
              readonly durationUs: number;
              readonly inlineFiles?: Readonly<Record<string, string>>;
            }
          >
        >;
      }
    ).agentHtmlScenes;
    expect(htmlScenes1?.['hero-html']).toMatchObject({
      id: 'hero-html',
      title: 'Hero — می‌سازد',
      runtime: 'openfilm-0.1',
      entryPath: 'index.html',
      durationUs: 3_000_000,
    });
    expect(head1.bundle.visual.visualObjects[receipt1.objectId]).toMatchObject({
      kind: 'html-scene',
      agentSceneId: 'hero-html',
    });

    // 4. Idempotent replay returns identical receipt with replayed: true
    const replayWrite = await captureStdout(() =>
      handleSceneCommand(['write-html'], {
        ...flagsBase,
        source: htmlFile,
        sceneId: 'hero-html',
        name: 'Hero — می‌سازد',
        track: 'new-visual-track',
        startUs: '500000',
        durationUs: '3000000',
        expectedRevision: seed.resultingRevision,
        idempotencyKey: 'write-html-1',
      }),
    );
    expect(replayWrite.code).toBe(0);
    expect(JSON.parse(replayWrite.output)).toMatchObject({
      revision: receipt1.revision,
      replayed: true,
    });

    // 5. Scene directory with sidecar + --no-place registers record without creating a clip/object
    const sceneDir = join(workDir, 'multi-file-scene');
    mkdirSync(sceneDir, { recursive: true });
    writeFileSync(
      join(sceneDir, 'index.html'),
      '<!doctype html><html><body><script type="module" src="./anim.js"></script></body></html>',
      'utf8',
    );
    writeFileSync(
      join(sceneDir, 'anim.js'),
      'window.film = { duration: 2, frame(t) { void t; } };',
      'utf8',
    );
    const dirWrite = await captureStdout(() =>
      handleSceneCommand(['write-html'], {
        ...flagsBase,
        source: sceneDir,
        sceneId: 'dir-scene',
        name: 'Dir Scene',
        durationUs: '2000000',
        noPlace: true,
        expectedRevision: receipt1.revision,
        idempotencyKey: 'write-html-dir-1',
      }),
    );
    expect(dirWrite.code).toBe(0);
    const receipt2 = JSON.parse(dirWrite.output) as {
      revision: string;
      placed: boolean;
      fileCount: number;
      clipId?: string;
    };
    expect(receipt2).toMatchObject({ placed: false, fileCount: 2 });
    expect(receipt2.clipId).toBeUndefined();
    const head2 = readSavedProjectHead(dbPath, projectId)!;
    const htmlScenes2 = (
      head2.bundle.visual as unknown as {
        readonly agentHtmlScenes?: Readonly<
          Record<string, { readonly inlineFiles?: Readonly<Record<string, string>> }>
        >;
      }
    ).agentHtmlScenes;
    expect(Object.keys(htmlScenes2?.['dir-scene']?.inlineFiles ?? {}).sort()).toEqual([
      'anim.js',
      'index.html',
    ]);
    expect(Object.keys(head2.bundle.visual.visualObjects)).toEqual([receipt1.objectId]);

    // 6. Stale revision fails with REVISION_CONFLICT
    const staleWrite = await captureStdout(() =>
      handleSceneCommand(['write-html'], {
        ...flagsBase,
        source: htmlFile,
        sceneId: 'stale-scene',
        expectedRevision: seed.resultingRevision,
        idempotencyKey: 'write-html-stale',
      }),
    );
    expect(staleWrite.code).toBe(1);
    expect(JSON.parse(staleWrite.output)).toMatchObject({
      type: 'error',
      code: 'REVISION_CONFLICT',
      actualRevision: receipt2.revision,
    });
  });
});
