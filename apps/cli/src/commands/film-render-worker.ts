import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { spawnManagedTreeProcess, terminateProcessTree } from '@joy-media/joy-agent-engine/node';
import {
  buildAssSubtitleScript,
  composeFilmFrameAtIndex,
  extractTextOverlayEvents,
  mixOfflineAudioRange,
  planFilmProgramAndRange,
  predecodeMediaAssetsAndAudio,
  type FilmPreset,
  type FilmTimelineSeamInventoryEntry,
  type WorkprintQuality,
} from './film-render-compositor.js';
import {
  probeAndDecodeClosedMp4,
  sha256HexFileBuffer,
  type DecodedSeamFrameFile,
  type WorkprintSeamEntry,
  type WorkprintTextCropCandidate,
} from './film-render-qc.js';

export const FILM_COMPOSITOR_ID = 'joy-software-s3-rational-v1' as const;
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

export interface ExecuteFilmRenderHooks {
  readonly signal?: AbortSignal;
  readonly onChildPid?: (pid: number, spawnedAtMs: number) => void;
  readonly onStageDir?: (stageDir: string) => void;
  readonly checkFence?: () => boolean;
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

export async function executeFilmRenderPipeline(
  spec: FilmWorkerJobSpec,
  hooks: ExecuteFilmRenderHooks = {},
): Promise<FilmRenderExecutionResult> {
  const startWallMs = Date.now();
  const hardDeadlineAt = startWallMs + Math.max(1, spec.deadlineMs);
  const remainingMs = (): number => Math.max(1, hardDeadlineAt - Date.now());
  const outDir = dirname(spec.outputPath);
  mkdirSync(outDir, { recursive: true });
  const stageDir =
    spec.stageDir ??
    join(
      outDir,
      `.joy-film-stage-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
  mkdirSync(stageDir, { recursive: true });
  hooks.onStageDir?.(stageDir);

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
  const deadlineTimer = setTimeout(
    () => {
      deadlineExceeded = true;
      localAbort.abort();
    },
    Math.max(1, spec.deadlineMs),
  );
  deadlineTimer.unref?.();

  let activeChild: ReturnType<typeof spawnManagedTreeProcess> | undefined;

  try {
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
    });

    const predecoded = await predecodeMediaAssetsAndAudio(
      spec.bundle,
      spec.projectFolderRoot,
      localAbort.signal,
    );

    const audio = mixOfflineAudioRange(spec.bundle, predecoded, plan);
    const audioPath = join(stageDir, 'audio.f32');
    writeFileSync(audioPath, audio.pcmInterleavedF32);

    const textEvents = extractTextOverlayEvents(spec.bundle, plan);
    const assText = buildAssSubtitleScript(plan, textEvents);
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
    if (assText !== undefined) {
      ffmpegArgs.push('-vf', `ass=${assRelPath}`);
    }
    ffmpegArgs.push(
      '-c:v',
      'libx264',
      '-preset',
      spec.preset === 'workprint' ? 'veryfast' : 'medium',
      '-crf',
      spec.preset === 'workprint' ? '23' : '18',
      '-pix_fmt',
      'yuv420p',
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

    activeChild = spawnManagedTreeProcess('ffmpeg', ffmpegArgs, {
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

          const composed = composeFilmFrameAtIndex(
            spec.bundle,
            plan,
            predecoded,
            textEvents,
            frameIndex,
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

    const decoded = await probeAndDecodeClosedMp4({
      mp4Path: stagedMp4Path,
      artifactDir: spec.artifactsDir,
      prefix: spec.artifactPrefix,
      expectedFrameCount: plan.frameCount,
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
    const mp4Bytes = readFileSync(stagedMp4Path);
    const sha256 = sha256HexFileBuffer(mp4Bytes);
    rmSync(spec.outputPath, { force: true });
    linkSync(stagedMp4Path, spec.outputPath);

    return {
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
  } catch (error) {
    try {
      rmSync(spec.outputPath, { force: true });
      rmSync(spec.artifactsDir, { recursive: true, force: true });
    } catch {
      // ensure partialFilePresent: false
    }
    throw error;
  } finally {
    clearTimeout(deadlineTimer);
    hooks.signal?.removeEventListener('abort', onParentAbort);
    if (activeChild !== undefined) {
      await terminateProcessTree({
        child: activeChild.child,
        ...(activeChild.pid === undefined ? {} : { pid: activeChild.pid }),
        spawnedAtMs: activeChild.spawnedAtMs,
        exitPromise: activeChild.exitPromise,
        graceMs: 250,
      });
    }
    try {
      rmSync(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
    } catch {
      // ignore staging cleanup failures
    }
  }
}

if (!isMainThread && parentPort !== null) {
  const controller = new AbortController();
  parentPort.on('message', (msg: unknown) => {
    if (msg !== null && typeof msg === 'object' && (msg as { type?: unknown }).type === 'abort') {
      controller.abort();
    }
  });
  const spec = workerData as FilmWorkerJobSpec;
  void executeFilmRenderPipeline(spec, {
    signal: controller.signal,
    onStageDir: (dir) => {
      parentPort?.postMessage({ type: 'stage-dir', stageDir: dir });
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
