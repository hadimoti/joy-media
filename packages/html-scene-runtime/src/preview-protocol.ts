/**
 * Preview iframe protocol (WP-04.4). The host and an `allow-scripts` scene
 * iframe exchange only versioned, structured messages; neither side receives a
 * host object, DOM handle, or arbitrary command channel.
 */

import type { HtmlSceneDomOverrideV1 } from '@joy-media/project-schema';
import { BEAT_REACTIVE_BROWSER_MODULE } from './beat-reactive.js';
import { generateSceneCsp, OPENFILM_SANDBOX_PREVIEW_CSP } from './csp.js';
import { isRecord, sceneDiagnostic } from './diagnostics.js';
import type { SceneDiagnostic } from './diagnostics.js';
import type { AnySceneManifestV1 } from './manifest.js';
import { OVERRIDES_PAGE_SCRIPT } from './vendor/openfilm/overrides.js';
import { HOST_FLAG, injectFirst } from './vendor/openfilm/prelude.js';

export interface ScenePreviewUpdate {
  readonly type: 'joy.scene.update.v1';
  readonly instanceId: string;
  readonly timeUs: number;
  readonly variables: Readonly<Record<string, string | number | boolean>>;
  readonly domOverrides?: readonly HtmlSceneDomOverrideV1[] | undefined;
  readonly mode?: 'render' | 'scrub' | undefined;
}

export interface ScenePreviewLifecycle {
  readonly type: 'joy.scene.suspend.v1' | 'joy.scene.resume.v1';
  readonly instanceId: string;
}

/** Host → scene: request an RGBA surface of the current painted frame. */
export interface ScenePreviewCapture {
  readonly type: 'joy.scene.capture.v1';
  readonly instanceId: string;
  readonly requestId: string;
  readonly width: number;
  readonly height: number;
}

export type ScenePreviewMessage = ScenePreviewUpdate | ScenePreviewLifecycle | ScenePreviewCapture;

export interface ScenePreviewReady {
  readonly type: 'joy.scene.ready.v1';
  readonly instanceId: string;
}

export interface ScenePreviewFailure {
  readonly type: 'joy.scene.failure.v1';
  readonly instanceId: string;
  readonly diagnostic: SceneDiagnostic;
}

/** Scene → host: transferable RGBA bytes for Pixi `video-frame` bitmaps. */
export interface ScenePreviewSurface {
  readonly type: 'joy.scene.surface.v1';
  readonly instanceId: string;
  readonly requestId: string;
  readonly width: number;
  readonly height: number;
  readonly rgba: ArrayBuffer;
  readonly orphanedOverrideSelectors?: readonly string[] | undefined;
}

/** Scene → host: orphaned `domOverrides` selectors reported after an `openfilm-0.1` frame. */
export interface ScenePreviewOrphans {
  readonly type: 'joy.scene.orphans.v1';
  readonly instanceId: string;
  readonly selectors: readonly string[];
}

export type ScenePreviewEvent =
  ScenePreviewReady | ScenePreviewFailure | ScenePreviewSurface | ScenePreviewOrphans;

export interface SandboxedIframeDescriptor {
  readonly sandbox: 'allow-scripts';
  readonly srcDoc: string;
  readonly csp: string;
}

const SAFE_BUNDLE_URL = /^(blob:|data:text\/javascript(?:;[^,]*)?,)/i;

/**
 * The only host↔scene bridge admitted into the opaque iframe. Scene bundles
 * subscribe to the DOM events below (or read `window.__joySceneContext`) and
 * must not expect a host object, DOM handle, or arbitrary command channel.
 */
const PREVIEW_BOOTSTRAP = `(function () {
  'use strict';
  var instanceId = null;
  var suspended = false;
  function validVariables(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.keys(value).every(function (key) {
      var item = value[key];
      return typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean';
    });
  }
  function isTransparent(color) {
    return !color || color === 'transparent' || color === 'rgba(0, 0, 0, 0)';
  }
  function paintTree(ctx, root, width, height) {
    var rootRect = root.getBoundingClientRect();
    var rw = Math.max(1, rootRect.width || width);
    var rh = Math.max(1, rootRect.height || height);
    var sx = width / rw;
    var sy = height / rh;
    ctx.clearRect(0, 0, width, height);
    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        var text = String(node.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!text) return;
        var parent = node.parentElement;
        if (!parent) return;
        var ps = window.getComputedStyle(parent);
        if (ps.display === 'none' || ps.visibility === 'hidden') return;
        var opacity = parseFloat(ps.opacity);
        if (!(opacity > 0)) return;
        var pr = parent.getBoundingClientRect();
        ctx.save();
        ctx.globalAlpha = opacity;
        var textClip = ps.webkitBackgroundClip === 'text' || ps.backgroundClip === 'text';
        var fillColor = ps.webkitTextFillColor || ps.color || '#fff';
        var usedGradient = false;
        if (textClip && isTransparent(fillColor) && ps.backgroundImage && ps.backgroundImage.indexOf('gradient') !== -1) {
          var colorMatches = ps.backgroundImage.match(/(?:rgba?\\([^)]+\\)|#[0-9a-fA-F]{3,8})/g);
          if (colorMatches && colorMatches.length >= 2) {
            var leftX = pr.left - rootRect.left;
            var grad = ctx.createLinearGradient(leftX, 0, leftX + Math.max(1, pr.width), 0);
            for (var gi = 0; gi < colorMatches.length; gi += 1) {
              grad.addColorStop(gi / (colorMatches.length - 1), colorMatches[gi]);
            }
            ctx.fillStyle = grad;
            usedGradient = true;
          } else if (colorMatches && colorMatches.length === 1) {
            ctx.fillStyle = colorMatches[0];
            usedGradient = true;
          }
        }
        if (!usedGradient) {
          ctx.fillStyle = isTransparent(fillColor) ? (ps.color || '#fff') : fillColor;
        }
        ctx.font = ps.font || '16px sans-serif';
        ctx.textBaseline = 'alphabetic';
        var metrics = ctx.measureText(text);
        // Keep font shorthand and glyph layout in authored DOM coordinates; scale the
        // canvas operation itself so font size, position and maximum width agree.
        ctx.scale(sx, sy);
        var textY = (pr.top - rootRect.top) + Math.max(parseFloat(ps.fontSize) || 16, 12) * 0.85;
        ctx.fillText(text, pr.left - rootRect.left, textY, Math.max(1 / sx, pr.width));
        void metrics;
        ctx.restore();
        return;
      }
      if (node.nodeType !== 1) return;
      var el = node;
      var style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return;
      var alpha = parseFloat(style.opacity);
      if (!(alpha > 0)) return;
      var rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        for (var c = el.firstChild; c; c = c.nextSibling) walk(c);
        return;
      }
      var x = (rect.left - rootRect.left) * sx;
      var y = (rect.top - rootRect.top) * sy;
      var w = rect.width * sx;
      var h = rect.height * sy;
      ctx.save();
      ctx.globalAlpha = alpha;
      if (!isTransparent(style.backgroundColor)) {
        ctx.fillStyle = style.backgroundColor;
        ctx.fillRect(x, y, w, h);
      }
      var bw = parseFloat(style.borderTopWidth) || 0;
      if (bw > 0 && !isTransparent(style.borderTopColor)) {
        ctx.strokeStyle = style.borderTopColor;
        ctx.lineWidth = Math.max(1, bw * Math.min(sx, sy));
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
      }
      for (var child = el.firstChild; child; child = child.nextSibling) walk(child);
      ctx.restore();
    }
    walk(root);
  }
  function captureSurface(requestId, width, height) {
    var root = document.getElementById('joy-scene-root');
    if (!root) {
      window.parent.postMessage({
        type: 'joy.scene.failure.v1',
        instanceId: instanceId || '',
        diagnostic: { code: 'SCENE_CAPTURE', message: 'joy-scene-root missing', path: 'root' }
      }, '*');
      return;
    }
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    var ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      window.parent.postMessage({
        type: 'joy.scene.failure.v1',
        instanceId: instanceId || '',
        diagnostic: { code: 'SCENE_CAPTURE', message: '2d context unavailable', path: 'canvas' }
      }, '*');
      return;
    }
    // Paint the live laid-out DOM. SVG HTML embedding taints getImageData in Chromium.
    try {
      paintTree(ctx, root, width, height);
      var imageData = ctx.getImageData(0, 0, width, height);
      var buffer = imageData.data.buffer;
      window.parent.postMessage(
        {
          type: 'joy.scene.surface.v1',
          instanceId: instanceId || '',
          requestId: requestId,
          width: width,
          height: height,
          rgba: buffer
        },
        '*',
        [buffer]
      );
    } catch (error) {
      window.parent.postMessage({
        type: 'joy.scene.failure.v1',
        instanceId: instanceId || '',
        diagnostic: {
          code: 'SCENE_CAPTURE',
          message: error && error.message ? String(error.message) : 'capture failed',
          path: 'surface'
        }
      }, '*');
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  function receive(event) {
    if (event.source !== window.parent) return;
    var message = event.data;
    if (!message || typeof message !== 'object' || typeof message.type !== 'string' ||
        typeof message.instanceId !== 'string') return;
    if (instanceId !== null && message.instanceId !== instanceId) return;
    instanceId = message.instanceId;
    if (message.type === 'joy.scene.suspend.v1') { suspended = true; return; }
    if (message.type === 'joy.scene.resume.v1') { suspended = false; return; }
    if (message.type === 'joy.scene.capture.v1') {
      if (typeof message.requestId !== 'string' ||
          !Number.isSafeInteger(message.width) || message.width < 1 ||
          !Number.isSafeInteger(message.height) || message.height < 1) return;
      captureSurface(message.requestId, message.width, message.height);
      return;
    }
    if (message.type !== 'joy.scene.update.v1' || suspended ||
        !Number.isSafeInteger(message.timeUs) || message.timeUs < 0 ||
        !validVariables(message.variables)) return;
    var context = Object.freeze({
      timeUs: message.timeUs,
      variables: Object.freeze(Object.assign({}, message.variables))
    });
    window.__joySceneContext = context;
    window.dispatchEvent(new CustomEvent('joy.scene.update.v1', { detail: context }));
  }
  window.addEventListener('message', receive);
  // Ready is posted by the scene bundle after __joyScene is defined (not here),
  // so host.update/capture never race an empty root.
}());`;

export interface ScenePreviewEndpoint {
  postMessage(message: ScenePreviewMessage, targetOrigin: '*'): void;
}

/**
 * Sandboxed iframe host bridge for `openfilm-0.1` (`window.film.frame(t)`) scenes.
 * Runs after `HOST_FLAG` (FILM_CLOCK + FONT_GRID + SEEK_INSIDE_FRAME) and `OVERRIDES_PAGE_SCRIPT`.
 * Browser-safe: zero Node dependencies.
 */
const OPENFILM_PREVIEW_BRIDGE = `(function () {
  'use strict';
  window.__MANUAL_RENDER = true;
  var instanceId = '';
  var suspended = false;
  var lastOrphaned = [];
  var lastUpdate = null;
  var readySent = false;
  var frameChain = Promise.resolve();

  function isTransparent(color) {
    return !color || color === 'transparent' || color === 'rgba(0, 0, 0, 0)';
  }

  function paintScene(ctx, width, height) {
    var root = document.body || document.documentElement;
    var rootRect = root.getBoundingClientRect();
    var rw = Math.max(1, rootRect.width || window.innerWidth || width);
    var rh = Math.max(1, rootRect.height || window.innerHeight || height);
    var sx = width / rw;
    var sy = height / rh;
    ctx.clearRect(0, 0, width, height);

    function walk(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        var text = String(node.textContent || '').replace(/\\s+/g, ' ').trim();
        if (!text) return;
        var parent = node.parentElement;
        if (!parent) return;
        var ps = window.getComputedStyle(parent);
        if (ps.display === 'none' || ps.visibility === 'hidden') return;
        var opacity = parseFloat(ps.opacity);
        if (!(opacity > 0)) return;
        var pr = parent.getBoundingClientRect();
        ctx.save();
        ctx.globalAlpha = opacity;
        var textClip = ps.webkitBackgroundClip === 'text' || ps.backgroundClip === 'text';
        var fillColor = ps.webkitTextFillColor || ps.color || '#fff';
        var usedGradient = false;
        if (textClip && isTransparent(fillColor) && ps.backgroundImage && ps.backgroundImage.indexOf('gradient') !== -1) {
          var colorMatches = ps.backgroundImage.match(/(?:rgba?\\([^)]+\\)|#[0-9a-fA-F]{3,8})/g);
          if (colorMatches && colorMatches.length >= 2) {
            var leftX = pr.left - rootRect.left;
            var grad = ctx.createLinearGradient(leftX, 0, leftX + Math.max(1, pr.width), 0);
            for (var gi = 0; gi < colorMatches.length; gi += 1) {
              grad.addColorStop(gi / (colorMatches.length - 1), colorMatches[gi]);
            }
            ctx.fillStyle = grad;
            usedGradient = true;
          } else if (colorMatches && colorMatches.length === 1) {
            ctx.fillStyle = colorMatches[0];
            usedGradient = true;
          }
        }
        if (!usedGradient) {
          ctx.fillStyle = isTransparent(fillColor) ? (ps.color || '#fff') : fillColor;
        }
        ctx.font = ps.font || '16px sans-serif';
        ctx.textBaseline = 'alphabetic';
        ctx.scale(sx, sy);
        var textY = (pr.top - rootRect.top) + Math.max(parseFloat(ps.fontSize) || 16, 12) * 0.85;
        var isRtl = ps.direction === 'rtl';
        if (isRtl) ctx.direction = 'rtl';
        var align = ps.textAlign || (isRtl ? 'right' : 'left');
        if (align === 'center') {
          ctx.textAlign = 'center';
          ctx.fillText(text, (pr.left - rootRect.left) + pr.width / 2, textY, Math.max(1 / sx, pr.width));
        } else if (align === 'right' || (isRtl && align === 'start') || (!isRtl && align === 'end')) {
          ctx.textAlign = 'right';
          ctx.fillText(text, pr.right - rootRect.left, textY, Math.max(1 / sx, pr.width));
        } else {
          ctx.textAlign = 'left';
          ctx.fillText(text, pr.left - rootRect.left, textY, Math.max(1 / sx, pr.width));
        }
        ctx.restore();
        return;
      }
      if (node.nodeType !== 1) return;
      var el = node;
      var style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return;
      var alpha = parseFloat(style.opacity);
      if (!(alpha > 0)) return;
      var rect = el.getBoundingClientRect();
      var x = (rect.left - rootRect.left) * sx;
      var y = (rect.top - rootRect.top) * sy;
      var w = rect.width * sx;
      var h = rect.height * sy;
      ctx.save();
      ctx.globalAlpha = alpha;
      if (rect.width > 0 && rect.height > 0 && !isTransparent(style.backgroundColor)) {
        ctx.fillStyle = style.backgroundColor;
        ctx.fillRect(x, y, w, h);
      }
      if (el.tagName === 'CANVAS' && rect.width > 0 && rect.height > 0) {
        try { ctx.drawImage(el, x, y, w, h); } catch (e) { /* tainted or empty canvas */ }
      } else if (el.tagName === 'IMG' && rect.width > 0 && rect.height > 0 && el.complete && el.naturalWidth > 0) {
        try { ctx.drawImage(el, x, y, w, h); } catch (e) { /* tainted or broken image */ }
      }
      for (var child = el.firstChild; child; child = child.nextSibling) walk(child);
      ctx.restore();
    }
    walk(root);
  }

  function resolveSceneFrameDriver() {
    if (window.film && typeof window.film.frame === 'function') {
      return {
        fn: function (t, mode) { return window.film.frame(t, mode); },
        readsOverrides: window.film.frameReadsOverrides === true
      };
    }
    if (window.openfilm && typeof window.openfilm.frame === 'function') {
      return { fn: function (t, mode) { return window.openfilm.frame(t, mode); }, readsOverrides: false };
    }
    if (window.openfilm && typeof window.openfilm.render === 'function') {
      return { fn: function (t) { return window.openfilm.render(t); }, readsOverrides: false };
    }
    if (window.openfilm && typeof window.openfilm.seek === 'function') {
      return { fn: function (t) { return window.openfilm.seek(t); }, readsOverrides: false };
    }
    if (typeof window.renderAtTime === 'function') {
      return { fn: function (t) { return window.renderAtTime(t); }, readsOverrides: false };
    }
    if (typeof window.seekTo === 'function') {
      return { fn: function (t) { return window.seekTo(t); }, readsOverrides: false };
    }
    if (typeof window.__setTime === 'function') {
      return { fn: function (t) { return window.__setTime(t); }, readsOverrides: false };
    }
    return null;
  }

  function applyFrame(message) {
    lastUpdate = message;
    frameChain = frameChain.then(async function () {
      var driver = resolveSceneFrameDriver();
      if (!driver) return;
      window.__MANUAL_RENDER = true;
      var t = message.timeUs / 1000000;
      if (!driver.readsOverrides && window.__joyOverrides) {
        window.__joyOverrides.restoreAll();
      }
      if (window.filmHost && typeof window.filmHost.time === 'function') {
        window.filmHost.time(t, 0);
      }
      await driver.fn(t, message.mode || 'scrub');
      if (window.filmHost && typeof window.filmHost.settle === 'function') {
        window.filmHost.settle(t);
      }
      if (window.__joyOverrides) {
        lastOrphaned = Array.isArray(message.domOverrides) && message.domOverrides.length > 0
          ? window.__joyOverrides.applyDomOverrides(message.domOverrides)
          : [];
        window.parent.postMessage({
          type: 'joy.scene.orphans.v1',
          instanceId: instanceId,
          selectors: lastOrphaned.slice()
        }, '*');
      }
    }).catch(function (error) {
      window.parent.postMessage({
        type: 'joy.scene.failure.v1',
        instanceId: instanceId,
        diagnostic: {
          code: 'SCENE_FRAME_ERROR',
          message: error && error.message ? String(error.message) : 'openfilm frame failed',
          path: 'frame'
        }
      }, '*');
    });
    return frameChain;
  }

  function captureSurface(requestId, width, height) {
    frameChain.then(function () {
      var canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      var ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        window.parent.postMessage({
          type: 'joy.scene.failure.v1',
          instanceId: instanceId,
          diagnostic: { code: 'SCENE_CAPTURE', message: '2d context unavailable', path: 'canvas' }
        }, '*');
        return;
      }
      try {
        paintScene(ctx, width, height);
        var imageData = ctx.getImageData(0, 0, width, height);
        var buffer = imageData.data.buffer;
        window.parent.postMessage({
          type: 'joy.scene.surface.v1',
          instanceId: instanceId,
          requestId: requestId,
          width: width,
          height: height,
          rgba: buffer,
          orphanedOverrideSelectors: lastOrphaned.slice()
        }, '*', [buffer]);
      } catch (error) {
        window.parent.postMessage({
          type: 'joy.scene.failure.v1',
          instanceId: instanceId,
          diagnostic: {
            code: 'SCENE_CAPTURE',
            message: error && error.message ? String(error.message) : 'capture failed',
            path: 'surface'
          }
        }, '*');
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    });
  }

  function receive(event) {
    if (event.source !== window.parent) return;
    var message = event.data;
    if (!message || typeof message !== 'object' || typeof message.type !== 'string' ||
        typeof message.instanceId !== 'string') return;
    if (instanceId && message.instanceId !== instanceId) return;
    instanceId = message.instanceId;
    if (message.type === 'joy.scene.suspend.v1') { suspended = true; return; }
    if (message.type === 'joy.scene.resume.v1') { suspended = false; return; }
    if (message.type === 'joy.scene.capture.v1') {
      if (typeof message.requestId !== 'string' ||
          !Number.isSafeInteger(message.width) || message.width < 1 ||
          !Number.isSafeInteger(message.height) || message.height < 1) return;
      captureSurface(message.requestId, message.width, message.height);
      return;
    }
    if (message.type !== 'joy.scene.update.v1' || suspended ||
        !Number.isSafeInteger(message.timeUs) || message.timeUs < 0) return;
    applyFrame(message);
  }
  window.addEventListener('message', receive);

  async function waitReady() {
    var deadline = Date.now() + 8000;
    while (!resolveSceneFrameDriver()) {
      if (Date.now() > deadline) {
        window.parent.postMessage({
          type: 'joy.scene.failure.v1',
          instanceId: instanceId,
          diagnostic: {
            code: 'SCENE_CONTRACT_MISSING',
            message: 'window.film.frame(t) was not registered',
            path: 'film'
          }
        }, '*');
        return;
      }
      await new Promise(function (r) { setTimeout(r, 20); });
    }
    try {
      var readyHook =
        (window.film && window.film.ready !== undefined)
          ? window.film.ready
          : (window.openfilm && window.openfilm.ready !== undefined)
            ? window.openfilm.ready
            : undefined;
      if (readyHook !== undefined) {
        await (typeof readyHook === 'function' ? readyHook() : readyHook);
      }
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
    } catch (error) {
      window.parent.postMessage({
        type: 'joy.scene.failure.v1',
        instanceId: instanceId,
        diagnostic: {
          code: 'SCENE_READY_ERROR',
          message: error && error.message ? String(error.message) : 'window.film.ready failed',
          path: 'ready'
        }
      }, '*');
      return;
    }
    if (lastUpdate) await applyFrame(lastUpdate);
    if (!readySent) {
      readySent = true;
      window.parent.postMessage({ type: 'joy.scene.ready.v1', instanceId: instanceId }, '*');
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { void waitReady(); }, { once: true });
  } else {
    void waitReady();
  }
}());`;

function encodeUtf8Base64(text: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(text, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function resolveInlineSidecarPath(
  entryPath: string | undefined,
  rawRef: string,
): string | undefined {
  const trimmed = rawRef.trim();
  if (trimmed.length === 0 || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/iu.test(trimmed)) {
    return undefined;
  }
  const cleanRef = trimmed.split(/[?#]/u)[0] ?? '';
  if (cleanRef.length === 0) return undefined;
  const baseParts = (entryPath ?? 'index.html')
    .replace(/\\/gu, '/')
    .replace(/^\/+/u, '')
    .split('/');
  baseParts.pop();
  const segments = cleanRef.startsWith('/')
    ? cleanRef.replace(/^\/+/u, '').split('/')
    : [...baseParts, ...cleanRef.replace(/\\/gu, '/').split('/')];
  const resolved: string[] = [];
  for (const seg of segments) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (resolved.length === 0) return undefined;
      resolved.pop();
      continue;
    }
    resolved.push(seg);
  }
  return resolved.join('/');
}

function inlineOpenFilmSidecars(
  sceneHtml: string,
  inlineFiles: Readonly<Record<string, string>> | undefined,
  entryPath: string | undefined,
): string {
  if (!inlineFiles || Object.keys(inlineFiles).length === 0) return sceneHtml;
  const lookup = new Map<string, string>();
  for (const [key, value] of Object.entries(inlineFiles)) {
    const normalized = key.trim().replace(/\\/gu, '/').replace(/^\/+/u, '');
    if (normalized.length > 0 && typeof value === 'string') {
      lookup.set(normalized, value);
    }
  }
  if (lookup.size === 0) return sceneHtml;

  const findFile = (
    rawRef: string,
  ): { readonly path: string; readonly body: string } | undefined => {
    const resolved = resolveInlineSidecarPath(entryPath, rawRef);
    if (resolved !== undefined && lookup.has(resolved)) {
      return { path: resolved, body: lookup.get(resolved)! };
    }
    const direct = rawRef.trim().replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/^\/+/u, '');
    if (lookup.has(direct)) {
      return { path: direct, body: lookup.get(direct)! };
    }
    return undefined;
  };

  // 1. Rewrite <link rel="stylesheet" href="..."> into inline <style>
  let rewritten = sceneHtml.replace(
    /<link\b([^>]*?)\bhref=(["'])([^"']+)\2([^>]*)\/?>/giu,
    (fullMatch, before: string, _quote: string, href: string, after: string) => {
      const attrs = `${before} ${after}`;
      if (!/\brel\s*=\s*(?:["'][^"']*stylesheet[^"']*["']|stylesheet\b)/iu.test(attrs)) {
        return fullMatch;
      }
      const match = findFile(href);
      if (!match) return fullMatch;
      const safeCss = match.body.replace(/<\/style/giu, '<\\/style');
      return `<style data-joy-inline-href="${match.path.replaceAll('"', '&quot;')}">${safeCss}</style>`;
    },
  );

  // 2. Rewrite <script src="..."></script> into data:text/javascript;base64,...
  rewritten = rewritten.replace(
    /(<script\b[^>]*?\bsrc=)(["'])([^"']+)\2([^>]*>)/giu,
    (fullMatch, prefix: string, quote: string, src: string, suffix: string) => {
      const match = findFile(src);
      if (!match) return fullMatch;
      const dataUrl = `data:text/javascript;base64,${encodeUtf8Base64(match.body)}`;
      return `${prefix}${quote}${dataUrl}${quote}${suffix}`;
    },
  );

  // 3. Rewrite <img src="..."> for inline SVG/text image sidecars
  rewritten = rewritten.replace(
    /(<img\b[^>]*?\bsrc=)(["'])([^"']+)\2([^>]*>)/giu,
    (fullMatch, prefix: string, quote: string, src: string, suffix: string) => {
      const match = findFile(src);
      if (!match || !/\.svg$/iu.test(match.path)) return fullMatch;
      const dataUrl = `data:image/svg+xml;base64,${encodeUtf8Base64(match.body)}`;
      return `${prefix}${quote}${dataUrl}${quote}${suffix}`;
    },
  );

  return rewritten;
}

function buildOpenFilmImportMap(
  inlineFiles: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const beatReactiveDataUrl = `data:text/javascript;base64,${encodeUtf8Base64(BEAT_REACTIVE_BROWSER_MODULE)}`;
  const imports: Record<string, string> = {
    '/__joy/libs/beat-reactive.js': beatReactiveDataUrl,
    '/__joy/libs/beat-reactive.mjs': beatReactiveDataUrl,
    '/__joy/libs/beat-reactive/index.js': beatReactiveDataUrl,
  };
  if (!inlineFiles) return imports;
  for (const [key, value] of Object.entries(inlineFiles)) {
    const normalized = key.trim().replace(/\\/gu, '/').replace(/^\/+/u, '');
    if (normalized.length === 0 || typeof value !== 'string' || !/\.(?:m?js)$/iu.test(normalized)) {
      continue;
    }
    const dataUrl = `data:text/javascript;base64,${encodeUtf8Base64(value)}`;
    imports[`./${normalized}`] = dataUrl;
    imports[`/${normalized}`] = dataUrl;
  }
  return imports;
}

function rewriteVirtualJoyMounts(
  sceneHtml: string,
  inlineFiles: Readonly<Record<string, string>> | undefined,
): string {
  const beatReactiveDataUrl = `data:text/javascript;base64,${encodeUtf8Base64(BEAT_REACTIVE_BROWSER_MODULE)}`;
  // Rewrite virtual font stylesheet links so opaque srcdoc iframes never stall or violate CSP.
  let rewritten = sceneHtml.replace(
    /<link\b([^>]*?)\bhref=(["'])(\/__joy\/fonts\/[^"']+)\2([^>]*)\/?>/giu,
    (fullMatch, before: string, _quote: string, href: string, after: string) => {
      const attrs = `${before} ${after}`;
      if (!/\brel\s*=\s*(?:["'][^"']*stylesheet[^"']*["']|stylesheet\b)/iu.test(attrs)) {
        return fullMatch;
      }
      const key = href.replace(/^\/+/u, '');
      const inlineBody = inlineFiles?.[href] ?? inlineFiles?.[key];
      if (typeof inlineBody === 'string') {
        const safeCss = inlineBody.replace(/<\/style/giu, '<\\/style');
        return `<style data-joy-inline-href="${href.replaceAll('"', '&quot;')}">${safeCss}</style>`;
      }
      return `<style data-joy-font-mount="${href.replaceAll('"', '&quot;')}"></style>`;
    },
  );
  // Rewrite classic or module <script src="/__joy/libs/beat-reactive..."> tags to inline data URLs.
  rewritten = rewritten.replace(
    /(<script\b[^>]*?\bsrc=)(["'])(\/__joy\/libs\/beat-reactive(?:\.m?js|\/index\.js)(?:[?#][^"']*)?)\2([^>]*>)/giu,
    (_fullMatch, prefix: string, quote: string, _src: string, suffix: string) =>
      `${prefix}${quote}${beatReactiveDataUrl}${quote}${suffix}`,
  );
  return rewritten;
}

/**
 * Builds an offline sandboxed iframe document for an `openfilm-0.1` (`window.film.frame(t)`)
 * HTML scene with injected `FILM_CLOCK`, `FONT_GRID`, `SEEK_INSIDE_FRAME`, and `overrides` engine.
 */
export function createOpenFilmIframeDescriptor(
  sceneHtml: string,
  options?: {
    readonly csp?: string | undefined;
    readonly transparentBackground?: boolean | undefined;
    readonly inlineFiles?: Readonly<Record<string, string>> | undefined;
    readonly entryPath?: string | undefined;
  },
): SandboxedIframeDescriptor {
  const csp = options?.csp ?? OPENFILM_SANDBOX_PREVIEW_CSP;
  const escapedCsp = csp.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  const bgStyle =
    options?.transparentBackground === false ? 'background:#000;' : 'background:transparent;';
  const inlinedHtml = rewriteVirtualJoyMounts(
    inlineOpenFilmSidecars(sceneHtml, options?.inlineFiles, options?.entryPath),
    options?.inlineFiles,
  );
  const importMapJson = JSON.stringify({
    imports: buildOpenFilmImportMap(options?.inlineFiles),
  }).replace(/<\/script/giu, '<\\/script');
  const prelude = [
    `<meta http-equiv="Content-Security-Policy" content="${escapedCsp}">`,
    `<script type="importmap">${importMapJson}</script>`,
    `<style data-joy-openfilm-base>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;${bgStyle}}</style>`,
    `<script>${HOST_FLAG}${OVERRIDES_PAGE_SCRIPT}${OPENFILM_PREVIEW_BRIDGE}</script>`,
  ].join('');
  return {
    sandbox: 'allow-scripts',
    csp,
    srcDoc: injectFirst(inlinedHtml, prelude),
  };
}

/**
 * Builds the strict iframe document. The bundle must be provided by a
 * controlled blob/data URL; no same-origin or storage capability is granted.
 */
export function createSandboxedIframeDescriptor(
  manifest: AnySceneManifestV1,
  bundleUrl: string,
): SandboxedIframeDescriptor {
  if (!SAFE_BUNDLE_URL.test(bundleUrl)) {
    throw new RangeError('scene bundle URL must be a controlled blob: or data:text/javascript URL');
  }
  const csp = generateSceneCsp(manifest.permissions);
  const escapedCsp = csp.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  const escapedBundleUrl = bundleUrl.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  return {
    sandbox: 'allow-scripts',
    csp,
    srcDoc: [
      '<!doctype html>',
      '<html><head>',
      `<meta http-equiv="Content-Security-Policy" content="${escapedCsp}">`,
      '<style>html,body,#joy-scene-root{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}</style>',
      '</head><body><div id="joy-scene-root"></div>',
      `<script>${PREVIEW_BOOTSTRAP}</script>`,
      `<script type="module" src="${escapedBundleUrl}"></script>`,
      '</body></html>',
    ].join(''),
  };
}

/** A small lifecycle gate prevents offscreen scenes from consuming resources. */
export class ScenePreviewSession {
  #suspended = false;

  constructor(
    readonly instanceId: string,
    private readonly endpoint: ScenePreviewEndpoint,
  ) {
    if (instanceId.length === 0) throw new RangeError('scene preview instanceId must be non-empty');
  }

  get suspended(): boolean {
    return this.#suspended;
  }

  update(
    timeUs: number,
    variables: ScenePreviewUpdate['variables'],
    options?: {
      readonly domOverrides?: readonly HtmlSceneDomOverrideV1[] | undefined;
      readonly mode?: 'render' | 'scrub' | undefined;
    },
  ): boolean {
    if (!Number.isSafeInteger(timeUs) || timeUs < 0) {
      throw new RangeError('scene preview timeUs must be a non-negative safe integer');
    }
    if (this.#suspended) return false;
    this.endpoint.postMessage(
      {
        type: 'joy.scene.update.v1',
        instanceId: this.instanceId,
        timeUs,
        variables,
        ...(options?.domOverrides !== undefined ? { domOverrides: options.domOverrides } : {}),
        ...(options?.mode !== undefined ? { mode: options.mode } : {}),
      },
      '*',
    );
    return true;
  }

  capture(requestId: string, width: number, height: number): boolean {
    if (requestId.length === 0) throw new RangeError('scene capture requestId must be non-empty');
    if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1)
      throw new RangeError('scene capture size must be positive safe integers');
    if (this.#suspended) return false;
    this.endpoint.postMessage(
      {
        type: 'joy.scene.capture.v1',
        instanceId: this.instanceId,
        requestId,
        width,
        height,
      },
      '*',
    );
    return true;
  }

  suspend(): void {
    if (this.#suspended) return;
    this.#suspended = true;
    this.endpoint.postMessage({ type: 'joy.scene.suspend.v1', instanceId: this.instanceId }, '*');
  }

  resume(): void {
    if (!this.#suspended) return;
    this.#suspended = false;
    this.endpoint.postMessage({ type: 'joy.scene.resume.v1', instanceId: this.instanceId }, '*');
  }
}

export function validateScenePreviewMessage(value: unknown): ScenePreviewMessage | undefined {
  if (!isRecord(value) || typeof value.type !== 'string' || typeof value.instanceId !== 'string')
    return undefined;
  if (value.type === 'joy.scene.suspend.v1' || value.type === 'joy.scene.resume.v1')
    return { type: value.type, instanceId: value.instanceId };
  if (
    value.type === 'joy.scene.capture.v1' &&
    typeof value.requestId === 'string' &&
    value.requestId.length > 0 &&
    typeof value.width === 'number' &&
    Number.isSafeInteger(value.width) &&
    value.width > 0 &&
    typeof value.height === 'number' &&
    Number.isSafeInteger(value.height) &&
    value.height > 0
  )
    return {
      type: value.type,
      instanceId: value.instanceId,
      requestId: value.requestId,
      width: value.width,
      height: value.height,
    };
  if (
    value.type === 'joy.scene.update.v1' &&
    typeof value.timeUs === 'number' &&
    Number.isSafeInteger(value.timeUs) &&
    value.timeUs >= 0 &&
    isVariablesRecord(value.variables) &&
    (value.domOverrides === undefined || isDomOverrideList(value.domOverrides)) &&
    (value.mode === undefined || value.mode === 'render' || value.mode === 'scrub')
  )
    return {
      type: value.type,
      instanceId: value.instanceId,
      timeUs: value.timeUs,
      variables: value.variables,
      ...(value.domOverrides !== undefined ? { domOverrides: value.domOverrides } : {}),
      ...(value.mode !== undefined ? { mode: value.mode } : {}),
    };
  return undefined;
}

export function validateScenePreviewEvent(value: unknown): ScenePreviewEvent | undefined {
  if (!isRecord(value) || typeof value.type !== 'string' || typeof value.instanceId !== 'string')
    return undefined;
  if (value.type === 'joy.scene.ready.v1')
    return { type: value.type, instanceId: value.instanceId };
  if (value.type === 'joy.scene.failure.v1' && isDiagnostic(value.diagnostic))
    return { type: value.type, instanceId: value.instanceId, diagnostic: value.diagnostic };
  if (
    value.type === 'joy.scene.orphans.v1' &&
    Array.isArray(value.selectors) &&
    value.selectors.every((item) => typeof item === 'string')
  )
    return {
      type: value.type,
      instanceId: value.instanceId,
      selectors: value.selectors,
    };
  if (
    value.type === 'joy.scene.surface.v1' &&
    typeof value.requestId === 'string' &&
    typeof value.width === 'number' &&
    Number.isSafeInteger(value.width) &&
    value.width > 0 &&
    typeof value.height === 'number' &&
    Number.isSafeInteger(value.height) &&
    value.height > 0 &&
    value.rgba instanceof ArrayBuffer &&
    (value.orphanedOverrideSelectors === undefined ||
      (Array.isArray(value.orphanedOverrideSelectors) &&
        value.orphanedOverrideSelectors.every((item) => typeof item === 'string')))
  )
    return {
      type: value.type,
      instanceId: value.instanceId,
      requestId: value.requestId,
      width: value.width,
      height: value.height,
      rgba: value.rgba,
      ...(value.orphanedOverrideSelectors !== undefined
        ? { orphanedOverrideSelectors: value.orphanedOverrideSelectors }
        : {}),
    };
  return undefined;
}

function isDomOverrideList(value: unknown): value is readonly HtmlSceneDomOverrideV1[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => isRecord(entry) && typeof entry.at === 'string' && entry.at.length > 0)
  );
}

function isVariablesRecord(
  value: unknown,
): value is Readonly<Record<string, string | number | boolean>> {
  return (
    isRecord(value) &&
    Object.values(value).every(
      (entry) =>
        typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean',
    )
  );
}

function isDiagnostic(value: unknown): value is SceneDiagnostic {
  return (
    isRecord(value) &&
    typeof value.code === 'string' &&
    typeof value.message === 'string' &&
    typeof value.path === 'string'
  );
}

/** Converts a malformed iframe event into a stable diagnostic for the host. */
export function invalidPreviewMessageDiagnostic(): SceneDiagnostic {
  return sceneDiagnostic('SCENE_PREVIEW_MESSAGE_INVALID', 'scene preview message is invalid');
}
