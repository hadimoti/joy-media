import { useEffect, useId, useRef, useState, type FormEvent, type ReactElement } from 'react';
import type {
  SpeechConsentRequest,
  SpeechLanguage,
  SpeechSynthesisTiming,
  SpeechSynthesizeV1,
} from '@joy-media/job-protocol';
import { parseSpeechSynthesisTiming } from '@joy-media/job-protocol';
import type { SpeechLibraryReference } from './speech-library-reference.js';
import type { DesktopProviderProfile } from './desktop-client.js';
import { AssetCardAudition } from './AssetCardAudition.js';
import type { AuditionSource } from './library-audio-audition.js';
import type { ProjectWaveformWitness } from './witnessed-waveform.js';
import {
  CheckIcon,
  FolderIcon,
  InfoIcon,
  MicIcon,
  ShieldIcon,
  SpeakerOnIcon,
  WarningIcon,
} from './icons.js';
import './SpeechGenerationPanel.css';

export type SpeechModelId = SpeechSynthesizeV1['modelId'] | 'faster-whisper-large-v3-turbo';
export type SpeechModelState =
  'preflight-ready' | 'setup-required' | 'incompatible' | 'unavailable' | 'last-observed';

export interface SpeechModelStatus {
  readonly modelId: SpeechModelId;
  readonly state: SpeechModelState;
  readonly reasonCode?: string;
  readonly lastObservedState?: Exclude<SpeechModelState, 'unavailable' | 'last-observed'>;
  readonly lastObservedAt?: string;
}

export interface SpeechReferenceAsset {
  readonly id: string;
  readonly label: string;
}

export interface SpeechGenerationResult {
  readonly availability: 'ready' | 'setup-required';
  readonly timing?: SpeechSynthesisTiming;
}

export interface SpeechGenerationOptions {
  readonly referenceAssetId?: string;
  readonly consent: SpeechConsentRequest;
  readonly signal: AbortSignal;
}

export type ConfiguredSpeechVoice = 'alloy' | 'echo' | 'fable' | 'onyx' | 'nova' | 'shimmer';

export type SpeechGenerationRequest =
  | {
      readonly route: 'local';
      readonly synthesis: SpeechSynthesizeV1;
      readonly options: SpeechGenerationOptions;
    }
  | {
      readonly route: 'configured-provider';
      readonly profileId: string;
      readonly text: string;
      readonly voice: ConfiguredSpeechVoice;
      readonly signal: AbortSignal;
    };

export interface SpeechGenerationPanelProps {
  readonly modelStatus: readonly SpeechModelStatus[];
  /** Registered audio assets from the current project, never filesystem paths. */
  readonly referenceAssets: readonly SpeechReferenceAsset[];
  readonly onLoadConfiguredProfiles?: () => Promise<readonly DesktopProviderProfile[]>;
  readonly onGenerate: (request: SpeechGenerationRequest) => Promise<SpeechGenerationResult>;
  readonly onAddCaptions?: (timing: SpeechSynthesisTiming) => void;
  readonly onLoadLibraryReferences?: () => Promise<readonly SpeechLibraryReference[]>;
  readonly onImportLibraryReference?: (
    reference: SpeechLibraryReference,
    signal: AbortSignal,
  ) => Promise<SpeechReferenceAsset>;
  readonly onOpenLocalAssets: () => void;
  readonly onOpenSavedSetup?: () => void;
  /** 1C.2-05 / 1C.2-08: Concise Ready/Setup status linked to Settings -> Local Runtimes without embedded install prose. */
  readonly compactRuntimeStatus?: boolean;
  readonly onOpenRuntimeSettings?: () => void;
  readonly progress?: number;
  /** Optional shared singleton inline audition binding for selected Voices reference audio. */
  readonly onAuditionReference?: (assetId: string) =>
    | {
        readonly source: AuditionSource;
        readonly projectWitness?: ProjectWaveformWitness | undefined;
        readonly streamVersion?: string | undefined;
        readonly channelCount?: number | undefined;
      }
    | undefined;
}

const ENGINE_LABEL: Readonly<Record<SpeechModelId, string>> = {
  'faster-whisper-large-v3-turbo': 'Faster Whisper large-v3-turbo',
  'kokoro-82m': 'Kokoro 82M',
  'chatterbox-en': 'Chatterbox English',
  'chatterbox-fa': 'Chatterbox Persian',
};

const SYNTHESIS_ENGINES: readonly Exclude<SpeechModelId, 'faster-whisper-large-v3-turbo'>[] = [
  'kokoro-82m',
  'chatterbox-en',
  'chatterbox-fa',
];

function engineSupportsLanguage(engine: SpeechModelId, language: SpeechLanguage): boolean {
  if (engine === 'kokoro-82m' || engine === 'chatterbox-en') return language === 'en-US';
  return engine === 'chatterbox-fa' && language === 'fa-IR';
}

function statusText(state: SpeechModelState): string {
  switch (state) {
    case 'preflight-ready':
      return 'Preflight passed';
    case 'setup-required':
      return 'Setup required';
    case 'incompatible':
      return 'Incompatible';
    case 'unavailable':
      return 'Local Worker unavailable';
    case 'last-observed':
      return 'Last observed';
  }
}

function errorMessage(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { readonly code?: unknown }).code)
      : '';
  switch (code) {
    case 'SETUP_REQUIRED':
      return 'This speech engine needs local setup. Open Local assets, install it, then restart JOY Media.';
    case 'SOURCE_UNAVAILABLE':
      return 'The selected reference audio is no longer available in this project.';
    case 'CONSENT_DENIED':
      return 'Speech generation needs your explicit purpose and consent choices.';
    case 'CANCELED':
      return 'Generation canceled.';
    case 'CLEANUP_UNVERIFIED':
      return 'Speech process shutdown could not be verified. Private work was preserved; check Jobs before retrying.';
    default:
      return error instanceof Error ? error.message : 'Speech generation failed. Try again.';
  }
}

export function SpeechGenerationPanel({
  modelStatus,
  referenceAssets,
  onLoadConfiguredProfiles,
  onGenerate,
  onAddCaptions,
  onLoadLibraryReferences,
  onImportLibraryReference,
  onOpenLocalAssets,
  onOpenSavedSetup,
  compactRuntimeStatus = false,
  onOpenRuntimeSettings,
  progress,
  onAuditionReference,
}: SpeechGenerationPanelProps): ReactElement {
  const statusId = useId();
  const textId = useId();
  const engineId = useId();
  const languageId = useId();
  const referenceId = useId();
  const routeId = useId();
  const providerId = useId();
  const voiceId = useId();
  const consentHeadingId = useId();
  const currentJob = useRef<AbortController | undefined>(undefined);
  const composing = useRef(false);
  const [language, setLanguage] = useState<SpeechLanguage>('en-US');
  const [route, setRoute] = useState<'local' | 'configured-provider'>('local');
  const [engineChoice, setEngineChoice] = useState<SpeechModelId>('kokoro-82m');
  const [providerProfiles, setProviderProfiles] = useState<readonly DesktopProviderProfile[]>([]);
  const [providerProfilesLoading, setProviderProfilesLoading] = useState(false);
  const [providerProfileId, setProviderProfileId] = useState('');
  const [providerVoice, setProviderVoice] = useState<ConfiguredSpeechVoice>('alloy');
  const [text, setText] = useState('');
  const [referenceAssetId, setReferenceAssetId] = useState('');
  const [consent, setConsent] = useState(false);
  const [pending, setPending] = useState(false);
  const [libraryPending, setLibraryPending] = useState(false);
  const [libraryReferences, setLibraryReferences] = useState<readonly SpeechLibraryReference[]>([]);
  const [librarySelection, setLibrarySelection] = useState('');
  const libraryRequest = useRef(0);
  const libraryImport = useRef<AbortController | undefined>(undefined);
  const busy = pending || libraryPending;
  useEffect(() => {
    if (onLoadConfiguredProfiles === undefined) return;
    let active = true;
    setProviderProfilesLoading(true);
    void onLoadConfiguredProfiles()
      .then((profiles) => {
        if (active) setProviderProfiles(profiles);
      })
      .catch(() => {
        if (active) setProviderProfiles([]);
      })
      .finally(() => {
        if (active) setProviderProfilesLoading(false);
      });
    return () => {
      active = false;
    };
  }, [onLoadConfiguredProfiles]);
  useEffect(() => {
    if (onLoadLibraryReferences === undefined) return;
    let active = true;
    void onLoadLibraryReferences()
      .then((items) => {
        if (active) setLibraryReferences(items);
      })
      .catch(() => {
        if (active) setLibraryReferences([]);
      });
    return () => {
      active = false;
      libraryRequest.current += 1;
      libraryImport.current?.abort();
    };
  }, [onLoadLibraryReferences]);
  const [status, setStatus] = useState('Ready to generate speech locally.');
  const [error, setError] = useState<string>();
  const [captionTiming, setCaptionTiming] = useState<SpeechSynthesisTiming>();

  const engineChoices = SYNTHESIS_ENGINES.filter(
    (engine) =>
      engineSupportsLanguage(engine, language) &&
      modelStatus.find((model) => model.modelId === engine)?.state !== 'incompatible',
  );
  const selectedEngine =
    route === 'local'
      ? (engineChoices.find(
          (engine) =>
            engine === engineChoice &&
            modelStatus.find((model) => model.modelId === engine)?.state === 'preflight-ready',
        ) ??
        engineChoices.find(
          (engine) =>
            modelStatus.find((model) => model.modelId === engine)?.state === 'preflight-ready',
        ) ??
        engineChoices[0])
      : undefined;
  const selectedEngineStatus = modelStatus.find((model) => model.modelId === selectedEngine);
  const purpose: SpeechConsentRequest['purpose'] =
    route === 'local' && selectedEngine === 'chatterbox-fa' ? 'personal-noncommercial' : 'general';
  useEffect(() => {
    setReferenceAssetId('');
    setConsent(false);
  }, [selectedEngine]);
  const transcriberStatus = modelStatus.find(
    (model) => model.modelId === 'faster-whisper-large-v3-turbo',
  );
  const selectedAssetIsRegistered =
    referenceAssetId.length === 0 || referenceAssets.some((asset) => asset.id === referenceAssetId);
  const referenceRequired = route === 'local' && language === 'fa-IR';
  const validReference =
    selectedAssetIsRegistered && (!referenceRequired || referenceAssetId.length > 0);
  const activeProviderProfiles = providerProfiles.filter(
    (profile) =>
      profile.provider === 'openai-compatible' &&
      profile.bound === true &&
      profile.state === 'active',
  );
  const selectedProviderProfile = activeProviderProfiles.find(
    (profile) => profile.id === providerProfileId,
  );
  const canGenerate =
    !busy &&
    !composing.current &&
    text.trim().length > 0 &&
    (route === 'configured-provider'
      ? selectedProviderProfile !== undefined
      : validReference && selectedEngineStatus?.state === 'preflight-ready') &&
    consent;
  const safeProgress =
    typeof progress === 'number' && Number.isFinite(progress)
      ? Math.max(0, Math.min(100, progress))
      : 0;

  const cancel = () => {
    currentJob.current?.abort();
    currentJob.current = undefined;
    setPending(false);
    setStatus('Cancellation requested. Check Jobs for the final status.');
  };

  const updateText = (nextText: string) => {
    setText(nextText);
    if (route === 'configured-provider') setConsent(false);
  };

  const generate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !canGenerate ||
      composing.current ||
      (route === 'local' && selectedEngine === undefined) ||
      (route === 'configured-provider' && selectedProviderProfile === undefined)
    )
      return;
    const controller = new AbortController();
    currentJob.current = controller;
    setError(undefined);
    setCaptionTiming(undefined);
    setPending(true);
    setStatus(
      route === 'local' ? 'Generating speech locally.' : 'Sending text to the selected provider.',
    );

    let request: SpeechGenerationRequest;
    if (route === 'configured-provider') {
      if (selectedProviderProfile === undefined) return;
      request = {
        route,
        profileId: selectedProviderProfile.id,
        text,
        voice: providerVoice,
        signal: controller.signal,
      };
    } else {
      request = {
        route,
        synthesis: {
          schemaVersion: 1,
          language,
          modelId: selectedEngine!,
          text,
          ...(selectedEngine === 'chatterbox-fa' ? { purpose } : {}),
        },
        options: {
          consent: { acknowledged: true, purpose },
          signal: controller.signal,
          ...(referenceAssetId.length > 0 ? { referenceAssetId } : {}),
        },
      };
    }

    try {
      const result = await onGenerate(request);
      if (controller.signal.aborted) return;
      if (result.availability === 'setup-required') {
        setStatus('Speech engine setup is required. Install local assets and restart JOY Media.');
        return;
      }
      const trustedTiming = parseSpeechSynthesisTiming(result.timing);
      if (
        trustedTiming !== undefined &&
        trustedTiming.timingSource !== 'unavailable' &&
        trustedTiming.words.length > 0
      ) {
        setCaptionTiming(trustedTiming);
      }
      setStatus('Speech generation complete.');
    } catch (caught) {
      if (controller.signal.aborted) return;
      const message = errorMessage(caught);
      setError(message);
      setStatus(message);
    } finally {
      if (!controller.signal.aborted) {
        setPending(false);
        currentJob.current = undefined;
      }
    }
  };

  return (
    <section className="speech-generation-panel" aria-labelledby={`${statusId}-heading`}>
      <header className="speech-generation-header">
        <div className="speech-generation-title-wrap">
          <span className="speech-generation-title-icon" aria-hidden="true">
            <MicIcon />
          </span>
          <h2 id={`${statusId}-heading`}>Generate speech</h2>
        </div>
        <span className="speech-local-badge">
          {route === 'configured-provider'
            ? 'Configured provider'
            : modelStatus.length > 0 && modelStatus.every((model) => model.state === 'unavailable')
              ? 'Local Worker unavailable'
              : modelStatus.some((model) => model.state === 'last-observed')
                ? 'Worker status unconfirmed'
                : 'Local processing'}
        </span>
      </header>

      {compactRuntimeStatus ? (
        <section
          className="speech-model-status speech-model-status--compact"
          aria-label="Local speech runtime status"
          data-testid="speech-compact-runtime"
        >
          <span role="status">
            {modelStatus.some((m) => m.state === 'preflight-ready')
              ? 'Local Voices Ready'
              : 'Local Voices · Setup required'}
          </span>
          <button
            type="button"
            className="speech-action-subtle-accent"
            data-testid="speech-open-runtime-settings"
            onClick={onOpenRuntimeSettings ?? onOpenLocalAssets}
          >
            Runtime setup
          </button>
        </section>
      ) : (
        <>
          <section className="speech-model-status" aria-label="Local speech model status">
            <div className="speech-card-head">
              <span className="speech-card-icon" aria-hidden="true">
                <SpeakerOnIcon />
              </span>
              <h3>Local model status</h3>
            </div>
            <div className="speech-model-list">
              {modelStatus.map((model) => (
                <div
                  className="speech-model-status-row"
                  key={model.modelId}
                  data-reason-code={model.reasonCode}
                >
                  <div className="speech-model-name-col">
                    <span className="speech-model-name">{ENGINE_LABEL[model.modelId]}</span>
                    {model.state === 'last-observed' && (
                      <small className="speech-model-sub">
                        Previously{' '}
                        {model.lastObservedState === undefined
                          ? 'unknown'
                          : statusText(model.lastObservedState)}{' '}
                        at {model.lastObservedAt ?? 'unknown time'}
                      </small>
                    )}
                  </div>
                  <span
                    className={`speech-state speech-state-${model.state}`}
                    title={model.reasonCode}
                  >
                    {statusText(model.state)}
                  </span>
                </div>
              ))}
            </div>
            {modelStatus.some((model) => model.state === 'setup-required') && (
              <p className="speech-setup-hint">
                Install speech models from Local assets, then restart JOY Media to refresh their status.
              </p>
            )}
            {modelStatus.some((model) => model.state === 'unavailable') && (
              <p className="speech-setup-hint">
                The local Worker is unavailable. Start it to check speech engines.
              </p>
            )}
            {modelStatus.some((model) => model.state === 'last-observed') && (
              <p className="speech-setup-hint">
                Saved capabilities are from the last Worker hello and are not current readiness.
              </p>
            )}
            <p className="speech-setup-hint">
              Model license terms are not checked automatically; review them before use.
            </p>
            <div className="speech-setup-actions">
              <button
                type="button"
                className="speech-action-subtle-accent"
                onClick={onOpenLocalAssets}
              >
                <FolderIcon />
                <span>Open Local assets</span>
              </button>
              {onOpenSavedSetup !== undefined && (
                <button type="button" onClick={onOpenSavedSetup}>
                  Open saved custom setup
                </button>
              )}
            </div>
          </section>

          <section className="speech-transcription-setup" aria-label="Speech-to-text setup">
            <div className="speech-card-head">
              <span className="speech-card-icon" aria-hidden="true">
                {transcriberStatus?.state === 'preflight-ready' ? <CheckIcon /> : <InfoIcon />}
              </span>
              <h3>Speech-to-text setup</h3>
            </div>
            {transcriberStatus?.state === 'preflight-ready' ? (
              <p>Faster Whisper local preflight passed; inference has not been run.</p>
            ) : transcriberStatus?.state === 'unavailable' ? (
              <p>Local Worker unavailable. Start it to check Faster Whisper availability.</p>
            ) : transcriberStatus?.state === 'last-observed' ? (
              <p>
                Last observed {transcriberStatus.lastObservedState} at{' '}
                {transcriberStatus.lastObservedAt}; current Worker readiness is unconfirmed.
              </p>
            ) : (
              <p>
                Speech-to-text setup required. Find Faster Whisper in Local assets. You can also use an
                optional saved custom setup. Install it and restart JOY Media before transcribing.
              </p>
            )}
          </section>
        </>
      )}

      <form onSubmit={(event) => void generate(event)}>
        <div className="speech-field-row">
          <label htmlFor={routeId}>Speech source</label>
          <select
            id={routeId}
            name="speechRoute"
            value={route}
            disabled={busy}
            onChange={(event) => {
              setRoute(event.currentTarget.value as typeof route);
              setReferenceAssetId('');
              setConsent(false);
              setCaptionTiming(undefined);
            }}
          >
            <option value="local">Local speech engine</option>
            <option value="configured-provider">Configured OpenAI-compatible profile</option>
          </select>
        </div>

        <div className="speech-field-row">
          <label htmlFor={languageId}>Language</label>
          <select
            id={languageId}
            name="language"
            value={language}
            disabled={busy}
            onChange={(event) => {
              const next = event.currentTarget.value as SpeechLanguage;
              setLanguage(next);
              setEngineChoice(next === 'fa-IR' ? 'chatterbox-fa' : 'kokoro-82m');
              setReferenceAssetId('');
              setConsent(false);
              setCaptionTiming(undefined);
            }}
          >
            <option value="en-US">English</option>
            <option value="fa-IR">Persian</option>
          </select>
        </div>

        {route === 'configured-provider' && (
          <>
            <div className="speech-field-row">
              <label htmlFor={providerId}>Provider profile</label>
              <select
                id={providerId}
                name="providerProfile"
                value={providerProfileId}
                disabled={busy || providerProfilesLoading}
                onChange={(event) => {
                  setProviderProfileId(event.currentTarget.value);
                  setConsent(false);
                  setCaptionTiming(undefined);
                }}
              >
                <option value="">
                  {providerProfilesLoading ? 'Loading profiles…' : 'Choose an active bound profile'}
                </option>
                {activeProviderProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name?.trim() || profile.modelId} · {profile.modelId}
                  </option>
                ))}
              </select>
            </div>
            {activeProviderProfiles.length === 0 && !providerProfilesLoading && (
              <p className="speech-setup-hint" role="status">
                No active bound OpenAI-compatible profile is available. Configure and confirm one in
                Settings.
              </p>
            )}
            <div className="speech-field-row">
              <label htmlFor={voiceId}>Stock voice</label>
              <select
                id={voiceId}
                name="providerVoice"
                value={providerVoice}
                disabled={busy}
                onChange={(event) => {
                  setProviderVoice(event.currentTarget.value as ConfiguredSpeechVoice);
                  setConsent(false);
                  setCaptionTiming(undefined);
                }}
              >
                <option value="alloy">Alloy</option>
                <option value="echo">Echo</option>
                <option value="fable">Fable</option>
                <option value="onyx">Onyx</option>
                <option value="nova">Nova</option>
                <option value="shimmer">Shimmer</option>
              </select>
            </div>
            <p className="speech-setup-hint">
              Only this text, the profile’s saved model and the selected stock voice are sent.
              Reference audio is never sent.
            </p>
          </>
        )}

        {route === 'local' && (
          <>
            <div className="speech-field-row">
              <label htmlFor={engineId}>Speech engine</label>
              <select
                id={engineId}
                name="engine"
                value={selectedEngine ?? ''}
                disabled={busy}
                onChange={(event) => {
                  const next = event.currentTarget.value as SpeechModelId;
                  setEngineChoice(next);
                  setConsent(false);
                  if (next === 'kokoro-82m') {
                    setReferenceAssetId('');
                  }
                }}
              >
                {engineChoices.map((engine) => {
                  const state =
                    modelStatus.find((model) => model.modelId === engine)?.state ??
                    'setup-required';
                  return (
                    <option key={engine} value={engine} disabled={state !== 'preflight-ready'}>
                      {ENGINE_LABEL[engine]} · {statusText(state)}
                    </option>
                  );
                })}
              </select>
            </div>
            {selectedEngine === 'chatterbox-fa' && (
              <p className="speech-license-notice">
                Chatterbox Persian Expressive by Ramin Mahmoodi - CC-BY-NC-4.0 - for non-commercial
                use only
              </p>
            )}
            {selectedEngineStatus?.state !== 'preflight-ready' && (
              <p className="speech-setup-hint" role="status">
                {selectedEngineStatus?.state === 'unavailable'
                  ? 'The local Worker is unavailable. Start it to check this engine.'
                  : selectedEngineStatus?.state === 'last-observed'
                    ? `Last observed ${selectedEngineStatus.lastObservedState} at ${selectedEngineStatus.lastObservedAt}; current Worker readiness is unconfirmed.`
                    : compactRuntimeStatus
                      ? 'Setup required in Settings -> Local Runtimes.'
                      : 'This engine needs local setup. Install it from Local assets and restart JOY Media.'}
              </p>
            )}

            <div className="speech-field-row">
              <label htmlFor={referenceId}>
                {referenceRequired ? 'Persian reference required' : 'Optional English reference'}
              </label>
              <select
                id={referenceId}
                name="referenceAssetId"
                value={referenceAssetId}
                disabled={busy || selectedEngine === 'kokoro-82m'}
                required={referenceRequired}
                onChange={(event) => {
                  setReferenceAssetId(event.currentTarget.value);
                  setConsent(false);
                }}
              >
                <option value="">
                  {referenceRequired ? 'Choose project audio' : 'No reference'}
                </option>
                {referenceAssets.map((asset) => (
                  <option value={asset.id} key={asset.id}>
                    {asset.label}
                  </option>
                ))}
              </select>
            </div>
            {selectedEngine !== 'kokoro-82m' &&
              referenceAssetId !== '' &&
              (() => {
                const refAudition = onAuditionReference?.(referenceAssetId);
                const refAsset = referenceAssets.find((item) => item.id === referenceAssetId);
                if (!refAudition || !refAsset) return null;
                return (
                  <div className="speech-reference-audition" data-speech-reference-audition="">
                    <AssetCardAudition
                      source={refAudition.source}
                      name={refAsset.label}
                      assetId={refAsset.id}
                      projectWitness={refAudition.projectWitness}
                      streamVersion={refAudition.streamVersion}
                      channelCount={refAudition.channelCount}
                    />
                  </div>
                );
              })()}
            {selectedEngine !== 'kokoro-82m' &&
              onImportLibraryReference !== undefined &&
              onLoadLibraryReferences !== undefined && (
                <div className="speech-field-row">
                  <label htmlFor={`${referenceId}-library`}>
                    Choose WAV audio from media library
                  </label>
                  <select
                    id={`${referenceId}-library`}
                    name="libraryReference"
                    value={librarySelection}
                    disabled={busy}
                    onChange={(event) => {
                      setLibrarySelection(event.currentTarget.value);
                      setConsent(false);
                    }}
                  >
                    <option value="">Choose library WAV</option>
                    {libraryReferences.map((item) => (
                      <option value={item.id} key={item.id}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={
                      busy || !libraryReferences.some((item) => item.id === librarySelection)
                    }
                    onClick={() => {
                      const selected = libraryReferences.find(
                        (item) => item.id === librarySelection,
                      );
                      if (selected === undefined) return;
                      const request = ++libraryRequest.current;
                      libraryImport.current?.abort();
                      const controller = new AbortController();
                      libraryImport.current = controller;
                      setConsent(false);
                      setError(undefined);
                      setLibraryPending(true);
                      setStatus('Importing the selected reference into this project.');
                      void onImportLibraryReference(selected, controller.signal)
                        .then((asset) => {
                          if (request !== libraryRequest.current) return;
                          setReferenceAssetId(asset.id);
                          setConsent(false);
                          setStatus(
                            'Reference imported. Confirm permission before generating speech.',
                          );
                        })
                        .catch((caught: unknown) => {
                          if (request !== libraryRequest.current) return;
                          const message =
                            caught instanceof Error
                              ? caught.message
                              : 'Could not import library audio.';
                          setError(message);
                          setStatus(message);
                        })
                        .finally(() => {
                          if (request === libraryRequest.current) {
                            libraryImport.current = undefined;
                            setLibraryPending(false);
                          }
                        });
                    }}
                  >
                    Import reference
                  </button>
                </div>
              )}
            {selectedEngine !== 'kokoro-82m' && (
              <p className="speech-setup-hint" role="status">
                {referenceAssets.length === 0
                  ? `${referenceRequired ? 'Persian needs a reference voice: ' : 'To clone a voice: '}import a short, clean recording from the media library or add it to the project, then choose it here. `
                  : ''}
                A clean recording of 5 to 10 seconds works best; a much longer clip can make the
                cloned speech less clear.
              </p>
            )}
          </>
        )}

        <div className="speech-text-block">
          <label className="speech-text-label" htmlFor={textId}>
            Text to speak
          </label>
          <textarea
            id={textId}
            name="text"
            value={text}
            placeholder="Type or paste the narration text to generate…"
            dir={language === 'fa-IR' ? 'rtl' : 'auto'}
            lang={language}
            rows={5}
            disabled={busy}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={(event) => {
              composing.current = false;
              updateText(event.currentTarget.value);
            }}
            onChange={(event) => updateText(event.currentTarget.value)}
          />
        </div>

        <div
          className="speech-consent-group"
          role="group"
          aria-labelledby={consentHeadingId}
        >
          <div className="speech-card-head">
            <span className="speech-card-icon" aria-hidden="true">
              <ShieldIcon />
            </span>
            <span id={consentHeadingId} className="speech-consent-title">
              Purpose and consent
            </span>
          </div>
          <label className="speech-consent-checkbox">
            <input
              type="checkbox"
              checked={consent}
              disabled={busy}
              onChange={(event) => setConsent(event.currentTarget.checked)}
            />
            <span>
              {route === 'configured-provider'
                ? 'I authorize sending this text to the selected provider for speech generation. No reference audio is sent.'
                : `I have permission to use this reference voice and consent to generating this text${purpose === 'personal-noncommercial' ? ' for personal, non-commercial use only.' : '.'}`}
            </span>
          </label>
        </div>

        {error !== undefined && (
          <p className="speech-error" role="alert">
            <WarningIcon />
            <span>{error}</span>
          </p>
        )}
        {pending && route === 'local' && (
          <div className="speech-progress" aria-label="Speech generation progress">
            <progress max={100} value={safeProgress} />
            <span>{Math.round(safeProgress)}%</span>
          </div>
        )}
        <div className="speech-footer-row">
          <p id={statusId} className="speech-live-status" role="status" aria-live="polite">
            {status}
          </p>
          <div className="speech-action-row">
            {pending ? (
              <button type="button" onClick={cancel} aria-label="Cancel generation">
                Cancel generation
              </button>
            ) : (
              <button type="submit" className="speech-generate-btn" disabled={!canGenerate}>
                <MicIcon />
                <span>Generate</span>
              </button>
            )}
            {captionTiming !== undefined && onAddCaptions !== undefined && (
              <button
                type="button"
                className="speech-action-subtle-accent"
                onClick={() => onAddCaptions(captionTiming)}
              >
                Add captions
              </button>
            )}
          </div>
        </div>
      </form>
    </section>
  );
}
