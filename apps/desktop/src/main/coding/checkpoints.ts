/**
 * Pre-write file checkpointing, pure-TS unified diff generation, and conflict-checked
 * selective restore for JoyCode workspace coding actions.
 *
 * Checkpointing model adapted from Hermes Agent `agent/checkpoints/manager.py`
 * (NousResearch/hermes-agent, MIT License, rev d02acbd7034a7ee0ef091ba471968e53535ae990; see THIRD_PARTY_NOTICES.md).
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { resolvePathInsideWorkspace } from './workspace-boundary.js';

export interface CheckpointedFileEntry {
  readonly relativePath: string;
  readonly existedBefore: boolean;
  readonly beforeHash?: string | undefined;
  readonly beforeContent?: string | undefined;
  afterHash?: string | undefined;
  afterContent?: string | undefined;
  diff?: string | undefined;
}

export interface WorkspaceCheckpoint {
  readonly checkpointId: string;
  readonly workspaceRoot: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly files: CheckpointedFileEntry[];
  restored: boolean;
}

export interface CheckpointRestorePreview {
  readonly checkpointId: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly files: readonly {
    readonly relativePath: string;
    readonly action: 'restore' | 'delete-created';
    readonly conflict: boolean;
    readonly conflictReason?: string | undefined;
  }[];
  readonly hasConflicts: boolean;
  readonly diffPreview: string;
}

export type CheckpointRestoreResult =
  | {
      readonly ok: true;
      readonly checkpointId: string;
      readonly restoredFiles: readonly string[];
      readonly deletedFiles: readonly string[];
      readonly summary: string;
    }
  | {
      readonly ok: false;
      readonly code: 'NOT_FOUND' | 'ALREADY_RESTORED' | 'CONFLICT' | 'FAILED';
      readonly message: string;
      readonly conflictingFiles?: readonly string[] | undefined;
    };

export function sha256Text(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Generates a compact unified diff between `before` and `after` strings (works with or without git).
 */
export function computeUnifiedDiff(
  relativePath: string,
  before: string | undefined,
  after: string | undefined,
  contextLines = 3,
): string {
  const oldLines = before === undefined ? [] : before.replace(/\r\n/g, '\n').split('\n');
  const newLines = after === undefined ? [] : after.replace(/\r\n/g, '\n').split('\n');

  if (before === after) return '';

  // Find minimal differing span (prefix/suffix trim) for concise, readable hunks.
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldStart = Math.max(0, prefix - contextLines);
  const oldEnd = Math.min(oldLines.length, oldLines.length - suffix + contextLines);
  const newStart = Math.max(0, prefix - contextLines);
  const newEnd = Math.min(newLines.length, newLines.length - suffix + contextLines);

  const oldChangedEnd = oldLines.length - suffix;
  const newChangedEnd = newLines.length - suffix;

  const headerOld = before === undefined ? '/dev/null' : `a/${relativePath}`;
  const headerNew = after === undefined ? '/dev/null' : `b/${relativePath}`;
  const out: string[] = [
    `--- ${headerOld}`,
    `+++ ${headerNew}`,
    `@@ -${oldStart + 1},${Math.max(0, oldEnd - oldStart)} +${newStart + 1},${Math.max(0, newEnd - newStart)} @@`,
  ];

  for (let i = oldStart; i < prefix; i++) {
    out.push(` ${oldLines[i] ?? ''}`);
  }
  for (let i = prefix; i < oldChangedEnd; i++) {
    out.push(`-${oldLines[i] ?? ''}`);
  }
  for (let i = prefix; i < newChangedEnd; i++) {
    out.push(`+${newLines[i] ?? ''}`);
  }
  for (let i = oldChangedEnd; i < oldEnd; i++) {
    out.push(` ${oldLines[i] ?? ''}`);
  }

  return out.join('\n');
}

export class WorkspaceCheckpointManager {
  private readonly checkpoints: WorkspaceCheckpoint[] = [];
  private readonly maxCheckpoints: number;

  constructor(maxCheckpoints = 30) {
    this.maxCheckpoints = maxCheckpoints;
  }

  /**
   * Snapshots original disk contents BEFORE applying any mutation to `relativePaths`.
   */
  beginCheckpoint(
    workspaceRoot: string,
    relativePaths: readonly string[],
    summary: string,
  ): WorkspaceCheckpoint {
    const uniquePaths = Array.from(new Set(relativePaths));
    const files: CheckpointedFileEntry[] = [];

    for (const rel of uniquePaths) {
      const resolved = resolvePathInsideWorkspace(workspaceRoot, rel, { allowMissing: true });
      if (!resolved.ok) {
        throw new Error(resolved.message);
      }
      if (existsSync(resolved.absolutePath)) {
        const content = readFileSync(resolved.absolutePath, 'utf8');
        files.push({
          relativePath: resolved.relativePath,
          existedBefore: true,
          beforeHash: sha256Text(content),
          beforeContent: content,
        });
      } else {
        files.push({
          relativePath: resolved.relativePath,
          existedBefore: false,
        });
      }
    }

    const checkpoint: WorkspaceCheckpoint = {
      checkpointId: `chk_${randomBytes(6).toString('hex')}`,
      workspaceRoot,
      summary,
      createdAt: new Date().toISOString(),
      files,
      restored: false,
    };
    this.checkpoints.push(checkpoint);
    while (this.checkpoints.length > this.maxCheckpoints) {
      this.checkpoints.shift();
    }
    return checkpoint;
  }

  /**
   * Records post-write hashes & unified diffs after the mutation succeeds.
   */
  finalizeCheckpoint(checkpointId: string): string {
    const checkpoint = this.checkpoints.find((c) => c.checkpointId === checkpointId);
    if (!checkpoint) return '';
    const diffs: string[] = [];
    for (const entry of checkpoint.files) {
      const resolved = resolvePathInsideWorkspace(checkpoint.workspaceRoot, entry.relativePath, {
        allowMissing: true,
      });
      if (!resolved.ok) continue;
      if (existsSync(resolved.absolutePath)) {
        const afterContent = readFileSync(resolved.absolutePath, 'utf8');
        entry.afterContent = afterContent;
        entry.afterHash = sha256Text(afterContent);
        entry.diff = computeUnifiedDiff(entry.relativePath, entry.beforeContent, afterContent);
      } else {
        entry.afterContent = undefined;
        entry.afterHash = undefined;
        entry.diff = computeUnifiedDiff(entry.relativePath, entry.beforeContent, undefined);
      }
      if (entry.diff && entry.diff.length > 0) {
        diffs.push(entry.diff);
      }
    }
    return diffs.join('\n\n');
  }

  /** Drops an uncommitted checkpoint (e.g. if write failed before modifying disk). */
  discardCheckpoint(checkpointId: string): void {
    const idx = this.checkpoints.findIndex((c) => c.checkpointId === checkpointId);
    if (idx !== -1) this.checkpoints.splice(idx, 1);
  }

  listCheckpoints(workspaceRoot?: string): readonly WorkspaceCheckpoint[] {
    return this.checkpoints.filter(
      (c) => !c.restored && (workspaceRoot === undefined || c.workspaceRoot === workspaceRoot),
    );
  }

  getLatestCheckpoint(workspaceRoot?: string): WorkspaceCheckpoint | undefined {
    const active = this.listCheckpoints(workspaceRoot);
    return active.length > 0 ? active[active.length - 1] : undefined;
  }

  getCheckpoint(checkpointId: string): WorkspaceCheckpoint | undefined {
    return this.checkpoints.find((c) => c.checkpointId === checkpointId);
  }

  /** Builds combined unified diff across all active checkpoints for a workspace (even without git). */
  buildCombinedDiff(workspaceRoot: string): string {
    const active = this.listCheckpoints(workspaceRoot);
    if (active.length === 0) return '';
    // Map each touched file from its earliest pre-write content to its current live disk content.
    const earliest = new Map<string, CheckpointedFileEntry>();
    for (const chk of active) {
      for (const file of chk.files) {
        if (!earliest.has(file.relativePath)) {
          earliest.set(file.relativePath, file);
        }
      }
    }
    const diffs: string[] = [];
    for (const [rel, first] of earliest) {
      const resolved = resolvePathInsideWorkspace(workspaceRoot, rel, { allowMissing: true });
      if (!resolved.ok) continue;
      const current = existsSync(resolved.absolutePath)
        ? readFileSync(resolved.absolutePath, 'utf8')
        : undefined;
      const diff = computeUnifiedDiff(rel, first.beforeContent, current);
      if (diff.length > 0) diffs.push(diff);
    }
    return diffs.join('\n\n');
  }

  /**
   * Previews exactly which files a selective restore would revert and detects external edits
   * (conflicts) so we NEVER reset someone else's work.
   */
  previewRestore(checkpointId: string): CheckpointRestorePreview | undefined {
    const checkpoint = this.getCheckpoint(checkpointId);
    if (!checkpoint || checkpoint.restored) return undefined;

    const previewFiles: Array<{
      readonly relativePath: string;
      readonly action: 'restore' | 'delete-created';
      readonly conflict: boolean;
      readonly conflictReason?: string | undefined;
    }> = [];
    const reverseDiffs: string[] = [];

    for (const entry of checkpoint.files) {
      const resolved = resolvePathInsideWorkspace(checkpoint.workspaceRoot, entry.relativePath, {
        allowMissing: true,
      });
      if (!resolved.ok) {
        previewFiles.push({
          relativePath: entry.relativePath,
          action: entry.existedBefore ? 'restore' : 'delete-created',
          conflict: true,
          conflictReason: resolved.message,
        });
        continue;
      }

      const existsNow = existsSync(resolved.absolutePath);
      const currentContent = existsNow ? readFileSync(resolved.absolutePath, 'utf8') : undefined;
      const currentHash = currentContent !== undefined ? sha256Text(currentContent) : undefined;

      let conflict = false;
      let conflictReason: string | undefined;
      if (entry.afterHash !== undefined && currentHash !== entry.afterHash) {
        conflict = true;
        conflictReason = existsNow
          ? 'File was modified after this checkpoint.'
          : 'File was deleted after this checkpoint.';
      } else if (entry.afterHash === undefined && existsNow) {
        conflict = true;
        conflictReason = 'File was recreated after this checkpoint.';
      }

      previewFiles.push({
        relativePath: entry.relativePath,
        action: entry.existedBefore ? 'restore' : 'delete-created',
        conflict,
        ...(conflictReason !== undefined ? { conflictReason } : {}),
      });

      const revDiff = computeUnifiedDiff(entry.relativePath, currentContent, entry.beforeContent);
      if (revDiff.length > 0) reverseDiffs.push(revDiff);
    }

    return {
      checkpointId: checkpoint.checkpointId,
      summary: checkpoint.summary,
      createdAt: checkpoint.createdAt,
      files: previewFiles,
      hasConflicts: previewFiles.some((f) => f.conflict),
      diffPreview: reverseDiffs.join('\n\n'),
    };
  }

  /**
   * Selectively restores ONLY the files recorded in `checkpointId`, refusing if external
   * modifications are detected unless explicitly overridden.
   */
  restoreCheckpoint(
    checkpointId: string,
    options: { readonly allowConflicts?: boolean } = {},
  ): CheckpointRestoreResult {
    const checkpoint = this.getCheckpoint(checkpointId);
    if (!checkpoint) {
      return { ok: false, code: 'NOT_FOUND', message: 'Checkpoint not found.' };
    }
    if (checkpoint.restored) {
      return { ok: false, code: 'ALREADY_RESTORED', message: 'Checkpoint was already restored.' };
    }

    const preview = this.previewRestore(checkpointId);
    if (!preview) {
      return { ok: false, code: 'NOT_FOUND', message: 'Checkpoint not available.' };
    }
    if (preview.hasConflicts && options.allowConflicts !== true) {
      const conflictingFiles = preview.files.filter((f) => f.conflict).map((f) => f.relativePath);
      return {
        ok: false,
        code: 'CONFLICT',
        message: `Refused to overwrite files modified since checkpoint: ${conflictingFiles.join(', ')}.`,
        conflictingFiles,
      };
    }

    const restoredFiles: string[] = [];
    const deletedFiles: string[] = [];
    try {
      for (const entry of checkpoint.files) {
        const resolved = resolvePathInsideWorkspace(checkpoint.workspaceRoot, entry.relativePath, {
          allowMissing: true,
        });
        if (!resolved.ok) {
          return { ok: false, code: 'FAILED', message: resolved.message };
        }
        if (entry.existedBefore && entry.beforeContent !== undefined) {
          mkdirSync(dirname(resolved.absolutePath), { recursive: true });
          writeFileSync(resolved.absolutePath, entry.beforeContent, 'utf8');
          restoredFiles.push(entry.relativePath);
        } else if (!entry.existedBefore && existsSync(resolved.absolutePath)) {
          unlinkSync(resolved.absolutePath);
          deletedFiles.push(entry.relativePath);
        }
      }
      checkpoint.restored = true;
      return {
        ok: true,
        checkpointId: checkpoint.checkpointId,
        restoredFiles,
        deletedFiles,
        summary: checkpoint.summary,
      };
    } catch (error) {
      return {
        ok: false,
        code: 'FAILED',
        message: error instanceof Error ? error.message : 'Failed to restore checkpoint.',
      };
    }
  }
}
