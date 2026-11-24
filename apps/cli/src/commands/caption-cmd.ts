import { createHash } from 'node:crypto';
import { linkSync, rmSync } from 'node:fs';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { formatSrt, formatWebVtt } from '@joy-media/captions-core';
import {
  readSavedProjectHead,
  StaleProjectHeadError,
} from '@joy-media/project-persistence/desktop';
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

/** Exports the selected saved caption document using the Desktop formatters. */
export async function handleCaptionCommand(args: string[], flags: CliFlags): Promise<number> {
  try {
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
      (extension !== '.srt' && extension !== '.vtt') ||
      flags.replace ||
      flags.apply
    ) {
      throw usageFailure(
        'Use caption export --project <id> --clip <id> --output <file.srt|file.vtt>.',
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
        track.clips.filter((item) => item.kind === 'caption' && item.id === clip),
      ),
    );
    const target = matches.length === 1 ? matches[0] : undefined;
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

    const format = extension === '.srt' ? 'srt' : 'vtt';
    const bytes = Buffer.from(
      format === 'srt' ? formatSrt(document) : formatWebVtt(document),
      'utf8',
    );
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
    try {
      const pending = join(staging, 'captions');
      await writeFile(pending, bytes, { flag: 'wx', ...(signal === undefined ? {} : { signal }) });
      signal?.throwIfAborted();
      // One publication step, with no await between the cancellation check and the final link.
      linkSync(pending, output);
    } catch (error) {
      if (signal?.aborted === true) throw signal.reason;
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')
        throw new CommandFailure('OUTPUT_EXISTS', 'Choose a new caption output file.');
      throw new CommandFailure('CAPTION_EXPORT_FAILED', 'The caption export could not be saved.');
    } finally {
      try {
        rmSync(staging, { force: true, recursive: true });
      } catch {
        /* The user output is independently published. */
      }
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
        timeBase: 'clip-relative',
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
    return reportFailure(error, flags.json, 'caption export');
  }
}
