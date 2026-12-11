import { createHash } from 'node:crypto';
import { linkSync } from 'node:fs';
import { mkdtemp, open, realpath } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import {
  parseSrt,
  parseWebVtt,
  formatAss,
  formatSrt,
  formatWebVtt,
  segmentDisplayText,
} from '@joy-media/captions-core';
import {
  addClassicCaptionTimelinePlacement,
  normalizeUniversalTimeline,
} from '@joy-media/project-schema';
import {
  InvalidProjectHeadInputError,
  ProjectHeadRequestConflictError,
  SqliteProjectHeadStore,
  readSavedProjectHead,
  StaleProjectHeadError,
} from '@joy-media/project-persistence/desktop';
import { readBoundedEditPlanFile } from './edit-cmd.js';
import { canRepresentSubtitleTimes } from './caption-export-timing.js';
import {
  captureStageIdentity,
  cleanCaptionStage,
  stageIdentityFromStats,
  type StageIdentity,
} from './caption-stage-cleanup.js';
import type { CliFlags } from '../cli.js';
import { logSuccess } from '../utils/logger.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  reportFailure,
  usageFailure,
} from '../utils/project-loader.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
const MAX_CUE_QUERY_COUNT = 500;
const MAX_IMPORT_DURATION_US = 3 * 60 * 60 * 1_000_000;
const IMPORT_POLICY_DIGEST = createHash('sha256')
  .update('joy-caption-file-import-v1')
  .digest('hex');

/** Interchanges saved caption documents using the Desktop parsers and formatters. */
export async function handleCaptionCommand(args: string[], flags: CliFlags): Promise<number> {
  try {
    if (flags.timelineRelative === true && args[0] !== 'export')
      throw usageFailure('The --timeline-relative option is only available for caption export.');
    if (args[0] === 'cues') return queryCaptionCues(args.slice(1), flags);
    if (args[0] === 'import') return await importCaptionFile(args.slice(1), flags);
    if (args[0] === 'undo') return undoCaptionImport(args.slice(1), flags);
    const { project, clip, output: requestedOutput } = flags;
    const extension = extname(requestedOutput ?? '').toLowerCase();
    if (
      args.length !== 1 ||
      args[0] !== 'export' ||
      project === undefined ||
      !ID.test(project) ||
      clip === undefined ||
      !ID.test(clip) ||
      requestedOutput === undefined ||
      (extension !== '.srt' && extension !== '.vtt' && extension !== '.ass') ||
      flags.replace ||
      flags.apply
    ) {
      throw usageFailure(
        'Use caption export --project <id> --clip <id> --output <file.srt|file.vtt|file.ass>.',
      );
    }

    const database = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
    const head = readSavedProjectHead(database, project);
    if (head === undefined)
      throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
    if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision)
      throw new StaleProjectHeadError(head.revision);

    const visual = head.bundle.visual;
    const matches = Object.values(visual.compositions).flatMap((composition) =>
      composition.tracks.flatMap((track) =>
        track.clips.flatMap((item) =>
          item.kind === 'caption' && item.id === clip
            ? [{ item, compositionId: composition.id, trackId: track.id }]
            : [],
        ),
      ),
    );
    const match = matches.length === 1 ? matches[0] : undefined;
    const target = match?.item;
    if (target === undefined || target.kind !== 'caption')
      throw new CommandFailure(
        'CAPTION_CLIP_NOT_FOUND',
        'Choose one unambiguous saved caption clip.',
      );
    const document = visual.captionDocuments[target.captionDocumentId];
    if (document === undefined || document.segments.length === 0)
      throw new CommandFailure(
        'CAPTION_DOCUMENT_EMPTY',
        'The selected clip has no saved captions to export.',
      );

    let exportDocument = document;
    if (flags.timelineRelative === true) {
      if (match?.compositionId !== visual.rootCompositionId)
        throw new CommandFailure(
          'CAPTION_EXPORT_TIMELINE_SCOPE',
          'Timeline-relative export supports caption clips on the root timeline only.',
        );
      const matchingItems = normalizeUniversalTimeline(visual).document.items.filter(
        (item) => item.id === target.id,
      );
      const canonical = matchingItems[0];
      if (
        matchingItems.length !== 1 ||
        canonical === undefined ||
        canonical.compositionId !== match.compositionId ||
        canonical.trackId !== match.trackId ||
        canonical.elementKind !== 'caption' ||
        canonical.source.kind !== 'caption' ||
        canonical.source.id !== target.captionDocumentId ||
        canonical.startUs !== target.startUs ||
        canonical.durationUs !== target.durationUs
      )
        throw new CommandFailure(
          'CAPTION_EXPORT_TIMELINE_SCOPE',
          'The saved caption clip and universal timeline binding disagree.',
        );
      if (
        !Number.isSafeInteger(target.startUs) ||
        target.startUs < 0 ||
        !Number.isSafeInteger(target.durationUs) ||
        target.durationUs <= 0
      )
        throw new CommandFailure(
          'CAPTION_EXPORT_TIMING_INVALID',
          'The saved caption clip has an invalid time range.',
        );
      const segments = document.segments.map((segment) => {
        const startUs = target.startUs + segment.startUs;
        const endUs = target.startUs + segment.endUs;
        if (
          !Number.isSafeInteger(segment.startUs) ||
          !Number.isSafeInteger(segment.endUs) ||
          segment.startUs < 0 ||
          segment.endUs <= segment.startUs ||
          segment.endUs > target.durationUs ||
          !Number.isSafeInteger(startUs) ||
          !Number.isSafeInteger(endUs) ||
          Math.round(endUs / 1_000) >= 360_000_000 ||
          Math.round(endUs / 1_000) <= Math.round(startUs / 1_000)
        )
          throw new CommandFailure(
            'CAPTION_EXPORT_TIMING_INVALID',
            'A caption cue is outside the clip or cannot be represented at subtitle millisecond precision.',
          );
        return { ...segment, startUs, endUs };
      });
      exportDocument = { ...document, segments };
    }
    if (!canRepresentSubtitleTimes(exportDocument.segments))
      throw new CommandFailure(
        'CAPTION_EXPORT_TIMING_INVALID',
        'A caption cue cannot be represented at subtitle millisecond precision.',
      );
    const format = extension === '.srt' ? 'srt' : extension === '.vtt' ? 'vtt' : 'ass';
    let formattedText: string;
    try {
      formattedText =
        format === 'srt'
          ? formatSrt(exportDocument)
          : format === 'vtt'
            ? formatWebVtt(exportDocument)
            : formatAss(exportDocument);
    } catch (error) {
      if (format !== 'ass') throw error;
      throw new CommandFailure(
        'CAPTION_EXPORT_ASS_UNREPRESENTABLE',
        error instanceof Error
          ? error.message
          : 'The saved captions cannot be represented in ASS format.',
      );
    }
    const bytes = Buffer.from(formattedText, 'utf8');
    if (bytes.length > MAX_EXPORT_BYTES)
      throw new CommandFailure(
        'CAPTION_EXPORT_LIMIT',
        'The caption export exceeds the supported size limit.',
      );

    const signal = flags.machine?.signal;
    signal?.throwIfAborted();
    const requestedPath = resolve(requestedOutput);
    const parent = await realpath(dirname(requestedPath)).catch(() => undefined);
    if (parent === undefined)
      throw new CommandFailure('INVALID_OUTPUT', 'Choose an existing output directory.');
    const output = join(parent, basename(requestedPath));
    const staging = await mkdtemp(join(parent, '.joy-caption-')).catch(() => undefined);
    if (staging === undefined)
      throw new CommandFailure('CAPTION_EXPORT_FAILED', 'The caption export could not be staged.');
    const directoryIdentity = captureStageIdentity(staging, 'directory');
    let stagedIdentity: StageIdentity | undefined;
    try {
      const pending = join(staging, 'captions');
      const handle = await open(pending, 'wx');
      try {
        stagedIdentity = stageIdentityFromStats(await handle.stat({ bigint: true }), 'file');
        await handle.writeFile(bytes, signal === undefined ? {} : { signal });
      } finally {
        await handle.close();
      }
      signal?.throwIfAborted();
      // One publication step, with no await between the cancellation check and the final link.
      linkSync(pending, output);
    } catch (error) {
      if (signal?.aborted === true) throw signal.reason;
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')
        throw new CommandFailure('OUTPUT_EXISTS', 'Choose a new caption output file.');
      throw new CommandFailure('CAPTION_EXPORT_FAILED', 'The caption export could not be saved.');
    } finally {
      cleanCaptionStage(staging, directoryIdentity, stagedIdentity);
    }

    if (flags.json) {
      emitJson({
        version: 1,
        kind: 'caption-exported',
        projectId: project,
        revision: head.revision,
        clipId: target.id,
        documentId: document.id,
        format,
        timeBase: flags.timelineRelative === true ? 'timeline-relative' : 'clip-relative',
        cueCount: document.segments.length,
        output,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    } else
      logSuccess(`Saved ${document.segments.length} ${format.toUpperCase()} cues to ${output}.`);
    return 0;
  } catch (error) {
    if (flags.machine?.signal.aborted === true) throw flags.machine.signal.reason;
    if (error instanceof StaleProjectHeadError && flags.json) {
      emitJson({ type: 'error', code: error.code, currentRevision: error.currentRevision });
      return 1;
    }
    const action =
      args[0] === 'import' || args[0] === 'undo' || args[0] === 'cues' ? args[0] : 'export';
    return reportFailure(error, flags.json, `caption ${action}`);
  }
}

function queryCaptionCues(args: string[], flags: CliFlags): number {
  const { project, clip } = flags;
  if (
    args.length !== 0 ||
    project === undefined ||
    !ID.test(project) ||
    clip === undefined ||
    !ID.test(clip) ||
    flags.apply ||
    flags.output !== undefined ||
    flags.replace ||
    flags.limit !== undefined ||
    flags.cursor !== undefined ||
    flags.track !== undefined ||
    flags.composition !== undefined ||
    flags.start !== undefined ||
    flags.end !== undefined
  ) {
    throw usageFailure(
      'Use caption cues --project <id> --clip <caption-clip-id> [--expected-revision <revision>].',
    );
  }

  const database = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
  let head;
  try {
    head = readSavedProjectHead(database, project);
  } catch {
    throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be read.');
  }
  if (head === undefined)
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
  if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision)
    throw new StaleProjectHeadError(head.revision);

  const visual = head.bundle.visual;
  const matches = Object.values(visual.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips
        .filter((item) => item.kind === 'caption' && item.id === clip)
        .map((item) => ({ composition, track, clip: item })),
    ),
  );
  if (matches.length !== 1)
    throw new CommandFailure(
      matches.length === 0 ? 'CAPTION_CLIP_NOT_FOUND' : 'CAPTION_CLIP_AMBIGUOUS',
      matches.length === 0
        ? 'No saved caption clip matches that ID.'
        : 'Choose one unambiguous saved caption clip ID.',
    );
  const target = matches[0]!.clip;
  if (target.kind !== 'caption' || matches[0]!.track.kind !== 'caption')
    throw new CommandFailure(
      'CAPTION_SCOPE_INVALID',
      'The selected clip is not on a caption track.',
    );
  const documentReferences = Object.values(visual.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips.filter(
        (item) => item.kind === 'caption' && item.captionDocumentId === target.captionDocumentId,
      ),
    ),
  );
  if (documentReferences.length !== 1)
    throw new CommandFailure(
      'CAPTION_DOCUMENT_AMBIGUOUS',
      'The selected caption document is shared by more than one clip.',
    );
  const document = visual.captionDocuments[target.captionDocumentId];
  if (document === undefined || document.id !== target.captionDocumentId)
    throw new CommandFailure('CAPTION_DOCUMENT_NOT_FOUND', 'The caption document is unavailable.');
  if (document.segments.length > MAX_CUE_QUERY_COUNT)
    throw new CommandFailure(
      'CAPTION_CUE_LIMIT',
      `The caption document exceeds the ${MAX_CUE_QUERY_COUNT}-cue inspection limit.`,
    );
  const cues = document.segments.map((segment) => {
    if (
      !Number.isSafeInteger(segment.startUs) ||
      !Number.isSafeInteger(segment.endUs) ||
      segment.startUs < 0 ||
      segment.startUs >= segment.endUs ||
      segment.endUs > target.durationUs
    )
      throw new CommandFailure(
        'CAPTION_CUE_TIMING_INVALID',
        `Cue "${segment.id}" has invalid clip-relative timing.`,
      );
    return {
      id: segment.id,
      startUs: segment.startUs,
      endUs: segment.endUs,
      text: segmentDisplayText(document, segment),
    };
  });
  if (flags.json)
    emitJson({
      version: 1,
      kind: 'caption-cues',
      projectId: project,
      baseRevision: head.revision,
      compositionId: matches[0]!.composition.id,
      clipId: target.id,
      documentId: document.id,
      timeBase: 'clip-relative',
      timeUnit: 'microseconds',
      cueCount: cues.length,
      cues,
    });
  else {
    for (const cue of cues) logSuccess(`${cue.id} ${cue.startUs}–${cue.endUs} μs ${cue.text}`);
    logSuccess(`${cues.length} cues · clip-relative · revision ${head.revision}`);
  }
  return 0;
}

async function importCaptionFile(args: string[], flags: CliFlags): Promise<number> {
  const source = args[0];
  const projectId = flags.project;
  const extension = extname(source ?? '').toLowerCase();
  const start = flags.start;
  const requestKey = flags.idempotencyKey;
  const expectedRevision = flags.expectedRevision;
  if (
    args.length !== 1 ||
    source === undefined ||
    projectId === undefined ||
    !ID.test(projectId) ||
    (extension !== '.srt' && extension !== '.vtt') ||
    start === undefined ||
    !Number.isFinite(start) ||
    start < 0 ||
    start > 86_400 ||
    expectedRevision === undefined ||
    expectedRevision.length === 0 ||
    requestKey === undefined ||
    !ID.test(requestKey) ||
    flags.clip !== undefined ||
    flags.output !== undefined ||
    flags.replace ||
    !flags.apply
  ) {
    throw usageFailure(
      'Use caption import <file.srt|file.vtt> --project <id> --start <sec> --expected-revision <rev> --idempotency-key <key> --apply.',
    );
  }

  // The explicit approval and request identity are checked before file or database access.
  let sourceBytes: Uint8Array;
  try {
    sourceBytes = readBoundedEditPlanFile(source, MAX_EXPORT_BYTES);
  } catch {
    throw new CommandFailure(
      'CAPTION_IMPORT_FILE_INVALID',
      'Choose a regular UTF-8 SRT or WebVTT file no larger than 8 MiB.',
    );
  }
  if (sourceBytes.byteLength === 0)
    throw new CommandFailure('CAPTION_IMPORT_EMPTY', 'The caption file is empty.');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(sourceBytes).replace(/^\uFEFF/u, '');
  } catch {
    throw new CommandFailure('CAPTION_IMPORT_ENCODING', 'Use a valid UTF-8 caption file.');
  }
  const hasWebVttHeader = /^WEBVTT(?:[ \t].*)?(?:\r?\n|$)/u.test(text);
  if ((extension === '.vtt') !== hasWebVttHeader)
    throw new CommandFailure(
      'CAPTION_IMPORT_INVALID',
      'The caption content does not match its file format.',
    );
  const inputDigest = createHash('sha256').update(sourceBytes).digest('hex');
  const startUs = Math.round(start * 1_000_000);
  const suffix = createHash('sha256').update(requestKey).digest('hex').slice(0, 32);
  const documentId = `caption-${suffix}`;
  const clipId = `caption-clip-${suffix}`;
  const parsed =
    extension === '.srt' ? parseSrt(text, { documentId }) : parseWebVtt(text, { documentId });
  if (parsed.diagnostics.length > 0 || parsed.document.segments.length === 0)
    throw new CommandFailure(
      'CAPTION_IMPORT_INVALID',
      'The caption file contains invalid or empty cues.',
    );
  const durationUs = parsed.document.segments.reduce(
    (max, segment) => Math.max(max, segment.endUs),
    0,
  );
  if (
    durationUs <= 0 ||
    durationUs > MAX_IMPORT_DURATION_US ||
    startUs + durationUs > Number.MAX_SAFE_INTEGER
  )
    throw new CommandFailure(
      'CAPTION_IMPORT_DURATION_LIMIT',
      'Caption duration exceeds the supported three-hour limit.',
    );

  const database = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
  const head = readSavedProjectHead(database, projectId);
  if (head === undefined)
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
  const operationDigest = createHash('sha256')
    .update(
      JSON.stringify({ version: 1, projectId, startUs, format: extension.slice(1), inputDigest }),
    )
    .digest('hex');
  const identity = {
    projectId,
    requestKey,
    expectedRevision,
    policyDigest: IMPORT_POLICY_DIGEST,
    operationDigest,
  };
  const resultMetadata = {
    version: 1,
    kind: 'caption-imported',
    projectId,
    clipId,
    documentId,
    cueCount: parsed.document.segments.length,
    durationUs,
  };
  let store: SqliteProjectHeadStore | undefined;
  try {
    store = new SqliteProjectHeadStore(database);
    const previous = store.readOperationReceipt(identity);
    if (previous !== undefined) {
      if (flags.json)
        emitJson({
          ...resultMetadata,
          baseRevision: previous.baseRevision,
          resultingRevision: previous.resultingRevision,
          replayed: true,
        });
      else logSuccess(`Caption import already saved at revision ${previous.resultingRevision}.`);
      return 0;
    }
    if (head.revision !== expectedRevision) throw new StaleProjectHeadError(head.revision);

    const visual = head.bundle.visual;
    const root = visual.compositions[visual.rootCompositionId];
    const captionTracks = root?.tracks.filter((track) => track.kind === 'caption') ?? [];
    if (root === undefined || captionTracks.length !== 1 || captionTracks[0]!.locked)
      throw new CommandFailure(
        'CAPTION_IMPORT_TOPOLOGY_UNSUPPORTED',
        'Import requires one unlocked root caption track.',
      );
    const track = captionTracks[0]!;
    const endUs = startUs + durationUs;
    if (
      track.clips.some(
        (clip) =>
          clip.kind === 'caption' &&
          startUs < clip.startUs + clip.durationUs &&
          clip.startUs < endUs,
      )
    )
      throw new CommandFailure(
        'CAPTION_IMPORT_OVERLAP',
        'The import would overlap an existing caption clip.',
      );
    const universalTimeline = normalizeUniversalTimeline(visual).document;
    if (
      visual.captionDocuments[documentId] !== undefined ||
      universalTimeline.items.some((item) => item.id === clipId)
    )
      throw new CommandFailure(
        'CAPTION_IMPORT_ID_COLLISION',
        'This import key is already used by different caption data.',
      );

    const visualWithCaption: typeof visual = {
      ...visual,
      captionDocuments: { ...visual.captionDocuments, [documentId]: parsed.document },
      compositions: {
        ...visual.compositions,
        [root.id]: {
          ...root,
          tracks: root.tracks.map((candidate) =>
            candidate.id === track.id
              ? {
                  ...candidate,
                  clips: [
                    ...candidate.clips,
                    {
                      kind: 'caption' as const,
                      id: clipId,
                      startUs,
                      durationUs,
                      captionDocumentId: documentId,
                    },
                  ],
                }
              : candidate,
          ),
        },
      },
    };
    let placement: ReturnType<typeof addClassicCaptionTimelinePlacement>;
    try {
      placement = addClassicCaptionTimelinePlacement({
        timeline: head.bundle.timeline,
        project: visualWithCaption,
        clipId,
        documentId,
        controllerId: `caption-controller-${suffix}`,
        trackId: `Captions-${suffix}`,
        startUs,
        durationUs,
      });
    } catch {
      throw new CommandFailure(
        'CAPTION_IMPORT_TOPOLOGY_UNSUPPORTED',
        'Import could not create a safe Classic caption lane for this project.',
      );
    }
    const bundle = {
      ...head.bundle,
      timeline: placement.timeline,
      visual: {
        ...placement.project,
        ...(placement.project.pluginData['joy.captions.burnIn'] === undefined
          ? {
              pluginData: {
                ...placement.project.pluginData,
                'joy.captions.burnIn': true,
              },
            }
          : {}),
      },
    };
    flags.machine?.signal.throwIfAborted();
    const receipt = store.commitWithUndo({ ...identity, bundle });
    if (flags.json)
      emitJson({
        ...resultMetadata,
        baseRevision: receipt.baseRevision,
        resultingRevision: receipt.resultingRevision,
        replayed: false,
      });
    else
      logSuccess(
        `Imported ${parsed.document.segments.length} caption cues at revision ${receipt.resultingRevision}.`,
      );
    return 0;
  } catch (error) {
    if (error instanceof StaleProjectHeadError && flags.json) {
      emitJson({ type: 'error', code: error.code, currentRevision: error.currentRevision });
      return 1;
    }
    if (
      error instanceof ProjectHeadRequestConflictError ||
      error instanceof InvalidProjectHeadInputError
    )
      throw new CommandFailure(error.code, error.message);
    throw error;
  } finally {
    store?.close();
  }
}

function undoCaptionImport(args: string[], flags: CliFlags): number {
  const { project: projectId, idempotencyKey, expectedRevision } = flags;
  if (
    args.length !== 0 ||
    projectId === undefined ||
    !ID.test(projectId) ||
    idempotencyKey === undefined ||
    !ID.test(idempotencyKey) ||
    expectedRevision === undefined ||
    expectedRevision.length === 0 ||
    flags.start !== undefined ||
    flags.clip !== undefined ||
    flags.output !== undefined ||
    flags.replace ||
    !flags.apply
  )
    throw usageFailure(
      'Use caption undo --project <id> --expected-revision <import-result-rev> --idempotency-key <import-key> --apply.',
    );

  const database = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
  const head = readSavedProjectHead(database, projectId);
  if (head === undefined)
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
  const store = new SqliteProjectHeadStore(database);
  try {
    const imported = store.readReceipt(projectId, idempotencyKey, IMPORT_POLICY_DIGEST);
    if (imported === undefined)
      throw new CommandFailure(
        'CAPTION_IMPORT_NOT_FOUND',
        'No committed caption import matches this project and key.',
      );
    if (imported.resultingRevision !== expectedRevision)
      throw new StaleProjectHeadError(head.revision);
    const identity = {
      projectId,
      requestKey: `caption-undo:${createHash('sha256').update(idempotencyKey).digest('hex')}`,
      expectedRevision,
      policyDigest: 'joy-caption-file-import-undo-v1',
      operationDigest: createHash('sha256').update(JSON.stringify(imported)).digest('hex'),
    };
    let receipt = store.readOperationReceipt(identity);
    if (receipt === undefined) {
      if (head.revision !== expectedRevision) throw new StaleProjectHeadError(head.revision);
      const inverse = store.readUndoHead(projectId, expectedRevision);
      if (inverse !== undefined && inverse.revision === imported.baseRevision) {
        flags.machine?.signal.throwIfAborted();
        receipt = store.commit({ ...identity, bundle: inverse.bundle });
      } else {
        receipt = store.readOperationReceipt(identity);
        if (receipt === undefined) {
          const current = store.inspectHead(projectId);
          if (current.kind !== 'found' || current.revision !== expectedRevision)
            throw new StaleProjectHeadError(current.kind === 'found' ? current.revision : null);
          throw new CommandFailure(
            'CAPTION_UNDO_UNAVAILABLE',
            'The saved caption import has no matching undo snapshot.',
          );
        }
      }
    }
    if (flags.json) emitJson({ version: 1, kind: 'caption-import-undone', receipt });
    else logSuccess(`Caption import undone at revision ${receipt.resultingRevision}.`);
    return 0;
  } catch (error) {
    if (
      error instanceof ProjectHeadRequestConflictError ||
      error instanceof InvalidProjectHeadInputError
    )
      throw new CommandFailure(error.code, error.message);
    throw error;
  } finally {
    store.close();
  }
}
