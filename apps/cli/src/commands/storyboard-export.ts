import { createHash } from 'node:crypto';
import { link, lstat, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  captureProjectFolderBinding,
  openProjectFolder,
  readSavedProjectHead,
  readSavedProjectLifecycleFromDatabase,
  sameProjectFolderBinding,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import { logError, logSuccess, printJson } from '../utils/logger.js';
import { folderProfile, openSelectedFolder } from '../utils/project-folder-route.js';
import { resolveWindowsRenderRuntime } from '../utils/windows-render-runtime.js';
import { sampleSavedProjectFrame, type SavedFrameFolderScope } from './monitor-frame.js';
import { runHeadlessRenderer } from './render-encode.js';
import { buildStoryboardPdfHtml, buildStoryboardPptx } from './storyboard-document.js';

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const MAX_RENDER_RECEIPT_BYTES = 8 * 1024;
const MAX_STORYBOARD_HTML_BYTES = 90 * 1024 * 1024;
const MAX_STORYBOARD_PNG_BYTES = 64 * 1024 * 1024;
const MAX_STORYBOARD_PIXELS = 1920 * 1080;
const MAX_STORYBOARD_PDF_BYTES = 128 * 1024 * 1024;

class StoryboardExportError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

interface StoryboardPdfReceipt {
  readonly version: 1;
  readonly kind: 'storyboard-pdf';
  readonly projectId: string;
  readonly revision: string;
  readonly bytes: number;
  readonly sha256: string;
}

interface ParsedMoment {
  readonly timeUs: number;
  readonly label: string;
}

/** Export selected saved-project moments as one verified, no-clobber review document. */
export async function handleRenderStoryboardCommand(
  args: string[],
  flags: CliFlags,
): Promise<number> {
  const controller = flags.machine === undefined ? new AbortController() : undefined;
  const owner = (signal: NodeJS.Signals) => {
    if (controller && !controller.signal.aborted) {
      controller.abort(
        new StoryboardExportError(
          'cancelled',
          'The storyboard export was stopped before publication.',
          signal === 'SIGTERM' ? 143 : 130,
        ),
      );
    }
  };
  if (controller) {
    process.on('SIGINT', owner);
    process.on('SIGTERM', owner);
  }
  const signal = flags.machine?.signal ?? controller?.signal;
  try {
    const result = await exportStoryboard(args, flags, signal);
    if (flags.json) printJson(result);
    else
      logSuccess(
        `Exported ${result.moments.length} saved moments to ${result.output} (${result.sha256}).`,
      );
    return 0;
  } catch (error) {
    const cause =
      signal?.aborted && signal.reason instanceof StoryboardExportError ? signal.reason : error;
    const failure =
      cause instanceof StoryboardExportError
        ? cause
        : cause instanceof Error && cause.message.length <= 240
          ? new StoryboardExportError('storyboard_failed', cause.message)
          : new StoryboardExportError(
              'storyboard_failed',
              'The storyboard could not be verified or published.',
            );
    if (flags.json)
      printJson({ version: 1, kind: 'error', code: failure.code, message: failure.message });
    else logError(failure.message);
    return failure.exitCode;
  } finally {
    if (controller) {
      process.off('SIGINT', owner);
      process.off('SIGTERM', owner);
    }
  }
}

async function exportStoryboard(args: string[], flags: CliFlags, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const outputName = flags.output;
  const extension = outputName === undefined ? '' : extname(outputName).toLowerCase();
  const format = extension === '.pdf' ? 'pdf' : extension === '.pptx' ? 'pptx' : undefined;
  const moments = flags.moments === undefined ? undefined : parseMoments(flags.moments);
  if (
    args.length !== 0 ||
    flags.project === undefined ||
    !PROJECT_ID.test(flags.project) ||
    format === undefined ||
    moments === undefined ||
    flags.replace ||
    flags.apply ||
    flags.preset !== undefined ||
    flags.concurrency !== undefined ||
    flags.allowMissing ||
    flags.start !== undefined ||
    flags.end !== undefined ||
    flags.duration !== undefined ||
    flags.at !== undefined ||
    flags.bus !== undefined ||
    flags.clip !== undefined ||
    flags.track !== undefined ||
    flags.bundle !== undefined ||
    flags.out !== undefined ||
    flags.idempotencyKey !== undefined
  )
    throw new StoryboardExportError(
      'usage',
      'Use render storyboard --project <saved-id> --moments <seconds,...> --output <new.pdf|new.pptx> [--expected-revision <revision>].',
      2,
    );

  const requestedOutput = resolve(outputName!);
  const outputDirectory = await realpath(dirname(requestedOutput)).catch(() => undefined);
  if (outputDirectory === undefined)
    throw new StoryboardExportError('invalid_output', 'The output directory does not exist.');
  const output = join(outputDirectory, basename(requestedOutput));
  if ((await outputState(output)) !== 'missing')
    throw new StoryboardExportError(
      'output_exists',
      'Choose a new PDF or PPTX path; storyboard exports never overwrite.',
    );

  let databasePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  let folderScope: SavedFrameFolderScope | undefined;
  let head: ReturnType<typeof readSavedProjectHead>;
  const selected = await openSelectedFolder(
    folderProfile(databasePath).catalogPath,
    flags.project,
    flags.projectFolder,
    'read-only',
  );
  if (selected !== undefined) {
    try {
      const binding = captureProjectFolderBinding(selected);
      if (!binding.ok)
        throw new StoryboardExportError(
          'project_folder_changed',
          'The selected saved project folder changed.',
        );
      const lifecycle = await withProjectFolderOperation(selected, flags.project, false, (db) =>
        readSavedProjectLifecycleFromDatabase(db, flags.project!),
      );
      if (!lifecycle.ok || lifecycle.value.kind !== 'found' || lifecycle.value.state !== 'active')
        throw new StoryboardExportError(
          'project_missing',
          'An active saved folder project was not found.',
        );
      folderScope = { root: selected.root, binding: binding.value };
      head = lifecycle.value.head;
    } finally {
      await selected.close();
    }
  } else {
    databasePath = await realpath(databasePath).catch(() => {
      throw new StoryboardExportError(
        'project_missing',
        'The saved local project could not be found.',
      );
    });
    head = readSavedProjectHead(databasePath, flags.project);
  }
  if (head === undefined)
    throw new StoryboardExportError('project_missing', 'The saved local project was not found.');
  if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision)
    throw new StoryboardExportError(
      'project_head_stale',
      'The saved project changed; choose its current revision.',
    );
  if (folderScope !== undefined) {
    const folderRoot = await realpath(folderScope.root);
    assertOutsideFolder(folderRoot, outputDirectory);
    assertOutsideFolder(folderRoot, output);
  }
  const revision = head.revision;
  const root = head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId];
  const visualRoot = head.bundle.visual.compositions[head.bundle.visual.rootCompositionId];
  if (root === undefined || visualRoot === undefined)
    throw new StoryboardExportError('composition_missing', 'The saved composition was not found.');
  if (
    !Number.isSafeInteger(visualRoot.width) ||
    !Number.isSafeInteger(visualRoot.height) ||
    visualRoot.width * visualRoot.height > MAX_STORYBOARD_PIXELS
  )
    throw new StoryboardExportError(
      'unsupported_canvas',
      'Storyboard export supports saved compositions up to 1920×1080 pixels.',
    );
  for (const moment of moments) {
    if (moment.timeUs >= root.durationUs)
      throw new StoryboardExportError(
        'moment_invalid',
        `Moment ${moment.label}s is outside the saved composition.`,
      );
  }

  const runtime = resolveWindowsRenderRuntime(import.meta.url);
  if (format === 'pdf' && runtime === undefined)
    throw new StoryboardExportError(
      'renderer_unavailable',
      'The hidden PDF renderer is unavailable in this JOY Media package.',
    );

  const work = await mkdtemp(join(outputDirectory, '.joy-storyboard-'));
  try {
    const shots: Array<{ readonly timeUs: number; readonly png: Buffer; readonly sha256: string }> =
      [];
    let totalPngBytes = 0;
    for (let index = 0; index < moments.length; index += 1) {
      signal?.throwIfAborted();
      const moment = moments[index]!;
      const framePath = join(work, `shot-${String(index + 1).padStart(2, '0')}.png`);
      const receipt = await sampleSavedProjectFrame(
        ['frame'],
        {
          ...flags,
          project: flags.project,
          expectedRevision: revision,
          start: moment.timeUs / 1_000_000,
          output: framePath,
        },
        signal,
        folderScope,
      );
      if (
        receipt.revision !== revision ||
        receipt.timeUs !== moment.timeUs ||
        !SHA256.test(receipt.sha256)
      )
        throw new StoryboardExportError(
          'frame_invalid',
          'A captured frame did not match the selected saved revision.',
        );
      totalPngBytes += receipt.bytes;
      if (totalPngBytes > MAX_STORYBOARD_PNG_BYTES)
        throw new StoryboardExportError(
          'invalid_artifact',
          'Storyboard PNGs exceed the 64 MiB total size limit.',
        );
      const png = await readFile(framePath);
      if (
        png.byteLength !== receipt.bytes ||
        createHash('sha256').update(png).digest('hex') !== receipt.sha256
      )
        throw new StoryboardExportError(
          'frame_invalid',
          'A captured PNG changed before document generation.',
        );
      shots.push({ timeUs: moment.timeUs, png, sha256: receipt.sha256 });
    }

    signal?.throwIfAborted();
    await assertCurrentRevision(databasePath, flags.project, revision, folderScope);
    const document = {
      projectId: flags.project,
      projectTitle: head.bundle.visual.title,
      revision,
      width: visualRoot.width,
      height: visualRoot.height,
      shots,
    };
    let artifact: Buffer;
    let sha256: string;
    let verification: Record<string, unknown>;
    if (format === 'pdf') {
      const html = Buffer.from(buildStoryboardPdfHtml(document), 'utf8');
      if (html.byteLength > MAX_STORYBOARD_HTML_BYTES)
        throw new StoryboardExportError(
          'invalid_artifact',
          'The storyboard HTML exceeds its 90 MiB limit.',
        );
      const htmlPath = join(work, 'storyboard.html');
      await writeFile(htmlPath, html, { flag: 'wx' });
      const htmlSha256 = createHash('sha256').update(html).digest('hex');
      const requestPath = join(work, 'request.json');
      await writeFile(
        requestPath,
        JSON.stringify({
          version: 1,
          kind: 'storyboard-pdf',
          databasePath,
          ...(folderScope === undefined ? {} : { folder: folderScope }),
          projectId: flags.project,
          expectedRevision: revision,
          htmlPath,
          htmlBytes: html.byteLength,
          htmlSha256,
        }),
        { flag: 'wx' },
      );
      const exit = await runHeadlessRenderer(runtime!, requestPath, signal);
      const receiptPath = join(work, 'result.json');
      const receiptStats = await stat(receiptPath).catch(() => undefined);
      if (!receiptStats?.isFile() || receiptStats.size > MAX_RENDER_RECEIPT_BYTES)
        throw new StoryboardExportError(
          'renderer_failed',
          'The hidden PDF renderer exited without writing its result receipt.',
        );
      const receiptValue: unknown = JSON.parse(await readFile(receiptPath, 'utf8'));
      if (exit !== 0) {
        const message =
          isRecord(receiptValue) && typeof receiptValue.message === 'string'
            ? receiptValue.message.slice(0, 240)
            : 'The hidden PDF renderer stopped before producing a verified PDF.';
        throw new StoryboardExportError('renderer_failed', message);
      }
      if (!isStoryboardPdfReceipt(receiptValue))
        throw new StoryboardExportError(
          'renderer_failed',
          isRecord(receiptValue) && typeof receiptValue.message === 'string'
            ? receiptValue.message.slice(0, 240)
            : 'The hidden PDF renderer returned an invalid result receipt.',
        );
      if (receiptValue.projectId !== flags.project || receiptValue.revision !== revision)
        throw new StoryboardExportError(
          'project_head_stale',
          'The saved project changed during PDF rendering.',
        );
      artifact = await readFile(join(work, 'storyboard.pdf'));
      sha256 = createHash('sha256').update(artifact).digest('hex');
      if (
        artifact.byteLength !== receiptValue.bytes ||
        sha256 !== receiptValue.sha256 ||
        artifact.byteLength > MAX_STORYBOARD_PDF_BYTES ||
        !artifact.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
        !artifact.includes(Buffer.from('%%EOF'))
      )
        throw new StoryboardExportError(
          'invalid_artifact',
          'The hidden renderer returned an invalid PDF.',
        );
      verification = { format: 'pdf', pages: moments.length, landscape: true, imagesDecoded: true };
    } else {
      const deck = buildStoryboardPptx(document);
      artifact = Buffer.from(deck.bytes);
      sha256 = deck.sha256;
      verification = {
        format: 'pptx',
        slides: deck.shotCount,
        landscape: true,
        originalPngs: deck.sourcePngSha256,
        entries: deck.entries.length,
      };
    }

    signal?.throwIfAborted();
    await assertCurrentRevision(databasePath, flags.project, revision, folderScope);
    const staged = join(work, format === 'pdf' ? 'verified.pdf' : 'verified.pptx');
    await writeFile(staged, artifact, { flag: 'wx' });
    const stagedBytes = await readFile(staged);
    const stagedSha256 = createHash('sha256').update(stagedBytes).digest('hex');
    if (stagedBytes.byteLength !== artifact.byteLength || stagedSha256 !== sha256)
      throw new StoryboardExportError(
        'invalid_artifact',
        'The staged storyboard changed before publication.',
      );
    signal?.throwIfAborted();
    await assertCurrentRevision(databasePath, flags.project, revision, folderScope);
    if (flags.machine?.claimPublication?.() === false)
      throw new StoryboardExportError(
        'cancelled',
        'The storyboard export ended before publication was authorized.',
        130,
      );
    try {
      await link(staged, output);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new StoryboardExportError(
          'output_exists',
          'Choose a new PDF or PPTX path; storyboard exports never overwrite.',
        );
      throw error;
    }
    return {
      version: 1,
      kind: 'storyboard-export',
      format,
      projectId: flags.project,
      revision,
      moments: moments.map((moment) => ({ timeUs: moment.timeUs, label: moment.label })),
      output,
      bytes: artifact.byteLength,
      sha256,
      shots: shots.map((shot) => ({
        timeUs: shot.timeUs,
        bytes: shot.png.byteLength,
        sha256: shot.sha256,
      })),
      verification,
    };
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

function parseMoments(value: string): ParsedMoment[] | undefined {
  const tokens = value.split(',');
  if (tokens.length < 1 || tokens.length > 12) return undefined;
  const moments: ParsedMoment[] = [];
  for (const token of tokens) {
    if (token.length > 22) return undefined;
    const match = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/u.exec(token);
    if (match === null) return undefined;
    const seconds = BigInt(match[1]!);
    const fraction = BigInt((match[2] ?? '').padEnd(6, '0') || '0');
    const timeUs = seconds * 1_000_000n + fraction;
    if (timeUs > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    moments.push({ timeUs: Number(timeUs), label: token });
  }
  return moments;
}

async function assertCurrentRevision(
  databasePath: string,
  projectId: string,
  revision: string,
  folder?: SavedFrameFolderScope,
): Promise<void> {
  if (folder === undefined) {
    const current = readSavedProjectHead(databasePath, projectId);
    if (current?.revision !== revision)
      throw new StoryboardExportError(
        'project_head_stale',
        'The saved project changed during storyboard export.',
      );
    return;
  }
  const opened = await openProjectFolder(
    folder.root,
    projectId,
    'read-only',
    undefined,
    folder.binding,
  );
  if (!opened.ok)
    throw new StoryboardExportError(
      'project_head_stale',
      'The selected saved project folder changed.',
    );
  try {
    const binding = captureProjectFolderBinding(opened.value);
    const lifecycle = await withProjectFolderOperation(opened.value, projectId, false, (db) =>
      readSavedProjectLifecycleFromDatabase(db, projectId),
    );
    if (
      !binding.ok ||
      !sameProjectFolderBinding(folder.binding, binding.value) ||
      !lifecycle.ok ||
      lifecycle.value.kind !== 'found' ||
      lifecycle.value.state !== 'active' ||
      lifecycle.value.head.revision !== revision
    )
      throw new StoryboardExportError(
        'project_head_stale',
        'The saved project changed during storyboard export.',
      );
  } finally {
    await opened.value.close();
  }
}

function assertOutsideFolder(root: string, destination: string): void {
  const inside = relative(root, destination);
  if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith('..' + sep))
    throw new StoryboardExportError(
      'invalid_output',
      'Choose an output outside the source project folder.',
    );
}

async function outputState(path: string): Promise<'missing' | 'present'> {
  try {
    await lstat(path);
    return 'present';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

function isStoryboardPdfReceipt(value: unknown): value is StoryboardPdfReceipt {
  if (!isRecord(value)) return false;
  return (
    value.version === 1 &&
    value.kind === 'storyboard-pdf' &&
    typeof value.projectId === 'string' &&
    typeof value.revision === 'string' &&
    Number.isSafeInteger(value.bytes) &&
    (value.bytes as number) > 0 &&
    typeof value.sha256 === 'string' &&
    SHA256.test(value.sha256)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
