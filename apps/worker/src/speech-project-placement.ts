import { createHash, randomUUID } from 'node:crypto';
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
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyTransaction, type CommandTransaction } from '@joy-media/commands';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  readSavedProjectHead,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  type ProjectHeadReceipt,
} from '@joy-media/project-persistence/desktop';
import {
  frameIndexAtUs,
  frameStartUs,
  rational,
  snapUsToFrame,
  type AssetRecordV1,
  type JoyProjectV1,
  type JsonValue,
  type Rational,
  type SpikeProject,
  type TimelineTrackFamily,
  type Track,
  type TrackV1,
  type UniversalTimelineDocument,
  type VideoClip,
} from '@joy-media/project-schema';
import { inspectWavPcmFraming, type WavPcmFramingInfo } from './configured-speech.js';
import { SpeechWorkerError } from './speech-errors.js';

const SPEECH_PLACEMENT_POLICY_DIGEST = 'joy-media-speech-placement-v1';

export interface CommitSynthesizedSpeechOptions {
  readonly databasePath: string;
  readonly projectId: string;
  readonly wavBytes: Buffer;
  readonly language: 'en-US' | 'fa-IR';
  readonly modelId: string;
  readonly voiceId: string;
  readonly executionMode: 'local' | 'configured-api';
  readonly text: string;
  readonly textSha256?: string;
  readonly endpointOrigin?: string;
  readonly displayName?: string;
  readonly expectedRevision?: string | null;
  readonly targetTrackId?: string;
  readonly startUs?: number;
  readonly startFrameIndex?: number;
  readonly snapToFrame?: boolean;
  readonly requestKey?: string;
  readonly referenceAssetHashes?: readonly string[];
}

export interface CommittedSynthesizedSpeechResult {
  readonly projectId: string;
  readonly baseRevision: string | null;
  readonly resultingRevision: string;
  readonly assetId: string;
  readonly originalPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly durationUs: number;
  readonly channels: number;
  readonly sampleRate: number;
  readonly trackId: string;
  readonly clipId: string;
  readonly takeId: string;
  readonly startUs: number;
  readonly frameIndex: number;
  readonly frameRate: Rational;
  readonly replayed?: boolean;
}

/** Validate WAV PCM framing, check CAS/idempotency, register project-owned media, and commit audio placement. */
export function commitSynthesizedSpeechToProject(
  options: CommitSynthesizedSpeechOptions,
): CommittedSynthesizedSpeechResult {
  if (typeof options.databasePath !== 'string' || options.databasePath.trim().length === 0) {
    throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Project SQLite path is required');
  }
  if (options.databasePath.trim() === ':memory:') {
    throw new SpeechWorkerError(
      'SOURCE_UNAVAILABLE',
      'Persistent project SQLite database is required to store project-owned speech assets',
    );
  }
  if (typeof options.projectId !== 'string' || options.projectId.trim().length === 0) {
    throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Project ID is required');
  }
  if (
    options.requestKey !== undefined &&
    (typeof options.requestKey !== 'string' ||
      options.requestKey.trim().length === 0 ||
      options.requestKey.length > 256)
  ) {
    throw new SpeechWorkerError('INCOMPATIBLE_REQUEST', 'requestKey must be 1..256 characters');
  }

  let wavInfo: WavPcmFramingInfo;
  try {
    wavInfo = inspectWavPcmFraming(options.wavBytes);
  } catch (error) {
    throw new SpeechWorkerError(
      'INVALID_OUTPUT',
      error instanceof Error ? error.message : 'Synthesized audio is not a valid PCM16 WAV',
    );
  }

  const wavSha256 = createHash('sha256').update(options.wavBytes).digest('hex');
  const textSha256 =
    options.textSha256 ?? createHash('sha256').update(options.text, 'utf8').digest('hex');
  const assetId = `joylib-${wavSha256}`;
  const displayName =
    options.displayName?.trim() || `speech-${options.language}-${options.modelId}.wav`;
  const nowIso = new Date().toISOString();
  const databasePath = resolve(options.databasePath);

  // Read project head strictly read-only BEFORE staging any .bin or local_assets rows.
  const head = readSavedProjectHead(databasePath, options.projectId);
  if (head === undefined) {
    throw new SpeechWorkerError(
      'SOURCE_UNAVAILABLE',
      `Project '${options.projectId}' was not found`,
    );
  }

  const timelineComp = head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId];
  const visualComp = head.bundle.visual.compositions[head.bundle.visual.rootCompositionId];
  if (timelineComp === undefined || visualComp === undefined) {
    throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Project root composition is missing');
  }

  const frameRate = rational(visualComp.frameRate.num, visualComp.frameRate.den);
  let rawStartUs: number;
  if (options.startFrameIndex !== undefined) {
    if (!Number.isSafeInteger(options.startFrameIndex) || options.startFrameIndex < 0) {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        'startFrameIndex must be a non-negative integer',
      );
    }
    rawStartUs = frameStartUs(options.startFrameIndex, frameRate);
  } else {
    rawStartUs = options.startUs ?? 0;
    if (!Number.isSafeInteger(rawStartUs) || rawStartUs < 0) {
      throw new SpeechWorkerError('INCOMPATIBLE_REQUEST', 'startUs must be a non-negative integer');
    }
  }
  const startUs = options.snapToFrame === false ? rawStartUs : snapUsToFrame(rawStartUs, frameRate);
  const frameIndex = frameIndexAtUs(startUs, frameRate);
  const durationUs = wavInfo.durationUs;

  const requestKey = options.requestKey ?? `speech-take-${randomUUID()}`;
  const takeSeed = createHash('sha256')
    .update(`${requestKey}:${wavSha256}:${startUs}:${durationUs}`)
    .digest('hex')
    .slice(0, 16);
  const clipId = `speech-clip-${takeSeed}`;
  const takeId = `speech-take-${takeSeed}`;

  // Compute operationDigest solely from deterministic request parameters so retries stay invariant.
  const operationDigest = createHash('sha256')
    .update(
      JSON.stringify({
        projectId: options.projectId,
        assetId,
        clipId,
        requestedTrackId: options.targetTrackId ?? null,
        startUs,
        durationUs,
        sha256: wavSha256,
        language: options.language,
        modelId: options.modelId,
        voiceId: options.voiceId,
        textSha256,
      }),
    )
    .digest('hex');

  if (options.requestKey !== undefined) {
    const replayReceipt = readStoredOperationReceipt(databasePath, {
      projectId: options.projectId,
      requestKey,
      expectedRevision: options.expectedRevision,
      policyDigest: SPEECH_PLACEMENT_POLICY_DIGEST,
      operationDigest,
    });
    if (replayReceipt !== undefined) {
      const replayedTrackId = resolveReplayedTrackId(
        head.bundle.visual,
        takeId,
        clipId,
        options.targetTrackId,
      );
      const dbDir = realpathSync(dirname(databasePath));
      const originalPath = join(dbDir, 'media', 'originals', `${wavSha256}.bin`);
      return {
        projectId: options.projectId,
        baseRevision: replayReceipt.baseRevision,
        resultingRevision: replayReceipt.resultingRevision,
        assetId,
        originalPath,
        sha256: wavSha256,
        bytes: options.wavBytes.byteLength,
        durationUs,
        channels: wavInfo.channels,
        sampleRate: wavInfo.sampleRate,
        trackId: replayedTrackId,
        clipId,
        takeId,
        startUs,
        frameIndex,
        frameRate,
        replayed: true,
      };
    }
  }

  // Only after checking idempotent replay do we enforce CAS expectedRevision against current head.
  if (options.expectedRevision !== undefined && head.revision !== options.expectedRevision) {
    throw new StaleProjectHeadError(head.revision);
  }

  const trackSelection = selectOrCreateAudioTrack(
    timelineComp.tracks,
    visualComp.tracks,
    head.bundle.visual.timelineTrackDeck?.rows ?? [],
    head.bundle.visual.universalTimeline,
    timelineComp.id,
    startUs,
    durationUs,
    options.targetTrackId,
  );

  const clip: VideoClip = {
    id: clipId,
    kind: 'video',
    assetId,
    startUs,
    durationUs,
    sourceInUs: 0,
  };

  const commands: CommandTransaction['commands'][number][] = [];
  if (trackSelection.createdClassicTrack !== undefined) {
    commands.push({
      type: 'timeline.addTrack',
      payload: {
        compositionId: timelineComp.id,
        track: trackSelection.createdClassicTrack,
      },
    });
  }
  commands.push({
    type: 'timeline.insertClip',
    payload: {
      compositionId: timelineComp.id,
      trackId: trackSelection.trackId,
      clip,
      expectedFamily: 'audio',
      requireUnlocked: true,
    },
  });

  const nextTimeline = applyTransaction(head.bundle.timeline, {
    label: `Place speech audio (${options.language})`,
    commands,
  }).project;

  const assetRecord: AssetRecordV1 = {
    id: assetId,
    kind: 'audio',
    displayName,
    sha256: wavSha256,
    bytes: options.wavBytes.byteLength,
    descriptor: {
      mimeType: 'audio/wav',
      durationUs,
    },
    generationProvenance: {
      providerId:
        options.executionMode === 'local' ? 'joy-local-speech' : 'openai-compatible-speech',
      modelId: options.modelId,
      modelVersion: '1',
      prompt: options.text,
      inputAssetHashes: [...(options.referenceAssetHashes ?? [])],
      parameters: {
        language: options.language,
        voiceId: options.voiceId,
        takeId,
        textSha256,
        executionMode: options.executionMode,
        ...(options.endpointOrigin === undefined ? {} : { endpointOrigin: options.endpointOrigin }),
      },
      generatedAssetId: assetId,
      createdAt: nowIso,
    },
  };

  const nextVisualTracks =
    trackSelection.createdVisualTrack !== undefined
      ? [
          ...visualComp.tracks,
          {
            ...trackSelection.createdVisualTrack,
            clips: [clip],
          },
        ]
      : visualComp.tracks.map((track) =>
          track.id !== trackSelection.trackId
            ? track
            : {
                ...track,
                clips: [...track.clips, clip].sort((left, right) => left.startUs - right.startUs),
              },
        );

  const existingKinds = isJsonRecord(head.bundle.visual.pluginData['joy.timelineElementKinds'])
    ? (head.bundle.visual.pluginData['joy.timelineElementKinds'] as Record<string, JsonValue>)
    : {};
  const existingTakes = isJsonRecord(head.bundle.visual.pluginData['joy.speech.takes'])
    ? (head.bundle.visual.pluginData['joy.speech.takes'] as Record<string, JsonValue>)
    : {};

  const nextUniversalTimeline = appendAudioUniversalTimelineItem(
    head.bundle.visual.universalTimeline,
    {
      clipId,
      compositionId: visualComp.id,
      trackId: trackSelection.trackId,
      startUs,
      durationUs,
      assetId,
      withinTrackOrder: trackSelection.withinTrackOrder,
    },
  );

  const existingDeck = head.bundle.visual.timelineTrackDeck;
  let nextDeck = existingDeck;
  if (trackSelection.createdDeckRow !== undefined) {
    if (existingDeck === undefined) {
      const seededRows = buildInitialDeckRowsFromProject(head.bundle.timeline, head.bundle.visual);
      nextDeck = {
        schemaVersion: 1 as const,
        rows: [...seededRows, trackSelection.createdDeckRow],
      };
    } else {
      nextDeck = {
        ...existingDeck,
        schemaVersion: 1 as const,
        rows: [...existingDeck.rows, trackSelection.createdDeckRow],
      };
    }
  }

  const updatedAtMs = Math.max(Date.now(), Date.parse(head.bundle.visual.updatedAt) + 1);
  const nextVisual: JoyProjectV1 = {
    ...head.bundle.visual,
    updatedAt: Number.isFinite(updatedAtMs) ? new Date(updatedAtMs).toISOString() : nowIso,
    assets: {
      ...head.bundle.visual.assets,
      [assetId]: head.bundle.visual.assets[assetId] ?? assetRecord,
    },
    compositions: {
      ...head.bundle.visual.compositions,
      [visualComp.id]: {
        ...visualComp,
        tracks: nextVisualTracks,
      },
    },
    ...(nextUniversalTimeline === undefined ? {} : { universalTimeline: nextUniversalTimeline }),
    ...(nextDeck === undefined ? {} : { timelineTrackDeck: nextDeck }),
    pluginData: {
      ...head.bundle.visual.pluginData,
      'joy.timelineElementKinds': {
        ...existingKinds,
        [clipId]: 'audio',
      },
      'joy.speech.takes': {
        ...existingTakes,
        [takeId]: {
          takeId,
          assetId,
          clipId,
          trackId: trackSelection.trackId,
          sha256: wavSha256,
          bytes: options.wavBytes.byteLength,
          modelId: options.modelId,
          voiceId: options.voiceId,
          language: options.language,
          executionMode: options.executionMode,
          textSha256,
          rationalStart: {
            frameIndex,
            frameRate: { num: frameRate.num, den: frameRate.den },
            startUs,
          },
          durationUs,
          channels: wavInfo.channels,
          sampleRate: wavInfo.sampleRate,
          createdAt: nowIso,
        },
      },
    },
  };

  const nextBundle: ProjectDocumentBundle = {
    ...head.bundle,
    timeline: nextTimeline,
    visual: nextVisual,
  };

  // Stage project-owned .bin and local_assets only after bundle validation succeeds,
  // with compensating cleanup if CAS commit fails.
  const writtenBin = writeProjectOwnedWavOriginal(databasePath, wavSha256, options.wavBytes);
  let insertedLocalAsset = false;
  try {
    insertedLocalAsset = registerSpeechLocalAsset(databasePath, {
      assetId,
      displayName,
      sha256: wavSha256,
      bytes: options.wavBytes.byteLength,
      originalPath: writtenBin.originalPath,
      createdAt: nowIso,
      durationUs: wavInfo.durationUs,
    });

    const store = new SqliteProjectHeadStore(databasePath);
    try {
      const receipt = store.commitWithUndo({
        projectId: options.projectId,
        requestKey,
        expectedRevision: head.revision,
        bundle: nextBundle,
        policyDigest: SPEECH_PLACEMENT_POLICY_DIGEST,
        operationDigest,
      });
      return {
        projectId: options.projectId,
        baseRevision: receipt.baseRevision,
        resultingRevision: receipt.resultingRevision,
        assetId,
        originalPath: writtenBin.originalPath,
        sha256: wavSha256,
        bytes: options.wavBytes.byteLength,
        durationUs,
        channels: wavInfo.channels,
        sampleRate: wavInfo.sampleRate,
        trackId: trackSelection.trackId,
        clipId,
        takeId,
        startUs,
        frameIndex,
        frameRate,
        replayed: false,
      };
    } finally {
      store.close();
    }
  } catch (error) {
    compensateStagedSpeechAsset(databasePath, {
      assetId,
      sha256: wavSha256,
      deleteLocalAssetRow: insertedLocalAsset,
      unlinkOriginalPath: writtenBin.createdNewFile ? writtenBin.originalPath : undefined,
    });
    throw error;
  }
}

function readStoredOperationReceipt(
  databasePath: string,
  lookup: {
    readonly projectId: string;
    readonly requestKey: string;
    readonly expectedRevision: string | null | undefined;
    readonly policyDigest: string;
    readonly operationDigest: string;
  },
): ProjectHeadReceipt | undefined {
  if (statSync(databasePath, { throwIfNoEntry: false }) === undefined) return undefined;
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const tableExists = (name: string) =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !==
      undefined;
    const keyDigest = sha256Text(lookup.requestKey);
    const policyHash = sha256Text(lookup.policyDigest);
    const opHash = sha256Text(lookup.operationDigest);

    if (tableExists('project_head_retired_requests')) {
      const retired = db
        .prepare(
          `SELECT base_revision, policy_digest_hash, operation_digest_hash
           FROM project_head_retired_requests WHERE project_id = ? AND request_key_digest = ?`,
        )
        .get(lookup.projectId, keyDigest) as
        | {
            readonly base_revision: string;
            readonly policy_digest_hash: string;
            readonly operation_digest_hash: string;
          }
        | undefined;
      if (retired !== undefined) {
        if (
          (lookup.expectedRevision !== undefined &&
            retired.base_revision !== lookup.expectedRevision) ||
          retired.policy_digest_hash !== policyHash ||
          retired.operation_digest_hash !== opHash
        ) {
          throw new ProjectHeadRequestConflictError();
        }
        throw new ProjectHeadRequestRetiredError();
      }
    }

    if (!tableExists('project_head_receipts')) return undefined;
    const row = db
      .prepare(
        `SELECT project_id, base_revision, policy_digest_hash, operation_digest_hash, resulting_revision
         FROM project_head_receipts WHERE project_id = ? AND request_key_digest = ?`,
      )
      .get(lookup.projectId, keyDigest) as
      | {
          readonly project_id: string;
          readonly base_revision: string | null;
          readonly policy_digest_hash: string;
          readonly operation_digest_hash: string;
          readonly resulting_revision: string;
        }
      | undefined;
    if (row === undefined) return undefined;
    if (
      (lookup.expectedRevision !== undefined && row.base_revision !== lookup.expectedRevision) ||
      row.policy_digest_hash !== policyHash ||
      row.operation_digest_hash !== opHash
    ) {
      throw new ProjectHeadRequestConflictError();
    }
    return {
      projectId: row.project_id,
      baseRevision: row.base_revision,
      resultingRevision: row.resulting_revision,
    };
  } finally {
    db.close();
  }
}

function resolveReplayedTrackId(
  visual: JoyProjectV1,
  takeId: string,
  clipId: string,
  fallbackTrackId: string | undefined,
): string {
  const takes = isJsonRecord(visual.pluginData['joy.speech.takes'])
    ? (visual.pluginData['joy.speech.takes'] as Record<string, JsonValue>)
    : undefined;
  const take = takes?.[takeId];
  if (isJsonRecord(take) && typeof take['trackId'] === 'string') {
    return take['trackId'];
  }
  const comp = visual.compositions[visual.rootCompositionId];
  const track = comp?.tracks.find((candidate) =>
    candidate.clips.some((clip) => clip.id === clipId),
  );
  return track?.id ?? fallbackTrackId ?? 'Audio-1';
}

function writeProjectOwnedWavOriginal(
  databasePath: string,
  sha256: string,
  wavBytes: Buffer,
): { readonly originalPath: string; readonly createdNewFile: boolean } {
  const dbDir = realpathSync(dirname(databasePath));
  const originalsDir = join(dbDir, 'media', 'originals');
  mkdirSync(originalsDir, { recursive: true });
  const dirStat = lstatSync(originalsDir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Project originals directory is invalid');
  }
  const targetPath = join(originalsDir, `${sha256}.bin`);
  if (existsSync(targetPath)) {
    const existingStat = lstatSync(targetPath);
    if (
      !existingStat.isFile() ||
      existingStat.isSymbolicLink() ||
      existingStat.size !== wavBytes.byteLength
    ) {
      throw new SpeechWorkerError(
        'SOURCE_UNAVAILABLE',
        'Existing project-owned audio original failed integrity validation',
      );
    }
    const existingSha = createHash('sha256').update(readFileSync(targetPath)).digest('hex');
    if (existingSha !== sha256) {
      throw new SpeechWorkerError(
        'SOURCE_UNAVAILABLE',
        'Existing project-owned audio original hash mismatch',
      );
    }
    return { originalPath: targetPath, createdNewFile: false };
  }

  const tempPath = join(originalsDir, `.joy-speech-${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, wavBytes, { flag: 'wx', mode: 0o600 });
    renameSync(tempPath, targetPath);
    return { originalPath: targetPath, createdNewFile: true };
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

function registerSpeechLocalAsset(
  databasePath: string,
  asset: {
    readonly assetId: string;
    readonly displayName: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly originalPath: string;
    readonly createdAt: string;
    readonly durationUs: number;
  },
): boolean {
  const db = new DatabaseSync(databasePath);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS local_assets (
      asset_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      display_name TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      stored_path TEXT,
      created_at TEXT NOT NULL,
      descriptor_json TEXT,
      internal INTEGER NOT NULL DEFAULT 0
    )`);
    const existing = db
      .prepare('SELECT sha256, bytes, internal FROM local_assets WHERE asset_id = ?')
      .get(asset.assetId) as
      { readonly sha256: string; readonly bytes: number; readonly internal: number } | undefined;
    const descriptorJson = JSON.stringify({
      mimeType: 'audio/wav',
      durationUs: asset.durationUs,
    });
    if (existing !== undefined) {
      if (
        existing.sha256 !== asset.sha256 ||
        existing.bytes !== asset.bytes ||
        existing.internal === 1
      ) {
        throw new SpeechWorkerError(
          'SOURCE_UNAVAILABLE',
          `Asset ID '${asset.assetId}' conflicts with incompatible local media`,
        );
      }
      db.prepare(
        'UPDATE local_assets SET kind = ?, display_name = ?, stored_path = ?, descriptor_json = ? WHERE asset_id = ?',
      ).run('audio', asset.displayName, asset.originalPath, descriptorJson, asset.assetId);
      db.exec('COMMIT');
      return false;
    }
    db.prepare(
      `INSERT INTO local_assets
         (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, descriptor_json, internal)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    ).run(
      asset.assetId,
      'audio',
      asset.displayName,
      asset.sha256,
      asset.bytes,
      asset.originalPath,
      asset.createdAt,
      descriptorJson,
    );
    db.exec('COMMIT');
    return true;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}

function compensateStagedSpeechAsset(
  databasePath: string,
  cleanup: {
    readonly assetId: string;
    readonly sha256: string;
    readonly deleteLocalAssetRow: boolean;
    readonly unlinkOriginalPath: string | undefined;
  },
): void {
  if (cleanup.deleteLocalAssetRow) {
    try {
      const db = new DatabaseSync(databasePath);
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        db.prepare(
          'DELETE FROM local_assets WHERE asset_id = ? AND sha256 = ? AND internal = 0',
        ).run(cleanup.assetId, cleanup.sha256);
      } finally {
        db.close();
      }
    } catch {
      /* Preserve primary commit error if cleanup fails. */
    }
  }
  if (cleanup.unlinkOriginalPath !== undefined) {
    try {
      rmSync(cleanup.unlinkOriginalPath, { force: true });
    } catch {
      /* Preserve primary commit error if unlink fails. */
    }
  }
}

function nextWithinTrackOrder(
  universalTimeline: UniversalTimelineDocument | undefined,
  compositionId: string,
  trackId: string,
  fallbackClipCount: number,
): number {
  if (universalTimeline === undefined) return fallbackClipCount;
  const orders = universalTimeline.items
    .filter((item) => item.compositionId === compositionId && item.trackId === trackId)
    .map((item) => item.withinTrackOrder);
  return orders.length === 0 ? 0 : Math.max(...orders) + 1;
}

function buildInitialDeckRowsFromProject(
  timeline: SpikeProject,
  visual: JoyProjectV1,
): NonNullable<JoyProjectV1['timelineTrackDeck']>['rows'][number][] {
  const rows: NonNullable<JoyProjectV1['timelineTrackDeck']>['rows'][number][] = [];
  const seen = new Set<string>();

  for (const [compositionId, visualComp] of Object.entries(visual.compositions)) {
    const classicComp = timeline.compositions[compositionId];
    const classicById = new Map((classicComp?.tracks ?? []).map((track) => [track.id, track]));

    for (const track of visualComp.tracks) {
      const key = `${compositionId}:${track.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const classic = classicById.get(track.id);
      const family: TimelineTrackFamily =
        track.family ?? classic?.family ?? (track.kind === 'audio' ? 'audio' : 'visual');
      rows.push({
        compositionId,
        trackId: track.id,
        family,
        name: track.name || classic?.name || track.id,
        order: track.order,
        enabled: track.enabled,
        locked: track.locked,
        ...(track.solo === undefined ? {} : { solo: track.solo }),
        ...(classic?.labelColor === undefined ? {} : { labelColor: classic.labelColor }),
      });
    }

    if (classicComp !== undefined) {
      for (const classic of classicComp.tracks) {
        const key = `${compositionId}:${classic.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const family: TimelineTrackFamily = classic.family ?? 'visual';
        rows.push({
          compositionId,
          trackId: classic.id,
          family,
          name: classic.name || classic.id,
          order: classic.order,
          enabled: classic.enabled,
          locked: classic.locked === true,
          ...(classic.solo === undefined ? {} : { solo: classic.solo }),
          ...(classic.labelColor === undefined ? {} : { labelColor: classic.labelColor }),
        });
      }
    }
  }

  return rows;
}

function selectOrCreateAudioTrack(
  timelineTracks: readonly Track[],
  visualTracks: readonly TrackV1[],
  deckRows: readonly NonNullable<JoyProjectV1['timelineTrackDeck']>['rows'][number][],
  universalTimeline: UniversalTimelineDocument | undefined,
  compositionId: string,
  startUs: number,
  durationUs: number,
  requestedTrackId: string | undefined,
): {
  readonly trackId: string;
  readonly withinTrackOrder: number;
  readonly createdClassicTrack?: Track;
  readonly createdVisualTrack?: TrackV1;
  readonly createdDeckRow?: NonNullable<JoyProjectV1['timelineTrackDeck']>['rows'][number];
} {
  const visualById = new Map(visualTracks.map((track) => [track.id, track]));
  const isAudioTrack = (classic: Track, visual: TrackV1 | undefined) =>
    classic.family === 'audio' || visual?.family === 'audio' || visual?.kind === 'audio';
  const hasOverlap = (
    clips: readonly { readonly startUs: number; readonly durationUs: number }[],
  ) =>
    clips.some(
      (clip) => startUs < clip.startUs + clip.durationUs && clip.startUs < startUs + durationUs,
    );

  if (requestedTrackId !== undefined) {
    const classic = timelineTracks.find((track) => track.id === requestedTrackId);
    const visual = visualById.get(requestedTrackId);
    if (classic === undefined || visual === undefined) {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Audio track '${requestedTrackId}' does not exist`,
      );
    }
    if (!isAudioTrack(classic, visual)) {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Target track '${requestedTrackId}' is not an audio track`,
      );
    }
    if (classic.locked === true || visual.locked) {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Target track '${requestedTrackId}' is locked`,
      );
    }
    if (hasOverlap(classic.clips) || hasOverlap(visual.clips)) {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Target track '${requestedTrackId}' overlaps an existing clip at ${startUs}us`,
      );
    }
    return {
      trackId: classic.id,
      withinTrackOrder: nextWithinTrackOrder(
        universalTimeline,
        compositionId,
        classic.id,
        classic.clips.length,
      ),
    };
  }

  for (const classic of timelineTracks) {
    const visual = visualById.get(classic.id);
    if (visual === undefined || !isAudioTrack(classic, visual)) continue;
    if (classic.locked === true || visual.locked) continue;
    if (hasOverlap(classic.clips) || hasOverlap(visual.clips)) continue;
    return {
      trackId: classic.id,
      withinTrackOrder: nextWithinTrackOrder(
        universalTimeline,
        compositionId,
        classic.id,
        classic.clips.length,
      ),
    };
  }

  const usedIds = new Set([
    ...timelineTracks.map((t) => t.id),
    ...visualTracks.map((t) => t.id),
    ...deckRows.map((row) => row.trackId),
  ]);
  let audioIndex = timelineTracks.filter((t) => isAudioTrack(t, visualById.get(t.id))).length + 1;
  while (usedIds.has(`Audio-${audioIndex}`)) audioIndex += 1;
  const trackId = `Audio-${audioIndex}`;
  const trackName = `Audio ${audioIndex}`;
  const order =
    Math.max(
      -1,
      ...timelineTracks.map((track) => track.order),
      ...visualTracks.map((track) => track.order),
      ...deckRows.filter((row) => row.compositionId === compositionId).map((row) => row.order),
    ) + 1;

  return {
    trackId,
    withinTrackOrder: nextWithinTrackOrder(universalTimeline, compositionId, trackId, 0),
    createdClassicTrack: {
      id: trackId,
      kind: 'video',
      family: 'audio',
      name: trackName,
      order,
      enabled: true,
      clips: [],
    },
    createdVisualTrack: {
      id: trackId,
      kind: 'audio',
      family: 'audio',
      name: trackName,
      order,
      enabled: true,
      locked: false,
      clips: [],
    },
    createdDeckRow: {
      compositionId,
      trackId,
      family: 'audio',
      name: trackName,
      order,
      enabled: true,
      locked: false,
    },
  };
}

function appendAudioUniversalTimelineItem(
  existing: UniversalTimelineDocument | undefined,
  item: {
    readonly clipId: string;
    readonly compositionId: string;
    readonly trackId: string;
    readonly startUs: number;
    readonly durationUs: number;
    readonly assetId: string;
    readonly withinTrackOrder: number;
  },
): UniversalTimelineDocument | undefined {
  if (existing === undefined) return undefined;
  return {
    ...existing,
    items: [
      ...existing.items,
      {
        id: item.clipId,
        compositionId: item.compositionId,
        trackId: item.trackId,
        elementKind: 'audio',
        startUs: item.startUs,
        durationUs: item.durationUs,
        source: { kind: 'asset', id: item.assetId },
        sourceInUs: 0,
        withinTrackOrder: item.withinTrackOrder,
      },
    ],
  };
}

function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isJsonRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
