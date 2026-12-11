import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { isExecutionReceipt, type ExecutionReceipt } from '../execution-receipt.js';

/**
 * Safe, bounded references to entities changed by the most recently committed
 * JOY edit. These are context hints only: they are neither a writer capability
 * nor a substitute for resolving the current canonical project before a run.
 */
export const JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_VERSION = 1 as const;
export const JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT = 24;

const MAX_OPAQUE_ID_CHARS = 128;
const MAX_LABEL_CHARS = 64;
// The composer uses these words to bind a follow-up to a single recent edit.
// Include the common colloquial Persian form alongside the formal alternatives.
const CONVERSATION_REFERENCE_WORD =
  /\b(?:that|this|same|previous|it)\b|(?<![\p{L}\p{M}])(?:همان|همین|این|آن|قبلی|اون|همون|همونو|همینو)(?![\p{L}\p{M}])/iu;
const UNSAFE_VALUE =
  /(?:bearer\s+|sk-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,}|https?:\/\/|ftp:\/\/|blob:|data:|file:|opfs:|(?:[A-Za-z]:[\\/]|\\\\)[^\s]+|\/(?:Users|home|opt|tmp|var|etc)\/|(?:api[_-]?key|authorization|secret|token|password|credential|private[_-]?key)\s*[:=]?)/i;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._:=-]{0,127}$/;

/**
 * This finite list deliberately omits document names, text content, asset
 * display names, plugin data and provenance. Those fields can contain user
 * input, provider output, paths, URLs or credentials and are not valid
 * conversational identity.
 */
export const JOY_AGENT_CONVERSATION_ENTITY_KINDS = [
  'timeline-composition',
  'timeline-track',
  'timeline-video-clip',
  'timeline-composition-clip',
  'visual-composition',
  'visual-track',
  'visual-video-clip',
  'visual-composition-clip',
  'visual-caption-clip',
  'visual-text',
  'visual-image',
  'visual-shape',
  'visual-null',
  'visual-camera',
  'visual-html-scene',
  'asset-video',
  'asset-audio',
  'asset-image',
  'asset-lut',
  'asset-other',
  'caption-document',
  'marker',
  'chapter-marker',
  'transition',
  'property-animation',
  'audio-clip',
  'audio-bus',
  'audio-effect',
] as const;

export type JoyAgentConversationEntityKind = (typeof JOY_AGENT_CONVERSATION_ENTITY_KINDS)[number];

/** Whether composer text explicitly refers to a recent conversational edit. */
export function isJoyAgentConversationReferenceFollowUp(value: string): boolean {
  return CONVERSATION_REFERENCE_WORD.test(value);
}

export interface JoyAgentConversationEntityReference {
  readonly version: typeof JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_VERSION;
  /** The timeline document ID bound into the durable host receipt. */
  readonly projectId: string;
  /** Opaque host receipt identity, never a model-supplied plan ID. */
  readonly executionId: string;
  /** The verified result revision recorded by the host receipt. */
  readonly resultRevision: string;
  readonly entityId: string;
  readonly entityKind: JoyAgentConversationEntityKind;
  /** A closed, host-owned label; never a project title/name/text field. */
  readonly label: string;
}

/** The current editor has separate canonical timeline and visual documents. */
export interface JoyAgentConversationEntitySource {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
}

export type JoyAgentConversationEntityClarificationCode =
  | 'JOY_AGENT_CONVERSATION_REFERENCE_RECEIPT_UNAVAILABLE'
  | 'JOY_AGENT_CONVERSATION_REFERENCE_PROJECT_MISMATCH'
  | 'JOY_AGENT_CONVERSATION_REFERENCE_MISSING_OR_DELETED'
  | 'JOY_AGENT_CONVERSATION_REFERENCE_AMBIGUOUS';

/**
 * Fixed host wording safe to render locally or send as a bounded planner
 * diagnostic. It deliberately contains no entity name, user prompt, provider
 * response or project metadata.
 */
export interface JoyAgentConversationEntityClarification {
  readonly version: typeof JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_VERSION;
  readonly code: JoyAgentConversationEntityClarificationCode;
  readonly message: string;
  /** Only safe opaque IDs from a canonical receipt; never an arbitrary input. */
  readonly entityIds: readonly string[];
  /** Number of receipt IDs that cannot be safely represented in this result. */
  readonly omittedEntityCount: number;
}

export type JoyAgentConversationEntityReferenceDerivation =
  | {
      readonly kind: 'references';
      readonly references: readonly JoyAgentConversationEntityReference[];
      readonly omittedEntityCount: number;
    }
  | {
      readonly kind: 'clarification';
      /** Resolved references stay available for a future explicit selection. */
      readonly references: readonly JoyAgentConversationEntityReference[];
      readonly clarification: JoyAgentConversationEntityClarification;
    };

export type JoyAgentConversationEntityReferenceResolution =
  | { readonly kind: 'resolved'; readonly reference: JoyAgentConversationEntityReference }
  | {
      readonly kind: 'clarification';
      readonly clarification: JoyAgentConversationEntityClarification;
    };

interface EntityCandidate {
  readonly id: string;
  readonly kind: JoyAgentConversationEntityKind;
}

const ENTITY_LABELS: Readonly<Record<JoyAgentConversationEntityKind, string>> = {
  'timeline-composition': 'Timeline composition',
  'timeline-track': 'Timeline track',
  'timeline-video-clip': 'Timeline video clip',
  'timeline-composition-clip': 'Timeline composition clip',
  'visual-composition': 'Visual composition',
  'visual-track': 'Visual track',
  'visual-video-clip': 'Visual video clip',
  'visual-composition-clip': 'Visual composition clip',
  'visual-caption-clip': 'Caption clip',
  'visual-text': 'Text layer',
  'visual-image': 'Image layer',
  'visual-shape': 'Shape layer',
  'visual-null': 'Null layer',
  'visual-camera': 'Camera layer',
  'visual-html-scene': 'Scene layer',
  'asset-video': 'Video asset',
  'asset-audio': 'Audio asset',
  'asset-image': 'Image asset',
  'asset-lut': 'LUT asset',
  'asset-other': 'Other asset',
  'caption-document': 'Caption document',
  marker: 'Marker',
  'chapter-marker': 'Chapter marker',
  transition: 'Transition',
  'property-animation': 'Property animation',
  'audio-clip': 'Audio clip',
  'audio-bus': 'Audio bus',
  'audio-effect': 'Audio effect',
};

const CLARIFICATION_MESSAGES: Readonly<
  Record<JoyAgentConversationEntityClarificationCode, string>
> = {
  JOY_AGENT_CONVERSATION_REFERENCE_RECEIPT_UNAVAILABLE:
    'JOY cannot safely identify the previous edit. Select an existing item before continuing.',
  JOY_AGENT_CONVERSATION_REFERENCE_PROJECT_MISMATCH:
    'The previous edit belongs to a different project. Select an item in the current project before continuing.',
  JOY_AGENT_CONVERSATION_REFERENCE_MISSING_OR_DELETED:
    'A previously edited item is no longer available. Select an existing item before continuing.',
  JOY_AGENT_CONVERSATION_REFERENCE_AMBIGUOUS:
    'JOY cannot safely determine which previous item to use. Select one item before continuing.',
};

/**
 * Derive session-local conversational entity hints from one canonical,
 * committed receipt and the current editor documents. The receipt is the
 * provenance authority; project fields merely prove that its opaque IDs still
 * name one unambiguous current entity.
 */
export function deriveJoyAgentConversationEntityReferences(
  receipt: unknown,
  source: JoyAgentConversationEntitySource,
): JoyAgentConversationEntityReferenceDerivation {
  if (!isExecutionReceipt(receipt) || !hasSafeReceiptIdentity(receipt))
    return clarificationResult('JOY_AGENT_CONVERSATION_REFERENCE_RECEIPT_UNAVAILABLE', [], 0, []);
  if (!isSafeOpaqueId(source.timeline.id) || receipt.projectId !== source.timeline.id)
    return clarificationResult(
      'JOY_AGENT_CONVERSATION_REFERENCE_PROJECT_MISMATCH',
      safeReceiptEntityIds(receipt),
      receipt.changedEntityIds.length,
      [],
    );

  const references: JoyAgentConversationEntityReference[] = [];
  const missingOrDeleted: string[] = [];
  const ambiguous: string[] = [];
  let omittedEntityCount = 0;

  for (const entityId of receipt.changedEntityIds) {
    if (!isSafeOpaqueId(entityId)) {
      omittedEntityCount += 1;
      continue;
    }
    const candidates = entityCandidates(source, entityId);
    if (candidates.length === 0) {
      omittedEntityCount += 1;
      if (missingOrDeleted.length < JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT)
        missingOrDeleted.push(entityId);
      continue;
    }
    if (candidates.length !== 1) {
      omittedEntityCount += 1;
      if (ambiguous.length < JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT)
        ambiguous.push(entityId);
      continue;
    }
    if (references.length >= JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT) {
      omittedEntityCount += 1;
      continue;
    }
    references.push(referenceFromCandidate(receipt, candidates[0]!));
  }

  if (ambiguous.length > 0)
    return clarificationResult(
      'JOY_AGENT_CONVERSATION_REFERENCE_AMBIGUOUS',
      ambiguous,
      omittedEntityCount,
      references,
    );
  if (missingOrDeleted.length > 0)
    return clarificationResult(
      'JOY_AGENT_CONVERSATION_REFERENCE_MISSING_OR_DELETED',
      missingOrDeleted,
      omittedEntityCount,
      references,
    );

  return Object.freeze({
    kind: 'references' as const,
    references: freezeReferences(references),
    omittedEntityCount,
  });
}

/**
 * Re-check a stored bounded reference against the current canonical project
 * immediately before it is used. A deleted or changed entity yields only a
 * fixed clarification result; stale identifiers never become tool arguments.
 */
export function resolveJoyAgentConversationEntityReference(
  value: unknown,
  source: JoyAgentConversationEntitySource,
): JoyAgentConversationEntityReferenceResolution {
  if (!isJoyAgentConversationEntityReference(value))
    return frozenClarification('JOY_AGENT_CONVERSATION_REFERENCE_RECEIPT_UNAVAILABLE', [], 0);
  if (!isSafeOpaqueId(source.timeline.id) || value.projectId !== source.timeline.id)
    return frozenClarification('JOY_AGENT_CONVERSATION_REFERENCE_PROJECT_MISMATCH', [], 1);
  const matches = entityCandidates(source, value.entityId).filter(
    (candidate) => candidate.kind === value.entityKind,
  );
  if (matches.length === 1)
    return Object.freeze({ kind: 'resolved' as const, reference: freezeReference(value) });
  if (matches.length > 1)
    return frozenClarification('JOY_AGENT_CONVERSATION_REFERENCE_AMBIGUOUS', [value.entityId], 1);
  return frozenClarification(
    'JOY_AGENT_CONVERSATION_REFERENCE_MISSING_OR_DELETED',
    [value.entityId],
    1,
  );
}

/** Validate a persisted or cross-component hint before it reaches new model context. */
export function isJoyAgentConversationEntityReference(
  value: unknown,
): value is JoyAgentConversationEntityReference {
  if (!isRecord(value)) return false;
  if (
    !hasExactKeys(value, [
      'version',
      'projectId',
      'executionId',
      'resultRevision',
      'entityId',
      'entityKind',
      'label',
    ])
  )
    return false;
  if (
    value.version !== JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_VERSION ||
    !isSafeOpaqueId(value.projectId) ||
    !isSafeOpaqueId(value.executionId) ||
    !isSafeOpaqueId(value.resultRevision) ||
    !isSafeOpaqueId(value.entityId) ||
    typeof value.entityKind !== 'string' ||
    !isConversationEntityKind(value.entityKind) ||
    typeof value.label !== 'string' ||
    value.label.length > MAX_LABEL_CHARS
  )
    return false;
  return value.label === ENTITY_LABELS[value.entityKind];
}

function clarificationResult(
  code: JoyAgentConversationEntityClarificationCode,
  entityIds: readonly string[],
  omittedEntityCount: number,
  references: readonly JoyAgentConversationEntityReference[],
): JoyAgentConversationEntityReferenceDerivation {
  return Object.freeze({
    kind: 'clarification' as const,
    references: freezeReferences(references),
    clarification: createClarification(code, entityIds, omittedEntityCount),
  });
}

function frozenClarification(
  code: JoyAgentConversationEntityClarificationCode,
  entityIds: readonly string[],
  omittedEntityCount: number,
): JoyAgentConversationEntityReferenceResolution {
  return Object.freeze({
    kind: 'clarification' as const,
    clarification: createClarification(code, entityIds, omittedEntityCount),
  });
}

function createClarification(
  code: JoyAgentConversationEntityClarificationCode,
  entityIds: readonly string[],
  omittedEntityCount: number,
): JoyAgentConversationEntityClarification {
  const safeIds = entityIds
    .filter(isSafeOpaqueId)
    .slice(0, JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT);
  return Object.freeze({
    version: JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_VERSION,
    code,
    message: CLARIFICATION_MESSAGES[code],
    entityIds: Object.freeze([...safeIds]),
    omittedEntityCount: Number.isSafeInteger(omittedEntityCount)
      ? Math.max(0, omittedEntityCount)
      : 0,
  });
}

function referenceFromCandidate(
  receipt: ExecutionReceipt,
  candidate: EntityCandidate,
): JoyAgentConversationEntityReference {
  return freezeReference({
    version: JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_VERSION,
    projectId: receipt.projectId,
    executionId: receipt.executionId,
    resultRevision: receipt.resultRevision,
    entityId: candidate.id,
    entityKind: candidate.kind,
    label: ENTITY_LABELS[candidate.kind],
  });
}

function freezeReferences(
  references: readonly JoyAgentConversationEntityReference[],
): readonly JoyAgentConversationEntityReference[] {
  return Object.freeze(
    references
      .filter(isJoyAgentConversationEntityReference)
      .slice(0, JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT)
      .map(freezeReference),
  );
}

function freezeReference(
  reference: JoyAgentConversationEntityReference,
): JoyAgentConversationEntityReference {
  return Object.freeze({
    version: JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_VERSION,
    projectId: reference.projectId,
    executionId: reference.executionId,
    resultRevision: reference.resultRevision,
    entityId: reference.entityId,
    entityKind: reference.entityKind,
    label: reference.label,
  });
}

function hasSafeReceiptIdentity(receipt: ExecutionReceipt): boolean {
  return (
    isSafeOpaqueId(receipt.projectId) &&
    isSafeOpaqueId(receipt.executionId) &&
    isSafeOpaqueId(receipt.resultRevision)
  );
}

function safeReceiptEntityIds(receipt: ExecutionReceipt): readonly string[] {
  return receipt.changedEntityIds
    .filter(isSafeOpaqueId)
    .slice(0, JOY_AGENT_CONVERSATION_ENTITY_REFERENCE_MAX_COUNT);
}

function entityCandidates(
  source: JoyAgentConversationEntitySource,
  entityId: string,
): readonly EntityCandidate[] {
  const candidates: EntityCandidate[] = [];
  const add = (id: unknown, kind: JoyAgentConversationEntityKind): void => {
    if (id === entityId && isSafeOpaqueId(id)) candidates.push({ id, kind });
  };

  for (const composition of Object.values(source.timeline.compositions)) {
    if (composition.id !== undefined) add(composition.id, 'timeline-composition');
    for (const track of composition.tracks) {
      add(track.id, 'timeline-track');
      for (const clip of track.clips) {
        if (clip.kind === 'video') add(clip.id, 'timeline-video-clip');
        else if (clip.kind === 'composition') add(clip.id, 'timeline-composition-clip');
      }
    }
  }

  for (const composition of Object.values(source.visual.compositions)) {
    if (composition.id !== undefined) add(composition.id, 'visual-composition');
    for (const track of composition.tracks) {
      add(track.id, 'visual-track');
      for (const clip of track.clips) {
        if (clip.kind === 'video') add(clip.id, 'visual-video-clip');
        else if (clip.kind === 'composition') add(clip.id, 'visual-composition-clip');
        else if (clip.kind === 'caption') add(clip.id, 'visual-caption-clip');
      }
    }
  }

  const visualObject = source.visual.visualObjects[entityId];
  if (visualObject?.id === entityId) {
    switch (visualObject.kind) {
      case 'text':
        add(visualObject.id, 'visual-text');
        break;
      case 'image':
        add(visualObject.id, 'visual-image');
        break;
      case 'shape':
        add(visualObject.id, 'visual-shape');
        break;
      case 'null':
        add(visualObject.id, 'visual-null');
        break;
      case 'camera':
        add(visualObject.id, 'visual-camera');
        break;
      case 'html-scene':
        add(visualObject.id, 'visual-html-scene');
        break;
    }
  }

  const asset = source.visual.assets[entityId];
  if (asset?.id === entityId) {
    switch (asset.kind) {
      case 'video':
        add(asset.id, 'asset-video');
        break;
      case 'audio':
        add(asset.id, 'asset-audio');
        break;
      case 'image':
        add(asset.id, 'asset-image');
        break;
      case 'lut':
        add(asset.id, 'asset-lut');
        break;
      case 'other':
        add(asset.id, 'asset-other');
        break;
    }
  }

  const captionDocument = source.visual.captionDocuments[entityId];
  if (captionDocument?.id === entityId) add(captionDocument.id, 'caption-document');
  for (const marker of source.visual.markers) {
    if (marker.kind === 'chapter') add(marker.id, 'chapter-marker');
    else add(marker.id, 'marker');
  }
  for (const transition of source.visual.transitions ?? []) add(transition.id, 'transition');
  // Own-property checks only: a bare `!== undefined` on a record index reads
  // the prototype chain, so ids like `constructor` or `toString` would report
  // a phantom match and break this module's fail-closed contract.
  const propertyAnimations = source.visual.propertyAnimations;
  if (propertyAnimations !== undefined && Object.hasOwn(propertyAnimations, entityId))
    add(entityId, 'property-animation');
  const audioClips = source.visual.audio?.clips;
  if (audioClips !== undefined && Object.hasOwn(audioClips, entityId)) add(entityId, 'audio-clip');
  for (const bus of source.visual.audio?.buses ?? []) add(bus.id, 'audio-bus');
  for (const effect of source.visual.audio?.effects ?? []) add(effect.id, 'audio-effect');

  return Object.freeze(candidates);
}

function isConversationEntityKind(value: string): value is JoyAgentConversationEntityKind {
  return (JOY_AGENT_CONVERSATION_ENTITY_KINDS as readonly string[]).includes(value);
}

function isSafeOpaqueId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_OPAQUE_ID_CHARS &&
    OPAQUE_ID.test(value) &&
    !UNSAFE_VALUE.test(value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

export type JoyAgentMentionKind = 'asset' | 'clip' | 'range';

export interface JoyAgentMentionAttachedAsset {
  readonly assetId: string;
  readonly kind: string;
  readonly displayName: string;
}

export interface JoyAgentMentionCandidate {
  readonly id: string;
  readonly mentionKind: JoyAgentMentionKind;
  readonly entityId?: string;
  readonly label: string;
  readonly disambiguator: string;
  readonly duplicateName: boolean;
  readonly selected?: boolean;
  readonly startUs?: number;
  readonly endUs?: number;
  readonly insertText: string;
  readonly searchText: string;
}

export interface JoyAgentActiveMentionQuery {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly rawQuery: string;
  readonly kindFilter?: JoyAgentMentionKind;
  readonly searchQuery: string;
}

export type JoyAgentResolvedMention =
  | {
      readonly kind: 'asset';
      readonly id: string;
      readonly assetKind: string;
      readonly label: string;
      readonly rawToken: string;
    }
  | {
      readonly kind: 'clip';
      readonly id: string;
      readonly trackId: string;
      readonly startUs: number;
      readonly endUs: number;
      readonly label: string;
      readonly rawToken: string;
    }
  | {
      readonly kind: 'range';
      readonly startUs: number;
      readonly endUs: number;
      readonly label: string;
      readonly rawToken: string;
    };

export interface JoyAgentAmbiguousMention {
  readonly kind: 'asset' | 'clip';
  readonly query: string;
  readonly rawToken: string;
  readonly candidates: readonly {
    readonly id: string;
    readonly label: string;
    readonly disambiguator: string;
  }[];
}

export interface JoyAgentUnresolvedMention {
  readonly kind: JoyAgentMentionKind;
  readonly query: string;
  readonly rawToken: string;
}

export interface JoyAgentPromptMentionResolution {
  readonly mentions: readonly JoyAgentResolvedMention[];
  readonly ambiguous: readonly JoyAgentAmbiguousMention[];
  readonly unresolved: readonly JoyAgentUnresolvedMention[];
}

const MAX_MENTION_CANDIDATES = 64;
const MAX_MENTION_LABEL_CHARS = 80;
const MAX_TIMECODE_US = 24 * 60 * 60 * 1_000_000;

function stripMentionControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) out += value[i];
  }
  return out;
}

function sanitizeMentionLabel(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = stripMentionControlChars(value.normalize('NFC'))
    .replace(/[[\]#@]/g, ' ')
    .trim()
    .slice(0, MAX_MENTION_LABEL_CHARS);
  if (cleaned.length === 0 || UNSAFE_VALUE.test(cleaned)) return fallback;
  return cleaned;
}

export function formatMentionTimecode(timeUs: number): string {
  const clamped = Math.max(0, Math.round(timeUs));
  const totalMs = Math.round(clamped / 1000);
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  const msText = String(ms).padStart(3, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${msText}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${msText}`;
}

export function parseMentionTimecodeToUs(raw: string): number | undefined {
  const value = raw.trim();
  if (value.length === 0 || value.length > 32) return undefined;
  const usMatch = value.match(/^(\d+(?:\.\d+)?)us$/i);
  if (usMatch !== null) {
    const parsed = Math.round(Number(usMatch[1]));
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_TIMECODE_US
      ? parsed
      : undefined;
  }
  const secMatch = value.match(/^(\d+(?:\.\d+)?)s$/i);
  if (secMatch !== null) {
    const parsed = Math.round(Number(secMatch[1]) * 1_000_000);
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_TIMECODE_US
      ? parsed
      : undefined;
  }
  const tcMatch = value.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (tcMatch !== null) {
    const hours = tcMatch[1] === undefined ? 0 : Number(tcMatch[1]);
    const minutes = Number(tcMatch[2]);
    const seconds = Number(tcMatch[3]);
    const msText = (tcMatch[4] ?? '').padEnd(3, '0');
    const ms = Number(msText);
    if (minutes >= 60 || seconds >= 60) return undefined;
    const totalUs = (((hours * 60 + minutes) * 60 + seconds) * 1000 + ms) * 1000;
    return Number.isSafeInteger(totalUs) && totalUs >= 0 && totalUs <= MAX_TIMECODE_US
      ? totalUs
      : undefined;
  }
  return undefined;
}

function parseRangeInterval(
  raw: string,
): { readonly startUs: number; readonly endUs: number } | undefined {
  const parts = raw.split(/[-–]/);
  if (parts.length !== 2) return undefined;
  const startUs = parseMentionTimecodeToUs(parts[0]!);
  const endUs = parseMentionTimecodeToUs(parts[1]!);
  if (startUs === undefined || endUs === undefined || endUs <= startUs) return undefined;
  return { startUs, endUs };
}

function shortDisambiguatorId(id: string): string {
  const cleaned = id.replace(/^(?:folder-import-|joylib-)/, '');
  if (cleaned.length <= 10) return id;
  return `${cleaned.slice(0, 6)}…${cleaned.slice(-4)}`;
}

interface AssetMentionEntry {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
}

interface ClipMentionEntry {
  readonly id: string;
  readonly trackId: string;
  readonly startUs: number;
  readonly endUs: number;
  readonly label: string;
}

function collectAssetEntries(
  source: JoyAgentConversationEntitySource,
  attachedAssets: readonly JoyAgentMentionAttachedAsset[] = [],
): readonly AssetMentionEntry[] {
  const byId = new Map<string, AssetMentionEntry>();
  for (const asset of Object.values(source.visual.assets)) {
    if (!isSafeOpaqueId(asset.id)) continue;
    byId.set(asset.id, {
      id: asset.id,
      kind: asset.kind,
      label: sanitizeMentionLabel(asset.displayName, asset.id),
    });
  }
  for (const attached of attachedAssets) {
    if (!isSafeOpaqueId(attached.assetId) || byId.has(attached.assetId)) continue;
    byId.set(attached.assetId, {
      id: attached.assetId,
      kind: attached.kind,
      label: sanitizeMentionLabel(attached.displayName, attached.assetId),
    });
  }
  return [...byId.values()];
}

function collectClipEntries(source: JoyAgentConversationEntitySource): readonly ClipMentionEntry[] {
  const assetsById = new Map(
    Object.values(source.visual.assets).map((asset) => [asset.id, asset] as const),
  );
  const byId = new Map<string, ClipMentionEntry>();
  for (const composition of Object.values(source.timeline.compositions)) {
    for (const track of composition.tracks) {
      for (const clip of track.clips) {
        if (!isSafeOpaqueId(clip.id)) continue;
        const assetName =
          'assetId' in clip && typeof clip.assetId === 'string'
            ? assetsById.get(clip.assetId)?.displayName
            : undefined;
        const rawLabel =
          'label' in clip && typeof clip.label === 'string' && clip.label.trim().length > 0
            ? clip.label
            : (assetName ?? clip.id);
        byId.set(clip.id, {
          id: clip.id,
          trackId: track.id,
          startUs: Math.max(0, Math.round(clip.startUs)),
          endUs: Math.max(0, Math.round(clip.startUs + clip.durationUs)),
          label: sanitizeMentionLabel(rawLabel, clip.id),
        });
      }
    }
  }
  return [...byId.values()];
}

/**
 * Builds deterministic, duplicate-disambiguated `@asset`, `@clip`, and `@range`
 * autocomplete candidates from the live project and attached composer media.
 */
export function buildJoyAgentMentionCandidates(input: {
  readonly source: JoyAgentConversationEntitySource;
  readonly attachedAssets?: readonly JoyAgentMentionAttachedAsset[];
  readonly selectedClipIds?: readonly string[];
  readonly playheadUs?: number;
  readonly customRangeQuery?: string;
}): readonly JoyAgentMentionCandidate[] {
  const candidates: JoyAgentMentionCandidate[] = [];
  const selectedSet = new Set(input.selectedClipIds ?? []);

  const assets = collectAssetEntries(input.source, input.attachedAssets);
  const assetNameCounts = new Map<string, number>();
  for (const asset of assets) {
    const key = asset.label.toLowerCase();
    assetNameCounts.set(key, (assetNameCounts.get(key) ?? 0) + 1);
  }
  for (const asset of assets) {
    const duplicateName = (assetNameCounts.get(asset.label.toLowerCase()) ?? 0) > 1;
    const disambiguator = duplicateName
      ? `${asset.kind} · #${shortDisambiguatorId(asset.id)} (${asset.id})`
      : `${asset.kind} · #${shortDisambiguatorId(asset.id)}`;
    const insertText = `@asset[${asset.label}#${asset.id}]`;
    candidates.push(
      Object.freeze({
        id: `asset:${asset.id}`,
        mentionKind: 'asset' as const,
        entityId: asset.id,
        label: asset.label,
        disambiguator,
        duplicateName,
        insertText,
        searchText: `asset ${asset.label} ${asset.id} ${asset.kind}`.toLowerCase(),
      }),
    );
  }

  const clips = collectClipEntries(input.source);
  const clipNameCounts = new Map<string, number>();
  for (const clip of clips) {
    const key = clip.label.toLowerCase();
    clipNameCounts.set(key, (clipNameCounts.get(key) ?? 0) + 1);
  }
  const sortedClips = [...clips].sort((left, right) => {
    const leftSelected = selectedSet.has(left.id) ? 0 : 1;
    const rightSelected = selectedSet.has(right.id) ? 0 : 1;
    if (leftSelected !== rightSelected) return leftSelected - rightSelected;
    return left.startUs - right.startUs || left.id.localeCompare(right.id);
  });
  for (const clip of sortedClips) {
    const duplicateName = (clipNameCounts.get(clip.label.toLowerCase()) ?? 0) > 1;
    const startTC = formatMentionTimecode(clip.startUs);
    const endTC = formatMentionTimecode(clip.endUs);
    const interval = `${startTC}-${endTC}`;
    const selected = selectedSet.has(clip.id);
    const disambiguator = `${selected ? 'Selected · ' : ''}#${clip.id} · ${startTC}–${endTC}`;
    const insertText = `@clip[${clip.label}#${clip.id}@${interval}]`;
    candidates.push(
      Object.freeze({
        id: `clip:${clip.id}`,
        mentionKind: 'clip' as const,
        entityId: clip.id,
        label: clip.label,
        disambiguator,
        duplicateName,
        selected,
        startUs: clip.startUs,
        endUs: clip.endUs,
        insertText,
        searchText: `clip ${clip.label} ${clip.id} ${interval}`.toLowerCase(),
      }),
    );
  }

  const seenRanges = new Set<string>();
  const addRange = (startUs: number, endUs: number, label: string): void => {
    if (!Number.isSafeInteger(startUs) || !Number.isSafeInteger(endUs) || endUs <= startUs) return;
    const startTC = formatMentionTimecode(startUs);
    const endTC = formatMentionTimecode(endUs);
    const key = `${startTC}-${endTC}`;
    if (seenRanges.has(key)) return;
    seenRanges.add(key);
    candidates.push(
      Object.freeze({
        id: `range:${startUs}-${endUs}`,
        mentionKind: 'range' as const,
        label: `${startTC}–${endTC}`,
        disambiguator: label,
        duplicateName: false,
        startUs,
        endUs,
        insertText: `@range[${key}]`,
        searchText: `range ${label} ${startTC} ${endTC} ${key}`.toLowerCase(),
      }),
    );
  };

  if (input.customRangeQuery !== undefined) {
    const parsedCustom = parseRangeInterval(input.customRangeQuery);
    if (parsedCustom !== undefined) {
      addRange(parsedCustom.startUs, parsedCustom.endUs, 'Custom interval');
    }
  }

  const selectedClips = clips.filter((clip) => selectedSet.has(clip.id));
  if (selectedClips.length > 0) {
    const minStart = Math.min(...selectedClips.map((clip) => clip.startUs));
    const maxEnd = Math.max(...selectedClips.map((clip) => clip.endUs));
    addRange(minStart, maxEnd, 'Selected clip span');
  }

  const rootComp = input.source.timeline.compositions[input.source.timeline.rootCompositionId];
  const compDurationUs = Math.max(0, Math.round(rootComp?.durationUs ?? 0));
  if (compDurationUs > 0) {
    if (input.playheadUs !== undefined && Number.isFinite(input.playheadUs)) {
      const startUs = Math.min(
        Math.max(0, Math.round(input.playheadUs)),
        Math.max(0, compDurationUs - 1),
      );
      const endUs = Math.min(compDurationUs, startUs + 5_000_000);
      if (endUs > startUs) addRange(startUs, endUs, 'From playhead');
    }
    addRange(0, compDurationUs, 'Full composition');
  }

  return Object.freeze(candidates.slice(0, MAX_MENTION_CANDIDATES));
}

export function filterJoyAgentMentionCandidates(
  candidates: readonly JoyAgentMentionCandidate[],
  query: JoyAgentActiveMentionQuery | undefined,
): readonly JoyAgentMentionCandidate[] {
  if (query === undefined) return [];
  return candidates
    .filter((candidate) => {
      if (query.kindFilter !== undefined && candidate.mentionKind !== query.kindFilter)
        return false;
      if (query.searchQuery.length === 0) return true;
      return candidate.searchText.includes(query.searchQuery);
    })
    .slice(0, 12);
}

/** Finds an active `@` mention token immediately preceding `cursorIndex`. */
export function findActiveJoyAgentMentionQuery(
  text: string,
  cursorIndex: number,
): JoyAgentActiveMentionQuery | undefined {
  if (cursorIndex <= 0 || cursorIndex > text.length) return undefined;
  const beforeCursor = text.slice(0, cursorIndex);
  const atIndex = beforeCursor.lastIndexOf('@');
  if (atIndex === -1) return undefined;
  if (atIndex > 0) {
    const prevChar = beforeCursor[atIndex - 1]!;
    if (!/[\s([«،,]/u.test(prevChar)) return undefined;
  }
  const rawQuery = beforeCursor.slice(atIndex + 1);
  if (/[\r\n\]]/.test(rawQuery)) return undefined;
  if (rawQuery.includes('[') && rawQuery.includes(']')) return undefined;
  const normalized = rawQuery.normalize('NFC');
  const lower = normalized.toLowerCase();
  const kindPrefix = lower.match(/^(asset|clip|range)(?::(.*)|\s+(.*)|$)$/u);
  if (kindPrefix !== null) {
    const kindFilter = kindPrefix[1] as JoyAgentMentionKind;
    const remainder = (kindPrefix[2] ?? kindPrefix[3] ?? '').trim().toLowerCase();
    return {
      startIndex: atIndex,
      endIndex: cursorIndex,
      rawQuery: normalized,
      kindFilter,
      searchQuery: remainder,
    };
  }
  if (/\s/.test(normalized)) return undefined;
  return {
    startIndex: atIndex,
    endIndex: cursorIndex,
    rawQuery: normalized,
    searchQuery: lower.trim(),
  };
}

export function applyJoyAgentMentionSelection(
  text: string,
  query: JoyAgentActiveMentionQuery,
  candidate: JoyAgentMentionCandidate,
): { readonly nextText: string; readonly nextCursorIndex: number } {
  const prefix = text.slice(0, query.startIndex);
  const suffix = text.slice(query.endIndex);
  const trailingSpace = suffix.startsWith(' ') ? '' : ' ';
  const inserted = `${candidate.insertText}${trailingSpace}`;
  return {
    nextText: `${prefix}${inserted}${suffix}`,
    nextCursorIndex: prefix.length + inserted.length,
  };
}

/**
 * Parses and resolves `@asset`, `@clip`, and `@range` mentions from a submitted
 * Joy Code prompt against the live canonical project and draft attachments.
 */
export function parseAndResolveJoyAgentPromptMentions(
  prompt: string,
  source: JoyAgentConversationEntitySource,
  attachedAssets: readonly JoyAgentMentionAttachedAsset[] = [],
): JoyAgentPromptMentionResolution {
  const assets = collectAssetEntries(source, attachedAssets);
  const clips = collectClipEntries(source);
  const assetById = new Map(assets.map((entry) => [entry.id, entry] as const));
  const clipById = new Map(clips.map((entry) => [entry.id, entry] as const));
  const mentions: JoyAgentResolvedMention[] = [];
  const ambiguous: JoyAgentAmbiguousMention[] = [];
  const unresolved: JoyAgentUnresolvedMention[] = [];

  const tokenRegex = /@(asset|clip|range)(?:\[([^\]]{1,256})\]|:([^\s,.;!?،()[\]]{1,128}))/giu;
  for (const match of prompt.matchAll(tokenRegex)) {
    const rawToken = match[0];
    const kind = match[1]!.toLowerCase() as JoyAgentMentionKind;
    const bracketBody = match[2];
    const colonBody = match[3];

    if (kind === 'range') {
      const intervalSource =
        bracketBody !== undefined
          ? bracketBody.includes('@')
            ? bracketBody.slice(bracketBody.lastIndexOf('@') + 1)
            : bracketBody
          : (colonBody ?? '');
      const interval = parseRangeInterval(intervalSource);
      if (interval === undefined) {
        unresolved.push({ kind: 'range', query: intervalSource, rawToken });
      } else {
        mentions.push({
          kind: 'range',
          startUs: interval.startUs,
          endUs: interval.endUs,
          label: `${formatMentionTimecode(interval.startUs)}–${formatMentionTimecode(interval.endUs)}`,
          rawToken,
        });
      }
      continue;
    }

    if (kind === 'asset') {
      const hashIndex = bracketBody?.lastIndexOf('#') ?? -1;
      const targetQuery =
        hashIndex !== -1
          ? bracketBody!.slice(hashIndex + 1).trim()
          : (bracketBody ?? colonBody ?? '').trim().normalize('NFC');
      const exact = isSafeOpaqueId(targetQuery) ? assetById.get(targetQuery) : undefined;
      if (exact !== undefined) {
        mentions.push({
          kind: 'asset',
          id: exact.id,
          assetKind: exact.kind,
          label: exact.label,
          rawToken,
        });
        continue;
      }
      if (hashIndex !== -1) {
        unresolved.push({ kind: 'asset', query: targetQuery, rawToken });
        continue;
      }
      const matches = assets.filter(
        (entry) => entry.label.toLowerCase() === targetQuery.toLowerCase(),
      );
      if (matches.length === 1) {
        const hit = matches[0]!;
        mentions.push({
          kind: 'asset',
          id: hit.id,
          assetKind: hit.kind,
          label: hit.label,
          rawToken,
        });
      } else if (matches.length > 1) {
        ambiguous.push({
          kind: 'asset',
          query: targetQuery,
          rawToken,
          candidates: matches.map((entry) => ({
            id: entry.id,
            label: entry.label,
            disambiguator: `#${shortDisambiguatorId(entry.id)} (${entry.id})`,
          })),
        });
      } else {
        unresolved.push({ kind: 'asset', query: targetQuery, rawToken });
      }
      continue;
    }

    // kind === 'clip'
    let clipQuery = (bracketBody ?? colonBody ?? '').trim().normalize('NFC');
    if (bracketBody !== undefined) {
      const withoutInterval = bracketBody.includes('@')
        ? bracketBody.slice(0, bracketBody.lastIndexOf('@'))
        : bracketBody;
      const hashIndex = withoutInterval.lastIndexOf('#');
      clipQuery =
        hashIndex !== -1 ? withoutInterval.slice(hashIndex + 1).trim() : withoutInterval.trim();
      const exact = isSafeOpaqueId(clipQuery) ? clipById.get(clipQuery) : undefined;
      if (exact !== undefined) {
        mentions.push({
          kind: 'clip',
          id: exact.id,
          trackId: exact.trackId,
          startUs: exact.startUs,
          endUs: exact.endUs,
          label: exact.label,
          rawToken,
        });
      } else if (hashIndex !== -1) {
        unresolved.push({ kind: 'clip', query: clipQuery, rawToken });
      } else {
        const matches = clips.filter(
          (entry) => entry.label.toLowerCase() === clipQuery.toLowerCase(),
        );
        if (matches.length === 1) {
          const hit = matches[0]!;
          mentions.push({
            kind: 'clip',
            id: hit.id,
            trackId: hit.trackId,
            startUs: hit.startUs,
            endUs: hit.endUs,
            label: hit.label,
            rawToken,
          });
        } else if (matches.length > 1) {
          ambiguous.push({
            kind: 'clip',
            query: clipQuery,
            rawToken,
            candidates: matches.map((entry) => ({
              id: entry.id,
              label: entry.label,
              disambiguator: `#${entry.id} · ${formatMentionTimecode(entry.startUs)}–${formatMentionTimecode(entry.endUs)}`,
            })),
          });
        } else {
          unresolved.push({ kind: 'clip', query: clipQuery, rawToken });
        }
      }
      continue;
    }

    const exact = isSafeOpaqueId(clipQuery) ? clipById.get(clipQuery) : undefined;
    if (exact !== undefined) {
      mentions.push({
        kind: 'clip',
        id: exact.id,
        trackId: exact.trackId,
        startUs: exact.startUs,
        endUs: exact.endUs,
        label: exact.label,
        rawToken,
      });
    } else {
      const matches = clips.filter(
        (entry) => entry.label.toLowerCase() === clipQuery.toLowerCase(),
      );
      if (matches.length === 1) {
        const hit = matches[0]!;
        mentions.push({
          kind: 'clip',
          id: hit.id,
          trackId: hit.trackId,
          startUs: hit.startUs,
          endUs: hit.endUs,
          label: hit.label,
          rawToken,
        });
      } else if (matches.length > 1) {
        ambiguous.push({
          kind: 'clip',
          query: clipQuery,
          rawToken,
          candidates: matches.map((entry) => ({
            id: entry.id,
            label: entry.label,
            disambiguator: `#${entry.id} · ${formatMentionTimecode(entry.startUs)}–${formatMentionTimecode(entry.endUs)}`,
          })),
        });
      } else {
        unresolved.push({ kind: 'clip', query: clipQuery, rawToken });
      }
    }
  }

  return Object.freeze({
    mentions: Object.freeze(mentions),
    ambiguous: Object.freeze(ambiguous),
    unresolved: Object.freeze(unresolved),
  });
}
