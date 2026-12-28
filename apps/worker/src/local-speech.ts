import {
  closeSync,
  createReadStream,
  copyFileSync,
  fstatSync,
  linkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import type { SpeechConsentRequest, SpeechSynthesisTiming } from '@joy-media/job-protocol';
import {
  parseSpeechSynthesisTiming,
  parseSpeechSynthesizeV1,
  parseSpeechTranscript,
  parseSpeechTranscribeV1,
} from '@joy-media/job-protocol';
import { killProcessTree } from './local-masking.js';
import { settleSpeechScratch, acquireSpeechScratch } from './speech-scratch.js';
import {
  runLinuxOwnedSpeechProcess,
  runWindowsOwnedSpeechProcess,
  SpeechOwnershipUnverified,
} from './speech-owned-process.js';
import {
  SPEECH_WAV_MAX_BYTES,
  inspectWavPcmFraming,
  normalizeSpeechInputText,
  runConfiguredSpeechTts,
  scrubSpeechSecrets,
  validateConfiguredSpeechEndpoint,
  validateSpeechRequestCompatibility,
  type ConfiguredSpeechTransferConsent,
  type ConfiguredSpeechTtsOptions,
  type ConfiguredSpeechTtsResult,
  type SpeechCloningConsentInput,
  type SpeechCompatibilityInput,
  type WavPcmFramingInfo,
} from './configured-speech.js';
import { SpeechWorkerError, type SpeechWorkerErrorCode } from './speech-errors.js';

export {
  SPEECH_WAV_MAX_BYTES,
  SpeechWorkerError,
  inspectWavPcmFraming,
  normalizeSpeechInputText,
  runConfiguredSpeechTts,
  scrubSpeechSecrets,
  validateConfiguredSpeechEndpoint,
  validateSpeechRequestCompatibility,
};
export type {
  ConfiguredSpeechTransferConsent,
  ConfiguredSpeechTtsOptions,
  ConfiguredSpeechTtsResult,
  SpeechCloningConsentInput,
  SpeechCompatibilityInput,
  SpeechWorkerErrorCode,
  WavPcmFramingInfo,
};

export const SPEECH_TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;
export const PERSIAN_STT_MODEL_DIRNAME = 'faster-whisper-large-v3-turbo-fa-joy';

export interface SpeechRunner {
  readonly command: string;
  readonly prefixArgs: readonly string[];
  readonly supervisorPython?: string;
}

export interface SpeechModelRunner {
  readonly runner: SpeechRunner;
  readonly modelPath: string;
  readonly scriptPath: string;
  readonly ffmpegPath?: string;
}

export type SpeechSetupReasonCode =
  | 'CHATTERBOX_EN_FILES_MISSING'
  | 'CHATTERBOX_FA_CHECKPOINT_MISSING'
  | 'CHATTERBOX_FA_ENGINE_MISSING'
  | 'CHATTERBOX_FA_TOKENIZER_MISSING'
  | 'CHATTERBOX_FA_BASE_FILES_MISSING';

export interface SpeechAvailability {
  readonly transcribe?: SpeechModelRunner;
  readonly transcribeFa?: SpeechModelRunner;
  readonly synthesis: Readonly<
    Partial<Record<'kokoro-82m' | 'chatterbox-en' | 'chatterbox-fa', SpeechModelRunner>>
  >;
  readonly setupRequired?: Readonly<
    Partial<Record<'chatterbox-en' | 'chatterbox-fa', SpeechSetupReasonCode>>
  >;
  readonly runnerScripts?: Readonly<{ transcribe: boolean; kokoro: boolean; chatterbox: boolean }>;
}

/** Return true when a transcription or alignment language targets Persian / Farsi. */
export function isPersianSpeechLanguage(language: string): boolean {
  const normalized = language.trim().toLowerCase();
  return (
    normalized === 'fa' ||
    normalized === 'fa-ir' ||
    normalized.startsWith('fa-') ||
    normalized.startsWith('fa_') ||
    normalized === 'persian' ||
    normalized === 'farsi'
  );
}

/** Select the fine-tuned Persian Whisper runner for Persian audio, falling back to default STT. */
export function selectTranscribeRunner(
  availability: SpeechAvailability,
  language: string,
): SpeechModelRunner | undefined {
  if (isPersianSpeechLanguage(language) && availability.transcribeFa !== undefined) {
    return availability.transcribeFa;
  }
  return availability.transcribe;
}

export interface SpeechWorkerDerivative {
  readonly kind: 'speech.transcribe' | 'speech.synthesize';
  readonly assetId?: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly localRef: string;
  readonly data?: Uint8Array;
  readonly descriptor: {
    readonly mimeType: 'application/json' | 'audio/wav';
    readonly durationUs?: number;
  };
  readonly speech?: SpeechSynthesisTiming;
}

export interface SpeechRunnerOptions {
  readonly jobId: string;
  readonly jobType: 'speech.transcribe' | 'speech.synthesize';
  readonly payload: unknown;
  readonly availability: SpeechAvailability;
  readonly derivativeDirectory: string;
  readonly returnBytes?: boolean;
  readonly cancelled: () => boolean;
  readonly progress: (progress: number) => Promise<void>;
  readonly assetId?: string;
  readonly sourcePath?: string;
  readonly sourceFd?: number;
  readonly sourceBytes?: number;
  readonly sourceSha256?: string;
  readonly consent?: SpeechConsentRequest & { readonly revoked?: boolean };
  readonly cloningConsent?: SpeechCloningConsentInput;
  readonly isConsentRevoked?: () => boolean;
  readonly downloadJobAsset?: (
    jobId: string,
    leaseToken: string | undefined,
    destinationPath: string,
  ) => Promise<void>;
  readonly leaseToken?: string;
}

const dependencyProbeCache = new Map<string, boolean>();
const speechRoot = resolveSpeechRunnerRoot(import.meta.url);

/** Resolve only the package and workspace layouts that ship the same JOY-owned runner scripts. */
export function resolveSpeechRunnerRoot(moduleUrl: string): string {
  const moduleDir = dirname(fileURLToPath(moduleUrl));
  const candidates = [
    resolve(moduleDir, '..', 'speech'),
    resolve(moduleDir, '..', '..', '..', 'apps', 'worker', 'speech'),
  ];
  const runnerFiles = ['transcribe.py', 'synthesize_kokoro.py', 'synthesize_chatterbox.py'];
  return (
    candidates.find((directory) =>
      runnerFiles.every((name) => existsSync(resolve(directory, name))),
    ) ?? candidates[0]!
  );
}

const MODEL_DIR_ALIASES: Readonly<
  Partial<Record<'chatterbox-en' | 'chatterbox-fa', readonly string[]>>
> = {
  'chatterbox-en': ['chatterbox-en', 'chatterbox-english'],
  'chatterbox-fa': ['chatterbox-fa', 'chatterbox-persian'],
};

function resolveDefaultSpeechModelDir(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env.JOY_MEDIA_SPEECH_MODEL_DIR?.trim();
  if (explicit) return explicit;
  const home =
    env.HOME?.trim() || env.USERPROFILE?.trim() || (env === process.env ? homedir() : '');
  if (!home || !isAbsolute(home)) return undefined;
  const candidate = resolve(home, '.joy-media', 'models', 'speech');
  return isLocalDirectory(candidate) ? candidate : undefined;
}

function resolveAliasedModelPath(
  baseDir: string | undefined,
  modelId: 'kokoro-82m' | 'chatterbox-en' | 'chatterbox-fa',
): string {
  if (!baseDir) return '';
  const aliases = modelId === 'kokoro-82m' ? [modelId] : (MODEL_DIR_ALIASES[modelId] ?? [modelId]);
  for (const name of aliases) {
    const candidate = resolve(baseDir, name);
    if (isLocalDirectory(candidate)) return candidate;
  }
  return resolve(baseDir, modelId);
}

function resolveSpeechPresetHints(
  modelDir: string,
  modelId: 'chatterbox-en' | 'chatterbox-fa',
  voiceId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): {
  readonly presetsDir?: string;
  readonly condsPath?: string;
  readonly defaultExaggeration?: number;
} {
  const explicitPresets = env.JOY_MEDIA_SPEECH_PRESETS_DIR?.trim();
  const candidates = [
    ...(explicitPresets ? [resolve(explicitPresets)] : []),
    resolve(dirname(modelDir), 'presets'),
    ...(resolveDefaultSpeechModelDir(env)
      ? [resolve(resolveDefaultSpeechModelDir(env)!, 'presets')]
      : []),
  ];
  const presetsDir = candidates.find((dir) => isLocalDirectory(dir));
  if (!presetsDir) return {};
  if (!voiceId || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(voiceId)) {
    return { presetsDir };
  }
  let condsPath: string | undefined;
  const aliases = MODEL_DIR_ALIASES[modelId] ?? [modelId];
  for (const alias of aliases) {
    const candidate = resolve(presetsDir, alias, voiceId, 'conds.pt');
    if (isNonemptyFile(candidate)) {
      condsPath = candidate;
      break;
    }
  }
  let defaultExaggeration: number | undefined;
  const manifestPath = resolve(presetsDir, 'preset_manifest.json');
  if (isNonemptyFile(manifestPath)) {
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        voices?: Array<Record<string, unknown>>;
      };
      const match = Array.isArray(parsed.voices)
        ? parsed.voices.find(
            (v) =>
              v &&
              v['id'] === voiceId &&
              (v['modelId'] === modelId ||
                (modelId === 'chatterbox-fa' && v['modelId'] === 'chatterbox-persian') ||
                (modelId === 'chatterbox-en' && v['modelId'] === 'chatterbox-english')),
          )
        : undefined;
      if (
        match &&
        typeof match['defaultExaggeration'] === 'number' &&
        Number.isFinite(match['defaultExaggeration'])
      ) {
        defaultExaggeration = match['defaultExaggeration'];
      }
    } catch {
      /* ignore unreadable manifest hints */
    }
  }
  return {
    presetsDir,
    ...(condsPath === undefined ? {} : { condsPath }),
    ...(defaultExaggeration === undefined ? {} : { defaultExaggeration }),
  };
}

/** Build capability state only from local paths; the cached probe checks imports without loading weights. */
export function speechAvailabilityFromEnvironment(env: NodeJS.ProcessEnv): SpeechAvailability {
  const sttPython = env.JOY_MEDIA_SPEECH_STT_PYTHON?.trim() ?? '';
  const ttsPython = env.JOY_MEDIA_SPEECH_TTS_PYTHON?.trim() ?? '';
  const runnerDir = env.JOY_MEDIA_SPEECH_RUNNER_DIR?.trim();
  const scriptDir = runnerDir || env.JOY_MEDIA_SPEECH_SCRIPT_DIR?.trim() || speechRoot;
  const modelDir = resolveDefaultSpeechModelDir(env);
  const ffmpegPath = env.JOY_MEDIA_SPEECH_FFMPEG?.trim();
  const supervisorPython = env.JOY_MEDIA_SPEECH_SUPERVISOR_PYTHON?.trim();
  const transcribeModel =
    env.JOY_MEDIA_SPEECH_STT_MODEL_PATH?.trim() ||
    (modelDir ? resolve(modelDir, 'faster-whisper-large-v3-turbo') : '');
  const explicitTranscribeFaModel = env.JOY_MEDIA_SPEECH_STT_FA_MODEL_PATH?.trim() ?? '';
  const siblingTranscribeFaModel = transcribeModel
    ? resolve(dirname(transcribeModel), PERSIAN_STT_MODEL_DIRNAME)
    : modelDir
      ? resolve(modelDir, PERSIAN_STT_MODEL_DIRNAME)
      : '';
  const transcribeFaModel =
    explicitTranscribeFaModel.length > 0
      ? isLocalDirectory(explicitTranscribeFaModel)
        ? explicitTranscribeFaModel
        : ''
      : isLocalDirectory(siblingTranscribeFaModel)
        ? siblingTranscribeFaModel
        : '';
  const transcribeScript = resolve(scriptDir, 'transcribe.py');
  const sttRuntimeReady =
    isLocalFile(sttPython) &&
    isLocalFile(transcribeScript) &&
    dependenciesAvailable(sttPython, ['faster_whisper', 'torch']);
  const transcribe =
    sttRuntimeReady && isLocalDirectory(transcribeModel)
      ? modelRunner(sttPython, transcribeScript, transcribeModel, ffmpegPath, supervisorPython)
      : undefined;
  const transcribeFa =
    sttRuntimeReady && isLocalDirectory(transcribeFaModel)
      ? modelRunner(sttPython, transcribeScript, transcribeFaModel, ffmpegPath, supervisorPython)
      : undefined;
  const synthesis: Partial<
    Record<'kokoro-82m' | 'chatterbox-en' | 'chatterbox-fa', SpeechModelRunner>
  > = {};
  const setupRequired: Partial<Record<'chatterbox-en' | 'chatterbox-fa', SpeechSetupReasonCode>> =
    {};
  const runnerScripts = {
    transcribe: isLocalFile(transcribeScript),
    kokoro: isLocalFile(resolve(scriptDir, 'synthesize_kokoro.py')),
    chatterbox: isLocalFile(
      env.JOY_MEDIA_SPEECH_CHATTERBOX_SCRIPT?.trim() ||
        resolve(scriptDir, 'synthesize_chatterbox.py'),
    ),
  };
  const models = [
    [
      'kokoro-82m',
      'JOY_MEDIA_SPEECH_KOKORO_MODEL_PATH',
      'synthesize_kokoro.py',
      ['kokoro', 'torch', 'misaki', 'spacy', 'en_core_web_sm'],
    ],
    [
      'chatterbox-en',
      'JOY_MEDIA_SPEECH_CHATTERBOX_EN_MODEL_PATH',
      'synthesize_chatterbox.py',
      ['chatterbox', 'torch', 'torchaudio'],
    ],
    [
      'chatterbox-fa',
      'JOY_MEDIA_SPEECH_CHATTERBOX_FA_MODEL_PATH',
      'synthesize_chatterbox.py',
      ['chatterbox', 'torch', 'torchaudio'],
    ],
  ] as const;
  for (const [modelId, key, scriptName, modules] of models) {
    const modelPath = env[key]?.trim() || resolveAliasedModelPath(modelDir, modelId);
    if (!isLocalFile(ttsPython)) continue;
    const scriptPath =
      modelId.startsWith('chatterbox-') && env.JOY_MEDIA_SPEECH_CHATTERBOX_SCRIPT?.trim()
        ? env.JOY_MEDIA_SPEECH_CHATTERBOX_SCRIPT.trim()
        : resolve(scriptDir, scriptName);
    const isChatterbox = modelId.startsWith('chatterbox-');
    const chatterboxReason = isChatterbox ? chatterboxModelReason(modelId, modelPath) : undefined;
    const runtimeAvailable =
      isLocalDirectory(modelPath) &&
      isLocalFile(scriptPath) &&
      dependenciesAvailable(ttsPython, modules);
    if (runtimeAvailable && chatterboxReason === undefined)
      synthesis[modelId] = modelRunner(
        ttsPython,
        scriptPath,
        modelPath,
        ffmpegPath,
        supervisorPython,
      );
    else if (runtimeAvailable && chatterboxReason !== undefined)
      setupRequired[modelId as 'chatterbox-en' | 'chatterbox-fa'] = chatterboxReason;
  }
  return {
    ...(transcribe === undefined ? {} : { transcribe }),
    ...(transcribeFa === undefined ? {} : { transcribeFa }),
    synthesis,
    runnerScripts,
    ...(Object.keys(setupRequired).length === 0 ? {} : { setupRequired }),
  };
}

function chatterboxModelReason(
  modelId: string,
  modelPath: string,
): SpeechSetupReasonCode | undefined {
  if (!isLocalDirectory(modelPath)) return undefined;
  if (modelId === 'chatterbox-en') {
    const required: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['conds.pt', []],
      ['s3gen.safetensors', ['s3gen.pt']],
      ['t3_cfg.safetensors', ['t3.safetensors', 't3.pt', 't3_mtl.safetensors']],
      ['tokenizer.json', []],
      ['ve.safetensors', ['ve.pt']],
    ];
    const hasLegacyT3 = ['t3.safetensors', 't3.pt', 't3_mtl.safetensors'].some((name) =>
      isNonemptyFile(resolve(modelPath, name)),
    );
    return required.every(
      ([name, alternates]) =>
        (name === 'conds.pt' && hasLegacyT3) ||
        [name, ...alternates].some((candidate) => isNonemptyFile(resolve(modelPath, candidate))),
    )
      ? undefined
      : 'CHATTERBOX_EN_FILES_MISSING';
  }
  if (!isNonemptyFile(resolve(modelPath, 't3_fa_expressive.safetensors')))
    return 'CHATTERBOX_FA_CHECKPOINT_MISSING';
  if (!isNonemptyFile(resolve(modelPath, 'persian_tts_engine.py')))
    return 'CHATTERBOX_FA_ENGINE_MISSING';
  if (
    !isNonemptyFile(resolve(modelPath, 'grapheme_mtl_merged_expanded_v1.json')) &&
    !isNonemptyFile(resolve(modelPath, 'tokenizer.json'))
  )
    return 'CHATTERBOX_FA_TOKENIZER_MISSING';
  const bases = [
    modelPath,
    resolve(modelPath, '..', 'chatterbox-en'),
    resolve(modelPath, '..', 'chatterbox-english'),
  ];
  return bases.some(
    (base) =>
      isNonemptyFile(resolve(base, 've.safetensors')) &&
      isNonemptyFile(resolve(base, 's3gen.safetensors')),
  )
    ? undefined
    : 'CHATTERBOX_FA_BASE_FILES_MISSING';
}

function isNonemptyFile(path: string): boolean {
  return isLocalFile(path) && statSync(path).size > 0;
}

function modelRunner(
  python: string,
  scriptPath: string,
  modelPath: string,
  ffmpegPath?: string,
  supervisorPython?: string,
): SpeechModelRunner {
  return {
    runner: {
      command: python,
      prefixArgs: [scriptPath],
      ...(isLocalFile(supervisorPython ?? '')
        ? { supervisorPython: resolve(supervisorPython!) }
        : {}),
    },
    modelPath: resolve(modelPath),
    scriptPath: resolve(scriptPath),
    ...(isLocalFile(ffmpegPath ?? '') ? { ffmpegPath: resolve(ffmpegPath!) } : {}),
  };
}

function isLocalFile(path: string): boolean {
  return (
    path.length > 0 &&
    isAbsolute(path) &&
    existsSync(path) &&
    statSync(path).isFile() &&
    extname(path).toLowerCase() !== '.url'
  );
}

function isLocalDirectory(path: string): boolean {
  return path.length > 0 && isAbsolute(path) && existsSync(path) && statSync(path).isDirectory();
}

function dependenciesAvailable(python: string, modules: readonly string[]): boolean {
  const key = `${resolve(python)}\u0000${modules.join(',')}`;
  const cached = dependencyProbeCache.get(key);
  if (cached !== undefined) return cached;
  const source = `import importlib.util,sys;sys.exit(0 if all(importlib.util.find_spec(x) is not None for x in ${JSON.stringify(modules)}) else 1)`;
  const result = spawnSync(python, ['-c', source], {
    shell: false,
    stdio: 'ignore',
    timeout: 5_000,
    ...(process.platform === 'win32' ? { env: { ...process.env, PYTHONUTF8: '1' } } : {}),
  });
  const ready = result.status === 0;
  dependencyProbeCache.set(key, ready);
  return ready;
}

export async function runSpeechJob(options: SpeechRunnerOptions): Promise<SpeechWorkerDerivative> {
  const transcribe =
    options.jobType === 'speech.transcribe' ? parseSpeechTranscribeV1(options.payload) : undefined;
  const synthesize =
    options.jobType === 'speech.synthesize' ? parseSpeechSynthesizeV1(options.payload) : undefined;
  if (
    (options.jobType === 'speech.transcribe' && transcribe === undefined) ||
    (options.jobType === 'speech.synthesize' && synthesize === undefined)
  )
    throw new Error('speech job payload is invalid');

  const model =
    transcribe !== undefined
      ? selectTranscribeRunner(options.availability, transcribe.language)
      : options.availability.synthesis[synthesize!.modelId];
  if (model === undefined)
    throw new SpeechWorkerError('SETUP_REQUIRED', 'Local speech model setup is required');
  if (options.cancelled()) throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
  // A partial held-source claim must never fall through to a pathname or download.
  // This only selects the checked descriptor route; it does not attest a project revision.
  if (
    options.sourceFd !== undefined ||
    options.sourceBytes !== undefined ||
    options.sourceSha256 !== undefined
  ) {
    if (
      !Number.isSafeInteger(options.sourceFd) ||
      options.sourceFd! < 0 ||
      !Number.isSafeInteger(options.sourceBytes) ||
      options.sourceBytes! < 1 ||
      options.sourceBytes! > 128 * 1024 * 1024 ||
      typeof options.sourceSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(options.sourceSha256)
    )
      throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Speech source is unavailable');
  }
  const purpose = synthesize?.purpose ?? 'general';
  if (
    synthesize !== undefined &&
    (!options.consent?.acknowledged ||
      options.consent.purpose !== purpose ||
      options.consent.revoked === true ||
      options.isConsentRevoked?.() === true)
  )
    throw new SpeechWorkerError('CONSENT_DENIED', 'Speech synthesis consent is required');
  const hasReferenceSource =
    options.assetId !== undefined ||
    options.sourcePath !== undefined ||
    options.sourceFd !== undefined;
  if (synthesize !== undefined) {
    normalizeSpeechInputText(synthesize.text);
    validateSpeechRequestCompatibility({
      language: synthesize.language,
      modelId: synthesize.modelId,
      ...(synthesize.voiceId === undefined ? {} : { voiceId: synthesize.voiceId }),
      purpose,
      responseFormat: 'wav',
      hasReferenceAudio: hasReferenceSource,
    });
    if (options.cloningConsent !== undefined) {
      if (!hasReferenceSource) {
        throw new SpeechWorkerError(
          'INCOMPATIBLE_REQUEST',
          'Voice-cloning consent requires a reference audio source',
        );
      }
      if (
        !options.cloningConsent.acknowledged ||
        options.cloningConsent.revoked === true ||
        options.isConsentRevoked?.() === true
      ) {
        throw new SpeechWorkerError(
          'CONSENT_DENIED',
          'Voice-cloning consent was denied or revoked',
        );
      }
      const consentedSpeaker = options.cloningConsent.speakerId?.trim() ?? '';
      if (
        consentedSpeaker.length === 0 ||
        (synthesize.voiceId !== undefined && consentedSpeaker !== synthesize.voiceId)
      ) {
        throw new SpeechWorkerError(
          'CONSENT_DENIED',
          'Voice-cloning consent must explicitly bind a matching speakerId',
        );
      }
      const consentedRefSha = options.cloningConsent.referenceSha256?.trim().toLowerCase() ?? '';
      if (!/^[a-f0-9]{64}$/u.test(consentedRefSha)) {
        throw new SpeechWorkerError(
          'CONSENT_DENIED',
          'Voice-cloning consent requires an explicit SHA-256 referenceSha256 digest',
        );
      }
      if (
        options.cloningConsent.scope !== 'single-synthesis' &&
        options.cloningConsent.scope !== 'project-takes'
      ) {
        throw new SpeechWorkerError(
          'CONSENT_DENIED',
          'Voice-cloning consent requires an explicit scope (single-synthesis or project-takes)',
        );
      }
    }
  }

  let scratch: Awaited<ReturnType<typeof acquireSpeechScratch>> | undefined;
  let privateDir: string;
  if (process.platform === 'win32' || process.platform === 'linux') {
    try {
      scratch = await acquireSpeechScratch(
        model.runner.supervisorPython ?? model.runner.command,
        tmpdir(),
      );
    } catch {
      throw new SpeechWorkerError(
        'SETUP_REQUIRED',
        'A protected local speech workspace is required',
      );
    }
    privateDir = scratch.path;
  } else {
    privateDir = mkdtempSync(join(tmpdir(), `joy-speech-${safeId(options.jobId)}-`));
  }
  const outputDir = join(privateDir, 'output');
  const requestPath = join(privateDir, 'request.json');
  let stagedDir: string | undefined;
  let stagedPath: string | undefined;
  let finalPath: string | undefined;
  let result: SpeechWorkerDerivative;
  let preservePrivate = false;
  {
    try {
      mkdirSync(outputDir, { recursive: true, mode: 0o700 });
      const sourcePath =
        transcribe !== undefined
          ? await stageSource(options, privateDir)
          : synthesize!.modelId.startsWith('chatterbox-') && hasReferenceSource
            ? await stageSource(options, privateDir)
            : undefined;
      if (options.cancelled()) throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
      // This receipt records a two-instant observation, not proof of decoded bytes.
      if (transcribe !== undefined && sourcePath === undefined)
        throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Speech source is unavailable');
      const sourceInput =
        sourcePath !== undefined &&
        (transcribe !== undefined || options.cloningConsent !== undefined)
          ? await hashSpeechSource(sourcePath, options.cancelled)
          : undefined;
      if (synthesize !== undefined && options.cloningConsent !== undefined) {
        if (sourceInput === undefined) {
          throw new SpeechWorkerError(
            'SOURCE_UNAVAILABLE',
            'Speech cloning reference audio is unavailable',
          );
        }
        if (
          options.cloningConsent.referenceSha256 !== undefined &&
          options.cloningConsent.referenceSha256 !== sourceInput.sha256
        ) {
          throw new SpeechWorkerError(
            'CONSENT_DENIED',
            'Voice-cloning reference audio digest does not match consent binding',
          );
        }
        if (options.isConsentRevoked?.() === true) {
          throw new SpeechWorkerError(
            'CONSENT_DENIED',
            'Voice-cloning consent was revoked before synthesis',
          );
        }
      }
      const isStt = transcribe !== undefined;
      const speechModelId = isStt ? transcribe.modelId : synthesize!.modelId;
      const presetHints =
        !isStt && (speechModelId === 'chatterbox-en' || speechModelId === 'chatterbox-fa')
          ? resolveSpeechPresetHints(model.modelPath, speechModelId, synthesize!.voiceId)
          : undefined;
      const request = {
        protocol: 'joy.speech.v1',
        type: options.jobType,
        language: isStt ? transcribe.language : synthesize!.language,
        modelId: speechModelId,
        modelPath: model.modelPath,
        ...(sourcePath === undefined ? {} : isStt ? { sourcePath } : { referencePath: sourcePath }),
        ...(model.ffmpegPath === undefined ? {} : { ffmpegPath: model.ffmpegPath }),
        ...(isStt && transcribe.range !== undefined ? { range: transcribe.range } : {}),
        ...(synthesize === undefined ? {} : { text: synthesize.text }),
        ...(synthesize?.voiceId === undefined ? {} : { voiceId: synthesize.voiceId }),
        ...(presetHints?.presetsDir === undefined ? {} : { presetsDir: presetHints.presetsDir }),
        ...(presetHints?.condsPath === undefined ? {} : { condsPath: presetHints.condsPath }),
        ...(presetHints?.defaultExaggeration === undefined
          ? {}
          : { defaultExaggeration: presetHints.defaultExaggeration }),
      };
      writeFileSync(requestPath, JSON.stringify(request), { encoding: 'utf8', mode: 0o600 });
      if (options.cancelled()) throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
      await options.progress(5);
      const completed = await runRunner(
        model.runner,
        ['--request', requestPath, '--output-dir', outputDir],
        options.cancelled,
        options.progress,
      );
      if (!completed || options.cancelled())
        throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
      if (synthesize !== undefined && options.isConsentRevoked?.() === true)
        throw new SpeechWorkerError(
          'CONSENT_DENIED',
          'Speech synthesis consent revoked at synthesis time',
        );

      let outputPath: string;
      let descriptor: SpeechWorkerDerivative['descriptor'];
      let speech: SpeechSynthesisTiming | undefined;
      if (transcribe !== undefined) {
        outputPath = join(outputDir, 'transcript.json');
        const raw = readBounded(outputPath, SPEECH_TRANSCRIPT_MAX_BYTES);
        const parsed = parseSpeechTranscript(JSON.parse(raw.toString('utf8')));
        if (
          parsed === undefined ||
          parsed.language !== transcribe.language ||
          parsed.provenance.modelId !== transcribe.modelId
        )
          throw new Error('speech runner returned an invalid transcript');
        if (sourcePath === undefined || sourceInput === undefined)
          throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Speech source is unavailable');
        const after = await hashSpeechSource(sourcePath, options.cancelled);
        if (after.sha256 !== sourceInput.sha256 || after.bytes !== sourceInput.bytes)
          throw new SpeechWorkerError(
            'SOURCE_UNAVAILABLE',
            'Speech source changed during transcription',
          );
        if (options.cancelled()) throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
        // The runner's own receipt is discarded; oversized results remain compatible but unbound.
        const receipt = {
          version: 1,
          ...sourceInput,
          jobId: options.jobId,
          ...(options.assetId === undefined ? {} : { assetId: options.assetId }),
        };
        // Explicitly whitelist the validated fields, even if the parser later retains extras.
        const canonical = {
          language: parsed.language,
          words: parsed.words,
          speakers: parsed.speakers,
          provenance: parsed.provenance,
        };
        const withReceipt = Buffer.from(JSON.stringify({ ...canonical, sourceInput: receipt }));
        const published =
          withReceipt.byteLength <= SPEECH_TRANSCRIPT_MAX_BYTES
            ? withReceipt
            : Buffer.from(JSON.stringify(canonical));
        if (published.byteLength > SPEECH_TRANSCRIPT_MAX_BYTES)
          throw new Error('speech runner output exceeds its byte limit');
        const tempPath = join(outputDir, 'transcript-published.tmp');
        writeFileSync(tempPath, published, { flag: 'wx', mode: 0o600 });
        if (options.cancelled()) throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
        renameSync(tempPath, outputPath);
        descriptor = { mimeType: 'application/json' };
      } else {
        outputPath = join(outputDir, 'voice.wav');
        const wav = readBounded(outputPath, SPEECH_WAV_MAX_BYTES);
        const durationUs = validateWav(wav);
        const timingPath = join(outputDir, 'timings.json');
        let parsedTiming = parseSpeechSynthesisTiming(
          JSON.parse(readBounded(timingPath, SPEECH_TRANSCRIPT_MAX_BYTES).toString('utf8')),
        );
        if (parsedTiming === undefined || parsedTiming.durationUs !== durationUs)
          throw new Error('speech runner returned invalid timing metadata');
        const alignmentRunner =
          synthesize !== undefined
            ? selectTranscribeRunner(options.availability, synthesize.language)
            : undefined;
        if (
          parsedTiming.timingSource === 'unavailable' &&
          alignmentRunner !== undefined &&
          synthesize !== undefined
        ) {
          parsedTiming =
            (await alignSpeech(
              options,
              alignmentRunner,
              model.modelPath,
              outputPath,
              privateDir,
              durationUs,
              synthesize.language,
            )) ?? parsedTiming;
        }
        speech = parsedTiming;
        descriptor = { mimeType: 'audio/wav', durationUs };
      }

      if (options.cancelled()) throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
      if (synthesize !== undefined && options.isConsentRevoked?.() === true) {
        throw new SpeechWorkerError(
          'CONSENT_DENIED',
          'Speech synthesis consent revoked at synthesis time',
        );
      }
      await options.progress(90);
      const { sha256, bytes } = await hashFile(
        outputPath,
        isStt ? SPEECH_TRANSCRIPT_MAX_BYTES : SPEECH_WAV_MAX_BYTES,
      );
      const ext = isStt ? 'json' : 'wav';
      const localRef = `speech-${safeId(options.jobId)}-${sha256.slice(0, 16)}`;
      let data: Uint8Array | undefined;
      if (options.returnBytes === true) {
        data = readBounded(outputPath, isStt ? SPEECH_TRANSCRIPT_MAX_BYTES : SPEECH_WAV_MAX_BYTES);
        if (data.byteLength !== bytes || createHash('sha256').update(data).digest('hex') !== sha256)
          throw new Error('speech derivative integrity check failed');
      } else {
        mkdirSync(options.derivativeDirectory, { recursive: true });
        finalPath = join(options.derivativeDirectory, `${localRef}.${ext}`);
        stagedDir = mkdtempSync(join(options.derivativeDirectory, '.joy-speech-stage-'));
        stagedPath = join(stagedDir, `derivative.${ext}`);
        copyFileSync(outputPath, stagedPath);
        const verified = await hashFile(
          stagedPath,
          isStt ? SPEECH_TRANSCRIPT_MAX_BYTES : SPEECH_WAV_MAX_BYTES,
        );
        if (verified.sha256 !== sha256 || verified.bytes !== bytes)
          throw new Error('speech derivative integrity check failed');
      }
      await options.progress(100);
      if (options.cancelled()) throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
      result = {
        kind: options.jobType,
        ...(options.assetId === undefined || sourcePath === undefined
          ? {}
          : { assetId: options.assetId }),
        sha256,
        bytes,
        localRef,
        ...(data === undefined ? {} : { data }),
        descriptor,
        ...(speech === undefined ? {} : { speech }),
      };
    } catch (error) {
      if (error instanceof SpeechWorkerError && error.code === 'CLEANUP_UNVERIFIED')
        preservePrivate = true;
      throw error;
    } finally {
      if (scratch !== undefined) {
        if (preservePrivate) await scratch.preserve();
        else {
          try {
            await settleSpeechScratch(scratch);
          } catch {
            // Cleanup uncertainty must override the job result so callers do not report success.
            // eslint-disable-next-line no-unsafe-finally
            throw new SpeechWorkerError(
              'CLEANUP_UNVERIFIED',
              'The local speech workspace could not be verified as cleaned; private work was preserved.',
            );
          }
        }
      } else if (!preservePrivate) {
        rmSync(privateDir, { recursive: true, force: true });
      }
    }
    if (options.cancelled()) throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
    if (stagedPath !== undefined && finalPath !== undefined) {
      // The same-filesystem link publishes atomically and cannot replace an existing entry.
      linkSync(stagedPath, finalPath);
    }
    // Retain staging until its identity can be safely verified during cleanup.
    return result;
  }
}

async function stageSource(options: SpeechRunnerOptions, privateDir: string): Promise<string> {
  const target = join(privateDir, 'source.wav');
  if (options.sourceFd !== undefined) {
    const { sourceFd, sourceBytes, sourceSha256 } = options;
    if (
      !Number.isSafeInteger(sourceFd) ||
      sourceFd < 0 ||
      !Number.isSafeInteger(sourceBytes) ||
      sourceBytes === undefined ||
      sourceBytes < 1 ||
      sourceBytes > 128 * 1024 * 1024 ||
      sourceSha256 === undefined ||
      !/^[a-f0-9]{64}$/u.test(sourceSha256)
    )
      throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Speech source is unavailable');
    const before = fstatSync(sourceFd, { bigint: true });
    if (!before.isFile() || before.size !== BigInt(sourceBytes))
      throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Speech source is unavailable');
    const output = openSync(target, 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(128 * 1024);
      let count = 0;
      while (count < sourceBytes) {
        if (options.cancelled()) throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
        const read = readSync(
          sourceFd,
          buffer,
          0,
          Math.min(buffer.length, sourceBytes - count),
          count,
        );
        if (read < 1) throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Speech source changed');
        hash.update(buffer.subarray(0, read));
        let written = 0;
        while (written < read) {
          const amount = writeSync(output, buffer, written, read - written);
          if (amount < 1)
            throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Speech source could not be staged');
          written += amount;
        }
        count += read;
      }
      const after = fstatSync(sourceFd, { bigint: true });
      if (
        hash.digest('hex') !== sourceSha256 ||
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs
      )
        throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Speech source changed');
    } finally {
      closeSync(output);
    }
    const verified = await hashFile(target, sourceBytes);
    if (verified.bytes !== sourceBytes || verified.sha256 !== sourceSha256)
      throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Speech source changed');
    return target;
  }
  if (
    options.sourcePath !== undefined &&
    isAbsolute(options.sourcePath) &&
    existsSync(options.sourcePath)
  ) {
    copyFileSync(options.sourcePath, target);
    return target;
  }
  if (options.assetId === undefined || options.downloadJobAsset === undefined)
    throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Speech source is unavailable');
  await options.downloadJobAsset(options.jobId, options.leaseToken, target);
  if (!existsSync(target) || statSync(target).size === 0)
    throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Speech source is unavailable');
  return target;
}

async function alignSpeech(
  options: SpeechRunnerOptions,
  stt: SpeechModelRunner,
  fallbackModelPath: string,
  wavPath: string,
  privateDir: string,
  durationUs: number,
  language: 'fa-IR' | 'en-US',
): Promise<SpeechSynthesisTiming | undefined> {
  const outputDir = join(privateDir, 'alignment');
  mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const requestPath = join(privateDir, 'alignment.json');
  writeFileSync(
    requestPath,
    JSON.stringify({
      protocol: 'joy.speech.v1',
      type: 'speech.transcribe',
      language,
      modelId: 'faster-whisper-large-v3-turbo',
      modelPath: stt.modelPath || fallbackModelPath,
      sourcePath: wavPath,
      ...(stt.ffmpegPath === undefined ? {} : { ffmpegPath: stt.ffmpegPath }),
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  try {
    const completed = await runRunner(
      stt.runner,
      ['--request', requestPath, '--output-dir', outputDir],
      options.cancelled,
      options.progress,
    );
    if (!completed || options.cancelled())
      throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
    const transcript = parseSpeechTranscript(
      JSON.parse(
        readBounded(join(outputDir, 'transcript.json'), SPEECH_TRANSCRIPT_MAX_BYTES).toString(
          'utf8',
        ),
      ),
    );
    if (
      transcript === undefined ||
      transcript.language !== language ||
      transcript.words.some((word) => word.endUs > durationUs)
    )
      return undefined;
    return parseSpeechSynthesisTiming({
      durationUs,
      timingSource: 'aligned',
      words: transcript.words,
    });
  } catch (error) {
    if (
      options.cancelled() ||
      (error instanceof SpeechWorkerError && error.code === 'CLEANUP_UNVERIFIED')
    )
      throw error;
    return undefined;
  }
}

async function runRunner(
  runner: SpeechRunner,
  args: readonly string[],
  cancelled: () => boolean,
  progress: (progress: number) => Promise<void>,
): Promise<boolean> {
  if (process.platform === 'win32' || process.platform === 'linux') {
    const progressTasks: Promise<void>[] = [];
    let lastProgress = 0;
    try {
      const runOwned =
        process.platform === 'win32' ? runWindowsOwnedSpeechProcess : runLinuxOwnedSpeechProcess;
      const result = await runOwned({
        python: runner.supervisorPython ?? runner.command,
        command: runner.command,
        args: [...runner.prefixArgs, ...args],
        cancelled,
        progress: (line) => {
          try {
            const item: unknown = JSON.parse(line);
            if (
              isRecord(item) &&
              item.type === 'progress' &&
              typeof item.percent === 'number' &&
              Number.isFinite(item.percent)
            ) {
              const value = Math.max(5, Math.min(85, Math.round(item.percent * 0.8 + 5)));
              if (value > lastProgress && progressTasks.length < 100) {
                lastProgress = value;
                progressTasks.push(progress(value));
              }
            }
          } catch {
            /* Ignore non-progress output. */
          }
        },
      });
      await Promise.all(progressTasks);
      if (result.outcome === 'cancelled') return false;
      if (result.outcome !== 'completed')
        throw new Error('speech runner failed or left child processes');
      return true;
    } catch (error) {
      if (error instanceof SpeechOwnershipUnverified)
        throw new SpeechWorkerError(
          'CLEANUP_UNVERIFIED',
          'The local speech process did not confirm termination; private work was preserved.',
        );
      throw error;
    }
  }
  const child = spawn(runner.command, [...runner.prefixArgs, ...args], {
    shell: false,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderrBytes = 0;
  let stdoutBuffer = '';
  let lastProgress = 0;
  const progressTasks: Promise<void>[] = [];
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdoutBuffer = (stdoutBuffer + chunk).slice(-8_192);
    const lines = stdoutBuffer.split(/\r?\n/u);
    stdoutBuffer = lines.pop() ?? '';
    for (const line of lines.slice(-20)) {
      if (line.length > 512) continue;
      try {
        const item: unknown = JSON.parse(line);
        if (
          isRecord(item) &&
          item.type === 'progress' &&
          typeof item.percent === 'number' &&
          Number.isFinite(item.percent)
        ) {
          const value = Math.max(5, Math.min(85, Math.round(item.percent * 0.8 + 5)));
          if (value > lastProgress && progressTasks.length < 100) {
            lastProgress = value;
            progressTasks.push(progress(value));
          }
        }
      } catch {
        /* Non-progress runner output is ignored and never logged. */
      }
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBytes = Math.min(2_000, stderrBytes + chunk.length);
  });
  let finished = false;
  let runnerError: Error | undefined;
  // A signal-terminated child has a null exitCode; observe completion events instead.
  // Capture spawn failures immediately so the polling loop never leaves a rejected promise unhandled.
  const completed = new Promise<number | null>((resolveExit) => {
    child.once('error', (error) => {
      runnerError = error;
      finished = true;
      resolveExit(null);
    });
    child.once('close', (code) => {
      finished = true;
      resolveExit(code);
    });
  });
  const cancelRunner = async (): Promise<false> => {
    if (finished) return false;
    killProcessTree(child);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = await Promise.race([
      completed.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 2000);
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (!stopped) {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      throw new SpeechWorkerError(
        'CLEANUP_UNVERIFIED',
        'The local speech process did not confirm termination; private work was preserved.',
      );
    }
    return false;
  };
  try {
    while (!finished) {
      if (cancelled()) return await cancelRunner();
      await sleep(50);
    }
    const code = await completed;
    if (runnerError !== undefined) throw runnerError;
    await Promise.all(progressTasks);
    if (code !== 0)
      throw new Error(
        `speech runner failed (${String(code)})${stderrBytes ? ' with stderr output' : ''}`,
      );
    return true;
  } catch (error) {
    if (error instanceof SpeechWorkerError && error.code === 'CLEANUP_UNVERIFIED') throw error;
    if (cancelled()) return await cancelRunner();
    throw error;
  }
}

export function readSpeechDerivative(
  directory: string,
  receipt: SpeechWorkerDerivative,
): Uint8Array {
  if (!/^speech-[A-Za-z0-9._-]{1,90}-[a-f0-9]{16}$/u.test(receipt.localRef))
    throw new Error('speech derivative reference is invalid');
  const isStt = receipt.kind === 'speech.transcribe';
  const bytes = readBounded(
    join(directory, `${receipt.localRef}.${isStt ? 'json' : 'wav'}`),
    isStt ? SPEECH_TRANSCRIPT_MAX_BYTES : SPEECH_WAV_MAX_BYTES,
  );
  if (
    bytes.length !== receipt.bytes ||
    createHash('sha256').update(bytes).digest('hex') !== receipt.sha256
  )
    throw new Error('retained speech derivative integrity check failed');
  return bytes;
}

function readBounded(path: string, maxBytes: number): Buffer {
  if (!existsSync(path)) throw new Error('speech runner did not produce the expected output');
  const size = statSync(path).size;
  if (size < 1 || size > maxBytes) throw new Error('speech runner output exceeds its byte limit');
  return readFileSync(path);
}

/** Hash the entire staged original; local Desktop sources may be up to 5 GiB. */
async function hashSpeechSource(
  path: string,
  cancelled: () => boolean,
): Promise<{ sha256: string; bytes: number }> {
  try {
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of createReadStream(path)) {
      if (cancelled()) throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
      const data = chunk as Buffer;
      bytes += data.length;
      if (!Number.isSafeInteger(bytes)) throw new Error('source too large');
      hash.update(data);
    }
    if (cancelled()) throw new SpeechWorkerError('CANCELED', 'Speech job canceled');
    if (bytes === 0) throw new Error('empty source');
    return { sha256: hash.digest('hex'), bytes };
  } catch (error) {
    if (error instanceof SpeechWorkerError && error.code === 'CANCELED') throw error;
    throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Speech source is unavailable or changed');
  }
}

async function hashFile(
  path: string,
  maxBytes: number,
): Promise<{ sha256: string; bytes: number }> {
  const size = statSync(path).size;
  if (size < 1 || size > maxBytes) throw new Error('speech derivative exceeds its byte limit');
  const bytes = readFileSync(path);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

export function validateWav(bytes: Buffer): number {
  return inspectWavPcmFraming(bytes).durationUs;
}

function safeId(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/gu, '-').slice(0, 72) || 'job';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
