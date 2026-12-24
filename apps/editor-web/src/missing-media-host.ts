import {
  sourceTimeAtVideoClipTime,
  type AssetRecordV1,
  type JoyProjectV1,
  type SpikeProject,
  type VideoClip,
  type WorkflowGraphV2,
} from '@joy-media/project-schema';
import type { ArtifactStore, CommandTransaction } from '@joy-media/commands';
import { withoutLibraryServedEntries } from './library-media-available.js';
import { detachReplacedVideoMasks } from './masking.js';
import {
  folderMediaPreview,
  restoreFolderMedia,
  importFolderMedia,
  importFolderReplacement,
  inspectFolderMediaImport,
  folderReplacementLimit,
  MAX_RESTORE_BYTES,
  type FolderRestoreControls,
} from './folder-media-preview.js';
import { SHIPPED_SAMPLES } from './shipped-samples.js';
import {
  integrityClaims,
  isUnresolvedImportedOriginal,
  type IntegrityClaim,
} from './media-identity.js';
import {
  deriveMissingMedia,
  matchReplacementFiles,
  requiresFolderRecovery,
  canExactRelink,
  canDifferentFile,
  canFolderStreamReplace,
  type BatchMatchResult,
  type MissingMediaEntry,
} from './missing-media.js';
import {
  recordedIntegrity,
  relinkMissingMedia,
  verifyReplacementMedia,
  type RelinkCache,
  type ReplacementVerdict,
} from './media-relink.js';
import {
  buildReplacementAsset,
  repointClipsTransaction,
  repointVisualDocument,
} from './media-replacement.js';
import {
  collectAssetUses,
  hasPotentialTextPresentation,
  kindConflicts,
  kindForUses,
  repointableUseLabels,
  unsupportedUseLabels,
  useLabel,
  type AssetUse,
} from './asset-uses.js';
import type { ExportAudioClipSources } from './export-missing-media.js';

function hasAuthoredSpeedSource(timeline: SpikeProject, assetId: string): boolean {
  return Object.values(timeline.compositions).some((composition) =>
    composition.tracks.some((track) =>
      track.clips.some(
        (clip) =>
          clip.kind === 'video' && clip.assetId === assetId && clip.speedCurve !== undefined,
      ),
    ),
  );
}

/** Reads only the live documents and the descriptor measured for the chosen file. */
function fitsReplacementSource(
  timelineProject: SpikeProject,
  visualProject: JoyProjectV1,
  original: AssetRecordV1,
  replacement: AssetRecordV1,
): boolean {
  if (replacement.kind !== 'video' && replacement.kind !== 'audio') return true;
  if (
    replacement.sha256 === original.sha256 &&
    (original.bytes === undefined || original.bytes === replacement.bytes)
  )
    return true;

  const duration = replacement.descriptor?.durationUs;
  if (duration === undefined || !Number.isSafeInteger(duration) || duration <= 0) return false;
  const fits = (clip: VideoClip) => {
    const first = sourceTimeAtVideoClipTime(clip, clip.startUs);
    const last = sourceTimeAtVideoClipTime(clip, clip.startUs + clip.durationUs - 1);
    return Math.min(first, last) >= 0 && Math.max(first, last) < duration;
  };
  const namesOriginal = (clip: VideoClip) =>
    clip.assetId === original.id ||
    visualProject.audio?.clips[clip.id]?.sourceAssetId === original.id;

  for (const composition of Object.values(timelineProject.compositions))
    for (const track of composition.tracks)
      for (const clip of track.clips)
        if (clip.kind === 'video' && namesOriginal(clip) && !fits(clip)) return false;

  // Prefer the live Spike range, which retains remaps omitted from V1.
  const coveredInSpike = (compositionId: string, trackId: string, clipId: string) =>
    timelineProject.compositions[compositionId]?.tracks
      .find((track) => track.id === trackId)
      ?.clips.some((clip) => clip.kind === 'video' && clip.id === clipId && namesOriginal(clip));
  for (const [compositionId, composition] of Object.entries(visualProject.compositions ?? {}))
    for (const track of composition.tracks)
      for (const clip of track.clips)
        if (
          clip.kind === 'video' &&
          namesOriginal(clip) &&
          !coveredInSpike(compositionId, track.id, clip.id) &&
          !fits(clip)
        )
          return false;

  for (const item of visualProject.universalTimeline?.items ?? []) {
    if (item.source.kind !== 'asset' || item.source.id !== original.id) continue;
    if (coveredInSpike(item.compositionId, item.trackId, item.id)) continue;
    const sourceIn = item.sourceInUs ?? 0;
    if (sourceIn < 0 || sourceIn + item.durationUs > duration) return false;
  }
  return true;
}

/** The editor session surface that missing-media operations need. */
export interface MissingMediaSession {
  readonly visualProject: JoyProjectV1;
  readonly timelineProject: SpikeProject;
  /** Present on the live editor; recovery-only snapshots need no timeline cache. */
  readonly timelineMediaCacheScope?: { invalidateAsset(assetId: string): void };
  /** The undo and redo history, so the host can tell whether an edit can still be undone or redone. */
  readonly historyEntries: readonly { readonly sequence: number }[];
  /** Sequence of the newest applied history entry (0 when there is none). */
  readonly historyCursorSequence: number;
  /** The artifact store and workflow graph, read only to report uses recovery does not re-point. */
  readonly artifacts?: ArtifactStore;
  readonly workflowGraph?: WorkflowGraphV2;
  dispatchCompound(
    label: string,
    parts: { readonly document?: JoyProjectV1; readonly timeline?: CommandTransaction },
  ): void;
}

/** Why a recovery did not change the project. Nothing is written to the project in any of these. */
export type UseDifferentFileRefusal =
  | 'folder-recovery-unavailable'
  | 'folder-replacement-too-large'
  | 'cancelled'
  | 'folder-replacement-same-original'
  | 'folder-replacement-unconfirmed'
  | 'folder-replacement-kept'
  | 'empty-file'
  | 'no-file'
  | 'unresolved-import'
  | 'unsupported-only'
  | 'legacy-audio-source'
  /** A different real use shares the built-in text placeholder; replacement would alter text. */
  | 'intrinsic-text-conflict'
  /** A use cannot show an asset of this kind (an image object on a video asset, say). */
  | 'kind-conflict'
  /** Saved curve metadata is bound to the exact original and cannot survive repointing. */
  | 'authored-speed-source'
  /** A replacement cannot cover the sampled range of a repointed timed use. */
  | 'source-boundary'
  /** The project, the session or this entry changed while the file was hashed or stored. */
  | 'stale'
  /**
   * The row was already out of date when it was used: the record or uses it was listed with (or
   * its undeclared state) no longer match the project, before anything was hashed or written.
   */
  | 'stale-entry'
  /** No lock shared across windows exists, so nothing could be stored safely. */
  | 'no-shared-lock'
  /** A file is already stored under the new id; it is kept (practically only an id collision). */
  | 'cache-occupied'
  /** The chosen, shipped or stored file could not be read. */
  | 'read-failed'
  /** The media storage could not be written. */
  | 'write-failed';

export type UseDifferentFileOutcome =
  | {
      readonly ok: true;
      readonly replacementId: string;
      readonly cleanupWarning?: true;
      readonly clipCount: number;
      /** Exactly the places that now name the new asset. */
      readonly repointed: readonly string[];
      /**
       * Exactly the places still naming the original: its own asset record (and the generation
       * provenance on it), plus any LUT, artifact or graph use, which recovery does not re-point.
       */
      readonly leftUnchanged: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: UseDifferentFileRefusal;
      readonly cleanupWarning?: true;
      /** For `kind-conflict`: the uses that cannot show the asset. */
      readonly uses?: readonly string[];
    };

export interface MissingMediaHost {
  /** Missing assets that a timeline clip still references. */
  list(audioClipSources?: ExportAudioClipSources): Promise<readonly MissingMediaEntry[]>;
  /** Exact-match relink: the file must match the recorded hash (and length, when recorded). */
  relink(
    entry: MissingMediaEntry,
    file: Blob,
    controls?: FolderRestoreControls,
  ): Promise<ReplacementVerdict>;
  /**
   * Explicit override: stores the file as a new asset with its own metadata and
   * repoints every clip that used the missing asset. The original record and
   * any cached original are left unchanged. Undo removes the repoint and the
   * new asset record together. The new file's copy in the original cache is never removed later:
   * one session's history cannot prove that no other project (a duplicate keeps asset ids) uses it.
   * An asset that a legacy audio sidecar uses is refused, since only documents are re-pointed.
   * If the session, project or entry changes while the file is hashed or stored, nothing is
   * dispatched and the new file is removed again (it was stored only under its new id).
   */
  useDifferentFile(
    entry: MissingMediaEntry,
    file: Blob,
    controls?: FolderRestoreControls,
  ): Promise<UseDifferentFileOutcome>;
  /**
   * The same override with the shipped sample file of the entry's sample id, checked against the
   * file's known checksum and size first. Only the fixed sample ids have one.
   */
  useShippedSample(entry: MissingMediaEntry): Promise<UseDifferentFileOutcome>;
  /**
   * The same override with the file this profile already stores under the entry's id, after the
   * user chose it. The stored file is copied to the new asset and is itself left unchanged.
   */
  useCachedFile(entry: MissingMediaEntry): Promise<UseDifferentFileOutcome>;
  /** Matches chosen files to the current missing list by content. Writes nothing. */
  matchFiles(
    files: readonly { readonly file: Blob; readonly fileName: string }[],
    signal?: AbortSignal,
  ): Promise<BatchMatchResult>;
  /**
   * True while the project still has the record and uses the entry was listed with. The panel asks
   * before it opens a file picker; every recovery checks again when it starts.
   */
  isEntryCurrent(entry: MissingMediaEntry): boolean;
  /**
   * Ends this host's current generation (its session was closed or replaced): a recovery still in
   * flight then aborts before it dispatches. Later calls start a new generation.
   */
  retire(): void;
}

/**
 * Asset ids used as media anywhere the list looks (see collectAssetUses): enabled clips reachable
 * from the root timeline and their audio sources, and, when the visual document is given, its
 * objects, visual composition clips and universal-timeline asset items.
 */
export function referencedAssetIds(
  project: SpikeProject,
  audioClipSources: Readonly<Record<string, { readonly sourceAssetId?: string } | undefined>> = {},
  visual?: JoyProjectV1,
): ReadonlySet<string> {
  return new Set(collectAssetUses(project, audioClipSources, visual).keys());
}

/** How long the list waits for the sample media copy before it lists what it can (T-R01). */
export const SAMPLE_COPY_LIST_WAIT_MS = 1_500;
/** How many times a list starts again when the documents change while it waits. */
export const LIST_ATTEMPTS = 3;
/** How long the list waits for its one catalog read before it lists entries as unverified. */
export const CATALOG_LIST_WAIT_MS = 2_000;

type Settled<T> =
  | { readonly settled: true; readonly value: T }
  | { readonly settled: true; readonly failed: true }
  | { readonly settled: false };

/** How the promise settled within the wait, if it did. The timer never outlives the call. */
async function settleWithin<T>(promise: Promise<T>, waitMs: number): Promise<Settled<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<Settled<T>>([
      promise.then(
        (value) => ({ settled: true, value }),
        () => ({ settled: true, failed: true }),
      ),
      new Promise<Settled<T>>((resolve) => {
        timer = setTimeout(() => resolve({ settled: false }), waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchShippedFile(url: string): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`The shipped sample could not be loaded (HTTP ${response.status}).`);
  return response.blob();
}

function randomId(folderOwned: boolean, folderStreamImport = false): string {
  const bytes = new Uint8Array(folderStreamImport ? 16 : 8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (folderStreamImport) return `folder-import-${hex}`;
  return `${folderOwned ? 'folder-replacement' : 'replacement'}-${hex}`;
}

/** What a recovery checks again after each wait: the same host generation, project and entry. */
interface RecoveryFence {
  readonly generation: number;
  readonly visualProjectId: string | undefined;
  readonly timelineProjectId: string | undefined;
  /** The entry's asset record (or its absence) as the recovery found it, by reference. */
  readonly record: AssetRecordV1 | undefined;
  /** Every place that names the entry's id, as the recovery found them. */
  readonly uses: string;
  /** Whether ID-wide replacement could rewrite a text presentation. */
  readonly textPresentation: boolean;
}

export function createMissingMediaHost(
  session: MissingMediaSession,
  cache: () => Promise<RelinkCache>,
  /**
   * Settles when the session's sample media copy has finished (T-R01). The list waits for it only
   * up to `sampleCopyWaitMs`; until it settles, a sample entry is listed as `copying`.
   */
  sampleMediaCopy?: Promise<unknown>,
  options: {
    /** Frozen documents for an export-only list; regular panel lists stay live. */
    readonly snapshot?: Pick<
      MissingMediaSession,
      'visualProject' | 'timelineProject' | 'artifacts' | 'workflowGraph'
    >;
    readonly sampleCopyWaitMs?: number;
    readonly fetchShippedSample?: (url: string) => Promise<Blob>;
    /**
     * One read of the catalog's claims for the whole list (the resolver's catalogClaims), taken
     * once per list call and bounded by `catalogWaitMs`. Undefined means no catalog applies (the
     * resolver then checks only the record); a read that fails is treated the same way, as the
     * resolver does; a read that does not answer in time lists served assets as unverified.
     */
    readonly catalogSnapshot?: () => Promise<ReadonlyMap<string, IntegrityClaim> | undefined>;
    readonly catalogWaitMs?: number;
    /** Invalidate playback sources when a restore may have changed the original. */
    readonly onExactRelink?: () => void;
    readonly restoreNative?: (
      entry: MissingMediaEntry,
      file: Blob,
      stillWanted: () => boolean,
    ) => Promise<ReplacementVerdict>;
    /** Per-asset claims, for callers without a catalog snapshot (see media-identity). */
    readonly claimsFor?: (
      assetId: string,
      record: AssetRecordV1,
    ) => Promise<readonly IntegrityClaim[]>;
  } = {},
): MissingMediaHost {
  let sampleCopySettled = sampleMediaCopy === undefined;
  void sampleMediaCopy?.then(
    () => (sampleCopySettled = true),
    () => (sampleCopySettled = true),
  );
  /**
   * The legacy audio sources (the project-local audio sidecar of a project with no embedded audio
   * graph) that the last list was given. Recovery re-points documents only, so an asset one of
   * these uses is refused rather than re-pointed in part.
   */
  let legacyAudioSources: ExportAudioClipSources | undefined;
  let generation = 0;

  const usesFor = (assetId: string): readonly AssetUse[] => {
    const visual = session.visualProject;
    return (
      collectAssetUses(
        session.timelineProject,
        legacyAudioSources !== undefined && visual.audio === undefined
          ? legacyAudioSources
          : visual.audio?.clips,
        visual,
      ).get(assetId) ?? []
    );
  };

  const fenceFor = (entry: MissingMediaEntry): RecoveryFence => ({
    generation,
    visualProjectId: session.visualProject.id,
    timelineProjectId: session.timelineProject.id,
    record: session.visualProject.assets[entry.assetId],
    uses: JSON.stringify(
      repointableUseLabels(session.timelineProject, session.visualProject, entry.assetId),
    ),
    textPresentation: hasPotentialTextPresentation(
      session.timelineProject,
      session.visualProject,
      entry.assetId,
    ),
  });

  /**
   * What a row was listed with: the open project, the asset's record (or its absence, for an
   * undeclared use) and every place that names the id. Compared by value, so a row kept across
   * renders still matches while nothing it shows has changed.
   */
  const signatureFrom = (visual: JoyProjectV1, timeline: SpikeProject, assetId: string): string =>
    JSON.stringify([
      visual.id ?? null,
      timeline.id ?? null,
      visual.assets[assetId] ?? null,
      repointableUseLabels(timeline, visual, assetId),
    ]);
  const signatureOf = (assetId: string): string =>
    signatureFrom(session.visualProject, session.timelineProject, assetId);

  /** True when the live project still matches what the row was listed with. */
  const isEntryCurrent = (entry: MissingMediaEntry): boolean => {
    if (entry.signature !== undefined) return entry.signature === signatureOf(entry.assetId);
    // A row built without a listing (older callers) is checked by its record alone.
    const live = session.visualProject.assets[entry.assetId];
    return entry.state === 'undeclared'
      ? live === undefined
      : live !== undefined && JSON.stringify(live) === JSON.stringify(entry.record);
  };

  /**
   * What a relink checks after hashing, inside the cache lock and after the write: the same host
   * generation and open project, and an id whose live record still names the bytes the row's
   * record named. A relink writes under the id itself, so uses that moved (another recovery
   * re-pointing them) do not make its bytes wrong; a record that now names other bytes does.
   */
  const relinkFenceFor = (entry: MissingMediaEntry): (() => boolean) => {
    const listedGeneration = generation;
    const visualProjectId = session.visualProject.id;
    const timelineProjectId = session.timelineProject.id;
    const named = (record: AssetRecordV1 | undefined) =>
      record === undefined
        ? null
        : JSON.stringify([record.kind, recordedIntegrity(record) ?? null]);
    const listedNames = named(entry.record);
    return () =>
      generation === listedGeneration &&
      session.visualProject.id === visualProjectId &&
      session.timelineProject.id === timelineProjectId &&
      named(session.visualProject.assets[entry.assetId]) === listedNames;
  };

  /** False once the host was retired, another project is open, or the entry's record or uses moved. */
  const stillCurrent = (fence: RecoveryFence, entry: MissingMediaEntry): boolean => {
    const now = fenceFor(entry);
    return (
      now.generation === fence.generation &&
      now.visualProjectId === fence.visualProjectId &&
      now.timelineProjectId === fence.timelineProjectId &&
      now.record === fence.record &&
      now.uses === fence.uses &&
      now.textPresentation === fence.textPresentation
    );
  };

  /**
   * The catalog read in flight, shared by every list that starts while it is pending. The bounded
   * wait cannot cancel the request (the client takes no AbortSignal), so repeated refreshes during
   * a stalled read join it instead of stacking new ones. It is cleared once it settles, so the next
   * list after that reads again.
   */
  let catalogInFlight: Promise<ReadonlyMap<string, IntegrityClaim> | undefined> | undefined;
  const sharedCatalogSnapshot = (
    read: () => Promise<ReadonlyMap<string, IntegrityClaim> | undefined>,
  ): Promise<ReadonlyMap<string, IntegrityClaim> | undefined> => {
    if (catalogInFlight !== undefined) return catalogInFlight;
    const pending = (async () => read())();
    catalogInFlight = pending;
    const clear = () => {
      if (catalogInFlight === pending) catalogInFlight = undefined;
    };
    pending.then(clear, clear);
    return pending;
  };

  /** One bounded catalog read for this list: the claims to check, or that it timed out. */
  const listClaims = async (): Promise<{
    readonly claimsFor?: (
      assetId: string,
      record: AssetRecordV1,
    ) => Promise<readonly IntegrityClaim[]>;
    readonly catalogUnchecked: boolean;
  }> => {
    if (options.catalogSnapshot === undefined)
      return options.claimsFor === undefined
        ? { catalogUnchecked: false }
        : { claimsFor: options.claimsFor, catalogUnchecked: false };
    const snapshot = await settleWithin(
      sharedCatalogSnapshot(options.catalogSnapshot),
      options.catalogWaitMs ?? CATALOG_LIST_WAIT_MS,
    );
    const catalog = snapshot.settled && 'value' in snapshot ? snapshot.value : undefined;
    return {
      claimsFor: async (assetId, record) => integrityClaims(record, catalog?.get(assetId)),
      catalogUnchecked: !snapshot.settled,
    };
  };

  /**
   * One listing over one captured snapshot of the documents: every row's record, uses and
   * signature come from the same snapshot, so a row never pairs old metadata with a newer
   * signature. `consistent` is false when the documents changed while it waited.
   */
  const listOnce = async (
    audioClipSources: ExportAudioClipSources | undefined,
    copying: boolean,
  ): Promise<{ readonly entries: readonly MissingMediaEntry[]; readonly consistent: boolean }> => {
    const visual = options.snapshot?.visualProject ?? session.visualProject;
    const timeline = options.snapshot?.timelineProject ?? session.timelineProject;
    const artifacts =
      options.snapshot === undefined ? session.artifacts : options.snapshot.artifacts;
    const workflowGraph =
      options.snapshot === undefined ? session.workflowGraph : options.snapshot.workflowGraph;
    const uses = collectAssetUses(timeline, audioClipSources ?? visual.audio?.clips, visual);
    const assets = Object.fromEntries(
      Object.entries(visual.assets).filter(
        ([assetId, record]) =>
          uses.has(assetId) ||
          (isUnresolvedImportedOriginal(assetId, record) &&
            unsupportedUseLabels(assetId, visual, artifacts, workflowGraph).length > 0),
      ),
    ) as Readonly<Record<string, AssetRecordV1>>;
    const store = await cache();
    const claims = await listClaims();
    const declared = (
      await deriveMissingMedia(assets, store, claims.claimsFor, {
        catalogUnchecked: claims.catalogUnchecked,
        folderProbe: async (asset, integrity) => {
          const result = await folderMediaPreview(visual.id, asset, integrity, 'probe');
          return result.kind === 'missing'
            ? result
            : result.kind === 'stream'
              ? 'unavailable'
              : result.kind;
        },
      })
    ).map((entry) =>
      copying && entry.state === undefined && SHIPPED_SAMPLES.has(entry.assetId)
        ? { ...entry, state: 'copying' as const }
        : entry,
    );
    // A use with no record has nothing that names its bytes, so no cached or shipped file is trusted.
    const undeclared = [...uses]
      .filter(([assetId]) => !Object.hasOwn(visual.assets, assetId))
      .map(([assetId, assetUses]): MissingMediaEntry => {
        const kind = kindForUses(assetUses) ?? assetUses[0]!.accepts[0]!;
        return {
          assetId,
          record: { id: assetId, kind, displayName: assetId },
          state: 'undeclared' as const,
        };
      });
    const described = [...declared, ...undeclared].map((entry): MissingMediaEntry => {
      const entryUses = uses.get(entry.assetId) ?? [];
      const conflicts = kindConflicts(entry.record.kind, entryUses).map(useLabel);
      const unsupported = unsupportedUseLabels(entry.assetId, visual, artifacts, workflowGraph);
      return {
        ...entry,
        // From the captured snapshot, never the live session: a row whose documents changed
        // while it was listed then fails isEntryCurrent and is refused as stale-entry.
        signature: signatureFrom(visual, timeline, entry.assetId),
        uses: entryUses.map(useLabel),
        ...(conflicts.length === 0 ? {} : { kindConflicts: conflicts }),
        ...(unsupported.length === 0 ? {} : { unsupportedUses: unsupported }),
      };
    });
    const entries = await withoutLibraryServedEntries(described);
    return {
      entries,
      consistent:
        options.snapshot !== undefined ||
        (session.visualProject === visual && session.timelineProject === timeline),
    };
  };

  const list = async (
    audioClipSources?: ExportAudioClipSources,
  ): Promise<readonly MissingMediaEntry[]> => {
    if (!sampleCopySettled && sampleMediaCopy !== undefined)
      await settleWithin(sampleMediaCopy, options.sampleCopyWaitMs ?? SAMPLE_COPY_LIST_WAIT_MS);
    const copying = !sampleCopySettled;
    if (audioClipSources !== undefined && session.visualProject.audio === undefined)
      legacyAudioSources = audioClipSources;
    // The documents changed while the list waited: list again from the new documents, a bounded
    // number of times. If they keep changing, the last rows are returned as listed; their
    // signatures name the snapshot they came from, so recovery refuses them as stale-entry.
    let listed = await listOnce(audioClipSources, copying);
    for (let attempt = 1; !listed.consistent && attempt < LIST_ATTEMPTS; attempt += 1)
      listed = await listOnce(audioClipSources, copying);
    return listed.entries;
  };

  /** Removes the file this recovery stored under its new id, which no document names. */
  const rollBack = async (store: RelinkCache, replacementId: string): Promise<void> => {
    try {
      await store.remove?.(replacementId);
    } catch {
      // Keep the original cause; a cleanup failure must not replace it.
    }
  };

  const replaceWithFile = async (
    entry: MissingMediaEntry,
    file: Blob,
    fence: RecoveryFence = fenceFor(entry),
    controls?: FolderRestoreControls,
  ): Promise<UseDifferentFileOutcome> => {
    if (!isEntryCurrent(entry)) return { ok: false, reason: 'stale-entry' };
    const folder = requiresFolderRecovery(entry);
    const folderStreamImport = canFolderStreamReplace(entry);
    if (!canDifferentFile(entry)) return { ok: false, reason: 'folder-recovery-unavailable' };
    if (controls?.signal?.aborted) return { ok: false, reason: 'cancelled' };
    if (folder && !folderStreamImport && file.size > folderReplacementLimit())
      return { ok: false, reason: 'folder-replacement-too-large' };
    if (folderStreamImport && file.size > 5 * 1024 ** 3)
      return { ok: false, reason: 'folder-replacement-too-large' };
    if (!stillCurrent(fence, entry)) return { ok: false, reason: 'stale' };
    if (hasAuthoredSpeedSource(session.timelineProject, entry.assetId))
      return { ok: false, reason: 'authored-speed-source' };
    if (
      usesFor(entry.assetId).length === 0 &&
      unsupportedUseLabels(
        entry.assetId,
        session.visualProject,
        session.artifacts,
        session.workflowGraph,
      ).length > 0
    )
      return { ok: false, reason: 'unsupported-only' };
    if (file.size === 0) return { ok: false, reason: 'empty-file' };
    if (hasPotentialTextPresentation(session.timelineProject, session.visualProject, entry.assetId))
      return { ok: false, reason: 'intrinsic-text-conflict' };
    if (
      session.visualProject.audio === undefined &&
      Object.values(legacyAudioSources ?? {}).some(
        (config) => config?.sourceAssetId === entry.assetId,
      )
    )
      return { ok: false, reason: 'legacy-audio-source' };
    const conflicts = kindConflicts(entry.record.kind, usesFor(entry.assetId));
    if (conflicts.length > 0)
      return { ok: false, reason: 'kind-conflict', uses: conflicts.map(useLabel) };
    const replacementId = randomId(folder, folderStreamImport);
    let record: AssetRecordV1;
    try {
      record = await buildReplacementAsset(entry.record, replacementId, file, controls?.signal);
    } catch {
      return { ok: false, reason: controls?.signal?.aborted ? 'cancelled' : 'read-failed' };
    }
    if (controls?.signal?.aborted) return { ok: false, reason: 'cancelled' };
    // Hashing and metadata probing can outlast the original row.
    if (!stillCurrent(fence, entry)) return { ok: false, reason: 'stale' };
    if (
      folder &&
      entry.folderExactRestoreRevision !== undefined &&
      record.sha256 === entry.record.sha256
    )
      return { ok: false, reason: 'folder-replacement-same-original' };
    let checkedTimeline = session.timelineProject;
    let checkedVisual = session.visualProject;
    const checkSource = (): UseDifferentFileRefusal | undefined => {
      if (hasAuthoredSpeedSource(checkedTimeline, entry.assetId)) return 'authored-speed-source';
      if (!fitsReplacementSource(checkedTimeline, checkedVisual, entry.record, record))
        return 'source-boundary';
    };
    let refusal = checkSource();
    const sourceRefusal = () => {
      const timeline = session.timelineProject;
      const visual = session.visualProject;
      if (timeline !== checkedTimeline || visual !== checkedVisual) {
        checkedTimeline = timeline;
        checkedVisual = visual;
        refusal = checkSource();
      }
      return refusal;
    };
    if (refusal !== undefined) return { ok: false, reason: refusal };
    let store: RelinkCache | undefined;
    let cleanupWarning = false;
    if (folder && folderStreamImport) {
      if (
        (record.kind !== 'audio' &&
          record.kind !== 'video' &&
          record.kind !== 'image' &&
          record.kind !== 'lut') ||
        typeof record.sha256 !== 'string' ||
        typeof record.bytes !== 'number' ||
        typeof record.descriptor?.mimeType !== 'string'
      ) {
        return { ok: false, reason: 'write-failed' };
      }
      const inspected = await inspectFolderMediaImport(session.visualProject.id);
      if (inspected.kind !== 'ready') {
        return { ok: false, reason: 'folder-recovery-unavailable' };
      }
      const imported = await importFolderMedia(
        session.visualProject.id,
        inspected.revision,
        {
          id: replacementId,
          kind: record.kind,
          displayName: record.displayName,
          sha256: record.sha256,
          bytes: record.bytes,
          mimeType: record.descriptor.mimeType,
        },
        file,
        () => stillCurrent(fence, entry) && sourceRefusal() === undefined,
        controls,
      );
      if (imported === 'stale' || imported === 'cancelled') return { ok: false, reason: imported };
      if (imported === 'unconfirmed')
        return { ok: false, reason: 'folder-replacement-unconfirmed' };
      if (imported !== 'restored' && imported !== 'restored-cleanup-pending')
        return { ok: false, reason: 'write-failed' };
      cleanupWarning = imported === 'restored-cleanup-pending';
    } else if (folder) {
      const result = await importFolderReplacement(
        session.visualProject.id,
        entry.assetId,
        entry.folderExactRestoreRevision!,
        record,
        file,
        () => stillCurrent(fence, entry) && sourceRefusal() === undefined,
        controls,
        typeof entry.record.bytes === 'number' && entry.record.bytes > MAX_RESTORE_BYTES,
      );
      if (result === 'stale' || result === 'cancelled') return { ok: false, reason: result };
      if (result === 'unconfirmed') return { ok: false, reason: 'folder-replacement-unconfirmed' };
      if (result !== 'imported' && result !== 'imported-cleanup-pending')
        return { ok: false, reason: 'write-failed' };
      cleanupWarning = result === 'imported-cleanup-pending';
    } else {
      try {
        store = await cache();
      } catch {
        return { ok: false, reason: 'write-failed' };
      }
      if (controls?.signal?.aborted) return { ok: false, reason: 'cancelled' };
      if (!stillCurrent(fence, entry)) return { ok: false, reason: 'stale' };
      const currentRefusal = sourceRefusal();
      if (currentRefusal !== undefined) return { ok: false, reason: currentRefusal };
      const descriptor = {
        assetId: replacementId,
        sha256: record.sha256!,
        bytes: record.bytes!,
        mimeType: record.descriptor!.mimeType,
      };
      if (store.putIfAbsent !== undefined) {
        // Under the cross-window lock; a failed write removes its own partial file.
        if (store.hasSharedLock?.() === false) return { ok: false, reason: 'no-shared-lock' };
        let written: boolean;
        try {
          written = await store.putIfAbsent(descriptor, file);
        } catch {
          return { ok: false, reason: 'write-failed' };
        }
        if (!written)
          return {
            ok: false,
            reason: store.hasSharedLock?.() === false ? 'no-shared-lock' : 'cache-occupied',
          };
      } else {
        try {
          await store.put(descriptor, file);
        } catch {
          await rollBack(store, replacementId);
          return { ok: false, reason: 'write-failed' };
        }
      }
    }
    // The folder retains verified owned bytes even if the edit is abandoned; history may
    // refer to these later. Never delete durable originals as a renderer-side rollback.
    if (!stillCurrent(fence, entry) || sourceRefusal() !== undefined) {
      if (store !== undefined) await rollBack(store, replacementId);
      return {
        ok: false,
        reason: folder ? 'folder-replacement-kept' : 'stale',
        ...(cleanupWarning ? { cleanupWarning: true as const } : {}),
      };
    }
    const repointed = repointableUseLabels(
      session.timelineProject,
      session.visualProject,
      entry.assetId,
    );
    const leftUnchanged = [
      ...(Object.hasOwn(session.visualProject.assets, entry.assetId)
        ? [`asset-record:${entry.assetId}`]
        : []),
      // Provenance lives on the original record (its generatedAssetId must be that record's id),
      // so it stays there; the new record carries none.
      ...(session.visualProject.assets[entry.assetId]?.generationProvenance === undefined
        ? []
        : [`provenance:${entry.assetId}`]),
      ...unsupportedUseLabels(
        entry.assetId,
        session.visualProject,
        session.artifacts,
        session.workflowGraph,
      ),
    ];
    const timeline = repointClipsTransaction(
      session.timelineProject,
      entry.assetId,
      replacementId,
      `Use different file for ${entry.record.displayName}`,
    );
    const affectedClipIds = new Set<string>();
    for (const composition of Object.values(session.timelineProject.compositions))
      for (const track of composition.tracks)
        for (const clip of track.clips)
          if (clip.kind === 'video' && clip.assetId === entry.assetId) affectedClipIds.add(clip.id);
    for (const [clipId, config] of Object.entries(session.visualProject.audio?.clips ?? {}))
      if (config.sourceAssetId === entry.assetId) affectedClipIds.add(clipId);
    const repointedVisual = repointVisualDocument(
      session.visualProject,
      entry.assetId,
      replacementId,
    );
    for (const object of Object.values(session.visualProject.visualObjects ?? {}))
      if (object.kind === 'image' && object.assetId === entry.assetId)
        affectedClipIds.add(object.id);
    const document: JoyProjectV1 = {
      ...detachReplacedVideoMasks(repointedVisual, timeline),
      assets: { ...repointedVisual.assets, [replacementId]: record },
    };
    try {
      session.dispatchCompound(timeline.label, {
        document,
        ...(timeline.commands.length === 0 ? {} : { timeline }),
      });
    } catch (error) {
      // The edit was not applied. This call created the file under a new id no document names,
      // so removing it cannot take bytes from any project.
      if (store !== undefined) await rollBack(store, replacementId);
      if (folder)
        return {
          ok: false,
          reason: 'folder-replacement-kept',
          ...(cleanupWarning ? { cleanupWarning: true as const } : {}),
        };
      throw error;
    }
    return {
      ok: true,
      replacementId,
      ...(cleanupWarning ? { cleanupWarning: true as const } : {}),
      clipCount: affectedClipIds.size,
      repointed,
      leftUnchanged,
    };
  };

  return {
    list,

    async relink(entry, file, controls) {
      const refreshRestoredSource = () => {
        options.onExactRelink?.();
        session.timelineMediaCacheScope?.invalidateAsset(entry.assetId);
      };
      if (controls?.signal?.aborted) return { ok: false, reason: 'cancelled' };
      // A row listed before the project changed is refused before anything is read or written.
      if (!isEntryCurrent(entry)) return { ok: false, reason: 'stale-entry' };
      const fence = relinkFenceFor(entry);
      const stillWanted = () => controls?.signal?.aborted !== true && fence();
      if (requiresFolderRecovery(entry)) {
        if (!canExactRelink(entry) || entry.folderExactRestoreRevision === undefined)
          return { ok: false, reason: 'folder-recovery-unavailable' };
        let checked: ReplacementVerdict;
        try {
          checked = await verifyReplacementMedia(entry.record, file, controls?.signal);
        } catch {
          return { ok: false, reason: controls?.signal?.aborted ? 'cancelled' : 'read-failed' };
        }
        if (!checked.ok) return checked;
        if (!stillWanted())
          return { ok: false, reason: controls?.signal?.aborted ? 'cancelled' : 'stale' };
        const result = await restoreFolderMedia(
          session.visualProject.id,
          entry.assetId,
          entry.folderExactRestoreRevision,
          file,
          stillWanted,
          recordedIntegrity(entry.record)?.sha256,
          controls,
        );
        if (result === 'stale' || result === 'cancelled') return { ok: false, reason: result };
        if (result === 'unconfirmed') {
          refreshRestoredSource();
          return { ok: false, reason: 'folder-restore-unconfirmed' };
        }
        if (result !== 'restored' && result !== 'restored-cleanup-pending')
          return { ok: false, reason: 'folder-recovery-unavailable' };
        refreshRestoredSource();
        if (!fence()) return { ok: false, reason: 'stale-kept' };
        return result === 'restored-cleanup-pending'
          ? { ok: true, cleanupWarning: true }
          : { ok: true };
      }
      if (options.restoreNative !== undefined) {
        let checked: ReplacementVerdict;
        try {
          checked = await verifyReplacementMedia(entry.record, file, controls?.signal);
        } catch {
          return { ok: false, reason: controls?.signal?.aborted ? 'cancelled' : 'read-failed' };
        }
        if (!checked.ok) return checked;
        if (!stillWanted())
          return { ok: false, reason: controls?.signal?.aborted ? 'cancelled' : 'stale' };
        let native: ReplacementVerdict;
        try {
          native = await options.restoreNative(entry, file, stillWanted);
        } catch {
          refreshRestoredSource();
          return { ok: false, reason: 'write-failed' };
        }
        // A failed or lost native response can leave publication unconfirmed.
        refreshRestoredSource();
        if (!native.ok)
          return native.reason === 'stale' && controls?.signal?.aborted
            ? { ok: false, reason: 'cancelled' }
            : native;
        if (!stillWanted()) return { ok: false, reason: 'stale-kept' };
      }
      let store: RelinkCache;
      try {
        store = await cache();
      } catch {
        return { ok: false, reason: 'write-failed' };
      }
      const verdict = await relinkMissingMedia(store, entry.record, file, { stillWanted });
      if (verdict.ok || verdict.reason === 'write-failed' || verdict.reason === 'read-failed')
        refreshRestoredSource();
      if (!verdict.ok || stillWanted())
        return !verdict.ok && verdict.reason === 'stale' && controls?.signal?.aborted
          ? { ok: false, reason: 'cancelled' }
          : verdict;
      // The project changed after the cache committed the write under its lock and released it.
      // The file is kept: removing the id now could delete a later writer's bytes.
      return { ok: false, reason: 'stale-kept' };
    },

    useDifferentFile: (entry, file, controls) =>
      replaceWithFile(entry, file, fenceFor(entry), controls),

    async useShippedSample(entry) {
      if (!isEntryCurrent(entry)) return { ok: false, reason: 'stale-entry' };
      if (requiresFolderRecovery(entry))
        return { ok: false, reason: 'folder-recovery-unavailable' };
      const fence = fenceFor(entry);
      const sample = SHIPPED_SAMPLES.get(entry.assetId);
      if (sample === undefined) return { ok: false, reason: 'no-file' };
      // The shipped file has one kind. The id alone never decides: the record and every use must
      // take that kind, or nothing is fetched, hashed, written or dispatched.
      if (entry.record.kind !== sample.kind)
        return { ok: false, reason: 'kind-conflict', uses: [`asset-record:${entry.assetId}`] };
      const sampleConflicts = kindConflicts(sample.kind, usesFor(entry.assetId));
      if (sampleConflicts.length > 0)
        return { ok: false, reason: 'kind-conflict', uses: sampleConflicts.map(useLabel) };
      const fetchFile = options.fetchShippedSample ?? fetchShippedFile;
      let file: Blob;
      try {
        file = await fetchFile(sample.url);
      } catch {
        return { ok: false, reason: 'read-failed' };
      }
      const shipped = { id: entry.assetId, kind: sample.kind, displayName: entry.assetId };
      const verdict = await verifyReplacementMedia(
        { ...shipped, sha256: sample.sha256, bytes: sample.bytes },
        file,
      );
      if (!verdict.ok) throw new Error('The shipped sample file is not the file this app shipped.');
      const chosen =
        typeof File === 'undefined'
          ? new Blob([file], { type: sample.mimeType })
          : new File([file], entry.record.displayName, { type: sample.mimeType });
      return replaceWithFile(entry, chosen, fence);
    },

    async useCachedFile(entry) {
      if (!isEntryCurrent(entry)) return { ok: false, reason: 'stale-entry' };
      if (requiresFolderRecovery(entry))
        return { ok: false, reason: 'folder-recovery-unavailable' };
      if (isUnresolvedImportedOriginal(entry.assetId, entry.record))
        return { ok: false, reason: 'unresolved-import' };
      const fence = fenceFor(entry);
      let stored: Blob | undefined;
      try {
        stored = await (await cache()).get(entry.assetId);
      } catch {
        return { ok: false, reason: 'read-failed' };
      }
      if (stored === undefined) return { ok: false, reason: 'no-file' };
      const chosen =
        typeof File === 'undefined' || stored instanceof File
          ? stored
          : new File([stored], entry.record.displayName, { type: stored.type });
      return replaceWithFile(entry, chosen, fence);
    },

    async matchFiles(files, signal) {
      signal?.throwIfAborted();
      const entries = await list();
      signal?.throwIfAborted();
      const match = await matchReplacementFiles(entries.filter(canExactRelink), files, signal);
      return {
        ...match,
        unresolvedAssetIds: [
          ...match.unresolvedAssetIds,
          ...entries.filter((entry) => !canExactRelink(entry)).map((entry) => entry.assetId),
        ],
      };
    },

    isEntryCurrent,

    retire() {
      generation += 1;
    },
  };
}
