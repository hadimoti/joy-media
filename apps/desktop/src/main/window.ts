import { ALLOWED_EDITOR_ORIGINS } from '../origin-policy.js';

/** The custom scheme used to serve the packaged renderer build. Registered as a
 * "standard, secure" privileged scheme in the electron entrypoint so it behaves like
 * https:// for origin checks, CSP, and fetch — see electron-entry.ts. */
export const PACKAGED_RENDERER_SCHEME = 'joy-media-app';
export const PACKAGED_RENDERER_ORIGIN = `${PACKAGED_RENDERER_SCHEME}://renderer`;

/** The dev-server origin the editor-web Vite server listens on. Must stay in the
 * shared allow-list (`origin-policy.ts`) or the IPC bridge will reject every request. */
export const DEV_RENDERER_URL = 'http://localhost:5173';

if (!(ALLOWED_EDITOR_ORIGINS as readonly string[]).includes(DEV_RENDERER_URL)) {
  throw new Error(`${DEV_RENDERER_URL} must be an allowed editor origin`);
}

/** Picks what the BrowserWindow should load. Pure so it is unit-testable without Electron. */
export function resolveRendererTarget(isDev: boolean): string {
  return isDev ? DEV_RENDERER_URL : `${PACKAGED_RENDERER_ORIGIN}/index.html`;
}

/** How often a development window checks the editor while it shows the loading page. */
export const DEV_RENDERER_RETRY_MS = 1000;

/** How long the loading bar takes to fill. The editor opens once the bar is full and the editor server has answered. */
export const DEV_LOADING_BAR_MS = 2800;

/** How long the packaged splash loading bar fills before presenting the ready app window. */
export const PACKAGED_SPLASH_BAR_MS = 1800;

/**
 * A packaged start shows the JOY Media loading window after a short grace period only if its renderer is still loading.
 * Fast starts show the renderer directly without a loading-window flash.
 */
export const PACKAGED_LOADING_DELAY_MS = 300;

export interface PackagedLoadingGate {
  readonly rendererReady: () => void;
  readonly dispose: () => void;
}

export interface PackagedSplashGate extends PackagedLoadingGate {
  readonly splashShown: () => void;
}

/** Delays the loading window, while allowing a ready renderer to skip it and show immediately. */
export function createPackagedLoadingGate(
  showLoading: () => void,
  showRenderer: () => void,
): PackagedLoadingGate {
  let rendererIsReady = false;
  let disposed = false;
  const timer = setTimeout(() => {
    if (!rendererIsReady && !disposed) showLoading();
  }, PACKAGED_LOADING_DELAY_MS);

  return {
    rendererReady: () => {
      if (rendererIsReady || disposed) return;
      rendererIsReady = true;
      clearTimeout(timer);
      showRenderer();
    },
    dispose: () => {
      disposed = true;
      clearTimeout(timer);
    },
  };
}

/**
 * Shows the JOY Media loading splash immediately on launch and lets its loading bar complete
 * before presenting the main window, ensuring both the splash animation and renderer finish cleanly.
 */
export function createPackagedSplashGate(
  showLoading: () => void,
  showRenderer: () => void,
  minDurationMs: number = PACKAGED_SPLASH_BAR_MS,
): PackagedSplashGate {
  let rendererIsReady = false;
  let barComplete = false;
  let presented = false;
  let disposed = false;
  let barTimer: ReturnType<typeof setTimeout> | undefined;

  const tryPresent = (): void => {
    if (presented || disposed || !rendererIsReady || !barComplete) return;
    presented = true;
    showRenderer();
  };

  const startBarTimer = (): void => {
    if (disposed || barTimer !== undefined) return;
    barTimer = setTimeout(() => {
      barComplete = true;
      tryPresent();
    }, minDurationMs);
  };

  showLoading();
  // Fallback timer in case the splash window never fires ready-to-show (e.g. headless fallback).
  const fallbackTimer = setTimeout(() => {
    if (!disposed && barTimer === undefined) {
      barComplete = true;
      tryPresent();
    }
  }, minDurationMs + 1000);

  return {
    splashShown: () => {
      clearTimeout(fallbackTimer);
      startBarTimer();
    },
    rendererReady: () => {
      if (rendererIsReady || disposed) return;
      rendererIsReady = true;
      tryPresent();
    },
    dispose: () => {
      disposed = true;
      clearTimeout(fallbackTimer);
      if (barTimer !== undefined) clearTimeout(barTimer);
    },
  };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** The app's own colours (apps/editor-web/src/app.css): black ground, light text, gold accent. */
function loadingPageCss(barMs: number): string {
  return [
    'html,body{height:100%;margin:0;box-sizing:border-box}',
    'body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:20px;',
    'background:#000000;color:#ececef;border:1px solid #3a3a40;border-radius:10px;overflow:hidden;',
    "font-family:'Inter Variable','Vazirmatn Variable','Noto Sans Arabic',Tahoma,system-ui,sans-serif}",
    'img{width:116px;height:116px;object-fit:contain;transform-origin:50% 50%;animation:wiggle 2.4s ease-in-out infinite}',
    '.wordmark{margin:0;font-size:40px;font-weight:700;letter-spacing:0.02em}',
    '.status{margin:0;font-size:14px;color:#a8a8b0;letter-spacing:0.01em}',
    '.bar{width:248px;height:6px;border-radius:999px;background:#1e1e1e;border:1px solid #3a3a3a;overflow:hidden}',
    `.bar i{display:block;height:100%;transform:scaleX(0);transform-origin:left center;background:linear-gradient(90deg,#f4b72f,#ffc94f);animation:fill ${barMs}ms cubic-bezier(.22,.61,.36,1) forwards}`,
    '@keyframes fill{to{transform:scaleX(1)}}',
    '@keyframes wiggle{0%{transform:rotate(0deg)}10%{transform:rotate(-7deg)}20%{transform:rotate(6deg)}30%{transform:rotate(-5deg)}40%{transform:rotate(3deg)}50%{transform:rotate(-2deg)}60%,100%{transform:rotate(0deg)}}',
    '@media (prefers-reduced-motion:reduce){img{animation:none}}',
  ].join('');
}

/**
 * The page a window shows while the editor is not ready yet (the development server, or a packaged start): the JOY
 * Media logo, a loading line, and a bar that fills over the loading time. There is no button. It is dark, in the app's
 * style, never mentions a server, and makes no network request (it is a data: page with a strict Content-Security-Policy).
 */
export function devLoadingPageHtml(
  logoDataUrl: string | undefined,
  barMs: number = DEV_LOADING_BAR_MS,
): string {
  const logo =
    logoDataUrl === undefined
      ? '<p class="wordmark">JOY Media</p>'
      : `<img src="${escapeHtml(logoDataUrl)}" alt="JOY Media" width="116" height="116">`;
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`,
    '<title>JOY Media</title>',
    `<style>${loadingPageCss(barMs)}</style>`,
    '</head><body>',
    logo,
    '<p class="status">Loading JOY Media&hellip;</p>',
    '<div class="bar" role="progressbar" aria-label="Loading JOY Media"><i></i></div>',
    '</body></html>',
  ].join('');
}

/** The security-relevant subset of `BrowserWindowConstructorOptions['webPreferences']`.
 * Every field here is load-bearing: flipping any of them weakens the sandbox boundary
 * the rest of this package assumes. */
export interface SecureWebPreferences {
  readonly sandbox: true;
  readonly contextIsolation: true;
  readonly nodeIntegration: false;
  readonly nodeIntegrationInWorker: false;
  readonly webviewTag: false;
  readonly preload: string;
}

export function buildSecureWebPreferences(preloadPath: string): SecureWebPreferences {
  return {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    webviewTag: false,
    preload: preloadPath,
  };
}

export interface DesktopWindowPresentation {
  isFullScreen(): boolean;
  setFullScreen(fullscreen: boolean): void;
  isMaximized(): boolean;
  maximize(): void;
  unmaximize(): void;
}

export function isWindowMaximizedOrFullscreen(win: DesktopWindowPresentation): boolean {
  return win.isFullScreen() || win.isMaximized();
}

/** The window restore button exits native fullscreen or restores a maximized window. */
export function toggleWindowMaximize(win: DesktopWindowPresentation): boolean {
  if (win.isFullScreen()) {
    win.setFullScreen(false);
    return false;
  }
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
  return win.isMaximized();
}

export function toggleWindowFullscreen(win: DesktopWindowPresentation): boolean {
  const fullscreen = !win.isFullScreen();
  win.setFullScreen(fullscreen);
  return fullscreen;
}

/** Maximizes the main window to the display work area (leaving the OS taskbar visible) before showing it. */
export function presentMainWindow(
  win: Pick<DesktopWindowPresentation, 'isFullScreen' | 'isMaximized' | 'maximize'> & {
    show(): void;
  },
): void {
  if (!win.isFullScreen() && !win.isMaximized()) win.maximize();
  win.show();
}

export function buildMainWindowOptions(
  preloadPath: string,
  show: boolean,
  additionalArguments?: readonly string[],
) {
  return {
    width: 1440,
    height: 900,
    fullscreen: false,
    show,
    frame: false,
    titleBarStyle: 'hidden' as const,
    backgroundColor: '#000000',
    webPreferences: {
      ...buildSecureWebPreferences(preloadPath),
      ...(additionalArguments === undefined
        ? {}
        : { additionalArguments: [...additionalArguments] }),
    },
  };
}
