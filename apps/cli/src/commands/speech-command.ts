import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createVoiceConsentManager, requireVoiceConsent } from '@joy-media/provider-sdk';
import { readSavedProjectHead } from '@joy-media/project-persistence/desktop';
import {
  parseSpeechTranscribeV1,
  parseSpeechSynthesizeV1,
  runSpeechJob,
  speechAvailabilityFromEnvironment,
  SPEECH_TEXT_MAX_BYTES,
  SpeechWorkerError,
  type SpeechConsentRequest,
  type SpeechAvailability,
} from '@joy-media/worker/speech-dispatch';
import {
  speechStatusFromEnvironment,
  speechStatusSummaryLines,
} from '@joy-media/worker/speech-status';
import type { CliFlags } from '../cli.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import { logError, logLine, printJson } from '../utils/logger.js';
import { hasUnsupportedSpeechStatusFlags } from './speech-status-command.js';
import {
  createSpeechWorkspace,
  readSpeechTextFile,
  retainSpeechSource,
  type HeldSpeechSource,
  SpeechFileError,
} from './speech-files.js';
import { bindSpeechSource, SpeechSourceError } from './speech-source.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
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
}

function usage(message: string): never {
  throw new SpeechCommandError('USAGE', message, 2);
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
    const status = speechStatusFromEnvironment(process.env);
    if (flags.json) printJson(status);
    else for (const line of speechStatusSummaryLines(status)) logLine(line);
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
    if (
      args.length !== 1 ||
      (action !== 'transcribe' && action !== 'synthesize') ||
      Object.entries(flags).some(
        ([key, value]) => !DISPATCH_FLAGS.has(key) && value !== undefined && value !== false,
      ) ||
      (flags.language !== 'en-US' && flags.language !== 'fa-IR') ||
      typeof flags.output !== 'string' ||
      flags.output.trim().length === 0 ||
      (flags.project !== undefined && !ID.test(flags.project)) ||
      (flags.asset !== undefined && !ID.test(flags.asset)) ||
      (flags.asset !== undefined && flags.project === undefined) ||
      (flags.expectedRevision !== undefined && flags.project === undefined)
    )
      usage('Use speech transcribe or synthesize with a language and a new output file.');
    signal.throwIfAborted();

    const synthesis = action === 'synthesize';
    if (
      flags.libraryReference === true &&
      (!synthesis || flags.project === undefined || flags.asset === undefined)
    )
      usage('--library-reference requires synthesis with an explicit project and audio asset.');
    const modelId =
      flags.speechModel ??
      (synthesis
        ? flags.language === 'fa-IR'
          ? 'chatterbox-fa'
          : 'kokoro-82m'
        : 'faster-whisper-large-v3-turbo');
    let consent: SpeechConsentRequest | undefined;
    if (synthesis) {
      const purpose = flags.purpose ?? 'general';
      if (
        flags.consent !== true ||
        (purpose !== 'general' && purpose !== 'personal-noncommercial') ||
        (modelId === 'chatterbox-fa' && purpose !== 'personal-noncommercial')
      )
        throw new SpeechCommandError(
          'CONSENT_DENIED',
          'Acknowledge the generation and reference rights with --consent; Persian requires --purpose personal-noncommercial.',
        );
      consent = { acknowledged: true, purpose };
      if (flags.start !== undefined || flags.end !== undefined || flags.textFile === undefined)
        usage('Synthesis requires --text-file and does not accept a source time range.');
      if (modelId === 'kokoro-82m' && flags.asset !== undefined)
        usage('Kokoro uses its built-in voice and does not accept a reference asset.');
      if (modelId === 'chatterbox-fa' && flags.asset === undefined)
        throw new SpeechCommandError(
          'SOURCE_UNAVAILABLE',
          'Persian synthesis requires an eligible project reference asset.',
        );
    } else if (
      flags.project === undefined ||
      flags.asset === undefined ||
      flags.textFile !== undefined ||
      flags.consent === true ||
      flags.purpose !== undefined ||
      (flags.start === undefined) !== (flags.end === undefined)
    )
      usage(
        'Transcription requires --project and --asset; provide both --start and --end for a range.',
      );

    const speechText = synthesis
      ? readSpeechTextFile(flags.textFile!, SPEECH_TEXT_MAX_BYTES)
      : undefined;
    if (synthesis && speechText!.trim().length === 0) usage('Speech text must not be blank.');
    const payload = synthesis
      ? parseSpeechSynthesizeV1({
          schemaVersion: 1,
          language: flags.language,
          modelId,
          text: speechText,
          purpose: consent!.purpose,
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
        ? availability.transcribe
        : availability.synthesis[payload.modelId];
    if (ready === undefined)
      throw new SpeechCommandError(
        'SETUP_REQUIRED',
        'This speech model is not configured locally. Run speech status and complete local setup explicitly.',
      );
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
    }
    signal.throwIfAborted();
    const derivativeDirectory = join(workspace.directory, 'derivatives');
    const receipt = await runSpeechJob({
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
      cancelled: () => signal.aborted,
      progress: async () => undefined,
    });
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
              error instanceof SpeechWorkerError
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
