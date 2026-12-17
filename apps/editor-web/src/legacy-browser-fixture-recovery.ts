/** Read-only analysis of supplied browser capture data. This is not a migration gate. */
import { LocalProjectPersistence } from '@joy-media/project-persistence';
import type {
  PersistenceAdapter,
  ProjectStore,
  StoredSnapshot,
  StoredTransaction,
} from '@joy-media/project-persistence';
import type { VisualObjectCommand } from '@joy-media/property-system';
import {
  artifactAdapter,
  CREATIVE_ARTIFACT_LOG_KEY,
  graphAdapter,
  LOOK_INSTANCES_LOG_KEY,
  lookInstancesAdapter,
  timelineAdapter,
  TIMELINE_PROJECT_LOG_KEY,
  visualObjectAdapter,
  VISUAL_OBJECT_PROJECT_LOG_KEY,
  WORKFLOW_GRAPH_LOG_KEY,
} from './editor-session.js';
import { MOTION_SCENE_LOG_KEY, motionSceneAdapter } from './legacy-studio-recovery.js';
import type { SceneCommand } from './motion-scene-commands.js';

// Only commands understood by the released capture format may be replayed.
// Newer commands must remain excluded until authentic legacy evidence supports them.
const VISUAL_COMMAND_TYPES: Partial<Record<VisualObjectCommand['type'], true>> = {
  'asset.registerGenerated': true,
  'asset.unregisterGenerated': true,
  'object.setTransformProperty': true,
  'object.setCrop': true,
  'marker.add': true,
  'marker.remove': true,
  'composition.setActiveCamera': true,
  'camera.create': true,
  'camera.remove': true,
  'camera.setFieldOfView': true,
  'htmlScene.create': true,
  'htmlScene.remove': true,
  'image.create': true,
  'image.remove': true,
  'color.setGrade': true,
  'caption.setClipStyle': true,
  'caption.setSegmentText': true,
  'caption.setSegmentTiming': true,
  'caption.setWordTiming': true,
  'caption.addSegment': true,
  'caption.removeSegment': true,
  'caption.setStyle': true,
  'caption.replaceDocument': true,
  'object.replaceAnimation': true,
  'object.setParent': true,
  'object.setExpression': true,
  'object.setSpatialPath': true,
  'effect.add': true,
  'effect.remove': true,
  'effect.reorder': true,
  'effect.toggle': true,
  'effect.setParam': true,
  'effect.replaceAnimation': true,
  'effect.clearAll': true,
  'effect.replaceAll': true,
  'effect.replace': true,
  'propertyAnimation.replace': true,
  'propertyAnimation.enable': true,
  'propertyAnimation.disable': true,
  'propertyAnimation.setKey': true,
  'propertyAnimation.removeKey': true,
  'propertyAnimation.restoreState': true,
};

const MOTION_COMMAND_TYPES: Record<SceneCommand['type'], true> = {
  'scene.addLayer': true,
  'scene.removeLayer': true,
  'scene.moveLayer': true,
  'scene.setLayerTransform': true,
  'scene.setLayerProperty': true,
  'scene.setLayerTypography': true,
  'scene.setLayerText': true,
  'scene.setLayerFills': true,
  'scene.setLayerStrokes': true,
  'scene.setLayerShadows': true,
  'scene.setLayerBorderRadius': true,
  'scene.setLayerVisibility': true,
  'scene.setLayerLocked': true,
  'scene.setSceneBackground': true,
  'scene.setDocumentDimensions': true,
  'scene.setDocumentDuration': true,
  'scene.setLayerAnimations': true,
};

interface SuppliedCapture {
  readonly provenance: { readonly kind: 'fixture-only' };
  readonly localStorage: readonly { readonly key: string; readonly value: string }[];
}

type DocumentResult =
  | {
      readonly storageKey: string;
      readonly projectId: string;
      readonly status: 'recovered';
      readonly project: unknown;
      readonly revision: number;
      /** These entries have integrity checks, but no retained base for semantic replay. */
      readonly unreplayedEarlierTransactions: number;
    }
  | {
      readonly storageKey: string;
      readonly projectId: string;
      readonly status: 'invalid';
      readonly reason: string;
    }
  | {
      readonly storageKey: string;
      readonly projectId: string;
      readonly status: 'unsupported';
      readonly reason: 'released-semantics-unverified';
    };

interface LogIssue {
  readonly storageKey: string;
  readonly code: 'duplicate-key' | 'invalid-json' | 'invalid-project-map' | 'journal-present';
}

/**
 * Replays each supplied known log from its retained snapshots using the actual
 * domain adapters. Input strings and OPFS bytes stay in `source`, untouched.
 * Missing keys and pre-snapshot transactions cannot prove source completeness.
 */
export function recoverLegacyBrowserFixture<T extends SuppliedCapture>(source: T) {
  const documents: DocumentResult[] = [];
  const issues: LogIssue[] = [];
  const counts = new Map<string, number>();
  for (const { key } of source.localStorage) counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const [key, count] of counts) {
    if (count > 1) issues.push({ storageKey: key, code: 'duplicate-key' });
    if (key.startsWith('joy-media.editor-compound-write.v1:')) {
      issues.push({ storageKey: key, code: 'journal-present' });
    }
  }

  for (const { key, value } of source.localStorage) {
    if ((counts.get(key) ?? 0) !== 1 || !isKnownLog(key)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      issues.push({ storageKey: key, code: 'invalid-json' });
      continue;
    }
    if (!isRecord(parsed) || !isRecord(parsed.projects)) {
      issues.push({ storageKey: key, code: 'invalid-project-map' });
      continue;
    }
    for (const [projectId, row] of Object.entries(parsed.projects)) {
      switch (key) {
        case TIMELINE_PROJECT_LOG_KEY:
          documents.push(recoverLegacyLogRow(key, projectId, row, timelineAdapter));
          break;
        case VISUAL_OBJECT_PROJECT_LOG_KEY:
          documents.push(recoverLegacyLogRow(key, projectId, row, visualObjectAdapter));
          break;
        case WORKFLOW_GRAPH_LOG_KEY:
          documents.push(recoverLegacyLogRow(key, projectId, row, graphAdapter));
          break;
        case CREATIVE_ARTIFACT_LOG_KEY:
          documents.push(recoverLegacyLogRow(key, projectId, row, artifactAdapter));
          break;
        case LOOK_INSTANCES_LOG_KEY:
          documents.push(recoverLegacyLogRow(key, projectId, row, lookInstancesAdapter, true));
          break;
        case MOTION_SCENE_LOG_KEY:
          documents.push(recoverLegacyLogRow(key, projectId, row, motionSceneAdapter));
          break;
      }
    }
  }
  return {
    source,
    scope: 'supplied-fixture-only' as const,
    replayAdapter: 'current-worktree' as const,
    migrationEligible: false as const,
    documents,
    issues,
  };
}

export function recoverLegacyLogRow<P, T>(
  storageKey: string,
  projectId: string,
  row: unknown,
  adapter: PersistenceAdapter<P, T>,
  snapshotOnly = false,
): DocumentResult {
  const invalid = (reason: string): DocumentResult => ({
    storageKey,
    projectId,
    status: 'invalid',
    reason,
  });
  if (
    projectId.length === 0 ||
    !isRecord(row) ||
    !Array.isArray(row.snapshots) ||
    !Array.isArray(row.transactions) ||
    row.snapshots.length === 0 ||
    !row.snapshots.every(isSnapshot) ||
    !row.transactions.every(isTransaction)
  )
    return invalid('invalid-log-record');

  const snapshots = [...row.snapshots].sort((a, b) => a.revision - b.revision);
  const transactions = row.transactions;
  // Released spike timelines use v0; the other five document logs use v1.
  const expectedSchemaVersion = storageKey === TIMELINE_PROJECT_LOG_KEY ? 0 : 1;
  if (snapshots.some((entry) => entry.schemaVersion !== expectedSchemaVersion)) {
    return invalid('unsupported-schema-version');
  }
  if (snapshotOnly && transactions.length > 0) return invalid('unexpected-transaction');
  if (transactions.some((entry) => !hasRecognizedCommands(storageKey, entry.payload))) {
    return invalid('unsupported-command');
  }
  if (
    snapshots.some(
      (entry, index) => index > 0 && entry.revision === snapshots[index - 1]!.revision,
    ) ||
    transactions.some(
      (entry, index) => index > 0 && entry.revision <= transactions[index - 1]!.revision,
    )
  )
    return invalid('ambiguous-revision-order');
  if ([...snapshots, ...transactions].some((entry) => checksum(entry.payload) !== entry.checksum)) {
    return invalid('checksum-mismatch');
  }

  const firstRevision = snapshots[0]!.revision;
  if (
    transactions.some(
      (entry) =>
        entry.revision > firstRevision && hasChangedReleasedSemantics(storageKey, entry.payload),
    )
  ) {
    return {
      storageKey,
      projectId,
      status: 'unsupported',
      reason: 'released-semantics-unverified',
    };
  }

  const checkedAdapter: PersistenceAdapter<P, T> = {
    ...adapter,
    validate: (project) => {
      if (adapter.projectId(project) !== projectId) {
        return [
          { code: 'PROJECT_ID_MISMATCH', message: 'recovered project id does not match its log' },
        ];
      }
      if (adapter.schemaVersion(project) !== expectedSchemaVersion) {
        return [
          { code: 'UNSUPPORTED_SCHEMA_VERSION', message: 'document schema version is unsupported' },
        ];
      }
      return adapter.validate(project);
    },
  };
  const unreplayedEarlierTransactions = transactions.filter(
    (entry) => entry.revision <= firstRevision,
  ).length;
  let finalProject: P | undefined;
  let finalRevision = firstRevision;
  for (const [index, current] of snapshots.entries()) {
    const next = snapshots[index + 1];
    const segment = transactions.filter(
      (entry) =>
        entry.revision > current.revision &&
        (next === undefined || entry.revision <= next.revision),
    );
    let revision = current.revision;
    for (const entry of segment) {
      if (entry.revision !== revision + 1) return invalid('revision-gap');
      revision = entry.revision;
    }
    if (next !== undefined && next.revision > revision + 1) return invalid('revision-gap');

    // The reader receives only cloned, supplied values and cannot write anywhere.
    const snapshot = structuredClone(current) as StoredSnapshot<P>;
    const entries = structuredClone(segment) as StoredTransaction<T>[];
    const store: ProjectStore<P, T> = {
      snapshots: () => [snapshot],
      transactions: () => entries,
      listProjectIds: () => [projectId],
      writeSnapshot: () => {
        throw new Error('fixture replay is read-only');
      },
      writeTransaction: () => {
        throw new Error('fixture replay is read-only');
      },
      deleteProject: () => {
        throw new Error('fixture replay is read-only');
      },
    };
    try {
      const recovered = new LocalProjectPersistence(store, checkedAdapter).recover(projectId);
      if (recovered.recoveredWithWarnings) return invalid('replay-failed');
      // A snapshot written at the same revision as a transaction is its checkpoint.
      if (
        next !== undefined &&
        recovered.revision === next.revision &&
        !equalJson(recovered.project, next.payload)
      ) {
        return invalid('snapshot-transaction-mismatch');
      }
      finalProject = recovered.project;
      finalRevision = recovered.revision;
    } catch {
      return invalid('replay-failed');
    }
  }
  return {
    storageKey,
    projectId,
    status: 'recovered',
    project: finalProject,
    revision: finalRevision,
    unreplayedEarlierTransactions,
  };
}

interface LogEntry {
  readonly revision: number;
  readonly payload: unknown;
  readonly checksum: string;
}
interface Snapshot extends LogEntry {
  readonly schemaVersion: number;
}

function isTransaction(value: unknown): value is LogEntry {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.revision) &&
    (value.revision as number) >= 0 &&
    Object.hasOwn(value, 'payload') &&
    typeof value.checksum === 'string'
  );
}

function isSnapshot(value: unknown): value is Snapshot {
  return (
    isTransaction(value) &&
    isRecord(value) &&
    Number.isSafeInteger(value.schemaVersion) &&
    (value.schemaVersion as number) >= 0
  );
}

function isKnownLog(key: string): boolean {
  return (
    key === TIMELINE_PROJECT_LOG_KEY ||
    key === VISUAL_OBJECT_PROJECT_LOG_KEY ||
    key === WORKFLOW_GRAPH_LOG_KEY ||
    key === CREATIVE_ARTIFACT_LOG_KEY ||
    key === LOOK_INSTANCES_LOG_KEY ||
    key === MOTION_SCENE_LOG_KEY
  );
}

function hasRecognizedCommands(storageKey: string, payload: unknown): boolean {
  if (storageKey === MOTION_SCENE_LOG_KEY) {
    return hasMotionCommandShape(payload);
  }
  if (storageKey === VISUAL_OBJECT_PROJECT_LOG_KEY) {
    return (
      isRecord(payload) &&
      Array.isArray(payload.commands) &&
      payload.commands.length > 0 &&
      payload.commands.every(
        (command: unknown) =>
          isRecord(command) &&
          typeof command.type === 'string' &&
          Object.hasOwn(VISUAL_COMMAND_TYPES, command.type) &&
          isRecord(command.payload),
      )
    );
  }
  return true;
}

// The current adapters are not byte-identical to the shipped 2f8a793f code.
// Refuse known divergent commands until release-faithful replay is available.
function hasChangedReleasedSemantics(storageKey: string, payload: unknown): boolean {
  if (!isRecord(payload) || !Array.isArray(payload.commands)) return false;
  return payload.commands.some((command: unknown) => {
    if (!isRecord(command)) return false;
    if (storageKey === TIMELINE_PROJECT_LOG_KEY) {
      return (
        command.type === 'timeline.setClipAsset' ||
        command.type === 'timeline.setTrackSolo' ||
        (command.type === 'timeline.setTrackLocked' &&
          (!isRecord(command.payload) || typeof command.payload.locked !== 'boolean'))
      );
    }
    return (
      storageKey === VISUAL_OBJECT_PROJECT_LOG_KEY && command.type === 'propertyAnimation.setKey'
    );
  });
}

/** Minimum envelope checks before the released motion adapter's permissive no-op cases. */
function hasMotionCommandShape(command: unknown): boolean {
  if (
    !isRecord(command) ||
    typeof command.type !== 'string' ||
    !Object.hasOwn(MOTION_COMMAND_TYPES, command.type) ||
    !isRecord(command.payload)
  )
    return false;
  const payload = command.payload;
  const hasLayerId = typeof payload.layerId === 'string' && payload.layerId.length > 0;
  const isFiniteNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
  switch (command.type) {
    case 'scene.addLayer':
      return (
        isRecord(payload.layer) &&
        (payload.index === undefined || Number.isSafeInteger(payload.index))
      );
    case 'scene.removeLayer':
      return hasLayerId;
    case 'scene.moveLayer':
      return hasLayerId && Number.isSafeInteger(payload.newIndex);
    case 'scene.setLayerTransform':
      return hasLayerId && isRecord(payload.transform);
    case 'scene.setLayerProperty':
      return (
        hasLayerId &&
        typeof payload.property === 'string' &&
        payload.property.length > 0 &&
        Object.hasOwn(payload, 'value')
      );
    case 'scene.setLayerTypography':
      return hasLayerId && isRecord(payload.typography);
    case 'scene.setLayerText':
      return hasLayerId && typeof payload.text === 'string';
    case 'scene.setLayerFills':
      return hasLayerId && Array.isArray(payload.fills);
    case 'scene.setLayerStrokes':
      return hasLayerId && Array.isArray(payload.strokes);
    case 'scene.setLayerShadows':
      return hasLayerId && Array.isArray(payload.shadows);
    case 'scene.setLayerBorderRadius':
      return (
        hasLayerId &&
        Array.isArray(payload.borderRadius) &&
        payload.borderRadius.length === 4 &&
        payload.borderRadius.every(isFiniteNumber)
      );
    case 'scene.setLayerVisibility':
      return hasLayerId && typeof payload.visible === 'boolean';
    case 'scene.setLayerLocked':
      return hasLayerId && typeof payload.locked === 'boolean';
    case 'scene.setSceneBackground':
      return isRecord(payload.background);
    case 'scene.setDocumentDimensions':
      return isFiniteNumber(payload.width) && isFiniteNumber(payload.height);
    case 'scene.setDocumentDuration':
      return isFiniteNumber(payload.durationMs);
    case 'scene.setLayerAnimations':
      return hasLayerId && Array.isArray(payload.animations);
    default:
      return false;
  }
}

// The released log format uses FNV-1a over JSON's UTF-16 code units.
function checksum(value: unknown): string {
  const text = JSON.stringify(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function equalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => equalJson(item, right[index]))
    );
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && equalJson(left[key], right[key]))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
