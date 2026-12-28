/**
 * Pure domain model for Program Monitor's "Director's Slate & Live Studio Dailies"
 * (`MonitorAgentStage`) and the empty-timeline whisper bar (`LIVE-MONITOR-STAGE-PLAN.md`).
 *
 * Zero React or PixiJS imports so this module stays pure, fast to test, and safe
 * to route into the lazy `joy-monitor-stage` bundle chunk.
 */

import type { AgentPresenceState } from '../agent-presence.js';
import {
  buildAcpProjectKey,
  matchesAcpProjectScope,
  type AcpAssetDepartment,
  type AcpDailyFrame,
  type AcpLiveTurnState,
  type AcpLiveTurnStoreSnapshot,
  type AcpPendingPermissionState,
  type AcpScoutedAssetChip,
} from './acp-live-turn-store.js';
import type { PublicTaskStepItem } from './public-parts-view.js';
import {
  compactDisplayPath,
  formatPermissionRequestSummary,
  formatToolStep,
} from './tool-step-formatter.js';

export type MonitorStagePhase =
  | 'awaiting-approval'
  | 'assembling-timeline'
  | 'rendering-frames'
  | 'mixing-audio'
  | 'authoring-scene'
  | 'scouting-assets'
  | 'planning';

export const MONITOR_STAGE_PHASE_LABELS: Readonly<Record<MonitorStagePhase, string>> = {
  'awaiting-approval': 'AWAITING APPROVAL',
  'assembling-timeline': 'ASSEMBLING TIMELINE',
  'rendering-frames': 'RENDERING FRAMES',
  'mixing-audio': 'MIXING AUDIO',
  'authoring-scene': 'AUTHORING SCENE',
  'scouting-assets': 'SCOUTING ASSETS',
  planning: 'PLANNING PRODUCTION',
};

export interface SelectProjectMonitorStageInput {
  readonly acpSnapshot: AcpLiveTurnStoreSnapshot;
  readonly presenceState?: AgentPresenceState | undefined;
  readonly timelineProjectId: string;
  readonly catalogProjectId?: string | undefined;
}

export interface ActiveMonitorStageStateBase {
  readonly projectKey: string;
  readonly phase: MonitorStagePhase;
  readonly phaseLabel: string;
  readonly headline: string;
  readonly startedAtMs: number;
  readonly actionCount: number;
  readonly assetCount: number;
  readonly steps: readonly PublicTaskStepItem[];
  readonly scoutedAssets: readonly AcpScoutedAssetChip[];
  readonly dailies: readonly AcpDailyFrame[];
  readonly pendingPermission?: AcpPendingPermissionState | undefined;
  readonly agentLabel: string;
  readonly isAcp: boolean;
  readonly threadId?: string | undefined;
}

export type ProjectMonitorStageState =
  | { readonly mode: 'hidden' }
  | ({ readonly mode: 'active-slate' } & ActiveMonitorStageStateBase)
  | ({ readonly mode: 'active-dailies' } & ActiveMonitorStageStateBase)
  | {
      readonly mode: 'retained-dailies';
      readonly projectKey: string;
      readonly dailies: readonly AcpDailyFrame[];
      readonly outcome: 'completed' | 'cancelled' | 'failed';
      readonly finishedAtMs: number;
      readonly agentLabel: string;
    };

const MAX_CHIP_LABEL_CHARS = 36;

const AUDIO_MUSIC_HINT_RE =
  /(?:music|bgm|score|soundtrack|ambient|bed|loop|theme|song|melody|cinematic|orchestra|piano|synthwave|lofi|underscore)/iu;

const ASSET_PATH_TOKEN_RE =
  /(?:[A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._\-\s]+)*\.(?:glb|gltf|webm|mov|mp4|wav|mp3|flac|ogg|m4a|cube|hdr|exr|ttf|otf|woff2|html))\b/giu;

const ASSET_EXTENSION_DEPARTMENT: Readonly<Record<string, AcpAssetDepartment>> = {
  glb: '3D',
  gltf: '3D',
  webm: 'VFX',
  mov: 'VFX',
  mp4: 'VIDEO',
  cube: 'LOOK',
  hdr: 'LOOK',
  exr: 'LOOK',
  ttf: 'FONT',
  otf: 'FONT',
  woff2: 'FONT',
  html: 'SCENE',
};

function compactBasename(rawToken: string): string {
  const clean = rawToken.trim().replace(/^["'`(<[]+|["'`>)\],;:]+$/gu, '');
  if (clean.length === 0) return '';
  const display = compactDisplayPath(clean);
  const slashIdx = display.lastIndexOf('/');
  const base = slashIdx >= 0 ? display.slice(slashIdx + 1) : display;
  if (base.length <= MAX_CHIP_LABEL_CHARS) return base;
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx > 0 && base.length - dotIdx <= 8) {
    const ext = base.slice(dotIdx);
    return `${base.slice(0, Math.max(1, MAX_CHIP_LABEL_CHARS - ext.length - 1))}…${ext}`;
  }
  return `${base.slice(0, MAX_CHIP_LABEL_CHARS - 1)}…`;
}

function classifyAssetDepartment(token: string, ext: string): AcpAssetDepartment | undefined {
  if (ext === 'wav' || ext === 'mp3' || ext === 'flac' || ext === 'ogg' || ext === 'm4a') {
    return AUDIO_MUSIC_HINT_RE.test(token) ? 'MUSIC' : 'SFX';
  }
  return ASSET_EXTENSION_DEPARTMENT[ext];
}

/**
 * Extracts compact, privacy-safe typed asset chips (`3D`, `VFX`, `VIDEO`, `SFX`,
 * `MUSIC`, `LOOK`, `FONT`, `SCENE`) from an ACP tool call without ever exposing
 * raw filesystem directory prefixes.
 */
export function extractScoutedAssetChipsFromTool(tool: {
  readonly label: string;
  readonly argsSummary?: string | undefined;
  readonly resultSummary?: string | undefined;
  readonly seenAtMs?: number | undefined;
}): readonly AcpScoutedAssetChip[] {
  const seenAtMs = tool.seenAtMs ?? Date.now();
  const chips: AcpScoutedAssetChip[] = [];
  const seenKeys = new Set<string>();

  const pushChip = (department: AcpAssetDepartment, label: string) => {
    if (label.length === 0) return;
    const id = `${department}:${label.toLowerCase()}`;
    if (seenKeys.has(id)) return;
    seenKeys.add(id);
    chips.push({ id, department, label, seenAtMs });
  };

  const normalizedLabel = tool.label
    .trim()
    .toLowerCase()
    .replace(/^(?:mcp__[^_]+__|joy-media__)/iu, '');
  if (normalizedLabel.startsWith('joy_scene_')) {
    const action = normalizedLabel.slice('joy_scene_'.length).replace(/_/gu, ' ').trim();
    const label = compactBasename(action.length > 0 ? `scene-${action}` : '3d-scene');
    pushChip('SCENE', label);
  }

  const corpus = [tool.label, tool.argsSummary ?? '', tool.resultSummary ?? ''].join('\n');
  ASSET_PATH_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ASSET_PATH_TOKEN_RE.exec(corpus)) !== null) {
    const token = match[0];
    const dotIdx = token.lastIndexOf('.');
    if (dotIdx < 0) continue;
    const ext = token.slice(dotIdx + 1).toLowerCase();
    const department = classifyAssetDepartment(token, ext);
    if (department === undefined) continue;
    const label = compactBasename(token);
    if (label.length === 0) continue;
    pushChip(department, label);
    if (chips.length >= 6) break;
  }

  return chips;
}

/**
 * Classifies the deterministic Director's Slate eyebrow phase from the active/recent
 * ACP tool call and pending permission state.
 */
export function deriveMonitorStagePhase(
  turn:
    | Pick<
        AcpLiveTurnState,
        'activeTool' | 'completedTools' | 'steps' | 'dailies' | 'scoutedAssets'
      >
    | undefined,
  pendingPermission?: AcpPendingPermissionState | undefined,
): MonitorStagePhase {
  if (pendingPermission !== undefined) return 'awaiting-approval';
  if (turn === undefined) return 'planning';

  const probe =
    turn.activeTool ??
    (turn.completedTools.length > 0
      ? turn.completedTools[turn.completedTools.length - 1]
      : undefined);

  if (probe === undefined) return 'planning';

  const rawLabel = probe.label
    .trim()
    .toLowerCase()
    .replace(/^(?:mcp__[^_]+__|joy-media__)/iu, '');
  const argsLower = (probe.argsSummary ?? '').toLowerCase();
  const combined = `${rawLabel} ${argsLower}`;

  if (
    rawLabel === 'joy_edit' ||
    rawLabel === 'joy_undo' ||
    /\b(?:joy_edit|joy_undo|media\.import|composition\.|timeline\.|text\.inserttemplate|caption\.)\b/iu.test(
      combined,
    )
  ) {
    return 'assembling-timeline';
  }

  if (
    /\b(?:chatterbox|voiceover|speech|tts|loudnorm|amix|aresample|sox|audio[-_ ]?mix|mix[-_ ]?audio|sfx)\b/iu.test(
      combined,
    ) ||
    (/(?:ffmpeg|python|node)/iu.test(combined) &&
      /\.(?:wav|mp3|flac|ogg|m4a)\b/iu.test(combined) &&
      !/\.(?:mp4|png|jpe?g|webp)\b/iu.test(combined))
  ) {
    return 'mixing-audio';
  }

  if (
    rawLabel.startsWith('joy_render') ||
    rawLabel === 'render' ||
    /\b(?:joy_render|ffmpeg|ffprobe|playwright|chromium|screenshot|capture[-_ ]?frame|render\.mjs|render[-_ ]?frames|proofs?)\b/iu.test(
      combined,
    )
  ) {
    return 'rendering-frames';
  }

  if (
    rawLabel.startsWith('joy_scene_') ||
    /\b(?:joy_scene_|three\.js|webgl|shader|glsl|scene[-_a-z0-9]*\.html)\b/iu.test(combined)
  ) {
    return 'authoring-scene';
  }

  const formatted = formatToolStep({
    label: probe.label,
    status: probe.status,
    argsSummary: probe.argsSummary,
    resultSummary: probe.resultSummary,
    errorDetail: probe.errorDetail,
  });

  if (formatted.kind === 'timeline') return 'assembling-timeline';
  if (formatted.kind === 'render') return 'rendering-frames';
  if (formatted.kind === 'write') return 'authoring-scene';
  if (
    formatted.kind === 'search' ||
    formatted.kind === 'read' ||
    rawLabel === 'joy_project_inspect' ||
    rawLabel === 'joy_targets_discover' ||
    /\b(?:joy-media-assets|asset[-_ ]?library|search[-_ ]?assets)\b/iu.test(combined)
  ) {
    return 'scouting-assets';
  }

  if (formatted.kind === 'task' || formatted.kind === 'wait') return 'planning';

  return (turn.scoutedAssets?.length ?? 0) > 0 && turn.completedTools.length <= 2
    ? 'scouting-assets'
    : 'planning';
}

function mapPresencePhaseToStagePhase(phase: AgentPresenceState['phase']): MonitorStagePhase {
  switch (phase) {
    case 'awaiting-approval':
      return 'awaiting-approval';
    case 'applying':
      return 'assembling-timeline';
    case 'previewing':
      return 'rendering-frames';
    case 'inspecting':
      return 'scouting-assets';
    default:
      return 'planning';
  }
}

function deriveHeadline(
  turn: AcpLiveTurnState,
  pendingPermission: AcpPendingPermissionState | undefined,
): string {
  if (pendingPermission !== undefined) {
    return formatPermissionRequestSummary(pendingPermission).heading;
  }
  if (turn.activeTool !== undefined) {
    return formatToolStep(turn.activeTool).fullTitle;
  }
  if (turn.completedTools.length > 0) {
    return formatToolStep(turn.completedTools[turn.completedTools.length - 1]!).fullTitle;
  }
  const activeStep = turn.steps.find((step) => step.status === 'in_progress') ?? turn.steps[0];
  if (activeStep !== undefined && activeStep.title.trim().length > 0) {
    return activeStep.title.trim();
  }
  return 'Preparing production plan';
}

/**
 * Selects the Program Monitor Agent Stage view state for the active project,
 * enforcing strict dual-key `(catalogProjectId, timelineProjectId)` isolation.
 */
export function selectProjectMonitorStage(
  input: SelectProjectMonitorStageInput,
): ProjectMonitorStageState {
  const { acpSnapshot, presenceState, timelineProjectId, catalogProjectId } = input;
  const projectKey = buildAcpProjectKey(timelineProjectId, catalogProjectId);

  const activeTurns = Object.values(acpSnapshot.activeByThread);
  let matchedTurn: AcpLiveTurnState | undefined;
  for (const turn of activeTurns) {
    if (!matchesAcpProjectScope(turn, timelineProjectId, catalogProjectId)) continue;
    if (matchedTurn === undefined || turn.startedAtMs >= matchedTurn.startedAtMs) {
      matchedTurn = turn;
    }
  }

  if (matchedTurn !== undefined) {
    const pendingPermission = acpSnapshot.pendingPermissionByThread[matchedTurn.threadId];
    const phase = deriveMonitorStagePhase(matchedTurn, pendingPermission);
    const dailies = matchedTurn.dailies ?? [];
    const scoutedAssets = matchedTurn.scoutedAssets ?? [];
    const actionCount =
      matchedTurn.completedTools.length + (matchedTurn.activeTool !== undefined ? 1 : 0);
    const agentLabel =
      matchedTurn.agentLabel !== undefined && matchedTurn.agentLabel.trim().length > 0
        ? matchedTurn.agentLabel.trim()
        : 'Joy Code';

    const base: ActiveMonitorStageStateBase = {
      projectKey,
      phase,
      phaseLabel: MONITOR_STAGE_PHASE_LABELS[phase],
      headline: deriveHeadline(matchedTurn, pendingPermission),
      startedAtMs: matchedTurn.startedAtMs,
      actionCount,
      assetCount: scoutedAssets.length,
      steps: matchedTurn.steps.length >= 2 ? matchedTurn.steps : [],
      scoutedAssets,
      dailies,
      ...(pendingPermission !== undefined ? { pendingPermission } : {}),
      agentLabel,
      isAcp: true,
      threadId: matchedTurn.threadId,
    };

    return dailies.length > 0
      ? { mode: 'active-dailies', ...base }
      : { mode: 'active-slate', ...base };
  }

  // Non-ACP built-in Joy Agent runs: never mirror an ACP turn from another catalog project.
  if (presenceState !== undefined && presenceState.status === 'active') {
    const belongsToAnyAcpTurn =
      (presenceState.runId !== undefined &&
        activeTurns.some((turn) => turn.reqId === presenceState.runId)) ||
      (presenceState.operationKind?.startsWith('acp.') ?? false);
    const matchesPresenceProject =
      presenceState.projectId === timelineProjectId ||
      (catalogProjectId !== undefined && presenceState.projectId === catalogProjectId);
    if (!belongsToAnyAcpTurn && matchesPresenceProject) {
      const phase = mapPresencePhaseToStagePhase(presenceState.phase);
      const parsedStart =
        presenceState.phaseStartedAt !== undefined
          ? Date.parse(presenceState.phaseStartedAt)
          : Number.NaN;
      return {
        mode: 'active-slate',
        projectKey,
        phase,
        phaseLabel: MONITOR_STAGE_PHASE_LABELS[phase],
        headline:
          presenceState.stepLabel !== undefined && presenceState.stepLabel.trim().length > 0
            ? presenceState.stepLabel.trim()
            : 'Working…',
        startedAtMs: Number.isFinite(parsedStart) ? parsedStart : Date.now(),
        actionCount: 0,
        assetCount: 0,
        steps: [],
        scoutedAssets: [],
        dailies: [],
        agentLabel: 'Joy Code',
        isAcp: false,
      };
    }
  }

  // Option B: Post-turn retained dailies on an empty timeline for this exact dual-key project.
  const retained = acpSnapshot.retainedDailiesByProject[projectKey];
  if (
    retained !== undefined &&
    retained.dailies.length > 0 &&
    matchesAcpProjectScope(retained, timelineProjectId, catalogProjectId)
  ) {
    return {
      mode: 'retained-dailies',
      projectKey: retained.projectKey,
      dailies: retained.dailies,
      outcome: retained.outcome,
      finishedAtMs: retained.finishedAtMs,
      agentLabel:
        retained.agentLabel !== undefined && retained.agentLabel.trim().length > 0
          ? retained.agentLabel.trim()
          : 'Joy Code',
    };
  }

  return { mode: 'hidden' };
}

/** Formats elapsed milliseconds as `HH:MM:SS` for the isolated 1 Hz stage timecode leaf. */
export function formatStageTimecode(elapsedMs: number): string {
  const safeSec = Math.max(0, Math.floor((Number.isFinite(elapsedMs) ? elapsedMs : 0) / 1000));
  const hours = Math.floor(safeSec / 3600);
  const minutes = Math.floor((safeSec % 3600) / 60);
  const seconds = safeSec % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/** Returns true when a daily frame's sniffed aspect ratio diverges from the composition frame. */
export function hasFrameAspectMismatch(
  frame: { readonly width?: number | undefined; readonly height?: number | undefined },
  target: { readonly width: number; readonly height: number },
  tolerance = 0.02,
): boolean {
  if (
    frame.width === undefined ||
    frame.height === undefined ||
    frame.width <= 0 ||
    frame.height <= 0 ||
    target.width <= 0 ||
    target.height <= 0
  ) {
    return false;
  }
  const frameAspect = frame.width / frame.height;
  const targetAspect = target.width / target.height;
  return Math.abs(frameAspect - targetAspect) > tolerance;
}

/**
 * Picks the auto-follow daily frame: prefers the newest `proof` or `render` frame
 * once renders begin arriving, falling back to the newest `library` scout image.
 */
export function pickDefaultDailyFrame(
  dailies: readonly AcpDailyFrame[],
): AcpDailyFrame | undefined {
  for (let i = dailies.length - 1; i >= 0; i -= 1) {
    const frame = dailies[i]!;
    if (frame.sourceKind === 'proof' || frame.sourceKind === 'render') return frame;
  }
  return dailies[dailies.length - 1];
}
