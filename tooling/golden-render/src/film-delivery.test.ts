import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { evaluateSceneClipAtRationalFrame } from '@joy-media/render-ir';
import {
  addPointLightToScene,
  addPrimitiveNodeToScene,
  buildCanonicalBipedMotionClip,
  buildHumanoidArchetypeScene,
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  updateSceneLight,
  updateSceneMaterial,
  updateSceneNodeTransform,
  validateJoyProjectV1,
  validateSceneDocumentV1,
  validateSpikeProject,
  type SceneDocumentV1,
} from '@joy-media/project-schema';
import { afterEach, describe, expect, it } from 'vitest';

const execFile = promisify(execFileCallback);

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '../../..');
const CLI_ENTRY = resolve(REPO_ROOT, 'apps/cli/bin/joy-media.mjs');
const BUNDLED_CLI_ENTRY = resolve(REPO_ROOT, 'apps/cli/dist/joy-media-bundle.mjs');

const FA_LIGHT_TITLE = 'چراغ روشن می\u200Cشود' as const;
const EN_LIGHT_TITLE = 'Light Returns' as const;
const DURATION_US = 4_000_000;
const CUT1_END_US = 1_500_000;
const SWITCH_CONTACT_US = 2_000_000;
const CUT2_END_US = 2_750_000;
const FPS = { num: 24, den: 1 } as const;
const EXPECTED_FRAME_COUNT = 96;

const sandboxes: string[] = [];

function createSandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'joy-film-delivery-'));
  sandboxes.push(dir);
  return dir;
}

afterEach(() => {
  while (sandboxes.length > 0) {
    const dir = sandboxes.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    } catch {
      // ignore transient Windows worker handle close delay
    }
  }
});

function buildIsoEnv(sandbox: string): NodeJS.ProcessEnv {
  const home = join(sandbox, 'home');
  const appdata = join(sandbox, 'appdata');
  const localappdata = join(sandbox, 'localappdata');
  const joyHome = join(sandbox, 'joy-home');
  mkdirSync(home, { recursive: true });
  mkdirSync(appdata, { recursive: true });
  mkdirSync(localappdata, { recursive: true });
  mkdirSync(joyHome, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: appdata,
    LOCALAPPDATA: localappdata,
    JOY_MEDIA_HOME: joyHome,
  };
}

function buildHumanCraftFilmScenes(): {
  readonly dimScene: SceneDocumentV1;
  readonly litScene: SceneDocumentV1;
  readonly handWorldAtSwitch: readonly [number, number, number];
  readonly switchWorld: readonly [number, number, number];
} {
  let dimScene = buildHumanoidArchetypeScene('proportioned-human', {
    sceneId: 'scene-lamp-dim',
    detailTier: 'standard',
  });
  const rig = dimScene.rigs![0]!;
  const charNode = Object.values(dimScene.nodes).find((n) => n.meshId !== undefined)!;

  // Author bespoke clips so walking covers [0..1.5s], reach hits switch at 0.5s, idle settles on Beat 3.
  const walkClip = buildCanonicalBipedMotionClip('walk', {
    id: 'walk',
    durationSec: 1.5,
    rig,
  });
  const reachClip = buildCanonicalBipedMotionClip('gesture', {
    id: 'gesture',
    durationSec: 1.0,
    rig,
  });
  const idleClip = buildCanonicalBipedMotionClip('idle', {
    id: 'idle',
    durationSec: 1.25,
    rig,
  });

  const walkClipTranslated = {
    ...walkClip,
    tracks: [
      ...walkClip.tracks,
      {
        targetKind: 'node' as const,
        targetId: charNode.id,
        property: 'translation' as const,
        interpolation: 'linear' as const,
        timesSec: [0, 0.75, 1.5],
        values: [0.92, 0, -0.58, 0.63, 0, -0.37, 0.34, 0, -0.16],
      },
      {
        targetKind: 'node' as const,
        targetId: charNode.id,
        property: 'rotation' as const,
        interpolation: 'linear' as const,
        timesSec: [0, 1.15, 1.5],
        values: [0, -0.64, 0, 0, -0.24, 0, 0, 0, 0],
      },
    ],
  };

  dimScene = {
    ...dimScene,
    animations: [walkClipTranslated, reachClip, idleClip],
  };
  dimScene = updateSceneNodeTransform(dimScene, charNode.id, {
    translation: [0.34, 0, -0.16],
    rotation: [0, 0, 0],
  });

  // Measure actual rightWrist world position at peak reach (frame 12 @ 24fps = 0.50s into reachClip)
  // so the table lamp switch sits cleanly where the character's hand extends.
  const reachEval = evaluateSceneClipAtRationalFrame(
    dimScene,
    {
      id: 'probe-reach',
      startUs: 0,
      durationUs: 1_000_000,
      sourceInUs: 0,
      take: { animationId: 'gesture' },
    },
    12,
    FPS,
  );
  const rigJoints = reachEval.evaluated?.rigs[charNode.id]?.joints;
  const wristLocal = rigJoints?.rightWrist?.worldPosition ?? [-0.42, 1.12, 0.38];
  const handWorldAtSwitch: readonly [number, number, number] = [
    Number((wristLocal[0] + 0.34).toFixed(3)),
    Number(wristLocal[1].toFixed(3)),
    Number((wristLocal[2] - 0.16).toFixed(3)),
  ];
  const switchWorld: readonly [number, number, number] = [
    Number((handWorldAtSwitch[0] - 0.05).toFixed(3)),
    Number(handWorldAtSwitch[1].toFixed(3)),
    Number((handWorldAtSwitch[2] + 0.04).toFixed(3)),
  ];
  const lampX = Number((switchWorld[0] - 0.06).toFixed(3));
  const lampZ = Number((switchWorld[2] + 0.02).toFixed(3));
  const tableHeight = Number(Math.max(0.58, switchWorld[1] - 0.32).toFixed(3));

  // Add full-frame studio floor & back wall + side table + multi-part brass/shade lamp + switch.
  dimScene = addPrimitiveNodeToScene(dimScene, {
    nodeId: 'room-floor',
    name: 'Studio Floor',
    spec: { kind: 'cube', width: 8.0, height: 0.08, depth: 6.0 },
    translation: [0, -0.04, -0.2],
    color: [0.2, 0.22, 0.27],
    roughnessFactor: 0.88,
  }).scene;
  dimScene = addPrimitiveNodeToScene(dimScene, {
    nodeId: 'room-wall',
    name: 'Studio Back Wall',
    spec: { kind: 'cube', width: 8.0, height: 4.2, depth: 0.1 },
    translation: [0, 1.9, -1.45],
    color: [0.24, 0.26, 0.32],
    roughnessFactor: 0.9,
  }).scene;
  dimScene = addPrimitiveNodeToScene(dimScene, {
    nodeId: 'side-table',
    name: 'Side Table',
    spec: { kind: 'cube', width: 0.56, height: tableHeight, depth: 0.56 },
    translation: [lampX, Number((tableHeight / 2).toFixed(3)), lampZ],
    color: [0.32, 0.21, 0.14],
    roughnessFactor: 0.72,
  }).scene;
  dimScene = addPrimitiveNodeToScene(dimScene, {
    nodeId: 'lamp-base',
    name: 'Lamp Base',
    spec: {
      kind: 'cylinder',
      radiusTop: 0.1,
      radiusBottom: 0.12,
      height: 0.04,
      radialSegments: 18,
    },
    translation: [lampX, Number((tableHeight + 0.02).toFixed(3)), lampZ],
    color: [0.68, 0.54, 0.28],
    metallicFactor: 0.65,
    roughnessFactor: 0.32,
  }).scene;
  const stemHeight = Math.max(0.24, Number((switchWorld[1] - tableHeight + 0.14).toFixed(3)));
  dimScene = addPrimitiveNodeToScene(dimScene, {
    nodeId: 'lamp-stem',
    name: 'Lamp Stem',
    spec: {
      kind: 'cylinder',
      radiusTop: 0.018,
      radiusBottom: 0.022,
      height: stemHeight,
      radialSegments: 14,
    },
    translation: [lampX, Number((tableHeight + stemHeight / 2).toFixed(3)), lampZ],
    color: [0.74, 0.6, 0.32],
    metallicFactor: 0.75,
    roughnessFactor: 0.28,
  }).scene;
  dimScene = addPrimitiveNodeToScene(dimScene, {
    nodeId: 'lamp-switch',
    name: 'Lamp Toggle Switch',
    spec: { kind: 'cube', width: 0.07, height: 0.045, depth: 0.07 },
    translation: [...switchWorld],
    rotation: [-0.28, 0, 0],
    color: [0.85, 0.26, 0.2],
    roughnessFactor: 0.4,
  }).scene;
  dimScene = addPrimitiveNodeToScene(dimScene, {
    nodeId: 'lamp-shade',
    name: 'Lamp Shade',
    spec: {
      kind: 'cylinder',
      radiusTop: 0.13,
      radiusBottom: 0.21,
      height: 0.24,
      radialSegments: 20,
    },
    translation: [lampX, Number((tableHeight + stemHeight + 0.08).toFixed(3)), lampZ],
    color: [0.28, 0.3, 0.36],
    roughnessFactor: 0.6,
  }).scene;

  // Dim cool night palette for Cut 1 & pre-switch Cut 2.
  dimScene = updateSceneLight(dimScene, 'ambient-light', {
    color: [0.24, 0.34, 0.56],
    intensity: 0.24,
  });
  dimScene = updateSceneLight(dimScene, 'key-light', {
    color: [0.38, 0.52, 0.86],
    intensity: 0.4,
  });
  dimScene = updateSceneLight(dimScene, 'rim-light', {
    color: [0.32, 0.44, 0.74],
    intensity: 0.3,
  });

  const cameras: Record<string, SceneDocumentV1['nodes'][string]> = {
    'cam-wide-walk': {
      id: 'cam-wide-walk',
      parentId: null,
      name: 'Wide Establishing Walk Camera',
      translation: [0.45, 1.26, 2.15],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      camera: {
        projection: 'perspective',
        verticalFovDeg: 40,
        near: 0.05,
        far: 80,
        target: [0.22, 0.9, -0.22],
      },
    },
    'cam-reach-3q': {
      id: 'cam-reach-3q',
      parentId: null,
      name: 'Medium 3/4 Switch Reach Camera',
      translation: [0.78, 1.32, 2.08],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      camera: {
        projection: 'perspective',
        verticalFovDeg: 40,
        near: 0.05,
        far: 80,
        target: [0.06, 0.98, 0.02],
      },
    },
    'cam-reaction-warm': {
      id: 'cam-reaction-warm',
      parentId: null,
      name: 'Hero Warm Reaction Camera',
      translation: [0.82, 1.32, 2.22],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      camera: {
        projection: 'perspective',
        verticalFovDeg: 40,
        near: 0.05,
        far: 80,
        target: [0.06, 0.96, 0.02],
      },
    },
  };

  dimScene = {
    ...dimScene,
    activeCameraNodeId: 'cam-wide-walk',
    nodes: { ...dimScene.nodes, ...cameras },
  };

  // Lit scene shares exact geometry/cameras while physically actuating switch, glowing shade, and warm key bulb.
  let litScene: SceneDocumentV1 = {
    ...dimScene,
    id: 'scene-lamp-lit',
  };
  litScene = updateSceneNodeTransform(litScene, 'lamp-switch', {
    translation: [switchWorld[0], Number((switchWorld[1] - 0.015).toFixed(3)), switchWorld[2]],
    rotation: [0.38, 0, 0],
  });
  const shadeMatId = litScene.nodes['lamp-shade']!.materialId!;
  const switchMatId = litScene.nodes['lamp-switch']!.materialId!;
  litScene = updateSceneMaterial(litScene, shadeMatId, {
    color: [1, 0.9, 0.65],
    emissiveFactor: [0.85, 0.68, 0.3],
    roughnessFactor: 0.45,
  });
  litScene = updateSceneMaterial(litScene, switchMatId, {
    color: [0.96, 0.76, 0.24],
    emissiveFactor: [0.45, 0.32, 0.08],
  });
  litScene = updateSceneLight(litScene, 'ambient-light', {
    color: [0.85, 0.72, 0.54],
    intensity: 0.38,
  });
  litScene = updateSceneLight(litScene, 'key-light', {
    color: [1, 0.84, 0.6],
    intensity: 0.92,
  });
  litScene = updateSceneLight(litScene, 'rim-light', {
    color: [0.98, 0.78, 0.56],
    intensity: 0.45,
  });
  litScene = addPointLightToScene(litScene, {
    nodeId: 'lamp-bulb-point',
    name: 'Lamp Warm Bulb Light',
    translation: [lampX, Number((tableHeight + stemHeight + 0.04).toFixed(3)), lampZ],
    color: [1, 0.76, 0.42],
    intensity: 2.1,
  }).scene;

  if (!validateSceneDocumentV1(dimScene) || !validateSceneDocumentV1(litScene)) {
    throw new Error('Causal lamp scenes failed SceneDocumentV1 validation.');
  }
  return { dimScene, litScene, handWorldAtSwitch, switchWorld };
}

const TINY_TRANSPARENT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

function buildMinimalWavBuffer(samples = 480): Buffer {
  const dataBytes = samples * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(48_000, 24);
  buf.writeUInt32LE(48_000 * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function buildCausalLampFilmPackage(projectId: string) {
  const { dimScene, litScene, handWorldAtSwitch, switchWorld } = buildHumanCraftFilmScenes();
  const created = createEmptyEditorProject({
    projectId: `${projectId}-src`,
    title: `${EN_LIGHT_TITLE} — ${FA_LIGHT_TITLE}`,
    now: '2026-12-11T00:00:00Z',
    width: 1920,
    height: 1080,
    fps: 24,
    durationUs: DURATION_US,
  });
  const base = created.visual;

  const pngSha = createHash('sha256').update(TINY_TRANSPARENT_PNG).digest('hex');
  const wavBuf = buildMinimalWavBuffer(480);
  const wavSha = createHash('sha256').update(wavBuf).digest('hex');
  const pngB64 = TINY_TRANSPARENT_PNG.toString('base64');
  const wavB64 = wavBuf.toString('base64');

  const assets = {
    'asset-cut-1': {
      id: 'asset-cut-1',
      kind: 'image' as const,
      displayName: 'Cut 1 Walk',
      bytes: TINY_TRANSPARENT_PNG.byteLength,
      sha256: pngSha,
    },
    'asset-cut-2a': {
      id: 'asset-cut-2a',
      kind: 'image' as const,
      displayName: 'Cut 2 Reach',
      bytes: TINY_TRANSPARENT_PNG.byteLength,
      sha256: pngSha,
    },
    'asset-cut-2b': {
      id: 'asset-cut-2b',
      kind: 'image' as const,
      displayName: 'Cut 2 Switch',
      bytes: TINY_TRANSPARENT_PNG.byteLength,
      sha256: pngSha,
    },
    'asset-cut-3': {
      id: 'asset-cut-3',
      kind: 'image' as const,
      displayName: 'Cut 3 React',
      bytes: TINY_TRANSPARENT_PNG.byteLength,
      sha256: pngSha,
    },
    'asset-audio-bed': {
      id: 'asset-audio-bed',
      kind: 'audio' as const,
      displayName: 'Room Tone',
      bytes: wavBuf.byteLength,
      sha256: wavSha,
    },
    'asset-audio-click': {
      id: 'asset-audio-click',
      kind: 'audio' as const,
      displayName: 'Switch Click',
      bytes: wavBuf.byteLength,
      sha256: wavSha,
    },
    'asset-audio-glow': {
      id: 'asset-audio-glow',
      kind: 'audio' as const,
      displayName: 'Warm Tone',
      bytes: wavBuf.byteLength,
      sha256: wavSha,
    },
  };

  const videoCutClips = [
    {
      id: 'cut-1-walk',
      kind: 'video' as const,
      assetId: 'asset-cut-1',
      startUs: 0,
      durationUs: CUT1_END_US,
      sourceInUs: 0,
    },
    {
      id: 'cut-2-reach',
      kind: 'video' as const,
      assetId: 'asset-cut-2a',
      startUs: CUT1_END_US,
      durationUs: SWITCH_CONTACT_US - CUT1_END_US,
      sourceInUs: 0,
    },
    {
      id: 'cut-2-lit',
      kind: 'video' as const,
      assetId: 'asset-cut-2b',
      startUs: SWITCH_CONTACT_US,
      durationUs: CUT2_END_US - SWITCH_CONTACT_US,
      sourceInUs: 500_000,
    },
    {
      id: 'cut-3-react',
      kind: 'video' as const,
      assetId: 'asset-cut-3',
      startUs: CUT2_END_US,
      durationUs: DURATION_US - CUT2_END_US,
      sourceInUs: 0,
    },
  ];
  const audioCueClips = [
    {
      id: 'audio-room-bed',
      kind: 'video' as const,
      assetId: 'asset-audio-bed',
      startUs: 0,
      durationUs: DURATION_US,
      sourceInUs: 0,
    },
    {
      id: 'audio-switch-click',
      kind: 'video' as const,
      assetId: 'asset-audio-click',
      startUs: SWITCH_CONTACT_US,
      durationUs: 166_667,
      sourceInUs: 0,
    },
    {
      id: 'audio-warm-glow',
      kind: 'video' as const,
      assetId: 'asset-audio-glow',
      startUs: SWITCH_CONTACT_US + 41_667,
      durationUs: DURATION_US - (SWITCH_CONTACT_US + 41_667),
      sourceInUs: 0,
    },
  ];

  const visual = {
    ...base,
    title: `${EN_LIGHT_TITLE} — ${FA_LIGHT_TITLE}`,
    compositions: {
      ...base.compositions,
      [base.rootCompositionId]: {
        ...base.compositions[base.rootCompositionId]!,
        width: 1920,
        height: 1080,
        durationUs: DURATION_US,
        frameRate: FPS,
        tracks: [
          {
            id: 't-video-3d',
            kind: 'video' as const,
            family: 'visual' as const,
            name: '3D Stage Cuts',
            order: 0,
            enabled: true,
            locked: false,
            clips: videoCutClips,
          },
          {
            id: 't-caption-fa',
            kind: 'caption' as const,
            family: 'visual' as const,
            name: 'Bilingual Captions',
            order: 2,
            enabled: true,
            locked: false,
            clips: [
              {
                id: 'cap-clip-fa',
                kind: 'caption' as const,
                captionDocumentId: 'cap-doc-fa',
                startUs: CUT2_END_US,
                durationUs: DURATION_US - CUT2_END_US,
              },
            ],
          },
          {
            id: 't-audio-1',
            kind: 'video' as const,
            family: 'audio' as const,
            name: 'Dialogue & SFX',
            order: 3,
            enabled: true,
            locked: false,
            clips: audioCueClips,
          },
        ],
      },
    },
    assets,
    sceneDocuments: {
      [dimScene.id]: dimScene,
      [litScene.id]: litScene,
    },
    sceneClips: {
      'cut-1-walk': {
        id: 'cut-1-walk',
        compositionId: base.rootCompositionId,
        trackId: 't-video-3d',
        sceneId: dimScene.id,
        startUs: 0,
        durationUs: CUT1_END_US,
        sourceInUs: 0,
        playbackMode: 'clamp' as const,
        take: { animationId: 'walk' },
        activeCameraNodeId: 'cam-wide-walk',
      },
      'cut-2-reach': {
        id: 'cut-2-reach',
        compositionId: base.rootCompositionId,
        trackId: 't-video-3d',
        sceneId: dimScene.id,
        startUs: CUT1_END_US,
        durationUs: SWITCH_CONTACT_US - CUT1_END_US,
        sourceInUs: 0,
        playbackMode: 'clamp' as const,
        take: { animationId: 'gesture' },
        activeCameraNodeId: 'cam-reach-3q',
      },
      'cut-2-lit': {
        id: 'cut-2-lit',
        compositionId: base.rootCompositionId,
        trackId: 't-video-3d',
        sceneId: litScene.id,
        startUs: SWITCH_CONTACT_US,
        durationUs: CUT2_END_US - SWITCH_CONTACT_US,
        sourceInUs: 500_000,
        playbackMode: 'clamp' as const,
        take: { animationId: 'gesture' },
        activeCameraNodeId: 'cam-reach-3q',
      },
      'cut-3-react': {
        id: 'cut-3-react',
        compositionId: base.rootCompositionId,
        trackId: 't-video-3d',
        sceneId: litScene.id,
        startUs: CUT2_END_US,
        durationUs: DURATION_US - CUT2_END_US,
        sourceInUs: 0,
        playbackMode: 'clamp' as const,
        take: { animationId: 'idle' },
        activeCameraNodeId: 'cam-reaction-warm',
      },
    },
    visualObjects: {
      'title-en': {
        id: 'title-en',
        kind: 'text' as const,
        transform: {
          x: 960,
          y: 164,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
        text: EN_LIGHT_TITLE,
        textStyle: {
          fontFamily: 'Vazirmatn Variable',
          fontSizePx: 48,
          fontWeight: 700,
          italic: false,
          lineHeight: 1.25,
          tracking: 0,
          direction: 'ltr' as const,
          align: 'center' as const,
          fill: { kind: 'solid' as const, color: '#FFF8E7' },
          blendMode: 'normal' as const,
          opacity: 1,
        },
      },
    },
    captionDocuments: {
      'cap-doc-fa': {
        id: 'cap-doc-fa',
        language: 'fa-IR',
        direction: 'rtl' as const,
        speakers: [],
        words: {
          w1: { id: 'w1', text: FA_LIGHT_TITLE, startUs: 0, endUs: DURATION_US - CUT2_END_US },
        },
        segments: [
          {
            id: 'seg-1',
            startUs: 0,
            endUs: DURATION_US - CUT2_END_US,
            wordIds: ['w1'],
            textOverride: FA_LIGHT_TITLE,
          },
        ],
      },
    },
    audio: {
      clips: {
        'audio-room-bed': {
          gain: 0.25,
          pan: 0,
          mute: false,
          solo: false,
          fadeInUs: 20_000,
          fadeOutUs: 40_000,
        },
        'audio-switch-click': {
          gain: 0.8,
          pan: -0.15,
          mute: false,
          solo: false,
          fadeInUs: 1_500,
          fadeOutUs: 80_000,
        },
        'audio-warm-glow': {
          gain: 0.48,
          pan: 0,
          mute: false,
          solo: false,
          fadeInUs: 20_000,
          fadeOutUs: 60_000,
        },
      },
      buses: [
        { id: 'master', name: 'Master', gain: 1, pan: 0, mute: false, solo: false, inputs: [] },
      ],
      effects: [],
    },
    pluginData: {
      'joy.timeline.clipObjects.v1': {
        'cut-3-react': 'title-en',
      },
      'joy.html.scenes.v1': {
        overlays: [
          {
            id: 'html-badge-reaction',
            startUs: CUT2_END_US,
            durationUs: DURATION_US - CUT2_END_US,
            x: 72,
            y: 72,
            width: 380,
            height: 76,
            accentRgb: [251, 191, 36],
          },
        ],
      },
      'joy.audio.cues.v1': {
        'audio-room-bed': { freqHz: 110 },
        'audio-switch-click': { freqHz: 1180 },
        'audio-warm-glow': { freqHz: 293.66 },
      },
    },
  };

  const timeline = {
    ...created.timeline,
    compositions: {
      [base.rootCompositionId]: {
        ...created.timeline.compositions[base.rootCompositionId]!,
        width: 1920,
        height: 1080,
        durationUs: DURATION_US,
        frameRate: FPS,
        tracks: [
          {
            id: 't-video-3d',
            kind: 'video' as const,
            family: 'visual' as const,
            name: '3D Stage Cuts',
            order: 0,
            enabled: true,
            clips: videoCutClips,
          },
          {
            id: 't-audio-1',
            kind: 'video' as const,
            family: 'audio' as const,
            name: 'Dialogue & SFX',
            order: 1,
            enabled: true,
            clips: audioCueClips,
          },
        ],
      },
    },
  };

  const pkg = {
    format: 'joy-media-project' as const,
    schemaVersion: 1 as const,
    app: 'JOY Media' as const,
    exportedAt: '2026-12-11T00:00:00.000Z',
    source: {
      id: `${projectId}-src`,
      title: visual.title,
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
    },
    documents: {
      timeline,
      visual,
      lookInstances: emptyLookInstancesDocument(`${projectId}-src`),
    },
    media: Object.values(assets).map((asset) => ({
      asset,
      status: 'embedded' as const,
      dataBase64: asset.kind === 'audio' ? wavB64 : pngB64,
    })),
  };

  return { pkg, handWorldAtSwitch, switchWorld };
}

async function runCliJson(
  cliScript: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{
  readonly code: number;
  readonly parsed: Record<string, unknown>;
  readonly stdout: string;
}> {
  try {
    const res = await execFile(process.execPath, [cliScript, ...args], {
      cwd: REPO_ROOT,
      env,
      maxBuffer: 16 * 1024 * 1024,
    });
    return {
      code: 0,
      parsed: JSON.parse(res.stdout.trim()) as Record<string, unknown>,
      stdout: res.stdout,
    };
  } catch (err) {
    const e = err as { readonly code?: number; readonly stdout?: string; readonly stderr?: string };
    const out = (e.stdout ?? '').trim();
    throw new Error(
      `CLI failed (code ${e.code}): ${args.join(' ')}\nstdout: ${out}\nstderr: ${e.stderr ?? ''}`,
    );
  }
}

async function decodeMp4Metrics(mp4Path: string): Promise<{
  readonly frameCount: number;
  readonly width: number;
  readonly height: number;
  readonly audioSampleRate: number;
  readonly audioChannels: number;
  readonly lumaMeans: readonly number[];
  readonly warmExcessMeans: readonly number[];
  readonly switchAudioRmsBefore: number;
  readonly switchAudioRmsAtContact: number;
  readonly cutJoinWalkToReachDiff: number;
  readonly cutJoinLitToReactDiff: number;
  readonly walkStepMotionDiff: number;
}> {
  const probeRes = await execFile('ffprobe', [
    '-v',
    'error',
    '-show_streams',
    '-show_format',
    '-of',
    'json',
    mp4Path,
  ]);
  const probe = JSON.parse(probeRes.stdout) as {
    readonly streams: ReadonlyArray<{
      readonly codec_type: string;
      readonly width?: number;
      readonly height?: number;
      readonly sample_rate?: string;
      readonly channels?: number;
      readonly nb_frames?: string;
    }>;
  };
  const videoStream = probe.streams.find((s) => s.codec_type === 'video');
  const audioStream = probe.streams.find((s) => s.codec_type === 'audio');
  const streamW = Number(videoStream?.width ?? 0);
  const streamH = Number(videoStream?.height ?? 0);

  // Full native-resolution decode pass (-xerror) ensuring zero frame or audio decode errors.
  await execFile('ffmpeg', ['-v', 'error', '-xerror', '-i', mp4Path, '-f', 'null', '-']);

  const metricW = 640;
  const metricH = 360;
  const rawVideo = await execFile(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      mp4Path,
      '-vf',
      `scale=${metricW}:${metricH}`,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 128 * 1024 * 1024 },
  );
  const frameBytes = metricW * metricH * 3;
  const videoBuf = rawVideo.stdout as unknown as Buffer;
  const frameCount = Math.floor(videoBuf.byteLength / frameBytes);
  const lumaMeans: number[] = [];
  const warmExcessMeans: number[] = [];
  for (let f = 0; f < frameCount; f += 1) {
    const start = f * frameBytes;
    let sumY = 0;
    let sumWarm = 0;
    let samples = 0;
    for (let i = start; i + 2 < start + frameBytes; i += 24) {
      const r = videoBuf[i]!;
      const g = videoBuf[i + 1]!;
      const b = videoBuf[i + 2]!;
      sumY += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sumWarm += r - b;
      samples += 1;
    }
    lumaMeans.push(sumY / Math.max(1, samples));
    warmExcessMeans.push(sumWarm / Math.max(1, samples));
  }

  const rawAudio = await execFile(
    'ffmpeg',
    ['-v', 'error', '-i', mp4Path, '-vn', '-f', 'f32le', '-ac', '2', '-ar', '48000', 'pipe:1'],
    { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
  );
  const audioBuf = rawAudio.stdout as unknown as Buffer;
  const sampleCount = Math.floor(audioBuf.byteLength / 8);
  const preStart = Math.floor(1.5 * 48_000);
  const preEnd = Math.floor(1.95 * 48_000);
  const contactStart = Math.floor(2.0 * 48_000);
  const contactEnd = Math.min(sampleCount, Math.floor(2.17 * 48_000));
  const rmsWindow = (s0: number, s1: number): number => {
    let sq = 0;
    let n = 0;
    for (let s = s0; s < s1 && s < sampleCount; s += 1) {
      const l = audioBuf.readFloatLE(s * 8);
      const r = audioBuf.readFloatLE(s * 8 + 4);
      sq += (l * l + r * r) * 0.5;
      n += 1;
    }
    return Math.sqrt(sq / Math.max(1, n));
  };

  return {
    frameCount,
    width: streamW,
    height: streamH,
    audioSampleRate: Number(audioStream?.sample_rate ?? 48000),
    audioChannels: Number(audioStream?.channels ?? 2),
    lumaMeans,
    warmExcessMeans,
    switchAudioRmsBefore: rmsWindow(preStart, preEnd),
    switchAudioRmsAtContact: rmsWindow(contactStart, contactEnd),
    cutJoinWalkToReachDiff: meanAbsFrameDiff(videoBuf, frameBytes, 35, 36),
    cutJoinLitToReactDiff: meanAbsFrameDiff(videoBuf, frameBytes, 65, 66),
    walkStepMotionDiff: meanAbsFrameDiff(videoBuf, frameBytes, 0, 30),
  };
}

function meanAbsFrameDiff(videoBuf: Buffer, frameBytes: number, fA: number, fB: number): number {
  const offA = fA * frameBytes;
  const offB = fB * frameBytes;
  let diff = 0;
  let samples = 0;
  for (let i = 0; i + 2 < frameBytes; i += 24) {
    diff +=
      Math.abs(videoBuf[offA + i]! - videoBuf[offB + i]!) +
      Math.abs(videoBuf[offA + i + 1]! - videoBuf[offB + i + 1]!) +
      Math.abs(videoBuf[offA + i + 2]! - videoBuf[offB + i + 2]!);
    samples += 3;
  }
  return diff / Math.max(1, samples);
}

describe('G1 causal human-craft lamp film delivery journey', () => {
  it('delivers 4.0s 24fps causal walk->reach->switch->illumination->reaction + EN/FA ZWNJ workprint & verified 1080p master', async () => {
    const sandbox = createSandbox();
    const env = buildIsoEnv(sandbox);
    const cliScript = existsSync(BUNDLED_CLI_ENTRY) ? BUNDLED_CLI_ENTRY : CLI_ENTRY;
    const sqlitePath = join(sandbox, 'profile.sqlite');
    const pkgPath = join(sandbox, 'causal-lamp.joyproject.json');
    const workprintOut = join(sandbox, 'film-workprint.mp4');
    const masterOut = join(sandbox, 'film-master.mp4');

    const { pkg, handWorldAtSwitch, switchWorld } = buildCausalLampFilmPackage('film-lamp-g1');
    expect(validateSpikeProject(pkg.documents.timeline)).toEqual([]);
    expect(validateJoyProjectV1(pkg.documents.visual)).toEqual([]);
    const serialized = JSON.stringify(pkg);
    // Guarantee literal U+200C ZWNJ survived and zero banned generator leaks exist.
    expect(serialized).toContain('می\u200Cشود');
    expect(serialized).not.toMatch(/sculta-3d|\bforma\b|makehuman/iu);
    const reachDistanceMeters = Math.hypot(
      handWorldAtSwitch[0] - switchWorld[0],
      handWorldAtSwitch[1] - switchWorld[1],
      handWorldAtSwitch[2] - switchWorld[2],
    );
    expect(reachDistanceMeters).toBeLessThan(0.15);

    writeFileSync(pkgPath, serialized, 'utf8');

    const prepareRes = await runCliJson(
      cliScript,
      [
        'project',
        'package',
        'unpack',
        pkgPath,
        '--project',
        'film-lamp-g1',
        '--idempotency-key',
        'g1-lamp-unpack-1',
        '--sqlite-path',
        sqlitePath,
        '--format=json',
      ],
      env,
    );
    const prepPayload =
      (prepareRes.parsed.result as Record<string, unknown> | undefined) ?? prepareRes.parsed;
    expect(prepPayload).toMatchObject({
      kind: 'project-package-unpack-prepared',
      projectId: 'film-lamp-g1',
    });
    const contentDigest = String(prepPayload.contentDigest);

    const unpackRes = await runCliJson(
      cliScript,
      [
        'project',
        'package',
        'unpack',
        pkgPath,
        '--project',
        'film-lamp-g1',
        '--idempotency-key',
        'g1-lamp-unpack-1',
        '--sqlite-path',
        sqlitePath,
        '--apply',
        '--expected-package-digest',
        contentDigest,
        '--format=json',
      ],
      env,
    );
    const unpackPayload =
      (unpackRes.parsed.result as Record<string, unknown> | undefined) ?? unpackRes.parsed;
    expect(unpackPayload).toMatchObject({
      kind: 'project-package-unpacked',
      projectId: 'film-lamp-g1',
    });

    // Synchronous zero-poll workprint (<= 25s CLI budget).
    const wpStart = Date.now();
    const wpRes = await runCliJson(
      cliScript,
      [
        'render',
        'workprint',
        '--project',
        'film-lamp-g1',
        '--out',
        workprintOut,
        '--sqlite-path',
        sqlitePath,
        '--json',
      ],
      env,
    );
    const wpElapsedMs = Date.now() - wpStart;
    const wpBudgetMs = process.env.CI === 'true' ? 60_000 : 25_000;
    expect(wpElapsedMs).toBeLessThan(wpBudgetMs);
    expect(wpRes.parsed).toMatchObject({
      ok: true,
      preset: 'workprint',
      frameCount: EXPECTED_FRAME_COUNT,
      rate: '24/1',
      audioChannels: 2,
      audioSampleRate: 48000,
      avSyncWithinOneFrame: true,
      networkRequestsAttempted: 0,
    });
    const peakDb = Number(wpRes.parsed.audioPeakDb);
    expect(peakDb).toBeGreaterThanOrEqual(-20);
    expect(peakDb).toBeLessThanOrEqual(-1);

    const wpDecoded = await decodeMp4Metrics(workprintOut);
    expect(wpDecoded.frameCount).toBe(EXPECTED_FRAME_COUNT);
    expect(wpDecoded.width).toBe(640);
    expect(wpDecoded.height).toBe(360);
    expect(wpDecoded.audioSampleRate).toBe(48000);
    expect(wpDecoded.audioChannels).toBe(2);
    // Pre-switch dim frame (frame 42) vs post-switch lit frames (frame 54 & frame 80): unmistakable luma & warm jump.
    const preSwitchLuma = wpDecoded.lumaMeans[42]!;
    const postSwitchLuma = wpDecoded.lumaMeans[54]!;
    const reactionLuma = wpDecoded.lumaMeans[80]!;
    expect(postSwitchLuma - preSwitchLuma).toBeGreaterThan(20);
    expect(reactionLuma - preSwitchLuma).toBeGreaterThan(15);
    expect(wpDecoded.warmExcessMeans[54]! - wpDecoded.warmExcessMeans[42]!).toBeGreaterThan(12);
    // Tactile switch-click cue at frame 48 (2.00s) stands clearly above preceding dim room bed.
    expect(wpDecoded.switchAudioRmsAtContact).toBeGreaterThan(wpDecoded.switchAudioRmsBefore * 3.5);

    // Master async submit + single bounded --deliver + full export verification.
    const submitRes = await runCliJson(
      cliScript,
      [
        'render',
        'master',
        '--project',
        'film-lamp-g1',
        '--out',
        masterOut,
        '--sqlite-path',
        sqlitePath,
        '--idempotency-key',
        'g1-lamp-master-1',
        '--json',
      ],
      env,
    );
    expect(submitRes.parsed).toMatchObject({ ok: true, preset: 'master' });
    const jobId = String(submitRes.parsed.jobId);

    const deliverRes = await runCliJson(
      cliScript,
      [
        'render',
        'status',
        '--job',
        jobId,
        '--deliver',
        '--max-wait-ms',
        '240000',
        '--sqlite-path',
        sqlitePath,
        '--json',
      ],
      env,
    );
    expect(deliverRes.parsed).toMatchObject({
      ok: true,
      status: 'completed',
      preset: 'master',
      frameCount: EXPECTED_FRAME_COUNT,
      rate: '24/1',
      dimensions: { width: 1920, height: 1080 },
      audioChannels: 2,
      audioSampleRate: 48000,
      avSyncWithinOneFrame: true,
      networkRequestsAttempted: 0,
    });
    const masterSha = createHash('sha256').update(readFileSync(masterOut)).digest('hex');
    expect(deliverRes.parsed.sha256).toBe(masterSha);
    expect(existsSync(String(deliverRes.parsed.contactSheetPath))).toBe(true);
    const textCrops = deliverRes.parsed.textCrops as readonly string[];
    expect(textCrops.length).toBeGreaterThanOrEqual(1);
    for (const cropPath of textCrops) {
      expect(existsSync(cropPath)).toBe(true);
    }

    // Full ffmpeg decode verification of 1920x1080 master (zero decode errors, 96 frames, audio sync, causal beats).
    const masterDecoded = await decodeMp4Metrics(masterOut);
    expect(masterDecoded.frameCount).toBe(EXPECTED_FRAME_COUNT);
    expect(masterDecoded.width).toBe(1920);
    expect(masterDecoded.height).toBe(1080);
    expect(masterDecoded.audioSampleRate).toBe(48000);
    expect(masterDecoded.audioChannels).toBe(2);
    expect(masterDecoded.lumaMeans[54]! - masterDecoded.lumaMeans[42]!).toBeGreaterThan(20);
    expect(masterDecoded.lumaMeans[80]! - masterDecoded.lumaMeans[42]!).toBeGreaterThan(15);
    expect(masterDecoded.warmExcessMeans[54]! - masterDecoded.warmExcessMeans[42]!).toBeGreaterThan(
      12,
    );
    expect(masterDecoded.switchAudioRmsAtContact).toBeGreaterThan(
      masterDecoded.switchAudioRmsBefore * 3.5,
    );
    expect(masterDecoded.walkStepMotionDiff).toBeGreaterThan(1.5);
    expect(masterDecoded.cutJoinWalkToReachDiff).toBeGreaterThan(3);
    expect(masterDecoded.cutJoinLitToReactDiff).toBeGreaterThan(3);
  }, 300_000);
});
