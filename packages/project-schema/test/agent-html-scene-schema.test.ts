import { describe, expect, it } from 'vitest';
import type { SpikeProject } from '../src/model.js';
import { migrateV0ToV1, migrateV1ToV2, migrateV2ToV3 } from '../src/migration.js';
import { rational } from '../src/time.js';
import type { AgentHtmlSceneRecordV1, HtmlSceneDomOverrideV1, VisualObjectV1 } from '../src/v1.js';
import {
  LATEST_PROJECT_SCHEMA_VERSION,
  validateAgentHtmlScenes,
  validateJoyProjectV3,
  type JoyProjectV3,
} from '../src/v3.js';

const BASE_SPIKE: SpikeProject = {
  schemaVersion: 0,
  id: 'agent-html-scene-schema-test',
  rootCompositionId: 'comp-root',
  compositions: {
    'comp-root': {
      id: 'comp-root',
      name: 'Main',
      width: 1920,
      height: 1080,
      frameRate: rational(30, 1),
      durationUs: 10_000_000,
      tracks: [{ id: 'v1', kind: 'video', order: 0, enabled: true, clips: [] }],
    },
  },
};

function makeV3Project(): JoyProjectV3 {
  const v1 = migrateV0ToV1(BASE_SPIKE).project;
  const v2 = migrateV1ToV2(v1).project;
  return migrateV2ToV3(v2).project;
}

const SAMPLE_SCENE: AgentHtmlSceneRecordV1 = {
  id: 'scene-hero-rtl',
  title: 'Persian Kinetic Lower Third',
  runtime: 'openfilm-0.1',
  entryPath: 'index.html',
  inlineFiles: {
    'index.html': '<!doctype html><html><body><h1 class="hero-title">سلام دنیا</h1></body></html>',
    'styles/theme.css': '.hero-title { color: #ffd568; }',
  },
  width: 1920,
  height: 1080,
  fps: 30,
  durationUs: 5_000_000,
  transparentBackground: true,
  contentRevision: 1,
  updatedAtIso: '2026-12-18T00:00:00.000Z',
};

const SAMPLE_OVERRIDES: readonly HtmlSceneDomOverrideV1[] = [
  {
    at: '.hero-title',
    n: 0,
    translatePx: [24, -12],
    scale: [1.1, 1.1],
    rotateDeg: -2.5,
    style: { color: '#ffffff', fontWeight: '700' },
    text: 'سلام جوی مدیا',
    runs: [{ from: 0, to: 4, style: { color: '#ffd568' } }],
    hidden: false,
    locked: true,
  },
];

describe('JoyProjectV3 additive openfilm-0.1 HTML scene schema', () => {
  it('keeps LATEST_PROJECT_SCHEMA_VERSION at 3 and remains 100% backward-compatible with existing v3 projects', () => {
    expect(LATEST_PROJECT_SCHEMA_VERSION).toBe(3);
    const legacyV3 = makeV3Project();
    expect('agentHtmlScenes' in legacyV3).toBe(false);
    expect(validateJoyProjectV3(legacyV3)).toEqual([]);
  });

  it('validates v3 projects carrying agentHtmlScenes and VisualObjectV1 agentSceneId + domOverrides', () => {
    const htmlVisualObject: VisualObjectV1 = {
      id: 'vo-agent-scene-1',
      kind: 'html-scene',
      agentSceneId: SAMPLE_SCENE.id,
      domOverrides: SAMPLE_OVERRIDES,
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    };
    const project: JoyProjectV3 = {
      ...makeV3Project(),
      visualObjects: {
        [htmlVisualObject.id]: htmlVisualObject,
      },
      agentHtmlScenes: {
        [SAMPLE_SCENE.id]: SAMPLE_SCENE,
      },
    };
    expect(validateJoyProjectV3(project)).toEqual([]);

    const roundTripped = JSON.parse(JSON.stringify(project)) as JoyProjectV3;
    expect(validateJoyProjectV3(roundTripped)).toEqual([]);
    expect(roundTripped.agentHtmlScenes?.[SAMPLE_SCENE.id]?.runtime).toBe('openfilm-0.1');
    expect(roundTripped.visualObjects[htmlVisualObject.id]?.domOverrides?.[0]?.text).toBe(
      'سلام جوی مدیا',
    );
  });

  it('still accepts legacy html-scene visual objects that specify scenePackageId only', () => {
    const project: JoyProjectV3 = {
      ...makeV3Project(),
      visualObjects: {
        'vo-legacy': {
          id: 'vo-legacy',
          kind: 'html-scene',
          scenePackageId: 'joy.firstparty.lower-third',
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
    };
    expect(validateJoyProjectV3(project)).toEqual([]);
  });

  it('rejects path traversal and malformed agentHtmlScenes records', () => {
    const diagnostics = validateAgentHtmlScenes({
      'scene-bad': {
        ...SAMPLE_SCENE,
        id: 'scene-wrong-id',
        runtime: 'legacy',
        entryPath: '../escape.html',
        inlineFiles: { 'sub\\bad.js': 'alert(1)' },
        fps: 0,
      },
    });
    expect(diagnostics.length).toBeGreaterThanOrEqual(5);
    expect(diagnostics.every((d) => d.code === 'PROJECT_SCHEMA_V3_AGENT_HTML_SCENE')).toBe(true);
  });

  it('rejects malformed domOverrides and non-html-scene objects carrying agentSceneId or domOverrides', () => {
    const project = {
      ...makeV3Project(),
      visualObjects: {
        'vo-shape-bad': {
          id: 'vo-shape-bad',
          kind: 'shape' as const,
          agentSceneId: 'scene-1',
          domOverrides: [{ at: '.title' }],
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
        'vo-html-bad-override': {
          id: 'vo-html-bad-override',
          kind: 'html-scene' as const,
          agentSceneId: 'scene-1',
          domOverrides: [
            {
              at: '',
              n: -1,
              translatePx: [1],
              runs: [{ from: 5, to: 2, style: { color: '#fff' } }],
            },
          ],
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
    };
    const diagnostics = validateJoyProjectV3(project);
    const codes = diagnostics.map((d) => d.code);
    expect(codes).toContain('PROJECT_SCHEMA_V1_HTML_SCENE');
    expect(codes).toContain('PROJECT_SCHEMA_V1_HTML_SCENE_OVERRIDE');
  });
});
