/**
 * Permissions → Content-Security-Policy. The sandboxed preview iframe and the
 * headless export runtime both load a scene under this generated CSP (§20.4).
 * The policy is default-deny: only what the manifest declares is opened, and
 * network is confined to the declared origins (empty allowlist → no network).
 */

import type { ScenePermissionsV1 } from './manifest.js';

/**
 * Builds a strict CSP string from a scene's permissions. `connect-src` is the
 * only network surface a scene can reach, and only to its declared origins.
 */
export function generateSceneCsp(permissions: ScenePermissionsV1): string {
  const origins = [...new Set(permissions.network)].filter((origin) => origin.length > 0);
  const connectSrc = origins.length === 0 ? "'none'" : origins.join(' ');
  // Assets/fonts arrive as inlined data:/blob: handles from the resolver, never
  // by the scene reaching out on its own — so img/font/media stay off the network.
  const directives = [
    "default-src 'none'",
    // Preview packages are delivered by JOY as revocable blob: URLs. A data:
    // URL is accepted too for self-contained/offline packages. Neither opens a
    // network origin, and both still execute inside the allow-scripts-only
    // opaque-origin iframe. `unsafe-inline` is limited to JOY's generated
    // bootstrap bridge in that iframe.
    "script-src 'unsafe-inline' blob: data:",
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    'font-src data: blob:',
    'media-src data: blob:',
    `connect-src ${connectSrc}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "worker-src 'none'",
  ];
  return directives.join('; ');
}

/**
 * Strict offline loopback CSP for `openfilm-0.1` scenes served from an ephemeral
 * `127.0.0.1` folder server. Zero external origins are permitted.
 */
export const OPENFILM_OFFLINE_LOOPBACK_CSP = [
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' data: blob:",
  "base-uri 'self'",
  "form-action 'none'",
  "object-src 'none'",
  "frame-ancestors 'self'",
].join('; ');

/**
 * Strict offline CSP for `openfilm-0.1` preview inside an opaque `srcdoc` iframe
 * (where `'self'` is unavailable, so only inline/data/blob resources are allowed).
 */
export const OPENFILM_SANDBOX_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' data: blob:",
  "style-src 'unsafe-inline' data: blob:",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data: blob:',
  'connect-src data: blob:',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "worker-src 'none'",
].join('; ');

/**
 * Mandatory Chromium launch arguments enforcing zero external DNS resolution or
 * background network chatter for headless `openfilm-0.1` scene rendering.
 */
export const OPENFILM_CHROMIUM_OFFLINE_ARGS: readonly string[] = [
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-extensions',
  '--disable-sync',
  '--no-first-run',
  '--hide-scrollbars',
  '--autoplay-policy=no-user-gesture-required',
];

/** Builds the offline loopback CSP header value for `openfilm-0.1` scene HTTP responses. */
export function generateOpenFilmOfflineCsp(options?: {
  readonly frameAncestors?: string | undefined;
}): string {
  if (!options?.frameAncestors) return OPENFILM_OFFLINE_LOOPBACK_CSP;
  return OPENFILM_OFFLINE_LOOPBACK_CSP.replace(
    "frame-ancestors 'self'",
    `frame-ancestors ${options.frameAncestors}`,
  );
}

/**
 * Runtime URL gate paired with Playwright route interception:
 * permits ONLY the scene's own `http://127.0.0.1:<port>` origin, `data:`, `blob:`,
 * or `about:blank`. Every other origin, hostname (including `localhost`), or protocol fails closed.
 */
export function isAllowedOfflineSceneUrl(rawUrl: string, loopbackOrigin: string): boolean {
  if (rawUrl === 'about:blank' || /^(?:data|blob):/i.test(rawUrl)) return true;
  try {
    const target = new URL(rawUrl);
    const origin = new URL(loopbackOrigin);
    if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1') return false;
    if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1') return false;
    return target.origin === origin.origin;
  } catch {
    return false;
  }
}
