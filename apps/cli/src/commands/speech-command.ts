import { createHash, randomUUID } from 'node:crypto';
import { fstatSync, mkdtempSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { createVoiceConsentManager, requireVoiceConsent } from '@joy-media/provider-sdk';
import {
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  readSavedProjectHead,
  StaleProjectHeadError,
} from '@joy-media/project-persistence/desktop';
import {
  commitSynthesizedSpeechToProject,
  inspectWavPcmFraming,
  normalizeSpeechInputText,
  parseSpeechTranscribeV1,
  parseSpeechSynthesizeV1,
  parseSpeechTranscript,
  runConfiguredSpeechTts,
  runSpeechJob,
  selectTranscribeRunner,
  speechAvailabilityFromEnvironment,
  SPEECH_TEXT_MAX_BYTES,
  SPEECH_WAV_MAX_BYTES,
  SpeechWorkerError,
  validateConfiguredSpeechEndpoint,
  type SpeechConsentRequest,
  type SpeechAvailability,
} from '@joy-media/worker/speech-dispatch';
import {
  discoverSpeechPresetsV1,
  speechPresetsSummaryLines,
  speechStatusFromEnvironment,
  speechStatusSummaryLines,
} from '@joy-media/worker/speech-status';
import type { CliFlags } from '../cli.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import { logError, logLine, printJson } from '../utils/logger.js';
import {
  hasUnsupportedSpeechPresetsFlags,
  hasUnsupportedSpeechStatusFlags,
} from './speech-status-command.js';
import {
  createSpeechWorkspace,
  readSpeechTextFile,
  retainSpeechSource,
  type HeldSpeechSource,
  SpeechFileError,
} from './speech-files.js';
import {
  buildEvaluationReferenceWav,
  buildSpeechCaptionDocument,
  buildUnavailableRuntimeDiagnostic,
  commitSpeechCaptionTrack,
  computeModelDirectoryDigest,
  evaluateTranscriptionAgainstReference,
  getSpeechEvaluationFixture,
  getSpeechEvaluationThresholds,
  hasStoredOperationReceipt,
  loadEvaluationInputFile,
  readBoundedRegularFile,
  transcribeWithConfiguredApi,
  type SpeechEvaluationReport,
} from './speech-evaluation.js';
import { bindSpeechSource, SpeechSourceError } from './speech-source.js';
import { runWithSpeechSourceGuards } from './speech-source-guard.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const CHATTERBOX_PRESET_VOICE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const DEFAULT_DEADLINE_MS = 300_000;
let activeCancellation:
  { cancel: (signal: NodeJS.Signals) => void; requested: boolean } | undefined;

/** Gives the process entry point time to cancel the owned runner and clean its private files. */
export function signalSpeechCommand(signal: NodeJS.Signals): boolean {
  if (activeCancellation === undefined || activeCancellation.requested) return false;
  activeCancellation.requested = true;
  activeCancellation.cancel(signal);
  return true;
}
const DISPATCH_FLAGS = new Set([
  'json',
  'machine',
  'project',
  'asset',
  'sqlitePath',
  'expectedRevision',
  'output',
  'language',
  'speechModel',
  'textFile',
  'consent',
  'libraryReference',
  'purpose',
  'start',
  'end',
  'baseUrl',
  'apiKey',
  'name',
  'bundle',
  'input',
  'report',
  'track',
  'clip',
  'idempotencyKey',
]);

class SpeechCommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
    this.name = 'SpeechCommandError';
  }
}

export interface SpeechCommandServices {
  /** Trusted in-process injection for protocol fixtures; never accepted through command flags. */
  readonly availability?: (env: NodeJS.ProcessEnv) => SpeechAvailability;
  readonly fetchImpl?: typeof fetch;
}

function usage(message: string): never {
  throw new SpeechCommandError('USAGE', message, 2);
}

function isExecutableFilePath(candidate: string): boolean {
  if (!isAbsolute(candidate)) return false;
  const stat = statSync(candidate, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) return false;
  return process.platform === 'win32' || (stat.mode & 0o111) !== 0;
}

function resolveLinuxSpeechPython(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (process.platform !== 'linux') return undefined;
  const candidates: string[] = [];
  for (const value of [
    env.JOY_MEDIA_SPEECH_SUPERVISOR_PYTHON?.trim(),
    env.JOY_MEDIA_TEST_PYTHON?.trim(),
    '/usr/bin/python3',
    '/usr/local/bin/python3',
    '/bin/python3',
  ]) {
    if (value) candidates.push(value);
  }
  const pathEnv = env.PATH;
  if (typeof pathEnv === 'string' && pathEnv.trim().length > 0) {
    for (const dir of pathEnv.split(delimiter)) {
      const trimmed = dir.trim();
      if (trimmed.length > 0 && isAbsolute(trimmed)) {
        candidates.push(join(trimmed, 'python3'));
      }
    }
  }
  return candidates.find((candidate) => isExecutableFilePath(candidate));
}

/** Direct local inference produces a new file and never edits the saved project. */
export async function handleSpeechCommand(
  args: readonly string[],
  flags: CliFlags,
  services: SpeechCommandServices = {},
): Promise<number> {
  const action = args[0];
  if (action === 'status') {
    if (args.length !== 1 || hasUnsupportedSpeechStatusFlags(flags)) {
      if (flags.json)
        printJson({
          schemaVersion: 1,
          kind: 'speech-capability-status-error',
          error: { code: 'USAGE', message: 'Invalid local speech status invocation.' },
        });
      else logError('Use speech status [--json|--format=json|--format=ndjson].');
      return 2;
    }
    const status = await speechStatusFromEnvironment(process.env);
    if (flags.json) printJson(status);
    else for (const line of speechStatusSummaryLines(status)) logLine(line);
    return 0;
  }

  if (action === 'presets') {
    const presetLanguage =
      flags.language === 'en-US' || flags.language === 'fa-IR' ? flags.language : undefined;
    if (
      args.length !== 1 ||
      hasUnsupportedSpeechPresetsFlags(flags) ||
      (flags.language !== undefined && presetLanguage === undefined)
    ) {
      if (flags.json)
        printJson({
          schemaVersion: 1,
          kind: 'speech-presets-list-error',
          error: {
            code: 'USAGE',
            message: 'Invalid local speech presets invocation.',
          },
        });
      else
        logError(
          'Use speech presets [--language en-US|fa-IR] [--json|--format=json|--format=ndjson].',
        );
      return 2;
    }
    const presets = discoverSpeechPresetsV1(
      process.env,
      presetLanguage === undefined ? undefined : { language: presetLanguage },
    );
    if (flags.json) printJson(presets);
    else for (const line of speechPresetsSummaryLines(presets)) logLine(line);
    return 0;
  }

  let workspace: ReturnType<typeof createSpeechWorkspace> | undefined;
  let heldSource: HeldSpeechSource | undefined;
  const controller = new AbortController();
  const parentSignal = flags.machine?.signal;
  const interrupt = () =>
    controller.abort(
      new SpeechCommandError('CANCELED', 'Speech was canceled before publication.', 130),
    );
  const terminate = () =>
    controller.abort(
      new SpeechCommandError('CANCELED', 'Speech was canceled before publication.', 143),
    );
  const parentAbort = () => controller.abort(parentSignal?.reason);
  const cancellation = {
    cancel: (signal: NodeJS.Signals) => (signal === 'SIGTERM' ? terminate() : interrupt()),
    requested: false,
  };
  if (parentSignal === undefined) activeCancellation = cancellation;
  if (parentSignal !== undefined) {
    parentSignal.addEventListener('abort', parentAbort, { once: true });
    if (parentSignal.aborted) parentAbort();
  } else {
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
  }
  const deadline = setTimeout(
    () =>
      controller.abort(
        new SpeechCommandError('REQUEST_TIMEOUT', 'Local speech exceeded its five-minute limit.'),
      ),
    DEFAULT_DEADLINE_MS,
  );
  const signal = controller.signal;
  try {
    if (!['win32', 'linux'].includes(process.platform))
      throw new SpeechCommandError(
        'SETUP_REQUIRED',
        'Local speech dispatch is supported on Windows and Linux.',
      );
    const isSupportedAction =
      action === 'transcribe' ||
      action === 'synthesize' ||
      action === 'captions' ||
      action === 'evaluate';
    if (
      args.length !== 1 ||
      !isSupportedAction ||
      Object.entries(flags).some(
        ([key, value]) =>
          !DISPATCH_FLAGS.has(key) &&
          !(key === 'timeoutMs' && flags.machine !== undefined) &&
          value !== undefined &&
          value !== false,
      ) ||
      (flags.language !== 'en-US' && flags.language !== 'fa-IR') ||
      (flags.project !== undefined && !ID.test(flags.project)) ||
      (flags.asset !== undefined && !ID.test(flags.asset)) ||
      (flags.asset !== undefined && flags.project === undefined) ||
      (flags.expectedRevision !== undefined && flags.project === undefined)
    )
      usage(
        'Use speech <transcribe|synthesize|captions|evaluate> with a valid --language (en-US|fa-IR).',
      );
    signal.throwIfAborted();

    if (action === 'evaluate') {
      return await handleSpeechEvaluate(flags, services, signal, (ws) => {
        workspace = ws;
      });
    }

    if (action === 'captions') {
      return await handleSpeechCaptions(
        flags,
        services,
        signal,
        (ws) => {
          workspace = ws;
        },
        (held) => {
          heldSource = held;
        },
      );
    }

    if (typeof flags.output !== 'string' || flags.output.trim().length === 0)
      usage('Use speech transcribe or synthesize with a language and a new output file.');

    const hasConfiguredApi = typeof flags.baseUrl === 'string' && flags.baseUrl.trim().length > 0;
    const synthesis = action === 'synthesize';
    if (
      flags.libraryReference === true &&
      (!synthesis || flags.project === undefined || flags.asset === undefined)
    )
      usage('--library-reference requires synthesis with an explicit project and audio asset.');
    if (
      !hasConfiguredApi &&
      (flags.apiKey !== undefined ||
        flags.input !== undefined ||
        flags.track !== undefined ||
        flags.clip !== undefined ||
        flags.idempotencyKey !== undefined)
    )
      usage('Unsupported option for local speech dispatch.');

    const modelId =
      flags.speechModel ??
      (synthesis
        ? hasConfiguredApi
          ? flags.language === 'fa-IR'
            ? 'custom-persian-tts'
            : 'tts-1'
          : flags.language === 'fa-IR'
            ? 'chatterbox-fa'
            : 'kokoro-82m'
        : hasConfiguredApi
          ? 'whisper-1'
          : 'faster-whisper-large-v3-turbo');

    let consent: SpeechConsentRequest | undefined;
    let localPresetVoiceId: string | undefined;
    if (synthesis) {
      const purpose = flags.purpose ?? 'general';
      if (flags.consent !== true || (purpose !== 'general' && purpose !== 'personal-noncommercial'))
        throw new SpeechCommandError(
          'CONSENT_DENIED',
          'Acknowledge the generation and reference rights with --consent.',
        );
      consent = { acknowledged: true, purpose };
      if (flags.start !== undefined || flags.end !== undefined || flags.textFile === undefined)
        usage('Synthesis requires --text-file and does not accept a source time range.');
      if (modelId === 'kokoro-82m' && flags.asset !== undefined)
        usage('Kokoro uses its built-in voice and does not accept a reference asset.');
      if (!hasConfiguredApi && flags.name !== undefined) {
        if (modelId === 'kokoro-82m')
          usage('Kokoro uses its built-in voice and does not accept a preset voice --name.');
        if (flags.asset !== undefined)
          usage('Local synthesis cannot combine a reference --asset with a preset voice --name.');
        if (
          (modelId !== 'chatterbox-fa' && modelId !== 'chatterbox-en') ||
          !CHATTERBOX_PRESET_VOICE_ID.test(flags.name)
        ) {
          usage(
            'Local Chatterbox preset --name must be a lowercase slug matching ^[a-z0-9][a-z0-9-]{0,63}$.',
          );
        }
        localPresetVoiceId = flags.name;
      }
      if (
        modelId === 'chatterbox-fa' &&
        !hasConfiguredApi &&
        flags.asset === undefined &&
        localPresetVoiceId === undefined
      )
        throw new SpeechCommandError(
          'SOURCE_UNAVAILABLE',
          'Persian synthesis requires an eligible project reference asset or a valid local preset --name.',
        );
    } else {
      if (
        flags.project === undefined ||
        flags.asset === undefined ||
        flags.textFile !== undefined ||
        flags.purpose !== undefined ||
        (flags.start === undefined) !== (flags.end === undefined)
      )
        usage(
          'Transcription requires --project and --asset; provide both --start and --end for a range.',
        );
      if (!hasConfiguredApi && flags.consent === true)
        usage(
          'Transcription requires --project and --asset; provide both --start and --end for a range.',
        );
      if (hasConfiguredApi && flags.consent !== true)
        throw new SpeechCommandError(
          'CONSENT_DENIED',
          'Acknowledge audio transfer with --consent before calling a configured speech API.',
        );
    }

    const speechText = synthesis
      ? readSpeechTextFile(flags.textFile!, SPEECH_TEXT_MAX_BYTES)
      : undefined;
    if (synthesis && speechText!.trim().length === 0) usage('Speech text must not be blank.');

    if (hasConfiguredApi) {
      const database = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
      if (synthesis) {
        if (
          flags.asset !== undefined ||
          flags.libraryReference === true ||
          flags.clip !== undefined ||
          flags.bundle !== undefined ||
          flags.input !== undefined ||
          flags.report !== undefined
        ) {
          usage('Configured API synthesis does not support reference cloning or input/clip flags.');
        }
        if (
          flags.project === undefined &&
          (flags.track !== undefined ||
            flags.expectedRevision !== undefined ||
            flags.idempotencyKey !== undefined)
        ) {
          usage('Project placement flags require --project in configured API synthesis mode.');
        }
        if (flags.project !== undefined) {
          const preHead = readSavedProjectHead(database, flags.project);
          if (preHead === undefined) {
            throw new SpeechSourceError('SOURCE_UNAVAILABLE', 'The saved project is unavailable.');
          }
          const isReplayCandidate =
            flags.idempotencyKey !== undefined &&
            hasStoredOperationReceipt(database, flags.project, flags.idempotencyKey);
          if (
            !isReplayCandidate &&
            flags.expectedRevision !== undefined &&
            preHead.revision !== flags.expectedRevision
          ) {
            throw new StaleProjectHeadError(preHead.revision);
          }
        }
        const normalized = normalizeSpeechInputText(speechText!);
        const endpoint = validateConfiguredSpeechEndpoint(flags.baseUrl!, '/audio/speech');
        workspace = createSpeechWorkspace(flags.output, resolveLinuxSpeechPython());
        const voiceId =
          flags.name?.trim() || (flags.language === 'fa-IR' ? 'fa_expressive' : 'alloy');
        const configuredResult = await runConfiguredSpeechTts({
          text: speechText!,
          language: flags.language,
          endpointUrl: flags.baseUrl!,
          ...(flags.apiKey === undefined ? {} : { apiKey: flags.apiKey }),
          modelId,
          voiceId,
          purpose: consent!.purpose,
          transferConsent: {
            acknowledged: true,
            endpointOrigin: endpoint.origin,
            textSha256: normalized.sha256,
            purpose: consent!.purpose,
          },
          cancelled: () => signal.aborted,
          ...(services.fetchImpl === undefined ? {} : { fetchImpl: services.fetchImpl }),
        });
        signal.throwIfAborted();
        workspace.publish(configuredResult.wavBytes, configuredResult.sha256, signal);
        const placement =
          flags.project === undefined
            ? undefined
            : commitSynthesizedSpeechToProject({
                databasePath: database,
                projectId: flags.project,
                wavBytes: configuredResult.wavBytes,
                language: flags.language,
                modelId: configuredResult.modelId,
                voiceId: configuredResult.voiceId,
                executionMode: 'configured-api',
                endpointOrigin: configuredResult.endpointOrigin,
                text: speechText!,
                textSha256: normalized.sha256,
                ...(flags.expectedRevision === undefined
                  ? {}
                  : { expectedRevision: flags.expectedRevision }),
                ...(flags.track === undefined ? {} : { targetTrackId: flags.track }),
                ...(flags.idempotencyKey === undefined ? {} : { requestKey: flags.idempotencyKey }),
              });
        const out = {
          schemaVersion: 1,
          kind: 'speech-job-result',
          operation: 'synthesize',
          route: 'configured-api',
          endpointOrigin: configuredResult.endpointOrigin,
          modelId: configuredResult.modelId,
          voiceId: configuredResult.voiceId,
          language: configuredResult.language,
          output: workspace.output,
          sha256: configuredResult.sha256,
          bytes: configuredResult.bytes,
          zwnjCount: configuredResult.zwnjCount,
          descriptor: { mimeType: 'audio/wav', durationUs: configuredResult.durationUs },
          ...(placement === undefined ? {} : { placement }),
        };
        if (flags.json) printJson(out);
        else logLine('Saved configured speech output: ' + workspace.output);
        return 0;
      }

      const binding = bindSpeechSource(
        database,
        flags.project!,
        flags.asset!,
        false,
        flags.expectedRevision,
        { allowUnplacedReference: false },
      );
      workspace = createSpeechWorkspace(flags.output, resolveLinuxSpeechPython());
      heldSource = await retainSpeechSource(binding.source, workspace.directory, signal);
      const audioBytes = await runWithSpeechSourceGuards(binding, async () =>
        readHeldSourceWavBytes(heldSource!.fd, binding.source.bytes),
      );
      const sttResult = await transcribeWithConfiguredApi({
        audioWavBytes: audioBytes,
        language: flags.language,
        endpointUrl: flags.baseUrl!,
        modelId,
        ...(flags.apiKey === undefined ? {} : { apiKey: flags.apiKey }),
        consent: flags.consent === true,
        ...(services.fetchImpl === undefined ? {} : { fetchImpl: services.fetchImpl }),
        signal,
      });
      signal.throwIfAborted();
      workspace.publish(sttResult.rawTranscriptBytes, sttResult.rawTranscriptSha256, signal, () => {
        binding.revalidate();
      });
      const out = {
        schemaVersion: 1,
        kind: 'speech-job-result',
        operation: 'transcribe',
        route: 'configured-api',
        endpointOrigin: sttResult.endpointOrigin,
        modelId,
        language: flags.language,
        projectId: binding.projectId,
        baseRevision: binding.baseRevision,
        source: {
          assetId: binding.assetId,
          sha256: binding.source.sha256,
          bytes: binding.source.bytes,
        },
        output: workspace.output,
        sha256: sttResult.rawTranscriptSha256,
        bytes: sttResult.rawTranscriptBytes.byteLength,
        descriptor: { mimeType: 'application/json' },
        transcript: sttResult.transcript,
      };
      if (flags.json) printJson(out);
      else logLine('Saved configured transcript output: ' + workspace.output);
      return 0;
    }

    const payload = synthesis
      ? parseSpeechSynthesizeV1({
          schemaVersion: 1,
          language: flags.language,
          modelId,
          text: speechText,
          purpose: consent!.purpose,
          ...(localPresetVoiceId === undefined ? {} : { voiceId: localPresetVoiceId }),
        })
      : parseSpeechTranscribeV1({
          schemaVersion: 1,
          language: flags.language,
          modelId,
          ...(flags.start === undefined
            ? {}
            : {
                range: {
                  startUs: Math.round(flags.start * 1_000_000),
                  endUs: Math.round(flags.end! * 1_000_000),
                },
              }),
        });
    if (payload === undefined)
      usage('The speech model, language, text or source range is invalid.');
    signal.throwIfAborted();
    const availability = (services.availability ?? speechAvailabilityFromEnvironment)(process.env);
    const ready =
      payload.modelId === 'faster-whisper-large-v3-turbo'
        ? selectTranscribeRunner(availability, payload.language)
        : availability.synthesis[payload.modelId];
    if (ready === undefined) {
      throw new SpeechCommandError(
        'SETUP_REQUIRED',
        'This speech model is not configured locally. Run speech status and complete local setup explicitly.',
      );
    }
    signal.throwIfAborted();

    const database = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
    const binding =
      flags.asset === undefined
        ? undefined
        : bindSpeechSource(
            database,
            flags.project!,
            flags.asset,
            synthesis,
            flags.expectedRevision,
            { allowUnplacedReference: flags.libraryReference === true },
          );
    let projectInfo: { projectId: string; baseRevision: string } | undefined;
    if (binding !== undefined)
      projectInfo = {
        projectId: binding.projectId,
        baseRevision: binding.baseRevision,
      };
    else if (flags.project !== undefined) {
      const head = readSavedProjectHead(database, flags.project);
      if (head === undefined)
        throw new SpeechSourceError('SOURCE_UNAVAILABLE', 'The saved project is unavailable.');
      if (flags.expectedRevision !== undefined && head.revision !== flags.expectedRevision)
        throw new SpeechSourceError('STALE_REVISION', 'The saved project changed.', head.revision);
      projectInfo = { projectId: flags.project, baseRevision: head.revision };
    }

    workspace = createSpeechWorkspace(
      flags.output,
      ready.runner.supervisorPython ?? ready.runner.command,
    );
    if (binding !== undefined)
      heldSource = await retainSpeechSource(binding.source, workspace.directory, signal);
    let jobPayload: unknown = payload;
    let cloningConsent:
      | {
          readonly acknowledged: true;
          readonly speakerId: string;
          readonly referenceSha256: string;
          readonly scope: 'single-synthesis';
        }
      | undefined;
    if (synthesis && binding !== undefined) {
      const manager = createVoiceConsentManager();
      const userId = 'cli-local';
      const voice = await manager.enrollVoice({
        displayName: 'Local speech reference',
        ownerUserId: userId,
        allowedPurposes: [consent!.purpose],
        allowedUsersOrTeams: [userId],
        consentGrantedBy: userId,
      });
      requireVoiceConsent(manager, voice.id, { purpose: consent!.purpose, userId });
      jobPayload = { ...payload, voiceId: voice.id };
      cloningConsent = {
        acknowledged: true,
        speakerId: voice.id,
        referenceSha256: binding.source.sha256,
        scope: 'single-synthesis',
      };
    }
    signal.throwIfAborted();
    const derivativeDirectory = join(workspace.directory, 'derivatives');
    const receipt = await runWithSpeechSourceGuards(binding, () =>
      runSpeechJob({
        jobId: randomUUID(),
        jobType: synthesis ? 'speech.synthesize' : 'speech.transcribe',
        payload: jobPayload,
        availability,
        derivativeDirectory,
        returnBytes: true,
        ...(binding === undefined ? {} : { assetId: binding.assetId }),
        ...(heldSource !== undefined && binding !== undefined
          ? {
              sourceFd: heldSource.fd,
              sourceBytes: binding.source.bytes,
              sourceSha256: binding.source.sha256,
            }
          : {}),
        ...(consent === undefined ? {} : { consent }),
        ...(cloningConsent === undefined ? {} : { cloningConsent }),
        cancelled: () => signal.aborted,
        progress: async () => undefined,
      }),
    );
    signal.throwIfAborted();
    const bytes = receipt.data;
    if (bytes === undefined) throw new SpeechFileError('INVALID_OUTPUT');
    // Recheck at the link boundary; source and destination are not one filesystem transaction.
    workspace.publish(bytes, receipt.sha256, signal, () => {
      binding?.revalidate();
      if (projectInfo !== undefined && binding === undefined) {
        const latest = readSavedProjectHead(database, projectInfo.projectId);
        if (latest?.revision !== projectInfo.baseRevision)
          throw new SpeechSourceError(
            'STALE_REVISION',
            'The saved project changed.',
            latest?.revision,
          );
      }
    });
    const result = {
      schemaVersion: 1,
      kind: 'speech-job-result',
      operation: action,
      route: 'local-process',
      modelId: payload.modelId,
      ...(localPresetVoiceId === undefined ? {} : { voiceId: localPresetVoiceId }),
      language: payload.language,
      ...projectInfo,
      ...(binding === undefined
        ? {}
        : {
            source: {
              assetId: binding.assetId,
              sha256: binding.source.sha256,
              bytes: binding.source.bytes,
            },
          }),
      output: workspace.output,
      sha256: receipt.sha256,
      bytes: receipt.bytes,
      descriptor: receipt.descriptor,
      ...(receipt.speech === undefined ? {} : { speech: receipt.speech }),
    };
    if (flags.json) printJson(result);
    else logLine('Saved local speech output: ' + workspace.output);
    return 0;
  } catch (error) {
    if (error instanceof StaleProjectHeadError && flags.json) {
      printJson({
        schemaVersion: 1,
        kind: 'speech-job-error',
        error: {
          code: error.code,
          message: error.message,
          currentRevision: error.currentRevision,
        },
      });
      return 1;
    }
    if (error instanceof SpeechWorkerError && error.code === 'CLEANUP_UNVERIFIED')
      workspace?.preserve();
    const problem =
      (error instanceof SpeechFileError && error.code === 'OUTPUT_UNVERIFIED') ||
      (error instanceof SpeechWorkerError && error.code === 'CLEANUP_UNVERIFIED')
        ? error
        : signal.aborted
          ? signal.reason instanceof SpeechCommandError
            ? signal.reason
            : new SpeechCommandError('CANCELED', 'Speech was canceled before publication.', 130)
          : error instanceof SpeechCommandError ||
              error instanceof SpeechSourceError ||
              error instanceof SpeechFileError ||
              error instanceof SpeechWorkerError ||
              error instanceof ProjectHeadRequestConflictError ||
              error instanceof ProjectHeadRequestRetiredError
            ? error
            : new SpeechCommandError(
                'SPEECH_FAILED',
                'Local speech could not finish. Inspect local setup and the selected source.',
              );
    const detail = {
      code: problem.code,
      message: problem.message,
      ...(problem instanceof SpeechSourceError && problem.currentRevision !== undefined
        ? { currentRevision: problem.currentRevision }
        : {}),
    };
    if (flags.json) printJson({ schemaVersion: 1, kind: 'speech-job-error', error: detail });
    else logError(detail.message);
    return problem instanceof SpeechCommandError ? problem.exitCode : 1;
  } finally {
    if (activeCancellation === cancellation) activeCancellation = undefined;
    clearTimeout(deadline);
    parentSignal?.removeEventListener('abort', parentAbort);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    await heldSource?.close().catch(() => undefined);
    try {
      workspace?.dispose();
    } catch {
      /* A committed output is independent of private cleanup. */
    }
  }
}

async function handleSpeechCaptions(
  flags: CliFlags,
  services: SpeechCommandServices,
  signal: AbortSignal,
  setWorkspace: (workspace: ReturnType<typeof createSpeechWorkspace>) => void,
  setHeldSource: (held: HeldSpeechSource) => void,
): Promise<number> {
  if (flags.project === undefined || !ID.test(flags.project)) {
    usage('speech captions requires --project <id> and --language <en-US|fa-IR>.');
  }
  const language = flags.language as 'en-US' | 'fa-IR';
  const database = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
  const hasConfiguredApi = typeof flags.baseUrl === 'string' && flags.baseUrl.trim().length > 0;
  const inputFile =
    typeof flags.bundle === 'string' && flags.bundle.trim().length > 0
      ? flags.bundle
      : typeof flags.input === 'string' && flags.input.trim().length > 0
        ? flags.input
        : undefined;

  let transcript;
  let providerId = 'joy-local-speech';
  let modelId =
    flags.speechModel ?? (hasConfiguredApi ? 'whisper-1' : 'faster-whisper-large-v3-turbo');

  if (inputFile !== undefined) {
    const rawBytes = readBoundedRegularFile(inputFile, 8 * 1024 * 1024, 'Transcript input file');
    let raw: unknown;
    try {
      raw = JSON.parse(rawBytes.toString('utf8')) as unknown;
    } catch {
      throw new SpeechCommandError(
        'INVALID_OUTPUT',
        'Transcript input file must be valid UTF-8 JSON.',
      );
    }
    const parsed = parseSpeechTranscript(raw);
    if (parsed === undefined || parsed.language !== language) {
      throw new SpeechCommandError(
        'INVALID_OUTPUT',
        `Transcript input file does not match valid SpeechTranscript schema for ${language}.`,
      );
    }
    transcript = parsed;
    providerId = 'transcript-file';
    modelId = parsed.provenance.modelId;
  } else {
    if (flags.asset === undefined) {
      usage('speech captions requires --input <transcript.json> or --project <id> --asset <id>.');
    }
    const hasPotentialReplay =
      flags.idempotencyKey !== undefined &&
      hasStoredOperationReceipt(database, flags.project, flags.idempotencyKey);
    const binding = bindSpeechSource(
      database,
      flags.project,
      flags.asset,
      false,
      hasPotentialReplay ? undefined : flags.expectedRevision,
      { allowUnplacedReference: false },
    );
    if (hasConfiguredApi) {
      if (flags.consent !== true) {
        throw new SpeechCommandError(
          'CONSENT_DENIED',
          'Acknowledge audio transfer with --consent before calling a configured speech API.',
        );
      }
      const ws = createSpeechWorkspace(
        join(dirname(resolve(database)), `.joy-speech-captions-${randomUUID()}.json`),
        resolveLinuxSpeechPython(),
      );
      setWorkspace(ws);
      const held = await retainSpeechSource(binding.source, ws.directory, signal);
      setHeldSource(held);
      const audioBytes = await runWithSpeechSourceGuards(binding, async () =>
        readHeldSourceWavBytes(held.fd, binding.source.bytes),
      );
      const stt = await transcribeWithConfiguredApi({
        audioWavBytes: audioBytes,
        language,
        endpointUrl: flags.baseUrl!,
        modelId,
        ...(flags.apiKey === undefined ? {} : { apiKey: flags.apiKey }),
        consent: true,
        ...(services.fetchImpl === undefined ? {} : { fetchImpl: services.fetchImpl }),
        signal,
      });
      transcript = stt.transcript;
      providerId = 'openai-compatible-speech';
    } else {
      const availability = (services.availability ?? speechAvailabilityFromEnvironment)(
        process.env,
      );
      const ready = selectTranscribeRunner(availability, language);
      if (ready === undefined) {
        const diag = await buildUnavailableRuntimeDiagnostic({
          language,
          requestedModelId: modelId,
          availability,
        });
        throw new SpeechCommandError(
          'SETUP_REQUIRED',
          `Local STT unavailable (${diag.missingRequirements.join('; ') || 'missing local model'}). Zero silent cloud fallback.`,
        );
      }
      const ws = createSpeechWorkspace(
        join(
          resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }), '..'),
          `.joy-speech-captions-out-${randomUUID()}.json`,
        ),
        ready.runner.supervisorPython ?? ready.runner.command,
      );
      setWorkspace(ws);
      const held = await retainSpeechSource(binding.source, ws.directory, signal);
      setHeldSource(held);
      const receipt = await runWithSpeechSourceGuards(binding, () =>
        runSpeechJob({
          jobId: randomUUID(),
          jobType: 'speech.transcribe',
          payload: {
            schemaVersion: 1,
            language,
            modelId: 'faster-whisper-large-v3-turbo',
          },
          availability,
          derivativeDirectory: join(ws.directory, 'derivatives'),
          returnBytes: true,
          assetId: binding.assetId,
          sourceFd: held.fd,
          sourceBytes: binding.source.bytes,
          sourceSha256: binding.source.sha256,
          cancelled: () => signal.aborted,
          progress: async () => undefined,
        }),
      );
      const parsed = receipt.data
        ? parseSpeechTranscript(JSON.parse(Buffer.from(receipt.data).toString('utf8')))
        : undefined;
      if (parsed === undefined) {
        throw new SpeechWorkerError('INVALID_OUTPUT', 'Local STT returned an invalid transcript');
      }
      transcript = parsed;
      providerId = 'joy-local-speech';
      modelId = parsed.provenance.modelId;
    }
  }

  const captionsDigest = createHash('sha256')
    .update(
      JSON.stringify({
        language: transcript.language,
        words: transcript.words,
        speakers: transcript.speakers,
      }),
    )
    .digest('hex');
  const documentId =
    flags.idempotencyKey !== undefined
      ? `speech-caption-doc-${createHash('sha256')
          .update(`${flags.project}:${flags.idempotencyKey}:${captionsDigest}`)
          .digest('hex')
          .slice(0, 12)}`
      : `speech-caption-doc-${randomUUID().slice(0, 8)}`;
  const captionDoc = buildSpeechCaptionDocument({
    documentId,
    language,
    transcript,
    providerId,
    modelId,
  });
  const committed = commitSpeechCaptionTrack({
    databasePath: database,
    projectId: flags.project,
    document: captionDoc,
    ...(flags.expectedRevision === undefined ? {} : { expectedRevision: flags.expectedRevision }),
    ...(flags.clip === undefined ? {} : { clipId: flags.clip }),
    ...(flags.track === undefined ? {} : { trackId: flags.track }),
    ...(flags.idempotencyKey === undefined ? {} : { requestKey: flags.idempotencyKey }),
  });
  const result = {
    schemaVersion: 1,
    kind: 'speech-captions-committed',
    ...committed,
  };
  if (flags.json) printJson(result);
  else
    logLine(
      `Committed ${committed.cueCount} ${committed.direction.toUpperCase()} caption cues at revision ${committed.resultingRevision}.`,
    );
  return 0;
}

async function handleSpeechEvaluate(
  flags: CliFlags,
  services: SpeechCommandServices,
  signal: AbortSignal,
  setWorkspace: (workspace: ReturnType<typeof createSpeechWorkspace>) => void,
): Promise<number> {
  const language = flags.language as 'en-US' | 'fa-IR';
  const startWallMs = performance.now();
  const startCpu = process.cpuUsage();
  const modelId =
    flags.speechModel ??
    (typeof flags.baseUrl === 'string' && flags.baseUrl.trim().length > 0
      ? 'whisper-1'
      : 'faster-whisper-large-v3-turbo');
  const hasConfiguredApi = typeof flags.baseUrl === 'string' && flags.baseUrl.trim().length > 0;

  const evalInputPath =
    typeof flags.bundle === 'string' && flags.bundle.trim().length > 0
      ? flags.bundle
      : typeof flags.input === 'string' && flags.input.trim().length > 0
        ? flags.input
        : undefined;

  const loaded =
    evalInputPath !== undefined
      ? loadEvaluationInputFile(evalInputPath, language)
      : {
          fixture: getSpeechEvaluationFixture(language),
          hypothesisWords: undefined,
          audioPath: undefined,
        };
  const evalFixture = loaded.fixture;

  let report: SpeechEvaluationReport;
  if (loaded.hypothesisWords !== undefined) {
    const cpuDelta = process.cpuUsage(startCpu);
    report = evaluateTranscriptionAgainstReference({
      fixture: evalFixture,
      hypothesisWords: loaded.hypothesisWords,
      route: 'external-hypothesis',
      modelId,
      wallTimeMs: performance.now() - startWallMs,
      cpuUserMs: cpuDelta.user / 1000,
      cpuSystemMs: cpuDelta.system / 1000,
    });
  } else if (hasConfiguredApi) {
    if (flags.consent !== true) {
      throw new SpeechCommandError(
        'CONSENT_DENIED',
        'Acknowledge audio transfer with --consent before evaluating against a configured speech API.',
      );
    }
    const audioBytes =
      loaded.audioPath !== undefined
        ? readBoundedRegularFile(loaded.audioPath, SPEECH_WAV_MAX_BYTES, 'Evaluation audio file')
        : buildEvaluationReferenceWav(evalFixture);
    const stt = await transcribeWithConfiguredApi({
      audioWavBytes: audioBytes,
      language: evalFixture.language,
      endpointUrl: flags.baseUrl!,
      modelId,
      ...(flags.apiKey === undefined ? {} : { apiKey: flags.apiKey }),
      consent: true,
      ...(services.fetchImpl === undefined ? {} : { fetchImpl: services.fetchImpl }),
      signal,
    });
    const cpuDelta = process.cpuUsage(startCpu);
    report = evaluateTranscriptionAgainstReference({
      fixture: evalFixture,
      hypothesisWords: stt.transcript.words,
      route: 'configured-api',
      modelId,
      endpointOrigin: stt.endpointOrigin,
      wallTimeMs: performance.now() - startWallMs,
      cpuUserMs: cpuDelta.user / 1000,
      cpuSystemMs: cpuDelta.system / 1000,
    });
  } else {
    const availability = (services.availability ?? speechAvailabilityFromEnvironment)(process.env);
    const ready = selectTranscribeRunner(availability, evalFixture.language);
    if (ready === undefined) {
      const diag = await buildUnavailableRuntimeDiagnostic({
        language: evalFixture.language,
        requestedModelId: modelId,
        availability,
      });
      const cpuDelta = process.cpuUsage(startCpu);
      report = {
        schemaVersion: 1,
        kind: 'speech-evaluation-report',
        status: 'runtime-unavailable',
        language: evalFixture.language,
        fixtureId: evalFixture.fixtureId,
        route: 'unavailable',
        modelIdentity: { modelId },
        thresholds: getSpeechEvaluationThresholds(evalFixture.language),
        passed: false,
        telemetry: {
          wallTimeMs: Math.round((performance.now() - startWallMs) * 1000) / 1000,
          cpuUserMs: cpuDelta.user / 1000,
          cpuSystemMs: cpuDelta.system / 1000,
          peakRssBytes: process.memoryUsage().rss,
        },
        unavailableRuntime: diag,
      };
    } else {
      const wavBuffer =
        loaded.audioPath !== undefined
          ? readBoundedRegularFile(loaded.audioPath, SPEECH_WAV_MAX_BYTES, 'Evaluation audio file')
          : buildEvaluationReferenceWav(evalFixture);
      try {
        inspectWavPcmFraming(wavBuffer);
      } catch (error) {
        throw new SpeechWorkerError(
          'INCOMPATIBLE_REQUEST',
          error instanceof Error ? error.message : 'Evaluation audio is not a valid PCM16 WAV',
        );
      }
      const wsDirTarget =
        typeof flags.output === 'string' && flags.output.trim().length > 0
          ? flags.output
          : join(resolve(process.cwd()), `.joy-speech-eval-${randomUUID()}.json`);
      const ws = createSpeechWorkspace(
        wsDirTarget,
        ready.runner.supervisorPython ?? ready.runner.command,
      );
      setWorkspace(ws);
      const tempWavDir = mkdtempSync(join(tmpdir(), 'joy-speech-eval-src-'));
      let parsed;
      try {
        const evalWavPath = join(tempWavDir, 'eval.wav');
        writeFileSync(evalWavPath, wavBuffer, { flag: 'wx', mode: 0o600 });
        const receipt = await runSpeechJob({
          jobId: randomUUID(),
          jobType: 'speech.transcribe',
          payload: {
            schemaVersion: 1,
            language: evalFixture.language,
            modelId: 'faster-whisper-large-v3-turbo',
          },
          availability,
          derivativeDirectory: join(ws.directory, 'derivatives'),
          returnBytes: true,
          sourcePath: evalWavPath,
          cancelled: () => signal.aborted,
          progress: async () => undefined,
        });
        parsed = receipt.data
          ? parseSpeechTranscript(JSON.parse(Buffer.from(receipt.data).toString('utf8')))
          : undefined;
      } finally {
        rmSync(tempWavDir, { recursive: true, force: true });
      }
      if (parsed === undefined) {
        throw new SpeechWorkerError(
          'INVALID_OUTPUT',
          'Local speech evaluation returned invalid transcript',
        );
      }
      const cpuDelta = process.cpuUsage(startCpu);
      report = evaluateTranscriptionAgainstReference({
        fixture: evalFixture,
        hypothesisWords: parsed.words,
        route: 'local-process',
        modelId: parsed.provenance.modelId,
        modelManifestSha256: computeModelDirectoryDigest(ready.modelPath),
        wallTimeMs: performance.now() - startWallMs,
        cpuUserMs: cpuDelta.user / 1000,
        cpuSystemMs: cpuDelta.system / 1000,
      });
      if (typeof flags.output === 'string' && flags.output.trim().length > 0) {
        const bytes = Buffer.from(`${JSON.stringify(report, null, 2)}\n`, 'utf8');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        ws.publish(bytes, sha256, signal);
      }
      if (flags.json) printJson(report);
      else
        logLine(
          `Speech evaluation ${report.language}: passed=${String(report.passed)} WER=${String(report.metrics?.wer)}`,
        );
      return report.passed ? 0 : 1;
    }
  }

  if (typeof flags.output === 'string' && flags.output.trim().length > 0) {
    const ws = createSpeechWorkspace(flags.output, resolveLinuxSpeechPython());
    setWorkspace(ws);
    const bytes = Buffer.from(`${JSON.stringify(report, null, 2)}\n`, 'utf8');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    ws.publish(bytes, sha256, signal);
  }
  if (flags.json) printJson(report);
  else
    logLine(
      `Speech evaluation ${report.language}: status=${report.status} passed=${String(report.passed)}`,
    );
  return report.passed ? 0 : 1;
}

function readHeldSourceWavBytes(fd: number, expectedBytes: number): Buffer {
  const stat = fstatSync(fd);
  const byteLength = Number(stat.size);
  if (
    !Number.isSafeInteger(byteLength) ||
    byteLength < 1 ||
    byteLength !== expectedBytes ||
    byteLength > SPEECH_WAV_MAX_BYTES
  ) {
    throw new SpeechWorkerError(
      'SOURCE_UNAVAILABLE',
      'Speech source file size changed or exceeds bounds',
    );
  }
  const buffer = Buffer.allocUnsafe(byteLength);
  let offset = 0;
  while (offset < byteLength) {
    const read = readSync(fd, buffer, offset, byteLength - offset, offset);
    if (read <= 0) break;
    offset += read;
  }
  if (offset !== byteLength) {
    throw new SpeechWorkerError(
      'SOURCE_UNAVAILABLE',
      'Could not read complete speech source audio',
    );
  }
  return buffer;
}
