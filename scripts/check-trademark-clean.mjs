#!/usr/bin/env node
/**
 * CI trademark hygiene check for JOY Media.
 *
 * Scans `apps/` and `packages/` for leaked user-facing "OpenFilm" brand strings
 * (per upstream OpenFilm TRADEMARK.md).
 *
 * Allowed exclusions:
 * - `THIRD_PARTY_NOTICES.md`, `NOTICE.md`, and `LICENSE*` attribution files
 * - Test files (`*.test.*`, `*.spec.*`)
 * - JS/TS comments (including `Copyright (c) 2026 OpenFilm contributors` MIT headers
 *   inside `vendor/openfilm/` and `acp/vendor/`)
 * - Protocol compatibility literal `openfilm-0.1`
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.git',
  '.turbo',
  '.vite',
  'out',
]);

const SCAN_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.html',
  '.css',
  '.md',
]);

const JS_LIKE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

const ALLOWED_BASENAMES = new Set([
  'THIRD_PARTY_NOTICES.md',
  'NOTICE.md',
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
]);

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const BRAND_RE = /\bOpenFilm\b/;
const PROTOCOL_LITERAL_RE = /openfilm-0\.1/gi;

const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'await',
  'yield',
  'else',
  'do',
]);

/**
 * Replaces JS/TS line (`// ...`) and block (`/* ... *\/`) comments with spaces while
 * preserving string literals (`'...'`, `"..."`, `` `...` ``), template interpolations
 * (`${ ... }`), regex literals (`/.../`), and exact line numbers.
 *
 * @param {string} source
 * @returns {string}
 */
export function stripJsCommentsPreservingLines(source) {
  let out = '';
  const len = source.length;
  let i = 0;
  let state = 'code'; // 'code' | 'single' | 'double' | 'template' | 'lineComment' | 'blockComment' | 'regex'
  let regexInCharClass = false;
  /** @type {number[]} */
  const templateBraceDepths = [];
  let braceDepth = 0;
  let lastToken = ''; // last significant non-whitespace char or identifier

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (state === 'lineComment') {
      if (ch === '\n' || ch === '\r') {
        out += ch;
        state = 'code';
      } else {
        out += ' ';
      }
      i += 1;
      continue;
    }

    if (state === 'blockComment') {
      if (ch === '*' && next === '/') {
        out += '  ';
        i += 2;
        state = 'code';
      } else if (ch === '\n' || ch === '\r') {
        out += ch;
        i += 1;
      } else {
        out += ' ';
        i += 1;
      }
      continue;
    }

    if (state === 'single' || state === 'double') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (
        (state === 'single' && ch === "'") ||
        (state === 'double' && ch === '"') ||
        ch === '\n' ||
        ch === '\r'
      ) {
        state = 'code';
        lastToken = '"';
      }
      i += 1;
      continue;
    }

    if (state === 'regex') {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '[') {
        regexInCharClass = true;
      } else if (ch === ']') {
        regexInCharClass = false;
      } else if (ch === '/' && !regexInCharClass) {
        state = 'code';
        lastToken = '/';
      } else if (ch === '\n' || ch === '\r') {
        state = 'code';
        regexInCharClass = false;
      }
      i += 1;
      continue;
    }

    if (state === 'template') {
      if (ch === '\\' && i + 1 < len) {
        out += ch + next;
        i += 2;
        continue;
      }
      if (ch === '$' && next === '{') {
        out += '${';
        templateBraceDepths.push(braceDepth);
        braceDepth += 1;
        state = 'code';
        lastToken = '{';
        i += 2;
        continue;
      }
      out += ch;
      if (ch === '`') {
        state = 'code';
        lastToken = '`';
      }
      i += 1;
      continue;
    }

    // state === 'code'
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      state = 'lineComment';
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      state = 'blockComment';
      continue;
    }
    if (ch === '/') {
      const canStartRegex =
        lastToken === '' ||
        '([{:;,=!?&|^~+-*%<>'.includes(lastToken) ||
        REGEX_PREV_KEYWORDS.has(lastToken);
      out += ch;
      if (canStartRegex) {
        state = 'regex';
        regexInCharClass = false;
      } else {
        lastToken = '/';
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      out += ch;
      state = 'single';
      i += 1;
      continue;
    }
    if (ch === '"') {
      out += ch;
      state = 'double';
      i += 1;
      continue;
    }
    if (ch === '`') {
      out += ch;
      state = 'template';
      i += 1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      out += ch;
      lastToken = '{';
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      out += ch;
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
      ) {
        templateBraceDepths.pop();
        state = 'template';
      } else {
        lastToken = '}';
      }
      i += 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let ident = ch;
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(source[j])) {
        ident += source[j];
        j += 1;
      }
      out += ident;
      lastToken = ident;
      i = j;
      continue;
    }
    if (!/\s/.test(ch)) {
      lastToken = ch;
    }
    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Strips CSS block comments (`/* ... *\/`) while preserving line numbers.
 *
 * @param {string} source
 * @returns {string}
 */
function stripCssCommentsPreservingLines(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\r\n]/g, ' '));
}

/**
 * Strips HTML comments (`<!-- ... -->`) while preserving line numbers.
 *
 * @param {string} source
 * @returns {string}
 */
function stripHtmlCommentsPreservingLines(source) {
  return source.replace(/<!--[\s\S]*?-->/g, (match) => match.replace(/[^\r\n]/g, ' '));
}

/**
 * @typedef {{ file: string, line: number, snippet: string }} TrademarkViolation
 */

/**
 * Scans `apps/` and `packages/` under `rootDir` for leaked user-facing "OpenFilm" strings.
 *
 * @param {string} rootDir
 * @returns {{ scannedFiles: number, violations: TrademarkViolation[] }}
 */
export function scanTrademarkViolations(rootDir) {
  /** @type {TrademarkViolation[]} */
  const violations = [];
  let scannedFiles = 0;

  /** @param {string} dir */
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (ALLOWED_BASENAMES.has(entry.name)) continue;
      if (TEST_FILE_RE.test(entry.name)) continue;

      const ext = extname(entry.name).toLowerCase();
      if (!SCAN_EXTENSIONS.has(ext)) continue;

      const fullPath = join(dir, entry.name);
      const relPath = relative(rootDir, fullPath).replace(/\\/g, '/');

      // Markdown documentation inside vendor directories is attribution/reference, not runtime UI.
      if (
        ext === '.md' &&
        (relPath.includes('/vendor/openfilm/') || relPath.includes('/acp/vendor/'))
      ) {
        continue;
      }

      let raw;
      try {
        raw = readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      scannedFiles += 1;

      if (!raw.includes('OpenFilm')) continue;

      let scrubbed = raw;
      if (JS_LIKE_EXTENSIONS.has(ext)) {
        scrubbed = stripJsCommentsPreservingLines(raw);
      } else if (ext === '.css') {
        scrubbed = stripCssCommentsPreservingLines(raw);
      } else if (ext === '.html') {
        scrubbed = stripHtmlCommentsPreservingLines(raw);
      }

      const rawLines = raw.split(/\r?\n/);
      const scrubbedLines = scrubbed.split(/\r?\n/);
      for (let i = 0; i < scrubbedLines.length; i += 1) {
        const lineWithoutProtocol = scrubbedLines[i].replace(PROTOCOL_LITERAL_RE, '');
        if (BRAND_RE.test(lineWithoutProtocol)) {
          violations.push({
            file: relPath,
            line: i + 1,
            snippet: (rawLines[i] ?? '').trim().slice(0, 140),
          });
        }
      }
    }
  };

  for (const top of ['apps', 'packages']) {
    const target = join(rootDir, top);
    try {
      if (statSync(target).isDirectory()) {
        walk(target);
      }
    } catch {
      // ignore missing directory
    }
  }

  return { scannedFiles, violations };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const defaultRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const targetRoot = process.argv[2] ? resolve(process.argv[2]) : defaultRoot;
  const { scannedFiles, violations } = scanTrademarkViolations(targetRoot);

  if (violations.length > 0) {
    console.error(
      `Trademark check FAILED: found ${violations.length} user-facing "OpenFilm" string(s) across ${scannedFiles} scanned files:`,
    );
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}: ${v.snippet}`);
    }
    process.exit(1);
  }

  console.log(
    `Trademark check clean: scanned ${scannedFiles} files under apps/ and packages/ (0 violations).`,
  );
}
