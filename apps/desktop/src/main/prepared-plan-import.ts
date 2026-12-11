import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { validatePreparedTrackColorPlan } from '@joy-media/project-persistence/desktop';

const MAX_PLAN_BYTES = 8 * 1024;
export type PreparedPlanReadCode =
  'too-large' | 'not-a-file' | 'unreadable' | 'invalid-plan' | 'wrong-project' | 'unsafe-path';
export class PreparedPlanReadError extends Error {
  constructor(readonly code: PreparedPlanReadCode) {
    super('Prepared plan could not be read');
  }
}

/** Drive-letter paths, including mapped drives, are accepted without a drive-type query.
 * UNC paths, device namespaces and DOS device names are refused; every existing
 * component must be free of symlinks and junctions. */
export function checkPlanPath(path: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32') return isAbsolute(path);
  if (!/^[A-Za-z]:[\\/]/u.test(path) || path.slice(2).includes(':')) return false;
  return !path
    .slice(3)
    .split(/[\\/]/u)
    .some((segment) => {
      const stem = (segment.split('.')[0] ?? '').replace(/[ .]+$/u, '');
      return /^(?:CON|CONIN\$|CONOUT\$|CLOCK\$|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])$/iu.test(stem);
    });
}

export async function readPreparedPlan(
  path: string,
  projectId: string,
  signal?: AbortSignal,
  hooks?: { afterLstat?: () => Promise<void>; afterRead?: () => Promise<void> },
) {
  const checkAbort = () => {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  };
  checkAbort();
  if (!checkPlanPath(path, process.platform)) throw new PreparedPlanReadError('unsafe-path');
  let before: BigIntStats;
  try {
    const root = parse(path).root;
    let component = root;
    let info = await lstat(root, { bigint: true });
    if (info.isSymbolicLink()) throw new PreparedPlanReadError('unsafe-path');
    for (const part of path
      .slice(root.length)
      .split(process.platform === 'win32' ? /[\\/]+/u : /\/+/u)) {
      if (!part) continue;
      component = join(component, part);
      info = await lstat(component, { bigint: true });
      if (info.isSymbolicLink()) throw new PreparedPlanReadError('unsafe-path');
    }
    if (!info.isFile()) throw new PreparedPlanReadError('not-a-file');
    const actual = await realpath(path);
    const expected = resolve(path);
    const expectedParts = expected.split(/[\\/]+/u);
    const actualParts = actual.split(/[\\/]+/u);
    const samePath =
      process.platform !== 'win32'
        ? actual === expected
        : actualParts.length === expectedParts.length &&
          expectedParts.every(
            (part, index) =>
              part.toLowerCase() === actualParts[index]?.toLowerCase() ||
              (part.includes('~') && /^[^.\\/]{1,8}(\.[^.\\/]{0,3})?$/u.test(part)),
          );
    if (!samePath) throw new PreparedPlanReadError('unsafe-path');
    await hooks?.afterLstat?.();
    before = info;
  } catch (error) {
    checkAbort();
    if (error instanceof PreparedPlanReadError) throw error;
    throw new PreparedPlanReadError('unreadable');
  }
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(path, 'r');
  } catch {
    checkAbort();
    throw new PreparedPlanReadError('unreadable');
  }
  try {
    checkAbort();
    const stat = await file.stat({ bigint: true });
    checkAbort();
    if (stat.dev !== before.dev || stat.ino !== before.ino)
      throw new PreparedPlanReadError('unsafe-path');
    if (!stat.isFile()) throw new PreparedPlanReadError('not-a-file');
    if (stat.size > BigInt(MAX_PLAN_BYTES)) throw new PreparedPlanReadError('too-large');
    const bytes = Buffer.alloc(MAX_PLAN_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const result = await file.read(bytes, length, bytes.length - length, length);
      checkAbort();
      if (result.bytesRead === 0) break;
      length += result.bytesRead;
    }
    await hooks?.afterRead?.();
    const after = await file.stat({ bigint: true });
    if (stat.size !== after.size || stat.mtimeNs !== after.mtimeNs || BigInt(length) !== after.size)
      throw new PreparedPlanReadError('unreadable');
    if (length > MAX_PLAN_BYTES) throw new PreparedPlanReadError('too-large');
    let value: unknown;
    try {
      value = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)),
      );
    } catch {
      throw new PreparedPlanReadError('invalid-plan');
    }
    if (
      typeof value === 'object' &&
      value !== null &&
      'projectId' in value &&
      typeof value.projectId === 'string' &&
      value.projectId !== projectId
    )
      throw new PreparedPlanReadError('wrong-project');
    const plan = validatePreparedTrackColorPlan(value, projectId);
    if (plan === undefined) throw new PreparedPlanReadError('invalid-plan');
    Object.freeze(plan.operation);
    Object.freeze(plan);
    return { plan, digest: createHash('sha256').update(JSON.stringify(plan)).digest('hex') };
  } catch (error) {
    checkAbort();
    if (error instanceof PreparedPlanReadError) throw error;
    throw new PreparedPlanReadError('unreadable');
  } finally {
    await file.close();
  }
}
