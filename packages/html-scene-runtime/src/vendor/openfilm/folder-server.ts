/*
 * MIT License
 *
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * Adapted from OpenFilm commit da6c2f0 (`packages/openfilm/src/folder-server.mjs`).
 * Serves a folder's files over HTTP with strict traversal confinement (`within()`, `%5C` & NUL rejected),
 * range streaming, virtual `own()` hook, and HTML `page()` hook.
 */

import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, extname, join, normalize, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { readableFile, readableMedia, referenceSource } from './media-links.js';

/** Content-Type map by file extension. */
export const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.qta': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.ogv': 'video/ogg',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.wasm': 'application/wasm',
  '.glsl': 'text/plain',
  '.txt': 'text/plain',
};

/** Whether `path` is `folder` or inside it. */
export const within = (folder: string, path: string): boolean =>
  path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

export interface OwnAsked {
  readonly asked: string;
  readonly rel: string;
  readonly linked: string | null;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly query: URLSearchParams | undefined;
}

export interface PageAsked {
  readonly file: string;
  readonly asked: string;
  readonly rel: string;
  readonly query: URLSearchParams | undefined;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly headers: Record<string, string>;
}

export interface FolderServing {
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly parallelMedia?: boolean | undefined;
  readonly own?: ((asked: OwnAsked) => boolean) | undefined;
  readonly prepare?:
    | ((
        asked: string,
        query: URLSearchParams | undefined,
        source: string,
        response: ServerResponse,
      ) => Promise<void> | undefined)
    | undefined;
  readonly swap?:
    | ((
        asked: string,
        query: URLSearchParams | undefined,
        source: string,
        referer: string | undefined,
      ) => string | null | undefined)
    | undefined;
  readonly page?: ((asked: PageAsked) => boolean) | undefined;
  readonly missed?: ((asked: string) => void) | undefined;
}

export type FolderServerHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  query?: URLSearchParams,
) => boolean;

/**
 * Creates a handler serving `root`'s files: `(req, res, path, query)`.
 * Returns `false` when the path escapes `root` or fails confinement so the caller answers 403.
 */
export function folderServer(
  root: string,
  {
    headers: extraHeaders = {},
    parallelMedia = false,
    own,
    prepare,
    swap,
    page,
    missed,
  }: FolderServing = {},
): FolderServerHandler {
  const resolvedRoot = resolve(root);
  const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep;

  const serveFile = (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    query?: URLSearchParams,
    prepared = false,
  ): boolean => {
    let rel: string;
    try {
      rel = decodeURIComponent(path);
    } catch {
      res.writeHead(400, extraHeaders).end('bad address');
      return true;
    }
    /* An address speaks in `/`: a `\` in it (escaped as %5C) would be a separator on Windows, past every check. */
    if (rel.includes('\\') || rel.includes('\0')) {
      res.writeHead(400, extraHeaders).end('bad address');
      return true;
    }
    if (!rel || rel.endsWith('/')) rel += 'index.html';
    const asked = normalize(join(resolvedRoot, rel));
    if (!asked.startsWith(prefix)) return false;
    const linked = referenceSource(resolvedRoot, asked);

    /* An address of the folder answered by its host before reading disk (virtual mounts, inline snapshots). */
    if (own?.({ asked, rel, linked, req, res, query })) return true;

    if (parallelMedia && process.platform === 'win32' && !linked) {
      const denied = (error: { code?: string } = {}): void => {
        if (res.destroyed) return;
        missed?.(asked);
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
          res.writeHead(404, extraHeaders).end('not found');
        } else {
          res.writeHead(403, extraHeaders).end();
        }
      };
      void readableMedia(resolvedRoot, asked)
        .then((allowed) => {
          if (res.destroyed) return;
          if (!allowed) {
            denied();
            return;
          }
          send(req, res, path, query, prepared, rel, asked, linked);
        }, denied)
        .catch(() => {
          if (!res.headersSent && !res.destroyed) res.writeHead(500, extraHeaders).end();
          else res.destroy();
        });
      return true;
    }

    let sourceStat: Stats;
    try {
      sourceStat = statSync(linked ?? asked);
    } catch {
      missed?.(asked);
      res.writeHead(404, extraHeaders).end('not found');
      return true;
    }
    let inRoot = Boolean(linked);
    if (!inRoot) {
      try {
        inRoot = readableFile(resolvedRoot, asked);
      } catch {
        /* gone meanwhile */
      }
    }
    if (!inRoot) {
      missed?.(asked);
      return false;
    }
    return send(req, res, path, query, prepared, rel, asked, linked, sourceStat);
  };

  function send(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    query: URLSearchParams | undefined,
    prepared: boolean,
    rel: string,
    asked: string,
    linked: string | null,
    sourceStat?: Stats,
  ): boolean {
    const pending = !prepared ? prepare?.(asked, query, linked ?? asked, res) : undefined;
    if (pending) {
      pending
        .then(() => {
          if (!res.destroyed && !serveFile(req, res, path, query, true)) {
            res.writeHead(403, extraHeaders).end();
          }
        })
        .catch(() => {
          if (!res.destroyed) res.writeHead(500, extraHeaders).end('media preparation failed');
        });
      return true;
    }
    const file = swap?.(asked, query, linked ?? asked, req.headers.referer) ?? linked ?? asked;
    if (res.destroyed) return true;
    let stat: Stats;
    try {
      stat = sourceStat && file === (linked ?? asked) ? sourceStat : statSync(file);
    } catch {
      res.writeHead(404, extraHeaders).end('not found');
      return true;
    }
    if (stat.isDirectory()) {
      res
        .writeHead(302, {
          ...extraHeaders,
          location: './' + encodeURIComponent(basename(asked)) + '/',
        })
        .end();
      return true;
    }
    const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
    const headers: Record<string, string> = {
      ...extraHeaders,
      'content-type': type,
      'cache-control': 'no-store',
      'accept-ranges': 'bytes',
      ...(type.startsWith('video/')
        ? {
            'x-joy-media-id': createHash('sha256')
              .update(`${file}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}\0${stat.ino}`)
              .digest('hex'),
          }
        : {}),
    };
    if (req.method === 'HEAD') {
      res.writeHead(200, headers).end();
      return true;
    }
    if (type.startsWith('text/html') && page?.({ file, asked, rel, query, req, res, headers })) {
      return true;
    }
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
      const end =
        range[1] && !range[2]
          ? Math.min(start + 2 * 1024 * 1024 - 1, stat.size - 1)
          : range[1] && range[2]
            ? Math.min(Number(range[2]), stat.size - 1)
            : stat.size - 1;
      if (start > end || start >= stat.size) {
        res.writeHead(416, { ...headers, 'content-range': `bytes */${stat.size}` }).end();
        return true;
      }
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${start}-${end}/${stat.size}`,
        'content-length': String(end - start + 1),
      });
      pipeline(createReadStream(file, { start, end }), res, () => {});
      return true;
    }
    res.writeHead(200, { ...headers, 'content-length': String(stat.size) });
    pipeline(createReadStream(file), res, () => {});
    return true;
  }

  return serveFile;
}
