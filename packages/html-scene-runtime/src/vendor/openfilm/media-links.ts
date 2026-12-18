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
 * Adapted from OpenFilm commit da6c2f0 (`packages/openfilm/src/media-links.mjs`).
 * Folder confinement and authorized linked-media path validation for JOY Media scenes.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** JOY Media home: JOY_MEDIA_HOME, else ~/.joy-media. */
const home = (): string => process.env.JOY_MEDIA_HOME || join(homedir(), '.joy-media');
const file = (): string => join(home(), 'links.json');

let kept: { at: string; mtime: number; places: string[] } | null = null;

/** The places the person explicitly linked, as real paths. */
export function linkedPlaces(): string[] {
  const at = file();
  let mtime = -1;
  try {
    mtime = statSync(at).mtimeMs;
  } catch {
    /* none yet */
  }
  if (kept && kept.at === at && kept.mtime === mtime) return kept.places;
  let places: string[] = [];
  try {
    const raw = JSON.parse(readFileSync(at, 'utf8')) as { places?: unknown };
    places = Array.isArray(raw?.places)
      ? raw.places.filter((p): p is string => typeof p === 'string' && isAbsolute(p))
      : [];
  } catch {
    /* none, or unreadable */
  }
  kept = { at, mtime, places };
  return places;
}

/** Remember places the person linked (files or folders, followed to their real paths). */
export function addLinkedPlaces(paths: readonly string[]): void {
  const places = new Set(linkedPlaces());
  for (const path of paths) {
    try {
      places.add(realpathSync.native(path));
    } catch {
      /* gone meanwhile */
    }
  }
  const at = file();
  mkdirSync(dirname(at), { recursive: true });
  const tmp = `${at}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ places: [...places].sort() }, null, 2)}\n`, {
    mode: 0o600,
  });
  renameSync(tmp, at);
  kept = null;
}

/** Whether `real` (a real path) is a place the person linked, or inside one. */
export function linkAllowed(real: string): boolean {
  return linkedPlaces().some((place) => {
    const back = relative(place, real);
    return !back || (back.split(sep)[0] !== '..' && !isAbsolute(back));
  });
}

/**
 * Whether a project path that leads out of the project may be read: it is in the project's
 * assets/ folder and where it really leads is a place the person explicitly linked.
 */
export function readableLink(root: string, abs: string): boolean {
  const back = relative(root, abs);
  if (back.split(sep)[0] !== 'assets' || !back || back.startsWith('..') || isAbsolute(back)) {
    return false;
  }
  try {
    return linkAllowed(realpathSync.native(abs));
  } catch {
    return false;
  }
}

const unsupported = (error: unknown): boolean =>
  ['ENOSYS', 'ENOTSUP', 'EINVAL'].includes((error as NodeJS.ErrnoException | null)?.code ?? '');

const contained = (base: string, real: string): boolean =>
  real === base || real.startsWith(base.endsWith(sep) ? base : base + sep);

/**
 * Check both paths in the same namespace. Windows resolves a mapped drive and its junctions
 * in one system call. Never retry a denial.
 */
export function readableFile(root: string, targetFile: string): boolean {
  let base: string | undefined;
  let real: string | undefined;
  if (process.platform === 'win32') {
    try {
      base = realpathSync.native(root);
      real = realpathSync.native(targetFile);
    } catch (error) {
      if (!unsupported(error)) throw error;
    }
  }
  if (base == null || real == null) {
    base = realpathSync(root);
    real = realpathSync(targetFile);
  }
  return contained(base, real) || readableLink(root, targetFile);
}

/**
 * Windows native path lookups can cost a network round trip. Issue both concurrently, then
 * verify the file wasn't replaced while the lookup answered.
 */
export async function readableMedia(root: string, targetFile: string): Promise<boolean> {
  if (process.platform !== 'win32') return readableFile(root, targetFile);
  const before = statSync(targetFile, { bigint: true });
  if (!before.ino || !before.isFile()) return readableFile(root, targetFile);
  const [base, real] = await Promise.allSettled([realpath(root), realpath(targetFile)]);
  if (base.status === 'rejected' || real.status === 'rejected') {
    for (const result of [base, real]) {
      if (result.status === 'rejected' && !unsupported(result.reason)) throw result.reason;
    }
    return (
      contained(realpathSync(root), realpathSync(targetFile)) || readableLink(root, targetFile)
    );
  }
  const after = statSync(targetFile, { bigint: true });
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.ctimeNs !== after.ctimeNs ||
    before.mtimeNs !== after.mtimeNs ||
    before.size !== after.size
  ) {
    return false;
  }
  return contained(base.value, real.value) || readableLink(root, targetFile);
}

export interface MediaReference {
  readonly name: string;
  readonly to: string;
  readonly directory: boolean;
  readonly added: number;
}

const references = new Map<string, { stamp: string; entries: MediaReference[] }>();
const noReferences: MediaReference[] = [];
const referenceFile = (root: string): string => join(root, '.joy-media', 'media-links.json');
const pathKey = (name: string): string =>
  process.platform === 'win32' ? name.toLowerCase() : name;
const referenceName = (name: unknown): name is string =>
  typeof name === 'string' &&
  name.startsWith('assets/') &&
  name
    .split('/')
    .every(
      (part) =>
        Boolean(part) && !part.startsWith('.') && !/[:\\\0]/.test(part) && !/[. ]$/.test(part),
    );

export function mediaReferences(root: string): MediaReference[] {
  const at = referenceFile(root);
  try {
    const stat = statSync(at, { bigint: true });
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    const cached = references.get(at);
    if (cached?.stamp === stamp) return cached.entries;
    const data: unknown = JSON.parse(readFileSync(at, 'utf8'));
    const entries: MediaReference[] = Array.isArray(data)
      ? data.filter(
          (e): e is MediaReference =>
            e !== null &&
            typeof e === 'object' &&
            referenceName((e as Record<string, unknown>).name) &&
            typeof (e as Record<string, unknown>).to === 'string' &&
            isAbsolute((e as Record<string, unknown>).to as string) &&
            typeof (e as Record<string, unknown>).directory === 'boolean' &&
            Number.isFinite((e as Record<string, unknown>).added),
        )
      : [];
    if (references.size >= 64) {
      const oldest = references.keys().next().value;
      if (oldest !== undefined) references.delete(oldest);
    }
    references.set(at, { stamp, entries });
    return entries;
  } catch {
    references.delete(at);
    return noReferences;
  }
}

export function changeMediaReferences(
  root: string,
  update: (entries: MediaReference[]) => MediaReference[],
): void {
  const at = referenceFile(root);
  const before = mediaReferences(root);
  const next = update(before);
  if (next === before) return;
  mkdirSync(dirname(at), { recursive: true });
  const tmp = `${at}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, at);
  } finally {
    rmSync(tmp, { force: true });
  }
  references.delete(at);
}

/** The alias covering this path, even while its source is offline. */
export function mediaReference(
  root: string,
  abs: string,
): { entry: MediaReference; tail: string[] } | null {
  const name = relative(root, abs).split(sep).join('/');
  if (!referenceName(name)) return null;
  const key = pathKey(name);
  const entry = mediaReferences(root).find(
    (e) => key === pathKey(e.name) || key.startsWith(`${pathKey(e.name)}/`),
  );
  return entry ? { entry, tail: name.slice(entry.name.length).split('/').filter(Boolean) } : null;
}

/** An alias's actual source for reading. A local file restored at this path takes precedence. */
export function referenceSource(root: string, abs: string): string | null {
  const match = mediaReference(root, abs);
  if (!match) return null;
  const { entry, tail } = match;
  try {
    if (
      lstatSync(abs, { throwIfNoEntry: false }) ||
      (tail.length && !entry.directory) ||
      !linkAllowed(entry.to)
    ) {
      return null;
    }
    const base = realpathSync.native(entry.to);
    const target = realpathSync.native(join(base, ...tail));
    const back = relative(base, target);
    if (
      isAbsolute(back) ||
      back.split(sep).some((part) => part.startsWith('.') || part.includes(':')) ||
      !linkAllowed(target)
    ) {
      return null;
    }
    if (!tail.length && statSync(target).isDirectory() !== entry.directory) return null;
    return target;
  } catch {
    return null;
  }
}

/**
 * Resolve a scene-relative address onto disk, strictly confined within `root`
 * (or an explicitly linked media source).
 */
export function fileOf(root: string, entry: string, src: unknown): string {
  const path = new URL(String(src), `http://film/${entry}`).pathname.replace(
    /(?:%[0-9a-f]{2})+/gi,
    (m) => {
      try {
        return decodeURIComponent(m);
      } catch {
        return m;
      }
    },
  );
  const base = resolve(root);
  const resolvedFile = resolve(join(root, path));
  if (resolvedFile !== base && !resolvedFile.startsWith(base + sep)) {
    throw new Error(`${String(src)}: outside the scene folder`);
  }
  const linked = referenceSource(base, resolvedFile);
  if (linked) return linked;
  if (existsSync(resolvedFile) && !readableFile(base, resolvedFile)) {
    throw new Error(`${String(src)}: a link out of the scene folder`);
  }
  return resolvedFile;
}
