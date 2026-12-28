import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  speechAvailabilityFromEnvironment,
  type SpeechAvailability,
  type SpeechSetupReasonCode,
} from './local-speech.js';

export type LocalSpeechModelId =
  'faster-whisper-large-v3-turbo' | 'kokoro-82m' | 'chatterbox-en' | 'chatterbox-fa';

export type PersianSttModelSource = 'env' | 'sibling';
export type SpeechPresetModelId = 'chatterbox-en' | 'chatterbox-fa';
export type SpeechPresetLanguage = 'en-US' | 'fa-IR';

export interface SpeechPresetSummaryV1 {
  readonly id: string;
  readonly label: string;
  readonly modelId: SpeechPresetModelId;
  readonly language: SpeechPresetLanguage;
  readonly license: string;
  readonly commercialAllowed: boolean;
  readonly requiresReferenceAudio: boolean;
  readonly defaultExaggeration?: number;
  readonly ready: boolean;
}

export interface SpeechPresetsSummaryV1 {
  readonly total: number;
  readonly ready: number;
  readonly voices: readonly SpeechPresetSummaryV1[];
}

export interface SpeechPresetsListV1 extends SpeechPresetsSummaryV1 {
  readonly schemaVersion: 1;
  readonly kind: 'speech-presets-list';
}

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
  readonly persianModelSource?: PersianSttModelSource;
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
  readonly presets: SpeechPresetsSummaryV1;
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
const PRESET_VOICE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const MAX_PRESET_MANIFEST_BYTES = 1024 * 1024;
const MAX_PRESETS_PER_MODEL = 256;
const MAX_PRESET_MANIFEST_VOICES = 512;
const EMPTY_PRESETS_SUMMARY: SpeechPresetsSummaryV1 = { total: 0, ready: 0, voices: [] };
const PRESET_MODEL_LANGUAGE: Readonly<Record<SpeechPresetModelId, SpeechPresetLanguage>> = {
  'chatterbox-en': 'en-US',
  'chatterbox-fa': 'fa-IR',
};
const PRESET_SCAN_MODEL_ORDER: readonly SpeechPresetModelId[] = ['chatterbox-fa', 'chatterbox-en'];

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

const PRESET_MODEL_ALIASES: Readonly<Record<SpeechPresetModelId, readonly string[]>> = {
  'chatterbox-en': ['chatterbox-en', 'chatterbox-english'],
  'chatterbox-fa': ['chatterbox-fa', 'chatterbox-persian'],
};

function resolveDefaultModelDir(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.JOY_MEDIA_SPEECH_MODEL_DIR?.trim() ?? '';
  if (explicit.length > 0) return explicit;
  const homeDir =
    env.HOME?.trim() || env.USERPROFILE?.trim() || (env === process.env ? homedir() : '');
  if (homeDir.length > 0 && isAbsolute(homeDir)) {
    const candidate = resolve(homeDir, '.joy-media', 'models', 'speech');
    if (isNonSymlinkDirectory(candidate)) return candidate;
  }
  return undefined;
}

function configuredPersianCheckpointPath(env: NodeJS.ProcessEnv): string | undefined {
  const explicitModelPath = env.JOY_MEDIA_SPEECH_CHATTERBOX_FA_MODEL_PATH?.trim() || '';
  if (explicitModelPath)
    return isAbsolute(explicitModelPath)
      ? resolve(explicitModelPath, PERSIAN_CHECKPOINT_NAME)
      : undefined;
  const modelDir = resolveDefaultModelDir(env);
  if (!modelDir) return undefined;
  for (const alias of PRESET_MODEL_ALIASES['chatterbox-fa']) {
    const dir = resolve(modelDir, alias);
    if (isNonSymlinkDirectory(dir)) return resolve(dir, PERSIAN_CHECKPOINT_NAME);
  }
  return resolve(modelDir, 'chatterbox-fa', PERSIAN_CHECKPOINT_NAME);
}

function isNonSymlinkDirectory(dirPath: string): boolean {
  if (!dirPath || !isAbsolute(dirPath)) return false;
  try {
    const stat = lstatSync(dirPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function isPathInsideRoot(rootRealPath: string, candidateRealPath: string): boolean {
  const rel = relative(rootRealPath, candidateRealPath);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

function isConfinedNonEmptyRegularFile(rootRealPath: string, filePath: string): boolean {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return false;
    return isPathInsideRoot(rootRealPath, realpathSync(filePath));
  } catch {
    return false;
  }
}

function formatPresetLabel(voiceId: string): string {
  return voiceId
    .split('-')
    .filter((part) => part.length > 0)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(' ');
}

function resolvePresetsDirectory(env: NodeJS.ProcessEnv): string | undefined {
  const explicitPresetsDir = env.JOY_MEDIA_SPEECH_PRESETS_DIR?.trim() ?? '';
  if (explicitPresetsDir.length > 0) {
    return isNonSymlinkDirectory(explicitPresetsDir) ? resolve(explicitPresetsDir) : undefined;
  }

  const candidates: string[] = [];
  const modelDir = env.JOY_MEDIA_SPEECH_MODEL_DIR?.trim() ?? '';
  if (modelDir.length > 0 && isAbsolute(modelDir)) {
    candidates.push(resolve(modelDir, 'presets'));
  }
  for (const envKey of [
    'JOY_MEDIA_SPEECH_CHATTERBOX_FA_MODEL_PATH',
    'JOY_MEDIA_SPEECH_CHATTERBOX_EN_MODEL_PATH',
  ] as const) {
    const configured = env[envKey]?.trim() ?? '';
    if (configured.length > 0 && isAbsolute(configured)) {
      candidates.push(resolve(dirname(configured), 'presets'));
    }
  }
  const homeDir =
    env.HOME?.trim() || env.USERPROFILE?.trim() || (env === process.env ? homedir() : '');
  if (homeDir.length > 0 && isAbsolute(homeDir)) {
    candidates.push(resolve(homeDir, '.joy-media', 'models', 'speech', 'presets'));
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (isNonSymlinkDirectory(candidate)) return candidate;
  }
  return undefined;
}

function isPresetReadyOnDisk(
  presetsDir: string,
  presetsRealPath: string,
  modelId: SpeechPresetModelId,
  voiceId: string,
): boolean {
  for (const dirName of PRESET_MODEL_ALIASES[modelId]) {
    const modelDir = resolve(presetsDir, dirName);
    if (!isNonSymlinkDirectory(modelDir)) continue;
    const voiceDir = resolve(modelDir, voiceId);
    if (!isNonSymlinkDirectory(voiceDir)) continue;
    try {
      if (!isPathInsideRoot(presetsRealPath, realpathSync(voiceDir))) continue;
    } catch {
      continue;
    }
    // Align readiness with synthesize_chatterbox.py: local synthesis requires a reference WAV
    // (Persian requires it explicitly and standard English ChatterboxTTS has no preset load_conds).
    if (isConfinedNonEmptyRegularFile(presetsRealPath, resolve(voiceDir, 'reference_24k.wav'))) {
      return true;
    }
  }
  return false;
}

type PresetManifestReadResult =
  | { readonly status: 'absent' }
  | { readonly status: 'invalid' }
  | { readonly status: 'ok'; readonly data: unknown };

function readPresetManifest(presetsDir: string, presetsRealPath: string): PresetManifestReadResult {
  const manifestPath = resolve(presetsDir, 'preset_manifest.json');
  let stat;
  try {
    stat = lstatSync(manifestPath);
  } catch (error) {
    const code = errorCode(error);
    return code === 'ENOENT' || code === 'ENOTDIR' ? { status: 'absent' } : { status: 'invalid' };
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_PRESET_MANIFEST_BYTES) {
    return { status: 'invalid' };
  }
  let fd: number | undefined;
  try {
    if (!isPathInsideRoot(presetsRealPath, realpathSync(manifestPath))) {
      return { status: 'invalid' };
    }
    const noFollow = constants.O_NOFOLLOW ?? 0;
    fd = openSync(manifestPath, constants.O_RDONLY | noFollow);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_PRESET_MANIFEST_BYTES) {
      return { status: 'invalid' };
    }
    const buffer = Buffer.allocUnsafe(opened.size);
    let offset = 0;
    while (offset < opened.size) {
      const bytesRead = readSync(fd, buffer, offset, opened.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const data: unknown = JSON.parse(buffer.subarray(0, offset).toString('utf8'));
    return { status: 'ok', data };
  } catch {
    return { status: 'invalid' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close errors */
      }
    }
  }
}

function parseManifestPresets(
  data: unknown,
  presetsDir: string,
  presetsRealPath: string,
): SpeechPresetSummaryV1[] {
  if (
    typeof data !== 'object' ||
    data === null ||
    !Array.isArray((data as { voices?: unknown }).voices)
  ) {
    return [];
  }
  const rawVoices = (data as { voices: unknown[] }).voices;
  const voices: SpeechPresetSummaryV1[] = [];
  const seen = new Set<string>();
  for (const item of rawVoices.slice(0, MAX_PRESET_MANIFEST_VOICES)) {
    if (typeof item !== 'object' || item === null) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== 'string' || !PRESET_VOICE_ID.test(entry.id)) continue;
    if (entry.modelId !== 'chatterbox-en' && entry.modelId !== 'chatterbox-fa') continue;
    const modelId: SpeechPresetModelId = entry.modelId;
    const expectedLanguage = PRESET_MODEL_LANGUAGE[modelId];
    if (entry.language !== undefined && entry.language !== expectedLanguage) continue;
    const dedupeKey = `${modelId}:${entry.id}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const label =
      typeof entry.label === 'string' && entry.label.trim().length > 0
        ? entry.label.trim().slice(0, 128)
        : formatPresetLabel(entry.id);
    const license =
      typeof entry.license === 'string' && entry.license.trim().length > 0
        ? entry.license.trim().slice(0, 64)
        : 'not-specified';
    const commercialAllowed =
      typeof entry.commercialAllowed === 'boolean' ? entry.commercialAllowed : false;
    const requiresReferenceAudio =
      typeof entry.requiresReferenceAudio === 'boolean' ? entry.requiresReferenceAudio : false;
    const defaultExaggeration =
      typeof entry.defaultExaggeration === 'number' && Number.isFinite(entry.defaultExaggeration)
        ? entry.defaultExaggeration
        : undefined;
    const ready = isPresetReadyOnDisk(presetsDir, presetsRealPath, modelId, entry.id);
    voices.push({
      id: entry.id,
      label,
      modelId,
      language: expectedLanguage,
      license,
      commercialAllowed,
      requiresReferenceAudio,
      ...(defaultExaggeration === undefined ? {} : { defaultExaggeration }),
      ready,
    });
  }
  return voices;
}

function scanPresetDirectories(
  presetsDir: string,
  presetsRealPath: string,
): SpeechPresetSummaryV1[] {
  const voices: SpeechPresetSummaryV1[] = [];
  const seen = new Set<string>();
  for (const modelId of PRESET_SCAN_MODEL_ORDER) {
    for (const dirName of PRESET_MODEL_ALIASES[modelId]) {
      const modelDir = resolve(presetsDir, dirName);
      if (!isNonSymlinkDirectory(modelDir)) continue;
      try {
        if (!isPathInsideRoot(presetsRealPath, realpathSync(modelDir))) continue;
        const entries = readdirSync(modelDir, { withFileTypes: true })
          .sort((left, right) => left.name.localeCompare(right.name))
          .slice(0, MAX_PRESETS_PER_MODEL);
        for (const entry of entries) {
          if (entry.isSymbolicLink() || !entry.isDirectory() || !PRESET_VOICE_ID.test(entry.name)) {
            continue;
          }
          const key = `${modelId}:${entry.name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const ready = isPresetReadyOnDisk(presetsDir, presetsRealPath, modelId, entry.name);
          voices.push({
            id: entry.name,
            label: formatPresetLabel(entry.name),
            modelId,
            language: PRESET_MODEL_LANGUAGE[modelId],
            license: 'not-specified',
            commercialAllowed: false,
            requiresReferenceAudio: false,
            ready,
          });
        }
      } catch {
        continue;
      }
    }
  }
  return voices;
}

/**
 * Bounded, read-only discovery of installed local Chatterbox voice presets.
 * Never discloses raw host filesystem paths in returned metadata.
 */
export function discoverSpeechPresetsFromEnvironment(
  env: NodeJS.ProcessEnv,
  options: { readonly language?: SpeechPresetLanguage } = {},
): SpeechPresetsSummaryV1 {
  const presetsDir = resolvePresetsDirectory(env);
  if (presetsDir === undefined) return EMPTY_PRESETS_SUMMARY;
  let presetsRealPath: string;
  try {
    presetsRealPath = realpathSync(presetsDir);
  } catch {
    return EMPTY_PRESETS_SUMMARY;
  }

  const manifest = readPresetManifest(presetsDir, presetsRealPath);
  const discovered =
    manifest.status === 'ok'
      ? parseManifestPresets(manifest.data, presetsDir, presetsRealPath)
      : manifest.status === 'absent'
        ? scanPresetDirectories(presetsDir, presetsRealPath)
        : [];
  const voices =
    options.language === undefined
      ? discovered
      : discovered.filter((voice) => voice.language === options.language);
  const ready = voices.reduce((count, voice) => count + (voice.ready ? 1 : 0), 0);
  return { total: voices.length, ready, voices };
}

/** Versioned machine descriptor for the `speech presets` command. */
export function discoverSpeechPresetsV1(
  env: NodeJS.ProcessEnv,
  options: { readonly language?: SpeechPresetLanguage } = {},
): SpeechPresetsListV1 {
  return {
    schemaVersion: 1,
    kind: 'speech-presets-list',
    ...discoverSpeechPresetsFromEnvironment(env, options),
  };
}

/** Human-readable lines for `speech presets` without exposing host filesystem paths. */
export function speechPresetsSummaryLines(presets: SpeechPresetsSummaryV1): readonly string[] {
  if (presets.total === 0) {
    return ['Local speech presets: none installed'];
  }
  const allMit = presets.voices.every((voice) => voice.license === 'MIT');
  return [
    `Local speech presets: ${presets.ready}/${presets.total}${allMit ? ' MIT' : ''} voices ready`,
    ...presets.voices.map((voice) => {
      const state = voice.ready ? 'ready' : 'incomplete';
      const exaggeration =
        voice.defaultExaggeration === undefined
          ? ''
          : `, exaggeration=${voice.defaultExaggeration}`;
      return `${voice.id}: ${state} (${voice.modelId}, ${voice.language}, ${voice.license}${exaggeration}) - ${voice.label}`;
    }),
  ];
}

function resolvePersianSttModelSource(
  env: NodeJS.ProcessEnv,
  availability: SpeechAvailability,
): PersianSttModelSource | undefined {
  if (availability.transcribeFa === undefined) return undefined;
  const explicitFa = env.JOY_MEDIA_SPEECH_STT_FA_MODEL_PATH?.trim() ?? '';
  return explicitFa.length > 0 ? 'env' : 'sibling';
}

/** Project synthetic/preflight-only availability without asserting checkpoint identity. */
export function createSpeechStatusV1(
  availability: SpeechAvailability,
  options: {
    readonly persianModelSource?: PersianSttModelSource;
    readonly presets?: SpeechPresetsSummaryV1;
  } = {},
): SpeechStatusV1 {
  return buildSpeechStatusV1(availability, 'not-checked', options);
}

/** Project availability plus the private result of the streamed checkpoint verification. */
function buildSpeechStatusV1(
  availability: SpeechAvailability,
  checkpointProvenance: PersianCheckpointProvenance,
  options: {
    readonly persianModelSource?: PersianSttModelSource;
    readonly presets?: SpeechPresetsSummaryV1;
  } = {},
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
            ...(options.persianModelSource === undefined
              ? {}
              : { persianModelSource: options.persianModelSource }),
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
    presets: options.presets ?? EMPTY_PRESETS_SUMMARY,
  };
}

/** Explicit operator status hashes the selected Persian checkpoint; Worker startup stays lightweight. */
export async function speechStatusFromEnvironment(
  env: NodeJS.ProcessEnv,
  options: { readonly availability?: SpeechAvailability } = {},
): Promise<SpeechStatusV1> {
  const modelAvailability = options.availability ?? speechAvailabilityFromEnvironment(env);
  const checkpointProvenance = await verifyPersianCheckpointFile(
    configuredPersianCheckpointPath(env),
  );
  const persianModelSource = resolvePersianSttModelSource(env, modelAvailability);
  const presets = discoverSpeechPresetsFromEnvironment(env);
  return buildSpeechStatusV1(modelAvailability, checkpointProvenance, {
    ...(persianModelSource === undefined ? {} : { persianModelSource }),
    presets,
  });
}

/** Human summary shared by the standalone and Studio command surfaces. */
export function speechStatusSummaryLines(status: SpeechStatusV1): readonly string[] {
  const presetLines =
    status.presets.total > 0
      ? (() => {
          const allMit = status.presets.voices.every((voice) => voice.license === 'MIT');
          const readyIds = status.presets.voices
            .filter((voice) => voice.ready)
            .map((voice) => voice.id);
          const readyList = readyIds.length > 0 ? readyIds.join(', ') : 'none';
          return [
            `Presets: ${status.presets.ready}/${status.presets.total}${allMit ? ' MIT' : ''} voices ready (${readyList})`,
          ];
        })()
      : [];
  return [
    'Local speech preflight: this process only',
    'Route: local Worker (reachability not probed; no job dispatched)',
    'Preflight checks whether local runner scripts, model files and runtime dependencies are discoverable; it does not run inference or load model weights.',
    'Other model and dependency licenses are not checked; review their terms before use or distribution.',
    `Persian checkpoint: ${status.models.find((model) => model.modelId === 'chatterbox-fa')?.checkpointProvenance ?? 'not-checked'}${status.models.find((model) => model.modelId === 'chatterbox-fa')?.checkpointLicense === 'MIT' ? ' (MIT applies only to the exact pinned checkpoint bytes)' : ''}. JOY Media allows consent-gated general and commercial use for the MIT checkpoint.`,
    ...presetLines,
    ...status.models.map((model) => {
      const reason = model.reasonCode === undefined ? '' : ` (${model.reasonCode})`;
      const probe =
        model.dependencyProbe === 'not-confirmed' ? '; local prerequisites not confirmed' : '';
      const guidance =
        model.reasonCode === 'LOCAL_RUNNER_SCRIPT_UNAVAILABLE'
          ? '; configure JOY_MEDIA_SPEECH_SCRIPT_DIR with local JOY runner scripts'
          : '';
      const persianSource =
        model.persianModelSource === undefined ? '' : ` (${model.persianModelSource})`;
      const persianNote =
        model.persianModelReady === true
          ? model.persianOnly === true
            ? `; Persian-only (Persian fine-tuned model ready${persianSource})`
            : `; Persian fine-tuned model ready${persianSource}`
          : '';
      return `${model.modelId}: ${model.state}${reason}${probe}${persianNote}${guidance}`;
    }),
  ];
}
