import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { MaterializedFolderAsset } from '@joy-media/project-persistence/desktop';

export const FOLDER_PREVIEW_TOKEN = /^[a-f0-9]{48}$/u;
export const FOLDER_PREVIEW_MAX_STREAMS = 8;
export interface FolderPreviewIdentity {
  readonly sha256: string;
  readonly bytes: number;
  readonly mimeType: string;
}
interface Snapshot extends FolderPreviewIdentity {
  readonly token: string;
  readonly projectId: string;
  readonly assetId: string;
  readonly assetKind: string;
  readonly verifiedDraft: boolean;
  readonly directory: string;
  readonly path: string;
  released: boolean;
}

/** Detached private preview copies. The existing materializer's lease is not
 * retained across playback, so a normal editor save can acquire its write session.
 * Only the worker supplies source paths; renderer requests carry opaque tokens. */
export class FolderPreviewSnapshots {
  private readonly snapshots = new Map<string, Snapshot>();
  private preparing = 0;

  async prepare(
    projectId: string,
    assetId: string,
    identity: FolderPreviewIdentity,
    materialized: MaterializedFolderAsset,
    scratchRoot: string,
    signal?: AbortSignal,
    verifiedDraft = false,
  ): Promise<string | undefined> {
    if (signal?.aborted || this.snapshots.size + this.preparing >= FOLDER_PREVIEW_MAX_STREAMS)
      return undefined;
    if (
      materialized.asset.id !== assetId ||
      materialized.asset.sha256 !== identity.sha256 ||
      materialized.asset.bytes !== identity.bytes
    )
      return undefined;
    this.preparing++;
    let entry: Snapshot | undefined;
    let success = false;
    try {
      const token = randomBytes(24).toString('hex');
      const directory = await mkdtemp(join(scratchRoot, 'joy-folder-preview-'));
      entry = {
        token,
        projectId,
        assetId,
        assetKind: materialized.asset.kind,
        verifiedDraft,
        directory,
        path: join(directory, 'original.bin'),
        ...identity,
        released: true,
      };
      // Copy only the already verified service-owned materialization, not the project folder.
      await pipeline(
        createReadStream(materialized.path, { highWaterMark: 1024 * 1024 }),
        createWriteStream(entry.path, { flags: 'wx', mode: 0o600 }),
        signal === undefined ? {} : { signal },
      );
      signal?.throwIfAborted();
      let bytes = 0;
      const hash = createHash('sha256');
      for await (const data of createReadStream(entry.path, {
        highWaterMark: 1024 * 1024,
        ...(signal === undefined ? {} : { signal }),
      })) {
        const chunk = data as Buffer;
        bytes += chunk.length;
        if (bytes > identity.bytes) return undefined;
        hash.update(chunk);
      }
      if (bytes !== identity.bytes || hash.digest('hex') !== identity.sha256) return undefined;
      signal?.throwIfAborted();
      entry.released = false;
      this.snapshots.set(token, entry);
      success = true;
      return token;
    } catch {
      return undefined;
    } finally {
      this.preparing--;
      if (!success && entry !== undefined) {
        try {
          await rm(entry.directory, { recursive: true, force: true });
        } catch {
          this.snapshots.set(entry.token, entry);
        }
      }
    }
  }

  lookup(projectId: string, token: string): Readonly<Snapshot> | undefined {
    const entry = this.snapshots.get(token);
    return entry?.projectId === projectId && !entry.released ? entry : undefined;
  }

  async release(projectId: string, token: string): Promise<boolean> {
    const entry = this.snapshots.get(token);
    if (entry === undefined) return true;
    if (entry.projectId !== projectId) return false;
    entry.released = true;
    try {
      await rm(entry.directory, { recursive: true, force: true });
      this.snapshots.delete(token);
      return true;
    } catch {
      return false;
    }
  }

  async releaseProject(projectId: string): Promise<boolean> {
    let ok = true;
    for (const entry of [...this.snapshots.values()]) {
      if (entry.projectId === projectId && !(await this.release(projectId, entry.token)))
        ok = false;
    }
    return ok;
  }

  async releaseAll(): Promise<boolean> {
    let ok = true;
    for (const entry of [...this.snapshots.values()]) {
      if (!(await this.release(entry.projectId, entry.token))) ok = false;
    }
    return ok;
  }
}
