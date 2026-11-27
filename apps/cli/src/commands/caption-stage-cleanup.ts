import { lstatSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';

export interface StageIdentity {
  readonly device: bigint;
  readonly inode: bigint;
}

export function stageIdentityFromStats(
  stat: BigIntStats,
  kind: 'file' | 'directory',
): StageIdentity | undefined {
  if (stat.ino <= 0n || (kind === 'file' ? !stat.isFile() : !stat.isDirectory())) return undefined;
  return { device: stat.dev, inode: stat.ino };
}

export function captureStageIdentity(
  path: string,
  kind: 'file' | 'directory',
): StageIdentity | undefined {
  try {
    return stageIdentityFromStats(lstatSync(path, { bigint: true }), kind);
  } catch {
    return undefined;
  }
}

function matches(path: string, kind: 'file' | 'directory', expected: StageIdentity): boolean {
  const current = captureStageIdentity(path, kind);
  return current?.device === expected.device && current.inode === expected.inode;
}

/** Best-effort cleanup of one owned file and its empty owned directory, never recursively. */
export function cleanCaptionStage(
  stage: string,
  directory: StageIdentity | undefined,
  file: StageIdentity | undefined,
): void {
  if (directory === undefined || !matches(stage, 'directory', directory)) return;
  const pending = join(stage, 'captions');
  try {
    if (file !== undefined && matches(pending, 'file', file)) unlinkSync(pending);
    if (matches(stage, 'directory', directory)) rmdirSync(stage);
  } catch {
    // Preserve unknown or nonempty paths and never alter a published output.
  }
}
