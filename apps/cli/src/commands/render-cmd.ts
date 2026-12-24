/* global console, process, setImmediate */
/**
 * Headless batch render command.
 *
 * `joy render --project <id|file.json> --preset <mp4|webm|prores> --out <dir>`
 *
 * IMPORTANT: this command does NOT encode video or audio. It walks every clip
 * of every enabled track of the root composition, accumulates frame counts and
 * emits progress, then writes a per-render *plan manifest* to
 * `<out>/<projectId>.<ext>.manifest.json`. No media file is produced, and every
 * human message and the final JSON event say so (`mediaProduced: false`).
 *
 * Streams progress either as a progress bar (human mode, TTY only) or as
 * newline-delimited JSON events (`--json`). In `--json` mode stdout carries
 * ONLY events, and the last event is always `complete` (exit 0) or `error`
 * (exit non-zero).
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import {
  addPrimitiveNodeToScene,
  createDefaultEditableSceneDocument,
  NON_FILE_ASSET_KINDS,
  validateSceneDocumentV1,
  type AssetRecordV1,
  type SceneDocumentV1,
} from '@joy-media/project-schema';
import type { CliFlags } from '../cli.js';
import {
  probeHeadlessRenderBackend,
  renderHeadlessFixtureWithBackend,
  resolvePackagedCompanionBinaries,
  type HeadlessRenderBackendReport,
  type ProbeHeadlessRenderBackendOptions,
} from '../utils/windows-render-runtime.js';
import { folderProfile, locateFolderProject } from '../utils/project-folder-route.js';
import {
  openProjectFolder,
  openProjectFolderDiscover,
  readSavedProjectHead,
  readSavedProjectHeadFromDatabase,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { getDefaultSqlitePath } from '../utils/config.js';
import type { JoyMcpRenderFormat, JoyMcpRenderPreset } from '@joy-media/agent-tools';
import { renderSavedProjectArtifact } from '../mcp/headless-project-render.js';
import { FlagValidationError, parseIntFlag } from '../utils/flags.js';
import {
  c,
  emitStructuredCliValue,
  logError,
  logInfo,
  logStep,
  logSuccess,
  logWarn,
  printBanner,
} from '../utils/logger.js';
import { listProjects, loadProject, type createDefaultProject } from '../utils/project-loader.js';
import { createAssetLibraryFileCheck, resolveAssetLibraryDirectory } from './assets-cmd.js';

export interface RenderCommandFlags {
  project?: string | undefined;
  preset?: string | undefined;
  out?: string | undefined;
  concurrency?: number | undefined;
  json?: boolean | undefined;
  sqlitePath?: string | undefined;
  allowMissing?: boolean | undefined;
}

export interface RenderPresetSpec {
  readonly id: 'mp4' | 'webm' | 'prores';
  readonly container: string;
  readonly videoCodec: string;
  readonly audioCodec: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly extension: string;
}

export const RENDER_PRESETS: Readonly<Record<RenderPresetSpec['id'], RenderPresetSpec>> = {
  mp4: {
    id: 'mp4',
    container: 'mp4',
    videoCodec: 'h264',
    audioCodec: 'aac',
    width: 1080,
    height: 1920,
    fps: 30,
    extension: 'mp4',
  },
  webm: {
    id: 'webm',
    container: 'webm',
    videoCodec: 'vp9',
    audioCodec: 'opus',
    width: 1080,
    height: 1920,
    fps: 30,
    extension: 'webm',
  },
  prores: {
    id: 'prores',
    container: 'mov',
    videoCodec: 'prores-ks',
    audioCodec: 'pcm-s24le',
    width: 1080,
    height: 1920,
    fps: 30,
    extension: 'mov',
  },
};

/** Same ceiling `timeline add-clip --duration` enforces (24 h). */
export const MAX_CLIP_DURATION_US = 86_400 * 1_000_000;

/** Frames processed between yields to the event loop (keeps SIGINT/SIGTERM responsive). */
const FRAMES_PER_SLICE = 262_144;

export const MANIFEST_ONLY_MESSAGE =
  'Manifest only - no video file written. This command records the render plan; it does not encode media.';
export const NOTHING_RENDERED_MESSAGE =
  'Nothing rendered - the project has no clips on enabled tracks. No manifest and no video file were written.';

export interface RenderClipEvent {
  readonly type: 'clip';
  readonly projectId: string;
  readonly trackId: string;
  readonly clipId: string;
  readonly progress: number;
  readonly framesRendered: number;
  readonly totalFrames: number;
}

export interface RenderTrackEvent {
  readonly type: 'track';
  readonly projectId: string;
  readonly trackId: string;
  readonly trackName: string;
  readonly clipCount: number;
}

export interface RenderStartEvent {
  readonly type: 'start';
  readonly projectId: string;
  readonly title: string;
  readonly preset: RenderPresetSpec['id'];
  readonly outDir: string;
  readonly totalFrames: number;
  readonly totalClips: number;
  readonly concurrency: number;
  readonly ts: string;
}

export interface RenderCompleteEvent {
  readonly type: 'complete';
  readonly projectId: string;
  readonly preset: RenderPresetSpec['id'];
  readonly outDir: string;
  readonly artifactPath: string;
  /** SHA-256 of the exact manifest bytes, absent when no manifest was written. */
  readonly manifestSha256?: string;
  readonly totalFrames: number;
  readonly durationMs: number;
  readonly ts: string;
  /** Always `false`: this command writes a plan manifest, never a video/audio file. */
  readonly mediaProduced: false;
  /** `true` when `artifactPath` points at a manifest that was written. */
  readonly manifestWritten: boolean;
  /** Human-readable statement of what was (and was not) produced. */
  readonly message: string;
  /** Non-fatal findings (skipped tracks, preset/project mismatch, ...). */
  readonly warnings: readonly string[];
}

export type RenderErrorCode =
  | 'usage'
  | 'project-load'
  | 'project-folder-unsupported'
  | 'invalid-project'
  | 'output'
  | 'cancelled'
  | 'missing-media'
  | 'internal';

export interface RenderErrorEvent {
  readonly type: 'error';
  readonly projectId: string;
  readonly message: string;
  readonly ts: string;
  /** Machine-readable failure category. */
  readonly code?: RenderErrorCode;
}

export type RenderEvent =
  RenderStartEvent | RenderClipEvent | RenderTrackEvent | RenderCompleteEvent | RenderErrorEvent;

export interface RenderCommandResult {
  readonly exitCode: number;
  readonly projectId: string;
  readonly preset: RenderPresetSpec['id'];
  readonly outDir: string;
  readonly artifactPath: string;
  /** SHA-256 of the exact manifest bytes, absent when no manifest was written. */
  readonly manifestSha256?: string;
  readonly totalFrames: number;
  readonly totalClips: number;
  readonly durationMs: number;
  readonly mediaProduced: false;
  readonly manifestWritten: boolean;
  readonly warnings: readonly string[];
}

let activePlanCancellation: ((signal: NodeJS.Signals) => void) | undefined;

/** Let an active legacy plan stop before the entrypoint exits. */
export function signalRenderPlan(signal: NodeJS.Signals): boolean {
  if (!activePlanCancellation) return false;
  activePlanCancellation(signal);
  return true;
}

export async function handleRenderCommand(args: string[], flags: CliFlags): Promise<number> {
  void args;
  const json = Boolean(flags.json);
  const projectHint = flags.project ?? '';
  let signalProjectId = projectHint;
  const controller = flags.machine === undefined ? new AbortController() : undefined;
  const cancel = (signal: NodeJS.Signals) => controller?.abort(signal);
  if (controller) activePlanCancellation = cancel;

  try {
    const presetRaw = (flags.preset ?? 'mp4').toLowerCase();
    if (!isRenderPresetId(presetRaw)) {
      return failCommand(
        json,
        projectHint,
        'usage',
        `Unknown render preset "${presetRaw}". Available: mp4, webm, prores.`,
        2,
      );
    }
    const preset = presetRaw as RenderPresetSpec['id'];

    if (flags.hostReport === true) {
      return handleRenderHostReport(flags, json);
    }
    if (flags.headlessFixture !== undefined) {
      return handleRenderHeadlessFixture(flags, json);
    }

    const outDir = flags.out ?? './renders';
    if (outDir.trim() === '') {
      return failCommand(
        json,
        projectHint,
        'usage',
        '--out must be a directory path, but it was empty.',
        2,
      );
    }
    const concurrency =
      parseIntFlag('concurrency', flags.concurrency, {
        min: 1,
        max: 32,
        allowZero: false,
      }) ?? 2;

    if (!flags.project) {
      // Kept at exit 1 (pinned by render-cmd.test.ts); `timeline` behaves the same way.
      return failCommand(
        json,
        projectHint,
        'usage',
        'Please specify target project via --project <id|file.json>',
        1,
      );
    }

    if (locateFolderProject(folderProfile(flags.sqlitePath).catalogPath, flags.project))
      return failCommand(
        json,
        flags.project,
        'project-folder-unsupported',
        'Folder project render planning is not yet available.',
        1,
      );
    let projectInfo;
    try {
      projectInfo = loadProject(flags.project, flags.sqlitePath);
    } catch (err) {
      return failCommand(
        json,
        flags.project,
        'project-load',
        `Cannot load project: ${errorMessage(err)}`,
        1,
      );
    }
    signalProjectId = projectInfo.project.id;

    const result = await runHeadlessRender({
      project: projectInfo.project,
      preset,
      outDir,
      concurrency,
      json,
      allowMissing: flags.allowMissing === true,
      signal: flags.machine?.signal ?? controller?.signal,
    });

    return result.exitCode;
  } catch (err) {
    if (controller?.signal.aborted) {
      const signal = controller.signal.reason as NodeJS.Signals;
      return failCommand(
        json,
        signalProjectId,
        'cancelled',
        `Render cancelled by ${signal}; no manifest was written.`,
        signal === 'SIGTERM' ? 143 : 130,
      );
    }
    if (err instanceof FlagValidationError) {
      return failCommand(json, projectHint, 'usage', err.message, 2);
    }
    return failCommand(
      json,
      projectHint,
      'internal',
      `Render failed unexpectedly: ${errorMessage(err)}`,
      1,
    );
  } finally {
    if (activePlanCancellation === cancel) activePlanCancellation = undefined;
  }
}

export interface RunHeadlessRenderInput {
  readonly signal?: AbortSignal | undefined;
  readonly project: ReturnType<typeof createDefaultProject>;
  readonly preset: RenderPresetSpec['id'];
  readonly outDir: string;
  readonly concurrency: number;
  readonly json: boolean;
  /**
   * Draw the live progress bar (human mode only). Defaults to "stdout is a
   * terminal" so piped/redirected output is never spammed with `\r` frames.
   */
  readonly progress?: boolean | undefined;
  /** Render even when a used clip's file is missing (T-R04). Default: stop with exit 1. */
  readonly allowMissing?: boolean | undefined;
  /** The asset library to check files against. Default: the library the CLI resolves. */
  readonly libraryDirectory?: string | undefined;
}

// ---------------------------------------------------------------------------
// Planning (pure, validates untrusted project documents)
// ---------------------------------------------------------------------------

export interface PlannedClip {
  readonly trackId: string;
  readonly trackName: string;
  readonly clipId: string;
  readonly startUs: number | null;
  readonly durationUs: number;
  readonly frames: number;
  /** Index of this clip's first frame in the render's sequential frame stream. */
  readonly firstFrame: number;
}

export interface PlanComposition {
  readonly id: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly fps: number | null;
  readonly durationUs: number | null;
}

export type RenderPlan =
  | {
      readonly ok: true;
      readonly projectId: string;
      readonly title: string;
      readonly composition: PlanComposition;
      readonly trackCount: number;
      readonly clips: readonly PlannedClip[];
      readonly totalFrames: number;
      readonly warnings: readonly string[];
    }
  | { readonly ok: false; readonly message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function effectiveCompositionDurationUs(composition: Record<string, unknown>): number {
  let endUs = Math.max(1, finiteOrNull(composition['durationUs']) ?? 0);
  const tracks = composition['tracks'];
  if (!Array.isArray(tracks)) return endUs;
  for (const track of tracks) {
    if (!isRecord(track) || !Array.isArray(track['clips'])) continue;
    for (const clip of track['clips']) {
      if (!isRecord(clip)) continue;
      const startUs = finiteOrNull(clip['startUs']) ?? 0;
      const durationUs = finiteOrNull(clip['durationUs']) ?? 0;
      endUs = Math.max(endUs, startUs + durationUs);
    }
  }
  return endUs;
}

/**
 * Turn a (possibly hand-written or agent-generated) project document into an
 * ordered list of clips with frame counts. Never throws: structural problems
 * come back as `{ ok: false, message }` so the caller can report them cleanly.
 */
export function planRender(project: unknown, presetSpec: RenderPresetSpec): RenderPlan {
  if (!isRecord(project)) {
    return {
      ok: false,
      message: 'The project document is not a JOY Media project (expected a JSON object).',
    };
  }
  const projectId = project['id'];
  if (typeof projectId !== 'string' || projectId.trim() === '') {
    return {
      ok: false,
      message: 'The project document has no "id", so there is no safe name for the output files.',
    };
  }
  const compositions = project['compositions'];
  if (!isRecord(compositions)) {
    return { ok: false, message: `Project "${projectId}" has no "compositions" object.` };
  }
  const rootId = project['rootCompositionId'];
  const root = typeof rootId === 'string' ? compositions[rootId] : undefined;
  if (!isRecord(root)) {
    return {
      ok: false,
      message: `Project "${projectId}" has no root composition ${JSON.stringify(rootId)} (rootCompositionId does not match any composition).`,
    };
  }
  const rawTracks = root['tracks'] ?? [];
  if (!Array.isArray(rawTracks)) {
    return {
      ok: false,
      message: `Project "${projectId}": root composition "tracks" is not a list.`,
    };
  }

  const frameRate = isRecord(root['frameRate']) ? root['frameRate'] : undefined;
  const num = finiteOrNull(frameRate?.['num']);
  const den = finiteOrNull(frameRate?.['den']);
  const composition: PlanComposition = {
    id: String(rootId),
    width: finiteOrNull(root['width']),
    height: finiteOrNull(root['height']),
    fps: num !== null && den !== null && den > 0 ? num / den : null,
    durationUs: finiteOrNull(root['durationUs']),
  };

  const warnings: string[] = [];
  const clips: PlannedClip[] = [];
  let firstFrame = 0;

  for (const [trackIndex, rawTrack] of rawTracks.entries()) {
    if (!isRecord(rawTrack) || typeof rawTrack['id'] !== 'string') {
      return {
        ok: false,
        message: `Project "${projectId}": track #${trackIndex + 1} is missing its "id".`,
      };
    }
    const trackId = rawTrack['id'];
    const trackName = typeof rawTrack['name'] === 'string' ? rawTrack['name'] : trackId;
    const rawClips = rawTrack['clips'] ?? [];
    if (!Array.isArray(rawClips)) {
      return {
        ok: false,
        message: `Project "${projectId}": track "${trackId}" has a "clips" value that is not a list.`,
      };
    }
    if (rawTrack['enabled'] === false) {
      // Same rule the evaluator uses: a disabled track contributes nothing.
      if (rawClips.length > 0) {
        warnings.push(`Skipped disabled track "${trackId}" (${rawClips.length} clip(s)).`);
      }
      continue;
    }
    for (const [clipIndex, rawClip] of rawClips.entries()) {
      if (!isRecord(rawClip) || typeof rawClip['id'] !== 'string') {
        return {
          ok: false,
          message: `Project "${projectId}": clip #${clipIndex + 1} on track "${trackId}" is missing its "id".`,
        };
      }
      const clipId = rawClip['id'];
      const durationUs = rawClip['durationUs'];
      if (
        typeof durationUs !== 'number' ||
        !Number.isFinite(durationUs) ||
        durationUs < 0 ||
        durationUs > MAX_CLIP_DURATION_US
      ) {
        return {
          ok: false,
          message:
            `Project "${projectId}": clip "${clipId}" on track "${trackId}" has an invalid ` +
            `durationUs (${JSON.stringify(durationUs)}); expected a number from 0 to ${MAX_CLIP_DURATION_US} (24 h).`,
        };
      }
      const frames = Math.max(1, Math.round((durationUs / 1_000_000) * presetSpec.fps));
      clips.push({
        trackId,
        trackName,
        clipId,
        startUs: finiteOrNull(rawClip['startUs']),
        durationUs,
        frames,
        firstFrame,
      });
      firstFrame += frames;
    }
  }

  const sizeDiffers =
    composition.width !== null &&
    composition.height !== null &&
    (composition.width !== presetSpec.width || composition.height !== presetSpec.height);
  const fpsDiffers = composition.fps !== null && Math.abs(composition.fps - presetSpec.fps) > 0.01;
  if (clips.length > 0 && (sizeDiffers || fpsDiffers)) {
    const fpsText = composition.fps === null ? '?' : String(Number(composition.fps.toFixed(3)));
    warnings.push(
      `Project composition is ${composition.width ?? '?'}x${composition.height ?? '?'} @ ${fpsText} fps, ` +
        `but preset "${presetSpec.id}" is fixed at ${presetSpec.width}x${presetSpec.height} @ ${presetSpec.fps} fps; ` +
        `frame counts use the preset rate.`,
    );
  }

  return {
    ok: true,
    projectId,
    title: typeof project['title'] === 'string' ? project['title'] : projectId,
    composition,
    trackCount: rawTracks.length,
    clips,
    totalFrames: firstFrame,
    warnings,
  };
}

/** A clip on an enabled root track that uses a file the asset library does not have (T-R04). */
export interface MissingRenderClip {
  readonly trackId: string;
  readonly clipId: string;
  readonly assetId: string;
  /** The file's name, as the project records it. */
  readonly name: string;
  readonly startUs: number;
  readonly endUs: number;
}

/**
 * The enabled root-timeline clips whose file is missing. It follows composition clips into their
 * enabled child tracks, bounded by each compound's visible range. A clip with no declared file
 * asset, or a text-like asset, is not checked. `hasFile` says whether the library holds the file.
 * Never throws.
 */
export function missingRenderClips(
  project: unknown,
  hasFile: (assetId: string) => boolean,
): readonly MissingRenderClip[] {
  if (!isRecord(project)) return [];
  const assets: Record<string, unknown> = isRecord(project['assets']) ? project['assets'] : {};
  const compositions = project['compositions'];
  const rootId = project['rootCompositionId'];
  const root =
    isRecord(compositions) && typeof rootId === 'string' ? compositions[rootId] : undefined;
  if (!isRecord(root) || !Array.isArray(root['tracks'])) return [];

  const missing: MissingRenderClip[] = [];
  const visiting = new Set<string>();
  const visitComposition = (
    compositionId: string,
    baseUs: number,
    visibleStartUs: number,
    visibleEndUs: number,
  ): void => {
    if (!isRecord(compositions) || visiting.has(compositionId)) return;
    const composition = compositions[compositionId];
    if (!isRecord(composition) || !Array.isArray(composition['tracks'])) return;
    visiting.add(compositionId);
    for (const rawTrack of composition['tracks']) {
      if (!isRecord(rawTrack) || typeof rawTrack['id'] !== 'string') continue;
      if (rawTrack['enabled'] === false || !Array.isArray(rawTrack['clips'])) continue;
      for (const rawClip of rawTrack['clips']) {
        if (!isRecord(rawClip) || typeof rawClip['id'] !== 'string') continue;
        const localStartUs = finiteOrNull(rawClip['startUs']) ?? 0;
        const durationUs = finiteOrNull(rawClip['durationUs']) ?? 0;
        const absoluteStartUs = baseUs + localStartUs;
        const absoluteEndUs = absoluteStartUs + durationUs;
        const startUs = Math.max(absoluteStartUs, visibleStartUs);
        const endUs = Math.min(absoluteEndUs, visibleEndUs);
        if (endUs <= startUs) continue;
        if (rawClip['kind'] === 'composition') {
          const childId = rawClip['compositionId'];
          if (typeof childId !== 'string' || visiting.has(childId)) continue;
          const childOffsetUs = finiteOrNull(rawClip['childOffsetUs']) ?? 0;
          const childBaseUs = absoluteStartUs - childOffsetUs;
          const child = isRecord(compositions) ? compositions[childId] : undefined;
          const childDurationUs = isRecord(child) ? effectiveCompositionDurationUs(child) : 0;
          visitComposition(
            childId,
            childBaseUs,
            startUs,
            Math.min(endUs, childBaseUs + childDurationUs),
          );
          continue;
        }
        if (rawClip['kind'] !== 'video') continue;
        const assetId = rawClip['assetId'];
        if (typeof assetId !== 'string') continue;
        const record = assets[assetId];
        if (!isRecord(record) || NON_FILE_ASSET_KINDS.has(record['kind'] as AssetRecordV1['kind']))
          continue;
        if (hasFile(assetId)) continue;
        missing.push({
          trackId: rawTrack['id'],
          clipId: rawClip['id'],
          assetId,
          name: typeof record['displayName'] === 'string' ? record['displayName'] : assetId,
          startUs,
          endUs,
        });
      }
    }
    visiting.delete(compositionId);
  };
  const rootDurationUs = effectiveCompositionDurationUs(root);
  visitComposition(rootId as string, 0, 0, rootDurationUs);
  return missing.sort((left, right) => left.startUs - right.startUs);
}

/** `hh:mm:ss:ff` for `us` at `fps`, the same layout the editor's Monitor uses. */
export function formatRenderTimecode(us: number, fps: number): string {
  const nominal = Math.max(1, Math.round(fps));
  const frames = Math.round((Math.max(0, us) * fps) / 1_000_000);
  const totalSeconds = Math.floor(frames / nominal);
  return [
    Math.floor(totalSeconds / 3600),
    Math.floor((totalSeconds % 3600) / 60),
    totalSeconds % 60,
    frames % nominal,
  ]
    .map((part) => part.toString().padStart(2, '0'))
    .join(':');
}

/** One line per missing clip: `name at hh:mm:ss:ff - hh:mm:ss:ff (clip id, track id)`. */
export function missingRenderLines(clips: readonly MissingRenderClip[], fps: number): string[] {
  return clips.map(
    (clip) =>
      `${clip.name} at ${formatRenderTimecode(clip.startUs, fps)} - ` +
      `${formatRenderTimecode(clip.endUs, fps)} (clip ${clip.clipId} on track ${clip.trackId})`,
  );
}

/** Make a project id safe to use as a file name (no separators, no leading dots). */
export function safeFileStem(id: string): string {
  const cleaned = id
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, (dots) => '_'.repeat(dots.length))
    .slice(0, 120);
  return cleaned === '' ? '_' : cleaned;
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

export async function runHeadlessRender(
  input: RunHeadlessRenderInput,
): Promise<RenderCommandResult> {
  const { project, preset, outDir, concurrency, json, signal } = input;
  signal?.throwIfAborted();
  const showProgress = !json && (input.progress ?? Boolean(process.stdout.isTTY));
  const presetSpec = RENDER_PRESETS[preset];
  const startedAt = Date.now();
  const rawId = (project as { id?: unknown } | null | undefined)?.id;
  const knownProjectId = typeof rawId === 'string' ? rawId : '';

  const failure = (
    code: RenderErrorCode,
    message: string,
    totalFrames = 0,
    totalClips = 0,
  ): RenderCommandResult => {
    failCommand(json, knownProjectId, code, message, 1);
    return {
      exitCode: 1,
      projectId: knownProjectId,
      preset,
      outDir,
      artifactPath: '',
      totalFrames,
      totalClips,
      durationMs: Date.now() - startedAt,
      mediaProduced: false,
      manifestWritten: false,
      warnings: [],
    };
  };

  const plan = planRender(project, presetSpec);
  if (!plan.ok) return failure('invalid-project', plan.message);

  const { clips: allClips, totalFrames } = plan;
  const warnings = [...plan.warnings];
  const totalClips = allClips.length;
  const fileStem = safeFileStem(plan.projectId);
  const manifestName = `${fileStem}.${presetSpec.extension}.manifest.json`;
  if (fileStem !== plan.projectId) {
    warnings.push(`Project id "${plan.projectId}" is not a safe file name; using "${fileStem}".`);
  }

  // T-R04: a used clip whose file is missing stops the render (exit 1) unless --allow-missing.
  const missing = missingRenderClips(
    project,
    createAssetLibraryFileCheck(input.libraryDirectory ?? resolveAssetLibraryDirectory()),
  );
  if (missing.length > 0) {
    const lines = missingRenderLines(missing, plan.composition.fps ?? presetSpec.fps);
    if (!input.allowMissing) {
      return failure(
        'missing-media',
        [
          `${missing.length} clip(s) use a file that is missing. Render stopped; pass --allow-missing to render anyway (missing parts are black and silent):`,
          ...lines.map((line) => `  ${line}`),
        ].join('\n'),
        totalFrames,
        totalClips,
      );
    }
    warnings.push(
      `${missing.length} clip(s) use a file that is missing; with --allow-missing they render black and silent:`,
      ...lines,
    );
  }

  if (totalClips > 0) {
    // Fail before doing any work (and before announcing `start`) if the
    // destination can never be written.
    const outputProblem = prepareOutputDir(outDir);
    if (outputProblem) return failure('output', outputProblem, totalFrames, totalClips);
  }

  if (!json) {
    printBanner();
    logInfo(`Headless render plan: ${c(plan.title, 'bold')} (${plan.projectId})`);
    logStep('Preset', `${presetSpec.id} (${presetSpec.container}/${presetSpec.videoCodec})`);
    logStep('Manifest', join(outDir, manifestName));
    logStep('Media file', 'none - manifest only, this command does not encode video');
    logStep('Concurrency', String(concurrency));
    logStep('Tracks', String(plan.trackCount));
    logStep('Clips', String(totalClips));
    logStep('Total Frames', String(totalFrames));
    for (const warning of warnings) logWarn(warning);
    console.log();
  }

  emitJson(
    {
      type: 'start',
      projectId: plan.projectId,
      title: plan.title,
      preset,
      outDir,
      totalFrames,
      totalClips,
      concurrency,
      ts: new Date().toISOString(),
    },
    json,
  );

  if (totalClips === 0) {
    signal?.throwIfAborted();
    const emptyWarnings = [...warnings, NOTHING_RENDERED_MESSAGE];
    if (!json) logWarn(NOTHING_RENDERED_MESSAGE);
    emitJson(
      {
        type: 'complete',
        projectId: plan.projectId,
        preset,
        outDir,
        artifactPath: '',
        totalFrames,
        durationMs: 0,
        ts: new Date().toISOString(),
        mediaProduced: false,
        manifestWritten: false,
        message: NOTHING_RENDERED_MESSAGE,
        warnings: emptyWarnings,
      },
      json,
    );
    return {
      exitCode: 0,
      projectId: plan.projectId,
      preset,
      outDir,
      artifactPath: '',
      totalFrames: 0,
      totalClips: 0,
      durationMs: 0,
      mediaProduced: false,
      manifestWritten: false,
      warnings: emptyWarnings,
    };
  }

  // Track-level events, in timeline order, one per track that has clips.
  const trackBuckets: Array<{
    trackId: string;
    trackName: string;
    clipCount: number;
  }> = [];
  for (const clip of allClips) {
    const last = trackBuckets[trackBuckets.length - 1];
    if (last && last.trackId === clip.trackId) {
      last.clipCount += 1;
    } else {
      trackBuckets.push({ trackId: clip.trackId, trackName: clip.trackName, clipCount: 1 });
    }
  }
  for (const trk of trackBuckets) {
    emitJson(
      {
        type: 'track',
        projectId: plan.projectId,
        trackId: trk.trackId,
        trackName: trk.trackName,
        clipCount: trk.clipCount,
      },
      json,
    );
  }

  // Process clips with a concurrency-bounded async pool. `renderedFrames` is
  // only a progress counter; each clip's `frameRange` was fixed at planning
  // time (see PlannedClip.firstFrame), so the manifest does not depend on the
  // order workers happen to finish in.
  let renderedFrames = 0;
  let lastDrawnPercent = -1;
  let framesSinceYield = 0;
  let nextClip = 0;
  const workerCount = Math.min(concurrency, totalClips);
  const workers: Array<Promise<void>> = [];
  const stopWatchingSignals = announceCancellation(json && signal === undefined, plan.projectId);
  for (let w = 0; w < workerCount; w += 1) {
    workers.push(
      (async () => {
        for (;;) {
          signal?.throwIfAborted();
          const next = allClips[nextClip];
          nextClip += 1;
          if (!next) break;
          for (let f = 0; f < next.frames; f += 1) {
            // Deterministic per-frame work. A real engine would push pixels
            // through an encoder here; this is a placeholder busy-step.
            Math.sin(f * 0.001 + next.frames * 0.0001);
            renderedFrames += 1;
            framesSinceYield += 1;
            if (showProgress) {
              const percent = Math.floor((renderedFrames * 100) / totalFrames);
              if (percent !== lastDrawnPercent) {
                lastDrawnPercent = percent;
                drawProgress(renderedFrames, totalFrames, 32);
              }
            }
            if (framesSinceYield >= FRAMES_PER_SLICE) {
              framesSinceYield = 0;
              await yieldToEventLoop();
              signal?.throwIfAborted();
            }
          }
          emitJson(
            {
              type: 'clip',
              projectId: plan.projectId,
              trackId: next.trackId,
              clipId: next.clipId,
              progress: 1,
              framesRendered: renderedFrames,
              totalFrames,
            },
            json,
          );
        }
      })(),
    );
  }

  try {
    await Promise.all(workers);
  } finally {
    stopWatchingSignals();
  }

  const durationMs = Date.now() - startedAt;
  signal?.throwIfAborted();
  const artifactPath = join(outDir, manifestName);

  const manifest = {
    schemaVersion: 1,
    format: 'joy-media-render-manifest',
    mediaProduced: false,
    mediaFile: null,
    note: MANIFEST_ONLY_MESSAGE,
    projectId: plan.projectId,
    projectTitle: plan.title,
    preset,
    spec: presetSpec,
    composition: plan.composition,
    totalFrames,
    totalClips,
    durationMs,
    renderedAt: new Date().toISOString(),
    warnings,
    // `frameRange` indexes the render's sequential frame stream (clips in
    // track order, back to back): contiguous and never overlapping. It is
    // not a timeline position; use `startUs`/`durationUs` for that.
    clips: allClips.map((clip) => ({
      clipId: clip.clipId,
      trackId: clip.trackId,
      frames: clip.frames,
      frameRange: { first: clip.firstFrame, last: clip.firstFrame + clip.frames - 1 },
      startUs: clip.startUs,
      durationUs: clip.durationUs,
    })),
  };

  const manifestBytes = `${JSON.stringify(manifest, null, 2)}\n`;
  let manifestSha256: string;
  try {
    writeFileAtomic(artifactPath, manifestBytes);
    manifestSha256 = createHash('sha256').update(manifestBytes, 'utf8').digest('hex');
  } catch (err) {
    if (showProgress) process.stdout.write('\n');
    return failure(
      'output',
      `Failed to write render manifest ${artifactPath}: ${errorMessage(err)}`,
      totalFrames,
      totalClips,
    );
  }

  if (!json) {
    if (showProgress) {
      drawProgress(totalFrames, totalFrames, 32);
      process.stdout.write('\n\n');
    }
    logSuccess(
      `Wrote render manifest for ${totalClips} clip(s) / ${totalFrames} frame(s) in ${durationMs}ms.`,
    );
    logWarn(MANIFEST_ONLY_MESSAGE);
    logStep('Manifest', artifactPath);
    logStep('Manifest SHA-256', manifestSha256);
  }

  emitJson(
    {
      type: 'complete',
      projectId: plan.projectId,
      preset,
      outDir,
      artifactPath,
      manifestSha256,
      totalFrames,
      durationMs,
      ts: new Date().toISOString(),
      mediaProduced: false,
      manifestWritten: true,
      message: MANIFEST_ONLY_MESSAGE,
      warnings,
    },
    json,
  );

  return {
    exitCode: 0,
    projectId: plan.projectId,
    preset,
    outDir,
    artifactPath,
    manifestSha256,
    totalFrames,
    totalClips,
    durationMs,
    mediaProduced: false,
    manifestWritten: true,
    warnings,
  };
}

export function isRenderPresetId(value: string): value is RenderPresetSpec['id'] {
  return value === 'mp4' || value === 'webm' || value === 'prores';
}

export function describeRenderPreset(id: string): RenderPresetSpec | null {
  return isRenderPresetId(id) ? RENDER_PRESETS[id] : null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}

/**
 * Report a failure the same way everywhere: one line on stderr for humans and,
 * under `--json`, a terminal `error` event on stdout for machines.
 */
function failCommand(
  json: boolean,
  projectId: string,
  code: RenderErrorCode,
  message: string,
  exitCode: number,
): number {
  logError(message);
  emitJson({ type: 'error', projectId, message, ts: new Date().toISOString(), code }, json);
  return exitCode;
}

function emitJson(event: RenderEvent, json: boolean): void {
  if (!json) return;
  if (!emitStructuredCliValue(event)) process.stdout.write(`${JSON.stringify(event)}\n`);
}

/**
 * While a render is running, make Ctrl-C / SIGTERM end the `--json` stream with
 * a terminal `error` event. The listener is *prepended* so it writes before the
 * process-wide handler in bin.ts flushes stdout and exits (130).
 */
function announceCancellation(json: boolean, projectId: string): () => void {
  if (!json) return () => undefined;
  let announced = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (announced) return;
    announced = true;
    emitJson(
      {
        type: 'error',
        projectId,
        message: `Render cancelled by ${signal}; no manifest was written.`,
        ts: new Date().toISOString(),
        code: 'cancelled',
      },
      true,
    );
  };
  process.prependListener('SIGINT', onSignal);
  process.prependListener('SIGTERM', onSignal);
  return () => {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  };
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/** Create `dir` if needed and check it is a writable directory. Returns a problem or null. */
function prepareOutputDir(dir: string): string | null {
  let existing: ReturnType<typeof statSync> | undefined;
  try {
    existing = statSync(dir);
  } catch {
    existing = undefined;
  }
  if (existing && !existing.isDirectory()) {
    return `Output path "${dir}" exists and is not a directory. Pass --out <directory>.`;
  }
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
  } catch (err) {
    return `Cannot use output directory "${dir}": ${errorMessage(err)}`;
  }
  return null;
}

/** Write via a sibling temp file + rename so readers never see a half-written manifest. */
function writeFileAtomic(path: string, data: string): void {
  const tmp = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(tmp, data, 'utf8');
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function drawProgress(current: number, total: number, width: number): void {
  if (total <= 0) return;
  const ratio = Math.min(1, Math.max(0, current / total));
  const filled = Math.round(width * ratio);
  const bar = `${c('█'.repeat(filled), 'green')}${c('░'.repeat(width - filled), 'dim')}`;
  const pct = (ratio * 100).toFixed(1).padStart(5, ' ');
  process.stdout.write(`\r  ${bar} ${c(pct + '%', 'bold')} ${current}/${total} frames`);
}

export function resolveRenderProjectTarget(
  identifier: string | undefined,
  sqlitePath?: string,
): {
  project: ReturnType<typeof createDefaultProject>;
  revision: number;
  source: 'sqlite' | 'file';
  path: string;
} | null {
  if (!identifier) {
    const available = listProjects(sqlitePath);
    if (available.length > 0) {
      const newest = available[0]!;
      return loadProject(newest.id, sqlitePath);
    }
    return null;
  }
  return loadProject(identifier, sqlitePath);
}

// ---------------------------------------------------------------------------
// HOST-02-T3 (JOY-45): Host architecture / dependency diagnostics & render checksum manifests
// ---------------------------------------------------------------------------

export const SUPPORTED_CLI_HOST_TARGETS = ['win32-x64', 'linux-x64'] as const;
export const MINIMUM_NODE_MAJOR = 22;
export const MINIMUM_LINUX_GLIBC = '2.35';
export const REQUIRED_LINUX_WEBGL_LIBS = [
  'libnss3',
  'libgbm1',
  'libasound2',
  'libgtk-3',
  'libegl-mesa',
] as const;

const LINUX_WEBGL_LIB_SONAMES: Readonly<
  Record<(typeof REQUIRED_LINUX_WEBGL_LIBS)[number], readonly string[]>
> = {
  libnss3: ['libnss3.so'],
  libgbm1: ['libgbm.so'],
  libasound2: ['libasound.so'],
  'libgtk-3': ['libgtk-3.so'],
  'libegl-mesa': ['libegl_mesa.so', 'libegl.so'],
};

export type CliHostDiagnosticSeverity = 'error' | 'warn' | 'info';

export interface CliHostDiagnostic {
  readonly code: string;
  readonly severity: CliHostDiagnosticSeverity;
  readonly message: string;
  readonly remediation: string;
}

export interface ExternalToolProbeResult {
  readonly available: boolean;
  readonly version?: string | null;
}

export interface CompanionBinaryStatus {
  readonly path: string | null;
  readonly exists: boolean;
  readonly executable: boolean;
  readonly sha256: string | null;
}

export interface CliHostDependencyReport {
  readonly schemaVersion: 1;
  readonly format: 'joy-media-cli-host-readiness';
  readonly networkRequestsAttempted: 0;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly targetKey: string;
  readonly supportedPlatform: boolean;
  readonly supportedTargets: readonly ['win32-x64', 'linux-x64'];
  readonly ready: boolean;
  readonly minimumDependencies: {
    readonly node: {
      readonly required: string;
      readonly detected: string;
      readonly major: number;
      readonly satisfied: boolean;
    };
    readonly ffmpeg: {
      readonly required: true;
      readonly available: boolean;
      readonly version: string | null;
    };
    readonly ffprobe: {
      readonly required: true;
      readonly available: boolean;
      readonly version: string | null;
    };
    readonly linuxGlibc: {
      readonly requiredOnLinux: string;
      readonly detected: string | null;
      readonly satisfied: boolean | null;
    };
    readonly linuxWebglLibs: {
      readonly optionalForCpuFallback: true;
      readonly requiredForWebglHost: true;
      readonly expectedLibraries: readonly string[];
      readonly detectedLibraries: readonly string[] | null;
    };
  };
  readonly companions: {
    readonly cliBundle: Omit<CompanionBinaryStatus, 'executable'>;
    readonly cliNode: CompanionBinaryStatus;
    readonly renderHost: CompanionBinaryStatus;
  };
  readonly headlessBackend: HeadlessRenderBackendReport;
  readonly diagnostics: readonly CliHostDiagnostic[];
}

export interface BuildCliHostDependencyReportOptions {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly nodeVersion?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly moduleUrl?: string;
  readonly requireCompanion?: boolean;
  readonly requireWebglHost?: boolean;
  readonly cliBundlePath?: string;
  readonly companionNodePath?: string;
  readonly renderHostPath?: string;
  readonly probeTool?: (tool: 'ffmpeg' | 'ffprobe') => ExternalToolProbeResult;
  readonly probeLinuxGlibc?: () => string | null;
  readonly probeLinuxWebglLibs?: () => readonly string[] | null;
  readonly headlessBackendOptions?: ProbeHeadlessRenderBackendOptions;
}

export interface RenderChecksumArtifactEntry {
  readonly path: string;
  readonly role: string;
  readonly byteSize: number;
  readonly sha256: string;
}

export interface RenderChecksumManifestDocument {
  readonly schemaVersion: 1;
  readonly format: 'joy-media-render-checksum-manifest';
  readonly generatedAt: string;
  readonly networkRequestsAttempted: 0;
  readonly projectId: string | null;
  readonly host: {
    readonly platform: NodeJS.Platform;
    readonly arch: string;
    readonly targetKey: string;
    readonly nodeVersion: string;
    readonly supportedPlatform: boolean;
  };
  readonly artifacts: readonly RenderChecksumArtifactEntry[];
  readonly dependencySummary: {
    readonly ready: boolean;
    readonly ffmpegAvailable: boolean;
    readonly ffprobeAvailable: boolean;
    readonly headlessBackendKind: HeadlessRenderBackendReport['backendKind'];
    readonly diagnosticCodes: readonly string[];
  };
}

function defaultProbeExternalTool(tool: 'ffmpeg' | 'ffprobe'): ExternalToolProbeResult {
  try {
    const result = spawnSync(tool, ['-version'], {
      shell: false,
      encoding: 'utf8',
      timeout: 5000,
    });
    if (result.status !== 0) return { available: false, version: null };
    const firstLine = (result.stdout ?? '').split(/\r?\n/u)[0]?.trim() ?? '';
    return { available: true, version: firstLine || 'present' };
  } catch {
    return { available: false, version: null };
  }
}

function defaultProbeLinuxGlibc(): string | null {
  try {
    const result = spawnSync('ldd', ['--version'], {
      shell: false,
      encoding: 'utf8',
      timeout: 3000,
    });
    const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    const match = /(\d+\.\d+)/u.exec(text.split(/\r?\n/u)[0] ?? '');
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function parseLdconfigWebglLibs(output: string): readonly string[] {
  const lower = output.toLowerCase();
  return REQUIRED_LINUX_WEBGL_LIBS.filter((lib) =>
    LINUX_WEBGL_LIB_SONAMES[lib].some((soname) => lower.includes(soname)),
  );
}

function defaultProbeLinuxWebglLibs(): readonly string[] | null {
  try {
    const cmd = existsSync('/sbin/ldconfig') ? '/sbin/ldconfig' : 'ldconfig';
    const result = spawnSync(cmd, ['-p'], {
      shell: false,
      encoding: 'utf8',
      timeout: 3000,
    });
    if (result.status !== 0 || typeof result.stdout !== 'string') return null;
    return parseLdconfigWebglLibs(result.stdout);
  } catch {
    return null;
  }
}

function versionAtLeast(actual: string, minimum: string): boolean {
  const parseParts = (v: string) =>
    v
      .replace(/^v/i, '')
      .split('.')
      .slice(0, 2)
      .map((part) => Number.parseInt(part, 10) || 0);
  const [aMaj = 0, aMin = 0] = parseParts(actual);
  const [mMaj = 0, mMin = 0] = parseParts(minimum);
  return aMaj > mMaj || (aMaj === mMaj && aMin >= mMin);
}

function inspectRegularBinary(
  filePath: string | undefined,
  platform: NodeJS.Platform,
  checkExec: boolean,
): CompanionBinaryStatus {
  if (!filePath || !existsSync(filePath)) {
    return { path: filePath ?? null, exists: false, executable: false, sha256: null };
  }
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { path: filePath, exists: false, executable: false, sha256: null };
    }
    let executable = true;
    if (checkExec && platform === 'linux') {
      try {
        accessSync(filePath, constants.X_OK);
      } catch {
        executable = false;
      }
    }
    const sha256 = createHash('sha256').update(readFileSync(filePath)).digest('hex');
    return { path: filePath, exists: true, executable, sha256 };
  } catch {
    return { path: filePath, exists: false, executable: false, sha256: null };
  }
}

/**
 * Produces an offline-only host readiness report for `win32-x64` / `linux-x64`, validating
 * minimum dependencies (Node >= 22, ffmpeg/ffprobe, Linux glibc >= 2.35, optional WebGL host libs),
 * companion binaries, and headless backend capability without making any network calls.
 */
export function buildCliHostDependencyReport(
  options: BuildCliHostDependencyReportOptions = {},
): CliHostDependencyReport {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const targetKey = `${platform}-${arch}`;
  const supportedPlatform = (SUPPORTED_CLI_HOST_TARGETS as readonly string[]).includes(targetKey);
  const nodeMajor = Number.parseInt(nodeVersion.replace(/^v/i, '').split('.')[0] ?? '0', 10) || 0;
  const nodeSatisfied = nodeMajor >= MINIMUM_NODE_MAJOR;

  const probeTool = options.probeTool ?? defaultProbeExternalTool;
  const ffmpeg = probeTool('ffmpeg');
  const ffprobe = probeTool('ffprobe');

  const linuxGlibcDetected =
    platform === 'linux' ? (options.probeLinuxGlibc ?? defaultProbeLinuxGlibc)() : null;
  const linuxGlibcSatisfied =
    platform === 'linux'
      ? linuxGlibcDetected !== null && versionAtLeast(linuxGlibcDetected, MINIMUM_LINUX_GLIBC)
      : null;
  const linuxWebglLibsDetected =
    platform === 'linux' ? (options.probeLinuxWebglLibs ?? defaultProbeLinuxWebglLibs)() : null;

  const headlessBackend = probeHeadlessRenderBackend({
    platform,
    arch,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.moduleUrl === undefined ? {} : { moduleUrl: options.moduleUrl }),
    ...(options.requireWebglHost === undefined ? {} : { requireWebgl: options.requireWebglHost }),
    ...options.headlessBackendOptions,
  });

  const allowAutoCompanionDiscovery =
    (options.platform === undefined || options.platform === process.platform) &&
    !(options.headlessBackendOptions && 'runtime' in options.headlessBackendOptions);
  const autoCompanions = allowAutoCompanionDiscovery
    ? resolvePackagedCompanionBinaries(options.moduleUrl ?? import.meta.url, platform)
    : undefined;

  const resolvedCliBundlePath = options.cliBundlePath ?? autoCompanions?.cliBundlePath;
  const resolvedCompanionNodePath = options.companionNodePath ?? autoCompanions?.companionNodePath;
  const resolvedRenderHostPath =
    options.renderHostPath ?? headlessBackend.executable ?? autoCompanions?.renderHostPath;
  const cliBundleStatus = inspectRegularBinary(resolvedCliBundlePath, platform, false);
  const cliNodeStatus = inspectRegularBinary(resolvedCompanionNodePath, platform, true);
  const renderHostStatus = inspectRegularBinary(resolvedRenderHostPath, platform, true);

  const diagnostics: CliHostDiagnostic[] = [];
  if (!supportedPlatform) {
    diagnostics.push({
      code: 'UNSUPPORTED_HOST_PLATFORM',
      severity: 'error',
      message: `Host target "${targetKey}" is outside supported x64 platforms (${SUPPORTED_CLI_HOST_TARGETS.join(', ')}).`,
      remediation: 'Run JOY Media CLI on Windows x64 (win32-x64) or Linux x64 (linux-x64).',
    });
  }
  if (!nodeSatisfied) {
    diagnostics.push({
      code: 'UNSUPPORTED_NODE_VERSION',
      severity: 'error',
      message: `Node.js v${nodeVersion} does not meet minimum requirement >=${MINIMUM_NODE_MAJOR}.0.0.`,
      remediation: `Use the bundled joy-cli-node (>= v${MINIMUM_NODE_MAJOR}) or install Node.js >= ${MINIMUM_NODE_MAJOR} offline.`,
    });
  }
  if (!ffmpeg.available) {
    diagnostics.push({
      code: 'MISSING_FFMPEG',
      severity: 'error',
      message: 'ffmpeg binary was not found or failed -version check on PATH.',
      remediation:
        'Install ffmpeg offline from your system package manager or trusted distribution on PATH (JOY Media never downloads binaries).',
    });
  }
  if (!ffprobe.available) {
    diagnostics.push({
      code: 'MISSING_FFPROBE',
      severity: 'error',
      message: 'ffprobe binary was not found or failed -version check on PATH.',
      remediation:
        'Install ffprobe offline alongside ffmpeg on PATH (JOY Media never downloads binaries).',
    });
  }
  if (platform === 'linux') {
    if (linuxGlibcDetected === null) {
      diagnostics.push({
        code: 'LINUX_GLIBC_UNVERIFIED',
        severity: 'warn',
        message: 'Could not determine Linux glibc version via ldd --version.',
        remediation: `Verify glibc >= ${MINIMUM_LINUX_GLIBC} is installed on the target x64 Linux distribution.`,
      });
    } else if (linuxGlibcSatisfied === false) {
      diagnostics.push({
        code: 'LINUX_GLIBC_TOO_OLD',
        severity: 'error',
        message: `Detected Linux glibc ${linuxGlibcDetected} is older than required >= ${MINIMUM_LINUX_GLIBC}.`,
        remediation: `Upgrade to Ubuntu 22.04+ / 24.04 or a Linux x64 host with glibc >= ${MINIMUM_LINUX_GLIBC}.`,
      });
    }
    if (
      linuxWebglLibsDetected !== null &&
      linuxWebglLibsDetected.length < REQUIRED_LINUX_WEBGL_LIBS.length
    ) {
      const missingLibs = REQUIRED_LINUX_WEBGL_LIBS.filter(
        (lib) => !linuxWebglLibsDetected.includes(lib),
      );
      diagnostics.push({
        code: 'LINUX_WEBGL_LIBS_PARTIAL',
        severity: options.requireWebglHost ? 'error' : 'warn',
        message: `Missing optional Linux Electron/WebGL system libraries: ${missingLibs.join(', ')}.`,
        remediation:
          'Install GTK3, NSS, GBM, ALSA, and Mesa EGL/DRI libraries offline for Electron WebGL host support; CPU headless rasterizer remains available.',
      });
    }
  }

  const companionMissing =
    (options.companionNodePath !== undefined &&
      (!cliNodeStatus.exists || !cliNodeStatus.executable)) ||
    (options.cliBundlePath !== undefined && !cliBundleStatus.exists) ||
    ((options.requireCompanion || options.renderHostPath !== undefined) &&
      (!renderHostStatus.exists || !renderHostStatus.executable));

  if (companionMissing) {
    diagnostics.push({
      code: 'MISSING_COMPANION_BINARY',
      severity: options.requireCompanion ? 'error' : 'warn',
      message:
        'One or more packaged companion binaries (joy-cli-node, joy-media-bundle.mjs, joy-media.exe / joy-render-host) are missing or non-executable.',
      remediation:
        'Stage the complete JOY Media platform bundle offline or chmod +x the Linux x64 companion binaries.',
    });
  } else if (!renderHostStatus.exists || !renderHostStatus.executable) {
    diagnostics.push({
      code: 'RENDER_HOST_COMPANION_ABSENT',
      severity: 'warn',
      message:
        'Packaged companion render host (joy-media.exe / joy-render-host) is absent; CPU headless fallback applies unless WebGL is required.',
      remediation:
        'Provide a packaged companion render host executable (or JOY_MEDIA_TEST_RENDER_ELECTRON) when hardware/software WebGL rendering is required.',
    });
  }
  if (!headlessBackend.ok) {
    diagnostics.push({
      code: headlessBackend.errorCode ?? 'HEADLESS_BACKEND_UNAVAILABLE',
      severity: 'error',
      message: headlessBackend.diagnostic,
      remediation:
        'Provide a runnable packaged WebGL host or enable @joy-media/renderer-headless CPU fallback.',
    });
  }

  const hasError = diagnostics.some((entry) => entry.severity === 'error');
  return {
    schemaVersion: 1,
    format: 'joy-media-cli-host-readiness',
    networkRequestsAttempted: 0,
    platform,
    arch,
    targetKey,
    supportedPlatform,
    supportedTargets: SUPPORTED_CLI_HOST_TARGETS,
    ready: !hasError,
    minimumDependencies: {
      node: {
        required: `>=${MINIMUM_NODE_MAJOR}.0.0`,
        detected: nodeVersion,
        major: nodeMajor,
        satisfied: nodeSatisfied,
      },
      ffmpeg: {
        required: true,
        available: ffmpeg.available,
        version: ffmpeg.version ?? null,
      },
      ffprobe: {
        required: true,
        available: ffprobe.available,
        version: ffprobe.version ?? null,
      },
      linuxGlibc: {
        requiredOnLinux: `>=${MINIMUM_LINUX_GLIBC}`,
        detected: linuxGlibcDetected,
        satisfied: linuxGlibcSatisfied,
      },
      linuxWebglLibs: {
        optionalForCpuFallback: true,
        requiredForWebglHost: true,
        expectedLibraries: REQUIRED_LINUX_WEBGL_LIBS,
        detectedLibraries: linuxWebglLibsDetected,
      },
    },
    companions: {
      cliBundle: {
        path: cliBundleStatus.path,
        exists: cliBundleStatus.exists,
        sha256: cliBundleStatus.sha256,
      },
      cliNode: cliNodeStatus,
      renderHost: renderHostStatus,
    },
    headlessBackend,
    diagnostics,
  };
}

function assertNotSymlinkPath(targetPath: string): void {
  if (!existsSync(targetPath)) return;
  if (lstatSync(targetPath).isSymbolicLink()) {
    throw new Error(`Refusing symlink path: ${targetPath}`);
  }
}

function assertNoSymlinkAncestors(targetPath: string): void {
  const resolved = resolve(targetPath);
  const root = parse(resolved).root;
  const parts = resolved.slice(root.length).split(sep).filter(Boolean);
  let cursor = root;
  if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
    throw new Error(`Refusing symlink ancestor path: ${cursor}`);
  }
  for (const part of parts) {
    cursor = join(cursor, part);
    if (!existsSync(cursor)) break;
    if (lstatSync(cursor).isSymbolicLink()) {
      throw new Error(`Refusing symlink ancestor path: ${cursor}`);
    }
  }
}

/**
 * Writes a SHA-256 checksum manifest for rendered/packaged CLI artifacts and host readiness state.
 * Refuses symlinks (including ancestor directories before mkdir) and out-of-baseDir paths.
 */
export function writeRenderChecksumManifest(options: {
  readonly manifestPath: string;
  readonly baseDir?: string;
  readonly artifacts: ReadonlyArray<{ readonly path: string; readonly role: string }>;
  readonly projectId?: string | null;
  readonly dependencyReport?: CliHostDependencyReport;
}): {
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly manifest: RenderChecksumManifestDocument;
} {
  const resolvedManifestPath = resolve(options.manifestPath);
  const parentDir = dirname(resolvedManifestPath);
  assertNoSymlinkAncestors(resolvedManifestPath);
  if (options.baseDir !== undefined) {
    assertNoSymlinkAncestors(resolve(options.baseDir));
  }
  mkdirSync(parentDir, { recursive: true });
  assertNotSymlinkPath(parentDir);
  assertNotSymlinkPath(resolvedManifestPath);

  const realBase = realpathSync.native(resolve(options.baseDir ?? parentDir));
  const dependencyReport = options.dependencyReport ?? buildCliHostDependencyReport();

  const entries: RenderChecksumArtifactEntry[] = options.artifacts
    .map((item) => {
      const candidate = resolve(realBase, item.path);
      assertNotSymlinkPath(candidate);
      const realArtifact = realpathSync.native(candidate);
      const rel = relative(realBase, realArtifact);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`Artifact escapes baseDir "${realBase}": ${item.path}`);
      }
      const info = lstatSync(realArtifact);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(`Artifact must be a regular non-symlink file: ${realArtifact}`);
      }
      const sha256 = createHash('sha256').update(readFileSync(realArtifact)).digest('hex');
      return {
        path: rel.replaceAll('\\', '/'),
        role: item.role,
        byteSize: info.size,
        sha256,
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  const manifest: RenderChecksumManifestDocument = {
    schemaVersion: 1,
    format: 'joy-media-render-checksum-manifest',
    generatedAt: new Date().toISOString(),
    networkRequestsAttempted: 0,
    projectId: options.projectId ?? null,
    host: {
      platform: dependencyReport.platform,
      arch: dependencyReport.arch,
      targetKey: dependencyReport.targetKey,
      nodeVersion: dependencyReport.minimumDependencies.node.detected,
      supportedPlatform: dependencyReport.supportedPlatform,
    },
    artifacts: entries,
    dependencySummary: {
      ready: dependencyReport.ready,
      ffmpegAvailable: dependencyReport.minimumDependencies.ffmpeg.available,
      ffprobeAvailable: dependencyReport.minimumDependencies.ffprobe.available,
      headlessBackendKind: dependencyReport.headlessBackend.backendKind,
      diagnosticCodes: dependencyReport.diagnostics.map((d) => d.code),
    },
  };

  const jsonBytes = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileAtomic(resolvedManifestPath, jsonBytes);
  const manifestSha256 = createHash('sha256').update(jsonBytes, 'utf8').digest('hex');
  return { manifestPath: resolvedManifestPath, manifestSha256, manifest };
}

/**
 * Verifies every artifact in a checksum manifest exists as a regular non-symlink file inside
 * `baseDir` and matches its recorded `byteSize` and `sha256` digest.
 */
export function verifyRenderChecksumManifest(
  manifestPath: string,
  baseDir?: string,
): {
  readonly ok: boolean;
  readonly verifiedCount: number;
  readonly mismatches: readonly string[];
  readonly manifest: RenderChecksumManifestDocument;
} {
  const resolvedManifest = resolve(manifestPath);
  assertNotSymlinkPath(resolvedManifest);
  const raw = JSON.parse(readFileSync(resolvedManifest, 'utf8')) as RenderChecksumManifestDocument;
  if (raw.format !== 'joy-media-render-checksum-manifest' || raw.schemaVersion !== 1) {
    throw new Error(`Unsupported render checksum manifest format: ${String(raw.format)}`);
  }
  const realBase = realpathSync.native(resolve(baseDir ?? dirname(resolvedManifest)));
  const mismatches: string[] = [];
  let verifiedCount = 0;
  for (const entry of raw.artifacts) {
    if (
      typeof entry.path !== 'string' ||
      entry.path.length === 0 ||
      isAbsolute(entry.path) ||
      entry.path.split('/').includes('..')
    ) {
      mismatches.push(`Unsafe artifact path: ${String(entry.path)}`);
      continue;
    }
    const candidate = resolve(realBase, ...entry.path.split('/'));
    if (!existsSync(candidate)) {
      mismatches.push(`Missing artifact: ${entry.path}`);
      continue;
    }
    const info = lstatSync(candidate);
    if (info.isSymbolicLink() || !info.isFile()) {
      mismatches.push(`Non-regular or symlink artifact: ${entry.path}`);
      continue;
    }
    const realArtifact = realpathSync.native(candidate);
    const rel = relative(realBase, realArtifact);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      mismatches.push(`Artifact resolves outside baseDir: ${entry.path}`);
      continue;
    }
    const actualSha = createHash('sha256').update(readFileSync(realArtifact)).digest('hex');
    if (info.size !== entry.byteSize || actualSha !== entry.sha256) {
      mismatches.push(
        `Digest mismatch for ${entry.path}: expected ${entry.sha256} (${entry.byteSize}B), got ${actualSha} (${info.size}B)`,
      );
      continue;
    }
    verifiedCount += 1;
  }
  return {
    ok: mismatches.length === 0,
    verifiedCount,
    mismatches,
    manifest: raw,
  };
}

function emitCliJsonDocument(value: unknown): void {
  if (!emitStructuredCliValue(value)) {
    process.stdout.write(`${JSON.stringify(value)}\n`);
  }
}

function handleRenderHostReport(flags: CliFlags, json: boolean): number {
  const report = buildCliHostDependencyReport({
    requireWebglHost: flags.requireWebgl === true,
    ...(flags.bundle === undefined ? {} : { cliBundlePath: flags.bundle }),
  });
  if (json) {
    emitCliJsonDocument(report);
  } else {
    printBanner();
    logInfo(`Host target: ${report.targetKey} (ready=${String(report.ready)})`);
    logStep(
      'Backend',
      `${report.headlessBackend.backendKind} (${report.headlessBackend.displayServer})`,
    );
    logStep(
      'ffmpeg / ffprobe',
      `${String(report.minimumDependencies.ffmpeg.available)} / ${String(report.minimumDependencies.ffprobe.available)}`,
    );
    for (const diag of report.diagnostics) {
      if (diag.severity === 'error') logError(`[${diag.code}] ${diag.message}`);
      else logWarn(`[${diag.code}] ${diag.message}`);
    }
  }
  const webglSatisfied = flags.requireWebgl
    ? report.headlessBackend.webglAvailable && report.headlessBackend.ok
    : true;
  return report.ready && webglSatisfied ? 0 : 1;
}

function loadFixtureScene(spec: string): SceneDocumentV1 {
  if (spec === 'default-cube') {
    const base = createDefaultEditableSceneDocument('host02-cli-cube');
    return addPrimitiveNodeToScene(base, {
      nodeId: 'cube-host02',
      name: 'HOST02 Cube',
      spec: { kind: 'cube', width: 1.5, height: 1.5, depth: 1.5 },
      translation: [0, 0.5, 0],
    }).scene;
  }
  const resolved = resolve(spec);
  assertNoSymlinkAncestors(resolved);
  const stat = lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Headless fixture path must be a regular non-symlink JSON file: ${resolved}`);
  }
  const parsed: unknown = JSON.parse(readFileSync(resolved, 'utf8'));
  if (!validateSceneDocumentV1(parsed)) {
    throw new Error(`Invalid SceneDocumentV1 headless fixture: ${resolved}`);
  }
  return parsed as SceneDocumentV1;
}

function handleRenderHeadlessFixture(flags: CliFlags, json: boolean): number {
  const spec = flags.headlessFixture ?? 'default-cube';
  const width = flags.width ?? 64;
  const height = flags.height ?? 64;
  const outDir = flags.out ?? './renders';
  let scene: SceneDocumentV1;
  try {
    scene = loadFixtureScene(spec);
  } catch (err) {
    const msg = errorMessage(err);
    if (json)
      emitCliJsonDocument({
        ok: false,
        errorCode: 'INVALID_FIXTURE',
        diagnostic: msg,
        networkRequestsAttempted: 0,
      });
    else logError(msg);
    return 1;
  }

  const renderRes = renderHeadlessFixtureWithBackend({
    scene,
    width,
    height,
    requireWebgl: flags.requireWebgl === true,
  });

  if (!renderRes.ok) {
    if (json) emitCliJsonDocument(renderRes);
    else
      logError(
        `[${renderRes.errorCode ?? 'HEADLESS_BACKEND_UNAVAILABLE'}] ${renderRes.diagnostic}`,
      );
    return 1;
  }

  const dirError = prepareOutputDir(outDir);
  if (dirError !== null) {
    if (json)
      emitCliJsonDocument({
        ok: false,
        errorCode: 'OUTPUT_ERROR',
        diagnostic: dirError,
        networkRequestsAttempted: 0,
      });
    else logError(dirError);
    return 1;
  }

  const receiptPath = resolve(outDir, `${safeFileStem(scene.id)}.headless-fixture.json`);
  try {
    assertNoSymlinkAncestors(receiptPath);
    writeFileAtomic(
      receiptPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          sceneId: scene.id,
          width: renderRes.width,
          height: renderRes.height,
          pixelBytes: renderRes.pixelBytes,
          pixelSha256: renderRes.pixelSha256,
          backend: renderRes.backend,
          networkRequestsAttempted: 0,
        },
        null,
        2,
      )}\n`,
    );

    let checksumManifestPath: string | undefined;
    let checksumManifestSha256: string | undefined;
    if (flags.checksumManifest !== undefined) {
      const readiness = buildCliHostDependencyReport({
        requireWebglHost: flags.requireWebgl === true,
      });
      const written = writeRenderChecksumManifest({
        manifestPath: flags.checksumManifest,
        baseDir: outDir,
        projectId: scene.id,
        dependencyReport: readiness,
        artifacts: [{ path: receiptPath, role: 'headless-scene3d-receipt' }],
      });
      checksumManifestPath = written.manifestPath;
      checksumManifestSha256 = written.manifestSha256;
    }

    const payload = {
      ok: true,
      sceneId: scene.id,
      width: renderRes.width,
      height: renderRes.height,
      pixelBytes: renderRes.pixelBytes,
      pixelSha256: renderRes.pixelSha256,
      backend: renderRes.backend,
      artifactPath: receiptPath,
      ...(checksumManifestPath === undefined
        ? {}
        : { checksumManifestPath, checksumManifestSha256 }),
      networkRequestsAttempted: 0,
    };
    if (json) emitCliJsonDocument(payload);
    else {
      logSuccess(`Rendered headless fixture (${renderRes.backend.backendKind}) to ${receiptPath}`);
      logStep('Pixel SHA-256', String(renderRes.pixelSha256));
    }
    return 0;
  } catch (err) {
    const msg = errorMessage(err);
    if (json)
      emitCliJsonDocument({
        ok: false,
        errorCode: 'OUTPUT_ERROR',
        diagnostic: msg,
        networkRequestsAttempted: 0,
      });
    else logError(msg);
    return 1;
  }
}

export async function handleRenderHeadlessProjectCommand(
  args: string[],
  flags: CliFlags,
): Promise<number> {
  const json = flags.json === true;
  if (args.length > 0) {
    const msg =
      'Usage: joy-media render headless --project <id> --out <file> [--preset <png|rgba|mp4|prores>] [--at <seconds>] [--sqlite-path <file>] [--project-folder <dir>]';
    if (json)
      emitCliJsonDocument({
        ok: false,
        errorCode: 'USAGE',
        diagnostic: msg,
        networkRequestsAttempted: 0,
      });
    else logError(msg);
    return 2;
  }
  const projectId = flags.project;
  const outPathRaw = flags.out ?? flags.output;
  if (!outPathRaw || (!projectId && !flags.projectFolder)) {
    const msg =
      'render headless requires --out <file> and (--project <id> or --project-folder <dir>).';
    if (json)
      emitCliJsonDocument({
        ok: false,
        errorCode: 'USAGE',
        diagnostic: msg,
        networkRequestsAttempted: 0,
      });
    else logError(msg);
    return 2;
  }
  const formatRaw = flags.preset ?? 'png';
  const format: JoyMcpRenderFormat | undefined =
    formatRaw === 'headless-png' || formatRaw === 'png'
      ? 'png'
      : formatRaw === 'headless-mp4' || formatRaw === 'mp4'
        ? 'mp4'
        : formatRaw === 'rgba'
          ? 'rgba'
          : formatRaw === 'prores'
            ? 'prores'
            : undefined;
  if (format === undefined) {
    const msg = `Unsupported headless render format "${formatRaw}". Use png, rgba, mp4, or prores.`;
    if (json)
      emitCliJsonDocument({
        ok: false,
        errorCode: 'USAGE',
        diagnostic: msg,
        networkRequestsAttempted: 0,
      });
    else logError(msg);
    return 2;
  }
  const preset: JoyMcpRenderPreset =
    flags.preset === 'headless-png' ||
    flags.preset === 'headless-mp4' ||
    flags.preset === 'png' ||
    flags.preset === 'rgba' ||
    flags.preset === 'mp4' ||
    flags.preset === 'prores'
      ? flags.preset
      : format;

  const sqlitePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  try {
    let head: ReturnType<typeof readSavedProjectHead>;
    let projectFolderRoot: string | undefined;
    let targetProjectId = projectId;
    if (flags.projectFolder !== undefined) {
      projectFolderRoot = resolve(flags.projectFolder);
      const opened = await openProjectFolderDiscover(projectFolderRoot, 'read-only');
      if (!opened.ok) throw new Error(opened.message);
      try {
        targetProjectId = projectId ?? opened.value.projectId;
        const folderHead = await withProjectFolderOperation(
          opened.value,
          targetProjectId,
          false,
          (db) => readSavedProjectHeadFromDatabase(db, targetProjectId!),
        );
        if (!folderHead.ok) throw new Error(folderHead.message);
        head = folderHead.value;
      } finally {
        await opened.value.close();
      }
    } else if (projectId !== undefined) {
      const folderRoot = locateFolderProject(sqlitePath, projectId);
      if (folderRoot !== undefined) {
        projectFolderRoot = folderRoot;
        const opened = await openProjectFolder(folderRoot, projectId, 'read-only');
        if (!opened.ok) throw new Error(opened.message);
        try {
          const folderHead = await withProjectFolderOperation(
            opened.value,
            projectId,
            false,
            (db) => readSavedProjectHeadFromDatabase(db, projectId),
          );
          if (!folderHead.ok) throw new Error(folderHead.message);
          head = folderHead.value;
        } finally {
          await opened.value.close();
        }
      } else {
        head = readSavedProjectHead(sqlitePath, projectId);
      }
    }
    if (head === undefined) {
      throw new Error(`Project "${targetProjectId ?? ''}" was not found.`);
    }

    const outPath = resolve(outPathRaw);
    const timeUs = flags.at === undefined ? 0 : Math.max(0, Math.round(flags.at * 1_000_000));
    const receipt = await renderSavedProjectArtifact({
      project: head.bundle.visual,
      bundle: head.bundle,
      ...(projectFolderRoot === undefined ? {} : { projectFolderRoot }),
      projectId: head.projectId,
      revision: head.revision,
      preset,
      format,
      outputPath: outPath,
      timeUs,
      ...(flags.width === undefined ? {} : { width: flags.width }),
      ...(flags.height === undefined ? {} : { height: flags.height }),
    });
    const payload = { ok: true, ...receipt, networkRequestsAttempted: 0 };
    if (json) emitCliJsonDocument(payload);
    else {
      logSuccess(`Rendered ${format} to ${receipt.outputPath}`);
      logStep('SHA-256', receipt.sha256);
    }
    return 0;
  } catch (err) {
    const msg = errorMessage(err);
    if (json)
      emitCliJsonDocument({
        ok: false,
        errorCode: 'RENDER_FAILED',
        diagnostic: msg,
        networkRequestsAttempted: 0,
      });
    else logError(msg);
    return 1;
  }
}
