import type { FeatureToolId } from './feature-architecture.js';
import type { PanelId } from './workspace.js';
import type { JoyAgentCapability, JoyAgentEntityKind, JoyAgentTarget } from './agent-presence.js';
import type { JoyAgentTaskKind } from './joy-agent/protocol.js';
import {
  isAuthorizedPresenceOrigin,
  type JoyAgentRunTargetSurface,
  type JoyAgentScopedTargetRef,
  type JoyAgentTargetDiagnosticCode,
  type JoyAgentTargetOrigin,
} from './joy-agent/run-events.js';
import {
  isVerifiedTargetRect,
  semanticSurfaceSpec,
  verifyResolvedTargetGeometry,
  type JoyAgentSemanticSurfaceSpec,
  type TargetGeometryCandidate,
  type TargetGeometryVerification,
} from './agent-surface-specs.js';

export {
  isVerifiedTargetRect,
  semanticSurfaceSpec,
  verifyResolvedTargetGeometry,
  type JoyAgentSemanticSurfaceSpec,
  type TargetGeometryCandidate,
  type TargetGeometryVerification,
};

export type JoyAgentToolName =
  | 'read_project'
  | 'read_selection'
  | 'read_timeline'
  | 'read_timeline_track'
  | 'read_inspector'
  | 'read_assets'
  | 'read_brief'
  | 'read_scene_3d'
  | 'create_media'
  | 'create_text'
  | 'create_captions'
  | 'create_audio'
  | 'create_templates'
  | 'enhance_motion'
  | 'enhance_transitions'
  | 'enhance_effects'
  | 'enhance_filters'
  | 'enhance_color'
  | 'enhance_adjust'
  | 'inspect_visual'
  | 'inspect_enhance'
  | 'inspect_mask'
  | 'inspect_adjust'
  | 'inspect_effects'
  | 'inspect_audio'
  | 'inspect_speed'
  | 'joy_code_composer'
  | 'creative_brief'
  | 'scene_3d'
  | 'propose_timeline'
  | 'propose_track'
  | 'propose_document'
  | 'propose_asset'
  | 'propose_brief'
  | 'propose_scene_3d'
  | 'preview_changes'
  | 'submit_plan'
  | 'stock_search'
  | 'stock_import'
  | (string & {});

export interface AgentTargetSnapshot {
  readonly clipIds?: ReadonlySet<string> | readonly string[];
  readonly trackIds?: ReadonlySet<string> | readonly string[];
  readonly assetIds?: ReadonlySet<string> | readonly string[];
  readonly propertyKeys?: ReadonlySet<string> | readonly string[];
  readonly briefIds?: ReadonlySet<string> | readonly string[];
  readonly sceneIds?: ReadonlySet<string> | readonly string[];
}

export interface AgentToolTargetRequest {
  readonly tool: string;
  readonly entityIds?: readonly string[];
  /** Deliberately ignored: model input must never choose its own UI route. */
  readonly panelId?: unknown;
  readonly sectionId?: unknown;
  readonly selector?: unknown;
  readonly className?: unknown;
}

export interface AgentUiTargetMap {
  readonly panelId: PanelId;
  readonly sectionId?: string;
  readonly capability?: JoyAgentCapability;
  readonly kind?: JoyAgentEntityKind;
  readonly featureTool?: FeatureToolId;
}

const TOOL_TARGETS: Readonly<Record<string, AgentUiTargetMap>> = {
  read_project: { panelId: 'agent', sectionId: 'composer' },
  read_selection: { panelId: 'inspector', sectionId: 'visual', kind: 'property' },
  read_timeline: { panelId: 'timeline', sectionId: 'timeline', kind: 'clip' },
  read_timeline_track: { panelId: 'timeline', sectionId: 'timeline', kind: 'track' },
  read_inspector: { panelId: 'inspector', sectionId: 'visual' },
  read_assets: { panelId: 'media', sectionId: 'media', kind: 'asset', featureTool: 'media' },
  read_brief: { panelId: 'agent', sectionId: 'composer', capability: 'creative-brief' },
  read_scene_3d: { panelId: 'scene3d', sectionId: 'scene' },
  create_media: { panelId: 'media', sectionId: 'media', featureTool: 'media' },
  create_text: { panelId: 'media', sectionId: 'text', featureTool: 'text' },
  create_captions: { panelId: 'media', sectionId: 'captions', featureTool: 'captions' },
  create_audio: { panelId: 'media', sectionId: 'audio', featureTool: 'audio' },
  create_templates: { panelId: 'media', sectionId: 'templates', featureTool: 'templates' },
  enhance_motion: { panelId: 'effects', sectionId: 'motion', featureTool: 'motion' },
  enhance_transitions: { panelId: 'effects', sectionId: 'transitions', featureTool: 'transitions' },
  enhance_effects: { panelId: 'effects', sectionId: 'effects', featureTool: 'effects' },
  enhance_filters: { panelId: 'effects', sectionId: 'filters', featureTool: 'filters' },
  enhance_color: { panelId: 'effects', sectionId: 'color', featureTool: 'color' },
  enhance_adjust: { panelId: 'effects', sectionId: 'adjust', featureTool: 'adjust' },
  inspect_visual: { panelId: 'inspector', sectionId: 'visual', kind: 'property' },
  inspect_enhance: { panelId: 'inspector', sectionId: 'enhance', kind: 'property' },
  inspect_mask: { panelId: 'inspector', sectionId: 'mask', kind: 'property' },
  inspect_adjust: { panelId: 'inspector', sectionId: 'adjust', kind: 'property' },
  inspect_effects: { panelId: 'inspector', sectionId: 'effects', kind: 'property' },
  inspect_audio: { panelId: 'inspector', sectionId: 'audio', kind: 'property' },
  inspect_speed: { panelId: 'inspector', sectionId: 'speed', kind: 'property' },
  joy_code_composer: { panelId: 'agent', sectionId: 'composer' },
  creative_brief: { panelId: 'agent', sectionId: 'composer', capability: 'creative-brief' },
  scene_3d: { panelId: 'scene3d', sectionId: 'scene' },
  propose_timeline: { panelId: 'timeline', sectionId: 'timeline', kind: 'clip' },
  propose_track: { panelId: 'timeline', sectionId: 'timeline', kind: 'track' },
  propose_document: { panelId: 'inspector', sectionId: 'visual', kind: 'property' },
  propose_asset: { panelId: 'media', sectionId: 'media', kind: 'asset', featureTool: 'media' },
  propose_brief: { panelId: 'agent', sectionId: 'composer', capability: 'creative-brief' },
  propose_scene_3d: { panelId: 'scene3d', sectionId: 'scene' },
  preview_changes: { panelId: 'monitor', sectionId: 'preview' },
  submit_plan: { panelId: 'agent', sectionId: 'composer' },
  stock_search: { panelId: 'media', sectionId: 'media', kind: 'asset', featureTool: 'media' },
  stock_import: { panelId: 'media', sectionId: 'media', kind: 'asset', featureTool: 'media' },
};

const TASK_TARGETS: Readonly<Record<JoyAgentTaskKind, JoyAgentTarget>> = {
  'joy-code': { panelId: 'agent', sectionId: 'composer' },
  'creative-brief': { panelId: 'agent', sectionId: 'composer', capability: 'creative-brief' },
  'asset-edit': { panelId: 'media', sectionId: 'media' },
  text: { panelId: 'media', sectionId: 'text' },
  effects: { panelId: 'effects', sectionId: 'effects' },
  filters: { panelId: 'effects', sectionId: 'filters' },
  transitions: { panelId: 'effects', sectionId: 'transitions' },
  color: { panelId: 'effects', sectionId: 'color' },
  motion: { panelId: 'effects', sectionId: 'motion' },
  camera: { panelId: 'monitor', sectionId: 'preview' },
  captions: { panelId: 'media', sectionId: 'captions' },
  audio: { panelId: 'media', sectionId: 'audio' },
  '3d': { panelId: 'scene3d', sectionId: 'scene' },
  workflow: { panelId: 'workflows', sectionId: 'workflows' },
  'media-job': { panelId: 'jobs', sectionId: 'jobs' },
};

/** Route model activity to a product-owned tab; the provider never supplies this. */
export function targetForJoyAgentTask(taskKind: JoyAgentTaskKind): JoyAgentTarget {
  return TASK_TARGETS[taskKind];
}

/** Uncommitted model activity does not establish a visit to an editor surface. */
export function targetsForUncommittedJoyCodeActivity(): readonly JoyAgentTarget[] {
  return [{ panelId: 'agent', sectionId: 'composer' }];
}

const OPERATION_KINDS = new Set([
  'timeline.trimClip',
  'timeline.splitClip',
  'timeline.moveClip',
  'timeline.removeClip',
  'timeline.insertExistingAsset',
  'text.insertTemplate',
  'text.setContent',
  'text.setTemplate',
  'motion.setKeyframe',
  'motion.removeKeyframe',
  'caption.setSegmentText',
  'caption.setSegmentTiming',
  'caption.setTemplate',
  'caption.setBurnIn',
  'transition.addAtJunction',
  'transition.remove',
  'scene.importAndPlace',
  'scene.placeScene',
  'scene.placePreset',
]);

/**
 * Resolve targets from validated JOY operations, never from prompt keywords.
 * The operation compiler remains the authority for whether the IDs exist;
 * this helper only translates already-validated semantic references into UI
 * activity locations.
 */
export function targetsForJoyCodeOperations(
  operations: readonly { readonly kind: string; readonly [key: string]: unknown }[],
): readonly JoyAgentTarget[] {
  const targets: JoyAgentTarget[] = [{ panelId: 'agent', sectionId: 'composer' }];
  const seen = new Set<string>();
  const add = (target: JoyAgentTarget): void => {
    const key = `${target.panelId}:${target.sectionId ?? ''}:${target.entity?.kind ?? ''}:${target.entity?.id ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(target);
  };
  for (const operation of operations) {
    const kind = operation.kind;
    if (!OPERATION_KINDS.has(kind)) continue;
    if (kind.startsWith('timeline.')) {
      const clipId = typeof operation.clipId === 'string' ? operation.clipId : undefined;
      add({
        panelId: 'timeline',
        sectionId: 'timeline',
        ...(clipId ? { entity: { kind: 'clip', id: clipId } } : {}),
      });
    } else if (kind.startsWith('text.')) {
      const objectId = typeof operation.objectId === 'string' ? operation.objectId : undefined;
      add({
        panelId: 'inspector',
        sectionId: 'visual',
        ...(objectId ? { entity: { kind: 'property', id: objectId } } : {}),
      });
    } else if (kind.startsWith('motion.')) {
      const binding = operation.binding;
      const ownerId =
        binding !== null &&
        typeof binding === 'object' &&
        typeof (binding as { ownerId?: unknown }).ownerId === 'string'
          ? (binding as { ownerId: string }).ownerId
          : undefined;
      const propertyId =
        binding !== null &&
        typeof binding === 'object' &&
        typeof (binding as { propertyId?: unknown }).propertyId === 'string'
          ? (binding as { propertyId: string }).propertyId
          : undefined;
      add({
        panelId: 'inspector',
        sectionId: 'visual',
        ...(ownerId
          ? { entity: { kind: 'property', id: `${ownerId}:${propertyId ?? 'unknown'}` } }
          : {}),
      });
    } else if (kind.startsWith('caption.')) {
      const captionClipId =
        typeof operation.captionClipId === 'string' ? operation.captionClipId : undefined;
      add({
        panelId: 'media',
        sectionId: 'captions',
        ...(captionClipId ? { entity: { kind: 'clip', id: captionClipId } } : {}),
      });
    } else if (kind.startsWith('transition.')) {
      add({ panelId: 'effects', sectionId: 'transitions' });
    } else if (kind.startsWith('scene.')) {
      const sceneId = typeof operation.sceneId === 'string' ? operation.sceneId : undefined;
      add({
        panelId: 'scene3d',
        sectionId: 'scene3d',
        ...(sceneId ? { entity: { kind: 'scene', id: sceneId } } : {}),
      });
    }
  }
  return targets;
}

/** Best-effort semantic routing for free-form Joy Code prompts. */
export function inferJoyAgentTaskKind(prompt: string): JoyAgentTaskKind {
  const value = prompt.toLowerCase();
  // Creative Brief is a read-only panel task and is launched from that panel;
  // free-form Composer requests stay proposal-shaped even when they mention a brief.
  if (/\b(caption|subtitle|transcri)/.test(value)) return 'captions';
  if (/\b(audio|sound|music|voice|denoise|mix|volume)\b/.test(value)) return 'audio';
  if (/\b(3d|three[- ]?d|model|camera orbit)\b/.test(value)) return '3d';
  if (/\b(filter|lut)\b/.test(value)) return 'filters';
  if (/\b(effect|glow|blur|shadow)\b/.test(value)) return 'effects';
  if (/\b(transition|crossfade|wipe)\b/.test(value)) return 'transitions';
  if (/\b(color|grade|grading|exposure|saturation)\b/.test(value)) return 'color';
  if (/\b(motion|animate|keyframe|easing)\b/.test(value)) return 'motion';
  if (/\b(text|title|typography|font)\b/.test(value)) return 'text';
  if (/\b(asset|media|image|video|import)\b/.test(value)) return 'asset-edit';
  if (/\b(workflow|automation|pipeline)\b/.test(value)) return 'workflow';
  return 'joy-code';
}

function validIds(
  ids: readonly string[] | undefined,
  allowed: ReadonlySet<string> | readonly string[] | undefined,
): readonly string[] {
  if (ids === undefined || allowed === undefined) return [];
  const set = allowed instanceof Set ? allowed : new Set(allowed);
  return ids.filter((id) => set.has(id));
}

function snapshotIds(
  tool: string,
  snapshot: AgentTargetSnapshot,
): ReadonlySet<string> | readonly string[] | undefined {
  if (tool.includes('timeline_track') || tool === 'propose_track') return snapshot.trackIds;
  if (tool.includes('timeline') || tool.includes('document')) return snapshot.clipIds;
  if (tool.includes('asset') || tool.includes('media')) return snapshot.assetIds;
  if (tool.includes('scene')) return snapshot.sceneIds;
  if (tool.includes('brief')) return snapshot.briefIds;
  if (tool.includes('inspect') || tool.includes('selection')) return snapshot.propertyKeys;
  return undefined;
}

/**
 * Maps a model tool name to an allow-listed panel/section and validates entity
 * IDs against the current editor snapshot. Model-provided routing fields are
 * intentionally not consulted.
 */
export function mapAgentToolToTargets(
  request: AgentToolTargetRequest,
  snapshot: AgentTargetSnapshot = {},
): readonly JoyAgentTarget[] {
  const target = TOOL_TARGETS[request.tool] ?? { panelId: 'agent', sectionId: 'composer' };
  const allowed = snapshotIds(request.tool, snapshot);
  const ids = validIds(request.entityIds, allowed);
  if (ids.length === 0 || target.kind === undefined) {
    return [
      {
        panelId: target.panelId,
        ...(target.sectionId === undefined ? {} : { sectionId: target.sectionId }),
        ...(target.capability === undefined ? {} : { capability: target.capability }),
      },
    ];
  }
  const kind = target.kind;
  return ids.map((id) => ({
    panelId: target.panelId,
    ...(target.sectionId === undefined ? {} : { sectionId: target.sectionId }),
    ...(target.capability === undefined ? {} : { capability: target.capability }),
    entity: { kind, id },
  }));
}

export function mapAgentToolToSurface(
  request: AgentToolTargetRequest,
  snapshot: AgentTargetSnapshot = {},
): readonly JoyAgentTarget[] {
  return mapAgentToolToTargets(request, snapshot);
}

export function trustedFeatureToolForRequest(
  request: AgentToolTargetRequest,
): FeatureToolId | undefined {
  return TOOL_TARGETS[request.tool]?.featureTool;
}

export function agentTargetMap(): Readonly<Record<string, AgentUiTargetMap>> {
  return TOOL_TARGETS;
}

export function semanticSurfaceForTarget(
  target: Pick<JoyAgentTarget, 'panelId' | 'sectionId'>,
): JoyAgentRunTargetSurface {
  if (target.panelId === 'agent') return 'composer';
  if (target.panelId === 'timeline') return 'timeline';
  if (target.panelId === 'monitor') return 'monitor';
  if (target.panelId === 'inspector') return 'inspector';
  if (target.panelId === 'effects') return 'effects';
  if (target.panelId === 'scene3d') return 'scene3d';
  if (target.panelId === 'flow') return 'flow';
  if (target.panelId === 'workflows') return 'workflows';
  if (target.panelId === 'jobs') return 'jobs';
  if (target.panelId === 'media' && target.sectionId === 'captions') return 'captions';
  return 'media';
}

export function targetForSemanticSurface(surface: JoyAgentRunTargetSurface): JoyAgentTarget {
  const spec = semanticSurfaceSpec(surface);
  return { panelId: spec.panelId, sectionId: spec.sectionId };
}

const OPERATION_STEP_LABELS: Readonly<Record<string, string>> = {
  'timeline.trimClip': 'Trimming clip in Timeline',
  'timeline.splitClip': 'Splitting clip in Timeline',
  'timeline.moveClip': 'Moving clip in Timeline',
  'timeline.removeClip': 'Removing clip in Timeline',
  'timeline.insertExistingAsset': 'Inserting asset in Timeline',
  'text.insertTemplate': 'Inserting title template in Inspector',
  'text.setContent': 'Updating title text in Inspector',
  'text.setTemplate': 'Styling title template in Inspector',
  'motion.setKeyframe': 'Setting motion keyframe in Inspector',
  'motion.removeKeyframe': 'Removing motion keyframe in Inspector',
  'caption.setSegmentText': 'Updating caption text in Captions',
  'caption.setSegmentTiming': 'Adjusting caption timing in Captions',
  'caption.setTemplate': 'Styling captions in Captions',
  'caption.setBurnIn': 'Configuring caption burn-in in Captions',
  'transition.addAtJunction': 'Adding transition in Enhance',
  'transition.remove': 'Removing transition in Enhance',
  'scene.importAndPlace': 'Importing and placing 3D scene',
  'scene.placeScene': 'Placing saved 3D scene on timeline',
  'scene.placePreset': 'Placing built-in 3D scene preset',
};

const TOOL_STEP_LABELS: Readonly<Record<string, string>> = {
  read_project: 'Inspecting project in Joy Code',
  read_selection: 'Inspecting selection in Inspector',
  read_timeline: 'Inspecting cuts in Timeline',
  read_timeline_track: 'Inspecting track in Timeline',
  read_inspector: 'Inspecting properties in Inspector',
  read_assets: 'Scanning media in Assets',
  read_brief: 'Reviewing Creative Brief',
  read_scene_3d: 'Inspecting 3D scene',
  create_media: 'Opening Assets',
  create_text: 'Preparing text tools',
  create_captions: 'Inspecting Captions',
  create_audio: 'Inspecting Audio',
  create_templates: 'Browsing Templates',
  enhance_motion: 'Adjusting Motion',
  enhance_transitions: 'Preparing Transitions',
  enhance_effects: 'Applying Effects',
  enhance_filters: 'Applying Filters',
  enhance_color: 'Adjusting Color',
  enhance_adjust: 'Fine-tuning Adjustments',
  inspect_visual: 'Editing Visual properties in Inspector',
  inspect_enhance: 'Editing Enhance properties in Inspector',
  inspect_mask: 'Editing Mask in Inspector',
  inspect_adjust: 'Editing Adjustments in Inspector',
  inspect_effects: 'Editing Effects in Inspector',
  inspect_audio: 'Editing Audio in Inspector',
  inspect_speed: 'Editing Speed in Inspector',
  propose_timeline: 'Staging Timeline edits',
  propose_track: 'Staging Track edits',
  propose_document: 'Staging Inspector property edits',
  propose_asset: 'Staging Asset edits',
  propose_brief: 'Updating Creative Brief',
  propose_scene_3d: 'Staging 3D Scene edits',
  preview_changes: 'Verifying frame in Monitor',
  submit_plan: 'Submitting verified plan in Joy Code',
  stock_search: 'Searching cloud stock media',
  stock_import: 'Importing stock asset into project',
};

export interface ValidatedOperationStep {
  readonly surface: JoyAgentRunTargetSurface;
  readonly target: JoyAgentTarget;
  readonly operationKind: string;
  readonly stepLabel: string;
  readonly verified: boolean;
  readonly diagnosticCode?: JoyAgentTargetDiagnosticCode;
  readonly diagnosticReason?: string;
}

export type OperationDispatchRejectionReason =
  | 'uncommitted-activity'
  | 'unvalidated-origin'
  | 'unknown-operation-kind'
  | 'unknown-tool'
  | 'empty-dispatch';

export interface ValidatedOperationDispatchResult {
  readonly accepted: boolean;
  readonly reason?: OperationDispatchRejectionReason;
  readonly steps: readonly ValidatedOperationStep[];
  readonly targets: readonly JoyAgentTarget[];
  readonly surfaces: readonly JoyAgentRunTargetSurface[];
  readonly rejectedKinds: readonly string[];
}

export interface JoyAgentOperationDispatchInput {
  readonly source:
    | 'active-dispatch'
    | 'committed-operation'
    | 'host-tool'
    | 'preview-render'
    | 'model-text'
    | 'uncommitted-proposal'
    | 'transcript-replay';
  readonly origin?: JoyAgentTargetOrigin;
  readonly scopedTarget?: JoyAgentScopedTargetRef;
  readonly toolName?: string;
  readonly operations?: readonly { readonly kind: string; readonly [key: string]: unknown }[];
  readonly snapshot?: AgentTargetSnapshot;
  readonly entityIds?: readonly string[];
  /** Deliberately ignored: model input must never choose its own UI route. */
  readonly panelId?: unknown;
  readonly sectionId?: unknown;
  readonly selector?: unknown;
}

/**
 * 6E-01 presence admission guard: only validated tool starts or committed
 * operations targeting entities present in the active snapshot may drive presence.
 */
export function guardPresenceTargetAdmission(input: {
  readonly origin?: JoyAgentTargetOrigin;
  readonly scopedTarget?: JoyAgentScopedTargetRef;
  readonly snapshot?: AgentTargetSnapshot;
}): { readonly admitted: true } | { readonly admitted: false; readonly reason: string } {
  if (input.origin !== undefined && !isAuthorizedPresenceOrigin(input.origin)) {
    return {
      admitted: false,
      reason: `Presence visit rejected for non-authoritative origin "${input.origin}".`,
    };
  }
  const entity = input.scopedTarget?.entity;
  if (entity !== undefined && input.snapshot !== undefined) {
    if (entity.kind === 'clip') {
      const clips = toSet(input.snapshot.clipIds);
      if (clips !== undefined && !clips.has(entity.id)) {
        return { admitted: false, reason: `Clip "${entity.id}" is unseen in the active snapshot.` };
      }
    } else if (entity.kind === 'track-lane' || entity.kind === 'track-header') {
      const tracks = toSet(input.snapshot.trackIds);
      if (tracks !== undefined && !tracks.has(entity.id)) {
        return {
          admitted: false,
          reason: `Track "${entity.id}" is unseen in the active snapshot.`,
        };
      }
    } else if (entity.kind === 'asset') {
      const assets = toSet(input.snapshot.assetIds);
      if (assets !== undefined && !assets.has(entity.id)) {
        return {
          admitted: false,
          reason: `Asset "${entity.id}" is unseen in the active snapshot.`,
        };
      }
    } else if (entity.kind === 'control') {
      const props = toSet(input.snapshot.propertyKeys);
      if (props !== undefined && !props.has(entity.id)) {
        return {
          admitted: false,
          reason: `Control "${entity.id}" is unseen in the active snapshot.`,
        };
      }
    } else if (entity.kind === 'node') {
      const scenes = toSet(input.snapshot.sceneIds);
      if (scenes !== undefined && !scenes.has(entity.id)) {
        return {
          admitted: false,
          reason: `Scene node "${entity.id}" is unseen in the active snapshot.`,
        };
      }
    }
  }
  return { admitted: true };
}

function toSet(
  values: ReadonlySet<string> | readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  if (values === undefined) return undefined;
  return values instanceof Set ? values : new Set(values);
}

/**
 * Derive verified semantic surface visits strictly from active/committed
 * operation dispatches, validated host tools, or preview renders.
 * Uncommitted model text, uncommitted proposals, and unknown/invented kinds
 * are explicitly rejected and never produce UI surface visits.
 */
export function resolveValidatedOperationDispatch(
  input: JoyAgentOperationDispatchInput,
): ValidatedOperationDispatchResult {
  if (input.origin !== undefined && !isAuthorizedPresenceOrigin(input.origin)) {
    return {
      accepted: false,
      reason: 'unvalidated-origin',
      steps: [],
      targets: targetsForUncommittedJoyCodeActivity(),
      surfaces: ['composer'],
      rejectedKinds: [],
    };
  }

  if (
    input.source === 'model-text' ||
    input.source === 'uncommitted-proposal' ||
    input.source === 'transcript-replay'
  ) {
    return {
      accepted: false,
      reason: 'uncommitted-activity',
      steps: [],
      targets: targetsForUncommittedJoyCodeActivity(),
      surfaces: ['composer'],
      rejectedKinds: [],
    };
  }

  const admission = guardPresenceTargetAdmission({
    ...(input.origin === undefined ? {} : { origin: input.origin }),
    ...(input.scopedTarget === undefined ? {} : { scopedTarget: input.scopedTarget }),
    ...(input.snapshot === undefined ? {} : { snapshot: input.snapshot }),
  });
  if (!admission.admitted) {
    return {
      accepted: false,
      reason: 'unvalidated-origin',
      steps: [],
      targets: targetsForUncommittedJoyCodeActivity(),
      surfaces: ['composer'],
      rejectedKinds: [],
    };
  }

  if (input.source === 'preview-render') {
    const target: JoyAgentTarget = { panelId: 'monitor', sectionId: 'preview' };
    return {
      accepted: true,
      steps: [
        {
          surface: 'monitor',
          target,
          operationKind: 'render.preview',
          stepLabel: 'Previewing edits in Monitor',
          verified: true,
        },
      ],
      targets: [target],
      surfaces: ['monitor'],
      rejectedKinds: [],
    };
  }

  if (input.operations && input.operations.length > 0) {
    const clipSet = toSet(input.snapshot?.clipIds);
    const rejectedKinds: string[] = [];
    const steps: ValidatedOperationStep[] = [];
    const targets: JoyAgentTarget[] = [];
    const surfaces: JoyAgentRunTargetSurface[] = [];
    const seenStepKeys = new Set<string>();

    for (const op of input.operations) {
      if (!OPERATION_KINDS.has(op.kind)) {
        rejectedKinds.push(op.kind);
        continue;
      }

      const opTargets = targetsForJoyCodeOperations([op]).slice(1);
      const target = opTargets[0];
      if (target === undefined) {
        rejectedKinds.push(op.kind);
        continue;
      }

      const surface = semanticSurfaceForTarget(target);
      const referencedClipId =
        op.kind.startsWith('timeline.') && typeof op.clipId === 'string'
          ? op.clipId
          : op.kind.startsWith('caption.') && typeof op.captionClipId === 'string'
            ? op.captionClipId
            : undefined;
      const missingInSnapshot =
        referencedClipId !== undefined && clipSet !== undefined && !clipSet.has(referencedClipId);
      const stepLabel =
        OPERATION_STEP_LABELS[op.kind] ??
        `Applying ${op.kind} in ${semanticSurfaceSpec(surface).label}`;

      if (missingInSnapshot) {
        steps.push({
          surface,
          target,
          operationKind: op.kind,
          stepLabel,
          verified: false,
          diagnosticCode: 'unverified-target',
          diagnosticReason: `Referenced clip "${referencedClipId}" does not exist in snapshot.`,
        });
        continue;
      }

      const key = `${surface}:${op.kind}:${target.entity?.id ?? ''}`;
      if (seenStepKeys.has(key)) continue;
      seenStepKeys.add(key);

      steps.push({
        surface,
        target,
        operationKind: op.kind,
        stepLabel,
        verified: true,
      });
      targets.push(target);
      if (surfaces[surfaces.length - 1] !== surface) {
        surfaces.push(surface);
      }
    }

    if (steps.length === 0) {
      return {
        accepted: false,
        reason: rejectedKinds.length > 0 ? 'unknown-operation-kind' : 'empty-dispatch',
        steps: [],
        targets: targetsForUncommittedJoyCodeActivity(),
        surfaces: [],
        rejectedKinds,
      };
    }

    return {
      accepted: true,
      steps,
      targets,
      surfaces,
      rejectedKinds,
    };
  }

  if (typeof input.toolName === 'string' && input.toolName.length > 0) {
    const mappedTool = TOOL_TARGETS[input.toolName];
    if (!mappedTool) {
      return {
        accepted: false,
        reason: 'unknown-tool',
        steps: [],
        targets: targetsForUncommittedJoyCodeActivity(),
        surfaces: [],
        rejectedKinds: [input.toolName],
      };
    }
    const resolvedTargets = mapAgentToolToTargets(
      {
        tool: input.toolName,
        ...(input.entityIds === undefined ? {} : { entityIds: input.entityIds }),
      },
      input.snapshot,
    );
    const primaryTarget = resolvedTargets[0] ?? {
      panelId: mappedTool.panelId,
      ...(mappedTool.sectionId === undefined ? {} : { sectionId: mappedTool.sectionId }),
    };
    const surface = semanticSurfaceForTarget(primaryTarget);
    const stepLabel =
      TOOL_STEP_LABELS[input.toolName] ?? `Inspecting ${semanticSurfaceSpec(surface).label}`;

    return {
      accepted: true,
      steps: [
        {
          surface,
          target: primaryTarget,
          operationKind: `tool.${input.toolName}`,
          stepLabel,
          verified: true,
        },
      ],
      targets: resolvedTargets,
      surfaces: [surface],
      rejectedKinds: [],
    };
  }

  return {
    accepted: false,
    reason: 'empty-dispatch',
    steps: [],
    targets: targetsForUncommittedJoyCodeActivity(),
    surfaces: [],
    rejectedKinds: [],
  };
}
