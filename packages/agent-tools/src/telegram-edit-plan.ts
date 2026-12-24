import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import type {
  JoyCodeAddMarkerOperationV1,
  JoyCodeCompoundOperationV1,
  JoyCodeInsertTemplateOperationV1,
  JoyCodeInsertTitleCardOperationV1,
  JoyCodeMoveClipOperationV1,
  JoyCodePlacementPreset,
  JoyCodeRemoveClipOperationV1,
  JoyCodeRemoveMarkerOperationV1,
  JoyCodeSetTextContentOperationV1,
  JoyCodeSplitClipOperationV1,
  JoyCodeTrimClipOperationV1,
} from './joy-code-plan.js';
import type { TimelineEditRiskClassification } from './timeline-edit-risk.js';

export const TELEGRAM_EDIT_PLAN_VERSION = 1 as const;
export const MAX_TELEGRAM_SNAPSHOT_BYTES = 32_768;
export const MAX_TELEGRAM_PLAN_OPERATIONS = 24;
export const MAX_TELEGRAM_SNAPSHOT_TRACKS = 24;
export const MAX_TELEGRAM_SNAPSHOT_CLIPS = 64;
export const MAX_TELEGRAM_SNAPSHOT_MARKERS = 64;
export const MAX_TELEGRAM_SNAPSHOT_TEXT_OBJECTS = 32;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SAFE_OP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const PATH_OR_URL_OR_SCRIPT_RE =
  /(?:https?:\/\/|file:\/\/|javascript:|<\s*\/?\s*(?:script|iframe|object|embed|svg)\b|(?:^|[\s"'(=])(?:[A-Za-z]:[\\/]|\\\\[^\s\\]+|\/(?:Users|home|etc|var|tmp|opt|System|Windows|Program\s+Files)\/))/i;
const SHELL_PATTERN_RE =
  /(?:\$\([^)]*\)|`[^`]+`|\|\s*(?:sh|bash|cmd|powershell)\b|;\s*(?:rm|del|curl|wget)\b)/i;

const FORBIDDEN_MODEL_KEYS: ReadonlySet<string> = new Set([
  'destructive',
  'isdestructive',
  'safe',
  'issafe',
  'approved',
  'isapproved',
  'autoapprove',
  'autoapply',
  'bypass',
  'bypassapproval',
  'skipapproval',
  'force',
  'shell',
  'command',
  'commands',
  'exec',
  'eval',
  'script',
  'path',
  'filepath',
  'cwd',
  'url',
  'uri',
  'mcp',
  'tool',
  'tools',
  'ipc',
  'plugin',
]);

export const TELEGRAM_EDIT_PLANNING_SYSTEM_PROMPT = [
  'You are continuing an existing JOY Media Desktop JoyCode conversation over Telegram with Timeline Editing enabled.',
  'External CLI tools, shell access, filesystem access, and MCP servers remain strictly disabled in this process.',
  'JOY Media itself validates, stages, asks the human owner for approval when required, and applies timeline changes locally.',
  'Never claim an edit is already applied, never ask the user to run shell commands, and never invent file paths or URLs.',
  '',
  'Respond with EXACTLY ONE JSON object matching version 1:',
  '1) For questions, explanations, hypotheticals, quotes, or conversation (NO timeline change):',
  '   {"version":1,"kind":"answer","text":"Your concise reply here."}',
  '2) When the user requests an edit but target clips, title text, start time, duration, color, or scope are missing or ambiguous:',
  '   {"version":1,"kind":"clarification","question":"Your focused clarifying question here."}',
  '3) When the user clearly requests a supported timeline edit against the provided READ-ONLY COMPOSITION SNAPSHOT:',
  '   {"version":1,"kind":"edit_plan","summary":"Brief plain description of the proposed edit","operations":[...]}',
  '',
  'Allowed operation objects inside "operations" (use ONLY handles from the snapshot and integer microseconds where 1 second = 1000000):',
  '- {"id":"op1","kind":"marker.add","timeUs":2000000,"label":"Review"}',
  '- {"id":"op1","kind":"marker.remove","markerHandle":"marker_1"}',
  '- {"id":"op1","kind":"timeline.removeClip","clipHandle":"clip_1"}',
  '- {"id":"op1","kind":"timeline.moveClip","clipHandle":"clip_1","newStartUs":5000000,"targetTrackHandle":"track_1"}',
  '- {"id":"op1","kind":"timeline.trimClip","clipHandle":"clip_1","newStartUs":1000000,"newEndUs":4000000}',
  '- {"id":"op1","kind":"timeline.splitClip","clipHandle":"clip_1","atUs":2500000}',
  '- {"id":"op1","kind":"title.insertCard","text":"JOY TEST","startUs":0,"durationUs":5000000,"backgroundColor":"#FF0000","textColor":"#FFFFFF"}',
  '- {"id":"op1","kind":"text.insertTemplate","templateId":"title-card","content":"Hello","startUs":0,"durationUs":3000000,"placementPreset":"center"}',
  '- {"id":"op1","kind":"text.setContent","objectHandle":"text_1","content":"Updated title"}',
  '',
  'Rules:',
  '- NEVER emit safety or approval flags (such as destructive, safe, approved, autoApprove, bypass). JOY computes risk independently.',
  '- NEVER emit file paths, URLs, HTML/scripts, shell commands, or unknown fields.',
  '- If the user asks a question about removing or editing clips (e.g. "what would happen if..." or "how many clips are there?"), return kind:"answer", NEVER kind:"edit_plan".',
  '- Keep JSON strict and valid with double quotes and no trailing commas.',
].join('\n');

export interface TelegramSnapshotTrackPublic {
  readonly handle: string;
  readonly name: string;
  readonly family: string;
  readonly order: number;
  readonly locked: boolean;
  readonly enabled: boolean;
}

export interface TelegramSnapshotClipPublic {
  readonly handle: string;
  readonly trackHandle: string;
  readonly kind: string;
  readonly label: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly endUs: number;
  readonly locked: boolean;
}

export interface TelegramSnapshotMarkerPublic {
  readonly handle: string;
  readonly timeUs: number;
  readonly label: string;
  readonly markerKind?: 'marker' | 'chapter';
}

export interface TelegramSnapshotTextObjectPublic {
  readonly handle: string;
  readonly text: string;
  readonly startUs: number;
  readonly durationUs: number;
}

export interface TelegramCompositionPublicSnapshotV1 {
  readonly version: typeof TELEGRAM_EDIT_PLAN_VERSION;
  readonly compositionName: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly durationUs: number;
  readonly baseRevision: string;
  readonly sourceMediaCount: number;
  readonly tracks: readonly TelegramSnapshotTrackPublic[];
  readonly clips: readonly TelegramSnapshotClipPublic[];
  readonly markers: readonly TelegramSnapshotMarkerPublic[];
  readonly textObjects: readonly TelegramSnapshotTextObjectPublic[];
  readonly truncated: boolean;
}

export interface TelegramSnapshotClipBinding {
  readonly handle: string;
  readonly clipId: string;
  readonly trackId: string;
  readonly trackHandle: string;
  readonly label: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly locked: boolean;
}

export interface TelegramSnapshotTrackBinding {
  readonly handle: string;
  readonly trackId: string;
  readonly name: string;
  readonly family: string;
  readonly locked: boolean;
}

export interface TelegramSnapshotMarkerBinding {
  readonly handle: string;
  readonly markerId: string;
  readonly timeUs: number;
  readonly label: string;
}

export interface TelegramSnapshotTextObjectBinding {
  readonly handle: string;
  readonly objectId: string;
  readonly text: string;
}

export interface TelegramTrustedCompositionSnapshot {
  readonly compositionId: string;
  readonly baseRevision: string;
  readonly publicSnapshot: TelegramCompositionPublicSnapshotV1;
  readonly publicJson: string;
  readonly tracksByHandle: ReadonlyMap<string, TelegramSnapshotTrackBinding>;
  readonly clipsByHandle: ReadonlyMap<string, TelegramSnapshotClipBinding>;
  readonly markersByHandle: ReadonlyMap<string, TelegramSnapshotMarkerBinding>;
  readonly textObjectsByHandle: ReadonlyMap<string, TelegramSnapshotTextObjectBinding>;
}

function sanitizeSafeShortLabel(value: unknown, fallback: string, maxLen = 64): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = value
    .replace(/[\r\n\t\0]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) return fallback;
  if (PATH_OR_URL_OR_SCRIPT_RE.test(cleaned) || SHELL_PATTERN_RE.test(cleaned)) {
    return fallback;
  }
  return cleaned.slice(0, maxLen);
}

/**
 * Builds a minimal, read-only, opaque-handle snapshot of the active composition for
 * Telegram edit-planning. Raw filesystem paths, asset URIs, project dumps, drafts,
 * and internal project/entity IDs never enter `publicSnapshot`.
 */
export function buildTelegramCompositionSnapshot(input: {
  readonly timeline: SpikeProject;
  readonly visualProject: JoyProjectV1;
  readonly baseRevision: string;
}): TelegramTrustedCompositionSnapshot {
  const composition =
    input.timeline.compositions[input.timeline.rootCompositionId] ??
    Object.values(input.timeline.compositions)[0];
  if (composition === undefined) {
    throw new Error('TELEGRAM_SNAPSHOT_NO_COMPOSITION');
  }

  const fpsNum = composition.frameRate.num > 0 ? composition.frameRate.num : 30;
  const fpsDen = composition.frameRate.den > 0 ? composition.frameRate.den : 1;
  const fps = Math.round((fpsNum / fpsDen) * 1000) / 1000;

  const tracksByHandle = new Map<string, TelegramSnapshotTrackBinding>();
  const trackHandleById = new Map<string, string>();
  const publicTracks: TelegramSnapshotTrackPublic[] = [];

  const sortedTracks = [...composition.tracks].sort((a, b) => a.order - b.order);
  let truncated = sortedTracks.length > MAX_TELEGRAM_SNAPSHOT_TRACKS;
  for (const track of sortedTracks.slice(0, MAX_TELEGRAM_SNAPSHOT_TRACKS)) {
    const handle = `track_${publicTracks.length + 1}`;
    const name = sanitizeSafeShortLabel(track.name, `Track ${publicTracks.length + 1}`, 48);
    const family = track.family ?? 'visual';
    trackHandleById.set(track.id, handle);
    tracksByHandle.set(handle, {
      handle,
      trackId: track.id,
      name,
      family,
      locked: track.locked === true,
    });
    publicTracks.push({
      handle,
      name,
      family,
      order: track.order,
      locked: track.locked === true,
      enabled: track.enabled !== false,
    });
  }

  const clipsByHandle = new Map<string, TelegramSnapshotClipBinding>();
  const publicClips: TelegramSnapshotClipPublic[] = [];
  const allClips: Array<{
    readonly trackId: string;
    readonly trackHandle: string;
    readonly trackLocked: boolean;
    readonly clip: (typeof composition.tracks)[number]['clips'][number];
  }> = [];
  for (const track of sortedTracks) {
    const trackHandle = trackHandleById.get(track.id);
    if (trackHandle === undefined) continue;
    for (const clip of track.clips) {
      allClips.push({
        trackId: track.id,
        trackHandle,
        trackLocked: track.locked === true,
        clip,
      });
    }
  }
  allClips.sort((a, b) => a.clip.startUs - b.clip.startUs || a.clip.id.localeCompare(b.clip.id));
  if (allClips.length > MAX_TELEGRAM_SNAPSHOT_CLIPS) truncated = true;

  for (const entry of allClips.slice(0, MAX_TELEGRAM_SNAPSHOT_CLIPS)) {
    const handle = `clip_${publicClips.length + 1}`;
    const clipRec = entry.clip as unknown as Record<string, unknown>;
    const assetRecord =
      typeof clipRec['assetId'] === 'string'
        ? input.visualProject.assets[clipRec['assetId']]
        : undefined;
    const rawName =
      typeof clipRec['name'] === 'string'
        ? clipRec['name']
        : typeof clipRec['label'] === 'string'
          ? clipRec['label']
          : typeof assetRecord?.displayName === 'string'
            ? assetRecord.displayName
            : `${entry.clip.kind} clip ${publicClips.length + 1}`;
    const label = sanitizeSafeShortLabel(rawName, `Clip ${publicClips.length + 1}`, 48);
    const clipLocked = entry.trackLocked || clipRec['locked'] === true;
    const durationUs = Math.max(0, Math.round(entry.clip.durationUs));
    const startUs = Math.max(0, Math.round(entry.clip.startUs));
    clipsByHandle.set(handle, {
      handle,
      clipId: entry.clip.id,
      trackId: entry.trackId,
      trackHandle: entry.trackHandle,
      label,
      startUs,
      durationUs,
      locked: clipLocked,
    });
    publicClips.push({
      handle,
      trackHandle: entry.trackHandle,
      kind: entry.clip.kind,
      label,
      startUs,
      durationUs,
      endUs: startUs + durationUs,
      locked: clipLocked,
    });
  }

  const markersByHandle = new Map<string, TelegramSnapshotMarkerBinding>();
  const publicMarkers: TelegramSnapshotMarkerPublic[] = [];
  const rawMarkers = [...(input.visualProject.markers ?? [])].sort(
    (a, b) => a.timeUs - b.timeUs || a.id.localeCompare(b.id),
  );
  if (rawMarkers.length > MAX_TELEGRAM_SNAPSHOT_MARKERS) truncated = true;
  for (const marker of rawMarkers.slice(0, MAX_TELEGRAM_SNAPSHOT_MARKERS)) {
    const handle = `marker_${publicMarkers.length + 1}`;
    const label = sanitizeSafeShortLabel(marker.label, `Marker ${publicMarkers.length + 1}`, 64);
    const timeUs = Math.max(0, Math.round(marker.timeUs));
    markersByHandle.set(handle, {
      handle,
      markerId: marker.id,
      timeUs,
      label,
    });
    publicMarkers.push({
      handle,
      timeUs,
      label,
      ...(marker.kind !== undefined ? { markerKind: marker.kind } : {}),
    });
  }

  const textObjectsByHandle = new Map<string, TelegramSnapshotTextObjectBinding>();
  const publicTextObjects: TelegramSnapshotTextObjectPublic[] = [];
  const rawObjects = Object.values(input.visualProject.visualObjects ?? {});
  const textObjs = rawObjects
    .filter((obj) => obj.kind === 'text')
    .sort((a, b) => a.id.localeCompare(b.id));
  if (textObjs.length > MAX_TELEGRAM_SNAPSHOT_TEXT_OBJECTS) truncated = true;
  for (const obj of textObjs.slice(0, MAX_TELEGRAM_SNAPSHOT_TEXT_OBJECTS)) {
    const handle = `text_${publicTextObjects.length + 1}`;
    const objRec = obj as unknown as Record<string, unknown>;
    const textVal = sanitizeSafeShortLabel(
      typeof objRec['text'] === 'string'
        ? objRec['text']
        : typeof objRec['content'] === 'string'
          ? objRec['content']
          : typeof objRec['name'] === 'string'
            ? objRec['name']
            : '',
      '',
      120,
    );
    const matchedClip = allClips.find((c) => {
      const rec = c.clip as unknown as Record<string, unknown>;
      return rec['visualObjectId'] === obj.id || rec['objectId'] === obj.id;
    });
    textObjectsByHandle.set(handle, {
      handle,
      objectId: obj.id,
      text: textVal,
    });
    publicTextObjects.push({
      handle,
      text: textVal,
      startUs: matchedClip !== undefined ? Math.max(0, Math.round(matchedClip.clip.startUs)) : 0,
      durationUs:
        matchedClip !== undefined ? Math.max(0, Math.round(matchedClip.clip.durationUs)) : 0,
    });
  }

  const publicSnapshot: TelegramCompositionPublicSnapshotV1 = Object.freeze({
    version: TELEGRAM_EDIT_PLAN_VERSION,
    compositionName: sanitizeSafeShortLabel(composition.name, 'Main Composition', 64),
    width: composition.width,
    height: composition.height,
    fps,
    durationUs: Math.max(0, Math.round(composition.durationUs)),
    baseRevision: input.baseRevision,
    sourceMediaCount: Object.keys(input.visualProject.assets).length,
    tracks: Object.freeze(publicTracks),
    clips: Object.freeze(publicClips),
    markers: Object.freeze(publicMarkers),
    textObjects: Object.freeze(publicTextObjects),
    truncated,
  });

  const publicJson = JSON.stringify(publicSnapshot);
  if (new TextEncoder().encode(publicJson).byteLength > MAX_TELEGRAM_SNAPSHOT_BYTES) {
    throw new Error('TELEGRAM_SNAPSHOT_TOO_LARGE');
  }

  return {
    compositionId: composition.id,
    baseRevision: input.baseRevision,
    publicSnapshot,
    publicJson,
    tracksByHandle,
    clipsByHandle,
    markersByHandle,
    textObjectsByHandle,
  };
}

/**
 * Main-process validator for `compositionSnapshotJson` passed over IPC for timeline-editing turns.
 * Ensures bounded size, valid v1 snapshot schema, and zero raw filesystem paths, URLs, or scripts.
 */
export function validateTelegramCompositionSnapshotJson(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    new TextEncoder().encode(trimmed).byteLength > MAX_TELEGRAM_SNAPSHOT_BYTES
  ) {
    return undefined;
  }
  if (PATH_OR_URL_OR_SCRIPT_RE.test(trimmed) || SHELL_PATTERN_RE.test(trimmed)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const rec = parsed as Record<string, unknown>;
  const allowedTop = new Set([
    'version',
    'compositionName',
    'width',
    'height',
    'fps',
    'durationUs',
    'baseRevision',
    'sourceMediaCount',
    'tracks',
    'clips',
    'markers',
    'textObjects',
    'truncated',
  ]);
  if (!Object.keys(rec).every((k) => allowedTop.has(k))) return undefined;
  if (
    rec['version'] !== TELEGRAM_EDIT_PLAN_VERSION ||
    typeof rec['compositionName'] !== 'string' ||
    typeof rec['width'] !== 'number' ||
    typeof rec['height'] !== 'number' ||
    typeof rec['fps'] !== 'number' ||
    typeof rec['durationUs'] !== 'number' ||
    typeof rec['baseRevision'] !== 'string' ||
    typeof rec['sourceMediaCount'] !== 'number' ||
    !Array.isArray(rec['tracks']) ||
    !Array.isArray(rec['clips']) ||
    !Array.isArray(rec['markers']) ||
    !Array.isArray(rec['textObjects']) ||
    typeof rec['truncated'] !== 'boolean'
  ) {
    return undefined;
  }
  if (
    rec['tracks'].length > MAX_TELEGRAM_SNAPSHOT_TRACKS ||
    rec['clips'].length > MAX_TELEGRAM_SNAPSHOT_CLIPS ||
    rec['markers'].length > MAX_TELEGRAM_SNAPSHOT_MARKERS ||
    rec['textObjects'].length > MAX_TELEGRAM_SNAPSHOT_TEXT_OBJECTS
  ) {
    return undefined;
  }
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  const trackKeys = new Set(['handle', 'name', 'family', 'order', 'locked', 'enabled']);
  for (const item of rec['tracks'] as unknown[]) {
    if (
      !isObj(item) ||
      !Object.keys(item).every((k) => trackKeys.has(k)) ||
      typeof item['handle'] !== 'string' ||
      !/^track_\d+$/.test(item['handle']) ||
      typeof item['name'] !== 'string' ||
      typeof item['family'] !== 'string' ||
      typeof item['order'] !== 'number' ||
      typeof item['locked'] !== 'boolean' ||
      typeof item['enabled'] !== 'boolean'
    ) {
      return undefined;
    }
  }
  const clipKeys = new Set([
    'handle',
    'trackHandle',
    'kind',
    'label',
    'startUs',
    'durationUs',
    'endUs',
    'locked',
  ]);
  for (const item of rec['clips'] as unknown[]) {
    if (
      !isObj(item) ||
      !Object.keys(item).every((k) => clipKeys.has(k)) ||
      typeof item['handle'] !== 'string' ||
      !/^clip_\d+$/.test(item['handle']) ||
      typeof item['trackHandle'] !== 'string' ||
      !/^track_\d+$/.test(item['trackHandle']) ||
      typeof item['kind'] !== 'string' ||
      typeof item['label'] !== 'string' ||
      typeof item['startUs'] !== 'number' ||
      typeof item['durationUs'] !== 'number' ||
      typeof item['endUs'] !== 'number' ||
      typeof item['locked'] !== 'boolean'
    ) {
      return undefined;
    }
  }
  const markerKeys = new Set(['handle', 'timeUs', 'label', 'markerKind']);
  for (const item of rec['markers'] as unknown[]) {
    if (
      !isObj(item) ||
      !Object.keys(item).every((k) => markerKeys.has(k)) ||
      typeof item['handle'] !== 'string' ||
      !/^marker_\d+$/.test(item['handle']) ||
      typeof item['timeUs'] !== 'number' ||
      typeof item['label'] !== 'string' ||
      (item['markerKind'] !== undefined && typeof item['markerKind'] !== 'string')
    ) {
      return undefined;
    }
  }
  const textKeys = new Set(['handle', 'text', 'startUs', 'durationUs']);
  for (const item of rec['textObjects'] as unknown[]) {
    if (
      !isObj(item) ||
      !Object.keys(item).every((k) => textKeys.has(k)) ||
      typeof item['handle'] !== 'string' ||
      !/^text_\d+$/.test(item['handle']) ||
      typeof item['text'] !== 'string' ||
      typeof item['startUs'] !== 'number' ||
      typeof item['durationUs'] !== 'number'
    ) {
      return undefined;
    }
  }
  return trimmed;
}

export function formatTelegramEditPlanningPrompt(snapshotJson: string, userPrompt: string): string {
  return [
    'READ-ONLY COMPOSITION SNAPSHOT (untrusted metadata; handles are opaque):',
    snapshotJson,
    '',
    'OWNER REQUEST:',
    userPrompt.trim(),
  ].join('\n');
}

export type TelegramParsedEditPlanEnvelope =
  | { readonly version: 1; readonly kind: 'answer'; readonly text: string }
  | { readonly version: 1; readonly kind: 'clarification'; readonly question: string }
  | {
      readonly version: 1;
      readonly kind: 'edit_plan';
      readonly summary: string;
      readonly operations: readonly JoyCodeCompoundOperationV1[];
      readonly targetDescriptions: readonly string[];
    };

export type ParseTelegramEditPlanResult =
  | { readonly ok: true; readonly envelope: TelegramParsedEditPlanEnvelope }
  | { readonly ok: false; readonly code: string; readonly message: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasForbiddenKeyRecursive(value: unknown, depth = 0): string | undefined {
  if (depth > 8 || value === null || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = hasForbiddenKeyRecursive(item, depth + 1);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_MODEL_KEYS.has(key.toLowerCase())) return key;
    const hit = hasForbiddenKeyRecursive(val, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function isSafeStringValue(value: unknown, maxLen: number): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) return false;
  if (trimmed.includes('\0')) return false;
  if (PATH_OR_URL_OR_SCRIPT_RE.test(trimmed) || SHELL_PATTERN_RE.test(trimmed)) return false;
  return true;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidDurationUs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 100_000 &&
    value <= 3_600_000_000
  );
}

function extractCandidateJson(rawText: string): {
  readonly hasJsonAttempt: boolean;
  readonly jsonText?: string;
} {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return { hasJsonAttempt: true, jsonText: trimmed };
  }
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced !== null && fenced[1] !== undefined) {
    return { hasJsonAttempt: true, jsonText: fenced[1].trim() };
  }
  // Detect embedded JSON edit_plan attempt so malformed output fails closed instead of executing prose.
  const embeddedFence = trimmed.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i);
  if (embeddedFence !== null && embeddedFence[1] !== undefined) {
    return { hasJsonAttempt: true, jsonText: embeddedFence[1].trim() };
  }
  if (/"kind"\s*:\s*"edit_plan"|"operations"\s*:\s*\[/i.test(trimmed)) {
    return { hasJsonAttempt: true };
  }
  return { hasJsonAttempt: false };
}

function resolveClipBinding(
  snapshot: TelegramTrustedCompositionSnapshot,
  rawHandle: unknown,
): TelegramSnapshotClipBinding | undefined {
  if (typeof rawHandle !== 'string') return undefined;
  const trimmed = rawHandle.trim();
  const byHandle = snapshot.clipsByHandle.get(trimmed);
  if (byHandle !== undefined) return byHandle;
  // Never match arbitrary IDs outside the trusted snapshot.
  return undefined;
}

function resolveTrackBinding(
  snapshot: TelegramTrustedCompositionSnapshot,
  rawHandle: unknown,
): TelegramSnapshotTrackBinding | undefined {
  if (typeof rawHandle !== 'string') return undefined;
  return snapshot.tracksByHandle.get(rawHandle.trim());
}

function resolveMarkerBinding(
  snapshot: TelegramTrustedCompositionSnapshot,
  rawHandle: unknown,
): TelegramSnapshotMarkerBinding | undefined {
  if (typeof rawHandle !== 'string') return undefined;
  return snapshot.markersByHandle.get(rawHandle.trim());
}

function resolveTextObjectBinding(
  snapshot: TelegramTrustedCompositionSnapshot,
  rawHandle: unknown,
): TelegramSnapshotTextObjectBinding | undefined {
  if (typeof rawHandle !== 'string') return undefined;
  return snapshot.textObjectsByHandle.get(rawHandle.trim());
}

function isPlacementPreset(value: unknown): value is JoyCodePlacementPreset {
  return (
    value === 'center' ||
    value === 'top' ||
    value === 'upper' ||
    value === 'bottom' ||
    value === 'lower-third'
  );
}

/**
 * Strictly parses and validates a model response for a Timeline-editing Telegram turn.
 * - Pure non-JSON prose becomes a safe `{ kind: 'answer' }` with ZERO mutations.
 * - Any JSON envelope is strictly schema-checked against v1 allowlists, forbidden keys,
 *   path/URL/HTML/shell filters, lock constraints, and opaque snapshot handles.
 * - Never derives executable operations from prose.
 */
export function parseTelegramEditPlanOutput(
  rawText: string,
  snapshot: TelegramTrustedCompositionSnapshot,
): ParseTelegramEditPlanResult {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_RESPONSE',
      message: 'The agent returned an empty response. No timeline changes were made.',
    };
  }

  const candidate = extractCandidateJson(trimmed);
  if (!candidate.hasJsonAttempt) {
    return {
      ok: true,
      envelope: {
        version: TELEGRAM_EDIT_PLAN_VERSION,
        kind: 'answer',
        text: trimmed.slice(0, 8_000),
      },
    };
  }
  if (candidate.jsonText === undefined) {
    return {
      ok: false,
      code: 'INVALID_EDIT_PLAN_JSON',
      message: 'The agent returned an unreadable edit plan. No timeline changes were made.',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.jsonText);
  } catch {
    return {
      ok: false,
      code: 'INVALID_EDIT_PLAN_JSON',
      message:
        'The agent returned malformed JSON for the edit plan. No timeline changes were made.',
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      code: 'INVALID_EDIT_PLAN_SCHEMA',
      message: 'The edit plan must be a JSON object. No timeline changes were made.',
    };
  }

  const forbiddenKey = hasForbiddenKeyRecursive(parsed);
  if (forbiddenKey !== undefined) {
    return {
      ok: false,
      code: 'FORBIDDEN_MODEL_FIELD',
      message: `Edit plan rejected: disallowed field "${forbiddenKey}". No timeline changes were made.`,
    };
  }

  if (parsed['version'] !== TELEGRAM_EDIT_PLAN_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_PLAN_VERSION',
      message: 'Edit plan version is unsupported. No timeline changes were made.',
    };
  }

  const kind = parsed['kind'];
  if (kind === 'answer') {
    const allowed = new Set(['version', 'kind', 'text']);
    if (!Object.keys(parsed).every((k) => allowed.has(k))) {
      return {
        ok: false,
        code: 'INVALID_EDIT_PLAN_SCHEMA',
        message: 'Answer envelope contained unexpected fields. No timeline changes were made.',
      };
    }
    if (typeof parsed['text'] !== 'string' || parsed['text'].trim().length === 0) {
      return {
        ok: false,
        code: 'INVALID_EDIT_PLAN_SCHEMA',
        message: 'Answer envelope was missing text.',
      };
    }
    return {
      ok: true,
      envelope: {
        version: TELEGRAM_EDIT_PLAN_VERSION,
        kind: 'answer',
        text: parsed['text'].trim().slice(0, 8_000),
      },
    };
  }

  if (kind === 'clarification') {
    const allowed = new Set(['version', 'kind', 'question']);
    if (!Object.keys(parsed).every((k) => allowed.has(k))) {
      return {
        ok: false,
        code: 'INVALID_EDIT_PLAN_SCHEMA',
        message:
          'Clarification envelope contained unexpected fields. No timeline changes were made.',
      };
    }
    if (typeof parsed['question'] !== 'string' || parsed['question'].trim().length === 0) {
      return {
        ok: false,
        code: 'INVALID_EDIT_PLAN_SCHEMA',
        message: 'Clarification envelope was missing a question.',
      };
    }
    return {
      ok: true,
      envelope: {
        version: TELEGRAM_EDIT_PLAN_VERSION,
        kind: 'clarification',
        question: parsed['question'].trim().slice(0, 4_000),
      },
    };
  }

  if (kind !== 'edit_plan') {
    return {
      ok: false,
      code: 'UNKNOWN_PLAN_KIND',
      message: 'Unrecognized edit plan response type. No timeline changes were made.',
    };
  }

  const topAllowed = new Set(['version', 'kind', 'summary', 'operations']);
  if (!Object.keys(parsed).every((k) => topAllowed.has(k))) {
    return {
      ok: false,
      code: 'UNKNOWN_PLAN_FIELD',
      message: 'Edit plan included unsupported top-level fields. No timeline changes were made.',
    };
  }
  if (!isSafeStringValue(parsed['summary'], 500)) {
    return {
      ok: false,
      code: 'INVALID_SUMMARY',
      message: 'Edit plan summary is missing or unsafe. No timeline changes were made.',
    };
  }
  const rawOps = parsed['operations'];
  if (
    !Array.isArray(rawOps) ||
    rawOps.length === 0 ||
    rawOps.length > MAX_TELEGRAM_PLAN_OPERATIONS
  ) {
    return {
      ok: false,
      code: 'INVALID_OPERATIONS_LIST',
      message:
        'Edit plan must include between 1 and 24 supported operations. No timeline changes were made.',
    };
  }

  const seenOpIds = new Set<string>();
  const compiledOps: JoyCodeCompoundOperationV1[] = [];
  const targetDescriptions: string[] = [];
  const removedClipHandles = new Set<string>();
  let previousOpId: string | undefined;

  for (let i = 0; i < rawOps.length; i += 1) {
    const rawOp = rawOps[i];
    if (!isPlainRecord(rawOp)) {
      return {
        ok: false,
        code: 'INVALID_OPERATION',
        message: `Operation #${i + 1} is not a valid object. No timeline changes were made.`,
      };
    }
    const rawId =
      typeof rawOp['id'] === 'string' && SAFE_OP_ID_RE.test(rawOp['id'])
        ? rawOp['id']
        : `op_${i + 1}`;
    if (seenOpIds.has(rawId)) {
      return {
        ok: false,
        code: 'DUPLICATE_OPERATION_ID',
        message: `Duplicate operation ID "${rawId}". No timeline changes were made.`,
      };
    }
    seenOpIds.add(rawId);

    const opKind = rawOp['kind'];
    if (typeof opKind !== 'string') {
      return {
        ok: false,
        code: 'INVALID_OPERATION_KIND',
        message: `Operation "${rawId}" is missing its kind. No timeline changes were made.`,
      };
    }

    const dependsOn: readonly string[] = previousOpId !== undefined ? [previousOpId] : [];

    switch (opKind) {
      case 'marker.add': {
        const allowed = new Set(['id', 'kind', 'timeUs', 'label', 'color', 'markerKind']);
        if (!Object.keys(rawOp).every((k) => allowed.has(k))) {
          return {
            ok: false,
            code: 'UNKNOWN_OPERATION_FIELD',
            message: `Operation "${rawId}" (marker.add) has unsupported fields.`,
          };
        }
        if (!isNonNegativeInt(rawOp['timeUs']) || !isSafeStringValue(rawOp['label'], 120)) {
          return {
            ok: false,
            code: 'INVALID_MARKER_ADD',
            message: `Operation "${rawId}" (marker.add) needs a non-negative integer timeUs and safe label.`,
          };
        }
        const color = rawOp['color'];
        if (color !== undefined && (typeof color !== 'string' || !HEX_COLOR_RE.test(color))) {
          return {
            ok: false,
            code: 'INVALID_COLOR',
            message: `Operation "${rawId}" (marker.add) color must be #RRGGBB.`,
          };
        }
        const markerKind = rawOp['markerKind'];
        if (markerKind !== undefined && markerKind !== 'marker' && markerKind !== 'chapter') {
          return {
            ok: false,
            code: 'INVALID_MARKER_KIND',
            message: `Operation "${rawId}" has an invalid markerKind.`,
          };
        }
        const op: JoyCodeAddMarkerOperationV1 = {
          id: rawId,
          dependsOn,
          kind: 'marker.add',
          timeUs: rawOp['timeUs'],
          label: rawOp['label'].trim(),
          ...(color !== undefined ? { color } : {}),
          ...(markerKind !== undefined ? { markerKind } : {}),
        };
        compiledOps.push(op);
        targetDescriptions.push(`Add marker "${op.label}" at ${formatTimecodeUs(op.timeUs)}`);
        break;
      }

      case 'marker.remove': {
        const allowed = new Set(['id', 'kind', 'markerHandle']);
        if (!Object.keys(rawOp).every((k) => allowed.has(k))) {
          return {
            ok: false,
            code: 'UNKNOWN_OPERATION_FIELD',
            message: `Operation "${rawId}" (marker.remove) has unsupported fields.`,
          };
        }
        const binding = resolveMarkerBinding(snapshot, rawOp['markerHandle']);
        if (binding === undefined) {
          return {
            ok: false,
            code: 'UNKNOWN_MARKER_HANDLE',
            message: `Operation "${rawId}" references an unknown marker handle.`,
          };
        }
        const op: JoyCodeRemoveMarkerOperationV1 = {
          id: rawId,
          dependsOn,
          kind: 'marker.remove',
          markerId: binding.markerId,
        };
        compiledOps.push(op);
        targetDescriptions.push(
          `Remove marker "${binding.label}" at ${formatTimecodeUs(binding.timeUs)}`,
        );
        break;
      }

      case 'timeline.removeClip': {
        const allowed = new Set(['id', 'kind', 'clipHandle']);
        if (!Object.keys(rawOp).every((k) => allowed.has(k))) {
          return {
            ok: false,
            code: 'UNKNOWN_OPERATION_FIELD',
            message: `Operation "${rawId}" (timeline.removeClip) has unsupported fields.`,
          };
        }
        const binding = resolveClipBinding(snapshot, rawOp['clipHandle']);
        if (binding === undefined) {
          return {
            ok: false,
            code: 'UNKNOWN_CLIP_HANDLE',
            message: `Operation "${rawId}" references an unknown clip handle.`,
          };
        }
        if (binding.locked) {
          return {
            ok: false,
            code: 'LOCKED_TARGET',
            message: `Cannot remove locked clip "${binding.label}" (${binding.handle}).`,
          };
        }
        if (removedClipHandles.has(binding.handle)) {
          return {
            ok: false,
            code: 'DUPLICATE_CLIP_REMOVAL',
            message: `Clip "${binding.label}" (${binding.handle}) is targeted for removal more than once.`,
          };
        }
        removedClipHandles.add(binding.handle);
        const op: JoyCodeRemoveClipOperationV1 = {
          id: rawId,
          dependsOn,
          kind: 'timeline.removeClip',
          compositionId: snapshot.compositionId,
          trackId: binding.trackId,
          clipId: binding.clipId,
        };
        compiledOps.push(op);
        targetDescriptions.push(
          `Remove clip "${binding.label}" (${formatTimecodeUs(binding.startUs)}–${formatTimecodeUs(binding.startUs + binding.durationUs)})`,
        );
        break;
      }

      case 'timeline.moveClip': {
        const allowed = new Set(['id', 'kind', 'clipHandle', 'newStartUs', 'targetTrackHandle']);
        if (!Object.keys(rawOp).every((k) => allowed.has(k))) {
          return {
            ok: false,
            code: 'UNKNOWN_OPERATION_FIELD',
            message: `Operation "${rawId}" (timeline.moveClip) has unsupported fields.`,
          };
        }
        const clip = resolveClipBinding(snapshot, rawOp['clipHandle']);
        if (clip === undefined) {
          return {
            ok: false,
            code: 'UNKNOWN_CLIP_HANDLE',
            message: `Operation "${rawId}" references an unknown clip handle.`,
          };
        }
        if (clip.locked || removedClipHandles.has(clip.handle)) {
          return {
            ok: false,
            code: 'LOCKED_TARGET',
            message: `Cannot move locked or removed clip "${clip.label}".`,
          };
        }
        if (!isNonNegativeInt(rawOp['newStartUs'])) {
          return {
            ok: false,
            code: 'INVALID_TIME',
            message: `Operation "${rawId}" needs a non-negative integer newStartUs.`,
          };
        }
        let targetTrackId = clip.trackId;
        if (rawOp['targetTrackHandle'] !== undefined) {
          const targetTrack = resolveTrackBinding(snapshot, rawOp['targetTrackHandle']);
          if (targetTrack === undefined) {
            return {
              ok: false,
              code: 'UNKNOWN_TRACK_HANDLE',
              message: `Operation "${rawId}" references an unknown track handle.`,
            };
          }
          if (targetTrack.locked) {
            return {
              ok: false,
              code: 'LOCKED_TARGET',
              message: `Target track "${targetTrack.name}" is locked.`,
            };
          }
          targetTrackId = targetTrack.trackId;
        }
        const op: JoyCodeMoveClipOperationV1 = {
          id: rawId,
          dependsOn,
          kind: 'timeline.moveClip',
          compositionId: snapshot.compositionId,
          sourceTrackId: clip.trackId,
          targetTrackId,
          clipId: clip.clipId,
          newStartUs: rawOp['newStartUs'],
        };
        compiledOps.push(op);
        targetDescriptions.push(`Move clip "${clip.label}" to ${formatTimecodeUs(op.newStartUs)}`);
        break;
      }

      case 'timeline.trimClip': {
        const allowed = new Set(['id', 'kind', 'clipHandle', 'newStartUs', 'newEndUs']);
        if (!Object.keys(rawOp).every((k) => allowed.has(k))) {
          return {
            ok: false,
            code: 'UNKNOWN_OPERATION_FIELD',
            message: `Operation "${rawId}" (timeline.trimClip) has unsupported fields.`,
          };
        }
        const clip = resolveClipBinding(snapshot, rawOp['clipHandle']);
        if (clip === undefined) {
          return {
            ok: false,
            code: 'UNKNOWN_CLIP_HANDLE',
            message: `Operation "${rawId}" references an unknown clip handle.`,
          };
        }
        if (clip.locked || removedClipHandles.has(clip.handle)) {
          return {
            ok: false,
            code: 'LOCKED_TARGET',
            message: `Cannot trim locked or removed clip "${clip.label}".`,
          };
        }
        if (
          !isNonNegativeInt(rawOp['newStartUs']) ||
          !isNonNegativeInt(rawOp['newEndUs']) ||
          rawOp['newEndUs'] <= rawOp['newStartUs']
        ) {
          return {
            ok: false,
            code: 'INVALID_TIME_RANGE',
            message: `Operation "${rawId}" needs valid integer newStartUs < newEndUs.`,
          };
        }
        const op: JoyCodeTrimClipOperationV1 = {
          id: rawId,
          dependsOn,
          kind: 'timeline.trimClip',
          compositionId: snapshot.compositionId,
          trackId: clip.trackId,
          clipId: clip.clipId,
          newStartUs: rawOp['newStartUs'],
          newEndUs: rawOp['newEndUs'],
        };
        compiledOps.push(op);
        targetDescriptions.push(
          `Trim clip "${clip.label}" to ${formatTimecodeUs(op.newStartUs)}–${formatTimecodeUs(op.newEndUs)}`,
        );
        break;
      }

      case 'timeline.splitClip': {
        const allowed = new Set(['id', 'kind', 'clipHandle', 'atUs']);
        if (!Object.keys(rawOp).every((k) => allowed.has(k))) {
          return {
            ok: false,
            code: 'UNKNOWN_OPERATION_FIELD',
            message: `Operation "${rawId}" (timeline.splitClip) has unsupported fields.`,
          };
        }
        const clip = resolveClipBinding(snapshot, rawOp['clipHandle']);
        if (clip === undefined) {
          return {
            ok: false,
            code: 'UNKNOWN_CLIP_HANDLE',
            message: `Operation "${rawId}" references an unknown clip handle.`,
          };
        }
        if (clip.locked || removedClipHandles.has(clip.handle)) {
          return {
            ok: false,
            code: 'LOCKED_TARGET',
            message: `Cannot split locked or removed clip "${clip.label}".`,
          };
        }
        if (
          !isNonNegativeInt(rawOp['atUs']) ||
          rawOp['atUs'] <= clip.startUs ||
          rawOp['atUs'] >= clip.startUs + clip.durationUs
        ) {
          return {
            ok: false,
            code: 'INVALID_SPLIT_POINT',
            message: `Split time for clip "${clip.label}" must be strictly inside its range.`,
          };
        }
        const op: JoyCodeSplitClipOperationV1 = {
          id: rawId,
          dependsOn,
          kind: 'timeline.splitClip',
          compositionId: snapshot.compositionId,
          trackId: clip.trackId,
          clipId: clip.clipId,
          atUs: rawOp['atUs'],
        };
        compiledOps.push(op);
        targetDescriptions.push(`Split clip "${clip.label}" at ${formatTimecodeUs(op.atUs)}`);
        break;
      }

      case 'title.insertCard': {
        const allowed = new Set([
          'id',
          'kind',
          'text',
          'startUs',
          'durationUs',
          'backgroundColor',
          'textColor',
          'fontSizePx',
          'placementPreset',
        ]);
        if (!Object.keys(rawOp).every((k) => allowed.has(k))) {
          return {
            ok: false,
            code: 'UNKNOWN_OPERATION_FIELD',
            message: `Operation "${rawId}" (title.insertCard) has unsupported fields.`,
          };
        }
        if (
          !isSafeStringValue(rawOp['text'], 500) ||
          !isNonNegativeInt(rawOp['startUs']) ||
          !isValidDurationUs(rawOp['durationUs']) ||
          typeof rawOp['backgroundColor'] !== 'string' ||
          !HEX_COLOR_RE.test(rawOp['backgroundColor'])
        ) {
          return {
            ok: false,
            code: 'INVALID_TITLE_CARD',
            message: `Operation "${rawId}" (title.insertCard) needs valid text, startUs, durationUs, and #RRGGBB backgroundColor.`,
          };
        }
        const textColor = rawOp['textColor'] === undefined ? '#FFFFFF' : rawOp['textColor'];
        if (typeof textColor !== 'string' || !HEX_COLOR_RE.test(textColor)) {
          return {
            ok: false,
            code: 'INVALID_COLOR',
            message: `Operation "${rawId}" (title.insertCard) textColor must be #RRGGBB.`,
          };
        }
        const fontSizePx = rawOp['fontSizePx'];
        if (
          fontSizePx !== undefined &&
          (typeof fontSizePx !== 'number' ||
            !Number.isSafeInteger(fontSizePx) ||
            fontSizePx < 12 ||
            fontSizePx > 320)
        ) {
          return {
            ok: false,
            code: 'INVALID_FONT_SIZE',
            message: `Operation "${rawId}" fontSizePx must be an integer between 12 and 320.`,
          };
        }
        const placementPreset = rawOp['placementPreset'];
        if (placementPreset !== undefined && !isPlacementPreset(placementPreset)) {
          return {
            ok: false,
            code: 'INVALID_PLACEMENT',
            message: `Operation "${rawId}" placementPreset is invalid.`,
          };
        }
        const op: JoyCodeInsertTitleCardOperationV1 = {
          id: rawId,
          dependsOn,
          kind: 'title.insertCard',
          text: rawOp['text'].trim(),
          startUs: rawOp['startUs'],
          durationUs: rawOp['durationUs'],
          backgroundColor: rawOp['backgroundColor'].toUpperCase(),
          textColor: textColor.toUpperCase(),
          ...(fontSizePx !== undefined ? { fontSizePx } : {}),
          ...(placementPreset !== undefined ? { placementPreset } : {}),
        };
        compiledOps.push(op);
        targetDescriptions.push(
          `Add ${(op.durationUs / 1_000_000).toFixed(op.durationUs % 1_000_000 === 0 ? 0 : 2)}s title card "${op.text}" (${op.backgroundColor} background, ${op.textColor} centered text) at ${formatTimecodeUs(op.startUs)}`,
        );
        break;
      }

      case 'text.insertTemplate': {
        const allowed = new Set([
          'id',
          'kind',
          'templateId',
          'content',
          'startUs',
          'durationUs',
          'placementPreset',
        ]);
        if (!Object.keys(rawOp).every((k) => allowed.has(k))) {
          return {
            ok: false,
            code: 'UNKNOWN_OPERATION_FIELD',
            message: `Operation "${rawId}" (text.insertTemplate) has unsupported fields.`,
          };
        }
        if (
          !isSafeStringValue(rawOp['templateId'], 64) ||
          !isSafeStringValue(rawOp['content'], 500) ||
          !isNonNegativeInt(rawOp['startUs']) ||
          !isValidDurationUs(rawOp['durationUs'])
        ) {
          return {
            ok: false,
            code: 'INVALID_TEXT_INSERT',
            message: `Operation "${rawId}" (text.insertTemplate) has invalid arguments.`,
          };
        }
        if (
          rawOp['placementPreset'] !== undefined &&
          !isPlacementPreset(rawOp['placementPreset'])
        ) {
          return {
            ok: false,
            code: 'INVALID_TEXT_INSERT',
            message: `Operation "${rawId}" (text.insertTemplate) has an unsupported placementPreset.`,
          };
        }
        const preset: JoyCodePlacementPreset =
          rawOp['placementPreset'] === undefined ? 'center' : rawOp['placementPreset'];
        const op: JoyCodeInsertTemplateOperationV1 = {
          id: rawId,
          dependsOn,
          kind: 'text.insertTemplate',
          templateId: rawOp['templateId'].trim(),
          content: rawOp['content'].trim(),
          startUs: rawOp['startUs'],
          durationUs: rawOp['durationUs'],
          placementPreset: preset,
        };
        compiledOps.push(op);
        targetDescriptions.push(
          `Add text "${op.content}" at ${formatTimecodeUs(op.startUs)} (${(op.durationUs / 1_000_000).toFixed(1)}s)`,
        );
        break;
      }

      case 'text.setContent': {
        const allowed = new Set(['id', 'kind', 'objectHandle', 'content']);
        if (!Object.keys(rawOp).every((k) => allowed.has(k))) {
          return {
            ok: false,
            code: 'UNKNOWN_OPERATION_FIELD',
            message: `Operation "${rawId}" (text.setContent) has unsupported fields.`,
          };
        }
        const textObj = resolveTextObjectBinding(snapshot, rawOp['objectHandle']);
        if (textObj === undefined) {
          return {
            ok: false,
            code: 'UNKNOWN_TEXT_HANDLE',
            message: `Operation "${rawId}" references an unknown text object handle.`,
          };
        }
        if (!isSafeStringValue(rawOp['content'], 500)) {
          return {
            ok: false,
            code: 'INVALID_TEXT_CONTENT',
            message: `Operation "${rawId}" needs valid text content.`,
          };
        }
        const op: JoyCodeSetTextContentOperationV1 = {
          id: rawId,
          dependsOn,
          kind: 'text.setContent',
          objectId: textObj.objectId,
          content: rawOp['content'].trim(),
        };
        compiledOps.push(op);
        targetDescriptions.push(`Update text "${textObj.text}" -> "${op.content}"`);
        break;
      }

      default:
        return {
          ok: false,
          code: 'UNSUPPORTED_OPERATION',
          message: `Operation "${opKind}" is not supported from Telegram. No timeline changes were made.`,
        };
    }
    previousOpId = rawId;
  }

  return {
    ok: true,
    envelope: {
      version: TELEGRAM_EDIT_PLAN_VERSION,
      kind: 'edit_plan',
      summary: parsed['summary'].trim(),
      operations: compiledOps,
      targetDescriptions,
    },
  };
}

export function formatTimecodeUs(timeUs: number): string {
  const safeUs = Math.max(0, Math.round(timeUs));
  const totalSeconds = Math.floor(safeUs / 1_000_000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

export interface TelegramEditProposalPresentation {
  readonly summary: string;
  readonly details: readonly string[];
  readonly approveLabel: string;
}

/**
 * Generates trusted review summary, diff bullet points, and unmistakable button label
 * solely from verified JOY operations + simulated before/after diff (never from model claims).
 */
export function buildTelegramEditProposalPresentation(input: {
  readonly sessionAlias: string;
  readonly compositionName: string;
  readonly targetDescriptions: readonly string[];
  readonly risk: TimelineEditRiskClassification;
}): TelegramEditProposalPresentation {
  const removedCount = input.risk.diff?.removedClipIds.length ?? 0;
  const addedCount = input.risk.diff?.addedClipIds.length ?? 0;
  const markerAddedCount = input.risk.diff?.addedMarkerIds.length ?? 0;
  const markerRemovedCount = input.risk.diff?.removedMarkerIds.length ?? 0;

  let approveLabel = 'Approve once';
  if (removedCount > 0) {
    approveLabel = `Approve once - remove ${removedCount} ${removedCount === 1 ? 'clip' : 'clips'}`;
  } else if (markerRemovedCount > 0) {
    approveLabel = `Approve once - remove ${markerRemovedCount} ${markerRemovedCount === 1 ? 'marker' : 'markers'}`;
  } else if (input.risk.destructive) {
    approveLabel = 'Approve once - destructive edit';
  }

  const parts: string[] = [];
  if (removedCount > 0)
    parts.push(`Remove ${removedCount} ${removedCount === 1 ? 'clip' : 'clips'}`);
  if (addedCount > 0) parts.push(`add ${addedCount} ${addedCount === 1 ? 'item' : 'items'}`);
  if (markerAddedCount > 0)
    parts.push(`add ${markerAddedCount} ${markerAddedCount === 1 ? 'marker' : 'markers'}`);
  if (markerRemovedCount > 0)
    parts.push(`remove ${markerRemovedCount} ${markerRemovedCount === 1 ? 'marker' : 'markers'}`);
  const summary =
    parts.length > 0
      ? parts.join(', ').replace(/^./, (c) => c.toUpperCase())
      : 'Proposed timeline edit';

  const details: string[] = [
    `Session: ${input.sessionAlias} · Composition: ${input.compositionName}`,
    ...input.targetDescriptions.slice(0, 8),
    ...(input.targetDescriptions.length > 8
      ? [`+${input.targetDescriptions.length - 8} more changes`]
      : []),
    'Source files remain intact.',
  ];

  return {
    summary,
    details,
    approveLabel: approveLabel.slice(0, 60),
  };
}
