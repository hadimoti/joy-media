import type {
  JoyEditorOperationDefinition,
  JoyEditorOperationDomain,
} from './editor-operation-definition.js';
import { JOY_EDITOR_OPERATION_DEFINITIONS } from './editor-operation-registry.js';
import type { JsonSchema } from './types.js';

export interface JoyEditorOperationDescriptor {
  readonly id: string;
  readonly domain: JoyEditorOperationDomain;
  readonly description: string;
  readonly access: JoyEditorOperationDefinition['access'];
  readonly scope: {
    readonly contextSelectors: readonly string[];
    readonly targetResolver: string;
  };
  readonly argumentSchema: JoyEditorOperationDefinition['modelInputSchema'];
  /** JSON paths for time values whose canonical unit is microseconds. */
  readonly units: Readonly<Record<string, 'microseconds'>>;
  /** Shape of the editor compiler's preview result; it does not authorize apply. */
  readonly resultSchema: JsonSchema;
  readonly availability: {
    readonly editor: 'approval-preview' | 'not-supported';
    /** This exact Joy Code operation schema is not accepted by the CLI. */
    readonly joyCodeCli: 'not-supported';
    readonly deterministicCli: 'prepared-native' | 'not-supported';
  };
  readonly preparedCli?: {
    readonly planVersion: 1;
    readonly scope: 'saved-native-project';
    /** Whether terminal Studio lists the route; targets still require runtime validation. */
    readonly terminalStudio: 'listed' | 'not-listed';
    readonly prepare: string;
    readonly coverage?: string;
    readonly apply: string;
    readonly undo: string;
    /** Desktop menu route that consumes this same prepared plan through main-process IPC. */
    readonly desktop?: JoyDesktopPreparedRoute;
  };
}

/** OPS-02: the Desktop surfaces bound to a registered prepared CLI route. */
export interface JoyDesktopPreparedRoute {
  readonly menu: 'file.applyCliEditPlan' | 'file.savedProjectTitle';
  readonly ipc: 'prepared-plan-import' | 'paired-title-action';
  readonly verbs: readonly ('prepare' | 'apply' | 'undo')[];
}

/** One row per registered id: which surfaces can run it today. */
export interface JoyOperationSurfaces {
  readonly id: string;
  readonly editor: 'approval-preview' | 'not-supported';
  readonly terminalStudio: boolean;
  readonly deterministicCli: 'prepared-native' | 'not-supported';
  readonly desktop?: JoyDesktopPreparedRoute['menu'];
}

export interface JoyEditorOperationDescriptorContract {
  readonly schemaVersion: 1;
  readonly id: 'joy-media.editor-operation-descriptor';
  readonly authority: 'registered-editor-operations';
  readonly operations: readonly JoyEditorOperationDescriptor[];
  readonly domains: Readonly<
    Record<
      JoyEditorOperationDomain,
      {
        readonly registeredEditorOperations: readonly string[];
        readonly status: 'available' | 'not-registered';
      }
    >
  >;
  /** Existing CLI read paths useful for project and asset context. */
  readonly readOnlyCli: readonly {
    readonly id: string;
    readonly availability: 'available';
    readonly example: string;
  }[];
  readonly nativeOnlyCli: readonly {
    readonly id: string;
    readonly description: string;
    readonly preparedCli: NonNullable<JoyEditorOperationDescriptor['preparedCli']>;
  }[];
  /** Profile settings never use native project revisions or project edit plans. */
  readonly profileCli: {
    readonly scope: 'desktop-profile';
    readonly families: readonly string[];
    readonly preview: string;
    readonly apply: string;
    readonly undo: string;
    readonly studio: string;
    readonly limits: string;
  };
  readonly deliveryCli: readonly {
    readonly id: string;
    readonly example: string;
    readonly use: string;
  }[];
  readonly examples: readonly {
    readonly operation: Readonly<Record<string, unknown>>;
    readonly note: string;
  }[];
}

const DOMAINS: readonly JoyEditorOperationDomain[] = [
  'timeline',
  'text',
  'captions',
  'motion',
  'effects',
  'transitions',
  'audio',
  'assets',
  'color',
  'camera',
  'scene-3d',
  'export',
];

const COMPOUND_PREVIEW_RESULT_SCHEMA: JsonSchema = {
  oneOf: [
    {
      type: 'object',
      properties: {
        ok: { const: true },
        planId: { type: 'string' },
        baseRevision: { type: 'string' },
        operationDigest: { type: 'string' },
        proposalHash: { type: 'string' },
        document: { type: 'object' },
        timeline: { type: 'object' },
        documentChanged: { type: 'boolean' },
        lookInstances: { type: 'object' },
        groups: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { enum: ['timeline', 'text', 'caption', 'transition', 'motion', 'scene'] },
              operationId: { type: 'string' },
              summary: { type: 'string' },
              affectedIds: { type: 'array', items: { type: 'string' } },
            },
            required: ['kind', 'operationId', 'summary', 'affectedIds'],
            additionalProperties: false,
          },
        },
        warnings: { type: 'array', items: { type: 'string' } },
        requiresManualApproval: { const: true },
      },
      required: [
        'ok',
        'planId',
        'baseRevision',
        'operationDigest',
        'proposalHash',
        'document',
        'documentChanged',
        'groups',
        'warnings',
        'requiresManualApproval',
      ],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: {
        ok: { const: false },
        error: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            message: { type: 'string' },
            operationId: { type: 'string' },
          },
          required: ['code', 'message'],
          additionalProperties: false,
        },
      },
      required: ['ok', 'error'],
      additionalProperties: false,
    },
  ],
};

export function collectMicrosecondFields(
  schema: JsonSchema,
  prefix = '',
): Record<string, 'microseconds'> {
  const units: Record<string, 'microseconds'> = {};
  const properties = schema.properties;
  if (!isRecord(properties)) return units;
  for (const [name, child] of Object.entries(properties)) {
    const path = prefix === '' ? name : `${prefix}.${name}`;
    if (name.endsWith('Us')) units[path] = 'microseconds';
    if (child !== null && typeof child === 'object' && !Array.isArray(child)) {
      Object.assign(units, collectMicrosecondFields(child as JsonSchema, path));
    }
  }
  return units;
}

interface PreparedCliArguments {
  readonly args: string;
  readonly coverage?: string;
}

// Entries in this group are also offered by terminal Studio.
const STUDIO_PREPARED_CLI: Readonly<Record<string, PreparedCliArguments>> = {
  'motion.setKeyframe': {
    args: '--object <root-object-id> --property <opacity|x|y|scaleX|scaleY|rotationDeg> --at <seconds> --value <number>',
    coverage:
      'One composition-time key on an editable root visual object. Opacity 0..1; x/y -100000..100000 px; scaleX/scaleY 0.001..1000; rotationDeg -3600..3600 deg; time 0..86400 seconds. Transform edits preserve the effective legacy, scalar, angle, or selected vector-component authority; expressions, active paths, nested targets, and ambiguous aliases are refused.',
  },
  'motion.removeKeyframe': {
    args: '--object <root-object-id> --property <opacity|x|y|scaleX|scaleY|rotationDeg> --at <seconds>',
    coverage:
      'Remove one exact composition-time key from an editable root visual opacity or x/y/scaleX/scaleY/rotationDeg curve. Preserve independent companion curves; refuse removal that would reveal a hidden animation or path.',
  },
  'caption.setSegmentText': {
    args: '--clip <caption-clip-id> <segment-id> <text>',
    coverage: 'A text override on a segment in the saved caption clip.',
  },
  'caption.setBurnIn': {
    args: '<true|false>',
    coverage: 'Set the saved project-wide caption burn-in preference.',
  },
  'caption.setSegmentTiming': {
    args: '--clip <caption-clip-id> <segment-id> --start <seconds> --end <seconds>',
    coverage: 'Clip-relative cue timing within a saved caption clip.',
  },
  'text.setContent': { args: '<object-id> <text>' },
  'text.insertTemplate': {
    args: '<template-id> <text> --start <seconds> --duration <seconds> --preset center',
    coverage:
      'Bundled text template styles with supplied plain text, explicit placement, and timing. List template IDs with catalog list titles.',
  },
  'timeline.splitClip': {
    args: '--clip <clip-id> --track <track-id> --at <seconds>',
    coverage: 'An ordinary saved media clip with no conflicting linked changes.',
  },
  'timeline.removeClip': {
    args: '--clip <clip-id> --track <track-id> [--ripple]',
    coverage: 'Remove a scoped ordinary asset clip, optionally closing its gap on that track.',
  },
  'transition.addAtJunction': {
    args: '<outgoing-clip-id> <incoming-clip-id> --track <visual-track-id> --duration <seconds> [--preset <catalog-id>]',
    coverage:
      'A shared-catalog preset between an editable saved root visual asset pair; default gl:fade. Touching, overlapping, or Desktop rounding-gap junctions are supported. Discover presets and float controls with catalog list transitions.',
  },
  'transition.remove': {
    args: '<transition-id>',
    coverage:
      'One exact known catalog preset or legacy alias on the editable saved root visual track, including its owned animation keys and exact Undo.',
  },
  'timeline.trimClip': {
    args: '--clip <clip-id> --start <seconds> --end <seconds>',
    coverage: 'Ordinary timeline clips with absolute start and end times.',
  },
  'timeline.moveClip': {
    args: '--clip <clip-id> --start <seconds>',
    coverage: 'Move within the current lane.',
  },
  'timeline.insertExistingAsset': {
    args: '--asset <asset-id> --track <track-id> --start <seconds> --duration <seconds>',
    coverage: 'Registered audio on an audio lane, or a still image or MP4 video on a visual lane.',
  },
};

// Desktop never parses display commands; it imports or pairs the same prepared plan.
const DESKTOP_PREPARED_ROUTES: Readonly<Record<string, JoyDesktopPreparedRoute>> = {
  'timeline.setTrackLabelColor': {
    menu: 'file.applyCliEditPlan',
    ipc: 'prepared-plan-import',
    verbs: ['apply'],
  },
  'text.insertTemplate': {
    menu: 'file.savedProjectTitle',
    ipc: 'paired-title-action',
    verbs: ['prepare', 'apply', 'undo'],
  },
};

function preparedCliRoute(
  id: string,
  prepared: PreparedCliArguments,
  terminalStudio: 'listed' | 'not-listed',
): NonNullable<JoyEditorOperationDescriptor['preparedCli']> {
  const desktop = DESKTOP_PREPARED_ROUTES[id];
  return {
    planVersion: 1,
    scope: 'saved-native-project',
    terminalStudio,
    prepare: `joy-media edit prepare ${id} ${prepared.args} --project <catalog-id> --json`,
    ...(prepared.coverage === undefined ? {} : { coverage: prepared.coverage }),
    apply: 'joy-media edit apply <plan.json> --project <catalog-id> --apply --json',
    undo: 'joy-media edit undo <plan.json> --project <catalog-id> --apply --json',
    ...(desktop === undefined ? {} : { desktop }),
  };
}

// Each entry in this group is explicitly offered by terminal Studio.
const STUDIO_NATIVE_ONLY_CLI = [
  [
    'transition.setPreset',
    '<transition-id> --preset <catalog-id>',
    'Replace one known saved transition preset using shared catalog defaults. Preserve its identity, duration, ownership and animation channels, with exact Undo.',
  ],
  [
    'transition.setParam',
    '<transition-id> --param <name> --param-value <JSON-number>',
    'Set one declared Desktop float control; animated controls require an explicit transition-local keyframe edit.',
  ],
  [
    'transition.setKeyframe',
    '<transition-id> --param <name> --at <local-seconds> --param-value <JSON-number>',
    'Set or replace one linear float key within the saved transition-local duration, using the same clock as the Desktop inspector and renderer.',
  ],
  [
    'transition.removeKeyframe',
    '<transition-id> --param <name> --at <local-seconds>',
    'Remove one exact saved transition-local float key, including a retained key beyond a subsequently shortened transition duration.',
  ],
  [
    'look.apply',
    '<pack-id> --params <bindings-controls-json>',
    'Apply one built-in Living Look atomically, preserving text and recording a linked instance. Optional bakeFromAudio uses verified composition audio.',
  ],
  [
    'look.update',
    '<instance-id> --params <bindings-controls-json>',
    'Update a saved Look while retaining its protected manual overrides; optionally rebake verified audio.',
  ],
  [
    'look.resetOverrides',
    '<instance-id> --params <binding-ids-json>',
    'Reset the named manual override bindings to their pinned Look control values.',
  ],
  [
    'look.detach',
    '<instance-id>',
    'Detach a saved Look instance while leaving its authored appearance and motion intact.',
  ],

  [
    'media.replaceAsset',
    '<old-asset-id> <imported-replacement-id>',
    'Replace all supported media uses with an already imported, verified same-kind asset. Review counts and retained scopes, apply once, and undo the document substitution. Original records, LUTs, graph references and artifact history stay unchanged.',
  ],
  [
    'monitor.moveVisualLayer',
    '<forward|backward> --clip <clip-id> --object <root-object-id> --track <visual-track-id>',
    'Move one exact top-level visible root object by one adjacent step within an overlapping same-track pair; shared, nested, or unsupported bindings are refused.',
  ],
  [
    'scene.setCamera',
    '<scene-id> <position-json> <target-json>',
    'Update one saved camera for the restored Three.js viewer after its source is reloaded. Existing image-backed layers are not regenerated and offscreen 3D MP4 encoding remains unsupported.',
  ],
  [
    'graph.edge.connect',
    '<from-node-id> <from-port-id> <to-node-id> <to-port-id>',
    'Connect compatible saved workflow ports without executing the graph.',
  ],
  [
    'transform.setProperty',
    '--object <id> --clip <id> --track <id> --property x|y|scaleX|scaleY|rotationDeg --value <x/y:-100000..100000|scale:0.001..1000|rotation:-3600..3600>',
    'Set one static x/y, scale, or rotation value on a uniquely bound root layer; animated, parented, or camera-scoped targets are refused.',
  ],
  [
    'transform.setCrop',
    '<left> <top> <right> <bottom> --object <id> --clip <id> --track <id>',
    'Crop one uniquely bound root still or video controller with fractional insets from 0 to 0.49.',
  ],
  [
    'caption.splitCue',
    '--clip <caption-clip-id> <cue-id> <new-cue-id> <caret-utf16> <text>',
    'Split one cue at a grapheme-safe caret; caret units are UTF-16 code units.',
  ],
  [
    'caption.joinCue',
    '--clip <caption-clip-id> <previous-cue-id> <cue-id> <text>',
    'Join a cue only with its reviewed actual predecessor.',
  ],
  [
    'timeline.addTrack',
    '<visual|audio> <name> --track <new-track-id>',
    'Add an enabled visual or audio row to the saved root timeline.',
  ],
  [
    'effect.addObject',
    '--object <id> [--composition <id>] --effect <catalog-id> [--params <JSON>]',
    'Append a catalog effect to one supported placed visual object or adjustment controller, with canonical ownership and all-owner lock checks.',
  ],
  [
    'effect.setObjectParam',
    '--object <id> [--composition <id>] --effect-instance <id> --param <key> --param-value <JSON>',
    'Set one static object effect control using the shared domain validator and command; animated channels require keyframe edits.',
  ],
  [
    'effect.setObjectEnabled',
    '--object <id> [--composition <id>] --effect-instance <id> --enabled true|false',
    'Enable or disable an exact object effect while retaining its keys and stack position.',
  ],
  [
    'effect.reorderObject',
    '--object <id> [--composition <id>] --effect-instance <id> --index <position>',
    'Move one exact object effect within the existing ordered stack.',
  ],
  [
    'effect.removeObject',
    '--object <id> [--composition <id>] --effect-instance <id>',
    'Remove a static object effect; remove its saved keys first.',
  ],
  [
    'effect.setObjectKeyframe',
    '--object <id> [--composition <id>] --effect-instance <id> --param <key> --at <composition-seconds> --param-value <JSON number>',
    'Set a supported object effect key within the exact saved owner time range.',
  ],
  [
    'effect.removeObjectKeyframe',
    '--object <id> [--composition <id>] --effect-instance <id> --param <key> --at <composition-seconds>',
    'Remove one exact object effect key with reviewed CAS and exact Undo.',
  ],
  [
    'color.setOutputGrade',
    '[--enabled true|false] [--adjust <JSON>] [--wheels <JSON>] [--curves <JSON>] [--hsl <JSON>] [--lut <JSON>]',
    'Set supported whole-program Color controls; retain untouched controls and convert legacy grades exactly as Desktop does.',
  ],
  [
    'color.setOutputKeyframe',
    '--property <color-channel> --at <output-seconds> --param-value <JSON>',
    'Set one supported whole-program Color key, including curves and integrity-bound LUT hold references.',
  ],
  [
    'color.removeOutputKeyframe',
    '--property <color-channel> --at <output-seconds>',
    'Remove one exact whole-program Color key and retain other controls.',
  ],
  [
    'adjustment.addLayer',
    '--clip <target-clip-id> --track <target-track-id> [--composition <id>]',
    'Create the Desktop neutral adjustment track, controller and layer timed to one eligible root visual target.',
  ],
  [
    'adjustment.setTarget',
    '--object <layer-object-id> --clip <target-clip-id> --track <target-track-id> [--composition <id>]',
    'Retarget an existing root treatment layer to one eligible visual parent with target and layer owner locks.',
  ],
  [
    'color.setClipGrade',
    '--clip <clip-id> --track <track-id> [--lift <-1..1>] [--gamma <0.1..4>] [--gain <0.1..4>] [--saturation <0..2>] [--enabled true|false] [--adjust <JSON>] [--wheels <JSON>] [--curves <JSON>] [--hsl <JSON>] [--lut <JSON>]',
    'Set bounded ColorGradeV2 adjustments, wheels, curves, named HSL bands and built-in or integrity-bound custom LUT references on one saved visual asset clip; preserve untouched controls and refuse static edits to animated channels.',
  ],
  [
    'effect.addClip',
    '--clip <clip-id> --track <track-id> --effect <catalog-id> [--params <JSON object>]',
    'Append one existing built-in effect using its catalog parameter types and ranges. Backend support is declared separately in catalog show effects.',
  ],
  [
    'effect.setClipParam',
    '--clip <clip-id> --track <track-id> --effect-instance <id> --param <key> --param-value <JSON value>',
    'Set one exact static built-in effect parameter through its catalog bounds and the shared domain command.',
  ],
  [
    'effect.setClipKeyframe',
    '--clip <clip-id> --track <track-id> --effect-instance <id> --param <key> --at <composition-seconds> --param-value <JSON number>',
    'Set one supported numeric effect key through the shared property-animation command, with unique ownership and exact clip bounds.',
  ],
  [
    'effect.removeClipKeyframe',
    '--clip <clip-id> --track <track-id> --effect-instance <id> --param <key> --at <composition-seconds>',
    'Remove one exact saved effect key; retain other keys and support exact Undo, including legacy animation migration.',
  ],
  [
    'color.setClipKeyframe',
    '--clip <clip-id> --track <track-id> --property <color-channel> --at <clip-local-seconds> --param-value <JSON>',
    'Set a numeric, wheel-color, curve-snapshot or integrity-bound LUT hold key in clip-local time using the shared property-animation command.',
  ],
  [
    'color.removeClipKeyframe',
    '--clip <clip-id> --track <track-id> --property <color-channel> --at <clip-local-seconds>',
    'Remove one exact saved Color key while retaining all other keys and controls.',
  ],
  [
    'effect.setClipAmount',
    '--clip <clip-id> --track <track-id> --effect-instance <ordered-effect-id> --amount <0.01..1>',
    'Update the amount of one exact saved Sepia effect instance.',
  ],
  [
    'timeline.duplicateClip',
    '--clip <clip-id> --track <track-id> --start <seconds>',
    'Duplicate one unencumbered root video clip onto a non-overlapping frame-aligned position on the same track, sharing the original source; unsupported dependencies are refused.',
  ],
  [
    'timeline.freezeFrame',
    '--clip <clip-id> --track <track-id> --at <seconds> --duration <seconds>',
    'Insert a silent, frame-aligned freeze hold into one otherwise unencumbered root video clip on a single-clip track; preserve its source segments and refuse unsupported dependencies.',
  ],
  [
    'timeline.toggleClipReverse',
    '--clip <clip-id> --track <track-id>',
    'Reverse or restore one uniquely bound root video clip with an integral playback rate and bounded source window; timing-dependent data, freeze and remap are refused.',
  ],
  [
    'timeline.setClipRate',
    '--clip <clip-id> --track <track-id> --value <0.1..8>',
    'Set the speed of a uniquely bound root video clip, preserving its source range; timing-dependent data and reverse, freeze or remap are refused.',
  ],
  [
    'effect.setClipEnabled',
    '--clip <clip-id> --track <track-id> --effect-instance <ordered-effect-id> --enabled true|false',
    'Enable or disable one saved effect while preserving its data and ordered stack.',
  ],
  [
    'effect.reorderClip',
    '--clip <clip-id> --track <track-id> --effect-instance <ordered-effect-id> --index <zero-based-position>',
    'Move one saved effect to a final position while preserving all effect data and other stack entries.',
  ],
  [
    'effect.removeClip',
    '--clip <clip-id> --track <track-id> --effect-instance <ordered-effect-id>',
    'Remove one exact saved built-in effect instance while preserving the rest of the stack. Remove its keyframes first.',
  ],
  [
    'text.setStyle',
    '<object-id> [--font-size <8..512>] [--color <#RGB|#RRGGBB>]',
    'Set the font size or color of a saved title.',
  ],
  [
    'timeline.setTrackLocked',
    '<track-id> <true|false>',
    'Lock or unlock a saved root timeline track.',
  ],
  ['timeline.setTrackMuted', '<track-id> <true|false>', 'Mute or unmute a saved root audio track.'],
  [
    'timeline.setTrackSolo',
    '<track-id> <true|false>',
    'Solo or unsolo a saved root track within its media family.',
  ],
  [
    'audio.mixClip',
    '--clip <clip-id> --track <track-id> [--gain <0..2>] [--pan <-1..1>] [--mute|--unmute]',
    'Set gain, pan, or mute on one ordinary saved audio-bearing clip on the root composition.',
  ],
  [
    'property.setTrackEnabled',
    '<track-id> <true|false>',
    'Set the visibility or activity of one saved root track.',
  ],
  ['timeline.reorderTracks', '<track-id>...', 'Reorder the complete saved root track deck.'],
] as const;

const NATIVE_ONLY_CLI = [
  ...STUDIO_NATIVE_ONLY_CLI.map(([id, args, description]) => ({
    id,
    args,
    description,
    terminalStudio: 'listed' as const,
  })),
  {
    id: 'timeline.setTrackLabelColor',
    args: '<track-id> <violet|iris|caribbean|lavender|cerulean|forest|rose|mango|default>',
    description:
      'Set or clear one saved root track label color in a catalog-bound folder with saved command history.',
    // Terminal Studio opens the legacy profile directly, without a folder lease.
    terminalStudio: 'not-listed' as const,
  },
  {
    id: 'timeline.setSpeedCurve',
    args: '--clip <id> --track <id> (--preset <id> | --points <json>) [--target-duration <seconds>] [--keep-pitch false]',
    description:
      'Prepare a shape edit for one authored video speed curve in a catalog-bound project folder.',
    terminalStudio: 'not-listed' as const,
  },
  {
    id: 'timeline.rateStretchClip',
    args: '--clip <id> --track <id> (--target-duration <seconds> | --edge <start|end> --target-time <seconds>) [--keep-pitch false]',
    description:
      'Prepare a duration change that retains the saved shape of one authored video speed curve.',
    terminalStudio: 'not-listed' as const,
  },
] as const;

function descriptorFor(definition: JoyEditorOperationDefinition): JoyEditorOperationDescriptor {
  const prepared = STUDIO_PREPARED_CLI[definition.kind];
  return {
    id: definition.kind,
    domain: definition.domain,
    description: definition.description,
    access: definition.access,
    scope: {
      contextSelectors: definition.contextSelectors,
      targetResolver: definition.targetResolver,
    },
    argumentSchema: definition.modelInputSchema,
    units: collectMicrosecondFields(definition.modelInputSchema),
    resultSchema: COMPOUND_PREVIEW_RESULT_SCHEMA,
    availability: {
      editor: definition.evidence.status === 'verified' ? 'approval-preview' : 'not-supported',
      joyCodeCli: 'not-supported',
      deterministicCli: prepared === undefined ? 'not-supported' : 'prepared-native',
    },
    ...(prepared === undefined
      ? {}
      : {
          preparedCli: preparedCliRoute(definition.kind, prepared, 'listed'),
        }),
  };
}

/** Stable machine-readable view; argument schemas and IDs come from the canonical registry. */
export function createJoyEditorOperationDescriptor(): JoyEditorOperationDescriptorContract {
  const operations = [...JOY_EDITOR_OPERATION_DEFINITIONS]
    .sort((left, right) => (left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0))
    .map(descriptorFor);
  const domains = {} as Record<
    JoyEditorOperationDomain,
    JoyEditorOperationDescriptorContract['domains'][JoyEditorOperationDomain]
  >;
  for (const domain of DOMAINS) {
    const registeredEditorOperations = operations
      .filter((operation) => operation.domain === domain)
      .map((operation) => operation.id);
    domains[domain] = {
      registeredEditorOperations,
      status: registeredEditorOperations.length === 0 ? 'not-registered' : 'available',
    };
  }

  return {
    schemaVersion: 1,
    id: 'joy-media.editor-operation-descriptor',
    authority: 'registered-editor-operations',
    operations,
    domains,
    profileCli: {
      scope: 'desktop-profile',
      families: ['settings', 'guide', 'workspace', 'plugin'],
      preview:
        'joy-media settings set timelineSnapping false --desktop-profile <initialized-directory> --format json',
      apply:
        'joy-media profile apply <reviewed-plan.json> --desktop-profile <initialized-directory> --apply --format json',
      undo: 'joy-media profile undo <request-key> --desktop-profile <initialized-directory> --expected-profile-revision <profile-revision> --apply --format json',
      studio: 'joy-media studio --desktop-profile <initialized-directory>',
      limits:
        'Allowlisted local preferences and shipped first-party plugins only. Monitor guides are authored-pixel editor overlays. Reload Desktop for external layout/preferences; existing Dockview geometry stays in its original store. Provider settings, secrets, plugin installation and grants are excluded.',
    },
    readOnlyCli: [
      {
        id: 'look.catalog',
        availability: 'available',
        example: 'joy-media edit looks --project <catalog-id> --format json',
      },
      {
        id: 'project.show',
        availability: 'available',
        example: 'joy-media project show <project-id> --json',
      },
      {
        id: 'project.open',
        availability: 'available',
        example: 'joy-media project open <catalog-id> --json',
      },
      {
        id: 'track.list',
        availability: 'available',
        example: 'joy-media track list --project <catalog-id> --format json',
      },
      {
        id: 'timeline.query',
        availability: 'available',
        example: 'joy-media timeline query --project <catalog-id> --limit 50 --format json',
      },
      {
        id: 'graph.inspect',
        availability: 'available',
        example: 'joy-media graph inspect --project <catalog-id> --limit 50 --format json',
      },
      {
        id: 'caption.cues',
        availability: 'available',
        example:
          'joy-media caption cues --project <catalog-id> --clip <caption-clip-id> --format json',
      },
      {
        id: 'motion.keyframes.opacity',
        availability: 'available',
        example:
          'joy-media edit keyframes --project <catalog-id> --object <root-object-id> --property opacity --format json',
      },
      {
        id: 'motion.keyframes.transform',
        availability: 'available',
        example:
          'joy-media edit keyframes --project <catalog-id> --object <root-object-id> --property <x|y|scaleX|scaleY|rotationDeg> --format json',
      },
      {
        id: 'appearance.keyframes',
        availability: 'available',
        example:
          'joy-media edit appearance-keyframes --project <catalog-id> --clip <id> --track <id> --property <color-channel> --format json',
      },
      {
        id: 'transition.keyframes',
        availability: 'available',
        example:
          'joy-media edit transition-keyframes <transition-id> --param <name> --project <catalog-id> --format json',
      },
      {
        id: 'transition.list',
        availability: 'available',
        example: 'joy-media edit transitions --project <catalog-id> --format json',
      },
      {
        id: 'assets.list.audio',
        availability: 'available',
        example: 'joy-media assets list --kind audio --json',
      },
    ],
    nativeOnlyCli: NATIVE_ONLY_CLI.map(({ id, args, description, terminalStudio }) => ({
      id,
      description,
      preparedCli: preparedCliRoute(id, { args }, terminalStudio),
    })),
    deliveryCli: [
      {
        id: 'project.create-native',
        example: 'joy-media project create "My Project" --native --json',
        use: 'Create a saved Desktop project.',
      },
      {
        id: 'assets.import-pcm-wav',
        example: 'joy-media assets import <file.wav> --project <catalog-id> --json',
        use: 'Import local PCM WAV bytes.',
      },
      {
        id: 'assets.import-png',
        example: 'joy-media assets import <file.png> --project <catalog-id> --format json',
        use: 'Import a bounded static non-interlaced 8-bit RGB or RGBA image.',
      },
      {
        id: 'assets.import-h264-mp4',
        example: 'joy-media assets import <file.mp4> --project <catalog-id> --format json',
        use: 'Fully decode and import bounded local H.264 MP4 with the packaged Windows runtime.',
      },
      {
        id: 'caption.export-subtitles',
        example:
          'joy-media caption export --project <catalog-id> --clip <id> --output captions.srt --format json',
        use: 'Write saved SRT or WebVTT with clip-relative times, or use --timeline-relative for root-timeline times.',
      },
      {
        id: 'monitor.frame-png',
        example:
          'joy-media monitor frame --project <catalog-id> --start 1.25 --output frame.png --format json',
        use: 'Sample one exact saved frame locally with the packaged Windows renderer.',
      },
      {
        id: 'render.encode-mp4',
        example:
          'joy-media render encode --project <catalog-id> --preset mp4 --output <file.mp4> --json',
        use: 'Encode and fully decode H.264/AAC on the packaged Windows renderer.',
      },
      {
        id: 'render.queue-mp4',
        example:
          'joy-media job start --project <catalog-id> --output <file.mp4> --idempotency-key <key> --format json',
        use: 'Start one durable local MP4 job for the saved revision.',
      },
      {
        id: 'render.wait-mp4',
        example: 'joy-media job wait <job-id> --project <catalog-id> --format json',
        use: 'Read the terminal status from a separate invocation.',
      },
      {
        id: 'verify.export-mp4',
        example: 'joy-media verify export <file.mp4> --format json',
        use: 'Independently decode an existing MP4 and report media streams and its file digest.',
      },
      {
        id: 'render.plan',
        example: 'joy-media render plan --project <legacy-id> --out <directory> --json',
        use: 'Write the legacy plan manifest.',
      },
    ],
    examples: [
      {
        operation: {
          id: 'set-title-copy',
          dependsOn: [],
          kind: 'text.setContent',
          objectId: 'title-1',
          content: 'Summer highlights',
        },
        note: 'The editor example is a preview. A saved project can prepare the same change in the deterministic CLI.',
      },
      {
        operation: {
          id: 'trim-intro',
          dependsOn: [],
          kind: 'timeline.trimClip',
          compositionId: 'root',
          trackId: 'video-1',
          clipId: 'clip-1',
          newStartUs: 0,
          newEndUs: 4_000_000,
        },
        note: 'Timeline positions use integer microseconds.',
      },
    ],
  };
}

/** Studio uses the same registered native routes without parsing display commands. */
export function listJoyPreparedCliOperations(): readonly {
  readonly id: string;
  readonly usage: string;
}[] {
  const descriptor = createJoyEditorOperationDescriptor();
  const nativeArguments = new Map<string, string>(
    NATIVE_ONLY_CLI.map(({ id, args }) => [id, args]),
  );
  return [...descriptor.operations, ...descriptor.nativeOnlyCli].flatMap(({ id, preparedCli }) => {
    if (preparedCli?.terminalStudio !== 'listed') return [];
    const usage = STUDIO_PREPARED_CLI[id]?.args ?? nativeArguments.get(id);
    if (usage === undefined) throw new Error(`missing prepared CLI arguments: ${id}`);
    return [{ id, usage }];
  });
}

/**
 * OPS-02 parity matrix derived only from the descriptor, so Desktop, terminal Studio,
 * the CLI and agent tools cannot drift into separate operation lists.
 */
export function listJoyOperationSurfaces(): readonly JoyOperationSurfaces[] {
  const descriptor = createJoyEditorOperationDescriptor();
  const rows: JoyOperationSurfaces[] = [];
  const seen = new Set<string>();
  const add = (
    id: string,
    editor: JoyOperationSurfaces['editor'],
    deterministicCli: JoyOperationSurfaces['deterministicCli'],
    prepared: JoyEditorOperationDescriptor['preparedCli'],
  ): void => {
    if (seen.has(id)) throw new Error(`duplicate registered operation id: ${id}`);
    seen.add(id);
    rows.push({
      id,
      editor,
      terminalStudio: prepared?.terminalStudio === 'listed',
      deterministicCli,
      ...(prepared?.desktop === undefined ? {} : { desktop: prepared.desktop.menu }),
    });
  };
  for (const operation of descriptor.operations)
    add(
      operation.id,
      operation.availability.editor,
      operation.availability.deterministicCli,
      operation.preparedCli,
    );
  for (const route of descriptor.nativeOnlyCli)
    add(route.id, 'not-supported', 'prepared-native', route.preparedCli);
  return rows;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
