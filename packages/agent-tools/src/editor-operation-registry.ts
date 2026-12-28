import {
  assertJoyEditorOperationDefinitions,
  canAdvertiseOperation,
  type CoverageStatus,
  type JoyEditorOperationDefinition,
  type JoyEditorOperationDomain,
  type JoyEditorOperationModelInputSchema,
  type JoyEditorOperationSurface,
  type JoyMcpOperationDefinition,
  type OperationAccess,
} from './editor-operation-definition.js';
import {
  JOY_CODE_PLAN_LIMITS,
  type JoyCodeOperationKind,
  type JoyMcpOnlyOperationKind,
  type JoyMcpOperationKind,
} from './joy-code-plan.js';
import type { JsonSchema } from './types.js';

/**
 * Shared semantic inventory for model tools, skills and UI capability checks.
 * Domain compilers remain in their owning packages; this file deliberately
 * describes the authority boundary but never grants mutation authority.
 */
export { canAdvertiseOperation };
export type {
  CoverageStatus,
  JoyEditorOperationDefinition,
  JoyEditorOperationDomain,
  JoyEditorOperationModelInputSchema,
  JoyEditorOperationPolicy,
  JoyEditorOperationPreview,
  JoyEditorOperationSurface,
  JoyMcpOperationDefinition,
  OperationAccess,
  OperationEvidence,
} from './editor-operation-definition.js';

/** @deprecated Use OperationAccess. */
export type JoyEditorOperationAccess = OperationAccess;
/** @deprecated Use CoverageStatus. */
export type JoyEditorOperationStatus = CoverageStatus;

type DefinitionSeed<K extends JoyMcpOperationKind = JoyCodeOperationKind> = readonly [
  K,
  JoyEditorOperationDomain,
  JoyEditorOperationSurface,
  string,
  readonly string[],
  readonly string[],
];

const OPERATION_EVIDENCE: Readonly<
  Record<JoyCodeOperationKind, JoyEditorOperationDefinition['evidence']>
> = {
  'timeline.trimClip': {
    id: 'joy-code.timeline-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-timeline-compiler.ts',
    tests: ['apps/editor-web/src/joy-code-timeline-compiler.test.ts'],
  },
  'timeline.splitClip': {
    id: 'joy-code.timeline-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-timeline-compiler.ts',
    tests: ['apps/editor-web/src/joy-code-timeline-compiler.test.ts'],
  },
  'timeline.moveClip': {
    id: 'joy-code.timeline-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-timeline-compiler.ts',
    tests: ['apps/editor-web/src/joy-code-timeline-compiler.test.ts'],
  },
  'timeline.removeClip': {
    id: 'joy-code.timeline-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-timeline-compiler.ts',
    tests: ['apps/editor-web/src/joy-code-timeline-compiler.test.ts'],
  },
  'timeline.insertExistingAsset': {
    id: 'joy-code.timeline-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-timeline-compiler.ts',
    tests: ['apps/editor-web/src/joy-code-timeline-compiler.test.ts'],
  },
  'text.insertTemplate': {
    id: 'joy-code.text-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-text-operations.ts',
    tests: ['apps/editor-web/src/joy-code-text-operations.test.ts'],
  },
  'text.setContent': {
    id: 'joy-code.text-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-text-operations.ts',
    tests: ['apps/editor-web/src/joy-code-text-operations.test.ts'],
  },
  'text.setTemplate': {
    id: 'joy-code.text-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-text-operations.ts',
    tests: ['apps/editor-web/src/joy-code-text-operations.test.ts'],
  },
  'motion.setKeyframe': {
    id: 'joy-code.motion-compound-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-compound-compiler.ts',
    tests: ['apps/editor-web/src/joy-code-compound-compiler.test.ts'],
  },
  'motion.removeKeyframe': {
    id: 'joy-code.motion-compound-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-compound-compiler.ts',
    tests: ['apps/editor-web/src/joy-code-compound-compiler.test.ts'],
  },
  'caption.setSegmentText': {
    id: 'joy-code.caption-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-caption-operations.ts',
    tests: ['apps/editor-web/src/joy-code-caption-operations.test.ts'],
  },
  'caption.setSegmentTiming': {
    id: 'joy-code.caption-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-caption-operations.ts',
    tests: ['apps/editor-web/src/joy-code-caption-operations.test.ts'],
  },
  'caption.setTemplate': {
    id: 'joy-code.caption-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-caption-operations.ts',
    tests: ['apps/editor-web/src/joy-code-caption-operations.test.ts'],
  },
  'caption.setBurnIn': {
    id: 'joy-code.caption-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-caption-operations.ts',
    tests: ['apps/editor-web/src/joy-code-caption-operations.test.ts'],
  },
  'transition.addAtJunction': {
    id: 'joy-code.transition-compiler',
    status: 'verified',
    source: 'packages/agent-tools/src/joy-code-transition-operations.ts',
    tests: ['apps/editor-web/src/joy-code-transition-operations.test.ts'],
  },
  'transition.remove': {
    id: 'joy-code.transition-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-transition-operations.ts',
    tests: ['apps/editor-web/src/joy-code-transition-operations.test.ts'],
  },
  'scene.importAndPlace': {
    id: 'joy-code.scene-placement-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-compound-compiler.ts',
    tests: ['apps/editor-web/src/joy-code-compound-compiler.test.ts'],
  },
  'scene.placeScene': {
    id: 'joy-code.scene-placement-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-compound-compiler.ts',
    tests: ['apps/editor-web/src/joy-code-compound-compiler.test.ts'],
  },
  'scene.placePreset': {
    id: 'joy-code.scene-placement-compiler',
    status: 'verified',
    source: 'apps/editor-web/src/joy-code-compound-compiler.ts',
    tests: ['apps/editor-web/src/joy-code-compound-compiler.test.ts'],
  },
};

const MCP_ONLY_OPERATION_EVIDENCE: Readonly<
  Record<JoyMcpOnlyOperationKind, JoyEditorOperationDefinition['evidence']>
> = {
  'stock.importAndPlace': {
    id: 'joy-mcp.stock-import-and-place',
    status: 'verified',
    source: 'apps/cli/src/mcp/stdio-mcp-host.ts',
    tests: ['apps/cli/src/mcp-stdio.test.ts'],
  },
  'text.setStyle': {
    id: 'joy-mcp.text-set-style',
    status: 'verified',
    source: 'apps/cli/src/commands/edit-cmd.ts',
    tests: ['apps/cli/src/mcp-stdio.test.ts'],
  },
  'timeline.addTrack': {
    id: 'joy-mcp.timeline-add-track',
    status: 'verified',
    source: 'apps/cli/src/commands/edit-cmd.ts',
    tests: ['apps/cli/src/cli-mcp-v123.test.ts'],
  },
  'visualObject.remove': {
    id: 'joy-mcp.visual-object-remove',
    status: 'verified',
    source: 'apps/cli/src/commands/edit-cmd.ts',
    tests: ['apps/cli/src/cli-mcp-v123.test.ts'],
  },
};

function createOperationInputSchema(
  kind: JoyMcpOperationKind,
  operationProperties: Readonly<Record<string, JsonSchema>>,
  operationRequired: readonly string[],
): JoyEditorOperationModelInputSchema {
  return {
    type: 'object',
    properties: {
      id: { type: 'string' },
      dependsOn: { type: 'array', items: { type: 'string' } },
      kind: { const: kind },
      ...operationProperties,
    },
    required: ['id', 'dependsOn', 'kind', ...operationRequired],
    additionalProperties: false,
  };
}

function createVisualObjectRefSchema(): JsonSchema {
  return {
    type: 'object',
    properties: { kind: { const: 'visual-object' }, ref: { type: 'string' } },
    required: ['kind', 'ref'],
    additionalProperties: false,
  };
}

function createMotionBindingSchema(): JsonSchema {
  return {
    type: 'object',
    properties: {
      ownerKind: { type: 'string' },
      ownerId: { type: 'string' },
      ownerRef: createVisualObjectRefSchema(),
      propertyId: { type: 'string' },
      timeDomain: { type: 'string' },
    },
    required: ['ownerKind', 'propertyId', 'timeDomain'],
    oneOf: [{ required: ['ownerId'] }, { required: ['ownerRef'] }],
    additionalProperties: false,
  };
}

function createSceneCameraSchema(): JsonSchema {
  return {
    oneOf: [
      { const: 'fit' },
      { const: 'imported' },
      { const: 'full-body-three-quarter' },
      { const: 'medium-reaction' },
      {
        type: 'object',
        properties: {
          position: { type: 'array', items: { type: 'number' }, maxItems: 3 },
          target: { type: 'array', items: { type: 'number' }, maxItems: 3 },
          fovDeg: { type: 'number', minimum: 1, maximum: 179 },
        },
        required: ['position', 'target'],
        additionalProperties: false,
      },
    ],
  };
}

function createSceneTakeSchema(): JsonSchema {
  return {
    type: 'object',
    properties: {
      animationId: { type: 'string', minLength: 1, maxLength: 256 },
      loopDurationUs: { type: 'integer', minimum: 1 },
    },
    required: ['animationId'],
    additionalProperties: false,
  };
}

function createSceneCommonProperties(): Readonly<Record<string, JsonSchema>> {
  return {
    compositionId: { type: 'string', minLength: 1, maxLength: 256 },
    targetTrack: { type: 'string', minLength: 1, maxLength: 256 },
    startUs: { type: 'integer', minimum: 0 },
    durationUs: { type: 'integer', minimum: 1 },
    sourceInUs: { type: 'integer', minimum: 0 },
    camera: createSceneCameraSchema(),
    lighting: { enum: ['three-point', 'imported', 'none'] },
    take: createSceneTakeSchema(),
    playbackMode: { enum: ['clamp', 'hold', 'loop'] },
    loopDurationUs: { type: 'integer', minimum: 1 },
    clipId: { type: 'string', minLength: 1, maxLength: 256 },
    newTrackId: { type: 'string', minLength: 1, maxLength: 256 },
    newTrackName: { type: 'string', minLength: 1, maxLength: 256 },
  };
}

function createTextShadowSchema(): JsonSchema {
  return {
    type: 'object',
    properties: {
      color: { type: 'string', minLength: 4, maxLength: 7 },
      offsetX: { type: 'number', minimum: -512, maximum: 512 },
      offsetY: { type: 'number', minimum: -512, maximum: 512 },
      blurPx: { type: 'number', minimum: 0, maximum: 512 },
      opacity: { type: 'number', minimum: 0, maximum: 1 },
    },
    required: ['color', 'offsetX', 'offsetY', 'blurPx', 'opacity'],
    additionalProperties: false,
  };
}

function createTextFillSchema(): JsonSchema {
  return {
    oneOf: [
      {
        type: 'object',
        properties: {
          kind: { const: 'solid' },
          color: { type: 'string', minLength: 4, maxLength: 7 },
        },
        required: ['kind', 'color'],
        additionalProperties: false,
      },
      {
        type: 'object',
        properties: {
          kind: { const: 'linear-gradient' },
          angleDeg: { type: 'number', minimum: -3600, maximum: 3600 },
          stops: {
            type: 'array',
            minItems: 2,
            maxItems: 8,
            items: {
              type: 'object',
              properties: {
                offset: { type: 'number', minimum: 0, maximum: 1 },
                color: { type: 'string', minLength: 4, maxLength: 7 },
              },
              required: ['offset', 'color'],
              additionalProperties: false,
            },
          },
          start: {
            type: 'object',
            properties: {
              x: { type: 'number', minimum: -1, maximum: 2 },
              y: { type: 'number', minimum: -1, maximum: 2 },
            },
            required: ['x', 'y'],
            additionalProperties: false,
          },
          end: {
            type: 'object',
            properties: {
              x: { type: 'number', minimum: -1, maximum: 2 },
              y: { type: 'number', minimum: -1, maximum: 2 },
            },
            required: ['x', 'y'],
            additionalProperties: false,
          },
        },
        required: ['kind', 'angleDeg', 'stops'],
        additionalProperties: false,
      },
    ],
  };
}

function createTextHighlightSpansSchema(): JsonSchema {
  const spanStyleExtras = {
    fontFamily: { type: 'string', minLength: 1, maxLength: 128 },
    italic: { type: 'boolean' },
    fontWeight: { type: 'integer', minimum: 100, maximum: 900 },
    fontSizePx: { type: 'integer', minimum: 8, maximum: 512 },
    fill: { type: 'object', description: 'Same solid or linear-gradient schema as fill.' },
  };
  return {
    type: 'array',
    maxItems: 64,
    items: {
      oneOf: [
        {
          type: 'object',
          properties: {
            word: { type: 'string', minLength: 1, maxLength: 200 },
            color: { type: 'string', minLength: 4, maxLength: 7 },
            ...spanStyleExtras,
          },
          required: ['word', 'color'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: {
            start: { type: 'integer', minimum: 0 },
            end: { type: 'integer', minimum: 1 },
            color: { type: 'string', minLength: 4, maxLength: 7 },
            ...spanStyleExtras,
          },
          required: ['start', 'end', 'color'],
          additionalProperties: false,
        },
      ],
    },
  };
}

function createTextStyleProperties(): Readonly<Record<string, JsonSchema>> {
  return {
    fontFamily: { type: 'string', minLength: 1, maxLength: 128 },
    fontWeight: { type: 'integer', minimum: 100, maximum: 900 },
    fontSizePx: { type: 'integer', minimum: 8, maximum: 512 },
    italic: { type: 'boolean' },
    color: { type: 'string', minLength: 4, maxLength: 7 },
    fill: createTextFillSchema(),
    maxWidthPx: { type: 'number', minimum: 16, maximum: 8192 },
    shadow: createTextShadowSchema(),
    textShadow: { type: 'object', description: 'Alias of shadow.' },
    accentWord: { type: 'string', minLength: 1, maxLength: 200 },
    accentColor: { type: 'string', minLength: 4, maxLength: 7 },
    accentFontFamily: { type: 'string', minLength: 1, maxLength: 128 },
    accentItalic: { type: 'boolean' },
    accentFontWeight: { type: 'integer', minimum: 100, maximum: 900 },
    accentFontSizePx: { type: 'integer', minimum: 8, maximum: 512 },
    accentFill: { type: 'object', description: 'Same solid or linear-gradient schema as fill.' },
    highlightSpans: createTextHighlightSpansSchema(),
    xPx: { type: 'number', minimum: -100000, maximum: 100000 },
    yPx: { type: 'number', minimum: -100000, maximum: 100000 },
    anchorY: { enum: ['center', 'top'] },
  };
}

const OPERATION_INPUT_SCHEMAS = {
  'timeline.trimClip': createOperationInputSchema(
    'timeline.trimClip',
    {
      compositionId: { type: 'string' },
      trackId: { type: 'string' },
      clipId: { type: 'string' },
      newStartUs: { type: 'integer', minimum: 0 },
      newEndUs: { type: 'integer', minimum: 1 },
    },
    ['compositionId', 'trackId', 'clipId', 'newStartUs', 'newEndUs'],
  ),
  'timeline.splitClip': createOperationInputSchema(
    'timeline.splitClip',
    {
      compositionId: { type: 'string' },
      trackId: { type: 'string' },
      clipId: { type: 'string' },
      atUs: { type: 'integer', minimum: 1 },
    },
    ['compositionId', 'trackId', 'clipId', 'atUs'],
  ),
  'timeline.moveClip': createOperationInputSchema(
    'timeline.moveClip',
    {
      compositionId: { type: 'string' },
      sourceTrackId: { type: 'string' },
      targetTrackId: { type: 'string' },
      clipId: { type: 'string' },
      newStartUs: { type: 'integer', minimum: 0 },
    },
    ['compositionId', 'sourceTrackId', 'targetTrackId', 'clipId', 'newStartUs'],
  ),
  'timeline.removeClip': createOperationInputSchema(
    'timeline.removeClip',
    {
      compositionId: { type: 'string' },
      trackId: { type: 'string' },
      clipId: { type: 'string' },
    },
    ['compositionId', 'trackId', 'clipId'],
  ),
  'timeline.insertExistingAsset': createOperationInputSchema(
    'timeline.insertExistingAsset',
    {
      compositionId: { type: 'string' },
      targetTrackId: { type: 'string' },
      assetId: { type: 'string' },
      startUs: { type: 'integer', minimum: 0 },
      durationUs: { type: 'integer', minimum: 1 },
    },
    ['compositionId', 'targetTrackId', 'assetId', 'startUs', 'durationUs'],
  ),
  'text.insertTemplate': createOperationInputSchema(
    'text.insertTemplate',
    {
      templateId: { type: 'string' },
      content: { type: 'string', minLength: 1, maxLength: 500 },
      startUs: { type: 'integer', minimum: 0 },
      durationUs: { type: 'integer', minimum: 1 },
      placementPreset: { enum: ['center', 'top', 'upper', 'bottom', 'lower-third'] },
      outputRef: createVisualObjectRefSchema(),
      ...createTextStyleProperties(),
    },
    ['templateId', 'content', 'startUs', 'durationUs'],
  ),
  'text.setContent': createOperationInputSchema(
    'text.setContent',
    {
      objectId: { type: 'string' },
      content: { type: 'string', minLength: 1, maxLength: 500 },
    },
    ['objectId', 'content'],
  ),
  'text.setTemplate': createOperationInputSchema(
    'text.setTemplate',
    {
      objectId: { type: 'string' },
      templateId: { type: 'string' },
    },
    ['objectId', 'templateId'],
  ),
  'motion.setKeyframe': createOperationInputSchema(
    'motion.setKeyframe',
    {
      binding: createMotionBindingSchema(),
      key: {
        type: 'object',
        properties: {
          kind: { enum: ['scalar', 'angle', 'hue'] },
          timeUs: { type: 'integer', minimum: 0 },
          value: { type: 'number' },
          interpolation: { enum: ['hold', 'linear', 'eased', 'bezier'] },
          bezier: {
            type: 'object',
            properties: {
              x1: { type: 'number' },
              y1: { type: 'number' },
              x2: { type: 'number' },
              y2: { type: 'number' },
            },
            required: ['x1', 'y1', 'x2', 'y2'],
            additionalProperties: false,
          },
        },
        required: ['kind', 'timeUs', 'value', 'interpolation'],
        additionalProperties: false,
      },
    },
    ['binding', 'key'],
  ),
  'motion.removeKeyframe': createOperationInputSchema(
    'motion.removeKeyframe',
    {
      binding: createMotionBindingSchema(),
      timeUs: { type: 'integer', minimum: 0 },
    },
    ['binding', 'timeUs'],
  ),
  'caption.setSegmentText': createOperationInputSchema(
    'caption.setSegmentText',
    {
      captionClipId: { type: 'string' },
      segmentId: { type: 'string' },
      text: { type: 'string', minLength: 1, maxLength: 500 },
    },
    ['captionClipId', 'segmentId', 'text'],
  ),
  'caption.setSegmentTiming': createOperationInputSchema(
    'caption.setSegmentTiming',
    {
      captionClipId: { type: 'string' },
      segmentId: { type: 'string' },
      startUs: { type: 'integer', minimum: 0 },
      endUs: { type: 'integer', minimum: 1 },
    },
    ['captionClipId', 'segmentId', 'startUs', 'endUs'],
  ),
  'caption.setTemplate': createOperationInputSchema(
    'caption.setTemplate',
    {
      captionClipId: { type: 'string' },
      templateId: { type: 'string' },
    },
    ['captionClipId', 'templateId'],
  ),
  'caption.setBurnIn': createOperationInputSchema(
    'caption.setBurnIn',
    { enabled: { type: 'boolean' } },
    ['enabled'],
  ),
  'transition.addAtJunction': createOperationInputSchema(
    'transition.addAtJunction',
    {
      outgoingClipId: { type: 'string' },
      incomingClipId: { type: 'string' },
      transitionId: { type: 'string' },
      durationUs: { type: 'integer', minimum: 1 },
    },
    ['outgoingClipId', 'incomingClipId', 'transitionId', 'durationUs'],
  ),
  'transition.remove': createOperationInputSchema(
    'transition.remove',
    { transitionId: { type: 'string' } },
    ['transitionId'],
  ),
  'scene.importAndPlace': createOperationInputSchema(
    'scene.importAndPlace',
    {
      glbPath: { type: 'string', minLength: 1, maxLength: 4096 },
      scultaSource: { type: 'string', minLength: 1, maxLength: 4096 },
      scultaInlineSource: { type: 'string', minLength: 1, maxLength: 256 * 1024 },
      presetFallback: {
        enum: [
          'default-cube',
          'studio-pedestal',
          'product-stage',
          'wayfinder-beacon',
          'miniature-stage-set',
          'proportioned-human',
          'stylized-character',
        ],
      },
      expectedSha256: { type: 'string', minLength: 64, maxLength: 64 },
      sceneId: { type: 'string', minLength: 1, maxLength: 256 },
      html: { type: 'string', minLength: 1 },
      files: { type: 'object' },
      sceneDir: { type: 'string', minLength: 1, maxLength: 4096 },
      htmlPath: { type: 'string', minLength: 1, maxLength: 4096 },
      filePath: { type: 'string', minLength: 1, maxLength: 4096 },
      path: { type: 'string', minLength: 1, maxLength: 4096 },
      title: { type: 'string', minLength: 1, maxLength: 200 },
      entryPath: { type: 'string', minLength: 1, maxLength: 256 },
      transparentBackground: { type: 'boolean' },
      width: { type: 'integer', minimum: 2, maximum: 7680 },
      height: { type: 'integer', minimum: 2, maximum: 7680 },
      fps: { type: 'number', minimum: 1, maximum: 240 },
      trackId: { type: 'string', minLength: 1, maxLength: 256 },
      ...createSceneCommonProperties(),
    },
    ['targetTrack', 'startUs', 'durationUs'],
  ),
  'scene.placeScene': createOperationInputSchema(
    'scene.placeScene',
    {
      sceneId: { type: 'string', minLength: 1, maxLength: 256 },
      activeCameraNodeId: { type: 'string', minLength: 1, maxLength: 256 },
      ...createSceneCommonProperties(),
    },
    ['sceneId', 'targetTrack', 'startUs', 'durationUs'],
  ),
  'scene.placePreset': createOperationInputSchema(
    'scene.placePreset',
    {
      presetId: {
        enum: [
          'default-cube',
          'studio-pedestal',
          'product-stage',
          'wayfinder-beacon',
          'miniature-stage-set',
          'proportioned-human',
          'stylized-character',
        ],
      },
      sceneId: { type: 'string', minLength: 1, maxLength: 256 },
      ...createSceneCommonProperties(),
    },
    ['presetId', 'targetTrack', 'startUs', 'durationUs'],
  ),
} satisfies Readonly<Record<JoyCodeOperationKind, JoyEditorOperationModelInputSchema>>;

const MCP_ONLY_OPERATION_INPUT_SCHEMAS = {
  'stock.importAndPlace': createOperationInputSchema(
    'stock.importAndPlace',
    {
      stockId: { type: 'string', minLength: 1, maxLength: 256 },
      trackId: { type: 'string', minLength: 1, maxLength: 256 },
      startUs: { type: 'integer', minimum: 0 },
      durationUs: { type: 'integer', minimum: 1 },
    },
    ['stockId'],
  ),
  'text.setStyle': createOperationInputSchema(
    'text.setStyle',
    {
      objectId: { type: 'string', minLength: 1, maxLength: 256 },
      ...createTextStyleProperties(),
    },
    ['objectId'],
  ),
  'timeline.addTrack': createOperationInputSchema(
    'timeline.addTrack',
    {
      family: { enum: ['visual', 'audio'] },
      name: { type: 'string', minLength: 1, maxLength: 128 },
      trackId: { type: 'string', minLength: 1, maxLength: 128 },
      compositionId: { type: 'string', minLength: 1, maxLength: 128 },
    },
    ['family'],
  ),
  'visualObject.remove': createOperationInputSchema(
    'visualObject.remove',
    {
      objectId: { type: 'string', minLength: 1, maxLength: 256 },
    },
    ['objectId'],
  ),
} satisfies Readonly<Record<JoyMcpOnlyOperationKind, JoyEditorOperationModelInputSchema>>;

const seeds = [
  [
    'timeline.trimClip',
    'timeline',
    'timeline',
    'Trim an existing clip.',
    ['compositionId', 'trackId', 'clipId', 'newStartUs', 'newEndUs'],
    [],
  ],
  [
    'timeline.splitClip',
    'timeline',
    'timeline',
    'Split an existing clip.',
    ['compositionId', 'trackId', 'clipId', 'atUs'],
    [],
  ],
  [
    'timeline.moveClip',
    'timeline',
    'timeline',
    'Move a clip between tracks or times.',
    ['compositionId', 'sourceTrackId', 'targetTrackId', 'clipId', 'newStartUs'],
    [],
  ],
  [
    'timeline.removeClip',
    'timeline',
    'timeline',
    'Remove an existing clip safely.',
    ['compositionId', 'trackId', 'clipId'],
    [],
  ],
  [
    'timeline.insertExistingAsset',
    'assets',
    'timeline',
    'Place a registered asset on a compatible track.',
    ['compositionId', 'targetTrackId', 'assetId', 'startUs', 'durationUs'],
    [],
  ],
  [
    'text.insertTemplate',
    'text',
    'inspector',
    'Create a text object from an allowlisted template.',
    ['templateId', 'content', 'startUs', 'durationUs'],
    ['visual-object'],
  ],
  [
    'text.setContent',
    'text',
    'inspector',
    'Replace existing text content.',
    ['objectId', 'content'],
    ['objectId'],
  ],
  [
    'text.setTemplate',
    'text',
    'inspector',
    'Apply an allowlisted text template.',
    ['objectId', 'templateId'],
    ['objectId'],
  ],
  [
    'motion.setKeyframe',
    'motion',
    'motion',
    'Add or replace a typed property keyframe.',
    ['binding', 'key'],
    ['binding.ownerId', 'binding.propertyId'],
  ],
  [
    'motion.removeKeyframe',
    'motion',
    'motion',
    'Remove a typed property keyframe.',
    ['binding', 'timeUs'],
    ['binding.ownerId', 'binding.propertyId'],
  ],
  [
    'caption.setSegmentText',
    'captions',
    'captions',
    'Replace one caption segment.',
    ['captionClipId', 'segmentId', 'text'],
    ['captionClipId', 'segmentId'],
  ],
  [
    'caption.setSegmentTiming',
    'captions',
    'captions',
    'Set one caption segment range.',
    ['captionClipId', 'segmentId', 'startUs', 'endUs'],
    ['captionClipId', 'segmentId'],
  ],
  [
    'caption.setTemplate',
    'captions',
    'captions',
    'Apply an allowlisted caption template.',
    ['captionClipId', 'templateId'],
    ['captionClipId'],
  ],
  ['caption.setBurnIn', 'captions', 'captions', 'Toggle bounded caption burn-in.', ['enabled'], []],
  [
    'transition.addAtJunction',
    'transitions',
    'transitions',
    'Add an allowlisted junction transition.',
    ['outgoingClipId', 'incomingClipId', 'transitionId', 'durationUs'],
    ['transitionId'],
  ],
  [
    'transition.remove',
    'transitions',
    'transitions',
    'Remove an existing transition.',
    ['transitionId'],
    [],
  ],
  [
    'scene.importAndPlace',
    'scene-3d',
    'scene-3d',
    'Import a confined GLB file (or run optional supervised sculta sidecar with MIT preset fallback), stage camera/lighting/take, and place it on a visual track in one atomic commit.',
    ['targetTrack', 'startUs', 'durationUs'],
    [],
  ],
  [
    'scene.placeScene',
    'scene-3d',
    'scene-3d',
    'Place an existing saved SceneDocumentV1 on a visual track with optional camera/lighting/take overrides.',
    ['sceneId', 'targetTrack', 'startUs', 'durationUs'],
    [],
  ],
  [
    'scene.placePreset',
    'scene-3d',
    'scene-3d',
    'Instantiate a built-in MIT 3D scene preset with fused camera, lighting, and take staging in one commit.',
    ['presetId', 'targetTrack', 'startUs', 'durationUs'],
    [],
  ],
] satisfies readonly DefinitionSeed[];

const mcpOnlySeeds = [
  [
    'stock.importAndPlace',
    'assets',
    'asset-library',
    'Download a stock media asset from a configured provider into the local library, import it into the project, and place a clip onto the timeline in one CAS-fenced commit.',
    ['stockId'],
    ['assetId', 'clipId'],
  ],
  [
    'text.setStyle',
    'text',
    'inspector',
    'Update typography, font family/weight, color, drop shadow, wrap width, and per-word/span highlights on an existing text object.',
    ['objectId'],
    ['objectId'],
  ],
  [
    'timeline.addTrack',
    'timeline',
    'timeline',
    'Add a new visual or audio track lane to the root composition.',
    ['family'],
    ['trackId'],
  ],
  [
    'visualObject.remove',
    'timeline',
    'inspector',
    'Remove a visual object (text, html-scene, or bound object) and cleanly prune its clip bindings, universal timeline items, and property animations.',
    ['objectId'],
    [],
  ],
] satisfies readonly DefinitionSeed<JoyMcpOnlyOperationKind>[];

function buildOperationDefinitions<K extends JoyMcpOperationKind>(
  rows: readonly DefinitionSeed<K>[],
  evidenceMap: Readonly<Record<K, JoyEditorOperationDefinition['evidence']>>,
  schemaMap: Readonly<Record<K, JoyEditorOperationModelInputSchema>>,
): readonly (Omit<JoyEditorOperationDefinition, 'kind'> & { readonly kind: K })[] {
  return rows.map(([kind, domain, surface, description, requiredFields, outputRefs]) => ({
    kind,
    domain,
    surface,
    access: 'reversible-edit' as const,
    description,
    requiredFields,
    modelInputSchema: schemaMap[kind],
    outputRefs,
    evidence: evidenceMap[kind],
    contextSelectors: ['project.timeline', 'project.assets', 'project.visual-document'],
    targetResolver: 'joy-code-operation-references',
    prepareAdapter: 'joy-code-compound-compiler',
    preview: 'compound-draft' as const,
    policy: 'approval-required' as const,
    postconditions: ['canonical compiler accepts the operation', 'approved draft remains undoable'],
  }));
}

const definitions: readonly JoyEditorOperationDefinition[] = buildOperationDefinitions(
  seeds,
  OPERATION_EVIDENCE,
  OPERATION_INPUT_SCHEMAS,
);

const mcpOnlyDefinitions: readonly JoyMcpOperationDefinition[] = buildOperationDefinitions(
  mcpOnlySeeds,
  MCP_ONLY_OPERATION_EVIDENCE,
  MCP_ONLY_OPERATION_INPUT_SCHEMAS,
);

const mcpDefinitions: readonly JoyMcpOperationDefinition[] = [
  ...definitions,
  ...mcpOnlyDefinitions,
];

assertJoyEditorOperationDefinitions(mcpDefinitions);

export const JOY_EDITOR_OPERATION_DEFINITIONS = definitions;
export const JOY_MCP_ONLY_OPERATION_DEFINITIONS = mcpOnlyDefinitions;
export const JOY_MCP_OPERATION_DEFINITIONS = mcpDefinitions;

/** Pure, model-facing projection: only source- and test-backed JoyCode proposal operations. */
export function listModelVisibleJoyEditorOperationDefinitions(
  defs: readonly JoyEditorOperationDefinition[] = JOY_EDITOR_OPERATION_DEFINITIONS,
): readonly JoyEditorOperationDefinition[] {
  return defs.filter((definition) => canAdvertiseOperation(definition.evidence));
}

/** Pure MCP-facing projection: only source- and test-backed MCP executable operations. */
export function listModelVisibleJoyMcpOperationDefinitions(
  defs: readonly JoyMcpOperationDefinition[] = JOY_MCP_OPERATION_DEFINITIONS,
): readonly JoyMcpOperationDefinition[] {
  return defs.filter((definition) => canAdvertiseOperation(definition.evidence));
}

/** Pure model-facing operation-kind projection, ordered as its definitions. */
export function listModelVisibleJoyCodeOperationKinds(
  defs: readonly JoyEditorOperationDefinition[] = JOY_EDITOR_OPERATION_DEFINITIONS,
): readonly JoyCodeOperationKind[] {
  return listModelVisibleJoyEditorOperationDefinitions(defs).map((definition) => definition.kind);
}

/**
 * Strict proposal parameters assembled from the verified model-visible catalog.
 * The package owns this projection so a host cannot accidentally hand a model
 * a schema that no longer corresponds to an advertised operation.
 */
export function createModelVisibleJoyCodeProposalParameters(
  defs: readonly JoyEditorOperationDefinition[] = JOY_EDITOR_OPERATION_DEFINITIONS,
): JsonSchema | undefined {
  const visibleDefinitions = listModelVisibleJoyEditorOperationDefinitions(defs);
  // A JSON Schema `oneOf: []` is invalid. Withhold proposal parameters when
  // no verified operations are visible so hosts can omit the mutation tool.
  if (visibleDefinitions.length === 0) return undefined;
  return {
    type: 'object',
    properties: {
      summary: { type: 'string' },
      operations: {
        type: 'array',
        items: {
          oneOf: visibleDefinitions.map((definition) => definition.modelInputSchema),
        },
        maxItems: JOY_CODE_PLAN_LIMITS.operations,
      },
    },
    required: ['summary', 'operations'],
    additionalProperties: false,
  };
}

export function getJoyEditorOperationDefinition(
  kind: string,
): JoyEditorOperationDefinition | undefined {
  return definitions.find((definition) => definition.kind === kind);
}

export function getJoyMcpOperationDefinition(kind: string): JoyMcpOperationDefinition | undefined {
  return mcpDefinitions.find((definition) => definition.kind === kind);
}

export function listJoyEditorOperations(options?: {
  readonly status?: JoyEditorOperationStatus;
  readonly domain?: JoyEditorOperationDefinition['domain'];
}): readonly JoyEditorOperationDefinition[] {
  return definitions.filter(
    (definition) =>
      (options?.status === undefined || definition.evidence.status === options.status) &&
      (options?.domain === undefined || definition.domain === options.domain),
  );
}
