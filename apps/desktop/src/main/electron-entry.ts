/**
 * Real Electron main-process entrypoint. This file is intentionally thin: it only wires
 * the `electron` module to the pure, unit-tested modules in this directory. Nothing here
 * has its own unit-test coverage — verifying it requires an actual Electron runtime.
 * `pnpm --filter @joy-media/desktop test:smoke` (wave 9, `--smoke` branch below) launches this
 * file under the real Electron binary as a headless runtime check; see
 * docs/joy-media-final-migration-progress.md for what that does and does not prove.
 *
 * Do not add business logic here. Add it to a testable sibling module and call it from
 * here instead.
 */
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  net,
  powerMonitor,
  protocol,
  safeStorage,
  session,
  shell,
} from 'electron';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path, { dirname, extname, join } from 'node:path';
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { isSafeLocalPathSyntax } from '../file-boundary.js';
import {
  isManagedProfileArgument,
  selectManagedDesktopProfile,
} from './managed-desktop-profile.js';
import { consumeFreshDesktopProfile } from './fresh-profile-provenance.js';
import { createFolderSpeechSource } from '../jobs/folder-speech-source.js';
import { spawn } from 'node:child_process';
import { parseProjectDeepLink } from '../deep-link.js';
import { createFileRegistry } from './file-registry.js';
import { buildContextMenuDescriptors } from './context-menu-builder.js';
import { createHostHealth, createWorkerSupervisor } from './worker-supervisor.js';
import { resolveWorkerEntry } from './worker-entry.js';
import { HEADLESS_RENDER_ARGUMENT, startHeadlessRender } from './headless-render.js';
import { executeNativeLiveHeadlessRender } from './live-headless-render.js';
import { installGpuEncodeFallback } from './gpu-encode-fallback.js';
import { localMediaResponse } from './local-media-response.js';
import { createIpcHandlers, dispatchIpcRequest } from './ipc-handlers.js';
import { createStorageFlushController } from './storage-flush.js';
import {
  dispatchProfileSettingsBridge,
  isProfileSettingsMainFrame,
  profileSettingsBridgeFailure,
} from './profile-settings-bridge.js';
import { AgentRequestRegistry, cancelWhenPageGoes } from './agent-requests.js';
import { WaveformPeakCache } from './waveform-peak-cache.js';
import { createWaveformPeakIpc } from './waveform-peak-ipc.js';
import { createProjectWaveformResolver } from './project-waveform-source.js';
import {
  createPairedTitleBridge,
  isPairedTitleMainFrame,
  withInspectionTimeout,
} from './paired-title-bridge.js';
import { readPreparedPlan } from './prepared-plan-import.js';
import { resolvePackagedPairedTitleCli } from './paired-title-action.js';
import { registerJoyProtocol } from './protocol-registration.js';
import type { IpcRequest } from '../ipc.js';
import {
  ACP_STREAM_EVENT_CHANNEL,
  AGENT_STREAM_EVENT_CHANNEL,
  isAcpChannel,
  isApprovedProjectHeadChannel,
  isJoyCodeSessionChannel,
  isStockChannel,
  isTelegramChannel,
  PAIRED_TITLE_CHANNEL,
  SAVED_FOLDER_ORIGINAL_CHANNEL,
  TELEGRAM_CHANNEL_REQUEST_EVENT,
  TELEGRAM_STATUS_EVENT,
  WAVEFORM_PEAK_READ_CHANNEL,
  WAVEFORM_PEAK_CANCEL_CHANNEL,
} from '../ipc.js';
import { createTelegramGateway } from './telegram/gateway.js';
import { CodingSessionManager } from './coding/index.js';
import {
  attachTelegramEditorWindowLifecycle,
  createTrustedMainWindowDelivery,
  isElectronObjectDestroyedError,
} from './trusted-window-delivery.js';
import { createJoyAcpBridge } from './acp/joy-acp-bridge.js';
import { createAcpDailiesBroker, handleAcpPeekProtocolRequest } from './acp/acp-dailies-broker.js';
import {
  createVerifiedExportRegistry,
  type VerifiedExportRecord,
} from './acp/verified-export-registry.js';
import {
  attachDesktopSkillWindowLifecycle,
  createLiveProjectHeadRpcExecutor,
  matchesActiveProjectAlias,
  stageLiveMcpFolderAsset,
  startJoyLiveMcpBridge,
  type DesktopSkillWindowLifecycle,
  type JoyLiveMcpBridge,
  type LiveHeadlessRenderInput,
  type LiveProjectHeadLike,
} from './acp/joy-live-mcp-bridge.js';
import { createDesktopSkillCoordinator } from './agent-skill-session.js';
import { isAllowedEditorOrigin, originOfPageUrl } from '../origin-policy.js';
import { writeSupportReport } from './support-report.js';
import { createVoiceoverPermission, installVoiceoverPermission } from './voiceover-permission.js';
import {
  DEV_LOADING_BAR_MS,
  DEV_RENDERER_RETRY_MS,
  DEV_RENDERER_URL,
  PACKAGED_RENDERER_SCHEME,
  buildMainWindowOptions,
  PACKAGED_SPLASH_BAR_MS,
  createPackagedLoadingGate,
  createPackagedSplashGate,
  devLoadingPageHtml,
  presentMainWindow,
  resolveRendererTarget,
  isWindowMaximizedOrFullscreen,
  toggleWindowFullscreen,
  toggleWindowMaximize,
} from './window.js';
import { registerShutdownHooks } from './shutdown.js';
import { resolveDesktopPaths } from '../store/paths.js';
import { LocalDatabase } from '../store/local-database.js';
import { SqliteProjectFolderCatalog } from '@joy-media/project-persistence/desktop';
import { fetchStockPreviewByToken } from '@joy-media/project-persistence/stock-providers';
import { stockPreviewCorsHeaders, stockPreviewErrorResponse } from './stock-preview-origin.js';
import { createProjectDirectoryPicker } from './project-directory-picker.js';
import { desktopProjectFoldersDirectory } from '../store/project-folder-location.js';
import {
  startProjectFolderWorker,
  startProjectFolderPackageWorker,
  createProjectFolderPorts,
  createProjectFolderControl,
} from '../store/project-folder-service.js';
import { createJobOrchestrator } from '../jobs/job-orchestrator.js';
import { startLocalJobApi, type LocalJobApi } from '../jobs/local-job-api.js';
import { localWorkerEnv } from '../jobs/worker-env.js';
import { createLocalOriginalWriter } from './local-originals.js';
import { createMediaChannelHandlers } from './media-channel.js';
import { resolveDefaultExportDirectory } from './native-verified-export.js';
import { createNativeFolderPackageImport } from './native-folder-package-import.js';
import { createDroppedMediaImportService } from './dropped-media-import.js';
import { readFileHead, resolveLibraryAssetPath } from './library-asset-path.js';
import { sniffMediaMime } from './media-mime-sniff.js';
import {
  createAssetLibrary,
  createAssetLibraryCatalogWitnesses,
  lookupCatalogImageAssetSync,
} from '../store/asset-library.js';
import { checksumFile, classifyMediaKind } from './media-checksum.js';
import { classifyDriveOfDirectory } from './drive-type-probe.js';
import { createElectronSecretStore } from './secrets/electron-secret-store.js';
import { createProviderBroker } from './providers/provider-broker.js';
import { pinnedFetch } from './providers/pinned-transport.js';
import { createProviderSignIn, loadOrCreateInstallId } from './oauth/sign-in.js';
import { openChatGptInChrome, openPersonalProviderInChrome } from './oauth/chrome-sign-in.js';
import { createPersonalMcpService } from './providers/generation/personal-mcp-service.js';
import { createRunwayPersonalAdapter } from './providers/generation/runway-adapter.js';
import { createKlingPersonalAdapter } from './providers/generation/kling-adapter.js';
import { createWanGpPersonalAdapter } from './providers/generation/wangp-adapter.js';
import { createPersonalGenerationOrchestrator } from './providers/generation/personal-generation-orchestrator.js';
import { createLocalBridgesStore } from './store/local-bridges-store.js';
import { createStrataGpuHandoffCoordinator } from './providers/strata-bridge.js';
import { createSignInAttempts } from './oauth/sign-in-attempts.js';
import { CALLBACK_TIMEOUT_MS } from '@joy-media/provider-oauth';
import { revokeChatGptRefreshToken } from './oauth/chatgpt.js';
import { createWorkerCompletion } from './providers/worker-completion.js';
import { checkProfileCredentials } from './profile-credential-check.js';
import {
  createGenerationJobs,
  createPinnedGenerationDownloader,
  probeGeneratedMedia,
} from './generation-jobs.js';
import {
  DESKTOP_TEST_API_BASE_ARGUMENT,
  DESKTOP_TEST_MODE_FLAG,
  resolveTestApiBaseUrl,
  resolveTestDownloadDirectory,
} from './test-api-override.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const isDev = !app.isPackaged && process.env['NODE_ENV'] !== 'production';
const DROP_FILES_ENDPOINT = 'joy-desktop-drop-files';
const DROPPED_IMPORT_PROGRESS_CHANNEL = 'joy-desktop-dropped-import-progress';
const ACP_REVEAL_EXPORT_CHANNEL = 'joy-desktop-acp-reveal-export';

/**
 * The JOY brand mark for the loading pages (undefined when no copy is found, so the page shows the wordmark alone).
 * A packaged app stages the editor build as `renderer/` beside `dist/`, and Vite publishes the editor's public
 * `assets/` folder inside that build. A development run reads the same file from the editor's public folder.
 */
function readLoadingLogoDataUrl(): string | undefined {
  const candidates = [
    join(__dirname, '..', '..', 'renderer', 'assets', 'JoyCodeNew_128x128.png'),
    join(__dirname, '..', '..', '..', 'editor-web', 'public', 'assets', 'JoyCodeNew_128x128.png'),
  ];
  for (const candidate of candidates) {
    try {
      return `data:image/png;base64,${readFileSync(candidate).toString('base64')}`;
    } catch {
      // Not at this location; try the next one.
    }
  }
  return undefined;
}

/**
 * The JOY mark as a window icon (title bar, taskbar, Alt+Tab), so Electron's own icon never shows when
 * the app runs from the Electron binary. On Linux it prefers PNG (falling back to ICO if missing);
 * on Windows it uses ICO. `copy-static.mjs` puts the file in `dist/assets`; a development run reads the build folder.
 */
function windowIconOption(): { icon?: string } {
  const candidates =
    process.platform === 'linux'
      ? [
          join(__dirname, '..', 'assets', 'joy-media.png'),
          join(__dirname, '..', '..', 'build', 'joy-media.png'),
          join(__dirname, '..', 'assets', 'joy-media.ico'),
          join(__dirname, '..', '..', 'build', 'joy-media.ico'),
        ]
      : [
          join(__dirname, '..', 'assets', 'joy-media.ico'),
          join(__dirname, '..', '..', 'build', 'joy-media.ico'),
        ];
  const icon = candidates.find((candidate) => existsSync(candidate));
  return icon === undefined ? {} : { icon };
}

/**
 * A packaged window stays hidden until its renderer has loaded. For normal user launches, the JOY Media splash
 * loading window appears immediately and lets its golden progress bar complete before presenting the editor.
 * Under `--joy-media-test-mode`, the short grace-period gate is used so automated tests stay fast.
 */
function showPackagedWindowWhenLoaded(win: BrowserWindow): void {
  const isTestLaunch = process.argv.includes(DESKTOP_TEST_MODE_FLAG);
  let splash: BrowserWindow | undefined;
  let loaded = false;
  let onSplashShown: (() => void) | undefined;
  const closeSplash = (): void => {
    if (splash !== undefined && !splash.isDestroyed()) splash.destroy();
    splash = undefined;
  };
  const openSplash = (): void => {
    if (loaded || win.isDestroyed() || splash !== undefined) return;
    const loadingWindow = new BrowserWindow({
      width: 380,
      height: 256,
      frame: false,
      resizable: false,
      show: false,
      center: true,
      alwaysOnTop: true,
      backgroundColor: '#000000',
      ...windowIconOption(),
      // No preload: the loading page is static and must not get the IPC bridge.
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        webviewTag: false,
      },
    });
    splash = loadingWindow;
    loadingWindow.once('ready-to-show', () => {
      if (!loadingWindow.isDestroyed() && !loaded) {
        loadingWindow.show();
        onSplashShown?.();
      }
    });
    const page = devLoadingPageHtml(
      readLoadingLogoDataUrl(),
      isTestLaunch ? DEV_LOADING_BAR_MS : PACKAGED_SPLASH_BAR_MS,
    );
    void loadingWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`);
  };
  const showEditor = (): void => {
    loaded = true;
    closeSplash();
    if (!win.isDestroyed()) presentMainWindow(win);
  };
  const gate = isTestLaunch
    ? createPackagedLoadingGate(openSplash, showEditor)
    : (() => {
        const splashGate = createPackagedSplashGate(openSplash, showEditor, PACKAGED_SPLASH_BAR_MS);
        onSplashShown = splashGate.splashShown;
        return splashGate;
      })();
  win.webContents.once('did-finish-load', gate.rendererReady);
  win.webContents.on(
    'did-fail-load',
    (_event, errorCode, _errorDescription, _validatedUrl, isMainFrame) => {
      // -3 is an aborted navigation. A failed main frame still shows its error page, as it did before the wait.
      if (errorCode === -3 || !isMainFrame) return;
      gate.rendererReady();
    },
  );
  win.on('closed', () => {
    gate.dispose();
    closeSplash();
  });
}
// Automated runtime smoke check (`pnpm --filter @joy-media/desktop test:smoke`, wave 9): a real
// `electron .` launch that proves app.whenReady, window construction, and IPC registration all
// actually happen in this runtime, then exits on its own — closing the wave 1 gap documented in
// docs/joy-media-final-migration-progress.md (no prior session ever opened a real Electron
// window). Never shows a window and never touches production data.
const isSmokeMode = process.argv.includes('--smoke');
// Packaged acceptance only: both values stay undefined unless --joy-media-test-mode is passed
// together with its environment variable (see test-api-override.ts).
const testApiBaseUrl = resolveTestApiBaseUrl({ argv: process.argv, env: process.env });
const testDownloadDirectory = process.argv.includes(DESKTOP_TEST_MODE_FLAG)
  ? resolveTestDownloadDirectory({
      argv: process.argv,
      env: process.env,
      userDataDirectory: app.getPath('userData'),
    })
  : undefined;

// Configure Linux Ozone display backend before app.whenReady(). Honor an explicit override
// via JOY_MEDIA_OZONE_PLATFORM or existing CLI flags, and never force --no-sandbox.
if (
  process.platform === 'linux' &&
  !app.commandLine.hasSwitch('ozone-platform') &&
  !app.commandLine.hasSwitch('ozone-platform-hint')
) {
  const ozoneOverride = process.env['JOY_MEDIA_OZONE_PLATFORM']?.trim();
  if (ozoneOverride && ozoneOverride !== 'auto') {
    app.commandLine.appendSwitch('ozone-platform', ozoneOverride);
  } else {
    app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  }
}

// Privileged so the packaged renderer behaves like https:// (fetch, CSP, secure context)
// instead of the restricted "file://"-style origin Electron gives unregistered schemes.
protocol.registerSchemesAsPrivileged([
  {
    scheme: PACKAGED_RENDERER_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
  {
    scheme: 'joy-asset',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
  {
    scheme: 'joy-stock-preview',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
  {
    scheme: 'joy-acp-peek',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const renderArgument = process.argv.find((arg) => arg.startsWith(HEADLESS_RENDER_ARGUMENT));
let managedProfile: string | undefined;
let invalidManagedProfile = false;
if (renderArgument === undefined) {
  try {
    if (process.argv.some(isManagedProfileArgument))
      managedProfile = selectManagedDesktopProfile(app.getPath('appData'), process.argv);
    if (managedProfile !== undefined) {
      app.setPath('userData', managedProfile);
      app.setPath('sessionData', managedProfile);
    }
  } catch {
    invalidManagedProfile = true;
  }
}
if (invalidManagedProfile) {
  console.error('[joy-desktop] The requested managed profile could not be opened.');
  app.exit(1);
} else if (renderArgument !== undefined) {
  startHeadlessRender(
    renderArgument.slice(HEADLESS_RENDER_ARGUMENT.length),
    join(__dirname, '..', '..', 'renderer'),
  );
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let mainWindow: BrowserWindow | undefined;
  const paths = resolveDesktopPaths(app.getPath('userData'));
  mkdirSync(paths.mediaRoot, { recursive: true });
  const localDatabase = new LocalDatabase({ filePath: paths.databaseFile });
  // Anything still `queued`/`running` from a previous process is stale by definition: the
  // Worker that would have finished it is gone. Do this before any new job can be enqueued.
  localDatabase.recoverInterrupted();
  localDatabase.acpBindings.recoverInterruptedBindings();

  const fileRegistry = createFileRegistry();
  const jobOrchestrator = createJobOrchestrator({ store: localDatabase.jobDispatch });
  const workerRoot = join(app.getPath('userData'), 'worker');
  mkdirSync(workerRoot, { recursive: true });
  // Started in app.whenReady, before any window loads. The Worker gets its loopback URL and token
  // only once it has started, so its environment is read at spawn time.
  let localJobApi: LocalJobApi | undefined;
  let localJobApiStart: Promise<LocalJobApi> | undefined;
  let shuttingDown = false;
  const mainWindowDelivery = createTrustedMainWindowDelivery({
    isShuttingDown: () => shuttingDown,
    packagedOnlyOrigins: !isDev,
  });
  const voiceoverPermission = createVoiceoverPermission({
    currentWindow: () => mainWindow,
    shuttingDown: () => shuttingDown,
  });
  let quitting = false;
  const workerEntry = resolveWorkerEntry({ mainDirname: __dirname, execPath: process.execPath });
  const userData = app.getPath('userData');
  const hostHealth = createHostHealth(userData, app.getVersion(), async () => {
    if (process.platform !== 'win32') return true;
    const type = await classifyDriveOfDirectory(userData);
    return type === 'fixed' || type === 'removable';
  });
  const workerSupervisor = createWorkerSupervisor({
    spawn: (command, args, options) => spawn(command, args, options),
    command: workerEntry.command,
    args: workerEntry.args,
    onDiagnostic: (event) => hostHealth.record(`worker-${event}`),
    env: (runNonce) =>
      localJobApi === undefined
        ? undefined
        : {
            ...localWorkerEnv(process.env, { apiEnv: localJobApi.workerEnv, workerRoot }, runNonce),
            ...workerEntry.env,
          },
  });
  const secretStore = createElectronSecretStore(localDatabase, safeStorage);
  const telegramProfileId = `profile_${createHash('sha256').update(userData).digest('hex').slice(0, 16)}`;
  const codingSessions = new CodingSessionManager({
    storeFilePath: path.join(userData, 'coding-workspaces.json'),
    forbiddenRoots: [app.getAppPath(), process.resourcesPath, process.cwd()],
  });
  const acpBridgeHolder: { current?: ReturnType<typeof createJoyAcpBridge> } = {};
  const verifiedExportRegistry = createVerifiedExportRegistry();
  const dailiesBroker = createAcpDailiesBroker({
    appHomes: [app.getPath('userData'), join(app.getPath('home'), '.joy-media')],
    assetLibraryDirs: () => localDatabase.getAssetLibraryDirectories(),
  });
  const verifiedRenderHolder: {
    current?: (
      input: LiveHeadlessRenderInput,
      options?: {
        readonly skipAutoTelegramDelivery?: boolean;
        readonly catalogProjectId?: string;
        readonly timelineProjectId?: string;
      },
    ) => Promise<{
      readonly result: Awaited<ReturnType<typeof executeNativeLiveHeadlessRender>>;
      readonly record: VerifiedExportRecord;
    }>;
  } = {};
  const telegramExportHooks = {
    runHeadlessExport: async (input: {
      readonly profileId: string;
      readonly catalogProjectId: string;
      readonly projectId: string;
      readonly sessionId: string;
      readonly profile: 'encode' | 'draft' | 'master';
      readonly suggestedFileName: string;
      readonly signal?: AbortSignal | undefined;
    }): Promise<VerifiedExportRecord> => {
      if (!verifiedRenderHolder.current) {
        throw new Error('Desktop export runner is not ready yet.');
      }
      const targetProjectId = input.catalogProjectId || input.projectId;
      const folderRoot =
        resolveBoundProjectFolderRoot(input.catalogProjectId) ??
        resolveBoundProjectFolderRoot(input.projectId);
      if (!folderRoot) {
        throw new Error('No bound project folder is available for export.');
      }
      const rawName = path
        .basename(input.suggestedFileName || 'joy-export.mp4')
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '');
      const baseName = rawName.length > 0 ? rawName : `joy-export-${Date.now()}`;
      const safeFileName = baseName.toLowerCase().endsWith('.mp4') ? baseName : `${baseName}.mp4`;
      const outputPath = join(dirname(folderRoot), 'exports', safeFileName);
      const { record } = await verifiedRenderHolder.current(
        {
          projectId: targetProjectId,
          folderRoot,
          outputPath,
          profile: input.profile,
          signal: input.signal ?? new AbortController().signal,
        },
        {
          skipAutoTelegramDelivery: true,
          catalogProjectId: input.catalogProjectId,
          timelineProjectId: input.projectId,
        },
      );
      return record;
    },
    listVerifiedExports: (scope?: {
      readonly catalogProjectId?: string | undefined;
      readonly projectId?: string | undefined;
    }) =>
      verifiedExportRegistry.listRecentRecords(16, scope).map((record) => ({
        canonicalOutputPath: record.canonicalOutputPath,
        fileName: record.fileName,
      })),
  };
  const telegramGateway = createTelegramGateway({
    ...telegramExportHooks,
    profileId: telegramProfileId,
    stateStore: localDatabase.telegramState,
    secretStore,
    safeStorage,
    packagedOnlyOrigins: !isDev,
    codingHost: codingSessions.createTelegramBridge((grantId) => {
      const grant = localDatabase.telegramState.getSessionGrant(grantId);
      if (grant === undefined) return undefined;
      return {
        profileId: grant.profileId,
        catalogProjectId: grant.catalogProjectId,
        timelineProjectId: grant.timelineProjectId,
        conversationKey: grant.sessionId,
      };
    }),
    onStatusChange: (status) => {
      mainWindowDelivery.sendToCurrentMainFrame(TELEGRAM_STATUS_EVENT, status);
    },
    onCancelRemoteAcpRun: (run) => {
      codingSessions.cancelRemoteRun({
        remoteRunId: run.runId,
        requestId: run.requestId,
        bindingId: run.bindingId,
        conversationId: run.conversationId,
        reason: 'Stopped by user.',
      });
      return acpBridgeHolder.current
        ?.cancelRemotePrompt({
          remoteRunId: run.runId,
          requestId: run.requestId,
          conversationId: run.conversationId,
        })
        .then(() => undefined);
    },
    inspectProjectSession: async ({ catalogProjectId, timelineProjectId, sessionId }) => {
      const extractSessionMessages = (rawPayload: string) => {
        try {
          const parsed = JSON.parse(rawPayload) as {
            readonly sessions?: ReadonlyArray<{
              readonly id?: unknown;
              readonly projectId?: unknown;
              readonly conversation?: {
                readonly messages?: ReadonlyArray<{
                  readonly id?: unknown;
                  readonly role?: unknown;
                  readonly body?: unknown;
                }>;
              };
            }>;
          };
          const match = parsed.sessions?.find(
            (s) =>
              s.id === sessionId &&
              (s.projectId === undefined || s.projectId === timelineProjectId),
          );
          if (!match) return { status: 'session-missing' as const };
          const msgs = (match.conversation?.messages ?? [])
            .filter(
              (
                m,
              ): m is {
                readonly id: string;
                readonly role: 'user' | 'assistant';
                readonly body: string;
              } =>
                typeof m.id === 'string' &&
                (m.role === 'user' || m.role === 'assistant') &&
                typeof m.body === 'string',
            )
            .map((m) => ({ id: m.id, role: m.role, body: m.body }));
          return { status: 'found' as const, messages: msgs };
        } catch {
          return { status: 'unavailable' as const };
        }
      };

      // 1. Check bound `.joyproj` folder project worker first (if currently bound in catalog).
      if (folderWorker !== undefined) {
        let isFolderBound = false;
        try {
          const catalogCheck = new SqliteProjectFolderCatalog(paths.databaseFile, {
            readOnly: true,
          });
          try {
            isFolderBound = catalogCheck.projectDisposition(catalogProjectId).kind === 'bound';
          } finally {
            catalogCheck.close();
          }
        } catch {
          isFolderBound = false;
        }
        if (isFolderBound) {
          try {
            const headResp = await folderWorker.request(catalogProjectId, 'head.read', {
              projectId: catalogProjectId,
            });
            if (headResp.ok && typeof headResp.value === 'object' && headResp.value !== null) {
              const headRecord = headResp.value as {
                readonly revision?: unknown;
                readonly head?: { readonly revision?: unknown };
              };
              const rev =
                typeof headRecord.revision === 'string'
                  ? headRecord.revision
                  : typeof headRecord.head?.revision === 'string'
                    ? headRecord.head.revision
                    : undefined;
              if (typeof rev === 'string' && rev.length > 0) {
                const readResp = await folderWorker.request(
                  catalogProjectId,
                  'joy-code.project-session',
                  {
                    action: 'read',
                    request: {
                      schemaVersion: 1,
                      projectId: catalogProjectId,
                      expectedProjectRevision: rev,
                    },
                  },
                );
                if (!readResp.ok) {
                  return { status: 'unavailable' as const };
                }
                const readScope = readResp.value as
                  | {
                      readonly kind?: unknown;
                      readonly value?: {
                        readonly ok?: boolean;
                        readonly data?: {
                          readonly status?: string;
                          readonly record?: { readonly payload?: string };
                        };
                      };
                    }
                  | undefined;
                if (readScope?.kind === 'bound') {
                  const recordPayload = readScope.value?.data?.record?.payload;
                  if (
                    readScope.value?.data?.status === 'ready' &&
                    typeof recordPayload === 'string'
                  ) {
                    return extractSessionMessages(recordPayload);
                  }
                  if (readScope.value?.data?.status === 'missing') {
                    return { status: 'session-missing' as const };
                  }
                  return { status: 'unavailable' as const };
                }
              }
            }
          } catch {
            return { status: 'unavailable' as const };
          }
          return { status: 'unavailable' as const };
        }
      }

      // 2. Fallback to catalog SQLite store if this project head exists in the local catalog.
      const head = localDatabase.projectHeads.readHead(catalogProjectId);
      if (head === undefined) {
        return { status: 'unavailable' as const };
      }
      const read = localDatabase.joyCodeSessions.readProjectInProjectScope(
        catalogProjectId,
        head.revision,
      );
      if (read.status === 'ready') {
        return extractSessionMessages(read.record.payload);
      }
      if (read.status === 'missing') {
        return { status: 'session-missing' as const };
      }
      return { status: 'unavailable' as const };
    },
  });
  const localBridgesStore = createLocalBridgesStore({
    db: localDatabase,
    secrets: secretStore,
  });
  const strataGpuHandoff = createStrataGpuHandoffCoordinator({
    getConfig: () => localBridgesStore.getConfig().strata,
    getApiKey: () => localBridgesStore.getStrataApiKey(),
  });
  // Public custom endpoints are reached only at the addresses vetted before each request (S8 item 4).
  const publicHostPins = new Map<string, readonly string[]>();
  const isLocalOnlyMode = (): boolean =>
    telegramGateway.getStatus().localOnly === true ||
    localDatabase.telegramState.getBotConfig(telegramProfileId)?.localOnly === true;
  const providerBroker = createProviderBroker({
    store: {
      getProfile: (id) => {
        const profile = localDatabase.getProviderProfile(id);
        if (profile === undefined || profile.provider !== 'strata') return profile;
        const strata = localBridgesStore.getConfig().strata;
        return {
          ...profile,
          allowExplicitLanBridge: strata.allowLan,
          ...(strata.detectedMeta?.maxOutputTokens !== undefined
            ? { maxOutputTokens: strata.detectedMeta.maxOutputTokens }
            : {}),
          ...(strata.reasoningBudgetTokens !== undefined
            ? { reasoningBudgetTokens: strata.reasoningBudgetTokens }
            : {}),
        };
      },
      isDisabledLegacy: (id) =>
        localDatabase
          .listProfileStates()
          .some((s) => s.profileId === id && s.state === 'disabled-legacy'),
      markCredentialUnavailable: (id) => localDatabase.markProfileCredentialUnavailable(id),
      secretVersion: (handleId) => localDatabase.secretVersion(handleId),
      rebindSecretVersion: (profileId, version) =>
        localDatabase.rebindProfileSecret(profileId, version),
    },
    secrets: secretStore,
    getStrataApiKeyFallback: () => localBridgesStore.getStrataApiKey(),
    isLocalOnly: isLocalOnlyMode,
    fetch: pinnedFetch(publicHostPins, (url, init) => fetch(url, init)),
    pinPublicHost: (hostname, addresses) => {
      publicHostPins.set(hostname, addresses);
    },
  });
  const generationJobs = createGenerationJobs({
    store: localDatabase.generationJobs,
    getProfile: (id) => localDatabase.getProviderProfile(id),
    broker: providerBroker,
    generatedDirectory: join(app.getPath('userData'), 'generated'),
    download: createPinnedGenerationDownloader(),
    probe: probeGeneratedMedia,
  });
  const personalMcpService = createPersonalMcpService({
    database: localDatabase,
    secretStore,
    isSecureStorageAvailable: () => safeStorage.isEncryptionAvailable(),
    openAuthorizationUrl: async (authorizationUrl, expectedAuthorizationEndpoint) => {
      if (process.platform === 'win32') {
        await openPersonalProviderInChrome(authorizationUrl, expectedAuthorizationEndpoint);
        return;
      }
      await shell.openExternal(authorizationUrl);
    },
    onCallbackReceived: () => {
      const win = mainWindow ?? BrowserWindow.getAllWindows()[0];
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.setAlwaysOnTop(true);
        win.focus();
        win.setAlwaysOnTop(false);
      }
    },
    getProviderMcpUrl: (providerId) =>
      providerId === 'wangp' ? localBridgesStore.getConfig().wangp.mcpUrl : undefined,
    getProviderAllowLan: (providerId) =>
      providerId === 'wangp' ? localBridgesStore.getConfig().wangp.allowLan : undefined,
    fetch: (url, init) => fetch(url, init),
  });
  const wangpInstallId = loadOrCreateInstallId(localDatabase);
  const defaultPersonalGenLibraryRoot = (): string =>
    localDatabase.getAssetLibraryDirectory() ?? join(app.getPath('userData'), 'generated');
  const assetLibraryWitnesses = createAssetLibraryCatalogWitnesses(() =>
    localDatabase.getAssetLibraryDirectories(),
  );
  const assetLibrary = createAssetLibrary({
    directory: () => localDatabase.getAssetLibraryDirectory(),
    registrations: localDatabase.localAssets,
    catalogWitnesses: assetLibraryWitnesses,
  });
  let readBoundProjectFolderRoots: () => readonly string[] = () => [];
  const localAssetInputPathCache = new Map<string, string>();
  const isPathInsideApprovedRoots = (candidatePath: string): boolean => {
    const projectAssetRoots = readBoundProjectFolderRoots().map((root) => join(root, 'assets'));
    const roots = [
      ...localDatabase.getAssetLibraryDirectories(),
      join(paths.mediaRoot, 'originals'),
      join(app.getPath('userData'), 'generated'),
      ...projectAssetRoots,
    ];
    let canonicalCandidate: string;
    try {
      canonicalCandidate = realpathSync(path.resolve(candidatePath));
    } catch {
      return false;
    }
    for (const root of roots) {
      try {
        const canonicalRoot = realpathSync(path.resolve(root));
        const rel = path.relative(canonicalRoot, canonicalCandidate);
        if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
          return true;
        }
      } catch {
        /* skip missing root */
      }
    }
    return false;
  };
  const cacheOpaqueLocalPath = (refId: string, canonicalPath: string): void => {
    if (localAssetInputPathCache.size >= 128) {
      const oldest = localAssetInputPathCache.keys().next().value;
      if (oldest !== undefined) localAssetInputPathCache.delete(oldest);
    }
    localAssetInputPathCache.set(refId, canonicalPath);
  };
  const guardProjectAssetCandidate = (
    projectRoot: string,
    relativeOrFile: string,
    options?: { readonly requireAssetsPrefix?: boolean },
  ): string | undefined => {
    if (!relativeOrFile || relativeOrFile.includes('\0') || path.isAbsolute(relativeOrFile)) {
      return undefined;
    }
    const requireAssetsPrefix = options?.requireAssetsPrefix !== false;
    const normalizedRel = relativeOrFile.replaceAll('\\', '/');
    if (
      normalizedRel.startsWith('/') ||
      (requireAssetsPrefix && !normalizedRel.startsWith('assets/')) ||
      normalizedRel
        .split('/')
        .some((seg) => seg === '..' || seg === '.' || seg.length === 0 || seg.includes(':'))
    ) {
      return undefined;
    }
    const relSegments = normalizedRel.split('/');
    const candidatePath = path.join(projectRoot, ...relSegments);
    if (!isSafeLocalPathSyntax(candidatePath)) return undefined;
    let cursor = path.resolve(projectRoot);
    try {
      const rootStat = lstatSync(cursor);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return undefined;
      for (const seg of relSegments) {
        cursor = path.join(cursor, seg);
        const entry = lstatSync(cursor);
        if (entry.isSymbolicLink()) return undefined;
      }
      if (!lstatSync(cursor).isFile()) return undefined;
      const canonical = realpathSync(cursor);
      return isPathInsideApprovedRoots(canonical) ? canonical : undefined;
    } catch {
      return undefined;
    }
  };
  const resolveBoundProjectImageAsset = (
    refId: string,
  ): { readonly path: string; readonly displayName: string } | undefined => {
    const trimmed = refId.trim();
    if (!trimmed || trimmed.includes('\0')) return undefined;
    const shaMatch = /^(?:assets[\\/])?([a-f0-9]{64})(\.[a-z0-9]+)?$/i.exec(trimmed);
    const shaOnly = shaMatch?.[1]?.toLowerCase();
    for (const projectRoot of readBoundProjectFolderRoots()) {
      if (!projectRoot || !isSafeLocalPathSyntax(projectRoot)) continue;
      const sqlitePath = path.join(projectRoot, 'project.sqlite');
      try {
        if (existsSync(sqlitePath) && !lstatSync(sqlitePath).isSymbolicLink()) {
          const db = new DatabaseSync(sqlitePath, { readOnly: true });
          try {
            const table = db
              .prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'joy_folder_assets'",
              )
              .get() as { name?: string } | undefined;
            if (table?.name === 'joy_folder_assets') {
              const byId = db
                .prepare(
                  "SELECT display_name, relative_path FROM joy_folder_assets WHERE asset_id = ? AND kind = 'image' LIMIT 1",
                )
                .get(trimmed) as { display_name?: string; relative_path?: string } | undefined;
              const row =
                byId ??
                (shaOnly
                  ? (db
                      .prepare(
                        "SELECT display_name, relative_path FROM joy_folder_assets WHERE sha256 = ? AND kind = 'image' LIMIT 1",
                      )
                      .get(shaOnly) as
                      { display_name?: string; relative_path?: string } | undefined)
                  : undefined);
              if (row && typeof row.relative_path === 'string') {
                const guarded = guardProjectAssetCandidate(projectRoot, row.relative_path);
                if (guarded) {
                  return {
                    path: guarded,
                    displayName:
                      typeof row.display_name === 'string' && row.display_name.trim().length > 0
                        ? row.display_name.trim()
                        : path.basename(guarded),
                  };
                }
              }
            }
          } finally {
            db.close();
          }
        }
      } catch {
        /* ignore unreadable project sqlite */
      }
      if (shaMatch) {
        const directRel = `assets/${shaMatch[1]}${shaMatch[2] ?? ''}`;
        const guarded = guardProjectAssetCandidate(projectRoot, directRel);
        if (guarded) {
          return { path: guarded, displayName: path.basename(guarded) };
        }
      }
    }
    return undefined;
  };
  const resolveCatalogImageAsset = (
    refId: string,
  ): { readonly path: string; readonly displayName: string } | undefined => {
    const trimmed = refId.trim();
    if (!/^joylib-[a-f0-9]{64}$/i.test(trimmed)) return undefined;
    const normalizedId = trimmed.toLowerCase();
    const roots = localDatabase.getAssetLibraryDirectories();
    for (const rootDir of roots) {
      if (!rootDir || !isSafeLocalPathSyntax(rootDir)) continue;
      const match = lookupCatalogImageAssetSync(rootDir, normalizedId);
      if (match) {
        const rel = match.relativePath || `images/${normalizedId}`;
        const guarded = guardProjectAssetCandidate(rootDir, rel, {
          requireAssetsPrefix: false,
        });
        if (guarded) {
          return {
            path: guarded,
            displayName: match.displayName ?? path.basename(guarded),
          };
        }
      }
      const fallbackGuarded = guardProjectAssetCandidate(rootDir, `images/${normalizedId}`, {
        requireAssetsPrefix: false,
      });
      if (fallbackGuarded) {
        return { path: fallbackGuarded, displayName: path.basename(fallbackGuarded) };
      }
    }
    return undefined;
  };
  const personalGenerationOrchestrator = createPersonalGenerationOrchestrator({
    database: localDatabase,
    mcpService: personalMcpService,
    localGpuHandoff: strataGpuHandoff,
    isLocalOnly: isLocalOnlyMode,
    getWanGpEndpoint: () => {
      const cfg = localBridgesStore.getConfig().wangp;
      return { mcpUrl: cfg.mcpUrl, allowLan: cfg.allowLan };
    },
    adapters: {
      runway: createRunwayPersonalAdapter({ mcpService: personalMcpService }),
      kling: createKlingPersonalAdapter({ mcpService: personalMcpService }),
      wangp: createWanGpPersonalAdapter({
        agentId: wangpInstallId,
        getConfig: () => localBridgesStore.getConfig().wangp,
        getBearerToken: () => localBridgesStore.getWanGpBearerToken(),
        getOAuthAccessToken: () => personalMcpService.getValidAccessToken('wangp'),
        onOAuthUnauthorized: () => personalMcpService.recoverUnauthorized('wangp'),
        fileRegistry: {
          resolvePath: (ref) => {
            try {
              return fileRegistry.resolvePath(ref);
            } catch {
              const cached = localAssetInputPathCache.get(ref.id);
              if (cached && isPathInsideApprovedRoots(cached)) {
                return cached;
              }
              throw new Error('Unknown or unapproved local file reference');
            }
          },
        },
        resolveOpaqueRef: (refId) => {
          const registered = fileRegistry.resolve(refId);
          if (registered) return registered;
          const asset = localDatabase.localAssets.get(refId);
          if (asset?.storedPath && isPathInsideApprovedRoots(asset.storedPath)) {
            cacheOpaqueLocalPath(refId, asset.storedPath);
            return {
              id: refId,
              kind: 'local-file',
              displayName: asset.displayName,
            };
          }
          const projectAsset = resolveBoundProjectImageAsset(refId);
          if (projectAsset) {
            cacheOpaqueLocalPath(refId, projectAsset.path);
            return {
              id: refId,
              kind: 'local-file',
              displayName: projectAsset.displayName,
            };
          }
          const catalogAsset = resolveCatalogImageAsset(refId);
          if (catalogAsset) {
            cacheOpaqueLocalPath(refId, catalogAsset.path);
            return {
              id: refId,
              kind: 'local-file',
              displayName: catalogAsset.displayName,
            };
          }
          return undefined;
        },
        fetch: (url, init) => fetch(url, init),
      }),
    },
    probeMedia: async (filePath, expectedKind) => {
      try {
        const probed = await probeGeneratedMedia(filePath);
        if (probed.kind !== expectedKind) {
          return {
            ok: false,
            reason: `Expected ${expectedKind} output, but decoded ${probed.kind}.`,
          };
        }
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          reason: err instanceof Error ? err.message : 'Media probe failed.',
        };
      }
    },
    defaultLibraryRoot: defaultPersonalGenLibraryRoot,
    registerImportedAsset: async (input) => {
      const libraryAssetId = `joylib-${input.sha256}`;
      const sizeBytes = existsSync(input.filePath) ? statSync(input.filePath).size : 0;
      const ext = path.extname(input.filePath).toLowerCase();
      const mimeType =
        input.mediaKind === 'video'
          ? ext === '.webm'
            ? 'video/webm'
            : ext === '.mov'
              ? 'video/quicktime'
              : ext === '.mkv'
                ? 'video/x-matroska'
                : 'video/mp4'
          : ext === '.jpg' || ext === '.jpeg'
            ? 'image/jpeg'
            : ext === '.webp'
              ? 'image/webp'
              : ext === '.gif'
                ? 'image/gif'
                : 'image/png';
      localDatabase.localAssets.registerStored(
        {
          id: libraryAssetId,
          kind: input.mediaKind,
          displayName: path.basename(input.filePath),
          sha256: input.sha256,
          bytes: sizeBytes,
          descriptor: {
            mimeType,
            source: 'personal-ai-generation',
            providerId: input.providerId,
            modelId: input.modelId,
            durableJobId: input.durableJobId,
            rootDir: input.rootDir,
          },
        },
        input.filePath,
      );
      const published = await assetLibrary.addAsset(libraryAssetId);
      if (!published.ok) {
        throw new Error(`Failed to publish generated asset to Media Library: ${published.error}`);
      }
      return { libraryAssetId };
    },
  });
  // The provider calls in progress. A reload of the page ends them, since nothing will read their replies.
  const agentRequests = new AgentRequestRegistry();
  const ipcCancelHandlers: Array<() => void> = [];
  const abortTransientIpcRequests = (): void => {
    for (const cancel of ipcCancelHandlers) {
      try {
        cancel();
      } catch {
        /* ignore cleanup errors during teardown */
      }
    }
  };
  let agentStreamPage = {};
  const originals = createLocalOriginalWriter({
    directory: join(paths.mediaRoot, 'originals'),
    assets: localDatabase.localAssets,
  });
  const droppedMediaImports = createDroppedMediaImportService({
    fileRegistry,
    assets: localDatabase.localAssets,
    originals,
    library: assetLibrary,
    onProgress: (progress) => {
      mainWindowDelivery.sendToCurrentMainFrame(DROPPED_IMPORT_PROGRESS_CHANNEL, progress);
    },
  });
  // The sign-in runner and its attempt registry (T-J03). Created before the IPC dependencies that use them.
  const signInRunner = createProviderSignIn({
    openExternal: (url) => shell.openExternal(url),
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now(),
    // No saved client: each ChatGPT sign-in registers one with ChatGPT (SIWC dynamic registration, PLAN-v4 §6d).
    chatGptClientId: undefined,
    getSetting: (key) => localDatabase.getSetting(key),
    installId: () => loadOrCreateInstallId(localDatabase),
  });
  const signInAttempts = createSignInAttempts({
    now: () => Date.now(),
    waitMs: CALLBACK_TIMEOUT_MS,
    openExternal: (url) => shell.openExternal(url),
  });
  const storageFlush = createStorageFlushController(
    () => session.defaultSession.flushStorageData(),
    (error) => console.error('[joy-desktop] storage flush failed', error),
  );
  const storageFlushInterval = setInterval(() => storageFlush.flushIfDirty(), 3000);
  storageFlushInterval.unref?.();
  app.on('before-quit', () => {
    clearInterval(storageFlushInterval);
    storageFlush.flushNow();
  });
  const folderCatalog = new SqliteProjectFolderCatalog(paths.databaseFile);
  let configuredProjectsRoot: string | undefined;
  try {
    configuredProjectsRoot = folderCatalog.getProjectsRoot();
  } finally {
    folderCatalog.close();
  }
  const projectsRoot = desktopProjectFoldersDirectory({
    ...(configuredProjectsRoot === undefined ? {} : { configuredRoot: configuredProjectsRoot }),
    isPackaged: app.isPackaged,
    environment: process.env,
    documentsDirectory: () => app.getPath('documents'),
    homeDirectory: () => app.getPath('home'),
  });
  const folderWorker = startProjectFolderWorker({ catalogPath: paths.databaseFile, projectsRoot });
  const pairedTitleAvailable =
    app.isPackaged &&
    !isDev &&
    !isSmokeMode &&
    (() => {
      try {
        resolvePackagedPairedTitleCli(process.resourcesPath);
        return true;
      } catch {
        return false;
      }
    })();
  // These inspections run only inside paired-title dispatch, after its main-frame and availability gate.
  const inspectFolderHead = (projectId: string, timeoutMs = 3000) =>
    withInspectionTimeout(folderWorker.request(projectId, 'head.inspect', {}), timeoutMs);
  const isFolderBound = async (projectId: string) => {
    const result = await inspectFolderHead(projectId);
    return (
      !!result?.ok &&
      typeof result.value === 'object' &&
      result.value !== null &&
      'kind' in result.value &&
      result.value.kind === 'bound'
    );
  };
  const pairedTitle = createPairedTitleBridge({
    isFolderBound,
    verifyMount: async (projectId, revision) => {
      const result = await inspectFolderHead(projectId);
      if (
        !result?.ok ||
        typeof result.value !== 'object' ||
        result.value === null ||
        !('kind' in result.value) ||
        result.value.kind !== 'bound' ||
        !('value' in result.value)
      )
        return false;
      const head = result.value.value;
      return (
        typeof head === 'object' &&
        head !== null &&
        'kind' in head &&
        head.kind === 'found' &&
        'revision' in head &&
        head.revision === revision
      );
    },
    choosePlan: async (signal) => {
      const win = mainWindow;
      if (win === undefined || win.isDestroyed()) throw new Error('Window unavailable');
      const result = await dialog.showOpenDialog(win, {
        properties: ['openFile'],
        filters: [{ name: 'JOY CLI edit plan', extensions: ['json'] }],
      });
      return !signal.aborted && !result.canceled && result.filePaths.length === 1
        ? result.filePaths[0]
        : undefined;
    },
    readPlan: readPreparedPlan,
    inspectPlan: (projectId, plan, signal) =>
      folderWorker.inspectPreparedTrackColor(projectId, plan, signal),
    confirmPlan: async ({ plan, digest }, signal) => {
      const win = mainWindow;
      if (win === undefined || win.isDestroyed()) return false;
      const { compositionId, trackId, color } = plan.operation;
      const answer = await dialog.showMessageBox(win, {
        type: 'question',
        title: 'Apply CLI edit plan',
        message: 'Apply this saved track color edit?',
        detail: `Project ${plan.projectId}\nSaved revision ${plan.baseRevision}\nTrack ${compositionId} / ${trackId}\nColor ${color}\nPlan ${digest.slice(0, 12)}`,
        buttons: ['Cancel', 'Apply edit'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal,
      });
      return answer.response === 1;
    },
    confirm: async ({ verb, projectId, revision, title }, signal) => {
      const win = mainWindow;
      if (win === undefined || win.isDestroyed()) return false;
      const label = {
        prepare: 'Prepare title',
        apply: 'Apply prepared title',
        undo: 'Undo applied title',
      }[verb];
      const answer = await dialog.showMessageBox(win, {
        type: 'question',
        title: 'Saved project title',
        message: label,
        detail: `Project ${projectId}\nSaved revision ${revision}\nCentered Clean Title, 0–2 seconds\n\n${title}`,
        buttons: ['Cancel', label],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal,
      });
      return answer.response === 1;
    },
    confirmColor: async ({ projectId, revision, compositionId, trackId, color }, signal) => {
      const win = mainWindow;
      if (win === undefined || win.isDestroyed()) return false;
      const answer = await dialog.showMessageBox(win, {
        type: 'question',
        title: 'Saved track color',
        message: 'Change saved track color?',
        detail: `Project ${projectId}\nSaved revision ${revision}\nTrack ${compositionId} / ${trackId}\nColor ${color}`,
        buttons: ['Cancel', 'Change color'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        signal,
      });
      return answer.response === 1;
    },
    runColor: (target, signal) =>
      folderWorker.runPairedTrackColor(
        target.projectId,
        target.revision,
        {
          verb: 'track-color',
          expectedRevision: target.revision,
          requestId: target.requestId,
          compositionId: target.compositionId,
          trackId: target.trackId,
          color: target.color,
        },
        signal,
      ),
    run: (projectId, revision, request, signal) =>
      folderWorker.runPairedTitle(projectId, revision, request, signal),
  });
  const folderPorts = createProjectFolderPorts(
    folderWorker,
    localDatabase.projectHeads,
    localDatabase.projectDocuments,
  );
  // S7: Cache bound folder roots & project dirs in memory instead of opening/closing SQLite on every call.
  const boundFolderRootCache = new Map<string, string>();
  let cachedProjectDirs: string[] | null = null;
  const invalidateFolderCatalogCache = (projectId?: string): void => {
    cachedProjectDirs = null;
    if (projectId !== undefined) {
      boundFolderRootCache.delete(projectId);
    } else {
      boundFolderRootCache.clear();
    }
  };
  const rawFolderControl = createProjectFolderControl(folderWorker);
  const folderControl: typeof rawFolderControl = {
    ...rawFolderControl,
    create: async (...args) => {
      const res = await rawFolderControl.create(...args);
      invalidateFolderCatalogCache();
      return res;
    },
    duplicate: async (...args) => {
      const res = await rawFolderControl.duplicate(...args);
      invalidateFolderCatalogCache();
      return res;
    },
    registerSelected: async (...args) => {
      const res = await rawFolderControl.registerSelected(...args);
      invalidateFolderCatalogCache();
      return res;
    },
    softTrashFolder: async (...args) => {
      const res = await rawFolderControl.softTrashFolder(...args);
      invalidateFolderCatalogCache(args[0]);
      return res;
    },
    restoreTrashedFolder: async (...args) => {
      const res = await rawFolderControl.restoreTrashedFolder(...args);
      invalidateFolderCatalogCache(args[0]);
      return res;
    },
    permanentlyDeleteTrashedFolder: async (...args) => {
      const res = await rawFolderControl.permanentlyDeleteTrashedFolder(...args);
      invalidateFolderCatalogCache(args[0]);
      return res;
    },
    rebuildLibraryIndex: async () => {
      const res = await rawFolderControl.rebuildLibraryIndex();
      invalidateFolderCatalogCache();
      return res;
    },
    close: async (projectId) => {
      const res = await rawFolderControl.close(projectId);
      invalidateFolderCatalogCache(projectId);
      return res;
    },
  };
  const waveformPeaks = createWaveformPeakIpc({
    cache: new WaveformPeakCache(
      join(paths.mediaRoot, 'waveform-peaks'),
      64 * 1024 * 1024,
      512 * 1024 * 1024,
    ),
    libraryWitnesses: assetLibraryWitnesses,
    resolveProject: createProjectWaveformResolver(folderControl, app.getPath('temp')),
  });
  let waveformPage = {};
  const projectDirectoryPicker = createProjectDirectoryPicker({
    choose: async (kind) => {
      const win = mainWindow;
      if (win === undefined || win.isDestroyed()) return undefined;
      const result = await dialog.showOpenDialog(win, {
        title: kind === 'open' ? 'Open JOY project folder' : 'Choose new project location',
        defaultPath: projectsRoot,
        properties: kind === 'open' ? ['openDirectory'] : ['openDirectory', 'createDirectory'],
      });
      return !result.canceled && result.filePaths.length === 1 ? result.filePaths[0] : undefined;
    },
    register: (folder) => folderControl.registerSelected(folder),
  });
  let folderPackageWorkerInstance: ReturnType<typeof startProjectFolderPackageWorker> | undefined;
  let folderPackageWorkerStopped = false;
  const getFolderPackageWorker = () => {
    if (folderPackageWorkerStopped) {
      throw new Error('Project folder package worker is shut down.');
    }
    if (folderPackageWorkerInstance === undefined) {
      folderPackageWorkerInstance = startProjectFolderPackageWorker({
        catalogPath: paths.databaseFile,
        projectsRoot,
      });
    }
    return folderPackageWorkerInstance;
  };
  const folderPackageWorker = {
    request: (...args: Parameters<ReturnType<typeof startProjectFolderPackageWorker>['request']>) =>
      getFolderPackageWorker().request(...args),
    shutdown: async () => {
      folderPackageWorkerStopped = true;
      if (folderPackageWorkerInstance !== undefined) {
        await folderPackageWorkerInstance.shutdown();
      }
    },
  };
  const rawFolderPackageImport = createNativeFolderPackageImport({
    worker: folderPackageWorker,
    choosePackage: async () => {
      const win = mainWindow;
      if (win === undefined || win.isDestroyed()) return undefined;
      const result = await dialog.showOpenDialog(win, {
        properties: ['openFile'],
        filters: [{ name: 'JOY editable project package', extensions: ['json'] }],
      });
      return !result.canceled && result.filePaths.length === 1 ? result.filePaths[0] : undefined;
    },
  });
  const folderPackageImport: typeof rawFolderPackageImport = {
    ...rawFolderPackageImport,
    invoke: async (...args) => {
      const res = await rawFolderPackageImport.invoke(...args);
      invalidateFolderCatalogCache();
      return res;
    },
  };
  const acpSkillCoordinator = createDesktopSkillCoordinator();
  let lastExportDirectory: string | undefined;
  const resolveBoundProjectFolderRoot = (targetProjectId: string): string | undefined => {
    const cached = boundFolderRootCache.get(targetProjectId);
    if (cached !== undefined) return cached;
    try {
      const catalog = new SqliteProjectFolderCatalog(paths.databaseFile, { readOnly: true });
      try {
        const disposition = catalog.projectDisposition(targetProjectId);
        if (disposition.kind === 'bound') {
          boundFolderRootCache.set(targetProjectId, disposition.record.root);
          return disposition.record.root;
        }
        return undefined;
      } finally {
        catalog.close();
      }
    } catch {
      return undefined;
    }
  };
  const readActiveBoundProjectFolderRoot = (): string | undefined => {
    const activeProjectId = acpSkillCoordinator.getActiveWindowBinding()?.projectId;
    return activeProjectId ? resolveBoundProjectFolderRoot(activeProjectId) : undefined;
  };
  readBoundProjectFolderRoots = (): readonly string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    const activeRoot = readActiveBoundProjectFolderRoot();
    if (activeRoot) {
      seen.add(activeRoot);
      out.push(activeRoot);
    }
    try {
      const catalog = new SqliteProjectFolderCatalog(paths.databaseFile, { readOnly: true });
      try {
        for (const rec of catalog.list()) {
          if (rec.root && !seen.has(rec.root)) {
            seen.add(rec.root);
            out.push(rec.root);
          }
        }
      } finally {
        catalog.close();
      }
    } catch {
      /* ignore catalog read errors */
    }
    return out;
  };
  const mediaChannel = createMediaChannelHandlers({
    nativeRestoreDatabasePath: paths.databaseFile,
    orchestrator: jobOrchestrator,
    jobStore: localDatabase.jobDispatch,
    workerStatus: () => workerSupervisor.status(),
    workerRunNonce: () => workerSupervisor.currentRunNonce(),
    projectDocuments: localDatabase.projectDocuments,
    projectHeads: localDatabase.projectHeads,
    asyncProjectDocuments: folderPorts.documents,
    asyncProjectHeads: folderPorts.heads,
    folderProjects: {
      ...folderControl,
      create: (title, commit, locationToken) =>
        folderControl.create(
          title,
          commit,
          locationToken === undefined
            ? undefined
            : (projectDirectoryPicker.locationFor(locationToken, commit) ?? {}),
        ),
    },
    pickProjectDirectory: projectDirectoryPicker.pick,
    chooseExportDestination: async (filename) => {
      if (testDownloadDirectory !== undefined) return join(testDownloadDirectory, filename);
      if (mainWindow === undefined || mainWindow.isDestroyed()) return undefined;
      const defaultDir = resolveDefaultExportDirectory({
        lastExportDirectory,
        activeProjectFolderRoot: readActiveBoundProjectFolderRoot(),
        configuredProjectsRoot,
        downloadsDirectory: app.getPath('downloads'),
      });
      const safeFilename = path.basename(filename).trim() || 'joy-media-export.mp4';
      const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Export MP4',
        defaultPath: join(defaultDir, safeFilename),
        filters: [{ name: 'MP4', extensions: ['mp4'] }],
      });
      if (result.canceled || !result.filePath) return undefined;
      lastExportDirectory = dirname(result.filePath);
      return result.filePath;
    },
    folderPackageImport,
    assets: localDatabase.localAssets,
    originals,
    library: assetLibrary,
    droppedMediaImports,
    assetLibraryWitnesses,
    whisper: {
      getEndpoint: () => {
        const profile = localDatabase
          .listProviderProfiles()
          .find(
            (candidate) =>
              candidate.provider === 'custom' || candidate.provider === 'openai-compatible',
          );
        return profile === undefined
          ? undefined
          : { endpoint: profile.baseUrl, modelId: profile.modelId };
      },
    },
  });
  let skillWindowLifecycle: DesktopSkillWindowLifecycle | undefined;
  let liveMcpBridge: JoyLiveMcpBridge | undefined;
  verifiedRenderHolder.current = async (input, renderOpts) => {
    const result = await executeNativeLiveHeadlessRender(input, {
      databasePath: paths.databaseFile,
      readHead: async (targetProjectId) => {
        const head = (await folderPorts.heads.readHead(targetProjectId)) as unknown as
          LiveProjectHeadLike | undefined;
        return head && head.bundle
          ? { projectId: targetProjectId, revision: head.revision, bundle: head.bundle }
          : undefined;
      },
      resolveElectronLaunch: () => ({
        command: process.execPath,
        prefixArgs: app.isPackaged
          ? []
          : [path.resolve(dirname(fileURLToPath(import.meta.url)), '../..')],
      }),
      tempRoot: app.getPath('temp'),
    });
    const activeTurnScope = acpBridgeHolder.current?.getActiveTurnScope?.(input.projectId);
    const catalogProjectId =
      renderOpts?.catalogProjectId ?? activeTurnScope?.catalogProjectId ?? input.projectId;
    const timelineProjectId =
      renderOpts?.timelineProjectId ?? activeTurnScope?.timelineProjectId ?? input.projectId;
    const { record, receipt } = verifiedExportRegistry.registerVerifiedExport({
      outputPath: result.outputPath,
      bytes: result.bytes,
      durationSec: result.durationSec,
      width: result.width,
      height: result.height,
      fps: result.fps,
      catalogProjectId,
      timelineProjectId,
    });
    acpBridgeHolder.current?.emitExportCompleted?.(receipt, { projectId: input.projectId });
    if (renderOpts?.skipAutoTelegramDelivery !== true) {
      const deliverableGateway = telegramGateway as typeof telegramGateway & {
        deliverVerifiedExport?: (deliveryInput: {
          readonly profileId?: string | undefined;
          readonly catalogProjectId?: string | undefined;
          readonly projectId: string;
          readonly sessionId?: string | undefined;
          readonly record: VerifiedExportRecord;
        }) => Promise<unknown>;
      };
      if (typeof deliverableGateway.deliverVerifiedExport === 'function') {
        void deliverableGateway
          .deliverVerifiedExport({
            profileId: telegramProfileId,
            catalogProjectId,
            projectId: timelineProjectId,
            ...(activeTurnScope?.sessionId ? { sessionId: activeTurnScope.sessionId } : {}),
            record,
          })
          .catch(() => undefined);
      }
    }
    return { result, record };
  };
  const liveRpc = createLiveProjectHeadRpcExecutor({
    coordinator: acpSkillCoordinator,
    projectsRoot: configuredProjectsRoot ?? null,
    blockedRoots: [userData],
    heads: {
      readHead: async (projectId) =>
        (await folderPorts.heads.readHead(projectId)) as unknown as LiveProjectHeadLike | undefined,
      commit: async (request) =>
        folderPorts.heads.commit(request as Parameters<typeof folderPorts.heads.commit>[0]),
    },
    resolveProjectFolderRoot: (projectId) => resolveBoundProjectFolderRoot(projectId),
    importLocalFile: async (input) => {
      const res = (await folderControl.importLocalFile(input.projectId, {
        filePath: input.filePath,
        assetId: input.assetId,
        expectedRevision: input.expectedRevision,
        mediaKind: input.kind,
        displayName: input.displayName,
        mimeType: input.mimeType,
      })) as Record<string, unknown> | undefined;
      if (
        res &&
        res['kind'] === 'imported' &&
        typeof res['sha256'] === 'string' &&
        typeof res['bytes'] === 'number'
      ) {
        return {
          ok: true,
          assetId: typeof res['assetId'] === 'string' ? res['assetId'] : input.assetId,
          sha256: res['sha256'],
          bytes: res['bytes'],
          stagedPath:
            typeof res['stagedPath'] === 'string'
              ? res['stagedPath']
              : join(input.folderRoot, 'assets', `${res['sha256']}.bin`),
        };
      }
      return {
        ok: false,
        error: `Worker local file import failed (${String(res?.['kind'] ?? 'unavailable')}).`,
      };
    },
    stageFolderAsset: (input) =>
      stageLiveMcpFolderAsset({
        ...input,
        restoreStream: (targetProjectId, request, mode) =>
          folderControl.restoreStream(targetProjectId, request, mode),
      }),
    runHeadlessRender: async (input) => {
      const { result } = await verifiedRenderHolder.current!(input);
      return result;
    },
    registerLocalAsset: (asset, filePath) => {
      localDatabase.localAssets.registerStored(asset as never, filePath);
    },
    onHeadCommitted: ({ projectId, revision, mediaImported }) => {
      mainWindowDelivery.sendToCurrentMainFrame(ACP_STREAM_EVENT_CHANNEL, {
        kind: 'live-project-head-updated',
        projectId,
        revision,
        ...(mediaImported ? { mediaImported: true } : {}),
      });
    },
  });
  const acpBridge = createJoyAcpBridge({
    cwd: () => process.cwd(),
    resolveWorkspaceCwd: (scope) => codingSessions.getWorkspace(scope)?.rootPath,
    appHomes: [app.getPath('userData')],
    acpBindings: localDatabase.acpBindings,
    profileId: () => telegramProfileId,
    dailiesBroker,
    projectDirs: () => {
      if (cachedProjectDirs !== null) return cachedProjectDirs;
      const dirs = configuredProjectsRoot ? [configuredProjectsRoot] : [];
      try {
        const catalog = new SqliteProjectFolderCatalog(paths.databaseFile, { readOnly: true });
        try {
          for (const rec of catalog.list()) {
            if (rec.root && !dirs.includes(rec.root)) dirs.push(rec.root);
          }
        } finally {
          catalog.close();
        }
      } catch {
        /* fallback to configuredProjectsRoot */
      }
      cachedProjectDirs = dirs;
      return dirs;
    },
    liveMcpBridge: () => liveMcpBridge,
  });
  acpBridgeHolder.current = acpBridge;
  void startJoyLiveMcpBridge({
    coordinator: acpSkillCoordinator,
    writeApprovalPolicy: 'staged-proposal',
    requestProposalApproval: (proposal, signal) =>
      acpBridge.requestLiveProposalApproval(proposal, signal),
    // PA-Q fail-closed spend gate: chargeable Runway/Kling jobs require explicit operator approval.
    isSpendDigestApproved: () => false,
    defaultApprovedRootId: defaultPersonalGenLibraryRoot,
    resolveActiveProjectAlias: (requestedProjectId, activeProjectId) => {
      const folderRoot = resolveBoundProjectFolderRoot(activeProjectId);
      return folderRoot
        ? matchesActiveProjectAlias(requestedProjectId, [path.basename(folderRoot)])
        : false;
    },
    rpc: {
      ...liveRpc,
      quotePersonalGeneration: async (args) => {
        const providerId =
          args['providerId'] === 'wangp' ||
          args['providerId'] === 'runway' ||
          args['providerId'] === 'kling'
            ? args['providerId']
            : undefined;
        const projectId = typeof args['projectId'] === 'string' ? args['projectId'] : '';
        const modelId = typeof args['modelId'] === 'string' ? args['modelId'] : '';
        const mediaKind =
          args['mediaKind'] === 'image' || args['mediaKind'] === 'video'
            ? args['mediaKind']
            : undefined;
        const prompt = typeof args['prompt'] === 'string' ? args['prompt'] : '';
        if (!providerId || !projectId || !modelId || !mediaKind || !prompt) {
          throw new Error('Invalid personal generation quote arguments.');
        }
        const refIds = Array.isArray(args['referenceAssetIds'])
          ? args['referenceAssetIds'].filter(
              (v): v is string => typeof v === 'string' && v.trim().length > 0,
            )
          : undefined;
        const quoted = await personalGenerationOrchestrator.quote({
          projectId,
          ...(typeof args['approvedRootId'] === 'string' && args['approvedRootId'].trim().length > 0
            ? { approvedRootId: args['approvedRootId'].trim() }
            : {}),
          providerId,
          modelId,
          mediaKind,
          prompt,
          ...(typeof args['durationSeconds'] === 'number'
            ? { durationSeconds: args['durationSeconds'] }
            : {}),
          ...(typeof args['aspectRatio'] === 'string' ? { aspectRatio: args['aspectRatio'] } : {}),
          ...(typeof args['resolution'] === 'string' ? { resolution: args['resolution'] } : {}),
          ...(typeof args['fps'] === 'number' ? { fps: args['fps'] } : {}),
          ...(typeof args['seed'] === 'number' && Number.isInteger(args['seed'])
            ? { seed: args['seed'] }
            : {}),
          ...(typeof args['templateId'] === 'string' ? { templateId: args['templateId'] } : {}),
          ...(typeof args['steps'] === 'number' && Number.isInteger(args['steps'])
            ? { steps: args['steps'] }
            : {}),
          ...(typeof args['negativePrompt'] === 'string'
            ? { negativePrompt: args['negativePrompt'] }
            : {}),
          ...(typeof args['loraPreset'] === 'string' && args['loraPreset'].trim().length > 0
            ? { loraPreset: args['loraPreset'].trim() }
            : {}),
          ...(typeof args['startAssetId'] === 'string'
            ? { startImageRef: args['startAssetId'] }
            : {}),
          ...(refIds && refIds.length > 0 ? { referenceAssetRefs: refIds } : {}),
        });
        return {
          durableJobId: quoted.durableJobId,
          approvedRootId: quoted.approvedRootId,
          accountRefId: quoted.accountRefId,
          connectionGeneration: quoted.connectionGeneration,
          quote: quoted.quote,
          approvalDigest: quoted.approvalDigest,
        };
      },
      submitApprovedPersonalGeneration: async (req, signal) => {
        let submitPayload: Parameters<typeof personalGenerationOrchestrator.submitApproved>[0];
        if (req.providerId === 'wangp' && !req.approvalDigest) {
          const quoted = await personalGenerationOrchestrator.quote({
            projectId: req.projectId,
            ...(req.approvedRootId ? { approvedRootId: req.approvedRootId } : {}),
            providerId: 'wangp',
            modelId: req.modelId,
            mediaKind: req.mediaKind,
            prompt: req.prompt,
            ...(req.durationSeconds === undefined ? {} : { durationSeconds: req.durationSeconds }),
            ...(req.aspectRatio === undefined ? {} : { aspectRatio: req.aspectRatio }),
            ...(req.resolution === undefined ? {} : { resolution: req.resolution }),
            ...(req.fps === undefined ? {} : { fps: req.fps }),
            ...(req.seed === undefined ? {} : { seed: req.seed }),
            ...(req.templateId === undefined ? {} : { templateId: req.templateId }),
            ...(req.steps === undefined ? {} : { steps: req.steps }),
            ...(req.negativePrompt === undefined ? {} : { negativePrompt: req.negativePrompt }),
            ...(req.loraPreset === undefined ? {} : { loraPreset: req.loraPreset }),
            ...(req.startAssetId === undefined ? {} : { startImageRef: req.startAssetId }),
            ...(req.referenceAssetIds && req.referenceAssetIds.length > 0
              ? { referenceAssetRefs: req.referenceAssetIds }
              : {}),
          });
          submitPayload = {
            durableJobId: quoted.durableJobId,
            projectId: req.projectId,
            approvedRootId: quoted.approvedRootId,
            providerId: 'wangp',
            accountRefId: quoted.accountRefId,
            connectionGeneration: quoted.connectionGeneration,
            modelId: quoted.modelId,
            mediaKind: quoted.mediaKind,
            prompt: quoted.prompt,
            ...(quoted.durationSeconds === undefined
              ? {}
              : { durationSeconds: quoted.durationSeconds }),
            ...(quoted.aspectRatio === undefined ? {} : { aspectRatio: quoted.aspectRatio }),
            ...(quoted.resolution === undefined ? {} : { resolution: quoted.resolution }),
            ...(quoted.fps === undefined ? {} : { fps: quoted.fps }),
            ...(quoted.seed === undefined ? {} : { seed: quoted.seed }),
            ...(quoted.templateId === undefined ? {} : { templateId: quoted.templateId }),
            ...(quoted.steps === undefined ? {} : { steps: quoted.steps }),
            ...(quoted.negativePrompt === undefined
              ? {}
              : { negativePrompt: quoted.negativePrompt }),
            ...(quoted.loraPreset === undefined ? {} : { loraPreset: quoted.loraPreset }),
            ...(quoted.startImageRef === undefined ? {} : { startImageRef: quoted.startImageRef }),
            ...(quoted.referenceAssetRefs && quoted.referenceAssetRefs.length > 0
              ? { referenceAssetRefs: quoted.referenceAssetRefs }
              : {}),
            ...(quoted.quote.known === true && quoted.quote.quoteId !== undefined
              ? { quoteId: quoted.quote.quoteId }
              : {}),
            ...(quoted.quote.known === true && quoted.quote.estimatedCredits !== undefined
              ? { estimatedCredits: quoted.quote.estimatedCredits }
              : {}),
            ...(quoted.quote.known === true && quoted.quote.pricingSource !== undefined
              ? { pricingSource: quoted.quote.pricingSource }
              : {}),
            blocksCharge: quoted.quote.blocksCharge,
            approvalDigest: quoted.approvalDigest,
          };
        } else {
          submitPayload = {
            durableJobId: req.durableJobId,
            projectId: req.projectId,
            approvedRootId: req.approvedRootId ?? defaultPersonalGenLibraryRoot(),
            providerId: req.providerId,
            accountRefId: req.accountRefId,
            connectionGeneration: req.connectionGeneration,
            modelId: req.modelId,
            mediaKind: req.mediaKind,
            prompt: req.prompt,
            ...(req.durationSeconds === undefined ? {} : { durationSeconds: req.durationSeconds }),
            ...(req.aspectRatio === undefined ? {} : { aspectRatio: req.aspectRatio }),
            ...(req.resolution === undefined ? {} : { resolution: req.resolution }),
            ...(req.fps === undefined ? {} : { fps: req.fps }),
            ...(req.seed === undefined ? {} : { seed: req.seed }),
            ...(req.templateId === undefined ? {} : { templateId: req.templateId }),
            ...(req.steps === undefined ? {} : { steps: req.steps }),
            ...(req.negativePrompt === undefined ? {} : { negativePrompt: req.negativePrompt }),
            ...(req.loraPreset === undefined ? {} : { loraPreset: req.loraPreset }),
            ...(req.startAssetId === undefined ? {} : { startImageRef: req.startAssetId }),
            ...(req.referenceAssetIds && req.referenceAssetIds.length > 0
              ? { referenceAssetRefs: req.referenceAssetIds }
              : {}),
            ...(req.quote?.known === true && req.quote.quoteId !== undefined
              ? { quoteId: req.quote.quoteId }
              : {}),
            ...(req.quote?.known === true && req.quote.estimatedCredits !== undefined
              ? { estimatedCredits: req.quote.estimatedCredits }
              : {}),
            ...(req.quote?.known === true && req.quote.pricingSource !== undefined
              ? { pricingSource: req.quote.pricingSource }
              : {}),
            ...(req.quote?.blocksCharge === undefined
              ? {}
              : { blocksCharge: req.quote.blocksCharge }),
            approvalDigest: req.approvalDigest ?? '',
          };
        }
        const job = await personalGenerationOrchestrator.submitApproved(submitPayload);
        if (req.awaitCompletion === true) {
          const deadline = Date.now() + 120_000;
          while (!signal.aborted && Date.now() < deadline) {
            const latest = personalGenerationOrchestrator
              .listJobs()
              .find((item) => item.durableJobId === job.durableJobId);
            if (
              latest &&
              (latest.phase === 'completed' ||
                latest.phase === 'failed' ||
                latest.phase === 'cancelled' ||
                latest.lifecycle.cancellationState === 'stop-tracking')
            ) {
              return {
                job: latest,
                libraryAssetIds: latest.importedOutputs.map((out) => out.libraryAssetId),
              };
            }
            await new Promise((resolve) => setTimeout(resolve, 1_500));
          }
        }
        return {
          job,
          libraryAssetIds: job.importedOutputs.map((out) => out.libraryAssetId),
        };
      },
      getPersonalGenerationStatus: async (args) => {
        const action =
          args['action'] === 'cancel' || args['action'] === 'get' ? args['action'] : 'list';
        const jobId = typeof args['jobId'] === 'string' ? args['jobId'] : undefined;
        if (action === 'cancel' && jobId) {
          const job = await personalGenerationOrchestrator.cancelOrStop(jobId, 'cancel');
          return {
            action: 'cancel',
            job,
            libraryAssetIds: job.importedOutputs.map((out) => out.libraryAssetId),
          };
        }
        const jobs = personalGenerationOrchestrator.listJobs();
        if (action === 'get' && jobId) {
          const found = jobs.find((item) => item.durableJobId === jobId);
          if (!found) {
            throw new Error(`Generation job "${jobId}" was not found.`);
          }
          return {
            action: 'get',
            job: found,
            libraryAssetIds: found.importedOutputs.map((out) => out.libraryAssetId),
          };
        }
        const limit = typeof args['limit'] === 'number' ? args['limit'] : 25;
        return {
          action: 'list',
          jobs: jobs.slice(0, limit),
        };
      },
    },
  })
    .then((bridge) => {
      liveMcpBridge = bridge;
    })
    .catch(() => {
      liveMcpBridge = undefined;
    });
  const ipcHandlers = createIpcHandlers({
    acpBridge,
    telegramGateway,
    telegramAcpBroker: acpBridge,
    codingSessions,
    profileId: telegramProfileId,
    waveformPeaks,
    agentRequests,
    onRegisterCancelHandler: (cancel) => {
      ipcCancelHandlers.push(cancel);
    },
    folderWorker,
    fileRegistry,
    workerSupervisor,
    localDatabase,
    assetLibraryWitnesses,
    generationJobs,
    flushStorageData: storageFlush.markDirty,
    mediaChannel,
    probeMedia: async (path) => {
      const probe = await checksumFile(path);
      return { ...probe, kind: classifyMediaKind(path) };
    },
    showOpenDialog: async () => {
      const win =
        BrowserWindow.getFocusedWindow() ?? mainWindow ?? BrowserWindow.getAllWindows()[0];
      const result = win
        ? await dialog.showOpenDialog(win, { properties: ['openFile'] })
        : await dialog.showOpenDialog({ properties: ['openFile'] });
      return { canceled: result.canceled, path: result.filePaths[0] };
    },
    showOpenDirectoryDialog: async () => {
      const win =
        BrowserWindow.getFocusedWindow() ?? mainWindow ?? BrowserWindow.getAllWindows()[0];
      const result = win
        ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
        : await dialog.showOpenDialog({ properties: ['openDirectory'] });
      return { canceled: result.canceled, path: result.filePaths[0] };
    },
    // Opens the asset library folder in the OS file browser. shell.openPath
    // resolves with the reason it failed, or an empty string when it worked.
    openDirectory: async (directory) => shell.openPath(directory),
    // Works out whether the library sits on a drive that is always there. The settings reply waits for it only a
    // moment (ipc-handlers DRIVE_TYPE_WAIT_MS); the app asks once at start so the answer is already cached.
    classifyDrive: async (directory) => classifyDriveOfDirectory(directory),
    secretStore,
    providerBroker,
    personalMcpService,
    personalGenerationOrchestrator,
    stagedFramesDirectory: join(app.getPath('userData'), 'generated', 'frames'),
    localBridgesStore,
    isLocalOnly: isLocalOnlyMode,
    providerSignIn: (provider, context, call) => signInRunner(provider, context, call),
    openExternal: (url) => shell.openExternal(url),
    signInAttempts,
    providerSignOut: (record) =>
      revokeChatGptRefreshToken({ record, fetch: (url, init) => fetch(url, init) }),
    handleWindowControl: (action) => {
      const win =
        BrowserWindow.getFocusedWindow() ?? mainWindow ?? BrowserWindow.getAllWindows()[0];
      if (!win) return false;
      switch (action) {
        case 'minimize':
          win.minimize();
          return true;
        case 'maximize':
          return toggleWindowMaximize(win);
        case 'fullscreen':
          return toggleWindowFullscreen(win);
        case 'close':
          // Write the renderer's DOM storage out before the window is destroyed.
          storageFlush.flushNow();
          win.close();
          return true;
        case 'is-maximized':
          return isWindowMaximizedOrFullscreen(win);
      }
    },
  });

  ipcMain.handle('joy-desktop-chatgpt-chrome', async (event, id: unknown, ...extra: unknown[]) => {
    if (
      shuttingDown ||
      process.platform !== 'win32' ||
      extra.length > 0 ||
      !isProfileSettingsMainFrame(event, mainWindow) ||
      (id !== undefined && (typeof id !== 'string' || id.length === 0 || id.length > 256))
    )
      return false;
    try {
      const result = await ipcHandlers['desktop.provider-profile.sign-in'](
        { provider: 'chatgpt', ...(typeof id === 'string' ? { id } : {}) },
        { openChatGptInChrome },
      );
      return result.ok;
    } catch {
      return false;
    }
  });

  ipcMain.handle('joy-desktop-copy-chatgpt-link', (event, ...args: unknown[]) => ({
    ok:
      args.length === 0 &&
      !shuttingDown &&
      isProfileSettingsMainFrame(event, mainWindow) &&
      signInAttempts.copyChatGptLink((link) => clipboard.writeText(link)),
  }));

  ipcMain.handle('joy-desktop-copy-support-report', (event, report: unknown) => ({
    ok:
      !shuttingDown &&
      isProfileSettingsMainFrame(event, mainWindow) &&
      writeSupportReport(report, clipboard),
  }));

  ipcMain.handle(ACP_REVEAL_EXPORT_CHANNEL, (event, exportId: unknown) => {
    if (shuttingDown || !isProfileSettingsMainFrame(event, mainWindow)) {
      return { ok: false, error: 'Blocked IPC request.' };
    }
    const senderOrigin = originOfPageUrl(event.senderFrame?.url ?? '');
    if (senderOrigin === undefined || !isAllowedEditorOrigin(senderOrigin, !isDev)) {
      return { ok: false, error: 'Blocked IPC request.' };
    }
    if (typeof exportId !== 'string') {
      return { ok: false, error: 'Invalid export reference.' };
    }
    const verified = verifiedExportRegistry.resolveVerifiedPath(exportId);
    if (!verified.ok) {
      return { ok: false, error: verified.error };
    }
    shell.showItemInFolder(verified.canonicalOutputPath);
    return { ok: true };
  });

  // The preload consumes a trusted recorder click before sending begin. Main binds
  // the resulting one-shot grant to the actual packaged editor frame and window.
  ipcMain.on('joy-desktop-voiceover-permission', (event, request: unknown) => {
    const message =
      request !== null && typeof request === 'object'
        ? (request as { action?: unknown; id?: unknown })
        : undefined;
    if (message?.action === 'begin') {
      const grant = voiceoverPermission.begin(event);
      event.returnValue = grant === undefined ? { ok: false } : { ok: true, grant };
      return;
    }
    if (message?.action === 'cancel') voiceoverPermission.cancel(event, message.id);
    event.returnValue = { ok: true };
  });

  // The profile bridge is synchronous to preserve the guarded Storage contract.
  // The actual main frame, not a renderer-supplied origin, owns this capability.
  ipcMain.on('joy-desktop-profile-settings', (event, request: unknown) => {
    if (shuttingDown || !isProfileSettingsMainFrame(event, mainWindow)) {
      event.returnValue = { ok: false, error: 'Blocked profile settings request' };
      return;
    }
    try {
      event.returnValue = {
        ok: true,
        data: dispatchProfileSettingsBridge(app.getPath('userData'), request),
      };
    } catch (error) {
      event.returnValue = profileSettingsBridgeFailure(error);
    }
  });

  ipcMain.on('joy-desktop-fresh-agent-policy', (event, policyState: unknown) => {
    if (shuttingDown || !managedProfile || !isProfileSettingsMainFrame(event, mainWindow)) {
      event.returnValue = false;
      return;
    }
    try {
      const storage = session.defaultSession.getStoragePath();
      const same = (value: string) => {
        const actual = realpathSync.native(value),
          expected = realpathSync.native(managedProfile!);
        return process.platform === 'win32'
          ? actual.toLowerCase() === expected.toLowerCase()
          : actual === expected;
      };
      if (
        !storage ||
        !same(storage) ||
        !same(app.getPath('userData')) ||
        !same(app.getPath('sessionData'))
      ) {
        event.returnValue = false;
        return;
      }
      const state =
        policyState === 'absent' || policyState === 'existing' ? policyState : 'unknown';
      event.returnValue = consumeFreshDesktopProfile(managedProfile, state);
    } catch {
      event.returnValue = false;
    }
  });

  ipcMain.handle(DROP_FILES_ENDPOINT, async (event, files: unknown) => {
    if (shuttingDown) return { ok: false, error: 'Application is shutting down' };
    const senderOrigin = originOfPageUrl(event.senderFrame?.url ?? '');
    if (senderOrigin === undefined || !isAllowedEditorOrigin(senderOrigin)) {
      console.error(`[joy-desktop] refused IPC from ${senderOrigin ?? 'an unreadable frame'}`);
      return { ok: false, error: 'Blocked IPC request' };
    }
    try {
      return { ok: true, data: await droppedMediaImports.prepareDroppedPaths(files) };
    } catch {
      return { ok: false, error: 'Dropped files could not be prepared' };
    }
  });

  // The sender frame is what the browser reports, so it decides whether a page may call at all.
  // The origin inside the request is the renderer's own claim, and dispatch checks it as well.
  ipcMain.handle('joy-desktop-ipc', async (event, request: IpcRequest) => {
    if (shuttingDown) return { ok: false, error: 'Application is shutting down' };
    if (request?.channel === PAIRED_TITLE_CHANNEL) {
      const isCurrent = () =>
        pairedTitleAvailable &&
        !shuttingDown &&
        mainWindow?.isDestroyed() === false &&
        request.origin === 'joy-media-app://renderer' &&
        isPairedTitleMainFrame(event, mainWindow);
      return pairedTitle
        .dispatch(request.payload, isCurrent, event.sender.id)
        .then((data) => ({ ok: true, data }));
    }
    const packageImportChannel =
      request?.channel === 'desktop.media.project.folder.package-import' ||
      request?.channel === 'desktop.media.project.folder.duplicate';
    if (packageImportChannel && !isProfileSettingsMainFrame(event, mainWindow))
      return { ok: false, error: 'Blocked IPC request' };
    const folderSpeech =
      request?.channel === 'desktop.media.speech.run' &&
      typeof request.payload === 'object' &&
      request.payload !== null &&
      Object.hasOwn(request.payload, 'folderSource');
    if (folderSpeech && (shuttingDown || !isProfileSettingsMainFrame(event, mainWindow)))
      return { ok: false, error: 'Blocked IPC request' };
    const pickerChannel = request?.channel === 'desktop.media.project.folder.pick';
    const nativeExportSave = request?.channel === 'desktop.media.render.save-verified';
    const agentCapability = request?.channel === 'desktop.agent-capability';
    const agentStream =
      request?.channel === 'desktop.agent.stream-v1.start' ||
      request?.channel === 'desktop.agent.stream-v1.cancel';
    const agentCancelV1 = request?.channel === 'desktop.agent.cancel-v1';
    if (agentCapability && (shuttingDown || !isProfileSettingsMainFrame(event, mainWindow)))
      return { ok: false, error: 'Blocked IPC request' };
    if (nativeExportSave && (shuttingDown || !isProfileSettingsMainFrame(event, mainWindow)))
      return { ok: false, error: 'Blocked IPC request' };
    if (pickerChannel && (shuttingDown || !isProfileSettingsMainFrame(event, mainWindow)))
      return { ok: false, error: 'Blocked IPC request' };
    const savedOriginalChannel = request?.channel === SAVED_FOLDER_ORIGINAL_CHANNEL;
    if (savedOriginalChannel && (shuttingDown || !isProfileSettingsMainFrame(event, mainWindow)))
      return { ok: false, error: 'Blocked IPC request' };
    if (
      request?.channel === 'desktop.media.project.folder.prores-preview' &&
      (shuttingDown || !isProfileSettingsMainFrame(event, mainWindow))
    )
      return { ok: false, error: 'Blocked IPC request' };
    if (
      isStockChannel(request?.channel ?? '') &&
      (shuttingDown || !isProfileSettingsMainFrame(event, mainWindow))
    )
      return { ok: false, error: 'Blocked IPC request' };
    if (
      (request?.channel === 'desktop.media.project.folder.create' ||
        request?.channel === 'desktop.media.project.folder.close' ||
        request?.channel === 'desktop.media.project.folder.preview' ||
        request?.channel === 'desktop.media.project.folder.preview.release' ||
        request?.channel === 'desktop.media.project.folder.restore-original' ||
        request?.channel === 'desktop.media.project.folder.recovery' ||
        request?.channel === 'desktop.media.project.folder.import-dropped' ||
        request?.channel === 'desktop.media.project.folder.import-stream' ||
        request?.channel === 'desktop.media.project.folder.font-read' ||
        request?.channel === 'desktop.media.project.folder.font-import' ||
        request?.channel === 'desktop.media.project.folder.replacement-stream' ||
        request?.channel === 'desktop.media.project.folder.import-replacement') &&
      event.senderFrame !== event.sender.mainFrame
    )
      return { ok: false, error: 'Blocked IPC request' };
    const senderOrigin = originOfPageUrl(event.senderFrame?.url ?? '');
    if (
      request?.channel === WAVEFORM_PEAK_READ_CHANNEL ||
      request?.channel === WAVEFORM_PEAK_CANCEL_CHANNEL
    ) {
      const page = waveformPage;
      const isCurrent = () =>
        !shuttingDown &&
        page === waveformPage &&
        senderOrigin !== undefined &&
        senderOrigin === request.origin &&
        originOfPageUrl(event.senderFrame?.url ?? '') === senderOrigin &&
        isAllowedEditorOrigin(senderOrigin, !isDev) &&
        isProfileSettingsMainFrame(event, mainWindow);
      if (!isCurrent()) return { ok: false, error: 'Blocked IPC request' };
      return dispatchIpcRequest(ipcHandlers, request, { waveformPage: { page, isCurrent } });
    }
    if (agentCancelV1 || request?.channel === 'desktop.agent.request' || agentCapability) {
      const owner =
        !shuttingDown &&
        senderOrigin !== undefined &&
        senderOrigin === request.origin &&
        isAllowedEditorOrigin(senderOrigin, !isDev) &&
        isProfileSettingsMainFrame(event, mainWindow);
      if (owner) return dispatchIpcRequest(ipcHandlers, request, { agentPage: agentStreamPage });
      return { ok: false, error: 'Blocked IPC request' };
    }
    if (agentStream) {
      const boundFrame =
        senderOrigin === undefined || senderOrigin !== request.origin
          ? undefined
          : mainWindowDelivery.bindMainFrame(event, {
              expectedOrigin: senderOrigin,
              packagedOnlyOrigins: !isDev,
            });
      if (boundFrame === undefined) return { ok: false, error: 'Blocked IPC request' };
      const page = agentStreamPage;
      return dispatchIpcRequest(ipcHandlers, request, {
        agentStream: {
          page,
          publish(message) {
            if (page === agentStreamPage) {
              boundFrame.send(AGENT_STREAM_EVENT_CHANNEL, message);
            }
          },
        },
      });
    }
    if (isAcpChannel(request?.channel ?? '')) {
      const boundFrame =
        senderOrigin === undefined || senderOrigin !== request.origin
          ? undefined
          : mainWindowDelivery.bindMainFrame(event, {
              expectedOrigin: senderOrigin,
              packagedOnlyOrigins: !isDev,
            });
      if (boundFrame === undefined) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      const page = agentStreamPage;
      return dispatchIpcRequest(ipcHandlers, request, {
        acpStream: {
          page,
          publish(message) {
            if (page === agentStreamPage) {
              boundFrame.send(AGENT_STREAM_EVENT_CHANNEL, message);
            }
          },
          publishUiEvent(uiEvent) {
            if (page === agentStreamPage) {
              boundFrame.send(ACP_STREAM_EVENT_CHANNEL, uiEvent);
            }
          },
        },
      });
    }
    if (isTelegramChannel(request?.channel ?? '')) {
      const boundFrame =
        senderOrigin === undefined || senderOrigin !== request.origin
          ? undefined
          : mainWindowDelivery.bindMainFrame(event, {
              expectedOrigin: senderOrigin,
              packagedOnlyOrigins: !isDev,
            });
      if (boundFrame === undefined) {
        return { ok: false, error: 'Blocked IPC request' };
      }
      return dispatchIpcRequest(ipcHandlers, request, {
        telegramSender: {
          windowId: boundFrame.windowId,
          frameId: boundFrame.frameId,
          origin: boundFrame.origin,
          isMainFrame: boundFrame.isMainFrame,
          sendRequest(channelRequest) {
            return boundFrame.send(TELEGRAM_CHANNEL_REQUEST_EVENT, channelRequest);
          },
        },
      });
    }
    const isPersonalProviderChannel =
      typeof request?.channel === 'string' &&
      (request.channel.startsWith('desktop.personal-providers.') ||
        request.channel.startsWith('desktop.personal-generation.'));
    if (
      isPersonalProviderChannel &&
      (shuttingDown ||
        senderOrigin === undefined ||
        senderOrigin !== request.origin ||
        !isAllowedEditorOrigin(senderOrigin, !isDev) ||
        !isProfileSettingsMainFrame(event, mainWindow))
    ) {
      return { ok: false, error: 'Blocked IPC request' };
    }
    const packagedScopedChannel =
      packageImportChannel ||
      pickerChannel ||
      (!isDev && nativeExportSave) ||
      (!isDev && agentCapability) ||
      (!isDev && isPersonalProviderChannel) ||
      savedOriginalChannel ||
      folderSpeech ||
      request?.channel === 'desktop.media.project.folder.prores-preview' ||
      isJoyCodeSessionChannel(request?.channel ?? '') ||
      isApprovedProjectHeadChannel(request?.channel ?? '') ||
      request?.channel === 'desktop.media.project.folder.create' ||
      request?.channel === 'desktop.media.project.folder.close' ||
      request?.channel === 'desktop.media.project.folder.preview' ||
      request?.channel === 'desktop.media.project.folder.preview.release' ||
      request?.channel === 'desktop.media.project.folder.restore-original' ||
      request?.channel === 'desktop.media.project.folder.recovery' ||
      request?.channel === 'desktop.media.project.folder.import-dropped' ||
      request?.channel === 'desktop.media.project.folder.import-stream' ||
      request?.channel === 'desktop.media.project.folder.font-read' ||
      request?.channel === 'desktop.media.project.folder.font-import' ||
      request?.channel === 'desktop.media.project.folder.replacement-stream' ||
      request?.channel === 'desktop.media.project.folder.import-replacement' ||
      (!isDev &&
        typeof request?.channel === 'string' &&
        (isStockChannel(request.channel) ||
          request.channel.startsWith('desktop.media.project.head.') ||
          request.channel.startsWith('desktop.media.project.import.')));
    if (senderOrigin === undefined || !isAllowedEditorOrigin(senderOrigin, packagedScopedChannel)) {
      console.error(`[joy-desktop] refused IPC from ${senderOrigin ?? 'an unreadable frame'}`);
      return { ok: false, error: 'Blocked IPC request' };
    }
    if (
      request?.channel === 'desktop.media.project.folder.close' &&
      isPairedTitleMainFrame(event, mainWindow)
    ) {
      const payload = request.payload as { projectId?: unknown } | null | undefined;
      if (typeof payload?.projectId === 'string') {
        pairedTitle.cancel(payload.projectId);
        pairedTitle.noteClosed(event.sender.id, payload.projectId);
        if (skillWindowLifecycle?.getActiveProjectId() === payload.projectId) {
          skillWindowLifecycle.setActiveProjectId('local-editor-project');
        }
      }
    }
    if (
      (request?.channel === 'desktop.media.project.head.get' ||
        request?.channel === 'desktop.media.project.head.put' ||
        request?.channel === 'desktop.media.project.head.commit-approved') &&
      isProfileSettingsMainFrame(event, mainWindow)
    ) {
      const payload = request.payload as { projectId?: unknown } | null | undefined;
      if (typeof payload?.projectId === 'string' && payload.projectId.trim().length > 0) {
        skillWindowLifecycle?.setActiveProjectId(payload.projectId);
      }
    }
    const stockFrame = isStockChannel(request.channel) ? event.senderFrame : undefined;
    const response = await dispatchIpcRequest(
      ipcHandlers,
      request,
      stockFrame == null
        ? undefined
        : {
            stockSearchOwner: `${event.sender.id}:${stockFrame.processId}:${stockFrame.routingId}`,
          },
    );
    if (
      request?.channel === 'desktop.media.project.folder.create' &&
      isProfileSettingsMainFrame(event, mainWindow) &&
      response.ok
    ) {
      const createdData = (response as { data?: { projectId?: unknown } }).data;
      if (typeof createdData?.projectId === 'string' && createdData.projectId.trim().length > 0) {
        skillWindowLifecycle?.setActiveProjectId(createdData.projectId);
      }
    }
    return response;
  });

  app.on('second-instance', (_event, argv) => {
    const link = argv.find((arg) => arg.startsWith('joy://'));
    const deepLink = link ? parseProjectDeepLink(link) : undefined;
    if (deepLink) {
      // Wave 2: forward to the renderer's project-open command once the local project
      // store exists. For now, focusing the existing window is the safe no-op.
    }
    // Focus the main window itself: the loading window may be the first window in the list.
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  // A render source is either a registered local asset (its stored original) or a file the user
  // selected in this session. Both are resolved here, in the main process, and never sent out.
  const resolveSourcePath = (refId: string): string =>
    localDatabase.localAssets.storedPath(refId) ??
    fileRegistry.resolvePath({ kind: 'local-file', id: refId, displayName: '' });

  const shutdown = registerShutdownHooks({
    onAppEvent: (event, listener) => {
      if (event === 'before-quit') app.on('before-quit', (quitEvent) => listener(quitEvent));
      else app.on('window-all-closed', () => listener());
    },
    onProcessSignal: (signalName, listener) => process.on(signalName, listener),
    beforeShutdown: async () => {
      shuttingDown = true;
      skillWindowLifecycle?.dispose();
      skillWindowLifecycle = undefined;
      acpBridge.dispose();
      dailiesBroker.dispose();
      verifiedExportRegistry.clear();
      if (liveMcpBridge) {
        const bridgeToClose = liveMcpBridge;
        liveMcpBridge = undefined;
        await bridgeToClose.close().catch(() => {});
      }
      waveformPeaks.revoke();
      pairedTitle.cancel();
      storageFlush.flushNow();
      droppedMediaImports.cancelFolderImports();
      await Promise.all([folderControl.waitForRecoveryPublications(), folderPackageImport.stop()]);
    },
    stopChannels: async () => {
      await telegramGateway.shutdown();
    },
    stopWorker: async () => {
      shuttingDown = true;
      generationJobs.stop();
      await localJobApiStart?.catch(() => undefined);
      await folderControl.stopPreviewStreams();
      const results = await Promise.allSettled([
        workerSupervisor.stopAndWait(),
        folderWorker.shutdown(),
        folderPackageWorker.shutdown(),
      ]);
      const failures = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (failures.length > 0)
        throw new AggregateError(
          failures.map((result) => result.reason),
          'Worker shutdown failed',
        );
    },
    discardUploads: async () => {
      await mediaChannel.discardProjectImports();
      await originals.abortAllOriginalUploads();
    },
    flushStorage: () => storageFlush.flushNow(),
    flush: async () => {
      await localJobApi?.close().catch(() => undefined);
      localDatabase.close();
    },
    quit: () => app.quit(),
    onQuitRequested: () => {
      quitting = true;
    },
    onError: (error) => console.error('Shutdown failed', error),
  });

  // Crash-triggered fallback for the Media Foundation video encoder (see gpu-encode-fallback.ts). It
  // must be installed before the app is ready, because Chromium reads switches at startup.
  installGpuEncodeFallback(
    {
      commandLine: app.commandLine,
      shutdown,
      isQuitting: () => quitting,
      quit: () => app.quit(),
      relaunch: (options) => app.relaunch(options),
      exit: (code) => app.exit(code),
      onChildProcessGone: (listener) =>
        app.on('child-process-gone', (_event, details) => listener(details)),
      log: (message) => console.error(message),
    },
    process.argv,
  );

  app.whenReady().then(async () => {
    if (shuttingDown) return;
    generationJobs.resume();
    // A restarted process has no registration-bound roots for staged exports.
    // Leave their catalog entries in place rather than sweep the current library.
    // Marks, but never deletes, any profile whose stored key cannot be read (PLAN-v4 §9c).
    // Keys are read only after ready: safeStorage is not guaranteed to work before it.
    void checkProfileCredentials(localDatabase, secretStore).catch(() => undefined);
    // Telegram gateway stays OFF by default (zero network calls unless explicitly enabled in this profile).
    if (!isSmokeMode) {
      powerMonitor.on('suspend', () => telegramGateway.onSystemSuspend());
      powerMonitor.on('resume', () => {
        void telegramGateway.onSystemResume().catch(() => undefined);
      });
      void telegramGateway.startIfEnabled().catch(() => undefined);
    }
    // The drive-type question (a Windows query that can take seconds) is asked once now, in the background, so the
    // Asset Library Storage dialog finds the answer cached and opens with the folder shown at once.
    void classifyDriveOfDirectory(localDatabase.getAssetLibraryDirectory()).catch(() => undefined);
    try {
      localJobApiStart = startLocalJobApi({
        orchestrator: jobOrchestrator,
        currentWorkerRunNonce: () => workerSupervisor.currentRunNonce(),
        onCurrentWorkerHello: () => hostHealth.record('worker-hello'),
        derivativeDirectory: join(paths.mediaRoot, 'derivatives'),
        openFolderSpeechSource: createFolderSpeechSource(folderControl),
        sourceSize: async (refId) => statSync(resolveSourcePath(refId)).size,
        openSource: (refId) => createReadStream(resolveSourcePath(refId)),
        onWarning: (message) => console.warn(message),
        completeAi: createWorkerCompletion(providerBroker),
      });
      localJobApi = await localJobApiStart;
    } catch (error) {
      // Without the local API the Worker cannot connect. The rest of the app still opens.
      hostHealth.record('worker-unavailable');
      console.error('local job API did not start', error);
    }
    if (shuttingDown) return;
    // The Worker starts with the app, once the loopback job API it connects to is listening.
    if (localJobApi !== undefined) workerSupervisor.start();
    Menu.setApplicationMenu(null);
    // Only the installed copy claims the joy:// scheme (see registerJoyProtocol). A smoke run leaves the host alone.
    if (!isSmokeMode) {
      registerJoyProtocol(app, {
        execPath: process.execPath,
        localAppData: process.env['LOCALAPPDATA'],
        platform: process.platform,
        appImage: process.env['APPIMAGE'],
      });
    }

    if (!isDev) {
      const rendererRoot = join(__dirname, '..', '..', 'renderer');
      const normalizeForCompare = (value: string): string => {
        const resolved = path.resolve(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      const isConfinedUnderRendererRoot = (rootDir: string, candidate: string): boolean => {
        const rel = path.relative(normalizeForCompare(rootDir), normalizeForCompare(candidate));
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
      };
      protocol.handle(PACKAGED_RENDERER_SCHEME, (request) => {
        let url: URL;
        try {
          url = new URL(request.url);
        } catch {
          return new Response('Bad Request', { status: 400 });
        }
        if (url.hostname !== 'renderer') {
          return new Response('Forbidden', { status: 403 });
        }
        if (url.pathname.startsWith('/_joy-folder-preview/'))
          return folderControl.servePreview(request);
        if (url.pathname.startsWith('/_joy-prores-preview/'))
          return folderControl.serveProresPreview(request);
        if (url.pathname.startsWith('/_joy-saved-folder-original/'))
          return folderControl.serveSavedOriginal(request);
        let decodedPathname: string;
        try {
          decodedPathname = decodeURIComponent(url.pathname);
        } catch {
          return new Response('Bad Request', { status: 400 });
        }
        if (decodedPathname.includes('\0') || decodedPathname.includes('\\')) {
          return new Response('Forbidden', { status: 403 });
        }
        const relPath =
          decodedPathname === '/' ? 'index.html' : decodedPathname.replace(/^\/+/, '');
        const filePath = path.resolve(rendererRoot, relPath);
        if (!isConfinedUnderRendererRoot(rendererRoot, filePath)) {
          return new Response('Forbidden', { status: 403 });
        }
        try {
          const realRoot = realpathSync(rendererRoot);
          const realTarget = realpathSync(filePath);
          if (!isConfinedUnderRendererRoot(realRoot, realTarget)) {
            return new Response('Forbidden', { status: 403 });
          }
        } catch {
          return new Response('Not Found', { status: 404 });
        }
        if (/^\/media\/reference\/[\w-]+\.(mp4|m4a)$/u.test(decodedPathname)) {
          return localMediaResponse(
            filePath,
            decodedPathname.endsWith('.m4a') ? 'audio/mp4' : 'video/mp4',
            request.method,
            request.headers.get('range'),
          );
        }
        // The global `fetch` (Node/undici) this used to call has no `file:` scheme support and
        // always rejects with "not implemented... yet..." — Electron's own `net.fetch` is the
        // documented way to serve a local file from `protocol.handle`, and the only one of the
        // two that actually works here.
        return net.fetch(pathToFileURL(filePath).toString());
      });
    }

    protocol.handle('joy-asset', async (request) => {
      try {
        if (request.method === 'OPTIONS') {
          return new Response(null, {
            status: 204,
            headers: {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
              'Access-Control-Allow-Headers': '*',
            },
          });
        }
        const url = new URL(request.url);
        let relPath: string;
        try {
          relPath = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
        } catch {
          // A broken %-sequence is a bad request, not a server fault.
          return new Response('Bad Request', {
            status: 400,
            headers: { 'Access-Control-Allow-Origin': '*' },
          });
        }
        if (relPath.startsWith('library/')) {
          relPath = relPath.slice('library/'.length);
        }
        const baseDir = localDatabase.getAssetLibraryDirectory();
        const resolvedPath = resolveLibraryAssetPath(baseDir, relPath);
        if (resolvedPath === undefined) {
          return new Response('Forbidden', {
            status: 403,
            headers: { 'Access-Control-Allow-Origin': '*' },
          });
        }
        if (!existsSync(resolvedPath) || !statSync(resolvedPath).isFile()) {
          return new Response('Not Found', {
            status: 404,
            headers: { 'Access-Control-Allow-Origin': '*' },
          });
        }
        const ext = extname(resolvedPath).toLowerCase();
        const extMime: Record<string, string> = {
          '.mp4': 'video/mp4',
          '.m4v': 'video/mp4',
          '.mov': 'video/quicktime',
          '.webm': 'video/webm',
          '.mkv': 'video/x-matroska',
          '.avi': 'video/x-msvideo',
          '.ogv': 'video/ogg',
          '.wav': 'audio/wav',
          '.mp3': 'audio/mpeg',
          '.m4a': 'audio/mp4',
          '.aac': 'audio/aac',
          '.flac': 'audio/flac',
          '.ogg': 'audio/ogg',
          '.opus': 'audio/opus',
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.gif': 'image/gif',
          '.svg': 'image/svg+xml',
          '.avif': 'image/avif',
        };
        const mimeType =
          extMime[ext] ??
          sniffMediaMime(readFileHead(resolvedPath, 32)) ??
          'application/octet-stream';
        const response = localMediaResponse(
          resolvedPath,
          mimeType,
          request.method,
          request.headers.get('range'),
        );
        const headers = new Headers(response.headers);
        headers.set('Access-Control-Allow-Origin', '*');
        headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        headers.set(
          'Access-Control-Expose-Headers',
          'Content-Range, Accept-Ranges, Content-Length',
        );
        headers.set('X-Content-Type-Options', 'nosniff');
        headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      } catch {
        return new Response('Server Error', {
          status: 500,
          headers: { 'Access-Control-Allow-Origin': '*' },
        });
      }
    });

    protocol.handle('joy-stock-preview', async (request) => {
      const previewCsp = "default-src 'none'; sandbox";
      const corsHeaders = stockPreviewCorsHeaders(
        request.headers.get('origin'),
        isDev,
        DEV_RENDERER_URL,
      );
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            ...corsHeaders,
            'access-control-allow-methods': 'GET, HEAD, OPTIONS',
            'access-control-allow-headers': 'Range',
            'content-security-policy': previewCsp,
          },
        });
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return stockPreviewErrorResponse(405, corsHeaders);
      }
      let tokenMatch: RegExpExecArray | null = null;
      try {
        const pathname = new URL(request.url).pathname;
        tokenMatch = /^\/([0-9a-f-]{36})$/i.exec(pathname);
      } catch {
        tokenMatch = null;
      }
      if (tokenMatch === null) {
        return stockPreviewErrorResponse(403, corsHeaders);
      }
      try {
        const preview = await fetchStockPreviewByToken(tokenMatch[1]!, { signal: request.signal });
        const total = preview.body.byteLength;
        const headers = new Headers();
        headers.set('content-type', preview.contentType);
        headers.set('accept-ranges', 'bytes');
        headers.set('cache-control', 'private, max-age=600');
        headers.set('content-security-policy', previewCsp);
        for (const [name, value] of Object.entries(corsHeaders)) headers.set(name, value);

        const rangeHeader = request.headers.get('range');
        const rangeMatch =
          rangeHeader !== null ? /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim()) : null;
        if (rangeMatch !== null && total > 0) {
          const start = Number(rangeMatch[1]);
          const end = rangeMatch[2] ? Math.min(total - 1, Number(rangeMatch[2])) : total - 1;
          if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start > end ||
            start >= total
          ) {
            headers.set('content-range', `bytes */${total}`);
            return new Response(null, { status: 416, headers });
          }
          const slice = preview.body.subarray(start, end + 1);
          headers.set('content-length', String(slice.byteLength));
          headers.set('content-range', `bytes ${start}-${end}/${total}`);
          return new Response(request.method === 'HEAD' ? null : new Uint8Array(slice), {
            status: 206,
            headers,
          });
        }

        headers.set('content-length', String(total));
        return new Response(request.method === 'HEAD' ? null : new Uint8Array(preview.body), {
          status: 200,
          headers,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : '';
        const status = /unknown or expired/i.test(msg) ? 403 : 502;
        return stockPreviewErrorResponse(status, corsHeaders);
      }
    });

    protocol.handle('joy-acp-peek', (request) =>
      handleAcpPeekProtocolRequest(request, dailiesBroker, { isDev }),
    );

    // Media checks always deny; only an explicit, one-shot audio request can consume
    // a voiceover grant. Other permissions retain the existing fullscreen policy.
    installVoiceoverPermission(session.defaultSession, voiceoverPermission);

    session.defaultSession.on('will-download', (_event, item, contents) => {
      const filename = path.basename(item.getFilename());
      if (testDownloadDirectory !== undefined) {
        item.setSavePath(join(testDownloadDirectory, filename));
        return;
      }
      if (contents !== mainWindow?.webContents || !item.getURL().startsWith('blob:')) return;
      const origin = originOfPageUrl(item.getURL().slice('blob:'.length));
      if (origin === undefined || !isAllowedEditorOrigin(origin, !isDev)) return;
      const extension = path.extname(filename).toLowerCase();
      if (extension !== '.mp4' && extension !== '.png') return;
      const format = extension.slice(1).toUpperCase();
      item.setSaveDialogOptions({
        title: `Export ${format}`,
        defaultPath: join(app.getPath('downloads'), filename),
        filters: [{ name: format, extensions: [extension.slice(1)] }],
      });
    });

    const win = new BrowserWindow({
      // Main windows start hidden so presentMainWindow maximizes them to the display work area (leaving the OS taskbar visible) before first show.
      ...buildMainWindowOptions(join(__dirname, '..', 'preload', 'preload.cjs'), false, [
        ...(testApiBaseUrl === undefined
          ? []
          : [`${DESKTOP_TEST_API_BASE_ARGUMENT}${testApiBaseUrl}`]),
        ...(pairedTitleAvailable ? ['--joy-media-paired-title'] : []),
      ]),
      ...windowIconOption(),
    });
    mainWindow = win;
    const mainWindowHandle = mainWindowDelivery.attachWindow(win);
    if (isDev && !isSmokeMode) presentMainWindow(win);
    const rendererGoneHandlers: Array<
      (event: Electron.Event, details: Electron.RenderProcessGoneDetails) => void
    > = [];
    const didStartLoadingHandlers: Array<() => void> = [];
    const windowClosedHandlers: Array<() => void> = [];
    win.webContents.on('render-process-gone', (event, details) => {
      for (const handler of rendererGoneHandlers) handler(event, details);
    });
    win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      for (const handler of didStartLoadingHandlers) handler();
    });
    win.on('closed', () => {
      for (const handler of windowClosedHandlers) handler();
    });
    rendererGoneHandlers.push(() => hostHealth.record('renderer-gone'));
    win.webContents.on('did-finish-load', () => hostHealth.record('renderer-loaded'));
    win.webContents.on('context-menu', (_event, params) => {
      const descriptors = buildContextMenuDescriptors({
        isEditable: params.isEditable,
        selectionText: params.selectionText,
        linkURL: params.linkURL,
        editFlags: params.editFlags,
      });
      const template: Electron.MenuItemConstructorOptions[] = descriptors.map((item) => {
        if ('type' in item) return { type: 'separator' };
        if ('action' in item) {
          return {
            label: item.label,
            enabled: item.enabled,
            click: () => {
              clipboard.writeText(item.copyText);
            },
          };
        }
        return {
          label: item.label,
          role: item.role,
          enabled: item.enabled,
        };
      });
      Menu.buildFromTemplate(template).popup({ window: win });
    });
    const revokeVoiceover = () => {
      if (mainWindow === win) voiceoverPermission.revoke();
    };
    win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      revokeVoiceover();
    });
    didStartLoadingHandlers.push(revokeVoiceover);
    rendererGoneHandlers.push(revokeVoiceover);
    win.on('close', revokeVoiceover);
    windowClosedHandlers.push(revokeVoiceover);
    // Alt+F4 and the taskbar close button skip the window control, so every close flushes too.
    let closeAfterRecovery = false;
    win.on('close', (event) => {
      storageFlush.flushNow();
      const packageStop = folderPackageImport.stop();
      if (!folderControl.hasRecoveryPublication() && !folderPackageImport.hasPublication()) return;
      event.preventDefault();
      if (closeAfterRecovery) return;
      closeAfterRecovery = true;
      void Promise.all([folderControl.waitForRecoveryPublications(), packageStop]).then(() => {
        if (!win.isDestroyed()) win.close();
      });
    });
    cancelWhenPageGoes(agentRequests, win);
    skillWindowLifecycle = attachDesktopSkillWindowLifecycle({
      coordinator: acpSkillCoordinator,
      windowId: mainWindowHandle.windowId,
      browserWindow: win,
      initialProjectId: skillWindowLifecycle?.getActiveProjectId() ?? 'local-editor-project',
      isAllowedLoadedPage: () => {
        if (!mainWindowHandle.isCurrentWindow()) return false;
        try {
          if (win.isDestroyed() || win.webContents.isDestroyed()) return false;
          const loadedOrigin = originOfPageUrl(win.webContents.getURL());
          return loadedOrigin !== undefined && isAllowedEditorOrigin(loadedOrigin, !isDev);
        } catch (error) {
          if (isElectronObjectDestroyedError(error)) return false;
          throw error;
        }
      },
    });
    const replaceAgentStreamPage = (): void => {
      if (!mainWindowHandle.isCurrentWindow()) return;
      agentStreamPage = {};
      waveformPeaks.revoke(waveformPage);
      waveformPage = {};
      acpBridge.cancelAllActiveTurns();
      abortTransientIpcRequests();
    };
    didStartLoadingHandlers.push(() => {
      invalidateFolderCatalogCache();
      replaceAgentStreamPage();
    });
    rendererGoneHandlers.push(() => {
      invalidateFolderCatalogCache();
      replaceAgentStreamPage();
    });
    windowClosedHandlers.push(() => {
      invalidateFolderCatalogCache();
      replaceAgentStreamPage();
    });
    const cancelPairedTitle = () => {
      if (mainWindow === win) pairedTitle.cancel();
    };
    const pairedTitleWindowKey = mainWindowHandle.webContentsId;
    const forgetPairedTitle = () => {
      pairedTitle.forgetWindow(pairedTitleWindowKey);
    };
    attachTelegramEditorWindowLifecycle({
      win: {
        on: (event, listener) => win.on(event as never, listener),
        webContents: {
          on: (event, listener) => {
            // Subframe/in-place navigations (e.g. `<iframe srcdoc>` mounts) emit raw
            // `did-start-loading`; `attachTelegramEditorWindowLifecycle` already listens to
            // `did-start-navigation` with `isMainFrame === true && isInPlace !== true`.
            if (event === 'did-start-loading') return win.webContents;
            return win.webContents.on(event as never, listener);
          },
        },
      },
      handle: mainWindowHandle,
      delivery: mainWindowDelivery,
      gateway: telegramGateway,
      statusEventChannel: TELEGRAM_STATUS_EVENT,
      onWindowTeardown: () => {
        if (mainWindow === win) {
          mainWindow = undefined;
        }
      },
    });
    win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        forgetPairedTitle();
      }
    });
    rendererGoneHandlers.push(forgetPairedTitle);
    win.webContents.on('destroyed', forgetPairedTitle);
    didStartLoadingHandlers.push(cancelPairedTitle);
    rendererGoneHandlers.push(cancelPairedTitle);
    win.on('close', cancelPairedTitle);
    windowClosedHandlers.push(cancelPairedTitle);
    // Media snapshot tokens belong to this renderer lifetime, not to a reloaded page.
    const revokePreviews = () => {
      if (mainWindow === win) {
        droppedMediaImports.cancelFolderImports();
        folderPackageImport.revoke();
        void folderControl.revokePreviewStreams();
      }
    };
    didStartLoadingHandlers.push(revokePreviews);
    rendererGoneHandlers.push(revokePreviews);
    windowClosedHandlers.push(revokePreviews);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    if (!isDev && !isSmokeMode) showPackagedWindowWhenLoaded(win);
    void win.loadURL(resolveRendererTarget(isDev));
    if (isDev) {
      // A development window loads the editor dev server. While it does not answer, the window shows the JOY Media
      // loading page and checks the server every few seconds, then opens the editor as soon as it answers.
      const loadingPage = `data:text/html;charset=utf-8,${encodeURIComponent(
        devLoadingPageHtml(readLoadingLogoDataUrl()),
      )}`;
      let loadingShownAt = 0;
      let poll: ReturnType<typeof setInterval> | undefined;
      const stopPolling = (): void => {
        if (poll !== undefined) clearInterval(poll);
        poll = undefined;
      };
      const startPolling = (): void => {
        if (poll !== undefined) return;
        poll = setInterval(() => {
          void fetch(DEV_RENDERER_URL, { signal: AbortSignal.timeout(1500) })
            .then((response) => {
              if (!response.ok || win.isDestroyed()) return;
              stopPolling();
              // The bar gets to finish before the editor opens.
              const wait = Math.max(0, loadingShownAt + DEV_LOADING_BAR_MS - Date.now());
              setTimeout(() => {
                if (!win.isDestroyed()) void win.loadURL(DEV_RENDERER_URL);
              }, wait);
            })
            .catch(() => undefined);
        }, DEV_RENDERER_RETRY_MS);
      };
      windowClosedHandlers.push(stopPolling);
      win.webContents.on(
        'did-fail-load',
        (_event, errorCode, _errorDescription, _validatedUrl, isMainFrame) => {
          // -3 is an aborted navigation, not a missing server, and a subframe failure is not the page itself.
          if (errorCode === -3 || !isMainFrame || win.isDestroyed()) return;
          loadingShownAt = Date.now();
          void win.loadURL(loadingPage);
          startPolling();
        },
      );
    }

    if (isSmokeMode && isDev) {
      // By this point `app.whenReady()` has resolved, the window above is constructed, and
      // `ipcMain.handle('joy-desktop-ipc', ...)` was registered unconditionally above (before
      // this smoke branch even exists) — so the three claims in this log line are all already
      // true, not aspirational. The delay just gives the log line time to flush before quit.
      console.log(
        '[joy-desktop] electron runtime smoke passed: app ready, window initialized, IPC wired',
      );
      setTimeout(() => {
        app.quit();
      }, 300);
    } else if (isSmokeMode) {
      // Packaged smoke (`test:smoke-packaged`): unlike the dev-mode branch above, this waits
      // for the real `joy-media-app://renderer/index.html` load to actually finish before
      // declaring success, so a missing/broken `apps/desktop/renderer` staging
      // (`package-release.mjs --unpacked`/`--staging`) or a broken preload bridge fails the
      // check with a non-zero exit instead of a false-positive log line.
      let failureReason: string | undefined;
      win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
        failureReason ??= `did-fail-load: ${errorCode} ${errorDescription}`;
      });
      win.webContents.on('preload-error', (_event, preloadPath, error) => {
        failureReason ??= `preload-error: ${preloadPath}: ${error.message}`;
      });
      rendererGoneHandlers.push((_event, details) => {
        failureReason ??= `render-process-gone: ${details.reason}`;
      });
      const finishSmoke = () => {
        setTimeout(() => {
          // `app.exit` skips the before-quit shutdown hooks. Stop the Worker here: a staged app
          // has one, and left running it outlives the smoke and holds the caller's output pipes.
          workerSupervisor.stop();
          if (failureReason) {
            console.error(`[joy-desktop] packaged renderer smoke failed: ${failureReason}`);
            app.exit(1);
          } else {
            console.log(
              `[joy-desktop] packaged renderer smoke passed: loaded ${resolveRendererTarget(isDev)} cleanly`,
            );
            app.exit(0);
          }
        }, 300);
      };
      win.webContents.once('did-finish-load', finishSmoke);
      // `did-finish-load` never fires on a hard load failure - fail on our own timeout instead
      // of hanging forever.
      setTimeout(() => {
        if (!win.isDestroyed()) {
          failureReason ??= 'timed out waiting for did-finish-load';
          finishSmoke();
        }
      }, 5000);
    }
  });
}
