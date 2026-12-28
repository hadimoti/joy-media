import { useState, type CompositionEvent } from 'react';
import { AssetCardAudition } from './AssetCardAudition.js';
import { AccessibleSelect, type AccessibleSelectOption } from './components/AccessibleSelect.js';
import { PanelToolbar, SingleScrollShell } from './components/PanelToolbar.js';
import type { AuditionSource } from './library-audio-audition.js';
import type { ProjectWaveformWitness } from './witnessed-waveform.js';
import './VoicesPanel.css';

export type VoicesPanelMode = 'record' | 'generate';
export type VoicesRuntimeStatus = 'ready' | 'setup-required' | 'unavailable';
export type VoicesTextDirection = 'auto' | 'rtl' | 'ltr';

export interface VoicesAudioCardItem {
  readonly assetId: string;
  readonly name: string;
  readonly source: AuditionSource;
  readonly projectWitness?: ProjectWaveformWitness;
  readonly rootId?: string;
}

export interface VoicesPanelProps {
  readonly initialMode?: VoicesPanelMode;
  readonly runtimeStatus: VoicesRuntimeStatus;
  readonly runtimeLabel?: string;
  readonly recording?: boolean;
  readonly generating?: boolean;
  readonly errorMessage?: string;
  readonly voiceOptions?: readonly AccessibleSelectOption[];
  readonly referenceCard?: VoicesAudioCardItem;
  readonly resultCards?: readonly VoicesAudioCardItem[];
  readonly onOpenRuntimeSettings: () => void;
  readonly onToggleRecording?: () => void;
  readonly onGenerateSpeech?: (request: {
    readonly text: string;
    readonly language: 'en-US' | 'fa-IR';
    readonly direction: VoicesTextDirection;
    readonly voiceId: string;
    readonly consentAcknowledged: boolean;
  }) => void;
}

const DEFAULT_VOICE_OPTIONS: readonly AccessibleSelectOption[] = [
  { value: 'kokoro-en', label: 'Kokoro English' },
  { value: 'chatterbox-fa', label: 'Chatterbox Persian' },
  { value: 'chatterbox-en', label: 'Chatterbox English' },
];

const LANGUAGE_OPTIONS: readonly AccessibleSelectOption[] = [
  { value: 'en-US', label: 'English (EN)' },
  { value: 'fa-IR', label: 'Persian (FA)' },
];

const DIRECTION_OPTIONS: readonly AccessibleSelectOption[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'rtl', label: 'RTL' },
  { value: 'ltr', label: 'LTR' },
];

const PERSIAN_VOICE_RE = /(?:^|[-_\s])(?:fa|farsi|persian)(?:$|[-_\s])/i;
const ENGLISH_VOICE_RE = /(?:^|[-_\s])(?:en|english)(?:$|[-_\s])/i;

function isVoiceInLanguage(
  option: AccessibleSelectOption | undefined,
  voiceId: string,
  lang: 'en-US' | 'fa-IR',
): boolean {
  const pattern = lang === 'fa-IR' ? PERSIAN_VOICE_RE : ENGLISH_VOICE_RE;
  const value = option?.value ?? voiceId;
  const label = option?.label ?? '';
  return pattern.test(value) || pattern.test(label);
}

/**
 * Compact Record & Generate Voices surface (1C.2-05):
 * - Concise Record and Generate modes with pure #000000 full-width controls.
 * - Honest Ready / Setup required status linked to Settings -> Local Runtimes (zero embedded install prose).
 * - Reference & generated result cards reuse `AssetCardAudition` (real waveform + singleton audition).
 * - EN/FA text, explicit direction, IME-safe editing, explicit consent gate, and actionable errors.
 */
export function VoicesPanel({
  initialMode = 'generate',
  runtimeStatus,
  runtimeLabel = 'Local Voices',
  recording = false,
  generating = false,
  errorMessage,
  voiceOptions = DEFAULT_VOICE_OPTIONS,
  referenceCard,
  resultCards = [],
  onOpenRuntimeSettings,
  onToggleRecording,
  onGenerateSpeech,
}: VoicesPanelProps) {
  const [mode, setMode] = useState<VoicesPanelMode>(initialMode);
  const [text, setText] = useState('');
  const [language, setLanguage] = useState<'en-US' | 'fa-IR'>('en-US');
  const [direction, setDirection] = useState<VoicesTextDirection>('auto');
  const [voiceId, setVoiceId] = useState(voiceOptions[0]?.value ?? 'kokoro-en');
  const [consentAcknowledged, setConsentAcknowledged] = useState(false);
  const [composing, setComposing] = useState(false);

  const isReady = runtimeStatus === 'ready';
  const canGenerate =
    isReady &&
    !generating &&
    !composing &&
    text.trim().length > 0 &&
    consentAcknowledged &&
    onGenerateSpeech !== undefined;

  const statusText =
    runtimeStatus === 'ready'
      ? 'Ready'
      : runtimeStatus === 'setup-required'
        ? 'Setup required'
        : 'Unavailable';

  const handleCompositionStart = (_event: CompositionEvent<HTMLTextAreaElement>) => {
    setComposing(true);
  };

  const handleCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>) => {
    setComposing(false);
    setText(event.currentTarget.value);
  };

  const header = (
    <PanelToolbar className="voices-toolbar">
      <div className="voices-mode-switch" role="tablist" aria-label="Voices mode">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'record'}
          className={`voices-mode-btn${mode === 'record' ? ' is-active' : ''}`}
          onClick={() => setMode('record')}
        >
          Record
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'generate'}
          className={`voices-mode-btn${mode === 'generate' ? ' is-active' : ''}`}
          onClick={() => setMode('generate')}
        >
          Generate
        </button>
      </div>
      <div className="voices-runtime-bar">
        <span
          className={`voices-status-badge voices-status-badge--${runtimeStatus}`}
          data-voices-runtime-status={runtimeStatus}
        >
          {runtimeLabel}: {statusText}
        </span>
        {!isReady && (
          <button type="button" className="voices-settings-link" onClick={onOpenRuntimeSettings}>
            Open Settings
          </button>
        )}
      </div>
    </PanelToolbar>
  );

  return (
    <SingleScrollShell
      className="voices-panel"
      viewportClassName="voices-panel-viewport"
      header={header}
    >
      {mode === 'record' ? (
        <div className="voices-section" data-voices-mode="record">
          <button
            type="button"
            className={`voices-primary-btn${recording ? ' is-recording' : ''}`}
            disabled={onToggleRecording === undefined}
            onClick={onToggleRecording}
          >
            {recording ? 'Stop Recording' : 'Start Microphone Recording'}
          </button>
        </div>
      ) : (
        <div className="voices-section" data-voices-mode="generate">
          <div className="voices-field-row">
            <AccessibleSelect
              id="voices-language-select"
              ariaLabel="Speech language"
              value={language}
              options={LANGUAGE_OPTIONS}
              onChange={(next) => {
                const lang = next === 'fa-IR' ? 'fa-IR' : 'en-US';
                setLanguage(lang);
                const currentOption = voiceOptions.find((opt) => opt.value === voiceId);
                if (isVoiceInLanguage(currentOption, voiceId, lang)) return;
                const preferred = lang === 'fa-IR' ? 'chatterbox-fa' : 'kokoro-en';
                const fallback =
                  voiceOptions.find((opt) => opt.value === preferred) ??
                  voiceOptions.find((opt) => isVoiceInLanguage(opt, opt.value, lang));
                if (fallback !== undefined) {
                  setVoiceId(fallback.value);
                }
              }}
            />
            <AccessibleSelect
              id="voices-direction-select"
              ariaLabel="Text direction"
              value={direction}
              options={DIRECTION_OPTIONS}
              onChange={(next) => setDirection(next === 'rtl' || next === 'ltr' ? next : 'auto')}
            />
            <AccessibleSelect
              id="voices-voice-select"
              ariaLabel="Voice model"
              value={voiceId}
              options={voiceOptions}
              onChange={setVoiceId}
            />
          </div>

          <textarea
            className="voices-script-input"
            aria-label="Voice script"
            placeholder="Write narration in English or Persian..."
            rows={4}
            dir={direction}
            lang={language}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
          />

          <label className="voices-consent-row">
            <input
              type="checkbox"
              className="voices-consent-checkbox"
              checked={consentAcknowledged}
              onChange={(event) => setConsentAcknowledged(event.target.checked)}
            />
            <span>I have permission to synthesize this voice script.</span>
          </label>

          {errorMessage !== undefined && errorMessage.trim().length > 0 && (
            <p className="voices-error-banner" role="alert">
              {errorMessage}
            </p>
          )}

          <button
            type="button"
            className="voices-primary-btn"
            disabled={!canGenerate}
            onClick={() => {
              if (!canGenerate) return;
              onGenerateSpeech({
                text,
                language,
                direction,
                voiceId,
                consentAcknowledged,
              });
            }}
          >
            {generating ? 'Generating...' : 'Generate Voice'}
          </button>
        </div>
      )}

      {referenceCard !== undefined && (
        <div className="voices-card-group" data-voices-group="reference">
          <div className="voices-group-label">Reference Voice</div>
          <AssetCardAudition
            source={referenceCard.source}
            name={referenceCard.name}
            assetId={referenceCard.assetId}
            {...(referenceCard.projectWitness === undefined
              ? {}
              : { projectWitness: referenceCard.projectWitness })}
            {...(referenceCard.rootId === undefined ? {} : { rootId: referenceCard.rootId })}
          />
        </div>
      )}

      {resultCards.length > 0 && (
        <div className="voices-card-group" data-voices-group="results">
          <div className="voices-group-label">Generated Takes</div>
          {resultCards.map((card) => (
            <AssetCardAudition
              key={card.assetId}
              source={card.source}
              name={card.name}
              assetId={card.assetId}
              {...(card.projectWitness === undefined
                ? {}
                : { projectWitness: card.projectWitness })}
              {...(card.rootId === undefined ? {} : { rootId: card.rootId })}
            />
          ))}
        </div>
      )}
    </SingleScrollShell>
  );
}
