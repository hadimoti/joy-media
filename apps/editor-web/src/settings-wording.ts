import type { AgentExecutionMode, ToolCapability } from '@joy-media/agent-tools';

/**
 * The wording of the Joy Code Settings dialog, in plain English.
 *
 * Every word the dialog shows lives here: the pages, the modes, the labels,
 * the notices and the refusals. The dialog reads them from this one file, so
 * the wording can be read in one place, checked against the table in
 * `docs/qa/v1.1.1/SETTINGS-WORDING.md`, and held by a test that keeps a
 * snapshot of it.
 *
 * The words are sentence case and free of jargon: no "workspace", no
 * "vault", no "probe", no "BYOK".
 *
 * Two rules the words must keep:
 *
 * 1. They say what the code does. The cost number is the point at which
 *    JOY Media asks, not a cap on the run, so the words say exactly that.
 * 2. Nothing here is a secret, a key or a token.
 */

/** The five pages of the dialog, in the order the list on the left shows them. */
export const SETTINGS_PAGE_IDS = [
  'models',
  'execution',
  'experience',
  'permissions',
  'diagnostics',
] as const;

/** The page a settings dialog is showing. */
export type SettingsPageId = (typeof SETTINGS_PAGE_IDS)[number];

/** What one page of the dialog says about itself. */
export interface SettingsPageWording {
  /** The name in the list on the left. */
  readonly name: string;
  /** The small line above the heading. */
  readonly kicker: string;
  /** The heading on the right. */
  readonly title: string;
  readonly description: string;
}

/** The five pages, in plain words. */
export const SETTINGS_PAGES: Readonly<Record<SettingsPageId, SettingsPageWording>> = {
  models: {
    name: 'AI models',
    kicker: 'Models and connections',
    title: 'AI models',
    description: 'Choose the model Joy Code uses, and the service and key it connects with.',
  },
  execution: {
    name: 'Safety and limits',
    kicker: 'How much Joy Code does on its own',
    title: 'Safety and limits',
    description:
      'Choose how much Joy Code does on its own, and when it should ask you before it spends.',
  },
  experience: {
    name: 'Live preview',
    kicker: 'What you see while it works',
    title: 'Live preview',
    description: 'Choose whether you see a live preview on the canvas while Joy Code works.',
  },
  permissions: {
    name: 'Tools and permissions',
    kicker: 'What Joy Code may change',
    title: 'Tools and permissions',
    description: 'Choose what Joy Code is allowed to read and change.',
  },
  diagnostics: {
    name: 'Media support check',
    kicker: 'Graphics and media support',
    title: 'Media support check',
    description:
      'Check that your computer draws the picture, and that the model understands pictures, sound and video.',
  },
};

/** The dialog itself: its title and frame. */
export const SETTINGS_DIALOG = {
  title: 'Joy Code Settings',
  subtitle: 'Models, safety and permissions',
  categoriesLabel: 'Categories',
  categoriesNavLabel: 'Settings categories',
  closeLabel: 'Close settings',
  doneLabel: 'Done',
} as const;

/** What one way of working says. */
export interface SettingsModeWording {
  /** The name on the card. */
  readonly name: string;
  /** One sentence saying what this mode does. */
  readonly sentence: string;
}

/**
 * The four ways Joy Code can work. The default one says so, and only that
 * one does.
 */
export const SETTINGS_MODES: Readonly<Record<AgentExecutionMode, SettingsModeWording>> = {
  'suggest-only': {
    name: 'Suggest only',
    sentence:
      'Joy Code writes out what it would change and waits for you, and it never touches your project by itself.',
  },
  'preview-and-approve': {
    name: 'Preview and approve (default)',
    sentence: 'Joy Code shows the change in the editor first, and only makes it when you say yes.',
  },
  'auto-apply-low-risk': {
    name: 'Apply safe changes',
    sentence:
      'Joy Code applies small, reversible changes such as cuts and trims on its own, and asks before anything bigger.',
  },
  'full-auto-limited': {
    name: 'Work on its own',
    sentence:
      'Joy Code works through a whole task on its own, and asks you first when one step may cost more than your limit.',
  },
};

/**
 * The cost number.
 *
 * The code does not stop a run when it goes over this number. The number is
 * the auto-approval threshold of "Work on its own": the approval engine
 * looks at the estimate of each step, and a step that may cost more than
 * this is sent to you for approval. The words say exactly that, and nothing
 * more.
 */
export const SETTINGS_BUDGET = {
  title: 'When to ask you about cost',
  /** `{amount}` is the estimated cost threshold for one step. */
  tag: 'Ask above {amount} for one step',
  field: 'Ask me before a step that may cost more than this (USD)',
  hint: 'In "Work on its own", JOY Media asks for your approval when one step of a run may cost more than this. It is not a limit on what a whole run may spend. Prices are estimates from the provider. JOY Media itself charges nothing.',
} as const;

/** The global project-content privacy policy, independent of the QC frame-only switch. */
export const SETTINGS_PRIVACY = {
  title: 'Privacy',
  field: 'Local-only mode',
  on: 'Local-only on',
  off: 'Local-only off',
  hint: 'Block new model-assisted requests and remote media reviews from Joy Code. Requests already sent may finish. Local editing stays available.',
} as const;

/**
 * The quality check: how many pictures a check may send, how many a run may send, and how many fix
 * rounds it may make. The numbers are limits on what is sent to a model, not a price.
 */
export const SETTINGS_QUALITY_CHECK = {
  title: 'Quality check',
  /** `{frameCount}` and `{fixRoundCount}` use the right singular or plural form. */
  tag: '{frameCount} per check · {fixRoundCount}',
  intro:
    'Set how many pictures a quality check may send to a model and how many fix rounds a run may use.',
  framesPerCheckLabel: 'Frames per check',
  framesPerCheckHint: 'Maximum pictures in one check. Choose 1 to 16.',
  framesPerRunLabel: 'Frames per run',
  framesPerRunHint: 'Maximum pictures across all checks in one run. Choose 12 to 48.',
  fixRoundsLabel: 'Fix rounds',
  fixRoundsHint: 'Maximum times a run can fix issues and check again. Choose 1 to 3.',
  neverRemoteLabel: 'Never send frames to a remote model',
  neverRemoteHint: 'Keeps quality check pictures on this PC.',
} as const;

/**
 * The notice that summarizes saved picture settings and the connected provider and model.
 */
export const SETTINGS_FRAME_PRIVACY_NOTICE = {
  title: 'Quality check privacy notice',
  /** `{perCheck}`, `{perRun}`, `{provider}` and `{model}` are filled in. */
  withModel:
    'The quality check can send up to {perCheck} pictures per check and {perRun} per run to {provider} ({model}).',
  noModel: 'No model is connected. Connect a model to review pictures.',
  neverRemote: 'Keeps quality check pictures on this PC.',
  localOnly: 'Local-only mode keeps quality check pictures on this PC.',
  remoteApproval: 'JOY Media asks before sharing pictures with a remote model.',
} as const;

/** Where the settings and the keys are kept. */
export const SETTINGS_STORAGE = {
  savedNote: 'Saved on this computer',
  keyNote: 'Your keys are stored encrypted on this PC.',
  footer: 'Saved on this computer. Your keys are stored encrypted on this PC.',
} as const;

/** The check that tells whether the model understands media. */
export const SETTINGS_MEDIA_CHECK = {
  modelsTitle: 'Media support check',
  modelsHint:
    'Sends three tiny test clips, never your project or media. Your provider may charge for them.',
  checkedTag: 'Checked',
  notCheckedTag: 'Not checked yet',
  diagnosticsTitle: 'Does the model understand media?',
  diagnosticsHint: 'Checks whether the model you chose understands pictures, sound and video.',
  notCheckedYet: 'Not checked yet for this model.',
  configuredModel: 'Configured model:',
  imageLabel: 'Image',
  audioLabel: 'Audio',
  videoLabel: 'Video',
  supported: 'Supported',
  unavailable: 'Unavailable',
  check: 'Check media support',
  checking: 'Checking media support…',
  checkingShort: 'Checking…',
  invalidResult:
    'Media support check returned an invalid result. Reconnect the model and try again.',
  couldNotComplete:
    'Media support check could not be completed. Reconnect the model and try again.',
  /** `{model}` is the model that was checked. */
  completeFor: 'Media support check complete for {model}.',
} as const;

/** What Joy Code may change. */
export const SETTINGS_TOOLS = {
  title: 'What Joy Code may change',
  /** `{allowed}` and `{total}` are the two numbers of the count. */
  allowedTag: '{allowed} of {total} allowed',
  /** The name of each permission, in plain words. */
  names: {
    'timeline.read': 'Read the timeline',
    'timeline.write': 'Change the timeline',
    'assets.read': 'Read your media',
    'assets.import': 'Bring in new media',
    'filesystem.read': 'Read files on this PC',
    'filesystem.write': 'Save files on this PC',
    'provider.generate': 'Generate media with AI',
    'provider.spend': 'Use paid provider services',
    'render.preview': 'Render previews',
    'export.write': 'Export files',
    'project.overwrite': 'Overwrite the project',
    'plugin.invoke': 'Run plugins',
  } satisfies Readonly<Record<ToolCapability, string>>,
} as const;

/** The live preview page. */
export const SETTINGS_LIVE_PREVIEW = {
  title: 'What you see while Joy Code works',
  switchLabel: 'Show what Joy Code is doing on the canvas while it works',
} as const;

/** The page that says how the computer is doing. */
export const SETTINGS_DIAGNOSTICS = {
  hardwareTitle: 'Graphics and acceleration',
  accelerationTag: 'Hardware acceleration is on',
  graphicsCard: 'Graphics card',
  graphicsCardName: 'NVIDIA GeForce RTX 5070 Ti',
  drawingMethod: 'Renderer',
  drawingMethodName: 'ANGLE D3D11',
  mediaFolder: 'Your media folder',
  mediaFolderHint: 'See the Asset Library settings',
  backgroundWorker: 'Background service',
  backgroundWorkerName: 'JOY Media background service',
} as const;

/** The models page: the connection, the key, the models and the check. */
export const SETTINGS_MODELS = {
  browseButton: 'Browse models and connections',
  connectionsTitle: 'Connections',
  presetTitle: 'Your own API key',
  noModel: 'No model connected',
  activeModel: 'Active: {model}',
  readyToEdit: 'Ready to edit your project',
  briefOnly: "Can plan, but can't edit the project",
  connectBelow: 'Connect a model below to start.',
  connectionFailed: 'Connection failed. See the details below.',
  /** The status banner when the provider's usage limit was reached, in place of connectionFailed. */
  usageLimitReached: 'Usage limit reached',
  savedConnections: 'Saved connections',
  legacyProfile: 'Old connection, no longer used',
  keyUnreadable: 'Saved key could not be read. Enter it again.',
  keyConfirmAgain: 'Enter the key again to confirm this connection.',
  disconnect: 'Disconnect',
  useButton: 'Use',
  laterButton: 'Later',
  working: 'Working…',
  signInAgain: 'Sign in again',
  signOutAndRevoke: 'Sign out and remove access',
  removeChatGptLabel: 'Remove ChatGPT profile locally',
  /** `{profile}` is the name of the saved connection. */
  removeProfileLabel: 'Remove {profile} profile',
  connectionTitle: 'Connection and sign-in',
  providerTagNone: 'No provider',
  providerTagOpenRouter: 'OpenRouter',
  yourOwnEndpoint: 'Custom connection',
  providerLabel: 'Provider',
  chooseProvider: 'Choose a provider',
  openRouterOption: 'OpenRouter (your own key)',
  otherProviderOption: 'Another provider (OpenAI compatible)',
  regionLabel: 'Region',
  getKeyAt: 'Get a key at',
  connectionNameLabel: 'Name this connection (optional)',
  connectionNamePlaceholder: 'e.g. My OpenRouter, Local Ollama',
  serviceAddressLabel: 'Service address (base URL)',
  serviceAddressPlaceholder: 'https://...',
  keyLabel: 'Your API key',
  savedKeyPlaceholder: '•••••••••••••••• (Leave blank to keep saved)',
  keyPlaceholder: 'sk-...',
  customEndpointConsent:
    'I understand that custom services may log requests according to their own policy.',
  modelIdLabel: 'Model ID',
  modelIdName: 'Model ID',
  modelIdPlaceholder: 'provider/model',
  chooseModelOption: 'Choose a model',
  clickFindModelsOption: 'Click Find models to load list',
  showModelList: 'Show model list',
  hideModelList: 'Hide model list',
  findModelsTooltip: 'Find the models this service offers',
  findingModels: 'Finding models…',
  findModels: 'Find models',
  lookAgain: 'Refresh list',
  lookAgainName: 'Refresh model list',
  lookAgainTitle: 'Ask this service for its models again',
  connect: 'Connect model',
  connecting: 'Connecting…',
  clearConnection: 'Clear connection',
  modelsTitle: 'Models found on this service',
  modelsReady: '{count} models ready',
  openToFind: 'Open to find models',
  modelsHint: 'Choose a model to fill in the model ID, or type a word to filter the list.',
  checkingAgain: 'Refreshing…',
  lookingForModels: 'Looking for models…',
  noModelsYet:
    'No models yet. Enter the service address and your key above, then choose Find models.',
  noModelMatches: 'No model matches that filter.',
  filterPlaceholder: 'Filter models (e.g. free, sonnet, 4o)...',
  filterAll: 'All',
  filterFree: 'Free',
  filterClaude: 'Claude',
  filterGpt: 'GPT',
  browserOnly: 'Live model discovery requires Joy Media Desktop.',
  /** The line on a saved connection card, from the generation flags of its provider (T-C07). */
  canMakeBoth: 'Can make: pictures and videos',
  canMakePictures: 'Can make: pictures',
  canMakeVideos: 'Can make: videos',
} as const;

/**
 * The line that says what a provider can make in JOY Media (T-C07). Returns nothing when it can make neither, so a card
 * with no generation shows no line at all.
 */
export function canMakeLabel(pictures: boolean, videos: boolean): string | undefined {
  if (pictures && videos) return SETTINGS_MODELS.canMakeBoth;
  if (pictures) return SETTINGS_MODELS.canMakePictures;
  if (videos) return SETTINGS_MODELS.canMakeVideos;
  return undefined;
}

/** The desktop-only agent slots shown at the top of the models page. */
export const SETTINGS_AGENT_SLOTS = {
  sectionLabel: 'Agent slots',
  desktopNote: 'Agent slots are set up in the desktop app.',
  loadFailure: 'Agent slots are unavailable: {reason}',
  accountLabel: 'ChatGPT subscription',
  accountDisconnected: 'ChatGPT is not connected.',
  accountConnected: 'ChatGPT is connected.',
  connectChatGpt: 'Connect ChatGPT',
  signInWithChrome: 'Sign in with Chrome (Default)',
  chromeSignInIncomplete:
    'Chrome sign-in did not finish. Check your existing Chrome Default profile or use the regular sign-in button.',
  logInAgain: 'Sign in again',
  logOut: 'Sign out',
  slotLabel: '{label} slot',
  workhorseSlotLabel: 'Active model',
  creativeSlotLabel: 'Creative model',
  profileLabel: 'Provider profile',
  profileAriaLabel: '{label} profile',
  notSet: 'Not set',
  modelLabel: 'Model',
  modelAriaLabel: '{label} model',
  chooseModel: 'Choose a model',
  savedModel: '{model} (saved)',
  chooseFromList: 'Choose from the list',
  typeModelId: 'Type a model ID',
  refreshModels: 'Refresh models',
  instructionsLabel: 'Instructions',
  instructionsAriaLabel: '{label} instructions',
  effortLabel: 'Effort level',
  effortAriaLabel: '{label} effort level',
  effortAuto: 'Auto',
  effortLow: 'Low',
  effortMedium: 'Medium',
  effortHigh: 'High',
  effortCustom: 'Custom',
  saveSlot: 'Save {label}',
  useForAgent: 'Use for agent',
  signInOpening: 'Opening ChatGPT in your browser to sign in…',
  signInSucceeded: 'ChatGPT is connected.',
  signInAgainSucceeded: 'ChatGPT signed in again.',
  signInFailed: 'ChatGPT sign-in did not complete: {reason}',
  logOutConfirmation:
    'Sign out of ChatGPT? JOY Media revokes this connection, and the Workhorse slot stays empty until you connect again.',
  loggingOut: 'Signing out of ChatGPT…',
  loggedOut: 'Signed out of ChatGPT. The connection was removed.',
  logOutFailed: 'ChatGPT did not confirm sign-out, so the connection was kept: {reason}',
  readingModels: 'Reading the models this profile offers…',
  noModels: 'This profile offers no models. Type a model ID.',
  readingModelsFailed: 'The models could not be read: {reason}',
  saved: '{label} saved.',
  saveFailed: '{label} was not saved: {reason}',
  needsProfileAndModel: 'Save {label} with a profile and a model first.',
  isCurrentAgentConnection: '{label} is the connection the agent uses now.',
} as const;

/** Sign-in routes and API-key fields inside the provider panel. */
export const SETTINGS_PROVIDER_SIGN_IN = {
  oauthRiskNotice:
    'Sign-in uses a public app ID from another tool, and the provider may stop it at any time. An API key is the dependable way to connect.',
  signedIn: 'Signed in to {provider}.',
  waitingForBrowser: 'Waiting for the browser. {time} left.',
  openSignInPageAgain: 'Open the sign-in page again',
  cancelSignIn: 'Cancel',
  signInCancelled: 'Sign-in cancelled. You can start again.',
  signInTimedOut: 'The {provider} sign-in ran out of time. Sign in again to start over.',
  signInFailed: 'The {provider} sign-in did not complete.',
  modelIdRequired: 'Enter a model ID before saving.',
  apiKeyRequired: 'Enter an API key before saving.',
  apiKeySaved: 'API key saved on this computer.',
  apiKeySaveFailed: 'API key could not be saved. Check the fields and try again.',
  toggleRoutesLabel: 'Toggle {provider} connection routes',
  bothRoutesTag: 'API key + Sign-in',
  signInOnlyTag: 'Sign-in only',
  oauthRouteLabel: '{provider} OAuth route',
  oauthRouteTitle: 'Sign-in',
  signInButton: 'Sign in with {provider}',
  signInButtonBusy: 'Sign in with {provider}…',
  /** Shown on the sign-in route once a saved profile for the provider exists. */
  signedInLine: 'Signed in.',
  signInExpiredLine: 'The saved access token has expired. Sign in again to reconnect.',
  /** The sign-in button's label once a saved profile for the provider exists. Same action as "Sign in with". */
  signInAgainButton: 'Sign in again',
  apiKeyRouteLabel: '{provider} API-key route',
  apiKeyRouteTitle: 'API key',
  noApiKeyEndpoint:
    'This provider does not offer an API key connection here. OpenAI API keys remain under the separate OpenAI provider.',
  apiKeyRegionLabel: '{provider} API key region',
  baseUrlLabel: 'OpenAI-compatible base URL',
  baseUrlAriaLabel: '{provider} API key base URL',
  getKey: 'Get a key',
  apiDocs: 'API docs',
  apiSecretKeyLabel: 'API Secret Key',
  apiKeyAriaLabel: '{provider} API key',
  modelIdLabel: 'Model ID',
  modelIdAriaLabel: '{provider} Model ID',
  loadingModelsOption: 'Loading models…',
  chooseModelOption: 'Choose a model',
  fetchModelsWithKeyOption: 'Fetch models with API key',
  fetchModelsAriaLabel: 'Fetch {provider} models',
  fetchModelsTooltip: 'Fetch models',
  noModelsListed: 'No models were listed for this API key.',
  couldNotLoadModels: 'Could not load models from this endpoint.',
  saveApiKey: 'Save API key',
  /** On the ChatGPT card: the sign-in cannot make pictures, so the user is pointed to MiniMax or a key (T-C07). */
  chatGptCannotMakePictures: 'ChatGPT sign-in cannot make pictures. Use MiniMax or an API key.',
  /** On the ChatGPT card: an OpenAI API key is a separate purchase from the ChatGPT plan (T-F09). */
  chatGptApiKeyBilling: 'An OpenAI API key is billed separately from ChatGPT.',
} as const;

/**
 * Everything the dialog says when it answers, refuses or reports.
 *
 * These are the notices and the refusals. They are plain sentences, and they
 * are kept here with the rest of the wording.
 */
export const SETTINGS_MESSAGES = {
  profilesDidNotLoad: 'The saved profiles did not load in time.',
  profilesUnreadable:
    'The saved profiles could not be read. Close and reopen settings to try again.',
  profilesLoading: 'The saved profiles are still loading.',
  slotNotReady: 'This agent slot cannot run yet. Save it with a profile and a model.',
  chooseProviderBeforeDiscovery: 'Choose a provider before discovering models.',
  chooseProviderBeforeConnect: 'Choose a provider before connecting.',
  ambiguousEndpoint:
    'More than one saved profile uses this service address. Choose one in the list first.',
  consentBeforeDiscovery: 'Enter the custom-provider acknowledgement before discovering models.',
  consentBeforeConnect: 'Enter the custom-provider acknowledgement before connecting.',
  acknowledgeEndpoint: 'Acknowledge this custom connection before connecting.',
  keyForOtherEndpoint:
    'The key was entered for a different provider or service address. Enter it again.',
  keyAgain: 'Enter the API key again to confirm this connection.',
  keyAgainThenConnect: 'Enter the API key again to confirm this connection, then connect.',
  baseUrlBeforeDiscovery: 'Please enter a Base URL before discovering models',
  discoveryFailed: 'Could not find models at this service address.',
  connectionFailed: 'The connection failed.',
  configureFailed: 'Unable to configure connection',
  providerNoToolLoop: 'The provider responded, but JOY could not use its tool loop.',
  connectedReady: 'Connected successfully. JOY is ready to edit in this session.',
  connectedBriefOnly:
    'Connected successfully in plan-only mode. Creative Brief is ready in this session.',
  /** `{reason}` is why the connection failed. */
  connectionFailedWith: 'Connection failed: {reason}',
  savedKeyOtherEndpoint:
    'The saved API key belongs to a different provider or service address. Enter a new API key to connect.',
  apiKeyRequired: 'API key is required.',
  modelIdRequired: 'Model ID is required.',
  baseUrlRequired: 'Base URL is required.',
  profileNotReadBack: 'The saved profile could not be read back. Try connecting again.',
  connectionNotSaved: 'This connection could not be saved in the desktop app.',
  removeChatGptConfirm:
    'Remove this ChatGPT connection from JOY Media without revoking its authorization? This does not revoke access in ChatGPT.',
  removeLabel: 'Remove',
  removeFailed: 'Could not remove the saved profile.',
  reauthorized: 'ChatGPT connection reauthorized.',
  reauthorizeFailed: 'ChatGPT reauthorization did not complete.',
  signOutConfirm:
    'Sign out of this ChatGPT connection and revoke its saved authorization? JOY Media will remove the saved profile after ChatGPT confirms revocation.',
  signOutLabel: 'Sign out',
  revoked: 'ChatGPT authorization revoked and the saved connection was removed.',
  signOutFailed: 'ChatGPT could not confirm sign-out.',
  removeLocallyLabel: 'Remove locally',
  removeLocallyConfirm:
    'Remove this connection from JOY Media locally without revoking it? This does not revoke access in ChatGPT.',
  removedLocally: 'ChatGPT connection removed locally. This did not revoke access in ChatGPT.',
  removeLocallyFailed: 'Could not remove the saved profile locally.',
  connectionCleared: 'Connection cleared. Your API key was removed from this page session.',
  /** `{items}` is the list of what is still missing. */
  missingItems: 'Enter {items} before connecting.',
  missingKeyAgain: 'the API key again to confirm this connection',
  missingNewKey:
    'a new API key because the saved key belongs to a different provider or service address',
  missingAnyKey: 'an API key',
  missingModelId: 'a model ID',
  missingBaseUrl: 'a base URL',
  missingConsent: 'the custom-provider acknowledgement',
} as const;

/** Fills `{amount}` in the cost tag. */
export function budgetTag(amount: string): string {
  return SETTINGS_BUDGET.tag.replace('{amount}', `$${amount}`);
}

/** Fills `{allowed}` and `{total}` in the count of the tools list. */
export function allowedToolsTag(allowed: number, total: number): string {
  return SETTINGS_TOOLS.allowedTag
    .replace('{allowed}', String(allowed))
    .replace('{total}', String(total));
}

/** Fills `{count}` in the number of models that were found. */
export function modelsReadyTag(count: number): string {
  return SETTINGS_MODELS.modelsReady.replace('{count}', String(count));
}

/** Fills `{model}` in the message of a finished media check. */
export function mediaCheckComplete(model: string): string {
  return SETTINGS_MEDIA_CHECK.completeFor.replace('{model}', model);
}

/** Fills `{reason}` in the message of a failed connection. */
export function connectionFailedMessage(reason: string): string {
  return SETTINGS_MESSAGES.connectionFailedWith.replace('{reason}', reason);
}

/** Fills `{profile}` in the name of the button that removes a saved connection. */
export function removeProfileLabel(profile: string): string {
  return SETTINGS_MODELS.removeProfileLabel.replace('{profile}', profile);
}

/** Fills `{items}` in the message that says what is still missing. */
export function missingItemsMessage(items: string): string {
  return SETTINGS_MESSAGES.missingItems.replace('{items}', items);
}

function countLabel(count: number, singular: string): string {
  return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

/** Fills the quality-check tag with singular or plural counts. */
export function qualityCheckTag(perCheck: number, rounds: number): string {
  return SETTINGS_QUALITY_CHECK.tag
    .replace('{frameCount}', () => countLabel(perCheck, 'frame'))
    .replace('{fixRoundCount}', () => countLabel(rounds, 'fix round'));
}

/** Fills saved limits, provider and model into the quality check notice. */
export function framePrivacyNoticeWithModel(
  perCheck: number,
  perRun: number,
  provider: string,
  model: string,
): string {
  return SETTINGS_FRAME_PRIVACY_NOTICE.withModel
    .replace('{perCheck}', () => String(perCheck))
    .replace('{perRun}', () => String(perRun))
    .replace('{provider}', () => provider)
    .replace('{model}', () => model);
}

/** Subtle explanation shown under empty Active/Creative slots while a local ACP harness is active. */
export function acpEmptySlotsOverrideExplanation(acpLabel?: string): string {
  const harness = acpLabel?.trim() || 'Your active local coding harness';
  return `${harness} (ACP) is active and overrides these saved provider slots. You can leave them empty while using ACP, or save provider presets here without changing ACP.`;
}

/** Label for the quick-jump action in Connections that reveals Local Coding Harnesses (ACP). */
export function acpQuickJumpButtonLabel(): string {
  return 'Local Harnesses (ACP)';
}

/** Status line in AI models banner when an ACP harness is selected while Local-only mode is on. */
export function acpPausedByLocalOnlyBannerStatus(): string {
  return 'Local-only mode is on (ACP paused)';
}

/** Formats the active local ACP route label shown in Telegram Continuation settings. */
export function formatTelegramAcpRouteLabel(routeLabel: string): string {
  return `${routeLabel} (ACP)`;
}

/** Explains readiness and usage implications for an active ACP route in Telegram Continuation settings. */
export function formatTelegramAcpRouteDetail(options: {
  readonly readiness: 'ready' | 'needs-auth' | 'unavailable' | 'unverified';
  readonly reason?: string | undefined;
}): string {
  if (options.readiness === 'needs-auth') {
    return (
      options.reason?.trim() ||
      'Sign in to this local coding harness before sharing conversations to Telegram.'
    );
  }
  if (options.readiness === 'unavailable') {
    return (
      options.reason?.trim() ||
      'This local coding harness cannot run Telegram continuation right now.'
    );
  }
  if (options.readiness === 'unverified') {
    return options.reason?.trim() || 'Checking local coding harness sign-in and Telegram support.';
  }
  return (
    options.reason?.trim() ||
    'Ready for Telegram continuation and timeline editing. Control edit approvals with /approve in Telegram.'
  );
}
