import { CopyChatGptLink } from './CopyChatGptLink.js';
import { useEffect, useRef, useState } from 'react';
import {
  findRegistryProvider,
  SIGN_IN_WAIT_MS,
  generationSupport,
  signInProviders,
  type ProviderRegion,
  type ProviderRegionId,
  type RegistryProvider,
  type RegistryProviderId,
} from '@joy-media/provider-sdk';
import {
  cancelDesktopSignIn,
  fetchDesktopProviderModels,
  isDesktopHost,
  reopenDesktopSignIn,
  saveDesktopProviderProfile,
  signInDesktopProviderProfile,
  type DesktopProviderProfile,
} from './desktop-client.js';
import { providerLabel } from './provider-labels.js';
import { ChevronDownIcon, RefreshIcon } from './icons.js';
import { ProviderLogo } from './joy-agent/ui/ProviderLogo.js';
import { SETTINGS_PROVIDER_SIGN_IN } from './settings-wording.js';
import {
  ConnectionsHubView,
  DEFAULT_CONNECTIONS_HUB_PANEL_PROPS,
  type ConnectionsHubPanelProps,
} from './ProviderSignInPanel.hub.js';

export type { ConnectionsHubPanelProps };
export { ConnectionsHubView };

/** Minutes and seconds, such as 4:59. */
export function formatSignInCountdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** D23 sign-in provider order follows the existing settings panel order. */
const ORDER: readonly RegistryProviderId[] = ['chatgpt', 'kimi', 'xai'];

function rank(provider: RegistryProviderId): number {
  const index = ORDER.indexOf(provider);
  return index === -1 ? ORDER.length : index;
}

/**
 * The API-key route uses registry regions except OAuth-only or sign-in-only entries.
 * Source: D22 step 2 brief (2026-10-30).
 */
function apiKeyRegions(provider: RegistryProvider): readonly ProviderRegion[] {
  if (provider.signInOnly === true || !provider.auth.methods.includes('api-key')) return [];
  return provider.regions.filter((region) => region.route !== 'oauth');
}

/**
 * Offers the three D23 sign-in provider accordions. API-key routes use the desktop profile broker; OAuth actions use
 * the desktop's provider-specific sign-in flow.
 */
export function ProviderSignInPanel({
  onSignedIn,
  onSaved,
  signedInProviderIds,
  xaiSignIn,
  connectionsHub,
  excludeProviderIds,
  renderHub = true,
}: {
  readonly onSignedIn: (profile: DesktopProviderProfile) => void;
  readonly onSaved?: (profile: DesktopProviderProfile) => void;
  /** Providers with a saved profile the person can use. Their sign-in route shows that it is signed in. */
  readonly signedInProviderIds?: readonly string[] | undefined;
  readonly xaiSignIn?: { readonly profileId: string; readonly expiresAt: number } | undefined;
  readonly connectionsHub?: ConnectionsHubPanelProps | undefined;
  readonly excludeProviderIds?: readonly string[] | undefined;
  readonly renderHub?: boolean | undefined;
}) {
  const [busy, setBusy] = useState<RegistryProviderId | undefined>(undefined);
  const [signInStatus, setSignInStatus] = useState<
    { readonly provider: RegistryProviderId; readonly message: string } | undefined
  >(undefined);
  // When the wait for the browser began, and the clock the countdown reads (T-J03).
  const [waitingSince, setWaitingSince] = useState<number | undefined>(undefined);
  const [clock, setClock] = useState(() => Date.now());
  // The provider the person cancelled, so its sign-in reports cancelled rather than a failure.
  const cancelledRef = useRef<RegistryProviderId | undefined>(undefined);
  useEffect(() => {
    if (busy === undefined) return undefined;
    const tick = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [busy]);
  const xaiExpiresAt = xaiSignIn?.expiresAt;
  const xaiExpired = xaiExpiresAt !== undefined && xaiExpiresAt <= Math.max(clock, Date.now());
  useEffect(() => {
    if (xaiExpiresAt === undefined || xaiExpired) return undefined;
    const delay = Math.max(1, xaiExpiresAt - Date.now());
    const timeout = setTimeout(() => setClock(Date.now()), Math.min(delay, 2_147_483_647));
    return () => clearTimeout(timeout);
  }, [clock, xaiExpiresAt, xaiExpired]);
  const providers = [...signInProviders()]
    .sort((first, second) => rank(first) - rank(second))
    .map((provider) => findRegistryProvider(provider))
    .filter((provider): provider is RegistryProvider => provider !== undefined);

  const signIn = async (target: RegistryProviderId): Promise<void> => {
    if (!isDesktopHost()) return;
    cancelledRef.current = undefined;
    const startedAt = Date.now();
    setBusy(target);
    setWaitingSince(startedAt);
    setClock(startedAt);
    setSignInStatus(undefined);
    try {
      const profile = await signInDesktopProviderProfile({
        provider: target,
        ...(target === 'xai' && xaiSignIn !== undefined ? { id: xaiSignIn.profileId } : {}),
      });
      onSignedIn(profile);
      setSignInStatus({
        provider: target,
        message: SETTINGS_PROVIDER_SIGN_IN.signedIn.replace('{provider}', () =>
          providerLabel(target),
        ),
      });
    } catch (error) {
      // The main process ends the sign-in no earlier than the same wait after this click, so a failure after the
      // whole wait is the timeout: it gets the start-again message (T-J03).
      // A later failure (for example the model list after a sign-in that finished just before the limit) keeps its own
      // message: only the timeout errors of the flows count, and only after the whole wait.
      const failureText = error instanceof Error ? error.message : '';
      const timedOut =
        Date.now() - startedAt >= SIGN_IN_WAIT_MS &&
        /timed out|not finished in time/i.test(failureText);
      setSignInStatus({
        provider: target,
        message:
          cancelledRef.current === target
            ? SETTINGS_PROVIDER_SIGN_IN.signInCancelled
            : timedOut
              ? SETTINGS_PROVIDER_SIGN_IN.signInTimedOut.replace('{provider}', () =>
                  providerLabel(target),
                )
              : error instanceof Error
                ? error.message
                : SETTINGS_PROVIDER_SIGN_IN.signInFailed.replace('{provider}', () =>
                    providerLabel(target),
                  ),
      });
    } finally {
      setBusy(undefined);
      setWaitingSince(undefined);
    }
  };

  const cancelSignIn = (target: RegistryProviderId): void => {
    cancelledRef.current = target;
    void cancelDesktopSignIn(target).catch(() => undefined);
  };

  const reopenSignIn = (target: RegistryProviderId): void => {
    void reopenDesktopSignIn(target).catch(() => undefined);
  };

  const visibleProviders = excludeProviderIds
    ? providers.filter((p) => !excludeProviderIds.includes(p.id))
    : providers;

  return (
    <div className="joy-provider-route-accordions">
      {isDesktopHost() &&
        visibleProviders.map((provider) => (
          <ProviderRouteAccordion
            key={provider.id}
            provider={provider}
            signInBusy={busy === provider.id}
            signInDisabled={busy !== undefined}
            signedIn={
              signedInProviderIds?.includes(provider.id) === true ||
              (provider.id === 'xai' && xaiSignIn !== undefined && !xaiExpired)
            }
            signInExpired={provider.id === 'xai' && xaiExpired}
            signInMessage={
              signInStatus?.provider === provider.id ? signInStatus.message : undefined
            }
            signInRemainingMs={
              busy === provider.id && waitingSince !== undefined
                ? SIGN_IN_WAIT_MS - (clock - waitingSince)
                : undefined
            }
            onSignIn={() => void signIn(provider.id)}
            onCancelSignIn={() => cancelSignIn(provider.id)}
            onReopenSignIn={() => reopenSignIn(provider.id)}
            onSaved={onSaved}
          />
        ))}
      {renderHub && (
        <ConnectionsHubView {...(connectionsHub ?? DEFAULT_CONNECTIONS_HUB_PANEL_PROPS)} />
      )}
    </div>
  );
}

/** The "Get a key" and "API docs" links of one region. They open only on an explicit click. */
function ProviderKeyLinks({ region }: { readonly region: ProviderRegion }) {
  return (
    <span className="joy-settings-hint-muted joy-provider-key-link">
      <a href={region.keyUrl} target="_blank" rel="noreferrer">
        {SETTINGS_PROVIDER_SIGN_IN.getKey}
      </a>{' '}
      <a href={region.docsUrl} target="_blank" rel="noreferrer">
        {SETTINGS_PROVIDER_SIGN_IN.apiDocs}
      </a>
    </span>
  );
}

function ProviderRouteAccordion({
  provider,
  signInBusy,
  signInDisabled,
  signedIn,
  signInExpired,
  signInMessage,
  signInRemainingMs,
  onSignIn,
  onCancelSignIn,
  onReopenSignIn,
  onSaved,
}: {
  readonly provider: RegistryProvider;
  readonly signInBusy: boolean;
  readonly signInDisabled: boolean;
  /** A saved profile for this provider exists, so the sign-in is already done. */
  readonly signedIn: boolean;
  readonly signInExpired: boolean;
  readonly signInMessage?: string | undefined;
  /** Time left in the wait for the browser, while this provider's sign-in runs. */
  readonly signInRemainingMs?: number | undefined;
  readonly onSignIn: () => void;
  readonly onCancelSignIn: () => void;
  readonly onReopenSignIn: () => void;
  readonly onSaved?: ((profile: DesktopProviderProfile) => void) | undefined;
}) {
  const label = providerLabel(provider.id);
  const regions = apiKeyRegions(provider);
  const [open, setOpen] = useState(false);
  const [apiKeyRegionId, setApiKeyRegionId] = useState<ProviderRegionId | undefined>(
    regions[0]?.id,
  );
  const [modelId, setModelId] = useState('');
  const [availableModels, setAvailableModels] = useState<readonly string[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [saving, setSaving] = useState(false);
  const [apiKeyMessage, setApiKeyMessage] = useState<string | undefined>(undefined);
  const apiKeyRef = useRef<HTMLInputElement>(null);
  const selectedRegion = regions.find((region) => region.id === apiKeyRegionId) ?? regions[0];
  // Only the ChatGPT sign-in card says this: the sign-in cannot make pictures (T-C07).
  const cannotMakePictures =
    provider.signInOnly === true && !generationSupport(provider.id, 'image').supported;
  // The ChatGPT card has no key form of its own: its key links point to the OpenAI provider (T-F09).
  const openAiKeyRegion =
    provider.id === 'chatgpt' ? findRegistryProvider('openai')?.regions[0] : undefined;

  const loadApiKeyModels = async (): Promise<void> => {
    if (selectedRegion === undefined) return;
    const apiKey = apiKeyRef.current?.value ?? '';
    if (apiKey.length === 0) {
      setApiKeyMessage(SETTINGS_PROVIDER_SIGN_IN.apiKeyRequired);
      return;
    }
    setLoadingModels(true);
    setApiKeyMessage(undefined);
    try {
      const listed = await fetchDesktopProviderModels({
        provider: provider.id,
        baseUrl: selectedRegion.baseUrl,
        apiKey,
      });
      const ids = listed.map((item) => item.id).filter(Boolean);
      setAvailableModels(ids);
      if (ids.length > 0 && !ids.includes(modelId)) {
        setModelId(ids[0] ?? '');
      }
      if (ids.length === 0) {
        setApiKeyMessage(SETTINGS_PROVIDER_SIGN_IN.noModelsListed);
      }
    } catch {
      setApiKeyMessage(SETTINGS_PROVIDER_SIGN_IN.couldNotLoadModels);
    } finally {
      setLoadingModels(false);
    }
  };

  const toggle = (): void => {
    if (open && apiKeyRef.current !== null) apiKeyRef.current.value = '';
    setOpen((previous) => !previous);
  };

  const saveApiKey = async (): Promise<void> => {
    setApiKeyMessage(undefined);
    if (selectedRegion === undefined) return;
    const normalizedModelId = modelId.trim();
    if (normalizedModelId === '') {
      setApiKeyMessage(SETTINGS_PROVIDER_SIGN_IN.modelIdRequired);
      return;
    }
    const apiKey = apiKeyRef.current?.value ?? '';
    if (apiKey.length === 0) {
      setApiKeyMessage(SETTINGS_PROVIDER_SIGN_IN.apiKeyRequired);
      return;
    }

    setSaving(true);
    try {
      const profile = await saveDesktopProviderProfile({
        provider: provider.id,
        baseUrl: selectedRegion.baseUrl,
        modelId: normalizedModelId,
        ...(availableModels.length > 0 ? { cachedModels: availableModels } : {}),
        apiKey,
      });
      if (apiKeyRef.current !== null) apiKeyRef.current.value = '';
      setApiKeyMessage(SETTINGS_PROVIDER_SIGN_IN.apiKeySaved);
      onSaved?.(profile);
    } catch {
      setApiKeyMessage(SETTINGS_PROVIDER_SIGN_IN.apiKeySaveFailed);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={'joy-accordion-item' + (open ? ' is-open' : '')}>
      <button
        type="button"
        className="button-secondary joy-accordion-trigger"
        aria-label={SETTINGS_PROVIDER_SIGN_IN.toggleRoutesLabel.replace('{provider}', () => label)}
        aria-expanded={open}
        aria-controls={'joy-provider-routes-' + provider.id}
        onClick={toggle}
      >
        <span className="joy-accordion-trigger-title">
          <ProviderLogo providerId={provider.id} size={18} />
          <span>{label}</span>
        </span>
        <span className="joy-accordion-trigger-meta">
          <span className="joy-accordion-tag">
            {regions.length > 0
              ? SETTINGS_PROVIDER_SIGN_IN.bothRoutesTag
              : SETTINGS_PROVIDER_SIGN_IN.signInOnlyTag}
          </span>
          <span className="joy-accordion-chevron">
            <ChevronDownIcon />
          </span>
        </span>
      </button>

      {open && (
        <div id={'joy-provider-routes-' + provider.id} className="joy-accordion-content">
          {cannotMakePictures && (
            <p className="joy-provider-capability-note">
              {SETTINGS_PROVIDER_SIGN_IN.chatGptCannotMakePictures}
            </p>
          )}
          <section
            className="joy-provider-route"
            aria-label={SETTINGS_PROVIDER_SIGN_IN.apiKeyRouteLabel.replace(
              '{provider}',
              () => label,
            )}
          >
            <h4 className="joy-provider-route-title">
              {SETTINGS_PROVIDER_SIGN_IN.apiKeyRouteTitle}
            </h4>
            {selectedRegion === undefined ? (
              <>
                <p>{SETTINGS_PROVIDER_SIGN_IN.noApiKeyEndpoint}</p>
                {provider.id === 'chatgpt' && (
                  <>
                    <p className="joy-provider-capability-note">
                      {SETTINGS_PROVIDER_SIGN_IN.chatGptApiKeyBilling}
                    </p>
                    {openAiKeyRegion !== undefined && <ProviderKeyLinks region={openAiKeyRegion} />}
                  </>
                )}
              </>
            ) : (
              <div className="joy-settings-form-grid">
                {regions.length > 1 && (
                  <div className="joy-settings-field">
                    <label>
                      <span>
                        {SETTINGS_PROVIDER_SIGN_IN.apiKeyRegionLabel.replace(
                          '{provider}',
                          () => label,
                        )}
                      </span>
                      <select
                        aria-label={SETTINGS_PROVIDER_SIGN_IN.apiKeyRegionLabel.replace(
                          '{provider}',
                          () => label,
                        )}
                        value={selectedRegion.id}
                        onChange={(event) => {
                          const next = regions.find(
                            (region) => region.id === event.currentTarget.value,
                          );
                          if (next === undefined) return;
                          if (apiKeyRef.current !== null) apiKeyRef.current.value = '';
                          setApiKeyRegionId(next.id);
                          setAvailableModels([]);
                          setModelId('');
                          setApiKeyMessage(undefined);
                        }}
                      >
                        {regions.map((region) => (
                          <option key={region.id} value={region.id}>
                            {region.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}

                <div className="joy-settings-field-full joy-settings-field">
                  <label>
                    <span>{SETTINGS_PROVIDER_SIGN_IN.baseUrlLabel}</span>
                    <input
                      aria-label={SETTINGS_PROVIDER_SIGN_IN.baseUrlAriaLabel.replace(
                        '{provider}',
                        () => label,
                      )}
                      type="text"
                      value={selectedRegion.baseUrl}
                      readOnly
                    />
                  </label>
                </div>

                <div className="joy-settings-field">
                  <label>
                    <span>{SETTINGS_PROVIDER_SIGN_IN.apiSecretKeyLabel}</span>
                    <input
                      ref={apiKeyRef}
                      aria-label={SETTINGS_PROVIDER_SIGN_IN.apiKeyAriaLabel.replace(
                        '{provider}',
                        () => label,
                      )}
                      type="password"
                      defaultValue=""
                      autoComplete="off"
                      spellCheck={false}
                      onChange={() => setApiKeyMessage(undefined)}
                      onBlur={() => {
                        if (
                          (apiKeyRef.current?.value.trim().length ?? 0) > 0 &&
                          availableModels.length === 0 &&
                          !loadingModels
                        ) {
                          void loadApiKeyModels();
                        }
                      }}
                    />
                  </label>
                </div>

                <div className="joy-settings-field">
                  <label>
                    <span>{SETTINGS_PROVIDER_SIGN_IN.modelIdLabel}</span>
                    <div className="joy-provider-model-select-row">
                      <select
                        aria-label={SETTINGS_PROVIDER_SIGN_IN.modelIdAriaLabel.replace(
                          '{provider}',
                          () => label,
                        )}
                        value={modelId}
                        required
                        disabled={loadingModels && availableModels.length === 0 && modelId === ''}
                        onChange={(event) => {
                          setModelId(event.currentTarget.value);
                          setApiKeyMessage(undefined);
                        }}
                      >
                        <option value="">
                          {loadingModels
                            ? SETTINGS_PROVIDER_SIGN_IN.loadingModelsOption
                            : availableModels.length > 0
                              ? SETTINGS_PROVIDER_SIGN_IN.chooseModelOption
                              : SETTINGS_PROVIDER_SIGN_IN.fetchModelsWithKeyOption}
                        </option>
                        {modelId !== '' && !availableModels.includes(modelId) && (
                          <option value={modelId}>{modelId}</option>
                        )}
                        {availableModels.map((id) => (
                          <option key={id} value={id}>
                            {id}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="button-secondary agent-slot-refresh-btn"
                        disabled={loadingModels || saving}
                        onClick={() => void loadApiKeyModels()}
                        aria-label={SETTINGS_PROVIDER_SIGN_IN.fetchModelsAriaLabel.replace(
                          '{provider}',
                          label,
                        )}
                        title={SETTINGS_PROVIDER_SIGN_IN.fetchModelsTooltip}
                      >
                        <RefreshIcon />
                      </button>
                    </div>
                  </label>
                </div>

                <div className="joy-settings-field-full joy-card-footer joy-card-footer-split">
                  <ProviderKeyLinks region={selectedRegion} />

                  <button
                    type="button"
                    className="button-primary button-sm"
                    disabled={saving}
                    onClick={() => void saveApiKey()}
                  >
                    {SETTINGS_PROVIDER_SIGN_IN.saveApiKey}
                  </button>
                </div>
                {apiKeyMessage !== undefined && (
                  <p role="status" className="joy-settings-field-full">
                    {apiKeyMessage}
                  </p>
                )}
              </div>
            )}
          </section>

          <section
            className="joy-provider-route"
            aria-label={SETTINGS_PROVIDER_SIGN_IN.oauthRouteLabel.replace(
              '{provider}',
              () => label,
            )}
          >
            <h4 className="joy-provider-route-title">
              {SETTINGS_PROVIDER_SIGN_IN.oauthRouteTitle}
            </h4>
            {signedIn && (
              <p className="joy-provider-signed-in">{SETTINGS_PROVIDER_SIGN_IN.signedInLine}</p>
            )}
            {signInExpired && <p role="status">{SETTINGS_PROVIDER_SIGN_IN.signInExpiredLine}</p>}
            <button
              type="button"
              className="button-secondary button-sm joy-provider-sign-in-btn"
              disabled={signInDisabled || saving}
              onClick={onSignIn}
            >
              {(signInBusy
                ? SETTINGS_PROVIDER_SIGN_IN.signInButtonBusy
                : signedIn || signInExpired
                  ? SETTINGS_PROVIDER_SIGN_IN.signInAgainButton
                  : SETTINGS_PROVIDER_SIGN_IN.signInButton
              ).replace('{provider}', () => label)}
            </button>
            {signInBusy && signInRemainingMs !== undefined && (
              <div className="joy-provider-sign-in-waiting">
                <p role="status">
                  {SETTINGS_PROVIDER_SIGN_IN.waitingForBrowser.replace('{time}', () =>
                    formatSignInCountdown(signInRemainingMs),
                  )}
                </p>
                <button type="button" className="button-secondary" onClick={onReopenSignIn}>
                  {SETTINGS_PROVIDER_SIGN_IN.openSignInPageAgain}
                </button>
                {provider.id === 'chatgpt' && <CopyChatGptLink />}
                <button type="button" className="button-secondary" onClick={onCancelSignIn}>
                  {SETTINGS_PROVIDER_SIGN_IN.cancelSignIn}
                </button>
              </div>
            )}
            <p className="joy-provider-risk-notice">{SETTINGS_PROVIDER_SIGN_IN.oauthRiskNotice}</p>
            {signInMessage !== undefined && <p role="status">{signInMessage}</p>}
          </section>
        </div>
      )}
    </div>
  );
}
