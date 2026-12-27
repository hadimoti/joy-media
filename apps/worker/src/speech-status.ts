import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import {
  speechAvailabilityFromEnvironment,
  type SpeechAvailability,
  type SpeechSetupReasonCode,
} from './local-speech.js';

export type LocalSpeechModelId =
  'faster-whisper-large-v3-turbo' | 'kokoro-82m' | 'chatterbox-en' | 'chatterbox-fa';

export interface SpeechStatusModelV1 {
  readonly modelId: LocalSpeechModelId;
  readonly operation: 'transcribe' | 'synthesize';
  readonly state: 'preflight-ready' | 'setup-required' | 'unavailable';
  readonly dependencyProbe: 'passed' | 'not-confirmed';
  readonly route: 'local-worker';
  readonly reasonCode?:
    SpeechSetupReasonCode | 'LOCAL_PREREQUISITES_NOT_CONFIRMED' | 'LOCAL_RUNNER_SCRIPT_UNAVAILABLE';
  readonly licenseReview: 'required-not-checked';
  readonly persianModelReady?: boolean;
  readonly persianOnly?: boolean;
  readonly checkpointProvenance?: PersianCheckpointProvenance;
  readonly checkpointLicense?: 'MIT';
  readonly historicalLicense?: 'CC-BY-NC-4.0';
  readonly productUsagePolicy?: 'general-commercial-mit';
}

export type PersianCheckpointProvenance =
  | 'not-checked'
  | 'not-configured'
  | 'missing'
  | 'matches-pinned-fingerprint'
  | 'unrecognized'
  | 'changed-during-read'
  | 'unreadable';

export interface SpeechStatusV1 {
  readonly schemaVersion: 1;
  readonly kind: 'speech-capability-status';
  readonly source: 'native-worker-local-preflight';
  readonly scope: 'this-process-only';
  readonly route: {
    readonly kind: 'local-worker';
    readonly reachability: 'not-probed';
    readonly dispatch: 'not-attempted';
  };
  readonly licenseReview: 'not-checked';
  readonly models: readonly SpeechStatusModelV1[];
}

const MODEL_OPERATIONS: readonly {
  readonly modelId: LocalSpeechModelId;
  readonly operation: SpeechStatusModelV1['operation'];
}[] = [
  { modelId: 'faster-whisper-large-v3-turbo', operation: 'transcribe' },
  { modelId: 'kokoro-82m', operation: 'synthesize' },
  { modelId: 'chatterbox-en', operation: 'synthesize' },
  { modelId: 'chatterbox-fa', operation: 'synthesize' },
];

const PERSIAN_CHECKPOINT_NAME = 't3_fa_expressive.safetensors';
const PERSIAN_CHECKPOINT_SIZE = 2_143_989_752;
const PERSIAN_CHECKPOINT_SHA256 =
  '6afe503b1b1202633ecaa3bc931358c26769d3532775cd4df1020ff014e53847';

/**
 * Compare caller-supplied metadata only; this does not hash or authenticate a file.
 * The plan cites the MIT weights notice at upstream revision
 * db2ce3243b6e93af0b3e44bda1287cb530731a24 for this exact fingerprint.
 * Matching metadata alone does not establish license compliance or distribution rights.
 */
export function classifyPersianCheckpointFingerprint(
  sha256: string,
  sizeBytes: number,
): 'matches-pinned-fingerprint' | 'unrecognized' {
  return sizeBytes === PERSIAN_CHECKPOINT_SIZE && sha256 === PERSIAN_CHECKPOINT_SHA256
    ? 'matches-pinned-fingerprint'
    : 'unrecognized';
}

function sameCheckpointFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.isFile() &&
    right.isFile() &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as NodeJS.ErrnoException).code)
    : undefined;
}

/** Stream and authenticate the selected checkpoint; never return its path or digest. */
export async function verifyPersianCheckpointFile(
  filePath: string | undefined,
): Promise<PersianCheckpointProvenance> {
  if (!filePath) return 'not-configured';

  let before: BigIntStats;
  try {
    before = await lstat(filePath, { bigint: true });
  } catch (error) {
    return errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR'
      ? 'missing'
      : 'unreadable';
  }
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.size !== BigInt(PERSIAN_CHECKPOINT_SIZE)
  )
    return 'unrecognized';

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const noFollow = constants.O_NOFOLLOW ?? 0;
    handle = await open(filePath, constants.O_RDONLY | noFollow);
    const opened = await handle.stat({ bigint: true });
    if (!sameCheckpointFile(before, opened)) return 'changed-during-read';

    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const expectedBytes = BigInt(PERSIAN_CHECKPOINT_SIZE);
    let position = 0;
    while (BigInt(position) < expectedBytes) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, PERSIAN_CHECKPOINT_SIZE - position),
        position,
      );
      if (bytesRead === 0) return 'changed-during-read';
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }

    const afterHandle = await handle.stat({ bigint: true });
    const afterPath = await lstat(filePath, { bigint: true });
    if (
      position !== PERSIAN_CHECKPOINT_SIZE ||
      !sameCheckpointFile(before, afterHandle) ||
      !sameCheckpointFile(before, afterPath)
    )
      return 'changed-during-read';

    return classifyPersianCheckpointFingerprint(hash.digest('hex'), position);
  } catch (error) {
    return handle === undefined && (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR')
      ? 'changed-during-read'
      : 'unreadable';
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function configuredPersianCheckpointPath(env: NodeJS.ProcessEnv): string | undefined {
  const explicitModelPath = env.JOY_MEDIA_SPEECH_CHATTERBOX_FA_MODEL_PATH?.trim() || '';
  const modelDir = env.JOY_MEDIA_SPEECH_MODEL_DIR?.trim() ?? '';
  if (explicitModelPath)
    return isAbsolute(explicitModelPath)
      ? resolve(explicitModelPath, PERSIAN_CHECKPOINT_NAME)
      : undefined;
  return modelDir ? resolve(modelDir, 'chatterbox-fa', PERSIAN_CHECKPOINT_NAME) : undefined;
}

/** Project synthetic/preflight-only availability without asserting checkpoint identity. */
export function createSpeechStatusV1(availability: SpeechAvailability): SpeechStatusV1 {
  return buildSpeechStatusV1(availability, 'not-checked');
}

/** Project availability plus the private result of the streamed checkpoint verification. */
function buildSpeechStatusV1(
  availability: SpeechAvailability,
  checkpointProvenance: PersianCheckpointProvenance,
): SpeechStatusV1 {
  const models = MODEL_OPERATIONS.map(({ modelId, operation }): SpeechStatusModelV1 => {
    const ready =
      modelId === 'faster-whisper-large-v3-turbo'
        ? availability.transcribe !== undefined || availability.transcribeFa !== undefined
        : availability.synthesis[modelId] !== undefined;
    const setupReason =
      modelId === 'chatterbox-en' || modelId === 'chatterbox-fa'
        ? availability.setupRequired?.[modelId]
        : undefined;
    const state = ready
      ? 'preflight-ready'
      : setupReason !== undefined
        ? 'setup-required'
        : 'unavailable';
    const runnerAvailable =
      availability.runnerScripts?.[
        modelId === 'faster-whisper-large-v3-turbo'
          ? 'transcribe'
          : modelId === 'kokoro-82m'
            ? 'kokoro'
            : 'chatterbox'
      ];
    return {
      modelId,
      operation,
      state,
      dependencyProbe: ready || setupReason !== undefined ? 'passed' : 'not-confirmed',
      route: 'local-worker',
      ...(setupReason !== undefined
        ? { reasonCode: setupReason }
        : state === 'unavailable'
          ? {
              reasonCode:
                runnerAvailable === false
                  ? ('LOCAL_RUNNER_SCRIPT_UNAVAILABLE' as const)
                  : ('LOCAL_PREREQUISITES_NOT_CONFIRMED' as const),
            }
          : {}),
      licenseReview: 'required-not-checked',
      ...(modelId === 'faster-whisper-large-v3-turbo' && availability.transcribeFa !== undefined
        ? {
            persianModelReady: true,
            ...(availability.transcribe === undefined ? { persianOnly: true } : {}),
          }
        : {}),
      ...(modelId === 'chatterbox-fa'
        ? {
            checkpointProvenance,
            ...(checkpointProvenance === 'matches-pinned-fingerprint'
              ? { checkpointLicense: 'MIT' as const }
              : {}),
            historicalLicense: 'CC-BY-NC-4.0' as const,
            productUsagePolicy: 'general-commercial-mit' as const,
          }
        : {}),
    };
  });
  return {
    schemaVersion: 1,
    kind: 'speech-capability-status',
    source: 'native-worker-local-preflight',
    scope: 'this-process-only',
    route: { kind: 'local-worker', reachability: 'not-probed', dispatch: 'not-attempted' },
    licenseReview: 'not-checked',
    models,
  };
}

/** Explicit operator status hashes the selected Persian checkpoint; Worker startup stays lightweight. */
export async function speechStatusFromEnvironment(env: NodeJS.ProcessEnv): Promise<SpeechStatusV1> {
  const modelAvailability = speechAvailabilityFromEnvironment(env);
  const checkpointProvenance = await verifyPersianCheckpointFile(
    configuredPersianCheckpointPath(env),
  );
  return buildSpeechStatusV1(modelAvailability, checkpointProvenance);
}

/** Human summary shared by the standalone and Studio command surfaces. */
export function speechStatusSummaryLines(status: SpeechStatusV1): readonly string[] {
  return [
    'Local speech preflight: this process only',
    'Route: local Worker (reachability not probed; no job dispatched)',
    'Preflight checks whether local runner scripts, model files and runtime dependencies are discoverable; it does not run inference or load model weights.',
    'Other model and dependency licenses are not checked; review their terms before use or distribution.',
    `Persian checkpoint: ${status.models.find((model) => model.modelId === 'chatterbox-fa')?.checkpointProvenance ?? 'not-checked'}${status.models.find((model) => model.modelId === 'chatterbox-fa')?.checkpointLicense === 'MIT' ? ' (MIT applies only to the exact pinned checkpoint bytes)' : ''}. JOY Media allows consent-gated general and commercial use for the MIT checkpoint.`,
    ...status.models.map((model) => {
      const reason = model.reasonCode === undefined ? '' : ` (${model.reasonCode})`;
      const probe =
        model.dependencyProbe === 'not-confirmed' ? '; local prerequisites not confirmed' : '';
      const guidance =
        model.reasonCode === 'LOCAL_RUNNER_SCRIPT_UNAVAILABLE'
          ? '; configure JOY_MEDIA_SPEECH_SCRIPT_DIR with local JOY runner scripts'
          : '';
      const persianNote =
        model.persianModelReady === true
          ? model.persianOnly === true
            ? '; Persian-only (Persian fine-tuned model ready)'
            : '; Persian fine-tuned model ready'
          : '';
      return `${model.modelId}: ${model.state}${reason}${probe}${persianNote}${guidance}`;
    }),
  ];
}
