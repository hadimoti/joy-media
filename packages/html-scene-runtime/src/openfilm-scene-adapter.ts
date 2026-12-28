/**
 * WP-2.1 / WP-2.2 adapter for freeform `openfilm-0.1` (`window.film.frame(t)`) HTML scenes.
 *
 * Serves project-confined scene folders and inline snapshots on `127.0.0.1` via vendored
 * OpenFilm `listenLocal` + `folderServer`, mounts local offline `/__joy/fonts/*` and
 * `/__joy/libs/*` assets via `own()`, enforces strict offline loopback CSP, injects the
 * deterministic `FILM_CLOCK` + `FONT_GRID` + `SEEK_INSIDE_FRAME` + `OVERRIDES` prelude,
 * and reports `orphanedOverrideSelectors`, `missingAssets`, and `consoleErrors`.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentHtmlSceneRecordV1, HtmlSceneDomOverrideV1 } from '@joy-media/project-schema';
import { BEAT_REACTIVE_BROWSER_MODULE } from './beat-reactive.js';
import { generateOpenFilmOfflineCsp } from './csp.js';
import type { AsyncHeadlessSceneDriver, RenderedSceneSurface } from './headless.js';
import { folderServer, TYPES, within } from './vendor/openfilm/folder-server.js';
import { HOST_FLAG, injectFirst } from './vendor/openfilm/host.js';
import { listenLocal } from './vendor/openfilm/listen-local.js';
import { OVERRIDES_PAGE_SCRIPT } from './vendor/openfilm/overrides.js';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/** Known bundled font packages mapped under `/__joy/fonts/<alias>/...`. */
const FONT_PACKAGE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  vazirmatn: ['@fontsource-variable/vazirmatn'],
  inter: ['@fontsource-variable/inter'],
  'noto-sans-arabic': ['@fontsource/noto-sans-arabic'],
  'noto-naskh-arabic': ['@fontsource/noto-naskh-arabic'],
};

/** Known bundled library packages mapped under `/__joy/libs/<alias>/...`. */
const LIB_PACKAGE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  three: ['three/build', 'three'],
  gsap: ['gsap/dist', 'gsap'],
};

export interface JoyVirtualMountOptions {
  /** Additional `node_modules` directories to search when resolving `/__joy/fonts/*` & `/__joy/libs/*`. */
  readonly searchNodeModulesRoots?: readonly string[] | undefined;
  /** Explicit map of `/__joy/fonts/<name>` -> absolute file path on disk. */
  readonly extraFontFiles?: Readonly<Record<string, string>> | undefined;
  /** Explicit map of `/__joy/libs/<name>` -> absolute file path on disk. */
  readonly extraLibFiles?: Readonly<Record<string, string>> | undefined;
}

export interface ResolvedVirtualAsset {
  readonly filePath?: string | undefined;
  readonly body?: Buffer | string | undefined;
  readonly contentType: string;
}

function defaultNodeModulesRoots(): string[] {
  const roots: string[] = [];
  let cursor = resolve(MODULE_DIR);
  for (let depth = 0; depth < 8; depth++) {
    const direct = join(cursor, 'node_modules');
    if (existsSync(direct)) roots.push(direct);
    const editorWeb = join(cursor, 'apps', 'editor-web', 'node_modules');
    if (existsSync(editorWeb)) roots.push(editorWeb);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return [...new Set(roots)];
}

function isSafeVirtualSubpath(subpath: string): boolean {
  if (subpath.length === 0 || subpath.includes('\\') || subpath.includes('\0')) return false;
  if (subpath.startsWith('/')) return false;
  return subpath
    .split('/')
    .every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function findPackageDir(packageRelPath: string, roots: readonly string[]): string | null {
  for (const nmRoot of roots) {
    const candidate = resolve(join(nmRoot, packageRelPath));
    if (within(resolve(nmRoot), candidate) && existsSync(candidate)) {
      try {
        if (statSync(candidate).isDirectory()) return candidate;
      } catch {
        /* ignore unreadable */
      }
    }
  }
  return null;
}

/**
 * Resolves a virtual `/__joy/fonts/*` or `/__joy/libs/*` request path to an offline local asset.
 * Strictly rejects traversal (`..`, `\`, NUL) and returns `null` when unavailable.
 */
export function resolveJoyVirtualAsset(
  requestPath: string,
  options: JoyVirtualMountOptions = {},
): ResolvedVirtualAsset | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return null;

  const roots = [...(options.searchNodeModulesRoots ?? []), ...defaultNodeModulesRoots()];

  if (decoded.startsWith('/__joy/fonts/')) {
    const rest = decoded.slice('/__joy/fonts/'.length);
    if (!isSafeVirtualSubpath(rest)) return null;
    const explicit =
      options.extraFontFiles && Object.hasOwn(options.extraFontFiles, rest)
        ? options.extraFontFiles[rest]
        : undefined;
    if (explicit && existsSync(explicit)) {
      const type = TYPES[extname(explicit).toLowerCase()] ?? 'application/octet-stream';
      return { filePath: explicit, contentType: type };
    }
    // Shorthand `/__joy/fonts/vazirmatn.css` -> `<pkg>/index.css` with rewritten relative `./files/` URLs.
    const cssMatch = /^([a-z0-9-]+)\.css$/i.exec(rest);
    if (cssMatch?.[1]) {
      const alias = cssMatch[1].toLowerCase();
      const pkgCandidates = Object.hasOwn(FONT_PACKAGE_ALIASES, alias)
        ? FONT_PACKAGE_ALIASES[alias]
        : undefined;
      if (pkgCandidates) {
        for (const pkgName of pkgCandidates) {
          const pkgDir = findPackageDir(pkgName, roots);
          if (!pkgDir) continue;
          const indexCss = join(pkgDir, 'index.css');
          if (existsSync(indexCss)) {
            const rawCss = readFileSync(indexCss, 'utf8');
            const rewritten = rawCss.replace(
              /url\(\s*(['"]?)\.\/files\//g,
              `url($1/__joy/fonts/${alias}/files/`,
            );
            return { body: rewritten, contentType: 'text/css; charset=utf-8' };
          }
        }
      }
    }
    const slash = rest.indexOf('/');
    if (slash > 0) {
      const alias = rest.slice(0, slash).toLowerCase();
      const sub = rest.slice(slash + 1);
      const pkgCandidates = Object.hasOwn(FONT_PACKAGE_ALIASES, alias)
        ? FONT_PACKAGE_ALIASES[alias]
        : undefined;
      if (pkgCandidates && isSafeVirtualSubpath(sub)) {
        for (const pkgName of pkgCandidates) {
          const pkgDir = findPackageDir(pkgName, roots);
          if (!pkgDir) continue;
          const target = normalize(join(pkgDir, sub));
          if (within(pkgDir, target) && existsSync(target) && statSync(target).isFile()) {
            const type = TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream';
            return { filePath: target, contentType: type };
          }
        }
      }
    }
    return null;
  }

  if (decoded.startsWith('/__joy/libs/')) {
    const rest = decoded.slice('/__joy/libs/'.length);
    if (!isSafeVirtualSubpath(rest)) return null;
    const explicit =
      options.extraLibFiles && Object.hasOwn(options.extraLibFiles, rest)
        ? options.extraLibFiles[rest]
        : undefined;
    if (explicit && existsSync(explicit)) {
      const type = TYPES[extname(explicit).toLowerCase()] ?? 'text/javascript; charset=utf-8';
      return { filePath: explicit, contentType: type };
    }
    if (
      rest === 'beat-reactive.js' ||
      rest === 'beat-reactive.mjs' ||
      rest === 'beat-reactive/index.js'
    ) {
      return {
        body: BEAT_REACTIVE_BROWSER_MODULE,
        contentType: 'text/javascript; charset=utf-8',
      };
    }
    // Support `/__joy/libs/three.module.js`, `/__joy/libs/three/three.module.js`, `/__joy/libs/gsap/...`.
    const slash = rest.indexOf('/');
    const alias = (slash > 0 ? rest.slice(0, slash) : (rest.split('.')[0] ?? '')).toLowerCase();
    const sub = slash > 0 ? rest.slice(slash + 1) : rest;
    const pkgCandidates = Object.hasOwn(LIB_PACKAGE_ALIASES, alias)
      ? LIB_PACKAGE_ALIASES[alias]
      : undefined;
    if (pkgCandidates && isSafeVirtualSubpath(sub)) {
      for (const pkgName of pkgCandidates) {
        const pkgDir = findPackageDir(pkgName, roots);
        if (!pkgDir) continue;
        const target = normalize(join(pkgDir, sub));
        if (within(pkgDir, target) && existsSync(target) && statSync(target).isFile()) {
          const type = TYPES[extname(target).toLowerCase()] ?? 'text/javascript; charset=utf-8';
          return { filePath: target, contentType: type };
        }
      }
    }
    return null;
  }

  return null;
}

export interface OpenFilmSceneServerOptions extends JoyVirtualMountOptions {
  /** Scene identifier. */
  readonly sceneId: string;
  /** Optional scene directory on disk (strictly confined by `folderServer`). */
  readonly sceneRootDir?: string | undefined;
  /** Relative entry HTML path (default `'index.html'`). */
  readonly entryPath?: string | undefined;
  /** Optional in-memory file map (`AgentHtmlSceneRecordV1.inlineFiles`) for single-file `.joyproj` portability. */
  readonly inlineFiles?: Readonly<Record<string, string>> | undefined;
  /** Optional explicit port (default `0` ephemeral). */
  readonly port?: number | undefined;
  /** Optional override for CSP `frame-ancestors`. */
  readonly frameAncestors?: string | undefined;
  /** Optional extra prelude script appended after `HOST_FLAG` + `OVERRIDES_PAGE_SCRIPT`. */
  readonly extraPreludeScript?: string | undefined;
}

export interface OpenFilmSceneServerHandle {
  readonly sceneId: string;
  readonly url: string;
  readonly entryUrl: string;
  readonly csp: string;
  readonly server: Server;
  getMissedAssets(): readonly string[];
  close(): Promise<void>;
}

function normalizeRelativeKey(rel: string): string {
  return rel.replace(/^\/+/, '');
}

/**
 * Starts a strict `127.0.0.1` loopback HTTP server serving an `openfilm-0.1` scene folder
 * and/or inline snapshot with `/__joy/fonts/*`, `/__joy/libs/*`, offline CSP headers,
 * and deterministic prelude injection.
 */
export async function createOpenFilmSceneServer(
  options: OpenFilmSceneServerOptions,
): Promise<OpenFilmSceneServerHandle> {
  const entryPath = normalizeRelativeKey(options.entryPath ?? 'index.html');
  const csp = generateOpenFilmOfflineCsp(
    options.frameAncestors ? { frameAncestors: options.frameAncestors } : undefined,
  );
  const baseHeaders: Record<string, string> = {
    'content-security-policy': csp,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  };
  const preludeTag = `<script>${HOST_FLAG}${OVERRIDES_PAGE_SCRIPT}${options.extraPreludeScript ?? ''}</script>`;
  const missedAssets = new Set<string>();
  const inlineMap = new Map<string, string>();
  for (const [key, value] of Object.entries(options.inlineFiles ?? {})) {
    const clean = normalizeRelativeKey(key);
    if (isSafeVirtualSubpath(clean)) inlineMap.set(clean, value);
  }

  // Use a real root dir if supplied; otherwise anchor confinement at MODULE_DIR while answering purely via own().
  const rootDir = resolve(options.sceneRootDir ?? MODULE_DIR);
  const allowDiskReads = options.sceneRootDir !== undefined;

  const files = folderServer(rootDir, {
    headers: baseHeaders,
    missed: (askedPath) => {
      const prefix = rootDir.endsWith(sep) ? rootDir : rootDir + sep;
      const rel = askedPath.startsWith(prefix)
        ? askedPath.slice(prefix.length).split(sep).join('/')
        : askedPath;
      missedAssets.add(rel);
    },
    own: ({ rel, req, res, query }) => {
      const normalizedRel = rel.startsWith('/') ? rel : `/${rel}`;
      if (normalizedRel.startsWith('/__joy/fonts/') || normalizedRel.startsWith('/__joy/libs/')) {
        const virtual = resolveJoyVirtualAsset(normalizedRel, options);
        if (!virtual) {
          missedAssets.add(normalizedRel.slice(1));
          res.writeHead(404, baseHeaders).end('not found');
          return true;
        }
        const payload = virtual.body ?? readFileSync(virtual.filePath!);
        res
          .writeHead(200, {
            ...baseHeaders,
            'content-type': virtual.contentType,
          })
          .end(req.method === 'HEAD' ? undefined : payload);
        return true;
      }

      const inlineKey = normalizeRelativeKey(normalizedRel);
      const inlineContent = inlineMap.get(inlineKey);
      if (inlineContent !== undefined) {
        const type = TYPES[extname(inlineKey).toLowerCase()] ?? 'application/octet-stream';
        const body =
          type.startsWith('text/html') && query?.get('film-host') !== '0'
            ? injectFirst(inlineContent, preludeTag)
            : inlineContent;
        res
          .writeHead(200, {
            ...baseHeaders,
            'content-type': type,
          })
          .end(req.method === 'HEAD' ? undefined : body);
        return true;
      }

      if (!allowDiskReads) {
        missedAssets.add(inlineKey);
        res.writeHead(404, baseHeaders).end('not found');
        return true;
      }
      return false;
    },
    page: ({ file, query, req, res, headers }) => {
      if (query?.get('film-host') === '0') return false;
      const html = readFileSync(file, 'utf8');
      const injected = injectFirst(html, preludeTag);
      res.writeHead(200, headers).end(req.method === 'HEAD' ? undefined : injected);
      return true;
    },
  });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!files(req, res, parsed.pathname, parsed.searchParams)) {
      missedAssets.add(parsed.pathname.replace(/^\/+/, ''));
      res.writeHead(403, baseHeaders).end('forbidden');
    }
  });

  const port = await listenLocal(server, options.port ?? 0);
  const url = `http://127.0.0.1:${port}`;
  const entryUrl = new URL(entryPath, `${url}/`).href;

  return {
    sceneId: options.sceneId,
    url,
    entryUrl,
    csp,
    server,
    getMissedAssets: () => [...missedAssets],
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }),
  };
}

export interface OpenFilmFrameRenderRequest {
  readonly timeUs?: number | undefined;
  readonly timeSeconds?: number | undefined;
  readonly frameIndex?: number | undefined;
  readonly mode?: 'render' | 'scrub' | undefined;
  readonly domOverrides?: readonly HtmlSceneDomOverrideV1[] | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface OpenFilmFrameRenderResult {
  readonly sceneId: string;
  readonly surface: RenderedSceneSurface;
  readonly width: number;
  readonly height: number;
  readonly pngBase64: string;
  readonly consoleErrors: readonly string[];
  readonly missingAssets: readonly string[];
  readonly orphanedOverrideSelectors: readonly string[];
}

export interface OpenFilmSceneAdapterOptions extends JoyVirtualMountOptions {
  readonly record: AgentHtmlSceneRecordV1;
  readonly driver: AsyncHeadlessSceneDriver;
  readonly sceneRootDir?: string | undefined;
  readonly frameAncestors?: string | undefined;
}

/**
 * High-level lifecycle adapter binding an `AgentHtmlSceneRecordV1` to a strict offline
 * loopback server + `AsyncHeadlessSceneDriver` for preview capture, MCP inspection, and export.
 */
export class OpenFilmSceneAdapter {
  #server: OpenFilmSceneServerHandle | null = null;
  readonly #options: OpenFilmSceneAdapterOptions;

  constructor(options: OpenFilmSceneAdapterOptions) {
    this.#options = options;
  }

  get record(): AgentHtmlSceneRecordV1 {
    return this.#options.record;
  }

  async ensureServer(): Promise<OpenFilmSceneServerHandle> {
    if (this.#server !== null) return this.#server;
    const { record } = this.#options;
    this.#server = await createOpenFilmSceneServer({
      sceneId: record.id,
      entryPath: record.entryPath,
      ...(this.#options.sceneRootDir !== undefined
        ? { sceneRootDir: this.#options.sceneRootDir }
        : {}),
      ...(record.inlineFiles !== undefined ? { inlineFiles: record.inlineFiles } : {}),
      ...(this.#options.frameAncestors !== undefined
        ? { frameAncestors: this.#options.frameAncestors }
        : {}),
      ...(this.#options.searchNodeModulesRoots !== undefined
        ? { searchNodeModulesRoots: this.#options.searchNodeModulesRoots }
        : {}),
      ...(this.#options.extraFontFiles !== undefined
        ? { extraFontFiles: this.#options.extraFontFiles }
        : {}),
      ...(this.#options.extraLibFiles !== undefined
        ? { extraLibFiles: this.#options.extraLibFiles }
        : {}),
    });
    return this.#server;
  }

  async renderFrame(request: OpenFilmFrameRenderRequest = {}): Promise<OpenFilmFrameRenderResult> {
    const server = await this.ensureServer();
    const { record, driver } = this.#options;
    const timeSeconds =
      request.timeSeconds !== undefined
        ? request.timeSeconds
        : request.timeUs !== undefined
          ? request.timeUs / 1_000_000
          : 0;
    const frameIndex = request.frameIndex ?? Math.max(0, Math.round(timeSeconds * record.fps));

    const surface = await driver.renderFrame(
      {
        sceneId: record.id,
        entryUrl: server.entryUrl,
        width: record.width,
        height: record.height,
        frameIndex,
        timeSeconds,
        transparentBackground: record.transparentBackground,
        ...(request.mode !== undefined ? { mode: request.mode } : { mode: 'render' }),
        ...(request.domOverrides !== undefined ? { domOverrides: request.domOverrides } : {}),
      },
      request.signal,
    );

    const missingAssets = [...new Set([...server.getMissedAssets(), ...surface.missingAssets])];

    return {
      sceneId: record.id,
      surface,
      width: surface.width,
      height: surface.height,
      pngBase64: surface.png ? surface.png.toString('base64') : '',
      consoleErrors: surface.consoleErrors,
      missingAssets,
      orphanedOverrideSelectors: surface.orphanedOverrideSelectors,
    };
  }

  async dispose(): Promise<void> {
    if (this.#server !== null) {
      const server = this.#server;
      this.#server = null;
      await server.close();
    }
  }
}
