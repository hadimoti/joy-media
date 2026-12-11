import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import {
  applyTransaction,
  repointClipsTransaction,
  repointVisualDocument,
  repointableUseLabels,
  unsupportedUseLabels,
} from '@joy-media/commands';
import { isUnresolvedImportAssetId } from '@joy-media/project-schema';
import { assertVisualObjectOwnerLocks } from '@joy-media/property-system';
import {
  resolveNativeProjectOriginal,
  type ProjectHead,
} from '@joy-media/project-persistence/desktop';
import { CommandFailure } from '../utils/project-loader.js';

export interface MediaReplaceAssetOperation {
  readonly kind: 'media.replaceAsset';
  readonly fromAssetId: string;
  readonly toAssetId: string;
  readonly replacementSha256: string;
  readonly replacementBytes: number;
  readonly repointedCount: number;
  readonly retainedCount: number;
  readonly retainedScopes: readonly string[];
}

const SCOPES = ['asset-record', 'provenance', 'lut', 'artifact', 'artifact-version', 'graph'];
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const SHA = /^[a-f0-9]{64}$/u;
function fail(code: string, message: string): never {
  throw new CommandFailure(code, message);
}

export function readMediaReplacementOperation(
  value: Record<string, unknown>,
): MediaReplaceAssetOperation | undefined {
  if (
    Object.keys(value).length !== 8 ||
    value.kind !== 'media.replaceAsset' ||
    typeof value.fromAssetId !== 'string' ||
    !ID.test(value.fromAssetId) ||
    typeof value.toAssetId !== 'string' ||
    !ID.test(value.toAssetId) ||
    typeof value.replacementSha256 !== 'string' ||
    !SHA.test(value.replacementSha256) ||
    typeof value.replacementBytes !== 'number' ||
    !Number.isSafeInteger(value.replacementBytes) ||
    value.replacementBytes < 1 ||
    typeof value.repointedCount !== 'number' ||
    !Number.isSafeInteger(value.repointedCount) ||
    value.repointedCount < 1 ||
    typeof value.retainedCount !== 'number' ||
    !Number.isSafeInteger(value.retainedCount) ||
    value.retainedCount < 0 ||
    !Array.isArray(value.retainedScopes) ||
    value.retainedScopes.some((scope) => typeof scope !== 'string' || !SCOPES.includes(scope)) ||
    new Set(value.retainedScopes).size !== value.retainedScopes.length
  )
    return undefined;
  return {
    kind: value.kind,
    fromAssetId: value.fromAssetId,
    toAssetId: value.toAssetId,
    replacementSha256: value.replacementSha256,
    replacementBytes: value.replacementBytes,
    repointedCount: value.repointedCount,
    retainedCount: value.retainedCount,
    retainedScopes: value.retainedScopes as string[],
  };
}

/** A document-only substitution; Undo restores references and keeps the separately imported bytes. */
export function prepareMediaReplacement(
  head: ProjectHead,
  fromAssetId: string,
  toAssetId: string,
): MediaReplaceAssetOperation {
  const { timeline, visual, artifacts, graph } = head.bundle;
  if (!ID.test(fromAssetId) || !ID.test(toAssetId) || fromAssetId === toAssetId)
    fail('EDIT_REPLACEMENT_TARGET_INVALID', 'Choose distinct source and replacement asset IDs.');
  if (fromAssetId.startsWith('joy.text:'))
    fail(
      'EDIT_REPLACEMENT_INTRINSIC_TEXT',
      'Built-in text presentations cannot be replaced as media.',
    );
  const replacement = visual.assets[toAssetId];
  if (
    replacement === undefined ||
    !['image', 'audio', 'video'].includes(replacement.kind) ||
    replacement.sha256 === undefined ||
    !SHA.test(replacement.sha256) ||
    replacement.bytes === undefined ||
    !Number.isSafeInteger(replacement.bytes) ||
    replacement.bytes < 1 ||
    replacement.originalIdentity?.state === 'unresolved-import' ||
    isUnresolvedImportAssetId(toAssetId)
  )
    fail(
      'EDIT_REPLACEMENT_UNVERIFIED',
      'Import a verified local replacement into this project first.',
    );
  const original = visual.assets[fromAssetId];
  if (original !== undefined && original.kind !== replacement.kind)
    fail('EDIT_REPLACEMENT_KIND_CONFLICT', 'The replacement must have the original media kind.');
  const repointed = repointableUseLabels(timeline, visual, fromAssetId);
  const retained = [
    ...(original === undefined ? [] : [`asset-record:${fromAssetId}`]),
    ...(original?.generationProvenance === undefined ? [] : [`provenance:${fromAssetId}`]),
    ...unsupportedUseLabels(fromAssetId, visual, artifacts, graph),
  ];
  if (repointed.length === 0)
    fail(
      'EDIT_REPLACEMENT_UNSUPPORTED_ONLY',
      'No supported media use can be replaced. LUT, graph and artifact references stay unchanged.',
    );

  const ownerTrackLocked = (compositionId: string, trackId: string): boolean =>
    [timeline.compositions[compositionId], visual.compositions[compositionId]].some((composition) =>
      composition?.tracks.some((track) => track.id === trackId && track.locked === true),
    ) ||
    (visual.timelineTrackDeck?.rows ?? []).some(
      (row) =>
        row.compositionId === compositionId && row.trackId === trackId && row.locked === true,
    );
  // Inspect every composition, including disabled or currently unreachable ones.
  const audioIds = new Set(
    Object.entries(visual.audio?.clips ?? {})
      .filter(([, config]) => config.sourceAssetId === fromAssetId)
      .map(([id]) => id),
  );
  for (const composition of [
    ...Object.values(timeline.compositions),
    ...Object.values(visual.compositions),
  ])
    for (const track of composition.tracks) {
      const affected = track.clips.some(
        (clip) => (clip.kind === 'video' && clip.assetId === fromAssetId) || audioIds.has(clip.id),
      );
      if (!affected) continue;
      if (ownerTrackLocked(composition.id, track.id))
        fail('EDIT_TRACK_LOCKED', 'Unlock every affected track before replacing this media.');
    }
  for (const object of Object.values(visual.visualObjects ?? {})) {
    if (object.assetId !== fromAssetId) continue;
    if (object.kind === 'image' && replacement.kind !== 'image')
      fail('EDIT_REPLACEMENT_KIND_CONFLICT', 'An image object requires an image replacement.');
    try {
      assertVisualObjectOwnerLocks({ timeline, visual }, object.id);
    } catch {
      fail('EDIT_TRACK_LOCKED', 'Unlock every affected object owner before replacing this media.');
    }
  }
  if (audioIds.size > 0 && replacement.kind === 'image')
    fail('EDIT_REPLACEMENT_KIND_CONFLICT', 'An audio source requires audio or video.');
  for (const item of visual.universalTimeline?.items ?? []) {
    if (item.source.kind !== 'asset' || item.source.id !== fromAssetId) continue;
    if (
      (item.elementKind === 'image' && replacement.kind !== 'image') ||
      (item.elementKind === 'audio' && replacement.kind === 'image')
    )
      fail(
        'EDIT_REPLACEMENT_KIND_CONFLICT',
        'The replacement does not match a timeline media use.',
      );
    if (ownerTrackLocked(item.compositionId, item.trackId))
      fail(
        'EDIT_TRACK_LOCKED',
        'Unlock every affected timeline owner before replacing this media.',
      );
  }
  return {
    kind: 'media.replaceAsset',
    fromAssetId,
    toAssetId,
    replacementSha256: replacement.sha256,
    replacementBytes: replacement.bytes,
    repointedCount: repointed.length,
    retainedCount: retained.length,
    retainedScopes: SCOPES.filter((scope) =>
      retained.some((label) => label.startsWith(scope + ':')),
    ),
  };
}

export function compileMediaReplacement(
  head: ProjectHead,
  operation: MediaReplaceAssetOperation,
): ProjectHead['bundle'] {
  const current = prepareMediaReplacement(head, operation.fromAssetId, operation.toAssetId);
  if (JSON.stringify(current) !== JSON.stringify(operation))
    fail(
      'EDIT_REPLACEMENT_CHANGED',
      'The replacement or its reviewed scope changed. Prepare again.',
    );
  const transaction = repointClipsTransaction(
    head.bundle.timeline,
    operation.fromAssetId,
    operation.toAssetId,
    'Use different media',
  );
  return {
    ...head.bundle,
    timeline:
      transaction.commands.length === 0
        ? head.bundle.timeline
        : applyTransaction(head.bundle.timeline, transaction).project,
    visual: repointVisualDocument(head.bundle.visual, operation.fromAssetId, operation.toAssetId),
  };
}

/** Verify the native original on prepare and before a new commit; receipt replay stays read-only. */
export function verifyMediaReplacementOriginal(
  database: string,
  head: ProjectHead,
  operation: MediaReplaceAssetOperation,
  verifiedSource?: {
    readonly status: 'ready';
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  },
): void {
  const asset = head.bundle.visual.assets[operation.toAssetId];
  if (asset === undefined)
    fail('EDIT_REPLACEMENT_UNVERIFIED', 'The replacement is no longer attached to this project.');
  const resolved = verifiedSource ?? resolveNativeProjectOriginal(database, asset);
  if (resolved.status === 'changed')
    fail(
      'EDIT_REPLACEMENT_ORIGINAL_CHANGED',
      'The replacement original changed. Inspect it and prepare again.',
    );
  if (resolved.status !== 'ready')
    fail(
      'EDIT_REPLACEMENT_ORIGINAL_UNAVAILABLE',
      'The replacement original is unavailable. Restore or import it first.',
    );
  let descriptor: number | undefined;
  try {
    descriptor = openSync(resolved.path, constants.O_RDONLY | constants.O_NONBLOCK);
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size !== operation.replacementBytes)
      fail(
        'EDIT_REPLACEMENT_ORIGINAL_CHANGED',
        'The replacement original changed. Inspect it and prepare again.',
      );
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let total = 0;
    while (total <= operation.replacementBytes) {
      const read = readSync(
        descriptor,
        buffer,
        0,
        Math.min(buffer.length, operation.replacementBytes + 1 - total),
        null,
      );
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
      total += read;
    }
    const after = fstatSync(descriptor);
    if (
      total !== operation.replacementBytes ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      hash.digest('hex') !== operation.replacementSha256
    )
      fail(
        'EDIT_REPLACEMENT_ORIGINAL_CHANGED',
        'The replacement original changed. Inspect it and prepare again.',
      );
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    fail(
      'EDIT_REPLACEMENT_ORIGINAL_UNAVAILABLE',
      'The replacement original could not be verified.',
    );
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}
