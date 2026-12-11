import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  exportFcpxmlTimeline,
  exportXmemlTimeline,
  importFcpxmlTimeline,
  importXmemlTimeline,
  type InterchangeFidelityReport,
  type InterchangeIssue,
  type InterchangeMediaAsset,
  type InterchangeTimelineDocument,
} from '@joy-media/export-core';
import {
  buildFidelityReport,
  exportCapcutDraft,
  exportJianyingDraft,
  exportOtioTimeline,
  importCapcutDraft,
  importJianyingDraft,
  importOtioCuts,
  importOtioTimeline,
  interchangeTimelineToJoyProject,
  joyProjectToInterchangeTimeline,
  normalizeBundledMediaPath,
} from '@joy-media/timeline-engine';
import {
  createFolderProject,
  deterministicAssetId,
  materializeProjectFolderAsset,
  packageImportOperationDigest,
  readSavedProjectLifecycle,
  readSavedProjectLifecycleFromDatabase,
  validateFolderProjectInitialOriginals,
  withProjectFolderOperation,
  type ProjectFolderHandle,
  type ProjectHeadCommitRequest,
} from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import type { CliFlags } from '../cli.js';
import { folderProfile, openSelectedFolder } from '../utils/project-folder-route.js';
import {
  emitJson,
  getDefaultSqlitePath,
  CommandFailure,
  usageFailure,
} from '../utils/project-loader.js';
import { logSuccess, logWarn } from '../utils/logger.js';
import { FOLDER_CREATION_CLEANUP_WARNING } from '../utils/folder-cleanup-warning.js';
import { otiozOutsideProject } from './otioz-bundle.js';
import { ProjectInterchangeImportError } from './otioz-import.js';
import { StaleProjectHeadError } from '@joy-media/project-persistence/desktop';

const MAX_TEXT_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_MEDIA_BYTES = 128 * 1024 * 1024;
const MAX_TOTAL_MEDIA_BYTES = 128 * 1024 * 1024;
const IMPORT_TIMESTAMP = '1970-01-01T00:00:00.000Z';

function hasControlChars(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function readBoundedTextFile(
  path: string,
  maxBytes = MAX_TEXT_INPUT_BYTES,
): { readonly text: string; readonly bytes: Buffer } {
  let fd: number | undefined;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) {
      throw new Error(`Input must be a regular non-symlink file no larger than ${maxBytes} bytes.`);
    }
    fd = openSync(path, 'r');
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes) {
      throw new Error(`Input must be a regular file no larger than ${maxBytes} bytes.`);
    }
    const buffer = Buffer.allocUnsafe(Math.min(maxBytes + 1, info.size + 1));
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset > maxBytes) {
      throw new Error(`Input exceeds ${maxBytes} bytes.`);
    }
    const exact = buffer.subarray(0, offset);
    return { text: exact.toString('utf8'), bytes: exact };
  } catch (error) {
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_INPUT_INVALID',
      error instanceof Error ? error.message : 'Could not read interchange input.',
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function readBoundedRegularMedia(
  filePath: string,
  mediaRootRealPath: string,
): { readonly bytes: Buffer; readonly sha256: string } {
  let linkInfo: ReturnType<typeof lstatSync>;
  try {
    linkInfo = lstatSync(filePath);
  } catch {
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_MEDIA_INVALID',
      'Bundled media could not be accessed.',
    );
  }
  if (linkInfo.isSymbolicLink() || !linkInfo.isFile() || linkInfo.size > MAX_MEDIA_BYTES) {
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_MEDIA_INVALID',
      'Bundled media must be a regular non-symlink file within size limits.',
    );
  }
  const real = realpathSync(filePath);
  const rel = relative(mediaRootRealPath, real);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_MEDIA_INVALID',
      'Bundled media escapes the media/ directory.',
    );
  }
  const fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_MEDIA_BYTES) {
      throw new ProjectInterchangeImportError(
        'PROJECT_INTERCHANGE_MEDIA_INVALID',
        'Bundled media size exceeds supported limits.',
      );
    }
    const bytes = readFileSync(fd);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return { bytes, sha256 };
  } finally {
    closeSync(fd);
  }
}

function safeMediaSegment(name: string, fallback: string): string {
  // Preserve valid UTF-8 Persian (including ZWNJ \u200C) and CJK characters; strip path separators & Windows reserved chars.
  const replaced = Array.from(name, (ch) => {
    const code = ch.codePointAt(0)!;
    if (code <= 0x1f || code === 0x7f || '\\/:*?"<>|'.includes(ch)) return '_';
    return ch;
  }).join('');
  const cleaned = replaced.replace(/^\.+|\.+$/gu, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned.slice(0, 120);
}

function resolveSidecarPath(outputPath: string, reportFlag?: string): string {
  const resolvedOut = resolve(outputPath);
  const sidecar = reportFlag ? resolve(reportFlag) : `${resolvedOut}.fidelity.json`;
  if (sidecar === resolvedOut) {
    throw usageFailure('The --report sidecar path must differ from --output.');
  }
  return sidecar;
}

async function assertPathOutsideFolder(
  targetPath: string,
  folderRoot?: string,
  signal?: AbortSignal,
): Promise<string> {
  const resolved = resolve(targetPath);
  if (!folderRoot) return resolved;
  try {
    return await otiozOutsideProject(folderRoot, resolved);
  } catch {
    signal?.throwIfAborted();
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_OUTPUT_UNSAFE',
      'Choose a destination outside the saved project folder.',
    );
  }
}

function stageAtomicFile(
  destination: string,
  content: string | Uint8Array,
): { readonly stage: string; readonly output: string } {
  const output = resolve(destination);
  if (existsSync(output)) {
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
      `Destination already exists and will not be overwritten: ${output}`,
    );
  }
  const stage = `${output}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(stage, 'wx', 0o600);
  try {
    if (typeof content === 'string') writeFileSync(fd, content, 'utf8');
    else writeFileSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { stage, output };
}

export function publishFileAndSidecar(
  destination: string,
  content: string,
  sidecarDestination: string,
  report: unknown,
  assertCurrent?: () => void,
  signal?: AbortSignal,
): { readonly outputPath: string; readonly reportPath: string } {
  const output = resolve(destination);
  const sidecar = resolve(sidecarDestination);
  if (existsSync(output)) {
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
      `Destination already exists: ${output}`,
    );
  }
  if (existsSync(sidecar)) {
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
      `Sidecar destination already exists: ${sidecar}`,
    );
  }
  const s1 = stageAtomicFile(output, content);
  let s2: { readonly stage: string; readonly output: string } | undefined;
  let linkedMain = false;
  try {
    s2 = stageAtomicFile(sidecar, JSON.stringify(report, null, 2) + '\n');
    assertCurrent?.();
    signal?.throwIfAborted();
    linkSync(s1.stage, s1.output);
    linkedMain = true;
    linkSync(s2.stage, s2.output);
    return { outputPath: s1.output, reportPath: s2.output };
  } catch (error) {
    if (linkedMain) {
      try {
        unlinkSync(s1.output);
      } catch {
        /* best effort rollback */
      }
    }
    if (signal?.aborted) throw signal.reason;
    if (error instanceof CommandFailure || error instanceof StaleProjectHeadError) throw error;
    const errno = (error as NodeJS.ErrnoException).code;
    throw new CommandFailure(
      errno === 'EEXIST' ? 'PROJECT_INTERCHANGE_OUTPUT_EXISTS' : 'PROJECT_INTERCHANGE_WRITE_FAILED',
      'Could not publish export and fidelity sidecar cleanly.',
    );
  } finally {
    try {
      unlinkSync(s1.stage);
    } catch {
      /* ignore */
    }
    if (s2) {
      try {
        unlinkSync(s2.stage);
      } catch {
        /* ignore */
      }
    }
  }
}

export function publishSingleSidecar(
  sidecarDestination: string,
  report: unknown,
  assertCurrent?: () => void,
  signal?: AbortSignal,
): string {
  const staged = stageAtomicFile(sidecarDestination, JSON.stringify(report, null, 2) + '\n');
  try {
    assertCurrent?.();
    signal?.throwIfAborted();
    linkSync(staged.stage, staged.output);
    return staged.output;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (error instanceof CommandFailure || error instanceof StaleProjectHeadError) throw error;
    const errno = (error as NodeJS.ErrnoException).code;
    throw new CommandFailure(
      errno === 'EEXIST' ? 'PROJECT_INTERCHANGE_OUTPUT_EXISTS' : 'PROJECT_INTERCHANGE_WRITE_FAILED',
      'Could not publish fidelity sidecar.',
    );
  } finally {
    try {
      unlinkSync(staged.stage);
    } catch {
      /* ignore */
    }
  }
}

function parseExplicitInterchangeDoc(
  rawText: string,
  pathLabel: string,
): InterchangeTimelineDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_INPUT_INVALID',
      `Malformed JSON in ${pathLabel}.`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_INPUT_INVALID',
      `Expected timeline JSON object in ${pathLabel}.`,
    );
  }
  const obj = parsed as Record<string, unknown>;
  // Accept a JOY project document bundle if supplied directly.
  if (obj.schemaVersion === 1 && obj.compositions && typeof obj.rootCompositionId === 'string') {
    const visual = obj as unknown as ProjectDocumentBundle['visual'];
    const comp = visual.compositions[visual.rootCompositionId];
    if (!comp) {
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_INPUT_INVALID',
        `Root composition "${visual.rootCompositionId}" is missing in ${pathLabel}.`,
      );
    }
    const timeline = {
      schemaVersion: 0 as const,
      id: visual.id,
      rootCompositionId: visual.rootCompositionId,
      compositions: {
        [comp.id]: {
          id: comp.id,
          name: comp.name,
          width: comp.width,
          height: comp.height,
          frameRate: comp.frameRate,
          durationUs: comp.durationUs,
          tracks: comp.tracks
            .filter((t) => t.kind === 'video')
            .map((t) => ({
              ...t,
              kind: 'video' as const,
              clips: t.clips.filter((c) => c.kind === 'video' || c.kind === 'composition'),
            })),
        },
      },
    };
    return joyProjectToInterchangeTimeline({ timeline, visual }).document;
  }
  if (
    !Array.isArray(obj.tracks) ||
    !obj.frameRate ||
    typeof obj.width !== 'number' ||
    typeof obj.height !== 'number'
  ) {
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_INPUT_INVALID',
      `Input ${pathLabel} is missing required InterchangeTimelineDocument fields.`,
    );
  }
  return obj as unknown as InterchangeTimelineDocument;
}

async function withSavedProjectSource<T>(
  flags: CliFlags,
  action: (
    bundle: ProjectDocumentBundle,
    folder: ProjectFolderHandle | undefined,
    assertCurrent: () => void,
    revision: string,
  ) => Promise<T>,
): Promise<T> {
  const projectId = flags.project!;
  const database = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  const folder = await openSelectedFolder(
    folderProfile(flags.sqlitePath).catalogPath,
    projectId,
    flags.projectFolder,
    'read-only',
  );
  const signal = flags.machine?.signal;
  const runWith = async (
    lifecycle: ReturnType<typeof readSavedProjectLifecycle>,
    current: () => ReturnType<typeof readSavedProjectLifecycle>,
  ): Promise<T> => {
    if (lifecycle.kind !== 'found')
      throw new CommandFailure(
        'PROJECT_HEAD_NOT_FOUND',
        'No saved native project matches that ID.',
      );
    if (lifecycle.state !== 'active')
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_UNAVAILABLE',
        'The saved project is not active.',
      );
    const head = lifecycle.head;
    if (flags.expectedRevision !== undefined && head.revision !== flags.expectedRevision) {
      throw new StaleProjectHeadError(head.revision);
    }
    const assertCurrent = () => {
      signal?.throwIfAborted();
      const latest = current();
      if (
        latest.kind !== 'found' ||
        latest.state !== 'active' ||
        latest.head.revision !== head.revision ||
        latest.generation !== lifecycle.generation ||
        latest.lifecycleRevision !== lifecycle.lifecycleRevision
      ) {
        throw new CommandFailure(
          'PROJECT_INTERCHANGE_STALE',
          'The saved project changed before publication.',
        );
      }
    };
    return await action(head.bundle, folder, assertCurrent, head.revision);
  };

  try {
    if (folder) {
      const result = await withProjectFolderOperation(folder, projectId, false, (db) =>
        runWith(readSavedProjectLifecycleFromDatabase(db, projectId), () =>
          readSavedProjectLifecycleFromDatabase(db, projectId),
        ),
      );
      if (!result.ok) {
        throw new CommandFailure(
          `PROJECT_FOLDER_${result.code.toUpperCase().replaceAll('-', '_')}`,
          result.message,
        );
      }
      return result.value;
    }
    return await runWith(readSavedProjectLifecycle(database, projectId), () =>
      readSavedProjectLifecycle(database, projectId),
    );
  } finally {
    if (folder) await folder.close();
  }
}

async function bundleFolderMediaForDoc(
  doc: InterchangeTimelineDocument,
  bundle: ProjectDocumentBundle,
  folder: ProjectFolderHandle | undefined,
  scratchDir: string,
  signal?: AbortSignal,
): Promise<{
  readonly doc: InterchangeTimelineDocument;
  readonly stagedMedia: readonly { readonly relativePath: string; readonly sourcePath: string }[];
  readonly disposers: Array<() => Promise<void>>;
}> {
  if (!folder) {
    return { doc, stagedMedia: [], disposers: [] };
  }
  const disposers: Array<() => Promise<void>> = [];
  const stagedMedia: Array<{ readonly relativePath: string; readonly sourcePath: string }> = [];
  const usedNames = new Set<string>();
  const pathByAssetId: Record<string, string> = {};
  let totalBytes = 0;

  for (const asset of doc.assets) {
    const savedAsset = bundle.visual.assets[asset.id];
    if (!savedAsset?.sha256 || !savedAsset.bytes || savedAsset.bytes < 1) continue;
    if (totalBytes + savedAsset.bytes > MAX_TOTAL_MEDIA_BYTES) break;
    const mat = await materializeProjectFolderAsset(
      folder,
      {
        id: savedAsset.id,
        kind: savedAsset.kind,
        sha256: savedAsset.sha256,
        bytes: savedAsset.bytes,
      },
      scratchDir,
      signal,
    );
    if (!mat.ok) continue;
    disposers.push(() => mat.value.dispose());
    totalBytes += savedAsset.bytes;

    const ext =
      extname(savedAsset.displayName || '') ||
      (savedAsset.kind === 'audio' ? '.wav' : savedAsset.kind === 'image' ? '.png' : '.mp4');
    const baseName = safeMediaSegment(
      basename(savedAsset.displayName || savedAsset.id, ext),
      savedAsset.sha256.slice(0, 16),
    );
    let candidateName = `${baseName}${ext}`;
    if (usedNames.has(candidateName)) {
      candidateName = `${baseName}_${savedAsset.sha256.slice(0, 8)}${ext}`;
    }
    usedNames.add(candidateName);
    const relPath = `./media/${candidateName}`;
    pathByAssetId[asset.id] = relPath;
    stagedMedia.push({ relativePath: relPath, sourcePath: mat.value.path });
  }

  const updatedDoc: InterchangeTimelineDocument = {
    ...doc,
    assets: doc.assets.map((asset) => {
      const relPath = pathByAssetId[asset.id];
      return relPath ? { ...asset, relativePath: relPath } : asset;
    }),
  };
  return { doc: updatedDoc, stagedMedia, disposers };
}

function publishDirectoryWithFilesAndSidecar(
  outputDir: string,
  files: readonly { readonly relativePath: string; readonly content: string | Buffer }[],
  stagedMedia: readonly { readonly relativePath: string; readonly sourcePath: string }[],
  sidecarPath: string,
  report: unknown,
  assertCurrent?: () => void,
  signal?: AbortSignal,
): { readonly outputPath: string; readonly reportPath: string } {
  const resolvedOut = resolve(outputDir);
  const resolvedSidecar = resolve(sidecarPath);
  if (existsSync(resolvedOut)) {
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
      `Destination directory already exists: ${resolvedOut}`,
    );
  }
  if (existsSync(resolvedSidecar)) {
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
      `Fidelity sidecar already exists: ${resolvedSidecar}`,
    );
  }

  const sidecarStage = stageAtomicFile(resolvedSidecar, JSON.stringify(report, null, 2) + '\n');
  let createdDir = false;
  try {
    mkdirSync(resolvedOut, { mode: 0o700 });
    createdDir = true;
    if (stagedMedia.length > 0) {
      mkdirSync(join(resolvedOut, 'media'), { mode: 0o700 });
      for (const m of stagedMedia) {
        const dest = join(resolvedOut, m.relativePath.slice(2));
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        const bytes = readFileSync(m.sourcePath);
        const fd = openSync(dest, 'wx', 0o600);
        try {
          writeFileSync(fd, bytes);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }
    }
    for (const file of files) {
      const dest = join(resolvedOut, file.relativePath);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      const fd = openSync(dest, 'wx', 0o600);
      try {
        if (typeof file.content === 'string') writeFileSync(fd, file.content, 'utf8');
        else writeFileSync(fd, file.content);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    assertCurrent?.();
    signal?.throwIfAborted();
    linkSync(sidecarStage.stage, sidecarStage.output);
    return { outputPath: resolvedOut, reportPath: sidecarStage.output };
  } catch (error) {
    if (createdDir) {
      try {
        rmSync(resolvedOut, { recursive: true, force: true });
      } catch {
        /* preserve primary failure */
      }
    }
    if (signal?.aborted) throw signal.reason;
    if (error instanceof CommandFailure || error instanceof StaleProjectHeadError) throw error;
    const errno = (error as NodeJS.ErrnoException).code;
    throw new CommandFailure(
      errno === 'EEXIST' ? 'PROJECT_INTERCHANGE_OUTPUT_EXISTS' : 'PROJECT_INTERCHANGE_WRITE_FAILED',
      'Could not publish interchange directory and fidelity sidecar cleanly.',
    );
  } finally {
    try {
      unlinkSync(sidecarStage.stage);
    } catch {
      /* ignore */
    }
  }
}

export async function runNewInterchangeExport(
  format: 'fcpxml' | 'xmeml' | 'capcut' | 'jianying' | 'otio',
  args: string[],
  flags: CliFlags,
  json: boolean,
): Promise<number> {
  const positionalInput = args.length === 3 ? args[2] : undefined;
  if (
    !flags.output ||
    (positionalInput !== undefined && flags.project !== undefined) ||
    (positionalInput === undefined && flags.project === undefined) ||
    args.length < 2 ||
    args.length > 3 ||
    flags.apply ||
    flags.replace ||
    flags.projectsRoot !== undefined
  ) {
    throw usageFailure(
      `Usage: joy-media project interchange ${args[1]} (<input.json> | --project <id> [--track <id>]) --output <new-path> [--report <new.fidelity.json>] [--json]`,
    );
  }

  const signal = flags.machine?.signal;
  const executeExport = async (
    baseDoc: InterchangeTimelineDocument,
    inputKind: string,
    revision: string | undefined,
    bundle: ProjectDocumentBundle | undefined,
    folder: ProjectFolderHandle | undefined,
    assertCurrent?: () => void,
  ): Promise<number> => {
    const outPath = await assertPathOutsideFolder(flags.output!, folder?.root, signal);
    const sidecarPath = await assertPathOutsideFolder(
      resolveSidecarPath(outPath, flags.report),
      folder?.root,
      signal,
    );

    let effectiveDoc = baseDoc;
    let stagedMedia: readonly { readonly relativePath: string; readonly sourcePath: string }[] = [];
    let disposers: Array<() => Promise<void>> = [];
    const scratch = folder ? join(dirname(outPath), `.joy-xchg-stage-${randomUUID()}`) : undefined;

    try {
      if (
        folder &&
        bundle &&
        scratch &&
        (format === 'capcut' ||
          format === 'jianying' ||
          (format === 'fcpxml' && /\.fcpxmld$/iu.test(outPath)))
      ) {
        mkdirSync(scratch, { recursive: true, mode: 0o700 });
        const bundled = await bundleFolderMediaForDoc(baseDoc, bundle, folder, scratch, signal);
        effectiveDoc = bundled.doc;
        stagedMedia = bundled.stagedMedia;
        disposers = bundled.disposers;
      }

      let primaryPayload: string;
      let secondaryPayload: string | undefined;
      let fidelityReport: InterchangeFidelityReport;
      let losses: readonly InterchangeIssue[];
      let formatId: string;

      if (format === 'fcpxml') {
        const res = exportFcpxmlTimeline(effectiveDoc);
        if (!res.ok) {
          if (json)
            emitJson({
              kind: 'project-interchange-export',
              format: 'fcpxml-1.10',
              ok: false,
              losses: res.losses,
            });
          return 1;
        }
        primaryPayload = res.xml;
        fidelityReport = res.fidelityReport;
        losses = res.losses;
        formatId = 'fcpxml-1.10';
      } else if (format === 'xmeml') {
        const res = exportXmemlTimeline(effectiveDoc, { version: 5 });
        if (!res.ok) {
          if (json)
            emitJson({
              kind: 'project-interchange-export',
              format: 'xmeml-5',
              ok: false,
              losses: res.losses,
            });
          return 1;
        }
        primaryPayload = res.xml;
        fidelityReport = res.fidelityReport;
        losses = res.losses;
        formatId = 'xmeml-5';
      } else if (format === 'otio') {
        const res = exportOtioTimeline(effectiveDoc, { clipSchema: 'Clip.2' });
        if (!res.ok) {
          if (json)
            emitJson({
              kind: 'project-interchange-export',
              format: 'otio',
              ok: false,
              losses: res.losses,
            });
          return 1;
        }
        primaryPayload = JSON.stringify(res.otio, null, 2) + '\n';
        fidelityReport = res.fidelityReport;
        losses = res.losses;
        formatId = 'otio';
      } else {
        const res =
          format === 'jianying'
            ? exportJianyingDraft(effectiveDoc)
            : exportCapcutDraft(effectiveDoc);
        if (!res.ok) {
          if (json)
            emitJson({ kind: 'project-interchange-export', format, ok: false, losses: res.losses });
          return 1;
        }
        primaryPayload = JSON.stringify(res.draft.draftContent, null, 2) + '\n';
        secondaryPayload = JSON.stringify(res.draft.draftMetaInfo, null, 2) + '\n';
        fidelityReport = res.fidelityReport;
        losses = res.losses;
        formatId = format;
      }

      const isDirectoryExport =
        (format === 'fcpxml' && /\.fcpxmld$/iu.test(outPath)) ||
        ((format === 'capcut' || format === 'jianying') && !/\.json$/iu.test(outPath));

      const published = isDirectoryExport
        ? publishDirectoryWithFilesAndSidecar(
            outPath,
            format === 'fcpxml'
              ? [{ relativePath: 'Info.fcpxml', content: primaryPayload }]
              : [
                  { relativePath: 'draft_content.json', content: primaryPayload },
                  ...(secondaryPayload
                    ? [{ relativePath: 'draft_meta_info.json', content: secondaryPayload }]
                    : []),
                ],
            stagedMedia,
            sidecarPath,
            fidelityReport,
            assertCurrent,
            signal,
          )
        : publishFileAndSidecar(
            outPath,
            primaryPayload,
            sidecarPath,
            fidelityReport,
            assertCurrent,
            signal,
          );

      const envelope = {
        kind: 'project-interchange-export',
        format: formatId,
        ok: true,
        outputPath: published.outputPath,
        reportPath: published.reportPath,
        inputKind,
        ...(flags.project ? { projectId: flags.project } : {}),
        ...(revision ? { revision } : {}),
        fidelityReport,
        losses,
      };
      if (json) emitJson(envelope);
      else {
        logSuccess(
          `Exported ${formatId} to ${published.outputPath} (report: ${published.reportPath}).`,
        );
        for (const l of losses) logWarn(l.message);
      }
      return 0;
    } finally {
      for (const dispose of disposers.reverse()) {
        try {
          await dispose();
        } catch {
          /* best effort */
        }
      }
      if (scratch) {
        try {
          rmSync(scratch, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  };

  if (positionalInput !== undefined) {
    const { text } = readBoundedTextFile(positionalInput);
    const doc = parseExplicitInterchangeDoc(text, positionalInput);
    return await executeExport(
      doc,
      'explicit-interchange-document',
      undefined,
      undefined,
      undefined,
    );
  }

  return await withSavedProjectSource(flags, async (bundle, folder, assertCurrent, revision) => {
    const { document } = joyProjectToInterchangeTimeline(bundle, {
      ...(flags.track ? { trackId: flags.track } : {}),
    });
    return await executeExport(document, 'saved-project', revision, bundle, folder, assertCurrent);
  });
}

function validateImportFlags(flags: CliFlags): { readonly folderApplyMode: boolean } {
  const hasAnyFolderArg =
    flags.project !== undefined ||
    flags.idempotencyKey !== undefined ||
    flags.projectsRoot !== undefined ||
    flags.apply ||
    flags.expectedArchiveDigest !== undefined;

  if (!hasAnyFolderArg) return { folderApplyMode: false };

  if (
    flags.project === undefined ||
    flags.idempotencyKey === undefined ||
    flags.projectsRoot === undefined
  ) {
    throw usageFailure(
      'Importing into a saved folder project requires --project <new-id> --idempotency-key <key> --projects-root <directory>.',
    );
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(flags.project)) {
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_IMPORT_ID_INVALID',
      'The target project ID must be a safe new catalog ID.',
    );
  }
  if (!flags.idempotencyKey.trim() || flags.idempotencyKey.length > 256) {
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_IMPORT_REQUEST_INVALID',
      'A non-empty idempotency key of at most 256 characters is required.',
    );
  }
  if (flags.apply && flags.expectedArchiveDigest === undefined) {
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_DIGEST_REQUIRED',
      'Prepare and review this import, then pass its digest with --expected-archive-digest.',
    );
  }
  if (
    flags.expectedArchiveDigest !== undefined &&
    !/^[a-f0-9]{64}$/u.test(flags.expectedArchiveDigest)
  ) {
    throw new ProjectInterchangeImportError(
      'PROJECT_INTERCHANGE_DIGEST_INVALID',
      'The reviewed digest must be a 64-character lowercase SHA-256 hex string.',
    );
  }
  return { folderApplyMode: true };
}

export async function runNewInterchangeImport(
  format: 'fcpxml' | 'xmeml' | 'capcut' | 'jianying' | 'otio',
  args: string[],
  flags: CliFlags,
  json: boolean,
): Promise<number> {
  if (
    args.length !== 3 ||
    flags.output !== undefined ||
    flags.report !== undefined ||
    flags.track !== undefined ||
    flags.expectedRevision !== undefined ||
    flags.expectedGeneration !== undefined ||
    flags.expectedPackageDigest !== undefined ||
    flags.projectFolder !== undefined ||
    flags.replace ||
    flags.native
  ) {
    throw usageFailure(
      `Usage: joy-media project interchange ${args[1]} <input-path> [--project <new-id> --idempotency-key <key> --projects-root <dir> [--apply --expected-archive-digest <sha256>]] [--sqlite-path <path>] [--name <title>] [--json]`,
    );
  }

  try {
    flags.machine?.signal.throwIfAborted();
    const { folderApplyMode } = validateImportFlags(flags);
    const inputPath = args[2]!;
    let inputStat: ReturnType<typeof lstatSync>;
    try {
      inputStat = lstatSync(inputPath);
    } catch {
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_INPUT_INVALID',
        `Interchange input could not be accessed: ${inputPath}`,
      );
    }
    if (inputStat.isSymbolicLink()) {
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_INPUT_INVALID',
        'Symbolic-link interchange inputs are refused.',
      );
    }

    let document: InterchangeTimelineDocument;
    let fidelityReport: InterchangeFidelityReport;
    let losses: readonly InterchangeIssue[];
    let inputDigest: string;
    let draftBaseDir: string | undefined;

    if (format === 'fcpxml') {
      const xmlPath = inputStat.isDirectory() ? join(inputPath, 'Info.fcpxml') : inputPath;
      if (inputStat.isDirectory()) draftBaseDir = realpathSync(inputPath);
      const { text, bytes } = readBoundedTextFile(xmlPath);
      inputDigest = createHash('sha256').update(bytes).digest('hex');
      const res = importFcpxmlTimeline(text);
      if (!res.ok) {
        if (json)
          emitJson({
            kind: 'project-interchange-import',
            format: 'fcpxml-1.10',
            ok: false,
            losses: res.losses,
          });
        return 1;
      }
      document = res.document;
      fidelityReport = res.fidelityReport;
      losses = res.losses;
    } else if (format === 'xmeml') {
      if (!inputStat.isFile()) {
        throw new CommandFailure(
          'PROJECT_INTERCHANGE_INPUT_INVALID',
          'XMEML import expects a regular XML file.',
        );
      }
      const { text, bytes } = readBoundedTextFile(inputPath);
      inputDigest = createHash('sha256').update(bytes).digest('hex');
      const res = importXmemlTimeline(text);
      if (!res.ok) {
        if (json)
          emitJson({
            kind: 'project-interchange-import',
            format: 'xmeml',
            ok: false,
            losses: res.losses,
          });
        return 1;
      }
      document = res.document;
      fidelityReport = res.fidelityReport;
      losses = res.losses;
    } else if (format === 'otio') {
      if (!inputStat.isFile()) {
        throw new CommandFailure(
          'PROJECT_INTERCHANGE_INPUT_INVALID',
          'Plain OTIO import expects a regular .otio file.',
        );
      }
      const { text, bytes } = readBoundedTextFile(inputPath);
      inputDigest = createHash('sha256').update(bytes).digest('hex');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new CommandFailure(
          'PROJECT_INTERCHANGE_INPUT_INVALID',
          'Malformed JSON in .otio file.',
        );
      }
      const res = importOtioTimeline(parsed);
      if (!res.ok) {
        if (json)
          emitJson({
            kind: 'project-interchange-import',
            format: 'otio',
            ok: false,
            losses: res.losses,
          });
        return 1;
      }
      document = res.document;
      fidelityReport = res.fidelityReport;
      losses = res.losses;
    } else {
      const contentPath = inputStat.isDirectory()
        ? join(inputPath, 'draft_content.json')
        : inputPath;
      const metaCandidate = inputStat.isDirectory()
        ? join(inputPath, 'draft_meta_info.json')
        : join(dirname(inputPath), 'draft_meta_info.json');
      draftBaseDir = realpathSync(inputStat.isDirectory() ? inputPath : dirname(inputPath));
      const { text: contentText, bytes: contentBytes } = readBoundedTextFile(contentPath);
      const hash = createHash('sha256').update(contentBytes);
      let metaText: string | undefined;
      if (
        existsSync(metaCandidate) &&
        !lstatSync(metaCandidate).isSymbolicLink() &&
        lstatSync(metaCandidate).isFile()
      ) {
        const metaRead = readBoundedTextFile(metaCandidate);
        metaText = metaRead.text;
        hash.update(metaRead.bytes);
      }
      inputDigest = hash.digest('hex');
      const res =
        format === 'jianying'
          ? importJianyingDraft(contentText, metaText)
          : importCapcutDraft(contentText, metaText);
      if (!res.ok) {
        if (json)
          emitJson({ kind: 'project-interchange-import', format, ok: false, losses: res.losses });
        return 1;
      }
      document = res.document;
      fidelityReport = res.fidelityReport;
      losses = res.losses;
    }

    // Verify confined bundled media originals under media/ and report missing ./media/ files cleanly.
    const collectedMedia: Array<{
      readonly asset: InterchangeMediaAsset;
      readonly relativePath: string;
      readonly bytes: Buffer;
      readonly sha256: string;
    }> = [];
    const missingMediaLosses: InterchangeIssue[] = [];

    if (draftBaseDir) {
      const mediaDirCandidate = join(draftBaseDir, 'media');
      let mediaRootRealPath: string | undefined;
      let mediaDirStat: ReturnType<typeof lstatSync> | undefined;
      try {
        mediaDirStat = lstatSync(mediaDirCandidate);
      } catch {
        mediaDirStat = undefined;
      }
      if (mediaDirStat !== undefined) {
        if (mediaDirStat.isSymbolicLink() || !mediaDirStat.isDirectory()) {
          throw new ProjectInterchangeImportError(
            'PROJECT_INTERCHANGE_MEDIA_INVALID',
            'Bundled media/ directory must be a regular non-symlink directory.',
          );
        }
        mediaRootRealPath = realpathSync(mediaDirCandidate);
      }

      let totalMediaBytes = 0;
      const seenPaths = new Set<string>();
      for (const asset of document.assets) {
        if (!asset.relativePath) continue;
        const normalizedRel = normalizeBundledMediaPath(asset.relativePath);
        if (!normalizedRel) {
          missingMediaLosses.push({
            code: 'media-unresolved',
            path: `$.assets.${asset.id}`,
            assetId: asset.id,
            referenceName: asset.name,
            relinkHint: asset.relativePath,
            message: `Bundled media path "${asset.relativePath}" escapes ./media/ and requires explicit relinking.`,
          });
          continue;
        }
        if (!mediaRootRealPath) {
          missingMediaLosses.push({
            code: 'media-unresolved',
            path: `$.assets.${asset.id}`,
            assetId: asset.id,
            referenceName: asset.name,
            relinkHint: normalizedRel,
            message: `Bundled media "${normalizedRel}" is missing on disk because media/ does not exist.`,
          });
          continue;
        }
        const candidate = resolve(draftBaseDir, normalizedRel);
        let candidateStat: ReturnType<typeof lstatSync> | undefined;
        try {
          candidateStat = lstatSync(candidate);
        } catch {
          candidateStat = undefined;
        }
        if (candidateStat === undefined) {
          missingMediaLosses.push({
            code: 'media-unresolved',
            path: `$.assets.${asset.id}`,
            assetId: asset.id,
            referenceName: asset.name,
            relinkHint: normalizedRel,
            message: `Referenced bundled media file "${normalizedRel}" does not exist on disk.`,
          });
          continue;
        }
        const media = readBoundedRegularMedia(candidate, mediaRootRealPath);
        if (!seenPaths.has(normalizedRel)) {
          seenPaths.add(normalizedRel);
          totalMediaBytes += media.bytes.byteLength;
          if (totalMediaBytes > MAX_TOTAL_MEDIA_BYTES) {
            throw new ProjectInterchangeImportError(
              'PROJECT_INTERCHANGE_MEDIA_INVALID',
              'Bundled draft media exceeds total size limits (128 MiB).',
            );
          }
        }
        collectedMedia.push({
          asset,
          relativePath: normalizedRel,
          bytes: media.bytes,
          sha256: media.sha256,
        });
      }
    } else {
      for (const asset of document.assets) {
        if (!asset.relativePath) continue;
        missingMediaLosses.push({
          code: 'media-unresolved',
          path: `$.assets.${asset.id}`,
          assetId: asset.id,
          referenceName: asset.name,
          relinkHint: asset.relativePath,
          message: `Standalone single-file import cannot access bundled media "${asset.relativePath}" automatically; retained as unresolved relink hint.`,
        });
      }
    }

    if (missingMediaLosses.length > 0) {
      losses = [...losses, ...missingMediaLosses];
      fidelityReport = buildFidelityReport(
        fidelityReport.format,
        'import',
        document,
        losses,
        fidelityReport.knownOmissions,
      );
    }

    if (!folderApplyMode) {
      const preview = {
        kind: 'project-interchange-preview',
        format: fidelityReport.format,
        ok: true,
        writesFiles: false,
        archiveDigest: inputDigest,
        timeline: document,
        fidelityReport,
        losses,
      };
      if (json) emitJson(preview);
      else {
        logSuccess(
          `Previewed ${fidelityReport.format} (${document.tracks.length} tracks, ${fidelityReport.counts.clips} clips).`,
        );
        for (const l of losses) logWarn(l.message);
      }
      return 0;
    }

    const targetProjectId = flags.project!;
    const title = (flags.name ?? document.name).trim();
    if (!title || title.length > 255 || hasControlChars(title)) {
      throw new ProjectInterchangeImportError(
        'PROJECT_INTERCHANGE_IMPORT_INVALID',
        'The imported project title is invalid.',
      );
    }

    const resolvedAssets: Record<
      string,
      {
        readonly assetId: string;
        readonly sha256: string;
        readonly bytes: number;
        readonly displayName: string;
        readonly kind: 'video' | 'audio' | 'image';
      }
    > = {};
    const originals: Array<{ readonly assetId: string; readonly bytes: Buffer }> = [];
    for (const item of collectedMedia) {
      const ownedId = deterministicAssetId(targetProjectId, item.relativePath);
      if (!originals.some((o) => o.assetId === ownedId)) {
        originals.push({ assetId: ownedId, bytes: item.bytes });
      }
      resolvedAssets[item.asset.id] = {
        assetId: ownedId,
        sha256: item.sha256,
        bytes: item.bytes.byteLength,
        displayName: item.asset.name,
        kind: item.asset.kind,
      };
    }

    const joyBundle = interchangeTimelineToJoyProject(document, {
      projectId: targetProjectId,
      title,
      now: IMPORT_TIMESTAMP,
      resolvedAssets,
    });
    const combinedLosses = [...losses, ...joyBundle.losses];
    const finalFidelityReport =
      joyBundle.losses.length > 0
        ? buildFidelityReport(
            fidelityReport.format,
            'import',
            document,
            combinedLosses,
            fidelityReport.knownOmissions,
          )
        : fidelityReport;
    const sortedAssetIds = Object.keys(joyBundle.visual.assets).sort();
    const commit: ProjectHeadCommitRequest = {
      projectId: targetProjectId,
      requestKey: flags.idempotencyKey!,
      expectedRevision: null,
      policyDigest: `folder-${format}-import-v1`,
      operationDigest: packageImportOperationDigest(inputDigest, sortedAssetIds),
      bundle: {
        timeline: joyBundle.timeline,
        visual: joyBundle.visual,
        lookInstances: joyBundle.lookInstances,
      },
    };
    const validation = validateFolderProjectInitialOriginals(commit, originals);
    if (!validation.ok) {
      throw new ProjectInterchangeImportError(
        'PROJECT_INTERCHANGE_IMPORT_INVALID',
        'The imported timeline could not be normalized for folder project storage.',
      );
    }

    const basePayload = {
      version: 1,
      projectId: targetProjectId,
      title,
      format: finalFidelityReport.format,
      archiveDigest: inputDigest,
      timeline: document,
      fidelityReport: finalFidelityReport,
      losses: combinedLosses,
    };

    if (!flags.apply) {
      const prepared = {
        ...basePayload,
        kind: 'project-interchange-import-prepared',
        approvalRequired: true,
        writesFiles: false,
      };
      if (json) emitJson(prepared);
      else
        logWarn(
          `Prepared ${fidelityReport.format} import for project ${targetProjectId} (digest ${inputDigest}). Pass --apply --expected-archive-digest to commit.`,
        );
      return 0;
    }

    if (flags.expectedArchiveDigest !== inputDigest) {
      throw new ProjectInterchangeImportError(
        'PROJECT_INTERCHANGE_DIGEST_MISMATCH',
        'The input digest changed after preparation.',
      );
    }

    const catalogPath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
    const projectsRoot = resolve(flags.projectsRoot!);
    mkdirSync(dirname(catalogPath), { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title,
      commit,
      originals,
    });
    if (!created.ok) {
      throw new ProjectInterchangeImportError(
        created.reservationConflict === true
          ? 'PROJECT_INTERCHANGE_IMPORT_PROJECT_CONFLICT'
          : 'PROJECT_INTERCHANGE_IMPORT_STORAGE_FAILED',
        created.reservationConflict === true
          ? 'The requested project identity conflicts with an existing creation request.'
          : 'The interchange import did not complete.',
        undefined,
        created.cleanupWarning,
      );
    }

    const importedPayload = {
      ...basePayload,
      kind: 'project-interchange-imported',
      baseRevision: null,
      resultingRevision: created.value.revision,
      replayed: created.value.replayed,
      ...(created.cleanupWarning === true
        ? { warnings: [FOLDER_CREATION_CLEANUP_WARNING], cleanupWarning: true }
        : {}),
    };
    if (json) emitJson(importedPayload);
    else
      logSuccess(
        `Imported ${fidelityReport.format} into folder project ${targetProjectId} (${created.value.revision}).`,
      );
    return 0;
  } catch (error) {
    if (error instanceof ProjectInterchangeImportError) {
      if (json) {
        emitJson({
          type: 'error',
          code: error.code,
          message: error.message,
          ...(error.losses ? { losses: error.losses } : {}),
          ...(error.cleanupWarning
            ? { cleanupWarning: true, warnings: [FOLDER_CREATION_CLEANUP_WARNING] }
            : {}),
        });
        return 1;
      }
      throw new CommandFailure(error.code, error.message);
    }
    throw error;
  }
}

export function previewPlainOtioGeneral(input: unknown): Record<string, unknown> | undefined {
  const cutResult = importOtioCuts(input);
  if (cutResult.ok) return undefined; // Let legacy cut-only preview run unchanged
  const general = importOtioTimeline(input);
  if (!general.ok) {
    return {
      kind: 'project-interchange-preview',
      format: 'otio',
      ok: false,
      losses: general.losses,
    };
  }
  const clips = general.document.tracks.flatMap((t) =>
    t.clips.map((c) => ({
      id: c.id,
      kind: c.kind,
      assetId: c.assetId ?? c.id,
      startUs: c.startUs,
      durationUs: c.durationUs,
      sourceInUs: c.sourceInUs,
      trackId: t.id,
    })),
  );
  return {
    kind: 'project-interchange-preview',
    format: 'otio',
    ok: true,
    writesFiles: false,
    clips,
    timeline: general.document,
    fidelityReport: general.fidelityReport,
    losses: general.losses,
  };
}
