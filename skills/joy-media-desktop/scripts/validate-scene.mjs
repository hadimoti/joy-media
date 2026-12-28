#!/usr/bin/env node
/* global process, console, Buffer */
/**
 * Zero-dependency offline pre-flight validator for JOY Media `openfilm-0.1` HTML scenes,
 * scene directories, `joy_scene_write_html` MCP payloads, `AgentHtmlSceneRecordV1`,
 * and `SceneManifestV1` files.
 *
 * Adapted from Google Creative Lab `gemjam`:
 *   https://github.com/googlecreativelab/agent-skills/tree/main/gemjam
 *   (skills/symbolic-midi-and-theory/scripts/validate-clip.mjs,
 *    commit 837d0592e5c22efb611826f5cc3ddb150f5eae91)
 * Copyright 2026 Google LLC
 * Licensed under the Apache License, Version 2.0 (Apache-2.0).
 *
 * Notice of Modifications (Apache-2.0 Section 4):
 * Re-authored for JOY Media v1.2.3 to validate offline `openfilm-0.1` HTML scene
 * contracts, `/__joy/fonts/*` and `/__joy/libs/*` virtual mounts (including
 * `/__joy/libs/beat-reactive.js`), forbidden Web Audio/network/storage APIs,
 * local asset path confinement, and MCP payload schemas using only `node:fs` and
 * `node:path`.
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, posix, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ALLOWED_XML_NAMESPACES = new Set([
  'http://www.w3.org/2000/svg',
  'http://www.w3.org/1999/xlink',
  'http://www.w3.org/1998/Math/MathML',
  'http://www.w3.org/1999/xhtml',
]);

const ALLOWED_FONT_ALIASES = new Set([
  'vazirmatn',
  'inter',
  'noto-sans-arabic',
  'noto-naskh-arabic',
]);

const ALLOWED_BEAT_REACTIVE_PATHS = new Set([
  'beat-reactive.js',
  'beat-reactive.mjs',
  'beat-reactive/index.js',
]);

const ALLOWED_PACKAGE_LIB_ALIASES = new Set(['three', 'gsap']);

const MCP_WRITE_HTML_KEYS = new Set([
  'projectId',
  'expectedRevision',
  'idempotencyKey',
  'sceneId',
  'title',
  'entryPath',
  'html',
  'files',
  'width',
  'height',
  'fps',
  'startUs',
  'durationUs',
  'trackId',
  'transparentBackground',
]);

const AGENT_HTML_SCENE_RECORD_KEYS = new Set([
  'id',
  'title',
  'runtime',
  'entryPath',
  'inlineFiles',
  'width',
  'height',
  'fps',
  'durationUs',
  'transparentBackground',
  'contentRevision',
  'updatedAtIso',
]);

const USAGE_TEXT = [
  'Usage:',
  '  node validate-scene.mjs <path/to/scene.html | path/to/payload.json | path/to/scene-dir | -> [--json]',
  '  node validate-scene.mjs --help',
  '',
  'Supported inputs:',
  '  - Raw openfilm-0.1 HTML file or stdin (-)',
  '  - Scene directory containing scene.json and/or index.html',
  '  - joy_scene_write_html MCP payload JSON',
  '  - AgentHtmlSceneRecordV1 JSON (runtime: "openfilm-0.1")',
  '  - SceneManifestV1 JSON (formatVersion: 1)',
  '',
  'Exit codes:',
  '  0  Valid (stdout JSON: { valid: true, kind, summary, warnings })',
  '  1  Invalid (stderr JSON, or stdout JSON when --json is passed: { valid: false, kind, issues })',
  '  2  CLI usage error or unreadable input path',
].join('\n');

/** @param {string} raw */
function isSafeRelativePosixPath(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 256) return false;
  if (raw.includes('\\') || raw.includes('\0') || raw.startsWith('/')) return false;
  const segments = raw.split('/');
  return segments.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

/** @param {string} raw */
function normalizeInlineFileKey(raw) {
  const cleaned = raw.replace(/^\.\//u, '');
  return posix.normalize(cleaned);
}

/**
 * Checks whether `canonicalCandidate` lies strictly inside (or equals) `canonicalRoot`
 * on a path-separator boundary so sibling prefix dirs (e.g. `scene-evil` vs `scene`) never match.
 * @param {string} canonicalRoot
 * @param {string} canonicalCandidate
 */
function isPathWithinRoot(canonicalRoot, canonicalCandidate) {
  const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
  const normCand =
    process.platform === 'win32' ? canonicalCandidate.toLowerCase() : canonicalCandidate;
  if (normCand === normRoot) return true;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCand.startsWith(prefix);
}

/**
 * Resolves a relative POSIX file path inside `rootDir`, enforcing existence, non-symlink regular file,
 * and canonical `realpathSync.native` root confinement.
 * @param {string} rootDir
 * @param {string} relPosixPath
 * @param {ValidationIssue[]} issues
 * @param {string} missingMessage
 */
function resolveConfinedRegularFile(rootDir, relPosixPath, issues, missingMessage) {
  if (!existsSync(rootDir)) {
    pushIssue(issues, 'SCENE_MISSING_LOCAL_ASSET', missingMessage, relPosixPath);
    return null;
  }
  const canonicalRoot = realpathSync.native(rootDir);
  const candidatePath = resolve(rootDir, ...relPosixPath.split('/'));
  if (!existsSync(candidatePath)) {
    pushIssue(issues, 'SCENE_MISSING_LOCAL_ASSET', missingMessage, relPosixPath);
    return null;
  }
  const st = lstatSync(candidatePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    pushIssue(
      issues,
      'SCENE_PATH_TRAVERSAL',
      `Referenced local file "${relPosixPath}" must be a regular non-symlink file.`,
      relPosixPath,
    );
    return null;
  }
  const realCandidate = realpathSync.native(candidatePath);
  if (!isPathWithinRoot(canonicalRoot, realCandidate)) {
    pushIssue(
      issues,
      'SCENE_PATH_TRAVERSAL',
      `Referenced local file "${relPosixPath}" resolves outside scene root.`,
      relPosixPath,
    );
    return null;
  }
  return candidatePath;
}

/**
 * Strips single-line `//` and block `/* ... *\/` comments from JS source while
 * preserving single-, double-, and template-quoted string literals.
 * @param {string} source
 */
function stripJsCommentsPreserveStrings(source) {
  let out = '';
  let i = 0;
  let quote = '';
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1] ?? '';
    if (quote !== '') {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      if (i < source.length) i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** @param {string} html */
function stripHtmlComments(html) {
  return html.replace(/<!--[\s\S]*?-->/gu, '');
}

/** @param {string} html */
function extractInlineScripts(html) {
  const scripts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/giu;
  let match;
  while ((match = re.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    if (!/\bsrc\s*=/iu.test(attrs) && body.trim().length > 0) {
      scripts.push(body);
    }
  }
  return scripts;
}

/**
 * Validates a `/__joy/...` virtual mount URL against JOY Media's offline mounts.
 * @param {string} rawUrl
 */
function isValidJoyVirtualAsset(rawUrl) {
  const withoutQuery = rawUrl.split(/[?#]/u)[0] ?? '';
  let decoded;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    return false;
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return false;

  if (decoded.startsWith('/__joy/fonts/')) {
    const rest = decoded.slice('/__joy/fonts/'.length);
    if (!isSafeRelativePosixPath(rest)) return false;
    const cssMatch = /^([a-z0-9-]+)\.css$/iu.exec(rest);
    if (cssMatch?.[1]) {
      return ALLOWED_FONT_ALIASES.has(cssMatch[1].toLowerCase());
    }
    const slash = rest.indexOf('/');
    if (slash > 0) {
      const alias = rest.slice(0, slash).toLowerCase();
      const sub = rest.slice(slash + 1);
      return ALLOWED_FONT_ALIASES.has(alias) && isSafeRelativePosixPath(sub);
    }
    return false;
  }

  if (decoded.startsWith('/__joy/libs/')) {
    const rest = decoded.slice('/__joy/libs/'.length);
    if (!isSafeRelativePosixPath(rest)) return false;
    if (ALLOWED_BEAT_REACTIVE_PATHS.has(rest)) return true;
    if (rest.toLowerCase().startsWith('beat-reactive')) return false;
    const slash = rest.indexOf('/');
    const alias = (slash > 0 ? rest.slice(0, slash) : (rest.split('.')[0] ?? '')).toLowerCase();
    const sub = slash > 0 ? rest.slice(slash + 1) : rest;
    return ALLOWED_PACKAGE_LIB_ALIASES.has(alias) && isSafeRelativePosixPath(sub);
  }

  return false;
}

/**
 * @typedef {{ code: string; severity: 'error' | 'warning'; message: string; path?: string }} ValidationIssue
 */

/**
 * @param {ValidationIssue[]} issues
 * @param {string} code
 * @param {string} message
 * @param {string | undefined} [fieldPath]
 * @param {'error' | 'warning'} [severity]
 */
function pushIssue(issues, code, message, fieldPath, severity = 'error') {
  /** @type {ValidationIssue} */
  const issue = { code, severity, message };
  if (fieldPath !== undefined) issue.path = fieldPath;
  issues.push(issue);
}

/**
 * @param {string} text
 * @param {string} label
 * @param {ValidationIssue[]} issues
 * @param {Set<string>} foundVirtualAssets
 */
function checkExternalUrlsAndVirtualAssets(text, label, issues, foundVirtualAssets) {
  const seenExternal = new Set();
  const httpRe = /https?:\/\/[^\s"'<>)\]`]+/giu;
  let match;
  while ((match = httpRe.exec(text)) !== null) {
    const raw = match[0].replace(/[.,;]+$/u, '');
    if (ALLOWED_XML_NAMESPACES.has(raw)) continue;
    if (seenExternal.has(raw)) continue;
    seenExternal.add(raw);
    pushIssue(
      issues,
      'SCENE_EXTERNAL_URL_FORBIDDEN',
      `External network URL "${raw}" is forbidden in offline openfilm-0.1 scenes.`,
      label,
    );
  }

  const protoRelPatterns = [
    /(?:src|href|action|poster|data)\s*=\s*['"]\s*(\/\/[^\s"'<>]+)/giu,
    /url\(\s*['"]?\s*(\/\/[^\s"'<>)\]]+)/giu,
    /@import\s+['"]\s*(\/\/[^\s"'<>]+)/giu,
    /(?:from\s+|import\s*\(\s*|fetch\s*\(\s*)['"](\/\/[^\s"'<>]+)/giu,
    /['"](\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s"'<>]*)?)['"]/giu,
  ];
  for (const re of protoRelPatterns) {
    while ((match = re.exec(text)) !== null) {
      const candidate = match[1] ?? '';
      if (candidate.length === 0 || seenExternal.has(candidate)) continue;
      seenExternal.add(candidate);
      pushIssue(
        issues,
        'SCENE_EXTERNAL_URL_FORBIDDEN',
        `Protocol-relative external URL "${candidate}" is forbidden in offline openfilm-0.1 scenes.`,
        label,
      );
    }
  }

  const seenVirtual = new Set();
  const virtualRe = /\/__joy\/[^\s"'<>)\]`]+/gu;
  while ((match = virtualRe.exec(text)) !== null) {
    const rawVirtual = match[0].replace(/[.,;]+$/u, '');
    if (seenVirtual.has(rawVirtual)) continue;
    seenVirtual.add(rawVirtual);
    if (!isValidJoyVirtualAsset(rawVirtual)) {
      pushIssue(
        issues,
        'SCENE_UNKNOWN_VIRTUAL_ASSET',
        `Unmounted or unsafe virtual asset "${rawVirtual}". Allowed mounts: /__joy/fonts/{vazirmatn,inter,noto-sans-arabic,noto-naskh-arabic} and /__joy/libs/{three,gsap,beat-reactive.js}.`,
        label,
      );
    } else {
      foundVirtualAssets.add(rawVirtual);
    }
  }
}

/**
 * @param {string} jsSource
 * @param {string} label
 * @param {ValidationIssue[]} issues
 */
function checkForbiddenRuntimeApis(jsSource, label, issues) {
  const clean = stripJsCommentsPreserveStrings(jsSource);
  const webAudioChecks = [
    {
      re: /\bnew\s+(?:(?:window|globalThis)\s*\.\s*)?(?:webkit)?AudioContext\b/u,
      hit: 'AudioContext',
    },
    {
      re: /\bnew\s+(?:(?:window|globalThis)\s*\.\s*)?OfflineAudioContext\b/u,
      hit: 'OfflineAudioContext',
    },
    {
      re: /\bTone\s*\.\s*[A-Za-z_$]/u,
      hit: 'Tone.*',
    },
    {
      re: /\bfrom\s+['"]tone(?:\/[^'"]*)?['"]/u,
      hit: "from 'tone'",
    },
    {
      re: /\bimport\s*\(\s*['"]tone(?:\/[^'"]*)?['"]\s*\)/u,
      hit: "import('tone')",
    },
  ];
  for (const check of webAudioChecks) {
    if (check.re.test(clean)) {
      pushIssue(
        issues,
        'SCENE_WEB_AUDIO_UNEXPORTED',
        `Detected "${check.hit}". Headless joy_render captures visual RGBA frames only; audio must live on timeline PCM tracks (@joy-media/audio-core) and drive visuals deterministically via /__joy/libs/beat-reactive.js.`,
        label,
      );
      break;
    }
  }

  const forbiddenApiChecks = [
    { re: /\bnew\s+(?:(?:window|globalThis)\s*\.\s*)?WebSocket\b/u, hit: 'new WebSocket' },
    { re: /\bnew\s+(?:(?:window|globalThis)\s*\.\s*)?EventSource\b/u, hit: 'new EventSource' },
    { re: /\bnavigator\s*\.\s*requestMIDIAccess\b/u, hit: 'navigator.requestMIDIAccess' },
    { re: /\b(?:(?:window|globalThis)\s*\.\s*)?localStorage\s*\./u, hit: 'localStorage' },
    { re: /\b(?:(?:window|globalThis)\s*\.\s*)?sessionStorage\s*\./u, hit: 'sessionStorage' },
    { re: /\b(?:(?:window|globalThis)\s*\.\s*)?indexedDB\s*\./u, hit: 'indexedDB' },
  ];
  for (const check of forbiddenApiChecks) {
    if (check.re.test(clean)) {
      pushIssue(
        issues,
        'SCENE_FORBIDDEN_API',
        `Forbidden runtime API "${check.hit}" is not allowed inside deterministic offline openfilm-0.1 scenes.`,
        label,
      );
    }
  }
}

/**
 * Extracts local asset references from HTML tags and JS module imports.
 * @param {string} html
 * @param {string[]} jsBlocks
 */
function extractLocalAssetRefs(html, jsBlocks) {
  /** @type {string[]} */
  const refs = [];
  const noCommentsHtml = stripHtmlComments(html);
  const tagPatterns = [
    /<script\b[^>]*\bsrc\s*=\s*(['"])([^'"]+)\1/giu,
    /<link\b[^>]*\bhref\s*=\s*(['"])([^'"]+)\1/giu,
    /<img\b[^>]*\bsrc\s*=\s*(['"])([^'"]+)\1/giu,
  ];
  for (const re of tagPatterns) {
    let match;
    while ((match = re.exec(noCommentsHtml)) !== null) {
      if (match[2]) refs.push(match[2].trim());
    }
  }
  const importPatterns = [
    /\b(?:import|export)\s+(?:[^'"\n]+?\s+from\s+)?(['"])([^'"]+)\1/gu,
    /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/gu,
  ];
  for (const block of jsBlocks) {
    const clean = stripJsCommentsPreserveStrings(block);
    for (const re of importPatterns) {
      let match;
      while ((match = re.exec(clean)) !== null) {
        if (match[2]) refs.push(match[2].trim());
      }
    }
  }
  return [...new Set(refs)];
}

/**
 * @param {string} ref
 * @param {string} basePosixDir
 */
function classifyAssetRef(ref, basePosixDir) {
  if (
    ref.length === 0 ||
    ref.startsWith('#') ||
    /^(?:https?:)?\/\//iu.test(ref) ||
    /^(?:data|blob|mailto|tel|javascript):/iu.test(ref) ||
    ref.startsWith('/__joy/')
  ) {
    return { kind: 'skip' };
  }
  const cleanRef = (ref.split(/[?#]/u)[0] ?? '').trim();
  if (cleanRef.length === 0) return { kind: 'skip' };
  if (
    cleanRef.includes('\\') ||
    cleanRef.includes('\0') ||
    cleanRef.startsWith('/') ||
    cleanRef.split('/').some((seg) => seg === '..')
  ) {
    return { kind: 'traversal', cleanRef };
  }
  const joined =
    basePosixDir === '' || basePosixDir === '.'
      ? normalizeInlineFileKey(cleanRef)
      : posix.normalize(posix.join(basePosixDir, cleanRef));
  if (joined === '..' || joined.startsWith('../') || joined.startsWith('/')) {
    return { kind: 'traversal', cleanRef };
  }
  return { kind: 'local', normalized: joined };
}

/** @param {string} combinedCleanJs */
function hasOpenFilmContract(combinedCleanJs) {
  const hasFilmBinding =
    /\b(?:window|globalThis)\s*\.\s*film\b/u.test(combinedCleanJs) ||
    /\b(?:window|globalThis)\s*\[\s*['"]film['"]\s*\]/u.test(combinedCleanJs);
  if (!hasFilmBinding) return false;

  const hasFrameAssignment =
    /\b(?:window|globalThis)\s*\.\s*film\s*\.\s*frame\s*=/u.test(combinedCleanJs) ||
    /\b(?:window|globalThis)\s*\[\s*['"]film['"]\s*\]\s*\.\s*frame\s*=/u.test(combinedCleanJs);
  if (hasFrameAssignment) return true;

  const hasFrameMethodOrProp =
    /\b(?:async\s+)?frame\s*\([^)]*\)\s*\{/u.test(combinedCleanJs) ||
    /\bframe\s*:\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>|[A-Za-z_$][\w$]*)/u.test(
      combinedCleanJs,
    ) ||
    /\{[^}]*\bframe\b\s*(?:,|\})/u.test(combinedCleanJs);
  return hasFrameMethodOrProp;
}

/**
 * Validates an `openfilm-0.1` HTML document plus optional scene directory or virtual files map.
 * @param {{
 *   html: string;
 *   entryLabel: string;
 *   entryPosixPath: string;
 *   sceneRootDir?: string;
 *   virtualFiles?: ReadonlyMap<string, string>;
 *   issues: ValidationIssue[];
 *   warnings: ValidationIssue[];
 * }} params
 */
function validateOpenFilmHtmlDocument(params) {
  const { html, entryLabel, entryPosixPath, sceneRootDir, virtualFiles, issues } = params;
  const foundVirtualAssets = new Set();
  const foundLocalAssets = new Set();

  checkExternalUrlsAndVirtualAssets(html, entryLabel, issues, foundVirtualAssets);

  const inlineScripts = extractInlineScripts(html);
  const jsSourcesForContract = inlineScripts.map((src) => stripJsCommentsPreserveStrings(src));
  for (const scriptBody of inlineScripts) {
    checkForbiddenRuntimeApis(scriptBody, entryLabel, issues);
  }

  const basePosixDir = posix.dirname(normalizeInlineFileKey(entryPosixPath));
  const refs = extractLocalAssetRefs(html, inlineScripts);

  for (const ref of refs) {
    const classified = classifyAssetRef(ref, basePosixDir);
    if (classified.kind === 'skip') continue;
    if (classified.kind === 'traversal') {
      pushIssue(
        issues,
        'SCENE_PATH_TRAVERSAL',
        `Local asset reference "${ref}" traverses outside scene root or uses forbidden separators.`,
        entryLabel,
      );
      continue;
    }

    const relAsset = classified.normalized;
    foundLocalAssets.add(relAsset);

    if (sceneRootDir !== undefined) {
      const candidatePath = resolveConfinedRegularFile(
        sceneRootDir,
        relAsset,
        issues,
        `Referenced local asset "${relAsset}" does not exist in scene directory.`,
      );
      if (candidatePath === null) continue;
      if (/\.(?:m?js|css|svg)$/iu.test(relAsset)) {
        const assetText = readFileSync(candidatePath, 'utf8');
        checkExternalUrlsAndVirtualAssets(assetText, relAsset, issues, foundVirtualAssets);
        if (/\.(?:m?js)$/iu.test(relAsset)) {
          checkForbiddenRuntimeApis(assetText, relAsset, issues);
          jsSourcesForContract.push(stripJsCommentsPreserveStrings(assetText));
        }
      }
    } else if (virtualFiles !== undefined) {
      if (!virtualFiles.has(relAsset)) {
        pushIssue(
          issues,
          'SCENE_MISSING_LOCAL_ASSET',
          `Referenced local asset "${relAsset}" is missing from scene files map.`,
          relAsset,
        );
      } else if (/\.(?:m?js|css|svg)$/iu.test(relAsset)) {
        const assetText = virtualFiles.get(relAsset) ?? '';
        checkExternalUrlsAndVirtualAssets(assetText, relAsset, issues, foundVirtualAssets);
        if (/\.(?:m?js)$/iu.test(relAsset)) {
          checkForbiddenRuntimeApis(assetText, relAsset, issues);
          jsSourcesForContract.push(stripJsCommentsPreserveStrings(assetText));
        }
      }
    }
  }

  // Also scan any extra inline virtual files for forbidden URLs/APIs.
  if (virtualFiles !== undefined) {
    for (const [relPath, content] of virtualFiles.entries()) {
      if (relPath === normalizeInlineFileKey(entryPosixPath) || foundLocalAssets.has(relPath)) {
        continue;
      }
      if (/\.(?:m?js|css|html?|svg)$/iu.test(relPath)) {
        checkExternalUrlsAndVirtualAssets(content, relPath, issues, foundVirtualAssets);
      }
      if (/\.(?:m?js)$/iu.test(relPath)) {
        checkForbiddenRuntimeApis(content, relPath, issues);
      }
    }
  }

  const combinedCleanJs = jsSourcesForContract.join('\n');
  const contractOk = hasOpenFilmContract(combinedCleanJs);
  if (!contractOk) {
    pushIssue(
      issues,
      'SCENE_CONTRACT_MISSING',
      'openfilm-0.1 entry HTML must define window.film (or globalThis.film) with a frame(t, mode) function.',
      entryLabel,
    );
  }

  return {
    hasFilmContract: contractOk,
    virtualAssets: [...foundVirtualAssets].sort(),
    localAssets: [...foundLocalAssets].sort(),
    byteLength: Buffer.byteLength(html, 'utf8'),
  };
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {ValidationIssue[]} issues
 * @param {number} [maxLen]
 */
function assertNonEmptyString(value, field, issues, maxLen = 256) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLen) {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      `Field "${field}" must be a non-empty string (max ${maxLen} chars).`,
      field,
    );
    return false;
  }
  return true;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} min
 * @param {number} max
 * @param {ValidationIssue[]} issues
 */
function assertIntRange(value, field, min, max, issues) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      `Field "${field}" must be an integer in [${min}, ${max}].`,
      field,
    );
    return false;
  }
  return true;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {ValidationIssue[]} issues
 */
function assertFps(value, field, issues) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > 240) {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      `Field "${field}" must be a finite number in [1, 240].`,
      field,
    );
    return false;
  }
  return true;
}

/**
 * @param {unknown} rawMap
 * @param {string} field
 * @param {ValidationIssue[]} issues
 */
function parseVirtualFileMap(rawMap, field, issues) {
  /** @type {Map<string, string>} */
  const map = new Map();
  if (rawMap === undefined) return map;
  if (rawMap === null || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      `Field "${field}" must be an object mapping relative paths to UTF-8 strings.`,
      field,
    );
    return map;
  }
  for (const [key, val] of Object.entries(rawMap)) {
    if (!isSafeRelativePosixPath(key)) {
      pushIssue(
        issues,
        'SCENE_PATH_TRAVERSAL',
        `File key "${key}" in "${field}" must be a safe relative POSIX path without "..", "\\", or leading "/".`,
        `${field}.${key}`,
      );
      continue;
    }
    if (typeof val !== 'string') {
      pushIssue(
        issues,
        'SCENE_PAYLOAD_SCHEMA',
        `File entry "${field}.${key}" must be a string.`,
        `${field}.${key}`,
      );
      continue;
    }
    map.set(normalizeInlineFileKey(key), val);
  }
  return map;
}

/**
 * @param {Record<string, unknown>} obj
 * @param {ValidationIssue[]} issues
 * @param {ValidationIssue[]} warnings
 */
function validateMcpWriteHtmlPayload(obj, issues, warnings) {
  for (const key of Object.keys(obj)) {
    if (!MCP_WRITE_HTML_KEYS.has(key)) {
      pushIssue(
        issues,
        'SCENE_PAYLOAD_SCHEMA',
        `Unknown property "${key}" is not allowed in joy_scene_write_html payload.`,
        key,
      );
    }
  }

  assertNonEmptyString(obj.projectId, 'projectId', issues, 256);
  assertNonEmptyString(obj.expectedRevision, 'expectedRevision', issues, 256);
  assertNonEmptyString(obj.idempotencyKey, 'idempotencyKey', issues, 256);
  assertNonEmptyString(obj.title, 'title', issues, 200);
  if (typeof obj.html !== 'string' || obj.html.length === 0) {
    pushIssue(issues, 'SCENE_PAYLOAD_SCHEMA', 'Field "html" must be a non-empty string.', 'html');
  }
  assertIntRange(obj.durationUs, 'durationUs', 1, Number.MAX_SAFE_INTEGER, issues);

  if (obj.sceneId !== undefined) assertNonEmptyString(obj.sceneId, 'sceneId', issues, 256);
  if (obj.trackId !== undefined) assertNonEmptyString(obj.trackId, 'trackId', issues, 256);
  if (obj.width !== undefined) assertIntRange(obj.width, 'width', 2, 7680, issues);
  if (obj.height !== undefined) assertIntRange(obj.height, 'height', 2, 7680, issues);
  if (obj.fps !== undefined) assertFps(obj.fps, 'fps', issues);
  if (obj.startUs !== undefined) {
    assertIntRange(obj.startUs, 'startUs', 0, Number.MAX_SAFE_INTEGER, issues);
  }
  if (obj.transparentBackground !== undefined && typeof obj.transparentBackground !== 'boolean') {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      'Field "transparentBackground" must be a boolean.',
      'transparentBackground',
    );
  }

  const entryPath = obj.entryPath === undefined ? 'index.html' : obj.entryPath;
  if (typeof entryPath !== 'string' || !isSafeRelativePosixPath(entryPath)) {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      'Field "entryPath" must be a safe relative POSIX path.',
      'entryPath',
    );
  }

  const virtualFiles = parseVirtualFileMap(obj.files, 'files', issues);
  const safeEntry =
    typeof entryPath === 'string' && isSafeRelativePosixPath(entryPath) ? entryPath : 'index.html';
  if (typeof obj.html === 'string' && obj.html.length > 0) {
    virtualFiles.set(normalizeInlineFileKey(safeEntry), obj.html);
    const htmlSummary = validateOpenFilmHtmlDocument({
      html: obj.html,
      entryLabel: safeEntry,
      entryPosixPath: safeEntry,
      virtualFiles,
      issues,
      warnings,
    });
    return {
      entryPath: safeEntry,
      fileCount: virtualFiles.size,
      ...htmlSummary,
    };
  }
  return { entryPath: safeEntry, fileCount: virtualFiles.size, hasFilmContract: false };
}

/**
 * @param {Record<string, unknown>} obj
 * @param {ValidationIssue[]} issues
 * @param {ValidationIssue[]} warnings
 * @param {string | undefined} [sceneRootDir]
 */
function validateAgentHtmlSceneRecord(obj, issues, warnings, sceneRootDir) {
  for (const key of Object.keys(obj)) {
    if (!AGENT_HTML_SCENE_RECORD_KEYS.has(key)) {
      pushIssue(
        issues,
        'SCENE_PAYLOAD_SCHEMA',
        `Unknown property "${key}" is not allowed in AgentHtmlSceneRecordV1.`,
        key,
      );
    }
  }

  assertNonEmptyString(obj.id, 'id', issues, 256);
  assertNonEmptyString(obj.title, 'title', issues, 200);
  if (obj.runtime !== 'openfilm-0.1') {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      'Field "runtime" must equal "openfilm-0.1".',
      'runtime',
    );
  }

  const validEntryPath =
    typeof obj.entryPath === 'string' && isSafeRelativePosixPath(obj.entryPath);
  if (
    typeof obj.entryPath !== 'string' ||
    obj.entryPath.length === 0 ||
    obj.entryPath.length > 256
  ) {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      'Field "entryPath" must be a safe relative POSIX path.',
      'entryPath',
    );
  } else if (!validEntryPath) {
    pushIssue(
      issues,
      'SCENE_PATH_TRAVERSAL',
      `Field "entryPath" ("${obj.entryPath}") must be a safe relative POSIX path without "..", "\\", or leading "/".`,
      'entryPath',
    );
  }

  assertIntRange(obj.width, 'width', 2, 7680, issues);
  assertIntRange(obj.height, 'height', 2, 7680, issues);
  assertFps(obj.fps, 'fps', issues);
  assertIntRange(obj.durationUs, 'durationUs', 1, Number.MAX_SAFE_INTEGER, issues);
  if (typeof obj.transparentBackground !== 'boolean') {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      'Field "transparentBackground" must be a boolean.',
      'transparentBackground',
    );
  }
  if (
    typeof obj.contentRevision !== 'number' ||
    !Number.isInteger(obj.contentRevision) ||
    obj.contentRevision < 0
  ) {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      'Field "contentRevision" must be a non-negative integer.',
      'contentRevision',
    );
  }
  assertNonEmptyString(obj.updatedAtIso, 'updatedAtIso', issues, 64);

  if (obj.inlineFiles !== undefined) {
    const isPlainInlineMap =
      obj.inlineFiles !== null &&
      typeof obj.inlineFiles === 'object' &&
      !Array.isArray(obj.inlineFiles);
    const inlineFiles = parseVirtualFileMap(obj.inlineFiles, 'inlineFiles', issues);
    if (!validEntryPath) {
      return {
        id: obj.id,
        entryPath: typeof obj.entryPath === 'string' ? obj.entryPath : null,
        fileCount: inlineFiles.size,
        hasFilmContract: false,
      };
    }
    const safeEntry = /** @type {string} */ (obj.entryPath);
    const entryHtml = inlineFiles.get(normalizeInlineFileKey(safeEntry));
    if (entryHtml !== undefined) {
      const htmlSummary = validateOpenFilmHtmlDocument({
        html: entryHtml,
        entryLabel: safeEntry,
        entryPosixPath: safeEntry,
        virtualFiles: inlineFiles,
        issues,
        warnings,
      });
      return {
        id: obj.id,
        entryPath: safeEntry,
        fileCount: inlineFiles.size,
        ...htmlSummary,
      };
    }
    if (isPlainInlineMap) {
      pushIssue(
        issues,
        'SCENE_MISSING_LOCAL_ASSET',
        `Entry HTML "${safeEntry}" is missing from inlineFiles.`,
        safeEntry,
      );
      const foundVirtualAssets = new Set();
      for (const [relPath, content] of inlineFiles.entries()) {
        if (/\.(?:m?js|css|html?|svg)$/iu.test(relPath)) {
          checkExternalUrlsAndVirtualAssets(content, relPath, issues, foundVirtualAssets);
        }
        if (/\.(?:m?js)$/iu.test(relPath)) {
          checkForbiddenRuntimeApis(content, relPath, issues);
        }
      }
    }
    return {
      id: obj.id,
      entryPath: safeEntry,
      fileCount: inlineFiles.size,
      hasFilmContract: false,
    };
  }

  if (sceneRootDir !== undefined) {
    if (!validEntryPath) {
      return {
        dirPath: sceneRootDir,
        id: obj.id,
        entryPath: typeof obj.entryPath === 'string' ? obj.entryPath : null,
      };
    }
    const safeEntry = /** @type {string} */ (obj.entryPath);
    const entryFull = resolveConfinedRegularFile(
      sceneRootDir,
      safeEntry,
      issues,
      `Entry HTML "${safeEntry}" not found in scene directory.`,
    );
    if (entryFull === null) {
      return { dirPath: sceneRootDir, id: obj.id, entryPath: safeEntry };
    }
    const html = readFileSync(entryFull, 'utf8');
    const htmlSummary = validateOpenFilmHtmlDocument({
      html,
      entryLabel: safeEntry,
      entryPosixPath: safeEntry,
      sceneRootDir,
      issues,
      warnings,
    });
    return { id: obj.id, entryPath: safeEntry, ...htmlSummary };
  }

  return {
    id: obj.id,
    entryPath: validEntryPath ? obj.entryPath : null,
    fileCount: 0,
    hasFilmContract: null,
  };
}

/**
 * @param {Record<string, unknown>} obj
 * @param {string | undefined} manifestDir
 * @param {ValidationIssue[]} issues
 * @param {ValidationIssue[]} warnings
 */
function validateSceneManifestV1(obj, manifestDir, issues, warnings) {
  if (obj.formatVersion !== 1) {
    pushIssue(issues, 'SCENE_PAYLOAD_SCHEMA', 'Field "formatVersion" must be 1.', 'formatVersion');
  }
  assertNonEmptyString(obj.id, 'id', issues, 256);
  assertNonEmptyString(obj.version, 'version', issues, 64);
  if (obj.runtime !== 'openfilm-0.1' && obj.runtime !== 'joy-html-scene-1') {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      'Field "runtime" must be "openfilm-0.1" or "joy-html-scene-1".',
      'runtime',
    );
  }

  const validEntry =
    typeof obj.entry === 'string' &&
    isSafeRelativePosixPath(obj.entry) &&
    (obj.runtime === 'openfilm-0.1'
      ? /\.(?:html|htm)$/iu.test(obj.entry)
      : obj.entry.endsWith('.js'));
  if (!validEntry) {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      'Field "entry" must be a safe relative POSIX path (.html/.htm for openfilm-0.1, .js for joy-html-scene-1).',
      'entry',
    );
  }

  if (obj.viewport === null || typeof obj.viewport !== 'object' || Array.isArray(obj.viewport)) {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      'Field "viewport" must be an object with integer width and height.',
      'viewport',
    );
  } else {
    const vp = /** @type {Record<string, unknown>} */ (obj.viewport);
    assertIntRange(vp.width, 'viewport.width', 2, 7680, issues);
    assertIntRange(vp.height, 'viewport.height', 2, 7680, issues);
  }

  assertIntRange(obj.durationUs, 'durationUs', 1, Number.MAX_SAFE_INTEGER, issues);
  if (typeof obj.transparent !== 'boolean') {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      'Field "transparent" must be a boolean.',
      'transparent',
    );
  }

  if (
    obj.permissions === null ||
    typeof obj.permissions !== 'object' ||
    Array.isArray(obj.permissions)
  ) {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      'Field "permissions" must be an object with network array and storage: "none".',
      'permissions',
    );
  } else {
    const perms = /** @type {Record<string, unknown>} */ (obj.permissions);
    if (!Array.isArray(perms.network)) {
      pushIssue(
        issues,
        'SCENE_PAYLOAD_SCHEMA',
        'Field "permissions.network" must be an array.',
        'permissions.network',
      );
    } else if (obj.runtime === 'openfilm-0.1' && perms.network.length > 0) {
      pushIssue(
        issues,
        'SCENE_EXTERNAL_URL_FORBIDDEN',
        'openfilm-0.1 scenes run strictly offline; permissions.network must be empty.',
        'permissions.network',
      );
    }
    if (perms.storage !== 'none') {
      pushIssue(
        issues,
        'SCENE_PAYLOAD_SCHEMA',
        'Field "permissions.storage" must be "none".',
        'permissions.storage',
      );
    }
  }

  if (
    obj.determinism === null ||
    typeof obj.determinism !== 'object' ||
    Array.isArray(obj.determinism)
  ) {
    pushIssue(
      issues,
      'SCENE_PAYLOAD_SCHEMA',
      'Field "determinism" must be an object.',
      'determinism',
    );
  } else {
    const det = /** @type {Record<string, unknown>} */ (obj.determinism);
    if (typeof det.seededRandom !== 'boolean') {
      pushIssue(
        issues,
        'SCENE_PAYLOAD_SCHEMA',
        'Field "determinism.seededRandom" must be a boolean.',
        'determinism.seededRandom',
      );
    }
    if (typeof det.wallClock !== 'boolean') {
      pushIssue(
        issues,
        'SCENE_PAYLOAD_SCHEMA',
        'Field "determinism.wallClock" must be a boolean.',
        'determinism.wallClock',
      );
    } else if (det.wallClock === true) {
      pushIssue(
        issues,
        'SCENE_PAYLOAD_SCHEMA',
        'Field "determinism.wallClock" must be false for deterministic export.',
        'determinism.wallClock',
      );
    }
  }

  if (
    manifestDir !== undefined &&
    obj.runtime === 'openfilm-0.1' &&
    typeof obj.entry === 'string' &&
    validEntry
  ) {
    const entryFullPath = resolveConfinedRegularFile(
      manifestDir,
      obj.entry,
      issues,
      `Manifest entry "${obj.entry}" does not exist next to scene.json.`,
    );
    if (entryFullPath !== null) {
      const html = readFileSync(entryFullPath, 'utf8');
      const htmlSummary = validateOpenFilmHtmlDocument({
        html,
        entryLabel: obj.entry,
        entryPosixPath: obj.entry,
        sceneRootDir: manifestDir,
        issues,
        warnings,
      });
      return { id: obj.id, runtime: obj.runtime, entry: obj.entry, ...htmlSummary };
    }
  }

  return { id: obj.id, runtime: obj.runtime, entry: obj.entry };
}

/**
 * @param {string} dirPath
 * @param {ValidationIssue[]} issues
 * @param {ValidationIssue[]} warnings
 */
function validateSceneDirectory(dirPath, issues, warnings) {
  const manifestCandidate = resolve(dirPath, 'scene.json');
  if (existsSync(manifestCandidate)) {
    const manifestPath = resolveConfinedRegularFile(
      dirPath,
      'scene.json',
      issues,
      'scene.json not found in scene directory.',
    );
    if (manifestPath === null) {
      return { dirPath };
    }
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      pushIssue(
        issues,
        'SCENE_PAYLOAD_SCHEMA',
        `Invalid JSON in scene.json: ${error instanceof Error ? error.message : String(error)}`,
        'scene.json',
      );
      return { dirPath };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      pushIssue(issues, 'SCENE_PAYLOAD_SCHEMA', 'scene.json must be a JSON object.', 'scene.json');
      return { dirPath };
    }
    const obj = /** @type {Record<string, unknown>} */ (parsed);
    if (obj.formatVersion === 1) {
      return validateSceneManifestV1(obj, dirPath, issues, warnings);
    }
    return validateAgentHtmlSceneRecord(obj, issues, warnings, dirPath);
  }

  const indexPath = resolveConfinedRegularFile(
    dirPath,
    'index.html',
    issues,
    'Scene directory must contain scene.json or index.html.',
  );
  if (indexPath === null) {
    return { dirPath };
  }
  const html = readFileSync(indexPath, 'utf8');
  const htmlSummary = validateOpenFilmHtmlDocument({
    html,
    entryLabel: 'index.html',
    entryPosixPath: 'index.html',
    sceneRootDir: dirPath,
    issues,
    warnings,
  });
  return { entryPath: 'index.html', ...htmlSummary };
}

/** @param {string} rawText @param {string | undefined} filePath */
function detectJsonOrHtml(rawText, filePath) {
  const trimmed = rawText.replace(/^\uFEFF/u, '').trimStart();
  if (
    trimmed.startsWith('{') ||
    (filePath !== undefined && filePath.toLowerCase().endsWith('.json'))
  ) {
    return 'json';
  }
  if (
    /^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<script\b|<style\b|<div\b|<canvas\b|<svg\b|<!--)/iu.test(
      trimmed,
    ) ||
    (filePath !== undefined && /\.(?:html|htm)$/iu.test(filePath))
  ) {
    return 'html';
  }
  return 'html';
}

/**
 * Programmatically validates an `openfilm-0.1` HTML file, scene directory,
 * `joy_scene_write_html` MCP payload JSON, `AgentHtmlSceneRecordV1`, `SceneManifestV1`,
 * or stdin (`'-'`).
 *
 * @param {string} targetPath
 * @param {{ stdinText?: string }} [options]
 * @returns {{ exitCode: 0 | 1 | 2; payload: Record<string, unknown> }}
 */
export function validateSceneTarget(targetPath, options = {}) {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    return {
      exitCode: 2,
      payload: {
        valid: false,
        code: 'USAGE_ERROR',
        error: 'Missing input path or "-". Run with --help for usage.',
      },
    };
  }

  /** @type {ValidationIssue[]} */
  const issues = [];
  /** @type {ValidationIssue[]} */
  const warnings = [];
  let kind = 'openfilm-html';
  /** @type {Record<string, unknown>} */
  let summary = {};

  if (targetPath === '-') {
    let rawText;
    try {
      rawText = typeof options.stdinText === 'string' ? options.stdinText : readFileSync(0, 'utf8');
    } catch (error) {
      return {
        exitCode: 2,
        payload: {
          valid: false,
          code: 'INPUT_UNREADABLE',
          error: `Failed reading stdin: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }
    const mode = detectJsonOrHtml(rawText, undefined);
    if (mode === 'json') {
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch (error) {
        kind = 'mcp-write-html-payload';
        pushIssue(
          issues,
          'SCENE_PAYLOAD_SCHEMA',
          `Invalid JSON input: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (parsed !== undefined) {
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          kind = 'mcp-write-html-payload';
          pushIssue(issues, 'SCENE_PAYLOAD_SCHEMA', 'JSON root must be an object.');
        } else {
          const obj = /** @type {Record<string, unknown>} */ (parsed);
          if (obj.formatVersion === 1) {
            kind = 'scene-manifest-v1';
            summary = validateSceneManifestV1(obj, undefined, issues, warnings);
          } else if (obj.runtime === 'openfilm-0.1') {
            kind = 'agent-html-scene-record';
            summary = validateAgentHtmlSceneRecord(obj, issues, warnings);
          } else {
            kind = 'mcp-write-html-payload';
            summary = validateMcpWriteHtmlPayload(obj, issues, warnings);
          }
        }
      }
    } else {
      kind = 'openfilm-html';
      summary = validateOpenFilmHtmlDocument({
        html: rawText,
        entryLabel: 'stdin',
        entryPosixPath: 'index.html',
        issues,
        warnings,
      });
    }
  } else {
    const absPath = resolve(targetPath);
    if (!existsSync(absPath)) {
      return {
        exitCode: 2,
        payload: {
          valid: false,
          code: 'INPUT_UNREADABLE',
          error: `Input path does not exist: ${targetPath}`,
        },
      };
    }
    let st;
    try {
      st = lstatSync(absPath);
    } catch (error) {
      return {
        exitCode: 2,
        payload: {
          valid: false,
          code: 'INPUT_UNREADABLE',
          error: `Cannot stat input path: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }
    if (st.isDirectory()) {
      kind = 'scene-directory';
      summary = validateSceneDirectory(absPath, issues, warnings);
    } else if (st.isFile()) {
      let rawText;
      try {
        rawText = readFileSync(absPath, 'utf8');
      } catch (error) {
        return {
          exitCode: 2,
          payload: {
            valid: false,
            code: 'INPUT_UNREADABLE',
            error: `Failed reading file: ${error instanceof Error ? error.message : String(error)}`,
          },
        };
      }
      const mode = detectJsonOrHtml(rawText, absPath);
      if (mode === 'json') {
        let parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch (error) {
          kind = 'mcp-write-html-payload';
          pushIssue(
            issues,
            'SCENE_PAYLOAD_SCHEMA',
            `Invalid JSON input: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (parsed !== undefined) {
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            kind = 'mcp-write-html-payload';
            pushIssue(issues, 'SCENE_PAYLOAD_SCHEMA', 'JSON root must be an object.');
          } else {
            const obj = /** @type {Record<string, unknown>} */ (parsed);
            if (obj.formatVersion === 1) {
              kind = 'scene-manifest-v1';
              summary = validateSceneManifestV1(obj, dirname(absPath), issues, warnings);
            } else if (obj.runtime === 'openfilm-0.1') {
              kind = 'agent-html-scene-record';
              summary = validateAgentHtmlSceneRecord(obj, issues, warnings);
            } else {
              kind = 'mcp-write-html-payload';
              summary = validateMcpWriteHtmlPayload(obj, issues, warnings);
            }
          }
        }
      } else {
        kind = 'openfilm-html';
        summary = validateOpenFilmHtmlDocument({
          html: rawText,
          entryLabel: targetPath,
          entryPosixPath: 'index.html',
          issues,
          warnings,
        });
      }
    } else {
      return {
        exitCode: 2,
        payload: {
          valid: false,
          code: 'INPUT_UNREADABLE',
          error: `Unsupported input entry type: ${targetPath}`,
        },
      };
    }
  }

  const errors = issues.filter((item) => item.severity === 'error');
  if (errors.length === 0) {
    return {
      exitCode: 0,
      payload: { valid: true, kind, summary, warnings },
    };
  }

  return {
    exitCode: 1,
    payload: { valid: false, kind, issues },
  };
}

function main() {
  const argv = process.argv.slice(2);
  let jsonOutput = false;
  /** @type {string | undefined} */
  let targetArg;

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE_TEXT);
      process.exitCode = 0;
      return;
    }
    if (arg === '--json') {
      jsonOutput = true;
      continue;
    }
    if (arg !== '-' && arg.startsWith('-')) {
      console.error(
        JSON.stringify({ valid: false, code: 'USAGE_ERROR', error: `Unknown flag: ${arg}` }),
      );
      process.exitCode = 2;
      return;
    }
    if (targetArg !== undefined) {
      console.error(
        JSON.stringify({
          valid: false,
          code: 'USAGE_ERROR',
          error: 'Expected exactly one input path or "-".',
        }),
      );
      process.exitCode = 2;
      return;
    }
    targetArg = arg;
  }

  if (targetArg === undefined) {
    console.error(
      JSON.stringify({
        valid: false,
        code: 'USAGE_ERROR',
        error: 'Missing input path or "-". Run with --help for usage.',
      }),
    );
    process.exitCode = 2;
    return;
  }

  const { exitCode, payload } = validateSceneTarget(targetArg);
  if (exitCode === 2) {
    console.error(JSON.stringify(payload));
    process.exitCode = 2;
    return;
  }
  if (exitCode === 0) {
    console.log(JSON.stringify(payload, null, 2));
    process.exitCode = 0;
    return;
  }

  const failurePayload = JSON.stringify(payload, null, 2);
  if (jsonOutput) {
    console.log(failurePayload);
  } else {
    console.error(failurePayload);
  }
  process.exitCode = 1;
}

function isDirectEntrypoint() {
  if (typeof process.argv[1] !== 'string' || process.argv[1].length === 0) return false;
  const invokedPath = resolve(process.argv[1]);
  if (import.meta.url === pathToFileURL(invokedPath).href) return true;
  const selfPath = resolve(fileURLToPath(import.meta.url));
  const normalize = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (normalize(selfPath) === normalize(invokedPath)) return true;
  try {
    return normalize(realpathSync.native(selfPath)) === normalize(realpathSync.native(invokedPath));
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  main();
}
