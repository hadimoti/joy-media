import { filmTools } from './film-render-tools.js';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { powershellOptions } from '../utils/windows-powershell.js';
import { tmpdir } from 'node:os';
import {
  closeSync,
  existsSync,
  fsyncSync,
  renameSync,
  realpathSync,
  mkdirSync,
  lstatSync,
  openSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { frameStartUs } from '@joy-media/project-schema';
import { openProjectFolder } from '@joy-media/project-persistence/desktop';
import {
  FolderFilmMedia,
  expectsVisibleSource,
  assertSupportedNestedVideo,
} from './film-render-folder-media.js';
import { spawnManagedTreeProcess, terminateProcessTree } from '@joy-media/joy-agent-engine/node';
import {
  buildAssSubtitleScript,
  composeFilmFrameAtIndex,
  extractTextOverlayEvents,
  mixOfflineAudioRange,
  planFilmProgramAndRange,
  predecodeMediaAssetsAndAudio,
  resolveOccludedTextEventIds,
  type AssTextOverlayEvent,
  type DecodedMediaAsset,
  type FilmDurationMode,
  type FilmPreset,
  type FilmTimelineSeamInventoryEntry,
  type PlannedFilmProgram,
  type WorkprintQuality,
} from './film-render-compositor.js';
import {
  probeAndDecodeClosedMp4,
  hashFilmFile,
  filmFileWitness,
  filmDescriptorWitness,
  verifyQcEvidence,
  type DecodedSeamFrameFile,
  type WorkprintSeamEntry,
  type WorkprintTextCropCandidate,
} from './film-render-qc.js';

export const FILM_COMPOSITOR_ID = 'joy-software-s3-rational-v2' as const;
export const FILM_ENCODER_ID = 'ffmpeg-libx264-aac-software' as const;
export const MAX_FILM_QUEUE_DEPTH = 2;

export interface FilmWorkerJobSpec {
  readonly runId: string;
  readonly projectId: string;
  readonly expectedRevision: string;
  readonly preset: FilmPreset;
  readonly quality: WorkprintQuality;
  readonly outputPath: string;
  readonly stageDir?: string;
  readonly artifactsDir: string;
  readonly artifactPrefix: string;
  readonly projectFolderRoot?: string;
  readonly startSec?: number;
  readonly endSec?: number;
  readonly width?: number;
  readonly height?: number;
  readonly rateSpec?: string;
  readonly proofFrameIndex?: number;
  readonly strictRange?: boolean;
  readonly videoBitrate?: number;
  readonly crf?: number;
  readonly durationMode?: FilmDurationMode;
  readonly deadlineMs: number;
  readonly simulateWriteErrorCode?: string;
  readonly bundle: ProjectDocumentBundle;
}

export interface FilmRenderExecutionResult {
  readonly projectId: string;
  readonly revision: string;
  readonly preset: FilmPreset;
  readonly outputPath: string;
  readonly sha256: string;
  readonly dimensions: { readonly width: number; readonly height: number };
  readonly frameCount: number;
  readonly rate: string;
  readonly durationUs: number;
  readonly videoEndPtsUs: number;
  readonly audioChannels: number;
  readonly audioSampleRate: number;
  readonly audioPeakDb: number;
  readonly avSyncOffsetUs: number | null;
  readonly primingCompensationUs: number;
  readonly avSyncWithinOneFrame: boolean;
  readonly samplePts: readonly number[];
  readonly contactSheetPath: string;
  readonly qcSha256: Readonly<Record<string, string>>;
  readonly seamFrames: readonly DecodedSeamFrameFile[];
  readonly omittedSeams: readonly WorkprintSeamEntry[];
  readonly textCrops: readonly string[];
  readonly proofFrame: { readonly frameIndex: number; readonly path: string };
  readonly compositor: string;
  readonly encoder: string;
  readonly maxQueueDepth: number;
  readonly excerptOnly: boolean;
  readonly coveredRangeUs: readonly [number, number];
  readonly programSeamInventory: readonly FilmTimelineSeamInventoryEntry[];
}

export interface FilmOutputStage {
  readonly role: 'qc' | 'seal' | 'media';
  readonly scratchIdentity?: string;
  readonly dir: string;
  readonly identity: string;
  readonly files: Array<
    { name: string; sha256: string } & (
      | { incomplete: true; identity: string; expectedSize: number }
      | { incomplete?: false; version: string }
    )
  >;
}

export interface ExecuteFilmRenderHooks {
  readonly onOutputStage?: (stage: FilmOutputStage) => void;
  readonly cleanupDeferred?: () => boolean;
  readonly absoluteDeadlineAt?: number;
  readonly signal?: AbortSignal;
  readonly onChildPid?: (pid: number, spawnedAtMs: number) => void;
  readonly onStageDir?: (stageDir: string, identity: string) => void;
  readonly checkFence?: () => boolean;
  readonly publish?: (
    result: FilmRenderExecutionResult,
    commit: (enterFence?: () => void) => void,
    pendingPath: string,
    pendingIdentity: string,
  ) => void;
}

// Capture the volume and file ID immediately after exclusive mkdir. Include
// birth time to distinguish reused inodes. Never follow a link when checking.
function stageIdentity(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.ino === 0n) throw new Error('RENDER_STAGE_IDENTITY_UNAVAILABLE');
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

export function privateFilmStage(runId: string): string {
  return join(realpathSync(tmpdir()), `.joy-film-stage-${runId}`);
}

// Windows Node mkdir(0700) can inherit writable ACLs. The .NET Framework
// overload passes the protected DACL at creation, never edits a named ACL.
const CREATE_PRIVATE_DIR = `
$ErrorActionPreference = 'Stop'
$path = $env:JOY_FILM_NEW_STAGE
if ([IO.Directory]::Exists($path) -or [IO.File]::Exists($path)) { exit 2 }
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$acl.SetOwner($owner)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
# CreateDirectory alone accepts existing names. Create an unpredictable
# sibling and claim the requested name with Windows' no-replace Directory.Move.
$candidate = $env:JOY_FILM_CANDIDATE
$claim = $env:JOY_FILM_CLAIM -eq '1'
if ($claim) {
    $dir = [IO.DirectoryInfo]::new($candidate)
} else {
    if ([IO.Directory]::Exists($candidate) -or [IO.File]::Exists($candidate)) { exit 2 }
    $dir = [IO.Directory]::CreateDirectory($candidate, $acl)
}
if (($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { exit 3 }
$actual = $dir.GetAccessControl()
$sid = [Security.Principal.SecurityIdentifier]
$rules = $actual.GetAccessRules($true,$true,$sid)
if (!$actual.AreAccessRulesProtected -or $actual.GetOwner($sid).Value -ne $owner.Value -or
    $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $owner.Value -or
    $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl' -or
    [int]$rules[0].InheritanceFlags -ne 3 -or $dir.GetFileSystemInfos().Length -ne 0) { exit 4 }
$created = $dir.CreationTimeUtc.Ticks
if ($claim) {
[IO.Directory]::Move($candidate, $path)
$claimed = [IO.DirectoryInfo]::new($path)
if (($claimed.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
    $claimed.CreationTimeUtc.Ticks -ne $created -or
    $claimed.GetAccessControl().GetSecurityDescriptorSddlForm('Access,Owner') -ne $actual.GetSecurityDescriptorSddlForm('Access,Owner') -or
    $claimed.GetFileSystemInfos().Length -ne 0) { exit 5 }
}
[Console]::Write('PRIVATE:' + ($created - 621355968000000000L).ToString())
`;

function createPrivateStage(path: string): string {
  if (process.platform === 'win32') {
    const host = powershellOptions();
    const candidate = join(dirname(resolve(path)), '.joy-private-' + randomUUID());
    const run = (claim: boolean) => {
      const created = spawnSync(
        host.file,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', CREATE_PRIVATE_DIR],
        {
          env: {
            ...host.env,
            JOY_FILM_NEW_STAGE: resolve(path),
            JOY_FILM_CANDIDATE: candidate,
            JOY_FILM_CLAIM: claim ? '1' : '0',
          },
          windowsHide: true,
          encoding: 'utf8',
          timeout: 5000,
        },
      );
      if (created.status === 2) throw new Error('RENDER_STAGE_EXISTS');
      if (
        created.status !== 0 ||
        created.stdout !==
          'PRIVATE:' +
            (lstatSync(claim ? path : candidate, { bigint: true }).birthtimeNs / 100n).toString()
      )
        throw new Error(
          'RENDER_STAGE_NOT_PRIVATE: A fresh private directory requires Windows PowerShell and a volume supporting protected ACLs.',
        );
    };
    run(false);
    const identity = stageIdentity(candidate);
    run(true);
    if (stageIdentity(path) !== identity) throw new Error('RENDER_STAGE_CHANGED');
    return identity;
  } else mkdirSync(path, { mode: 0o700 });
  const identity = stageIdentity(path);
  const stat = lstatSync(path);
  if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())
    throw new Error('RENDER_STAGE_NOT_PRIVATE');
  return identity;
}

export function removeOwnedStage(path: string, identity: string | undefined): void {
  if (!identity) return;
  try {
    if (stageIdentity(path) !== identity) return;
    // Only the private encoder workspace in the OS temp root has disposable
    // named intermediates. Never walk or unlink contents under --out.
    if (
      dirname(path) === realpathSync(tmpdir()) &&
      /^\.joy-film-stage-(film-[a-f0-9]{16}|workprint-[a-f0-9-]{12})$/.test(basename(path))
    ) {
      for (const name of ['audio.f32', 'overlay.ass', 'encoded.mp4']) {
        try {
          if (stageIdentity(path) === identity) unlinkSync(join(path, name));
        } catch {
          /* Leave locked files. */
        }
      }
    }
    rmdirSync(path);
  } catch {
    // Missing, replaced, locked or unidentifiable directories stay untouched.
  }
}

// Reclaim only individually journaled leaves. Do not enumerate, descend into
// or recursively remove an output-side directory. The caller must control
// the output ancestors, as with the final pathname-based publication.
export function reclaimFilmOutputStage(
  stage: FilmOutputStage,
  outputPath: string,
  discardFiles: boolean,
  scratchDir?: string,
): void {
  try {
    const { dir, identity, role } = stage;
    if (role === 'media') {
      if (
        !scratchDir ||
        !stage.scratchIdentity ||
        dirname(resolve(dir)) !== resolve(scratchDir) ||
        stageIdentity(scratchDir) !== stage.scratchIdentity ||
        !/^joy-verified-[A-Za-z0-9]{6}$/.test(basename(dir))
      )
        return;
    } else if (
      dirname(resolve(dir)) !== dirname(resolve(outputPath)) ||
      !/-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(basename(dir)) ||
      (role === 'seal' ? !basename(dir).startsWith('.joy-film-publish-') : role !== 'qc')
    )
      return;
    if (stageIdentity(dir) !== identity) return;
    if (!discardFiles && role === 'qc') return;
    if (discardFiles || role === 'media')
      for (const file of stage.files) {
        try {
          const { name, sha256 } = file;
          if (
            basename(name) !== name ||
            !(
              role === 'media'
                ? /^original\.bin$/
                : role === 'seal'
                  ? /^[a-f0-9-]{36}\.mp4$/
                  : /^[a-zA-Z0-9_.-]+\.png$/
            ).test(name)
          )
            continue;
          const path = join(dir, name);
          if (stageIdentity(dir) !== identity) return;
          const current = filmFileWitness(path);
          if (file.incomplete) {
            // An exclusive descriptor claim survives a short write. The
            // eventual timestamps and length cannot be known at claim time.
            if (
              current.identity !== file.identity ||
              !Number.isSafeInteger(file.expectedSize) ||
              current.size > file.expectedSize
            )
              continue;
          } else if (current.version !== file.version) continue;
          const actual = hashFilmFile(path, { expectedVersion: current.version });
          if (
            ((!file.incomplete || current.size === file.expectedSize) &&
              actual.sha256 !== sha256) ||
            stageIdentity(dir) !== identity ||
            filmFileWitness(path).version !== current.version
          )
            continue;
          unlinkSync(path);
        } catch {
          /* Retain missing, locked or changed entries without touching siblings. */
        }
      }
    if (stageIdentity(dir) === identity) rmdirSync(dir);
  } catch {
    /* Keep unverified or nonempty stages. */
  }
}

function estimateMotionDelta(prev: Buffer | undefined, curr: Buffer): number {
  if (prev === undefined || prev.length !== curr.length) return 0;
  let sum = 0;
  const step = Math.max(4, Math.floor(curr.length / 4096) & ~3);
  let count = 0;
  for (let i = 0; i + 2 < curr.length; i += step) {
    sum +=
      Math.abs(curr[i]! - prev[i]!) +
      Math.abs(curr[i + 1]! - prev[i + 1]!) +
      Math.abs(curr[i + 2]! - prev[i + 2]!);
    count += 1;
  }
  return count === 0 ? 0 : sum / count;
}

async function renderAssEventToRgbaWithFfmpeg(
  stageDir: string,
  plan: PlannedFilmProgram,
  ev: AssTextOverlayEvent,
  index: number,
  signal: AbortSignal,
): Promise<DecodedMediaAsset | undefined> {
  const assText = buildAssSubtitleScript(plan, [ev], { staticZeroBased: true });
  if (assText === undefined) return undefined;
  const relAss = `layer-${index}.ass`;
  writeFileSync(join(stageDir, relAss), assText, 'utf8');
  const w = plan.dimensions.width;
  const h = plan.dimensions.height;
  const managed = spawnManagedTreeProcess(
    filmTools().ffmpeg,
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=black@0.0:s=${w}x${h}:d=0.1:r=10,format=rgba`,
      '-vf',
      `ass=${relAss}:alpha=1`,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      'pipe:1',
    ],
    { cwd: stageDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  const chunks: Buffer[] = [];
  const onAbort = () => void managed.terminate({ graceMs: 300 });
  signal.addEventListener('abort', onAbort, { once: true });
  managed.child.stdout?.on('data', (c: Buffer) => chunks.push(c));
  try {
    const out = await managed.exitPromise;
    if (out.code !== 0) return undefined;
    const raw = Buffer.concat(chunks);
    if (raw.byteLength < w * h * 4) return undefined;
    return {
      width: w,
      height: h,
      rgba: new Uint8Array(raw.subarray(0, w * h * 4)),
    };
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      unlinkSync(join(stageDir, relAss));
    } catch {
      // ignore temp cleanup
    }
  }
}

export async function executeFilmRenderPipeline(
  spec: FilmWorkerJobSpec,
  hooks: ExecuteFilmRenderHooks = {},
): Promise<FilmRenderExecutionResult> {
  const startWallMs = Date.now();
  const hardDeadlineAt = Math.min(
    startWallMs + Math.max(1, spec.deadlineMs),
    hooks.absoluteDeadlineAt ?? Infinity,
  );
  const remainingMs = (): number => Math.max(1, hardDeadlineAt - Date.now());
  const outDir = dirname(spec.outputPath);
  mkdirSync(outDir, { recursive: true });
  const stageDir =
    spec.stageDir ??
    join(
      outDir,
      `.joy-film-stage-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
  // Never claim a pre-existing directory for recursive cleanup.
  const stageId = createPrivateStage(stageDir);

  const localAbort = new AbortController();
  let deadlineExceeded = false;
  const createAbortError = (): Error => {
    if (deadlineExceeded && hooks.signal?.aborted !== true) {
      const err = new Error('Workprint render exceeded stage deadline.');
      (err as { code?: string }).code = 'RENDER_TIMEOUT';
      return err;
    }
    const err = new Error('RENDER_CANCELLED');
    (err as { code?: string }).code = 'RENDER_CANCELLED';
    return err;
  };
  const onParentAbort = () => localAbort.abort();
  if (hooks.signal?.aborted === true) {
    localAbort.abort();
  } else {
    hooks.signal?.addEventListener('abort', onParentAbort, { once: true });
  }
  const deadlineTimer = setTimeout(() => {
    deadlineExceeded = true;
    localAbort.abort();
  }, remainingMs());
  deadlineTimer.unref?.();

  let activeChild: ReturnType<typeof spawnManagedTreeProcess> | undefined;
  let folderMedia: FolderFilmMedia | undefined;
  let qcDir: string | undefined;
  let qcId: string | undefined;
  let sealDir: string | undefined;
  let sealId: string | undefined;
  let published = false;
  let renderFailed = false;
  const owned: FilmOutputStage[] = [];
  const registerStage = (role: FilmOutputStage['role'], dir: string, identity: string) => {
    const stage: FilmOutputStage = {
      role,
      dir,
      identity,
      files: [],
      ...(role === 'media' ? { scratchIdentity: stageId } : {}),
    };
    owned.push(stage);
    hooks.onOutputStage?.(stage);
    hooks.onStageDir?.(dir, identity);
    return stage;
  };
  const claimFile = (
    stage: FilmOutputStage,
    path: string,
    fd: number,
    sha256: string,
    expectedSize: number,
  ) => {
    const opened = filmDescriptorWitness(fd);
    if (
      opened.size !== 0 ||
      filmFileWitness(path).identity !== opened.identity ||
      stageIdentity(stage.dir) !== stage.identity
    )
      throw new Error('RENDER_STAGE_CHANGED');
    const name = basename(path);
    const slot =
      stage.files.push({
        name,
        sha256,
        incomplete: true,
        identity: opened.identity,
        expectedSize,
      }) - 1;
    // Master journals synchronously; workprints post ownership before the first write.
    hooks.onOutputStage?.(stage);
    return () => {
      const current = filmFileWitness(path);
      if (
        current.identity !== opened.identity ||
        current.size !== expectedSize ||
        stageIdentity(stage.dir) !== stage.identity
      )
        throw new Error('RENDER_STAGE_CHANGED');
      stage.files[slot] = { name, version: current.version, sha256 };
      hooks.onOutputStage?.(stage);
    };
  };

  try {
    hooks.onStageDir?.(stageDir, stageId);
    if (stageIdentity(stageDir) !== stageId) throw new Error('RENDER_STAGE_CHANGED');
    if (Date.now() >= hardDeadlineAt) {
      deadlineExceeded = true;
      localAbort.abort();
    }
    if (localAbort.signal.aborted) {
      throw createAbortError();
    }
    if (hooks.checkFence && !hooks.checkFence()) {
      throw new Error('PUBLICATION_FENCED');
    }

    const plan = planFilmProgramAndRange(spec.bundle, {
      preset: spec.preset,
      quality: spec.quality,
      ...(spec.startSec === undefined ? {} : { startSec: spec.startSec }),
      ...(spec.endSec === undefined ? {} : { endSec: spec.endSec }),
      ...(spec.width === undefined ? {} : { width: spec.width }),
      ...(spec.height === undefined ? {} : { height: spec.height }),
      ...(spec.rateSpec === undefined ? {} : { rateSpec: spec.rateSpec }),
      ...(spec.strictRange === undefined ? {} : { strictRange: spec.strictRange }),
      ...(spec.durationMode === undefined ? {} : { durationMode: spec.durationMode }),
    });

    if (spec.projectFolderRoot !== undefined) {
      const opened = await openProjectFolder(spec.projectFolderRoot, spec.projectId, 'read-only');
      if (!opened.ok) throw new Error('MEDIA_FOLDER_UNAVAILABLE: ' + opened.code);
      folderMedia = new FolderFilmMedia(
        opened.value,
        spec.bundle,
        stageDir,
        plan,
        localAbort.signal,
        {
          onCopyCreated: (path, fd, asset) => {
            const dir = dirname(path);
            if (
              dirname(resolve(dir)) !== resolve(stageDir) ||
              stageIdentity(stageDir) !== stageId ||
              basename(path) !== 'original.bin'
            )
              throw new Error('RENDER_STAGE_CHANGED');
            const media = registerStage('media', dir, stageIdentity(dir));
            const verified = claimFile(media, path, fd, asset.sha256, asset.bytes);
            return {
              verified,
              dispose: () => reclaimFilmOutputStage(media, spec.outputPath, true, stageDir),
            };
          },
        },
      );
    }
    const expectedVisibleFrames = new Set<number>();
    const basePredecoded = await predecodeMediaAssetsAndAudio(
      spec.bundle,
      spec.projectFolderRoot,
      localAbort.signal,
    );
    const folderAudio = await folderMedia?.decodeAudioAssets();
    const mergedAudio =
      folderAudio !== undefined && folderAudio.size > 0
        ? new Map([...basePredecoded.audioStereo, ...folderAudio])
        : basePredecoded.audioStereo;
    const predecoded =
      mergedAudio === basePredecoded.audioStereo
        ? basePredecoded
        : { ...basePredecoded, audioStereo: mergedAudio };

    const audio = mixOfflineAudioRange(spec.bundle, predecoded, plan);
    const audioPath = join(stageDir, 'audio.f32');
    writeFileSync(audioPath, audio.pcmInterleavedF32);

    const textEvents = extractTextOverlayEvents(spec.bundle, plan);
    const occludedTextIds = resolveOccludedTextEventIds(spec.bundle, plan, textEvents);
    const textEventLayers = new Map<string, DecodedMediaAsset>();
    if (occludedTextIds.size > 0) {
      let layerIdx = 0;
      for (const ev of textEvents) {
        if (!occludedTextIds.has(ev.id)) continue;
        localAbort.signal.throwIfAborted();
        const layer = await renderAssEventToRgbaWithFfmpeg(
          stageDir,
          plan,
          ev,
          layerIdx++,
          localAbort.signal,
        );
        if (layer !== undefined) {
          textEventLayers.set(ev.id, layer);
        }
      }
    }
    const postPassTextEvents =
      textEventLayers.size > 0
        ? textEvents.filter((ev) => !textEventLayers.has(ev.id))
        : textEvents;
    const assText = buildAssSubtitleScript(plan, postPassTextEvents);
    const assRelPath = 'overlay.ass';
    if (assText !== undefined) {
      writeFileSync(join(stageDir, assRelPath), assText, 'utf8');
    }

    const stagedMp4Path = join(stageDir, 'encoded.mp4');
    const ffmpegArgs: string[] = [
      '-y',
      '-v',
      'error',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      '-s',
      `${plan.dimensions.width}x${plan.dimensions.height}`,
      '-r',
      plan.rateString,
      '-i',
      'pipe:0',
      '-f',
      'f32le',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-i',
      'audio.f32',
    ];
    const vfParts: string[] = [];
    if (assText !== undefined) {
      vfParts.push(`ass=${assRelPath}`);
    }
    vfParts.push('scale=out_color_matrix=bt709:out_range=tv');
    ffmpegArgs.push('-vf', vfParts.join(','));
    const validVideoBitrate =
      typeof spec.videoBitrate === 'number' &&
      Number.isSafeInteger(spec.videoBitrate) &&
      spec.videoBitrate > 0 &&
      spec.videoBitrate <= 300_000_000;
    const validCrf =
      typeof spec.crf === 'number' &&
      Number.isFinite(spec.crf) &&
      spec.crf >= 0 &&
      spec.crf <= 51;
    ffmpegArgs.push(
      '-c:v',
      'libx264',
      '-preset',
      spec.preset === 'workprint' ? 'veryfast' : 'medium',
      ...(validVideoBitrate
        ? ['-b:v', String(spec.videoBitrate)]
        : [
            '-crf',
            validCrf
              ? String(Math.round(spec.crf!))
              : spec.preset === 'workprint'
                ? '23'
                : '18',
          ]),
      '-pix_fmt',
      'yuv420p',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-colorspace',
      'bt709',
      '-color_range',
      'tv',
      '-x264-params',
      'colorprim=bt709:transfer=bt709:colormatrix=bt709:fullrange=off',
      '-r',
      plan.rateString,
      '-vsync',
      'cfr',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      stagedMp4Path,
    );

    activeChild = spawnManagedTreeProcess(filmTools().ffmpeg, ffmpegArgs, {
      cwd: stageDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    if (activeChild.pid !== undefined) {
      hooks.onChildPid?.(activeChild.pid, activeChild.spawnedAtMs);
    }

    let stderrText = '';
    activeChild.child.stderr?.setEncoding('utf8');
    activeChild.child.stderr?.on('data', (chunk: string) => {
      if (stderrText.length < 8192) stderrText += chunk;
    });

    let notifyProducer: (() => void) | undefined;
    let notifyConsumer: (() => void) | undefined;

    const onKill = (): void => {
      try {
        activeChild?.child.stdin?.destroy();
      } catch {
        // ignore
      }
      notifyProducer?.();
      notifyProducer = undefined;
      notifyConsumer?.();
      notifyConsumer = undefined;
      if (activeChild !== undefined) {
        void activeChild.terminate({ graceMs: 250 });
      }
    };
    localAbort.signal.addEventListener('abort', onKill, { once: true });

    // Bounded frame surface queue (maxQueueDepth <= 2) with explicit producer/consumer backpressure.
    const queue: Buffer[] = [];
    let producerDone = false;
    let producerError: Error | undefined;
    let maxObservedQueueDepth = 0;

    let prevFrameSample: Buffer | undefined;
    let bestMotionScore = -1;
    let fastestMotionFrameIndex = Math.min(plan.frameCount - 1, Math.floor(plan.frameCount / 2));
    let smallestFontFound: number | undefined;
    let smallestTextFrameIndex: number | undefined;
    const allTextCropCandidates: WorkprintTextCropCandidate[] = [];

    const producer = (async () => {
      try {
        for (let frameIndex = 0; frameIndex < plan.frameCount; frameIndex += 1) {
          if (localAbort.signal.aborted) throw createAbortError();
          if (frameIndex % 2 === 0) {
            // Yield so incoming parentPort abort messages preempt long synchronous compositing loops.
            await new Promise<void>((resolveYield) => setImmediate(resolveYield));
            if (localAbort.signal.aborted) throw createAbortError();
          }
          if (hooks.checkFence && !hooks.checkFence()) throw new Error('PUBLICATION_FENCED');

          while (queue.length >= MAX_FILM_QUEUE_DEPTH && !localAbort.signal.aborted) {
            await new Promise<void>((resolveWait) => {
              notifyProducer = resolveWait;
            });
          }
          if (localAbort.signal.aborted) throw createAbortError();

          if (!folderMedia)
            assertSupportedNestedVideo(
              spec.bundle,
              plan.rangeStartUs + frameStartUs(frameIndex, plan.frameRate),
            );
          const folderFrames = await folderMedia?.frame(frameIndex);
          if (
            folderFrames &&
            (folderFrames.clips.size || folderFrames.objects.size) &&
            !textEvents.some((event) => {
              const t = frameStartUs(frameIndex, plan.frameRate);
              return t >= event.startUs && t < event.endUs;
            }) &&
            expectsVisibleSource(spec.bundle, plan, frameIndex, folderFrames)
          )
            expectedVisibleFrames.add(frameIndex);
          const composed = composeFilmFrameAtIndex(
            spec.bundle,
            plan,
            predecoded,
            textEvents,
            frameIndex,
            folderFrames,
            textEventLayers.size > 0 ? textEventLayers : undefined,
          );
          if (frameIndex > 0) {
            const delta = estimateMotionDelta(prevFrameSample, composed.rgba);
            if (delta > bestMotionScore) {
              bestMotionScore = delta;
              fastestMotionFrameIndex = frameIndex;
            }
          }
          prevFrameSample = composed.rgba;

          if (
            composed.smallestTextFontPx !== undefined &&
            (smallestFontFound === undefined || composed.smallestTextFontPx < smallestFontFound)
          ) {
            smallestFontFound = composed.smallestTextFontPx;
            smallestTextFrameIndex = frameIndex;
          }
          for (const box of composed.activeTextBoxes) {
            allTextCropCandidates.push(box);
          }

          queue.push(composed.rgba);
          if (queue.length > maxObservedQueueDepth) {
            maxObservedQueueDepth = queue.length;
          }
          notifyConsumer?.();
          notifyConsumer = undefined;
        }
      } catch (err) {
        producerError = err instanceof Error ? err : new Error(String(err));
      } finally {
        producerDone = true;
        notifyConsumer?.();
        notifyConsumer = undefined;
      }
    })();

    const stdin = activeChild.child.stdin;
    if (stdin === null) {
      throw new Error('FFmpeg stdin unavailable.');
    }

    const consumer = (async () => {
      try {
        while (true) {
          while (queue.length === 0 && !producerDone && !localAbort.signal.aborted) {
            await new Promise<void>((resolveWait) => {
              notifyConsumer = resolveWait;
            });
          }
          if (queue.length === 0 && producerDone) break;
          if (localAbort.signal.aborted) throw createAbortError();

          const frameBuf = queue.shift();
          notifyProducer?.();
          notifyProducer = undefined;
          if (frameBuf === undefined) continue;

          if (!stdin.write(frameBuf)) {
            await new Promise<void>((resolveDrain, rejectDrain) => {
              const onDrain = () => {
                cleanup();
                resolveDrain();
              };
              const onErr = (err: Error) => {
                cleanup();
                rejectDrain(err);
              };
              const onAb = () => {
                cleanup();
                rejectDrain(createAbortError());
              };
              const cleanup = () => {
                stdin.removeListener('drain', onDrain);
                stdin.removeListener('error', onErr);
                localAbort.signal.removeEventListener('abort', onAb);
              };
              stdin.once('drain', onDrain);
              stdin.once('error', onErr);
              localAbort.signal.addEventListener('abort', onAb, { once: true });
            });
          }
        }
        stdin.end();
      } catch (err) {
        try {
          stdin.destroy();
        } catch {
          // ignore
        }
        throw err;
      }
    })();

    await Promise.all([producer, consumer]);
    if (producerError !== undefined) throw producerError;

    const encodeOutcome = await activeChild.exitPromise;
    localAbort.signal.removeEventListener('abort', onKill);

    if (Date.now() >= hardDeadlineAt) {
      deadlineExceeded = true;
      localAbort.abort();
    }
    if (localAbort.signal.aborted) {
      throw createAbortError();
    }
    if (encodeOutcome.code !== 0) {
      throw new Error(`FFmpeg encode failed (${encodeOutcome.code}): ${stderrText.trim()}`);
    }
    if (!existsSync(stagedMp4Path)) {
      throw new Error('Encoded staged MP4 missing after FFmpeg exit.');
    }

    if (spec.simulateWriteErrorCode !== undefined) {
      const err = new Error(`Simulated write error (${spec.simulateWriteErrorCode})`);
      (err as NodeJS.ErrnoException).code = spec.simulateWriteErrorCode;
      throw err;
    }

    // Fence check BEFORE fsync/decoding/publishing output.
    if (hooks.checkFence && !hooks.checkFence()) {
      throw new Error('PUBLICATION_FENCED');
    }

    const syncFd = openSync(stagedMp4Path, 'r+');
    try {
      fsyncSync(syncFd);
    } finally {
      closeSync(syncFd);
    }

    const checkBudget = () => {
      if (Date.now() >= hardDeadlineAt) deadlineExceeded = true;
      if (deadlineExceeded || localAbort.signal.aborted) throw createAbortError();
    };
    const {
      version: encodedId,
      sha256,
      size: encodedBytes,
    } = hashFilmFile(stagedMp4Path, { checkBudget });
    // A replay can share the same request digest as an earlier verified output.
    // Give each attempt its own evidence directory; never rewrite prior artifacts.
    qcDir = spec.artifactsDir + '-' + randomUUID();
    const decoded = await probeAndDecodeClosedMp4({
      mp4Path: stagedMp4Path,
      artifactDir: qcDir,
      prefix: spec.artifactPrefix,
      expectedFrameCount: plan.frameCount,
      expectedVisibleFrames,
      expectedRate: plan.frameRate,
      cutFrameIndices: plan.cutFrameIndices,
      ...(spec.proofFrameIndex === undefined ? {} : { proofFrameIndex: spec.proofFrameIndex }),
      fastestMotionFrameIndex,
      ...(smallestTextFrameIndex === undefined ? {} : { smallestTextFrameIndex }),
      textCropCandidates: allTextCropCandidates,
      timeoutMs: remainingMs(),
      abortSignal: localAbort.signal,
    });

    if (Date.now() >= hardDeadlineAt) {
      deadlineExceeded = true;
      localAbort.abort();
    }
    if (localAbort.signal.aborted) {
      throw createAbortError();
    }
    if (hooks.checkFence && !hooks.checkFence()) {
      throw new Error('PUBLICATION_FENCED');
    }

    // Atomic final publication from staged file -> spec.outputPath (never leaving partial bytes on failure).
    if (filmFileWitness(stagedMp4Path).version !== encodedId)
      throw new Error('RENDER_STAGE_CHANGED');
    qcId = createPrivateStage(qcDir);
    const qcStage = registerStage('qc', qcDir, qcId);
    // A parent directory can still be renamed between checks. Create each
    // leaf exclusively and only write through that descriptor. A conflicting
    // file must never be truncated, unlinked or cleaned up by pathname.
    for (const [path, bytes] of decoded.stagedEvidence) {
      if (dirname(resolve(path)) !== resolve(qcDir) || stageIdentity(qcDir) !== qcId)
        throw new Error('RENDER_STAGE_CHANGED');
      const fd = openSync(path, 'wx', 0o600);
      let finalize;
      try {
        finalize = claimFile(qcStage, path, fd, decoded.qcSha256[path]!, bytes.length);
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      finalize();
    }
    if (stageIdentity(qcDir) !== qcId) throw new Error('RENDER_STAGE_CHANGED');
    const result: FilmRenderExecutionResult = {
      projectId: spec.projectId,
      revision: spec.expectedRevision,
      preset: spec.preset,
      outputPath: spec.outputPath,
      sha256,
      dimensions: { width: decoded.probe.width, height: decoded.probe.height },
      frameCount: decoded.probe.frameCount,
      rate: decoded.probe.rate,
      durationUs: decoded.probe.durationUs,
      videoEndPtsUs: decoded.probe.videoEndPtsUs,
      audioChannels: decoded.probe.audioChannels,
      audioSampleRate: decoded.probe.audioSampleRate,
      audioPeakDb: decoded.probe.audioPeakDb,
      avSyncOffsetUs: decoded.probe.avSyncOffsetUs,
      primingCompensationUs: decoded.probe.primingCompensationUs,
      avSyncWithinOneFrame: decoded.probe.avSyncWithinOneFrame,
      samplePts: decoded.probe.samplePts,
      contactSheetPath: decoded.contactSheetPath,
      qcSha256: decoded.qcSha256,
      seamFrames: decoded.seamFrames,
      omittedSeams: decoded.omittedSeams,
      textCrops: decoded.textCrops,
      proofFrame: decoded.proofFrame,
      compositor: FILM_COMPOSITOR_ID,
      encoder: FILM_ENCODER_ID,
      maxQueueDepth: Math.min(MAX_FILM_QUEUE_DEPTH, Math.max(1, maxObservedQueueDepth)),
      excerptOnly: plan.excerptOnly,
      coveredRangeUs: plan.coveredRangeUs,
      programSeamInventory: plan.programSeamInventory,
    };
    const media = folderMedia;
    folderMedia = undefined;
    await media?.close();
    // Publish a separate inode on the destination volume. Even a writer
    // holding the encoder file open through commit cannot modify the export.
    sealDir = join(outDir, '.joy-film-publish-' + randomUUID());
    sealId = createPrivateStage(sealDir);
    const sealStage = registerStage('seal', sealDir, sealId);
    const sealed = join(sealDir, randomUUID() + '.mp4');
    if (stageIdentity(sealDir) !== sealId) throw new Error('RENDER_STAGE_CHANGED');
    const sealFd = openSync(sealed, 'wx', 0o600);
    let finalizeSeal;
    try {
      finalizeSeal = claimFile(sealStage, sealed, sealFd, sha256, encodedBytes);
      const copied = hashFilmFile(stagedMp4Path, {
        expectedVersion: encodedId,
        copyFd: sealFd,
        checkBudget,
      });
      if (copied.sha256 !== sha256) throw new Error('RENDER_STAGE_CHANGED');
      fsyncSync(sealFd);
    } finally {
      closeSync(sealFd);
    }
    finalizeSeal();
    const sealedId = filmFileWitness(sealed);
    const commit = (enterFence?: () => void) => {
      if (stageIdentity(stageDir) !== stageId || !qcDir || stageIdentity(qcDir) !== qcId)
        throw new Error('RENDER_STAGE_CHANGED');
      if (!verifyQcEvidence(result.qcSha256)) throw new Error('RENDER_PUBLICATION_UNVERIFIED');
      if (
        hashFilmFile(stagedMp4Path, { expectedVersion: encodedId, checkBudget }).sha256 !==
          sha256 ||
        hashFilmFile(sealed, { expectedVersion: sealedId.version, checkBudget }).sha256 !== sha256
      )
        throw new Error('RENDER_STAGE_CHANGED');
      // Stop can win throughout all workprint scans. The master additionally
      // revalidates evidence under its SQLite transaction.
      if (spec.preset === 'workprint' && !verifyQcEvidence(result.qcSha256))
        throw new Error('RENDER_STAGE_CHANGED');
      enterFence?.();
      if (
        filmFileWitness(stagedMp4Path).version !== encodedId ||
        filmFileWitness(sealed).version !== sealedId.version ||
        stageIdentity(stageDir) !== stageId ||
        stageIdentity(qcDir) !== qcId ||
        (spec.preset === 'master' && !verifyQcEvidence(result.qcSha256))
      )
        throw new Error('RENDER_STAGE_CHANGED');
      if (!sealDir || stageIdentity(sealDir) !== sealId) throw new Error('RENDER_STAGE_CHANGED');
      if (Date.now() >= hardDeadlineAt) {
        deadlineExceeded = true;
        localAbort.abort();
      }
      if (localAbort.signal.aborted) throw createAbortError();
      if (published) throw new Error('ALREADY_PUBLISHED');
      // Both files are on the destination volume. Never unlink the old export.
      renameSync(sealed, spec.outputPath);
      published = true;
    };
    if (hooks.publish) hooks.publish(result, commit, sealed, sealedId.identity);
    else {
      if (hooks.checkFence && !hooks.checkFence()) throw new Error('PUBLICATION_FENCED');
      commit();
    }
    if (!published) throw new Error('PUBLICATION_FENCED');
    return result;
  } catch (error) {
    renderFailed = true;
    throw error;
  } finally {
    clearTimeout(deadlineTimer);
    hooks.signal?.removeEventListener('abort', onParentAbort);
    await (async () => {
      try {
        await folderMedia?.close();
      } finally {
        try {
          if (activeChild !== undefined) {
            await terminateProcessTree({
              child: activeChild.child,
              ...(activeChild.pid === undefined ? {} : { pid: activeChild.pid }),
              spawnedAtMs: activeChild.spawnedAtMs,
              exitPromise: activeChild.exitPromise,
              graceMs: 250,
            });
          }
        } finally {
          // A failed media disposer may leave a journaled child underneath
          // the encoder workspace. Reclaim it before removing its parent.
          try {
            for (const stage of owned) {
              if (stage.role === 'media' || !hooks.cleanupDeferred?.())
                reclaimFilmOutputStage(stage, spec.outputPath, !published, stageDir);
            }
          } finally {
            removeOwnedStage(stageDir, stageId);
          }
        }
      }
    })().catch((cleanupError) => {
      if (!renderFailed) throw cleanupError;
      process.emitWarning('Render cleanup also failed. The original render error was preserved.', {
        code: 'JOY_RENDER_CLEANUP_FAILED',
      });
    });
  }
}

// Other workers import the reusable pipeline too. Only a film job owns its parent port.
if (
  !isMainThread &&
  parentPort !== null &&
  typeof workerData?.runId === 'string' &&
  typeof workerData?.outputPath === 'string' &&
  workerData.bundle !== undefined
) {
  const controller = new AbortController();
  parentPort.on('message', (msg: unknown) => {
    if (msg !== null && typeof msg === 'object' && (msg as { type?: unknown }).type === 'abort') {
      controller.abort();
    }
  });
  const spec = workerData as FilmWorkerJobSpec & { publicationState?: Int32Array };
  void executeFilmRenderPipeline(spec, {
    publish: (_, commit) => {
      commit(() => {
        if (!spec.publicationState) return;
        const prior = Atomics.compareExchange(spec.publicationState, 0, 0, 1);
        if (prior === 2) throw new Error('RENDER_CANCELLED');
        if (prior !== 0) throw new Error('PUBLICATION_FENCED');
      });
    },
    signal: controller.signal,
    onOutputStage: (stage) => parentPort?.postMessage({ type: 'output-stage', stage }),
    onStageDir: (dir, identity) => {
      parentPort?.postMessage({ type: 'stage-dir', stageDir: dir, identity });
    },
    onChildPid: (pid, spawnedAtMs) => {
      parentPort?.postMessage({ type: 'child-pid', pid, spawnedAtMs });
    },
  }).then(
    (result) => {
      parentPort?.postMessage({ type: 'completed', result });
      parentPort?.close();
    },
    (error) => {
      const explicitCode =
        error !== null &&
        typeof error === 'object' &&
        typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : undefined;
      const message = error instanceof Error ? error.message : String(error);
      const code =
        explicitCode ??
        (controller.signal.aborted || message.includes('RENDER_CANCELLED')
          ? 'RENDER_CANCELLED'
          : 'RENDER_FAILED');
      parentPort?.postMessage({ type: 'failed', code, message });
      parentPort?.close();
    },
  );
}
