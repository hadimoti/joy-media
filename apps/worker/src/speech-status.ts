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
  readonly knownLicense?: 'CC-BY-NC-4.0';
  readonly knownUsageRestriction?: 'non-commercial-only';
  readonly knownAttribution?: 'Ramin Mahmoodi';
}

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

/** Project the Worker's existing preflight into safe public status; no dispatch, paths, or weights. */
export function createSpeechStatusV1(availability: SpeechAvailability): SpeechStatusV1 {
  const models = MODEL_OPERATIONS.map(({ modelId, operation }): SpeechStatusModelV1 => {
    const ready =
      modelId === 'faster-whisper-large-v3-turbo'
        ? availability.transcribe !== undefined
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
      ...(modelId === 'chatterbox-fa'
        ? {
            knownLicense: 'CC-BY-NC-4.0' as const,
            knownUsageRestriction: 'non-commercial-only' as const,
            knownAttribution: 'Ramin Mahmoodi' as const,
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

/** Uses the same bounded local preflight as Worker startup; it never dispatches or downloads. */
export function speechStatusFromEnvironment(env: NodeJS.ProcessEnv): SpeechStatusV1 {
  return createSpeechStatusV1(speechAvailabilityFromEnvironment(env));
}

/** Human summary shared by the standalone and Studio command surfaces. */
export function speechStatusSummaryLines(status: SpeechStatusV1): readonly string[] {
  return [
    'Local speech preflight: this process only',
    'Route: local Worker (reachability not probed; no job dispatched)',
    'Preflight checks whether local runner scripts, model files and runtime dependencies are discoverable; it does not run inference or load model weights.',
    'License terms: not checked; review model terms before use or distribution.',
    ...status.models.map((model) => {
      const reason = model.reasonCode === undefined ? '' : ` (${model.reasonCode})`;
      const probe =
        model.dependencyProbe === 'not-confirmed' ? '; local prerequisites not confirmed' : '';
      const guidance =
        model.reasonCode === 'LOCAL_RUNNER_SCRIPT_UNAVAILABLE'
          ? '; configure JOY_MEDIA_SPEECH_SCRIPT_DIR with local JOY runner scripts'
          : '';
      return `${model.modelId}: ${model.state}${reason}${probe}${guidance}`;
    }),
  ];
}
