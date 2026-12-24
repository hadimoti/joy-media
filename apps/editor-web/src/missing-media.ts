import {
  NON_FILE_ASSET_KINDS,
  type AssetRecordV1,
  type Clip,
  type SpikeProject,
} from '@joy-media/project-schema';
import { isSyntheticScene3dAssetRecord } from './export-media-readiness.js';
import { sha256OfBlob } from './blob-sha256.js';
import { isCacheReadable, recordedIntegrity, type RelinkCache } from './media-relink.js';
import {
  integrityClaims,
  isUnresolvedImportedOriginal,
  provenByClaims,
  shippedSampleFor,
  type IntegrityClaim,
} from './media-identity.js';
import {
  folderReplacementLimit,
  supportsFolderReplacement,
  supportsFolderStreamImport,
  type FolderProbe,
} from './folder-media-preview.js';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';

/**
 * Why a listed asset cannot be shown. Absent: no original in this profile's cache.
 * `unverified`: a cached file exists, but the record has no checksum and size to prove it is this
 * asset's original, or the file does not match them; the file is kept, never trusted or removed.
 * `undeclared`: a clip uses the id but the project declares no record for it, so nothing names its bytes.
 * `copying`: the sample media copy has not finished yet; the entry may clear when it does.
 */
export type MissingMediaState = 'unverified' | 'undeclared' | 'copying';

/** A project asset whose original this browser profile cannot show. */
export interface MissingMediaEntry {
  readonly assetId: string;
  readonly record: AssetRecordV1;
  readonly state?: MissingMediaState;
  /**
   * `catalog-unchecked`: the media catalog did not answer within the list's wait, so whether it
   * agrees with the record is unknown; the entry is listed as unverified rather than hidden.
   */
  readonly reason?: 'catalog-unchecked' | 'unresolved-import' | 'folder-unavailable';
  /** A folder-owned row must not offer legacy cache-only recovery. */
  readonly folderRecoveryUnavailable?: true;
  /** Exact restoration was offered for this verified saved revision, not for replacement bytes. */
  readonly folderExactRestoreRevision?: string;
  /** Every place that uses the id and that recovery re-points (see asset-uses). */
  readonly uses?: readonly string[];
  /** Uses that cannot show an asset of the record's kind; recovery is refused while any exist. */
  readonly kindConflicts?: readonly string[];
  /** Uses recovery deliberately leaves naming the original (provenance, LUT, artifact, graph). */
  readonly unsupportedUses?: readonly string[];
  /**
   * What the row was listed with (project, record or its absence, uses). Recovery refuses a row
   * whose signature no longer matches the project (see MissingMediaHost.isEntryCurrent).
   */
  readonly signature?: string;
}

/** A candidate file matched to a missing asset by SHA-256 and byte length. */
export interface MediaFileMatch {
  readonly assetId: string;
  /** The current missing entry that supplied the integrity record for this match. */
  readonly entry: MissingMediaEntry;
  readonly file: Blob;
  readonly fileName: string;
}

export interface BatchMatchResult {
  readonly matches: readonly MediaFileMatch[];
  /** Files whose hash and size match no missing asset. */
  readonly unmatchedFileNames: readonly string[];
  /** Missing assets that no chosen file matched. */
  readonly unresolvedAssetIds: readonly string[];
}

/** Folder-owned recovery never uses legacy cache-only actions. */
export function requiresFolderRecovery(entry: MissingMediaEntry): boolean {
  return entry.folderRecoveryUnavailable === true || entry.reason === 'folder-unavailable';
}
export function canExactRelink(entry: MissingMediaEntry): boolean {
  return !requiresFolderRecovery(entry) || entry.folderExactRestoreRevision !== undefined;
}

/**
 * True when a folder-backed desktop project supports streaming a new owned asset
 * into the project folder to replace an unavailable/missing original (`BUG-P11-JC-19`).
 */
export function canFolderStreamReplace(entry: MissingMediaEntry): boolean {
  return (
    requiresFolderRecovery(entry) &&
    entry.reason === 'folder-unavailable' &&
    entry.folderExactRestoreRevision === undefined &&
    supportsFolderStreamImport()
  );
}

/** Only a verified missing saved revision or desktop folder-stream import permits a folder replacement. */
export function canDifferentFile(entry: MissingMediaEntry): boolean {
  return (
    !requiresFolderRecovery(entry) ||
    (entry.folderExactRestoreRevision !== undefined &&
      supportsFolderReplacement() &&
      typeof entry.record.bytes === 'number' &&
      entry.record.bytes <= folderReplacementLimit()) ||
    canFolderStreamReplace(entry)
  );
}

/**
 * Asset kinds that are not files, so they can never be missing media (T-R01). A text,
 * caption, motion, effect, filter, adjustment layer, overlay or HTML scene is recorded as
 * an `other` asset with no original; a LUT is a grade, not a media original.
 */
export { NON_FILE_ASSET_KINDS };

/**
 * Derives the project's missing media from its asset records and the local
 * original cache. The control-plane catalog is deliberately not consulted: a
 * package-imported asset exists only in the project and this profile's cache.
 * Only the asset's kind decides which records are skipped; saved projects are not changed.
 * A cache that cannot be read at all (no OPFS) says nothing about ordinary records. Explicitly
 * unresolved imported identities remain listed because their marker is sufficient evidence.
 * The reads run together; the result keeps the order of the assets.
 */
export async function deriveMissingMedia(
  assets: Readonly<Record<string, AssetRecordV1>>,
  cache: RelinkCache,
  /**
   * The claims the resolver checks for an asset (its own record and the catalog). Without it only
   * the record is used, which is what the resolver checks when no catalog is reachable.
   */
  claimsFor: (
    assetId: string,
    record: AssetRecordV1,
  ) => Promise<readonly IntegrityClaim[]> = async (_assetId, record) =>
    integrityClaims(record, undefined),
  options: {
    /**
     * The catalog could not be read within the wait, so an asset the record alone would serve may
     * still be one the catalog contradicts: it is listed as unverified, never hidden.
     */
    readonly catalogUnchecked?: boolean;
    readonly folderProbe?: (
      asset: AssetRecordV1,
      claims: readonly IntegrityClaim[],
    ) => Promise<FolderProbe>;
  } = {},
): Promise<readonly MissingMediaEntry[]> {
  const candidates = Object.entries(assets).filter(
    ([assetId, record]) =>
      !(record.kind === 'image' && isSyntheticScene3dAssetRecord(record)) &&
      (!NON_FILE_ASSET_KINDS.has(record.kind) ||
        (record.kind === 'lut' &&
          record.descriptor?.mimeType === 'application/x-cube' &&
          typeof record.sha256 === 'string' &&
          typeof record.bytes === 'number') ||
        isUnresolvedImportedOriginal(assetId, record)),
  );
  const unresolved = candidates.map(([assetId, record]) =>
    isUnresolvedImportedOriginal(assetId, record),
  );
  const cacheReadable = isCacheReadable(cache);
  if (!cacheReadable && options.folderProbe === undefined)
    return candidates.flatMap(([assetId, record], index): MissingMediaEntry[] =>
      unresolved[index]
        ? [{ assetId, record, state: 'unverified', reason: 'unresolved-import' }]
        : [],
    );
  const claims = await Promise.all(
    candidates.map(([assetId, record], index) =>
      unresolved[index]
        ? []
        : claimsFor(assetId, record).catch(() => integrityClaims(record, undefined)),
    ),
  );
  const folder = await Promise.all(
    candidates.map(([, asset], index) =>
      unresolved[index] || options.folderProbe === undefined
        ? undefined
        : options.folderProbe(asset, claims[index]!).catch(() => 'unavailable' as const),
    ),
  );
  const cached = await Promise.all(
    candidates.map(([assetId], index) =>
      !cacheReadable ||
      unresolved[index] ||
      (folder[index] !== undefined &&
        folder[index] !== 'unbound' &&
        folder[index] !== 'not-declared')
        ? undefined
        : cache.get(assetId),
    ),
  );
  // The same two checks, in the same order, as ProjectMediaResolver: a proven cached original,
  // else the shipped file the record names.
  const served = await Promise.all(
    candidates.map(
      async ([, record], index) =>
        !unresolved[index] &&
        ((cached[index] !== undefined &&
          (await provenByClaims(cached[index]!, claims[index]!, memoDigest))) ||
          shippedSampleFor(record, claims[index]!) !== undefined),
    ),
  );
  return candidates.flatMap(([assetId, record], index): MissingMediaEntry[] => {
    if (unresolved[index])
      return [{ assetId, record, state: 'unverified', reason: 'unresolved-import' }];
    const probed = folder[index];
    if (typeof probed === 'object' && probed.kind === 'missing')
      return [
        {
          assetId,
          record,
          state: 'unverified',
          reason: 'folder-unavailable',
          folderRecoveryUnavailable: true,
          ...(options.catalogUnchecked === true
            ? {}
            : { folderExactRestoreRevision: probed.revision }),
        },
      ];
    if (folder[index] === 'available')
      return options.catalogUnchecked === true
        ? [
            {
              assetId,
              record,
              state: 'unverified',
              reason: 'catalog-unchecked',
              folderRecoveryUnavailable: true,
            },
          ]
        : [];
    if (folder[index] === 'unavailable' || folder[index] === 'ready')
      return [
        {
          assetId,
          record,
          state: 'unverified',
          reason: 'folder-unavailable',
          folderRecoveryUnavailable: true,
        },
      ];
    if (!cacheReadable) return [];
    if (served[index])
      return options.catalogUnchecked === true
        ? [{ assetId, record, state: 'unverified', reason: 'catalog-unchecked' }]
        : [];
    return cached[index] === undefined
      ? [{ assetId, record }]
      : [{ assetId, record, state: 'unverified' }];
  });
}

/**
 * Digests of cached files already checked, keyed by the Blob itself. A Blob's bytes never change,
 * so its digest can be reused for as long as that same Blob is held; a file written again under the
 * same id (even with the same size and modification time) is a new Blob and is hashed again.
 */
const cachedDigests = new WeakMap<Blob, Promise<string | undefined>>();

/** A checksum of a cached file, taken once per Blob; unreadable is undefined. */
function memoDigest(blob: Blob): Promise<string | undefined> {
  let digest = cachedDigests.get(blob);
  if (digest === undefined) {
    digest = sha256OfBlob(blob).catch(() => undefined);
    cachedDigests.set(blob, digest);
  }
  return digest;
}

/**
 * The asset ids of a missing list. A timeline clip is marked missing exactly when its asset id is in
 * this set (T-R03), so only the clips that use the missing file are marked.
 */
export function missingAssetIdSet(missing: readonly MissingMediaEntry[]): ReadonlySet<string> {
  return new Set(missing.map((entry) => entry.assetId));
}

/**
 * True when a timeline clip's file is missing. A clip is marked exactly when its asset id is in the
 * set, so only the clips that use the missing file are marked (T-R03). Composition clips have no file.
 */
export function isClipMissing(clip: Clip, missingAssetIds: ReadonlySet<string>): boolean {
  return 'assetId' in clip && missingAssetIds.has(clip.assetId);
}

/**
 * The Program Monitor's "Media offline" lookup for one project. For a playhead time it returns the
 * asset id of the first playing video clip whose file is missing, or undefined. The root timeline is
 * flattened here, once per project and missing set, so a playhead tick only scans the missing clips
 * (T-R03).
 */
export function createMissingClipLookup(
  project: SpikeProject,
  missingAssetIds: ReadonlySet<string>,
): (timeUs: number) => string | undefined {
  const missingClips = missingPreviewClips(project, missingAssetIds);
  return (timeUs) =>
    missingClips.find((clip) => timeUs >= clip.startUs && timeUs < clip.startUs + clip.durationUs)
      ?.assetId;
}

/** Clip IDs and actual playback assets whose verified sources are offline. */
export function missingPreviewClips(
  project: SpikeProject,
  missingAssetIds: ReadonlySet<string>,
  playbackSources: Readonly<Record<string, string>> = {},
) {
  if (missingAssetIds.size === 0) return [];
  return flattenRootTimelineVideoClips(project).flatMap((clip) => {
    const assetId = playbackSources[clip.id] ?? clip.assetId;
    return missingAssetIds.has(assetId)
      ? [{ id: clip.id, assetId, startUs: clip.startUs, durationUs: clip.durationUs }]
      : [];
  });
}

/**
 * Matches chosen files to missing assets by content. A file is assigned to the
 * first missing asset whose recorded hash and size it satisfies, and each asset
 * takes at most one file. Nothing is written here. Each file is hashed at most once, in slices,
 * and only when its size equals the recorded size of a remaining asset.
 */
export async function matchReplacementFiles(
  missing: readonly MissingMediaEntry[],
  files: readonly { readonly file: Blob; readonly fileName: string }[],
  signal?: AbortSignal,
): Promise<BatchMatchResult> {
  const remaining = [...missing];
  const matches: MediaFileMatch[] = [];
  const unmatchedFileNames: string[] = [];
  for (const candidate of files) {
    signal?.throwIfAborted();
    let matchedIndex = -1;
    let digest: string | undefined;
    let unreadable = false;
    for (let index = 0; index < remaining.length; index++) {
      const recorded = recordedIntegrity(remaining[index]!.record);
      if (
        recorded === undefined ||
        (recorded.bytes !== undefined && recorded.bytes !== candidate.file.size)
      )
        continue;
      if (digest === undefined) {
        try {
          digest = await sha256OfBlob(candidate.file, signal === undefined ? {} : { signal });
        } catch {
          signal?.throwIfAborted();
          unreadable = true;
          break;
        }
      }
      if (digest === recorded.sha256) {
        matchedIndex = index;
        break;
      }
    }
    if (unreadable || matchedIndex === -1) {
      unmatchedFileNames.push(candidate.fileName);
      continue;
    }
    const [entry] = remaining.splice(matchedIndex, 1);
    matches.push({
      assetId: entry!.assetId,
      entry: entry!,
      file: candidate.file,
      fileName: candidate.fileName,
    });
  }
  signal?.throwIfAborted();
  return {
    matches,
    unmatchedFileNames,
    unresolvedAssetIds: remaining.map((entry) => entry.assetId),
  };
}
