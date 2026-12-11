import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readSavedProjectHead,
  readSavedProjectHeadFromDatabase,
  withProjectFolderOperation,
  materializeProjectFolderAsset,
  resolveNativeProjectOriginal,
  type NativeOriginalResolution,
} from '@joy-media/project-persistence/desktop';
import { NON_FILE_ASSET_KINDS } from '@joy-media/project-schema';
import type { CliFlags } from '../cli.js';
import { logStep } from '../utils/logger.js';
import { folderProfile, openSelectedFolder } from '../utils/project-folder-route.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  reportFailure,
  usageFailure,
} from '../utils/project-loader.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;

export async function inspectSavedAsset(args: readonly string[], flags: CliFlags): Promise<number> {
  try {
    const [id] = args;
    let projectId = flags.project;
    if (
      args.length !== 1 ||
      id === undefined ||
      !ID.test(id) ||
      (projectId === undefined && flags.projectFolder === undefined) ||
      (projectId !== undefined && !ID.test(projectId)) ||
      flags.apply ||
      flags.kind !== undefined ||
      flags.library !== undefined
    )
      throw usageFailure('Use assets inspect <asset-id> --project <catalog-id>.');

    const database = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
    const folder = await openSelectedFolder(
      folderProfile(flags.sqlitePath).catalogPath,
      projectId,
      flags.projectFolder,
      'read-only',
    );
    projectId = folder?.projectId ?? projectId;
    if (projectId === undefined) throw usageFailure('Choose a project ID or folder.');
    if (folder) {
      try {
        const result = await withProjectFolderOperation(folder, projectId, false, (db) =>
          readSavedProjectHeadFromDatabase(db, projectId),
        );
        if (!result.ok)
          throw new CommandFailure(
            'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
            result.message,
          );
        const head = result.value;
        if (!head)
          throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
        if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision) {
          const message =
            'The asset inspection revision changed. Open the current project and retry.';
          if (flags.json)
            emitJson({
              type: 'error',
              code: 'PROJECT_HEAD_STALE',
              currentRevision: head.revision,
              message,
            });
          else logStep('Project revision changed', head.revision);
          return 1;
        }
        if (!Object.hasOwn(head.bundle.visual.assets, id))
          throw new CommandFailure(
            'ASSET_NOT_FOUND',
            'No asset in this saved project matches that ID.',
          );
        const asset = head.bundle.visual.assets[id]!;
        let state: string = 'not-file-backed';
        if (!NON_FILE_ASSET_KINDS.has(asset.kind)) {
          const scratch = await mkdtemp(join(tmpdir(), 'joy-cli-folder-inspect-'));
          try {
            const materialized = await materializeProjectFolderAsset(
              folder,
              {
                id,
                kind: asset.kind,
                ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
                ...(asset.bytes === undefined ? {} : { bytes: asset.bytes }),
              },
              scratch,
            );
            if (materialized.ok) {
              try {
                state = 'verified';
              } finally {
                await materialized.value.dispose();
              }
            } else
              state =
                materialized.code === 'missing'
                  ? 'missing'
                  : materialized.code === 'changed'
                    ? 'changed'
                    : 'unavailable';
          } finally {
            await rm(scratch, { recursive: true, force: true });
          }
        }
        const output = {
          version: 1,
          kind: 'asset-inspection',
          projectId,
          baseRevision: head.revision,
          assetId: id,
          mediaKind: asset.kind,
          displayName: asset.displayName,
          state,
          sha256: asset.sha256,
          bytes: asset.bytes,
          descriptor: asset.descriptor,
        };
        if (flags.json) emitJson(output);
        else {
          logStep('Asset', output.displayName);
          logStep('Media', output.mediaKind);
          logStep('Local original', state);
          logStep('Saved revision', head.revision);
        }
        return 0;
      } finally {
        await folder.close();
      }
    }
    let head;
    try {
      head = readSavedProjectHead(database, projectId);
    } catch {
      throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be read.');
    }
    if (head === undefined)
      throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
    if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision) {
      const message = 'The asset inspection revision changed. Open the current project and retry.';
      if (flags.json)
        emitJson({
          type: 'error',
          code: 'PROJECT_HEAD_STALE',
          currentRevision: head.revision,
          message,
        });
      else logStep('Project revision changed', head.revision);
      return 1;
    }
    const assets = head.bundle.visual.assets;
    if (!Object.hasOwn(assets, id))
      throw new CommandFailure(
        'ASSET_NOT_FOUND',
        'No asset in this saved project matches that ID.',
      );
    const asset = assets[id]!;
    const resolution = NON_FILE_ASSET_KINDS.has(asset.kind)
      ? undefined
      : resolveNativeProjectOriginal(database, asset);
    const state =
      resolution === undefined
        ? 'not-file-backed'
        : await inspectOriginal(resolution, flags.machine?.signal);
    const result = {
      version: 1,
      kind: 'asset-inspection',
      projectId,
      baseRevision: head.revision,
      assetId: id,
      mediaKind: asset.kind,
      displayName: asset.displayName,
      state,
      sha256: resolution?.status === 'ready' ? resolution.sha256 : asset.sha256,
      bytes: resolution?.status === 'ready' ? resolution.bytes : asset.bytes,
      descriptor: asset.descriptor,
    };
    if (flags.json) emitJson(result);
    else {
      logStep('Asset', result.displayName);
      logStep('Media', result.mediaKind);
      logStep('Local original', state);
      logStep('Saved revision', head.revision);
    }
    return 0;
  } catch (error) {
    return reportFailure(error, flags.json, 'assets inspect');
  }
}

async function inspectOriginal(resolution: NativeOriginalResolution, signal?: AbortSignal) {
  if (resolution.status !== 'ready') return resolution.status;
  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of createReadStream(resolution.path, {
      highWaterMark: 1024 * 1024,
      ...(signal === undefined ? {} : { signal }),
    })) {
      const bytes = chunk as Buffer;
      size += bytes.length;
      if (size > resolution.bytes) return 'changed';
      hash.update(bytes);
    }
  } catch {
    signal?.throwIfAborted();
    return 'unavailable';
  }
  return size === resolution.bytes && hash.digest('hex') === resolution.sha256
    ? 'verified'
    : 'changed';
}
