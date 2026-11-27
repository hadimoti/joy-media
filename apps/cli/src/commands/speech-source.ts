import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  readSavedProjectHead,
  resolveNativeProjectOriginal,
} from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import { normalizeUniversalTimeline } from '@joy-media/project-schema';
import { assertSpeechSourceUnchanged } from './speech-files.js';

export class SpeechSourceError extends Error {
  constructor(
    readonly code: 'SOURCE_UNAVAILABLE' | 'SOURCE_CHANGED' | 'STALE_REVISION',
    message: string,
    readonly currentRevision?: string,
  ) {
    super(message);
    this.name = 'SpeechSourceError';
  }
}

export interface SpeechSourceBinding {
  readonly projectId: string;
  readonly baseRevision: string;
  readonly assetId: string;
  readonly source: { readonly path: string; readonly sha256: string; readonly bytes: number };
  /** The same source, eligibility and saved revision must still hold at publication. */
  revalidate(): void;
}

function unavailable(): never {
  throw new SpeechSourceError(
    'SOURCE_UNAVAILABLE',
    'Choose an available, registered project original; place reference audio on the root timeline or explicitly select a library reference.',
  );
}

function hasRootAudioPlacement(bundle: ProjectDocumentBundle, assetId: string): boolean {
  if (bundle.visual.universalTimeline !== undefined) {
    const normalized = normalizeUniversalTimeline(bundle.visual);
    return (
      normalized.diagnostics.length === 0 &&
      normalized.items.some(
        (item) =>
          item.compositionId === bundle.visual.rootCompositionId &&
          item.elementKind === 'audio' &&
          item.source.kind === 'asset' &&
          item.source.id === assetId,
      )
    );
  }
  const root = bundle.timeline.compositions[bundle.timeline.rootCompositionId];
  return (
    root?.tracks.some(
      (track) =>
        track.family === 'audio' &&
        track.clips.some((clip) => clip.kind === 'video' && clip.assetId === assetId),
    ) === true
  );
}

function assertPublicRegistration(
  databasePath: string,
  assetId: string,
  source: SpeechSourceBinding['source'],
  kind: 'audio' | 'video',
): void {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(databasePath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000');
    const columns = db.prepare('PRAGMA table_info(local_assets)').all();
    const hasInternal = columns.some((column) => column.name === 'internal');
    // Both native migrations add this field with historical DEFAULT 0.
    // Inspecting a legacy catalog never runs a writable migration.
    const row = db
      .prepare(
        'SELECT kind, sha256, bytes, stored_path, ' +
          (hasInternal ? 'internal' : '0 AS internal') +
          ' FROM local_assets WHERE asset_id = ?',
      )
      .get(assetId);
    if (
      row === undefined ||
      row.internal !== 0 ||
      row.kind !== kind ||
      row.sha256 !== source.sha256 ||
      row.bytes !== source.bytes ||
      typeof row.stored_path !== 'string' ||
      resolve(row.stored_path) !== resolve(source.path)
    )
      unavailable();
  } catch (error) {
    if (error instanceof SpeechSourceError) throw error;
    unavailable();
  } finally {
    db?.close();
  }
}

/** Bind an inference input to a saved project without provisioning or editing the catalog. */
export function bindSpeechSource(
  databasePath: string,
  projectId: string,
  assetId: string,
  reference: boolean,
  expectedRevision?: string,
  options: { readonly allowUnplacedReference?: boolean } = {},
): SpeechSourceBinding {
  let head;
  try {
    head = readSavedProjectHead(databasePath, projectId);
  } catch {
    unavailable();
  }
  if (head === undefined) unavailable();
  if (expectedRevision !== undefined && head.revision !== expectedRevision) {
    throw new SpeechSourceError(
      'STALE_REVISION',
      'The saved project changed. Inspect its current revision before retrying speech.',
      head.revision,
    );
  }
  if (!Object.hasOwn(head.bundle.visual.assets, assetId)) unavailable();
  const asset = head.bundle.visual.assets[assetId]!;
  if (reference ? asset.kind !== 'audio' : asset.kind !== 'audio' && asset.kind !== 'video')
    unavailable();
  if (
    reference &&
    options.allowUnplacedReference !== true &&
    !hasRootAudioPlacement(head.bundle, assetId)
  )
    unavailable();
  const source = resolveNativeProjectOriginal(databasePath, asset);
  if (source.status !== 'ready') unavailable();
  assertPublicRegistration(databasePath, assetId, source, asset.kind as 'audio' | 'video');
  const baseRevision = head.revision;
  return {
    projectId,
    baseRevision,
    assetId,
    source: { path: source.path, sha256: source.sha256, bytes: source.bytes },
    revalidate() {
      const latest = bindSpeechSource(
        databasePath,
        projectId,
        assetId,
        reference,
        baseRevision,
        options,
      );
      if (
        latest.source.sha256 !== source.sha256 ||
        latest.source.bytes !== source.bytes ||
        latest.source.path !== source.path
      ) {
        throw new SpeechSourceError('SOURCE_CHANGED', 'The registered speech source changed.');
      }
      assertSpeechSourceUnchanged(source);
    },
  };
}
