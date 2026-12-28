/* global console */
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { mkdtemp, rm, statfs } from 'node:fs/promises';
import {
  InvalidProjectHeadInputError,
  ProjectHeadDuplicateTargetConflictError,
  ProjectHeadPublicationInProgressError,
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  ProjectHeadTrashedError,
  ProjectLifecycleConflictError,
  ProjectLifecycleUnsupportedError,
  readSavedProjectHead,
  readSavedProjectHeadFromDatabase,
  materializeProjectFolderAsset,
  readSavedProjectLifecycle,
  readSavedProjectLifecycleFromDatabase,
  readBoundProjectFolderWalSnapshot,
  withProjectFolderOperation,
  createFolderProject,
  selectProjectFoldersDirectory,
  SqliteProjectFolderCatalog,
  readSavedProjectOperationReceipt,
  listSavedProjectHeads,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  type ProjectFolderHandle,
} from '@joy-media/project-persistence/desktop';
import {
  CONTENT_FONT_CATALOG,
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  normalizeUniversalTimeline,
  type JoyProjectV1,
} from '@joy-media/project-schema';
import {
  buildTimelineCompact,
  JOY_MCP_OPERATION_KINDS,
  type CompactGroundingBudgetTier,
  type CompactTimelineGroundingInput,
} from '@joy-media/agent-tools';
import {
  discoverGeometrySidecar,
  toMcpGeometrySidecarCapability,
} from '../scene-sidecar/discovery.js';
import {
  exportFcpxmlCutList,
  exportResolvedFcpxmlCutList,
  type FcpxmlCutList,
} from '@joy-media/export-core';
import { exportOtioCuts, importOtioCuts } from '@joy-media/timeline-engine';
import type { TrackV1 } from '@joy-media/project-schema';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import type { CliFlags } from '../cli.js';
import { FlagValidationError, NUMERIC_RANGES } from '../utils/flags.js';
import {
  folderProfile,
  listFolderLocations,
  locateFolderProject,
  openLocatedFolder,
  openSelectedFolder,
} from '../utils/project-folder-route.js';
import { selectFolderSnapshot } from '../utils/folder-project-snapshot.js';
import { projectInspectClipsAndObjects } from '../utils/project-inspect-projection.js';
import {
  c,
  logError,
  logStep,
  logSuccess,
  logWarn,
  printBanner,
  printTable,
} from '../utils/logger.js';
import {
  CommandFailure,
  assertProjectFileUnchanged,
  createDefaultProject,
  emitJson,
  errorMessage,
  extractProject,
  getDefaultSqlitePath,
  latestRevision,
  listProjects,
  loadProject,
  locateProject,
  readProjectJson,
  reportFailure,
  sameProjectFilePath,
  saveProject,
  usageFailure,
  withExclusiveLock,
  writeFileAtomic,
} from '../utils/project-loader.js';
import {
  previewPlainOtioGeneral,
  publishSingleSidecar,
  runNewInterchangeExport,
  runNewInterchangeImport,
} from './interchange-formats.js';
import { readInterchangeInput } from './project-interchange-input.js';
import {
  createOtiozBundle,
  MAX_OTIOZ_ASSETS,
  MAX_OTIOZ_MEDIA_BYTES,
  otiozOutsideProject,
  probeOtiozMedia,
  type OtiozOwnedMedia,
} from './otioz-bundle.js';
import { readOtiozPreview } from './otioz-preview.js';
import { importOtiozBundleFile, ProjectInterchangeImportError } from './otioz-import.js';
import {
  FcpxmlOutputUnsafeError,
  probeFcpxmlMedia,
  publishFcpxmlDirectory,
  type FcpxmlVerifiedMedia,
} from './fcpxml-bundle.js';
import { runProjectMigrate, runProjectMigrateRollback } from './project-folder-migration.js';
import {
  tryDuplicateFolderProject,
  FolderDuplicateCleanupFailure,
  FOLDER_DUPLICATE_CLEANUP_WARNING,
} from './project-folder-duplicate.js';
import { FOLDER_CREATION_CLEANUP_WARNING } from '../utils/folder-cleanup-warning.js';
import {
  packFolderProjectPackage,
  packSavedProjectPackage,
  ProjectPackagePackError,
} from './project-package-pack.js';
import {
  inspectProjectPackageFile,
  ProjectPackageInspectionError,
} from './project-package-inspect.js';
import {
  ProjectPackageUnpackError,
  unpackProjectPackageFile,
  unpackFolderProjectPackageFile,
} from './project-package-unpack.js';
import {
  runProjectArchiveInspect,
  runProjectArchivePack,
  runProjectArchiveUnpack,
} from './project-archive.js';

export interface ProjectCommandFlags {
  width?: number | undefined;
  height?: number | undefined;
  fps?: number | undefined;
  output?: string | undefined;
  sqlitePath?: string | undefined;
}

const SUBCOMMANDS = [
  'list',
  'create',
  'show',
  'inspect',
  'export',
  'import',
  'open',
  'rename',
  'duplicate',
  'trash',
  'restore',
  'status',
  'migrate',
  'migrate-rollback',
  'package',
  'archive-pack',
  'archive-inspect',
  'archive-unpack',
  'interchange',
] as const;

/**
 * `joy-media project <list|create|show|export|import|open|rename|duplicate|trash|restore>`.
 *
 * Contract: exit 0 on success, 1 when the command could not be carried out
 * (project not found, unreadable database ...), 2 when the command line is
 * wrong. With `--json` stdout holds exactly one JSON document (an error is
 * `{"type":"error","code","message"}`) and the banner is never printed;
 * human diagnostics always go to stderr.
 */
export async function handleProjectCommand(args: string[], flags: CliFlags): Promise<number> {
  const json = Boolean(flags.json);
  try {
    validateRange(flags.width, NUMERIC_RANGES.width, 'width');
    validateRange(flags.height, NUMERIC_RANGES.height, 'height');
    validateRange(flags.fps, NUMERIC_RANGES.fps, 'fps');

    const sub = args[0] ?? 'list';
    // Never silently ignore an explicit folder destination or selector while
    // the shared creation and independent-open paths are being connected.
    const interchangeImports = new Set([
      'otio-import',
      'fcpxml-import',
      'xmeml-import',
      'capcut-import',
      'jianying-import',
    ]);
    const interchangeExports = new Set([
      'otio-export',
      'fcpxml-export',
      'xmeml-export',
      'capcut-export',
      'jianying-export',
    ]);
    const folderImport =
      flags.projectsRoot !== undefined &&
      ((sub === 'package' && args[1] === 'unpack') ||
        (sub === 'interchange' && interchangeImports.has(args[1] ?? '')) ||
        sub === 'archive-unpack');
    if (
      flags.projectsRoot !== undefined &&
      sub !== 'list' &&
      sub !== 'create' &&
      sub !== 'duplicate' &&
      sub !== 'migrate' &&
      sub !== 'archive-pack' &&
      sub !== 'show' &&
      sub !== 'inspect' &&
      !folderImport
    )
      throw usageFailure(
        '--projects-root is only valid for project list, create, duplicate, migrate, package unpack, archive-pack, archive-unpack, show, inspect or interchange import.',
      );
    if (folderImport && flags.native)
      throw usageFailure('--projects-root cannot be combined with --native.');
    if (
      flags.projectFolder !== undefined &&
      sub !== 'open' &&
      sub !== 'export' &&
      sub !== 'show' &&
      sub !== 'inspect' &&
      sub !== 'duplicate' &&
      sub !== 'status' &&
      sub !== 'trash' &&
      sub !== 'restore' &&
      sub !== 'migrate-rollback' &&
      sub !== 'archive-pack' &&
      !(sub === 'package' && args[1] === 'pack') &&
      !(sub === 'interchange' && interchangeExports.has(args[1] ?? ''))
    )
      throw usageFailure(
        '--project-folder is only valid for project open, export, show, inspect, duplicate, status, trash, restore, migrate-rollback, archive-pack, package pack or saved interchange export.',
      );
    // Until these operations use the folder binding, never operate on a legacy
    // project that happens to share a registered folder project ID.
    const folderTarget =
      sub === 'package'
        ? args[1] === 'pack' || folderImport
          ? undefined
          : flags.project
        : undefined;
    if (
      folderTarget &&
      locateFolderProject(folderProfile(flags.sqlitePath).catalogPath, folderTarget)
    )
      throw new CommandFailure(
        'PROJECT_FOLDER_UNSUPPORTED',
        'This operation is not yet available for folder projects.',
      );
    switch (sub) {
      case 'list':
        return await runList(flags, json);
      case 'create':
        return await runCreate(args, flags, json);
      case 'show':
      case 'inspect':
        return await runShow(
          args,
          flags,
          json,
          sub === 'inspect' || flags.withCapabilities === true,
        );
      case 'export':
        return await runExport(args, flags, json);
      case 'package':
        return await runPackage(args, flags, json);
      case 'archive-pack':
        return await runProjectArchivePack(args, flags, json);
      case 'archive-inspect':
        return await runProjectArchiveInspect(args, flags, json);
      case 'archive-unpack':
        return await runProjectArchiveUnpack(args, flags, json);
      case 'interchange':
        return await runInterchange(args, flags, json);
      case 'import':
        return runImport(args, flags, json);
      case 'open':
        return await runOpen(args, flags, json);
      case 'rename':
        return await runRenameFolderAware(args, flags, json);
      case 'duplicate':
        return await runDuplicateNative(args, flags, json);
      case 'trash':
      case 'restore':
        return await runProjectLifecycleTransition(args, flags, json, sub);
      case 'status':
        return await runProjectLifecycleStatus(args, flags, json);
      case 'migrate':
        return await runProjectMigrate(args, flags, json);
      case 'migrate-rollback':
        return await runProjectMigrateRollback(args, flags, json);
      default:
        throw usageFailure(
          `Unknown project subcommand: ${sub}. Available: ${SUBCOMMANDS.join(', ')}.`,
        );
    }
  } catch (err) {
    if (err instanceof FolderDuplicateCleanupFailure) {
      const primary = err.primary;
      logWarn(FOLDER_DUPLICATE_CLEANUP_WARNING);
      if (flags.machine?.signal.aborted === true) {
        // The machine envelope preserves its own cancellation reason and this warning.
        emitJson({
          type: 'error',
          code: 'PROJECT_FOLDER_RECOVERY',
          cleanupWarning: true,
          warnings: [FOLDER_DUPLICATE_CLEANUP_WARNING],
        });
        return 1;
      }
      if (primary instanceof StaleProjectHeadError) {
        if (json)
          emitJson({
            type: 'error',
            code: primary.code,
            currentRevision: primary.currentRevision,
            cleanupWarning: true,
            warnings: [FOLDER_DUPLICATE_CLEANUP_WARNING],
          });
        else logError(primary.message);
        return 1;
      }
      const failure =
        primary instanceof CommandFailure
          ? primary
          : new CommandFailure(
              'PROJECT_FOLDER_RECOVERY',
              'Folder duplication could not be confirmed. Retain the source and any destination and retry the original request.',
            );
      logError(failure.message);
      if (json)
        emitJson({
          type: 'error',
          code: failure.code,
          message: failure.message,
          cleanupWarning: true,
          warnings: [FOLDER_DUPLICATE_CLEANUP_WARNING],
        });
      return failure.exitCode;
    }
    if (flags.machine?.signal.aborted === true) throw flags.machine.signal.reason;
    if (err instanceof StaleProjectHeadError && json) {
      emitJson({ type: 'error', code: err.code, currentRevision: err.currentRevision });
      return 1;
    }
    return reportFailure(err, json, 'project');
  }
}

/** Read-only preview of the adapter's explicit cut-list contract; never writes an export. */
async function runInterchange(args: string[], flags: CliFlags, json: boolean): Promise<number> {
  if (args[1] === 'fcpxml-export') {
    if (
      flags.project !== undefined &&
      flags.track !== undefined &&
      flags.output &&
      /\.fcpxmld$/iu.test(flags.output)
    ) {
      return await runSavedOtio(args, flags, json);
    }
    return await runNewInterchangeExport('fcpxml', args, flags, json);
  }
  if (args[1] === 'fcpxml-import')
    return await runNewInterchangeImport('fcpxml', args, flags, json);
  if (args[1] === 'xmeml-export') return await runNewInterchangeExport('xmeml', args, flags, json);
  if (args[1] === 'xmeml-import') return await runNewInterchangeImport('xmeml', args, flags, json);
  if (args[1] === 'capcut-export')
    return await runNewInterchangeExport('capcut', args, flags, json);
  if (args[1] === 'capcut-import')
    return await runNewInterchangeImport('capcut', args, flags, json);
  if (args[1] === 'jianying-export')
    return await runNewInterchangeExport('jianying', args, flags, json);
  if (args[1] === 'jianying-import')
    return await runNewInterchangeImport('jianying', args, flags, json);
  if (args[1] === 'otio-export' || args[1] === 'otio-preview')
    return await runOtio(args, flags, json);
  if (args[1] === 'otio-import') {
    if (args.length === 3 && args[2]!.toLowerCase().endsWith('.otio')) {
      return await runNewInterchangeImport('otio', args, flags, json);
    }
    return await runOtiozImport(args, flags, json);
  }
  const usage =
    'Usage: joy-media project interchange fcpxml-cut-list <input.json> --json. Reads an explicit bounded cut list and prints XML plus its fidelity report; no files are written.';
  if (
    args.length !== 3 ||
    args[1] !== 'fcpxml-cut-list' ||
    !json ||
    flags.output !== undefined ||
    flags.project !== undefined ||
    flags.projectFolder !== undefined ||
    flags.apply ||
    flags.replace ||
    flags.sqlitePath !== undefined ||
    flags.projectsRoot !== undefined
  )
    throw usageFailure(usage);

  const inputPath = args[2]!;
  let input: unknown;
  try {
    input = JSON.parse(readInterchangeInput(inputPath)) as unknown;
  } catch (error) {
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_INPUT_INVALID',
      error instanceof Error ? error.message : 'Could not read the cut-list input.',
    );
  }

  const result = exportFcpxmlCutList(input as FcpxmlCutList);
  const report = {
    kind: 'project-interchange-preview',
    format: 'fcpxml-1.10',
    inputKind: 'explicit-cut-list',
    projectFidelity: 'not-assessed',
    writesFiles: false,
    ok: result.ok,
    ...(result.ok ? { xml: result.xml } : {}),
    fidelityReport: {
      scope: 'The supplied closed cut-list contract only; this is not a saved-project export.',
      losses: result.losses,
      knownOmissions: [
        'Media locations and source availability are unresolved.',
        'Linked audio, markers, effects, transitions, track state, and other project data are not represented by the cut-list contract.',
      ],
    },
  };
  emitJson(report);
  return result.ok ? 0 : 1;
}

async function runOtio(args: string[], flags: CliFlags, json: boolean): Promise<number> {
  const exporting = args[1] === 'otio-export';
  if (exporting && flags.project !== undefined) {
    if (flags.track === undefined) return await runNewInterchangeExport('otio', args, flags, json);
    return await runSavedOtio(args, flags, json);
  }
  if (
    args.length !== 3 ||
    !json ||
    flags.project !== undefined ||
    flags.projectFolder !== undefined ||
    flags.sqlitePath !== undefined ||
    flags.projectsRoot !== undefined ||
    flags.apply ||
    flags.replace ||
    (exporting
      ? !flags.output || !flags.output.toLowerCase().endsWith('.otio')
      : flags.output !== undefined)
  )
    throw usageFailure(
      'Usage: joy-media project interchange otio-export <track.json> --output <new.otio> --json | otio-preview <file.otio|file.otioz> --json.',
    );
  const bundled = !exporting && args[2]!.toLowerCase().endsWith('.otioz');
  let input: unknown;
  try {
    input = bundled
      ? readOtiozPreview(args[2]!)
      : (JSON.parse(readInterchangeInput(args[2]!)) as unknown);
  } catch (error) {
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_INPUT_INVALID',
      bundled
        ? 'The OTIOZ input is invalid or exceeds supported limits.'
        : error instanceof Error
          ? error.message
          : 'Could not read input.',
    );
  }
  if (
    exporting &&
    input &&
    typeof input === 'object' &&
    !Array.isArray(input) &&
    Array.isArray((input as { tracks?: unknown }).tracks)
  ) {
    return await runNewInterchangeExport('otio', args, flags, json);
  }
  if (!exporting && !bundled) {
    const general = previewPlainOtioGeneral(input);
    if (general !== undefined) {
      emitJson(general);
      return general.ok ? 0 : 1;
    }
  }
  const result = exporting ? exportOtioCuts(input as TrackV1) : importOtioCuts(input);
  if (!result.ok) {
    emitJson({
      kind: 'project-interchange-preview',
      format: bundled ? 'otioz' : 'otio',
      ok: false,
      losses: result.losses,
    });
    return 1;
  }
  if (exporting) {
    if (flags.report && existsSync(resolve(flags.report))) {
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
        `Report destination already exists: ${resolve(flags.report)}`,
      );
    }
    const output = publishOtio(
      flags.output!,
      result.value,
      () => flags.machine?.signal.throwIfAborted(),
      flags.machine?.signal,
    );
    const reportPath = flags.report
      ? publishSingleSidecar(
          flags.report,
          {
            format: 'otio',
            direction: 'export',
            lossless: result.losses.length === 0,
            losses: result.losses,
          },
          () => flags.machine?.signal.throwIfAborted(),
          flags.machine?.signal,
        )
      : undefined;
    emitJson({
      kind: 'project-interchange-export',
      format: 'otio',
      ok: true,
      outputPath: output,
      ...(reportPath ? { reportPath } : {}),
      inputKind: 'explicit-track',
      projectFidelity: 'not-assessed',
      losses: result.losses,
    });
  } else {
    emitJson({
      kind: 'project-interchange-preview',
      format: bundled ? 'otioz' : 'otio',
      ok: true,
      writesFiles: false,
      clips: result.value,
      losses: bundled
        ? [
            ...result.losses,
            {
              code: 'embedded-media-not-imported',
              path: '$',
              message: 'Embedded media was not imported; relink explicitly before use.',
            },
          ]
        : result.losses,
    });
  }
  return 0;
}

/** Owned OTIOZ import: read-only preparation, explicit --apply publication. */
async function runOtiozImport(args: string[], flags: CliFlags, json: boolean): Promise<number> {
  const usage =
    'Usage: joy-media project interchange otio-import <file.otioz> --project <new-id> --idempotency-key <key> --projects-root <directory> [--apply --expected-archive-digest <sha256>] [--sqlite-path <path>] [--name <title>] [--format=json].';
  if (
    args.length !== 3 ||
    flags.project === undefined ||
    flags.idempotencyKey === undefined ||
    flags.projectsRoot === undefined ||
    flags.output !== undefined ||
    flags.track !== undefined ||
    flags.expectedRevision !== undefined ||
    flags.expectedGeneration !== undefined ||
    flags.expectedPackageDigest !== undefined ||
    flags.projectFolder !== undefined ||
    flags.replace ||
    flags.native
  )
    throw usageFailure(usage);
  try {
    flags.machine?.signal.throwIfAborted();
    const result = await importOtiozBundleFile({
      archivePath: args[2]!,
      projectId: flags.project,
      requestKey: flags.idempotencyKey,
      apply: Boolean(flags.apply),
      expectedArchiveDigest: flags.expectedArchiveDigest,
      projectsRoot: flags.projectsRoot,
      databasePath: flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }),
      title: flags.name,
    });
    if (json)
      emitJson(
        result.cleanupWarning === true
          ? { ...result, warnings: [FOLDER_CREATION_CLEANUP_WARNING] }
          : result,
      );
    else if (result.kind === 'project-interchange-import-prepared') {
      logStep(
        'OTIOZ import',
        `Ready to create new project ${result.projectId} (${result.media.length} owned originals, ${result.cuts.length} cuts).`,
      );
      logWarn('Review the import, then pass --apply to save it. No project data was changed.');
      logStep('Reviewed archive digest', result.archiveDigest);
      for (const loss of result.losses) logWarn(loss.message);
    } else {
      logSuccess(`Imported OTIOZ cuts into a new saved project (${result.projectId}).`);
      if (result.cleanupWarning === true) logWarn(FOLDER_CREATION_CLEANUP_WARNING);
      logStep('Archive digest', result.archiveDigest);
      for (const loss of result.losses) logWarn(loss.message);
    }
    return 0;
  } catch (error) {
    if (error instanceof ProjectInterchangeImportError) {
      if (error.cleanupWarning === true) logWarn(FOLDER_CREATION_CLEANUP_WARNING);
      if (json) {
        emitJson({
          type: 'error',
          code: error.code,
          message: error.message,
          ...(error.losses === undefined ? {} : { losses: error.losses }),
          ...(error.cleanupWarning === true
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

function publishOtio(
  destination: string,
  value: unknown,
  assertCurrent?: () => void,
  signal?: AbortSignal,
): string {
  const output = resolve(destination);
  const stage = `${output}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  let owned = false;
  try {
    fd = openSync(stage, 'wx', 0o600);
    owned = true;
    writeFileSync(fd, JSON.stringify(value, null, 2), 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    assertCurrent?.();
    linkSync(stage, output);
  } catch (error) {
    if (fd !== undefined)
      try {
        closeSync(fd);
      } catch {
        /* Preserve original failure. */
      }
    if (signal?.aborted) throw signal.reason;
    if (error instanceof CommandFailure || error instanceof StaleProjectHeadError) throw error;
    throw new CommandFailure(
      (error as NodeJS.ErrnoException).code === 'EEXIST'
        ? 'PROJECT_INTERCHANGE_OUTPUT_EXISTS'
        : 'PROJECT_INTERCHANGE_WRITE_FAILED',
      'Could not publish the OTIO file. Choose a new writable destination.',
    );
  } finally {
    if (owned)
      try {
        unlinkSync(stage);
      } catch {
        /* Preserve the publication outcome. */
      }
  }
  return output;
}

function savedOtioTrack(bundle: ProjectDocumentBundle, trackId: string): TrackV1 {
  const visual = bundle.visual;
  const timeline = bundle.timeline;
  const rootId = visual.rootCompositionId;
  const root = timeline.compositions[timeline.rootCompositionId];
  const refuse = (message: string): never => {
    throw new CommandFailure('PROJECT_INTERCHANGE_UNSUPPORTED', message);
  };
  if (rootId !== timeline.rootCompositionId || !root || !visual.compositions[rootId])
    return refuse('The saved root composition bindings do not match.');
  const tracks = root.tracks.filter((track) => track.id === trackId);
  if (tracks.length !== 1 || !tracks[0] || !tracks[0].enabled || tracks[0].family === 'audio')
    return refuse('Select one enabled root visual track.');
  const track = tracks[0];
  if (root.tracks.some((item) => item.solo === true))
    return refuse('Solo track state is not supported by this cut export.');
  if (visual.transitions?.some((transition) => transition.trackId === trackId))
    return refuse('The selected track has transitions that OTIO cut export cannot represent.');
  // Some older saved Desktop heads have a persisted universal document and an
  // explicitly empty deck. Its paired root timeline is the track authority.
  // Never synthesize over a populated deck, which may contain real edits.
  const emptyDeck =
    visual.timelineTrackDeck?.rows.length === 0 && visual.universalTimeline !== undefined;
  const projectedVisual = emptyDeck
    ? {
        ...visual,
        timelineTrackDeck: {
          schemaVersion: 1 as const,
          rows: root.tracks.map((item) => ({
            compositionId: rootId,
            trackId: item.id,
            family: item.family ?? ('visual' as const),
            name: item.name ?? 'Track',
            order: item.order,
            enabled: item.enabled,
            locked: item.locked ?? false,
            ...(item.solo === undefined ? {} : { solo: item.solo }),
          })),
        },
      }
    : visual;
  if (!emptyDeck && visual.timelineTrackDeck !== undefined) {
    const rows = visual.timelineTrackDeck.rows.filter(
      (row) => row.compositionId === rootId && row.trackId === trackId,
    );
    if (
      rows.length !== 1 ||
      rows[0]!.family !== (track.family ?? 'visual') ||
      rows[0]!.enabled !== track.enabled ||
      visual.timelineTrackDeck.rows.some((row) => row.compositionId === rootId && row.solo === true)
    )
      return refuse('The saved track deck contradicts the timeline track.');
  }
  const projection = normalizeUniversalTimeline(projectedVisual);
  if (projection.diagnostics.length)
    return refuse('The saved universal timeline has unresolved bindings.');
  const items = projection.items.filter(
    (item) => item.compositionId === rootId && item.trackId === trackId,
  );
  const auxiliary = new Set<string>();
  if (projection.usedLegacyFallback) {
    for (const item of items)
      if (item.id.includes(':object:') && item.source.kind === 'object') {
        const sourceClip = track.clips.find(
          (clip) => item.id === `${clip.id}:object:${item.source.id}`,
        )?.id;
        const binding = visual.pluginData['joy.clipObjects'];
        if (
          sourceClip &&
          binding &&
          typeof binding === 'object' &&
          !Array.isArray(binding) &&
          (binding as Record<string, unknown>)[sourceClip] === item.source.id
        )
          auxiliary.add(item.id);
      }
  }
  const cuts = items.filter((item) => !auxiliary.has(item.id));
  if (!cuts.length || cuts.length !== track.clips.length)
    return refuse('The saved visual and timeline track contents differ.');
  const bindings = visual.pluginData['joy.clipObjects'];
  const clips = cuts
    .map((item) => {
      if (
        item.elementKind !== 'video' ||
        item.source.kind !== 'asset' ||
        !item.trackEnabled ||
        visual.assets[item.source.id]?.kind !== 'video'
      )
        return refuse('The selected track contains an unsupported or unavailable video binding.');
      const matches = track.clips.filter((candidate) => candidate.id === item.id);
      const clip = matches[0];
      if (
        matches.length !== 1 ||
        !clip ||
        clip.kind !== 'video' ||
        clip.assetId !== item.source.id ||
        clip.startUs !== item.startUs ||
        clip.durationUs !== item.durationUs ||
        clip.sourceInUs !== (item.sourceInUs ?? 0) ||
        (clip.playbackRate !== undefined && clip.playbackRate !== 1) ||
        clip.reversed === true ||
        clip.timeRemap !== undefined
      )
        return refuse(
          'A selected clip has mismatched timing or unsupported speed, reverse, or remapping.',
        );
      const objectId =
        bindings && typeof bindings === 'object' && !Array.isArray(bindings)
          ? (bindings as Record<string, unknown>)[item.id]
          : undefined;
      if (
        objectId !== undefined &&
        (typeof objectId !== 'string' || !visual.visualObjects[objectId])
      )
        return refuse('A selected clip has an unresolved visual object.');
      if (
        typeof objectId === 'string' &&
        visual.visualObjects[objectId]?.effects?.some((effect) => effect.enabled)
      )
        return refuse('The selected clip has effects that OTIO cut export cannot represent.');
      if (visual.clipColorGrades?.[item.id])
        return refuse('The selected clip has a color grade that OTIO cut export cannot represent.');
      const object = typeof objectId === 'string' ? visual.visualObjects[objectId] : undefined;
      if (
        (object?.animations && Object.keys(object.animations).length > 0) ||
        (object?.expressions && Object.keys(object.expressions).length > 0) ||
        object?.spatialPath ||
        Object.values(visual.propertyAnimations ?? {}).some(
          (animation) =>
            animation.binding.ownerId === item.id ||
            (objectId !== undefined && animation.binding.ownerId === objectId),
        )
      )
        return refuse('The selected clip has animation that OTIO cut export cannot represent.');
      return {
        id: clip.id,
        kind: 'video' as const,
        assetId: clip.assetId,
        startUs: clip.startUs,
        durationUs: clip.durationUs,
        sourceInUs: clip.sourceInUs,
      };
    })
    .sort((a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id));
  return {
    id: track.id,
    kind: 'video',
    name: track.name ?? 'Video',
    order: track.order,
    enabled: true,
    locked: track.locked ?? false,
    clips,
  };
}

async function runSavedOtio(args: string[], flags: CliFlags, json: boolean): Promise<number> {
  const fcpxml = args[1] === 'fcpxml-export';
  if (
    args.length !== 2 ||
    !flags.project ||
    !flags.track ||
    !flags.output ||
    !(fcpxml ? /\.fcpxmld$/iu : /\.otioz?$/iu).test(flags.output) ||
    flags.apply ||
    flags.replace ||
    flags.projectsRoot !== undefined
  )
    throw usageFailure(
      'Use interchange otio-export or fcpxml-export with --project <id>, --track <id> and a new matching output.',
    );
  const projectId = flags.project;
  const database = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  const folder = await openSelectedFolder(
    folderProfile(flags.sqlitePath).catalogPath,
    projectId,
    flags.projectFolder,
    'read-only',
  );
  const controller = flags.machine === undefined ? new AbortController() : undefined;
  const signal = flags.machine?.signal ?? controller?.signal;
  let interrupted: NodeJS.Signals | undefined;
  const stop = (received: NodeJS.Signals) => {
    interrupted = received;
    controller?.abort(new Error('The interchange export was cancelled.'));
  };
  const onInterrupt = () => stop('SIGINT');
  const onTerminate = () => stop('SIGTERM');
  if (controller) {
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onTerminate);
  }
  const exportHead = async (
    lifecycle: ReturnType<typeof readSavedProjectLifecycle>,
    current: () => ReturnType<typeof readSavedProjectLifecycle>,
  ): Promise<number> => {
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
    if (flags.expectedRevision !== undefined && head.revision !== flags.expectedRevision)
      throw new StaleProjectHeadError(head.revision);
    const savedTrack = savedOtioTrack(head.bundle, flags.track!);
    const result = exportOtioCuts(savedTrack);
    if (!result.ok) {
      if (json)
        emitJson({
          kind: 'project-interchange-preview',
          format: 'otio',
          ok: false,
          losses: result.losses,
        });
      else for (const loss of result.losses) logError(`${loss.path}: ${loss.message}`);
      return 1;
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
      )
        throw new CommandFailure(
          'PROJECT_INTERCHANGE_STALE',
          'The saved project changed before publication.',
        );
    };
    const bundle = flags.output!.toLowerCase().endsWith('.otioz');
    if (fcpxml && !folder)
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_FOLDER_REQUIRED',
        'FCPXML requires a verified saved project folder.',
      );
    if (bundle && !folder)
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_FOLDER_REQUIRED',
        'OTIOZ requires a verified saved project folder.',
      );
    if (flags.report) {
      if (folder) {
        try {
          await otiozOutsideProject(folder.root, resolve(flags.report));
        } catch {
          throw new CommandFailure(
            'PROJECT_INTERCHANGE_OUTPUT_UNSAFE',
            'Choose a report destination outside the saved project folder.',
          );
        }
      }
      if (existsSync(resolve(flags.report))) {
        throw new CommandFailure(
          'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
          `Report destination already exists: ${resolve(flags.report)}`,
        );
      }
    }
    const published = fcpxml
      ? await publishSavedFcpxml(
          flags.output!,
          savedTrack,
          head.bundle,
          folder!,
          assertCurrent,
          signal,
        )
      : bundle
        ? await publishSavedOtioz(
            flags.output!,
            result.value,
            savedTrack,
            head.bundle,
            folder!,
            assertCurrent,
            signal,
          )
        : {
            output: publishOtio(flags.output!, result.value, assertCurrent, signal),
            cleanupWarning: false,
          };
    const output = published.output;
    const report = {
      kind: 'project-interchange-export',
      format: fcpxml ? 'fcpxml-1.10' : bundle ? 'otioz' : 'otio',
      ok: true,
      outputPath: output,
      inputKind: 'saved-project-track',
      projectId,
      revision: head.revision,
      trackId: flags.track,
      sourceFrameRate:
        head.bundle.timeline.compositions[head.bundle.timeline.rootCompositionId]!.frameRate,
      ...(published.cleanupWarning
        ? { warnings: ['A private interchange staging folder could not be fully removed.'] }
        : {}),
      projectFidelity: 'cut-only',
      losses: [
        ...result.losses.filter((loss) => !(bundle || fcpxml) || loss.code !== 'media-unresolved'),
        {
          code: 'other-project-edits-omitted',
          path: '$',
          message: fcpxml
            ? 'Other tracks, audio, color interpretation, project grades, transforms, animations and markers are not exported.'
            : 'Other tracks, audio, project grades, transforms, animations, markers, and project frame rate are not exported; cut timing uses integer microseconds.',
        },
      ],
    };
    if (flags.report) {
      const reportPath = publishSingleSidecar(flags.report, report, assertCurrent, signal);
      Object.assign(report, { reportPath });
    }
    if (json) emitJson(report);
    else {
      logSuccess(`Exported saved track to ${output} (${head.revision}).`);
      for (const loss of report.losses) logWarn(loss.message);
    }
    return 0;
  };
  try {
    if (folder) {
      const result = await withProjectFolderOperation(folder, projectId, false, (db) =>
        exportHead(readSavedProjectLifecycleFromDatabase(db, projectId), () =>
          readSavedProjectLifecycleFromDatabase(db, projectId),
        ),
      );
      if (!result.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
          result.message,
        );
      return result.value;
    }
    return await exportHead(readSavedProjectLifecycle(database, projectId), () =>
      readSavedProjectLifecycle(database, projectId),
    );
  } catch (error) {
    if (interrupted) {
      logError('The interchange export was cancelled.');
      return interrupted === 'SIGTERM' ? 143 : 130;
    }
    throw error;
  } finally {
    if (controller) {
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onTerminate);
    }
    if (folder) await folder.close();
  }
}

async function publishSavedFcpxml(
  destination: string,
  track: TrackV1,
  bundle: ProjectDocumentBundle,
  folder: ProjectFolderHandle,
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<{ output: string; cleanupWarning: boolean }> {
  const safeDestination = async (path: string): Promise<string> => {
    try {
      return await otiozOutsideProject(folder.root, path);
    } catch {
      signal?.throwIfAborted();
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_OUTPUT_UNSAFE',
        'Choose an FCPXML destination outside the saved project folder.',
      );
    }
  };
  const output = await safeDestination(destination);
  const root = bundle.timeline.compositions[bundle.timeline.rootCompositionId];
  const visual = bundle.visual.compositions[bundle.visual.rootCompositionId];
  if (
    !root ||
    !visual ||
    root.width !== visual.width ||
    root.height !== visual.height ||
    root.frameRate.num * visual.frameRate.den !== visual.frameRate.num * root.frameRate.den
  )
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_UNSUPPORTED',
      'The saved sequence format bindings do not match.',
    );
  const ids = [...new Set(track.clips.map((clip) => (clip.kind === 'video' ? clip.assetId : '')))];
  if (!ids.length || ids.length > MAX_OTIOZ_ASSETS || ids.includes(''))
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_LIMIT',
      'The FCPXML selection exceeds its media count limit.',
    );
  let total = 0;
  for (const id of ids) {
    const asset = bundle.visual.assets[id];
    if (
      !asset ||
      asset.kind !== 'video' ||
      !asset.sha256 ||
      !/^[a-f0-9]{64}$/u.test(asset.sha256) ||
      !Number.isSafeInteger(asset.bytes) ||
      !asset.bytes ||
      asset.bytes < 1
    )
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_MEDIA_UNAVAILABLE',
        'A selected original has no verified media identity.',
      );
    total += asset.bytes;
    if (total > MAX_OTIOZ_MEDIA_BYTES)
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_LIMIT',
        'Selected originals exceed the 2 GiB FCPXML limit.',
      );
  }
  signal?.throwIfAborted();
  let space: Awaited<ReturnType<typeof statfs>>;
  try {
    space = await statfs(dirname(output), { bigint: true });
  } catch {
    signal?.throwIfAborted();
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_SPACE',
      'The destination volume space could not be checked.',
    );
  }
  if (space.bavail * space.bsize < BigInt(total) * 2n + 32n * 1024n * 1024n)
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_SPACE',
      'The destination volume lacks space for verified originals and the FCPXML folder.',
    );
  let scratch: string;
  try {
    scratch = await mkdtemp(join(dirname(output), '.joy-fcpxml-'));
  } catch {
    signal?.throwIfAborted();
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_WRITE_FAILED',
      'The FCPXML staging directory could not be created.',
    );
  }
  const disposers: Array<() => Promise<void>> = [];
  let cleanupWarning = false;
  let published = false;
  try {
    if (dirname(await safeDestination(join(scratch, 'stage'))) !== scratch)
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_OUTPUT_UNSAFE',
        'The FCPXML staging directory changed.',
      );
    const media: FcpxmlVerifiedMedia[] = [];
    for (const id of ids) {
      signal?.throwIfAborted();
      const asset = bundle.visual.assets[id]!;
      const result = await materializeProjectFolderAsset(
        folder,
        { id, kind: 'video', sha256: asset.sha256!, bytes: asset.bytes! },
        scratch,
        signal,
      );
      if (!result.ok) {
        signal?.throwIfAborted();
        throw new CommandFailure(
          'PROJECT_INTERCHANGE_MEDIA_UNAVAILABLE',
          'A selected owned original could not be verified.',
        );
      }
      disposers.push(() => result.value.dispose());
      try {
        media.push(
          await probeFcpxmlMedia(id, result.value.path, asset.sha256!, asset.bytes!, signal),
        );
      } catch {
        signal?.throwIfAborted();
        throw new CommandFailure(
          'PROJECT_INTERCHANGE_MEDIA_TYPE',
          'A selected original does not have a supported verified constant frame cadence.',
        );
      }
    }
    const result = exportResolvedFcpxmlCutList({
      name: bundle.visual.title,
      width: root.width,
      height: root.height,
      frameRate: { numerator: root.frameRate.num, denominator: root.frameRate.den },
      clips: track.clips.map((clip) => {
        if (clip.kind !== 'video')
          throw new CommandFailure(
            'PROJECT_INTERCHANGE_UNSUPPORTED',
            'The selected track is not a video cut list.',
          );
        return {
          id: clip.id,
          assetId: clip.assetId,
          startUs: clip.startUs,
          durationUs: clip.durationUs,
          sourceInUs: clip.sourceInUs,
        };
      }),
      media: media.map((item) => ({
        assetId: item.assetId,
        relativePath: item.relativePath,
        width: item.width,
        height: item.height,
        frameRate: item.frameRate,
        startUs: item.startUs,
        constantFrameRate: item.constantFrameRate,
        durationUs: item.durationUs,
      })),
    });
    if (!result.ok)
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_UNSUPPORTED',
        'The selected cuts do not fit the verified source frame grid.',
      );
    try {
      cleanupWarning = await publishFcpxmlDirectory(
        output,
        folder.root,
        result.xml,
        media,
        assertCurrent,
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof CommandFailure || error instanceof StaleProjectHeadError) throw error;
      if (error instanceof FcpxmlOutputUnsafeError)
        throw new CommandFailure(
          'PROJECT_INTERCHANGE_OUTPUT_UNSAFE',
          'The FCPXML destination changed or is inside the saved project.',
        );
      throw new CommandFailure(
        (error as NodeJS.ErrnoException).code === 'EEXIST'
          ? 'PROJECT_INTERCHANGE_OUTPUT_EXISTS'
          : 'PROJECT_INTERCHANGE_WRITE_FAILED',
        'The FCPXML folder could not be published. Choose a new writable destination.',
      );
    }
    published = true;
  } finally {
    for (const dispose of disposers.reverse())
      try {
        await dispose();
      } catch {
        cleanupWarning = true;
      }
    try {
      await rm(scratch, { recursive: true, force: true });
    } catch {
      cleanupWarning = true;
    }
    if (cleanupWarning && !published)
      logWarn('A private FCPXML staging folder could not be fully removed.');
  }
  return { output, cleanupWarning };
}

async function publishSavedOtioz(
  destination: string,
  timeline: Record<string, unknown>,
  track: TrackV1,
  bundle: ProjectDocumentBundle,
  folder: ProjectFolderHandle,
  assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<{ output: string; cleanupWarning: boolean }> {
  const safeDestination = async (path: string): Promise<string> => {
    try {
      return await otiozOutsideProject(folder.root, path);
    } catch {
      signal?.throwIfAborted();
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_OUTPUT_UNSAFE',
        'Choose an OTIOZ destination outside the saved project folder.',
      );
    }
  };
  const output = await safeDestination(destination);
  const ids = [...new Set(track.clips.map((clip) => (clip.kind === 'video' ? clip.assetId : '')))];
  if (!ids.length || ids.length > MAX_OTIOZ_ASSETS || ids.includes(''))
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_LIMIT',
      'The OTIOZ selection exceeds its media count limit.',
    );
  let total = 0;
  for (const id of ids) {
    const asset = bundle.visual.assets[id];
    if (
      !asset ||
      asset.kind !== 'video' ||
      !asset.sha256 ||
      !/^[a-f0-9]{64}$/u.test(asset.sha256) ||
      !Number.isSafeInteger(asset.bytes) ||
      !asset.bytes ||
      asset.bytes < 1
    )
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_MEDIA_UNAVAILABLE',
        'A selected original has no verified media identity.',
      );
    total += asset.bytes;
    if (total > MAX_OTIOZ_MEDIA_BYTES)
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_LIMIT',
        'Selected originals exceed the 2 GiB OTIOZ limit.',
      );
  }
  signal?.throwIfAborted();
  let space: Awaited<ReturnType<typeof statfs>>;
  try {
    space = await statfs(dirname(output), { bigint: true });
  } catch {
    signal?.throwIfAborted();
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_SPACE',
      'The destination volume space could not be checked.',
    );
  }
  if (space.bavail * space.bsize < BigInt(total) * 2n + 32n * 1024n * 1024n)
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_SPACE',
      'The destination volume lacks space for the verified originals and OTIOZ stage.',
    );
  let directory: string;
  try {
    directory = await mkdtemp(join(dirname(output), '.joy-otioz-'));
  } catch {
    signal?.throwIfAborted();
    throw new CommandFailure(
      'PROJECT_INTERCHANGE_WRITE_FAILED',
      'The OTIOZ staging directory could not be created.',
    );
  }
  const disposers: Array<() => Promise<void>> = [];
  let published = false;
  let cleanupWarning = false;
  try {
    if (dirname(await safeDestination(join(directory, 'bundle.otioz'))) !== directory)
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_OUTPUT_UNSAFE',
        'The OTIOZ staging directory changed.',
      );
    const media: OtiozOwnedMedia[] = [];
    for (const id of ids) {
      signal?.throwIfAborted();
      const asset = bundle.visual.assets[id]!;
      const materialized = await materializeProjectFolderAsset(
        folder,
        { id, kind: 'video', sha256: asset.sha256!, bytes: asset.bytes! },
        directory,
        signal,
      );
      if (!materialized.ok) {
        signal?.throwIfAborted();
        throw new CommandFailure(
          'PROJECT_INTERCHANGE_MEDIA_UNAVAILABLE',
          'A selected owned original could not be verified.',
        );
      }
      disposers.push(() => materialized.value.dispose());
      let extension: OtiozOwnedMedia['extension'];
      try {
        extension = await probeOtiozMedia(materialized.value.path, signal);
      } catch {
        signal?.throwIfAborted();
        throw new CommandFailure(
          'PROJECT_INTERCHANGE_MEDIA_TYPE',
          'A selected original is not a supported verified MP4 or QuickTime video.',
        );
      }
      media.push({
        assetId: id,
        path: materialized.value.path,
        sha256: asset.sha256!,
        bytes: asset.bytes!,
        extension,
      });
    }
    const stage = join(directory, 'bundle.otioz');
    try {
      await createOtiozBundle(stage, timeline, media, signal);
    } catch {
      signal?.throwIfAborted();
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_WRITE_FAILED',
        'The OTIOZ stage or selected original could not be verified.',
      );
    }
    if (
      (await safeDestination(destination)) !== output ||
      dirname(await safeDestination(stage)) !== directory
    )
      throw new CommandFailure(
        'PROJECT_INTERCHANGE_OUTPUT_UNSAFE',
        'The OTIOZ destination changed before publication.',
      );
    assertCurrent();
    try {
      linkSync(stage, output);
    } catch (error) {
      throw new CommandFailure(
        (error as NodeJS.ErrnoException).code === 'EEXIST'
          ? 'PROJECT_INTERCHANGE_OUTPUT_EXISTS'
          : 'PROJECT_INTERCHANGE_WRITE_FAILED',
        'Could not publish the OTIOZ file. Choose a new writable destination.',
      );
    }
    published = true;
  } finally {
    for (const dispose of disposers.reverse())
      try {
        await dispose();
      } catch {
        cleanupWarning = true;
      }
    try {
      await rm(directory, { recursive: true, force: true });
    } catch {
      cleanupWarning = true;
    }
    if (cleanupWarning && !published)
      logWarn('A private OTIOZ staging folder could not be fully removed.');
  }
  return { output, cleanupWarning };
}

async function runPackage(args: string[], flags: CliFlags, json: boolean): Promise<number> {
  const usage =
    'Usage: joy-media project package pack <catalog-id> --output <new-file.joyproject.json> [--expected-revision <revision>] [--sqlite-path <path>] [--project-folder <directory>]';
  if (args[1] === 'inspect') {
    if (
      args.length !== 3 ||
      flags.output !== undefined ||
      flags.project !== undefined ||
      flags.expectedRevision !== undefined ||
      flags.expectedPackageDigest !== undefined ||
      flags.apply ||
      flags.idempotencyKey !== undefined
    ) {
      throw usageFailure(
        'Usage: joy-media project package inspect <file.joyproject.json> [--format=json]. Read-only validation only.',
      );
    }
    try {
      const result = inspectProjectPackageFile(args[2]!);
      if (json) emitJson(result);
      else {
        logSuccess('Project package is valid.');
        logStep(
          'Package contents',
          `${result.documents.compositions} compositions, ${result.documents.assets} assets, ${result.media.embedded} embedded media verified (${result.media.verifiedBytes} bytes), ${result.media.missing} missing media.`,
        );
      }
      return 0;
    } catch (error) {
      if (error instanceof ProjectPackageInspectionError) {
        throw new CommandFailure(error.code, error.message);
      }
      throw error;
    }
  }
  if (args[1] === 'unpack') return await runPackageUnpack(args, flags, json);
  if (
    args[1] !== 'pack' ||
    args.length !== 3 ||
    flags.output === undefined ||
    flags.expectedPackageDigest !== undefined
  ) {
    throw usageFailure(usage);
  }
  try {
    if (flags.project !== undefined && flags.project !== args[2]) {
      throw new ProjectPackagePackError(
        'PROJECT_PACKAGE_SCOPE_MISMATCH',
        'The positional catalog ID must match --project.',
      );
    }
    const databasePath = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
    const folder = await openSelectedFolder(
      folderProfile(flags.sqlitePath).catalogPath,
      args[2]!,
      flags.projectFolder,
      'read-only',
    );
    const result = folder
      ? await packFolderProjectPackage(folder, flags.output, flags.expectedRevision)
      : packSavedProjectPackage(databasePath, args[2]!, flags.output, flags.expectedRevision);
    if (json) emitJson(result);
    else {
      logSuccess(`Created editable project package at ${c(result.outputPath, 'bold')}.`);
      for (const warning of result.warnings) {
        logWarn(`${warning.code}: media asset ${warning.assetId} was omitted.`);
      }
      if (result.warningsOmitted > 0) {
        logWarn(`${result.warningsOmitted} additional media warning(s) were summarized.`);
      }
    }
    return 0;
  } catch (error) {
    if (error instanceof ProjectPackagePackError) {
      throw new CommandFailure(error.code, error.message);
    }
    throw error;
  }
}

async function runPackageUnpack(args: string[], flags: CliFlags, json: boolean): Promise<number> {
  const usage =
    'Usage: joy-media project package unpack <file.joyproject.json> --project <new-id> --idempotency-key <key> [--apply --expected-package-digest <sha256>] [--sqlite-path <path>] [--projects-root <directory>] [--format=json].';
  if (
    args.length !== 3 ||
    args[2] === undefined ||
    flags.project === undefined ||
    flags.idempotencyKey === undefined ||
    flags.output !== undefined ||
    flags.expectedRevision !== undefined ||
    flags.expectedGeneration !== undefined
  )
    throw usageFailure(usage);
  try {
    flags.machine?.signal.throwIfAborted();
    const options = {
      packagePath: args[2],
      projectId: flags.project,
      requestKey: flags.idempotencyKey,
      apply: Boolean(flags.apply),
      expectedPackageDigest: flags.expectedPackageDigest,
      databasePath: flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }),
    };
    const result =
      flags.projectsRoot !== undefined
        ? await unpackFolderProjectPackageFile({ ...options, projectsRoot: flags.projectsRoot })
        : unpackProjectPackageFile(options);
    if (json)
      emitJson(
        result.cleanupWarning === true
          ? { ...result, warnings: [FOLDER_CREATION_CLEANUP_WARNING] }
          : result,
      );
    else if (result.kind === 'project-package-unpack-prepared') {
      logStep(
        'Package import',
        `Ready to create new project ${result.projectId} (${result.media.embedded} embedded, ${result.media.missing} missing media).`,
      );
      logWarn(
        'Review the package import, then pass --apply to save it. No project data was changed.',
      );
      logStep('Reviewed package digest', result.contentDigest);
    } else {
      logSuccess(`Imported editable package into a new saved project (${result.projectId}).`);
      if (result.cleanupWarning === true) logWarn(FOLDER_CREATION_CLEANUP_WARNING);
      logStep(
        'Package contents',
        `${result.documents.compositions} compositions, ${result.documents.assets} assets, ${result.media.embedded} embedded and ${result.media.missing} missing media.`,
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof ProjectPackageUnpackError) {
      if (error.cleanupWarning === true) {
        logWarn(FOLDER_CREATION_CLEANUP_WARNING);
        logError(error.message);
        if (json)
          emitJson({
            type: 'error',
            code: error.code,
            message: error.message,
            cleanupWarning: true,
            warnings: [FOLDER_CREATION_CLEANUP_WARNING],
          });
        return 1;
      }
      throw new CommandFailure(error.code, error.message);
    }
    if (error instanceof ProjectPackageInspectionError)
      throw new CommandFailure(error.code, error.message);
    throw error;
  }
}

async function runProjectLifecycleStatus(
  args: string[],
  flags: CliFlags,
  json: boolean,
): Promise<number> {
  const projectId = args[1];
  if (
    args.length !== 2 ||
    projectId === undefined ||
    flags.apply ||
    flags.expectedRevision !== undefined ||
    flags.idempotencyKey !== undefined
  )
    throw usageFailure(
      'Usage: joy-media project status <catalog-id> [--project-folder <directory>] [--sqlite-path <path>] [--format=json]. This command is read-only.',
    );

  const databasePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  if (flags.projectFolder === undefined && !existsSync(databasePath)) {
    if (json) emitJson(projectLifecycleStatus(projectId, 'missing'));
    else logStep('Project status', 'missing');
    return 0;
  }

  let lifecycle: ReturnType<typeof readSavedProjectLifecycle>;
  const folder = await openSelectedFolder(
    folderProfile(flags.sqlitePath).catalogPath,
    projectId,
    flags.projectFolder,
    'read-only',
  );
  try {
    if (folder) {
      const result = await withProjectFolderOperation(folder, projectId, false, (db) =>
        readSavedProjectLifecycleFromDatabase(db, projectId),
      );
      if (!result.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
          result.message,
        );
      lifecycle = result.value;
    } else lifecycle = readSavedProjectLifecycle(databasePath, projectId);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof InvalidProjectHeadInputError) {
      if (flags.projectFolder === undefined && hasLegacyProjectSnapshot(databasePath, projectId)) {
        if (json) emitJson(projectLifecycleStatus(projectId, 'legacy'));
        else logStep('Project status', 'legacy');
        return 0;
      }
      throw usageFailure('The project ID must be a valid native catalog ID.');
    }
    throw new CommandFailure(
      'PROJECT_HEAD_UNREADABLE',
      'The saved project status could not be read.',
    );
  } finally {
    if (folder) await folder.close();
  }

  if (lifecycle.kind === 'found') {
    const status =
      lifecycle.state === 'active'
        ? 'found'
        : lifecycle.state === 'unsupported'
          ? 'unsupported'
          : lifecycle.state;
    const result = {
      ...projectLifecycleStatus(projectId, status, folder !== undefined),
      revision: lifecycle.head.revision,
      title: lifecycle.head.bundle.visual.title,
      lifecycleState: lifecycle.state,
      generation: lifecycle.generation,
      lifecycleRevision: lifecycle.lifecycleRevision,
    };
    if (json) emitJson(result);
    else {
      logStep('Project status', status);
      logStep('Saved revision', lifecycle.head.revision);
      logStep('Lifecycle generation', String(lifecycle.generation));
      logStep('Title', lifecycle.head.bundle.visual.title);
    }
    return 0;
  }

  let status: 'missing' | 'purged' | 'legacy' = lifecycle.kind;
  if (
    flags.projectFolder === undefined &&
    status === 'missing' &&
    hasLegacyProjectSnapshot(databasePath, projectId)
  )
    status = 'legacy';
  const result = projectLifecycleStatus(
    projectId,
    status,
    status === 'legacy'
      ? flags.projectFolder !== undefined
      : folder !== undefined || flags.projectFolder !== undefined,
  );
  if (json) emitJson(result);
  else logStep('Project status', status);
  return 0;
}

function projectLifecycleStatus(
  projectId: string,
  status: 'found' | 'missing' | 'purged' | 'legacy' | 'trashed' | 'trashed-changed' | 'unsupported',
  folder = false,
) {
  return {
    version: 1,
    kind: 'project-lifecycle-status',
    projectId,
    status,
    revision: null as string | null,
    lifecycleState: status === 'found' ? 'active' : status,
    generation: 0,
    lifecycleRevision: null as string | null,
    capabilities: {
      nativeTrashRestore: 'supported',
      nativePermanentPurge: folder ? 'unsupported' : 'desktop-host-only',
    },
  };
}

async function runProjectLifecycleTransition(
  args: string[],
  flags: CliFlags,
  json: boolean,
  action: 'trash' | 'restore',
): Promise<number> {
  const projectId = args[1];
  const expectedRevision = flags.expectedRevision;
  const expectedGeneration = flags.expectedGeneration;
  const requestKey = flags.idempotencyKey;
  const usage = `Usage: joy-media project ${action} <catalog-id> --expected-revision <revision> --expected-generation <n> --idempotency-key <key> --apply [--project-folder <directory>] [--sqlite-path <path>] [--format=json].`;
  if (
    args.length !== 2 ||
    projectId === undefined ||
    expectedRevision === undefined ||
    expectedRevision.length === 0 ||
    expectedGeneration === undefined ||
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 0 ||
    requestKey === undefined ||
    requestKey.trim().length === 0 ||
    requestKey.length > 256
  )
    throw usageFailure(usage);
  if (!flags.apply)
    throw new CommandFailure(
      'APPROVAL_REQUIRED',
      `Project ${action} requires explicit --apply approval. No project data was changed.`,
    );

  const policyDigest = createHash('sha256')
    .update('joy-media-cli-native-project-lifecycle-v1', 'utf8')
    .digest('hex');
  const operationDigest = createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        operation: `project.${action}`,
        projectId,
        expectedRevision,
        expectedGeneration,
        approval: 'explicit-cli-apply',
      }),
      'utf8',
    )
    .digest('hex');

  const folder = await openSelectedFolder(
    folderProfile(flags.sqlitePath).catalogPath,
    projectId,
    flags.projectFolder,
    'write',
  );
  if (folder) {
    let response: {
      version: 1;
      kind: 'project-trashed' | 'project-restored';
      projectId: string;
      baseRevision: string | null;
      resultingRevision: string;
      replayed: boolean;
    };
    let operationFailed = false;
    let closeFailed = false;
    try {
      flags.machine?.signal.throwIfAborted();
      const result = await withProjectFolderOperation(folder, projectId, true, (db) => {
        const store = new SqliteProjectHeadStore({ database: db });
        try {
          const observed = readSavedProjectLifecycleFromDatabase(db, projectId);
          if (observed.kind !== 'found')
            throw new CommandFailure(
              'PROJECT_HEAD_NOT_FOUND',
              'No saved native project matches that ID.',
            );
          const receipt = store.transitionProjectLifecycle({
            action,
            projectId,
            requestKey,
            expectedRevision,
            expectedGeneration,
            policyDigest,
            operationDigest,
          });
          return {
            version: 1 as const,
            kind: (action === 'trash' ? 'project-trashed' : 'project-restored') as
              'project-trashed' | 'project-restored',
            projectId,
            baseRevision: receipt.baseRevision,
            resultingRevision: receipt.resultingRevision,
            replayed: receipt.replayed,
          };
        } finally {
          store.close();
        }
      });
      if (!result.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
          result.message,
        );
      response = result.value;
    } catch (error) {
      operationFailed = true;
      if (error instanceof CommandFailure) throw error;
      if (error instanceof InvalidProjectHeadInputError)
        throw usageFailure(
          'The project ID, revision or request key is not valid for the native store.',
        );
      if (error instanceof ProjectHeadRequestConflictError)
        throw new CommandFailure(
          'PROJECT_HEAD_REQUEST_CONFLICT',
          `That idempotency key is already bound to a different project ${action} request.`,
        );
      if (error instanceof ProjectHeadRequestRetiredError)
        throw new CommandFailure(
          'PROJECT_HEAD_REQUEST_RETIRED',
          `That project ${action} request was retired.`,
        );
      if (error instanceof ProjectLifecycleConflictError)
        throw new CommandFailure(
          'PROJECT_LIFECYCLE_CONFLICT',
          `The saved project is not in the state required to ${action} it.`,
        );
      if (error instanceof ProjectLifecycleUnsupportedError)
        throw new CommandFailure(
          'PROJECT_LIFECYCLE_UNSUPPORTED',
          'The saved project lifecycle schema is newer than this CLI supports.',
        );
      if (error instanceof ProjectHeadPublicationInProgressError)
        throw new CommandFailure(
          'PROJECT_HEAD_BUSY',
          'A saved project operation is in progress. Retry after it finishes.',
        );
      throw error;
    } finally {
      try {
        await folder.close();
      } catch {
        closeFailed = true;
      }
    }
    if (closeFailed && !operationFailed)
      throw new CommandFailure(
        'PROJECT_LIFECYCLE_OUTCOME_UNKNOWN',
        `The project ${action} may have completed, but the project folder did not close cleanly. ` +
          `Inspect the saved project. Retry only the exact original ${action} request, including its expected revision, expected generation and idempotency key.`,
      );
    if (json) emitJson(response);
    else
      logSuccess(
        action === 'trash'
          ? `Moved saved project to Trash (${projectId}).`
          : `Restored saved project (${projectId}).`,
      );
    return 0;
  }

  const databasePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  if (!existsSync(databasePath))
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'No saved native project matches that ID.');
  // This read-only preflight keeps unknown/legacy profiles from being provisioned
  // merely because a lifecycle action was denied. The store repeats both CAS
  // checks under BEGIN IMMEDIATE to close races after this read.
  let observed: ReturnType<typeof readSavedProjectLifecycle>;
  try {
    observed = readSavedProjectLifecycle(databasePath, projectId);
  } catch {
    throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be read.');
  }
  if (observed.kind !== 'found')
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'No saved native project matches that ID.');
  // Do not reject on the observed tokens here: an exact prior request must
  // replay even after later edits/cycles. New requests are fenced by the
  // transactional revision and generation checks below.
  let store: SqliteProjectHeadStore;
  try {
    store = new SqliteProjectHeadStore(databasePath);
  } catch {
    throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be opened.');
  }
  try {
    flags.machine?.signal.throwIfAborted();
    const receipt = store.transitionProjectLifecycle({
      action,
      projectId,
      requestKey,
      expectedRevision,
      expectedGeneration,
      policyDigest,
      operationDigest,
    });
    const result = {
      version: 1,
      kind: action === 'trash' ? 'project-trashed' : 'project-restored',
      projectId,
      baseRevision: receipt.baseRevision,
      resultingRevision: receipt.resultingRevision,
      replayed: receipt.replayed,
    };
    if (json) emitJson(result);
    else
      logSuccess(
        action === 'trash'
          ? `Moved saved project to Trash (${projectId}).`
          : `Restored saved project (${projectId}).`,
      );
    return 0;
  } catch (error) {
    if (error instanceof InvalidProjectHeadInputError)
      throw usageFailure(
        'The project ID, revision or request key is not valid for the native store.',
      );
    if (error instanceof ProjectHeadRequestConflictError)
      throw new CommandFailure(
        'PROJECT_HEAD_REQUEST_CONFLICT',
        `That idempotency key is already bound to a different project ${action} request.`,
      );
    if (error instanceof ProjectLifecycleConflictError)
      throw new CommandFailure(
        'PROJECT_LIFECYCLE_CONFLICT',
        `The saved project is not in the state required to ${action} it.`,
      );
    if (error instanceof ProjectLifecycleUnsupportedError)
      throw new CommandFailure(
        'PROJECT_LIFECYCLE_UNSUPPORTED',
        'The saved project lifecycle schema is newer than this CLI supports.',
      );
    throw error;
  } finally {
    store.close();
  }
}

async function runDuplicateNative(args: string[], flags: CliFlags, json: boolean): Promise<number> {
  const sourceProjectId = args[1];
  const title = args.slice(2).join(' ').trim();
  const expectedSourceRevision = flags.expectedRevision;
  const requestKey = flags.idempotencyKey;
  const usage =
    'Usage: joy-media project duplicate <source-catalog-id> <title...> --expected-revision <revision> --idempotency-key <key> --apply [--sqlite-path <path>] [--project-folder <directory>] [--projects-root <directory>] [--format=json].';
  if (
    args.length < 3 ||
    sourceProjectId === undefined ||
    title.length === 0 ||
    title.length > 255 ||
    hasControlCharacter(title) ||
    expectedSourceRevision === undefined ||
    expectedSourceRevision.length === 0 ||
    requestKey === undefined ||
    requestKey.trim().length === 0 ||
    requestKey.length > 256
  )
    throw usageFailure(usage);
  if (!flags.apply)
    throw new CommandFailure(
      'APPROVAL_REQUIRED',
      'Project duplication requires explicit --apply approval. No project data was changed.',
    );

  const databasePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  const duplicatedProjectId = deterministicDuplicateProjectId(sourceProjectId, requestKey);
  const folderResult = await tryDuplicateFolderProject({
    catalogPath: databasePath,
    sourceProjectId,
    expectedSourceRevision,
    projectId: duplicatedProjectId,
    requestKey,
    title,
    explicitFolder: flags.projectFolder,
    projectsRoot: flags.projectsRoot,
    native: flags.native,
    signal: flags.machine?.signal,
  });
  if (folderResult !== undefined) {
    const response = duplicateResponse(
      sourceProjectId,
      expectedSourceRevision,
      duplicatedProjectId,
      title,
      folderResult.resultingRevision,
      folderResult.replayed,
    );
    if (json)
      emitJson(
        folderResult.cleanupWarning === true
          ? { ...response, cleanupWarning: true, warnings: [FOLDER_DUPLICATE_CLEANUP_WARNING] }
          : response,
      );
    else {
      logSuccess(
        `Duplicated saved folder project as ${c(title, 'bold')} (${duplicatedProjectId}).`,
      );
      if (folderResult.cleanupWarning === true) logWarn(FOLDER_DUPLICATE_CLEANUP_WARNING);
    }
    return 0;
  }
  if (!existsSync(databasePath))
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'No saved native project matches that ID.');

  const policyDigest = 'native-project-duplicate-v1';
  const operationDigest = createHash('sha256')
    .update(
      JSON.stringify({
        operation: 'project.duplicate.native',
        sourceProjectId,
        expectedSourceRevision,
        title,
      }),
      'utf8',
    )
    .digest('hex');
  const report = (resultingRevision: string, replayed: boolean): number => {
    const response = duplicateResponse(
      sourceProjectId,
      expectedSourceRevision,
      duplicatedProjectId,
      title,
      resultingRevision,
      replayed,
    );
    if (json) emitJson(response);
    else logSuccess(`Duplicated saved project as ${c(title, 'bold')} (${duplicatedProjectId}).`);
    return 0;
  };
  const readReplay = () => {
    try {
      return readSavedProjectOperationReceipt(databasePath, {
        projectId: duplicatedProjectId,
        requestKey,
        expectedRevision: null,
        policyDigest,
        operationDigest,
      });
    } catch (error) {
      if (error instanceof ProjectHeadRequestConflictError)
        throw new CommandFailure(
          'PROJECT_HEAD_REQUEST_CONFLICT',
          'That idempotency key is already bound to a different project duplication request.',
        );
      if (error instanceof ProjectHeadRequestRetiredError)
        throw new CommandFailure(
          'PROJECT_HEAD_REQUEST_RETIRED',
          'That duplication request was retired.',
        );
      throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be read.');
    }
  };
  const priorReceipt = readReplay();
  if (priorReceipt !== undefined) return report(priorReceipt.resultingRevision, true);

  let sourceHead: ReturnType<typeof readSavedProjectHead>;
  try {
    sourceHead = readSavedProjectHead(databasePath, sourceProjectId);
  } catch (error) {
    if (error instanceof InvalidProjectHeadInputError) {
      if (hasLegacyProjectSnapshot(databasePath, sourceProjectId)) throw legacyDuplicateFailure();
      throw usageFailure('The source must be a valid saved native catalog ID.');
    }
    throw new CommandFailure(
      'PROJECT_HEAD_UNREADABLE',
      'The saved source project could not be read.',
    );
  }
  if (sourceHead === undefined) {
    // Another caller may finish a duplicate before the source disappears.
    const receipt = readReplay();
    if (receipt !== undefined) return report(receipt.resultingRevision, true);
    if (hasLegacyProjectSnapshot(databasePath, sourceProjectId)) throw legacyDuplicateFailure();
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'No saved native project matches that ID.');
  }

  let store: SqliteProjectHeadStore;
  try {
    store = new SqliteProjectHeadStore(databasePath);
  } catch {
    throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be opened.');
  }
  try {
    flags.machine?.signal.throwIfAborted();
    const result = store.duplicateProjectFromSource({
      sourceProjectId,
      expectedSourceRevision,
      projectId: duplicatedProjectId,
      requestKey,
      title,
    });
    return report(result.receipt.resultingRevision, result.replayed);
  } catch (error) {
    if (error instanceof InvalidProjectHeadInputError)
      throw new CommandFailure(
        'PROJECT_DUPLICATE_INVALID_SOURCE',
        'The saved project documents could not be duplicated safely.',
      );
    if (error instanceof ProjectHeadRequestConflictError)
      throw new CommandFailure(
        'PROJECT_HEAD_REQUEST_CONFLICT',
        'That idempotency key is already bound to a different project duplication request.',
      );
    if (error instanceof ProjectHeadRequestRetiredError)
      throw new CommandFailure(
        'PROJECT_HEAD_REQUEST_RETIRED',
        'That duplication request was retired.',
      );
    if (error instanceof ProjectHeadTrashedError)
      throw new CommandFailure(
        'PROJECT_TRASHED',
        'Restore the source project before duplicating it.',
      );
    if (error instanceof ProjectHeadPublicationInProgressError)
      throw new CommandFailure(
        'PROJECT_HEAD_BUSY',
        'A saved project operation is in progress. Retry after it finishes.',
      );
    if (error instanceof ProjectHeadDuplicateTargetConflictError)
      throw new CommandFailure(
        'PROJECT_DUPLICATE_ID_CONFLICT',
        'The deterministic duplicate identity is already occupied by another saved project.',
      );
    if (error instanceof StaleProjectHeadError) {
      throw error;
    }
    throw error;
  } finally {
    store.close();
  }
}

function deterministicDuplicateProjectId(sourceProjectId: string, requestKey: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([sourceProjectId, requestKey]), 'utf8')
    .digest('hex');
  return `duplicate-${digest}`;
}

function duplicateResponse(
  sourceProjectId: string,
  sourceRevision: string,
  projectId: string,
  title: string,
  resultingRevision: string,
  replayed: boolean,
) {
  return {
    version: 1,
    kind: 'project-duplicated',
    sourceProjectId,
    sourceRevision,
    projectId,
    title,
    baseRevision: null,
    resultingRevision,
    replayed,
  };
}

function legacyDuplicateFailure(): CommandFailure {
  return new CommandFailure(
    'PROJECT_DUPLICATE_LEGACY_UNSUPPORTED',
    'The source exists only in legacy Browser/SQLite storage and has no saved native project head.',
  );
}

function hasLegacyProjectSnapshot(databasePath: string, projectId: string): boolean {
  if (!existsSync(databasePath)) return false;
  let database: DatabaseSync;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
  } catch {
    return false;
  }
  try {
    const table = database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'snapshots'")
      .get();
    if (table === undefined) return false;
    return (
      database.prepare('SELECT 1 FROM snapshots WHERE project_id = ? LIMIT 1').get(projectId) !==
      undefined
    );
  } catch {
    return false;
  } finally {
    database.close();
  }
}

function parseRename(
  args: string[],
  flags: CliFlags,
): { projectId: string; title: string; expectedRevision: string; requestKey: string } {
  const projectId = args[1];
  const title = args.slice(2).join(' ').trim();
  const expectedRevision = flags.expectedRevision;
  const requestKey = flags.idempotencyKey;
  const usage =
    'Usage: joy-media project rename <catalog-id> <title...> --expected-revision <revision> --idempotency-key <key> --apply [--sqlite-path <path>] [--json].';
  if (
    args.length < 3 ||
    projectId === undefined ||
    title.length === 0 ||
    title.length > 255 ||
    hasControlCharacter(title) ||
    expectedRevision === undefined ||
    expectedRevision.length === 0 ||
    requestKey === undefined ||
    requestKey.trim().length === 0 ||
    requestKey.length > 256
  )
    throw usageFailure(usage);
  if (!flags.apply)
    throw new CommandFailure(
      'APPROVAL_REQUIRED',
      'Project rename requires explicit --apply approval. No project data was changed.',
    );
  return { projectId, title, expectedRevision, requestKey };
}

async function runRenameFolderAware(
  args: string[],
  flags: CliFlags,
  json: boolean,
): Promise<number> {
  const { projectId, title, expectedRevision, requestKey } = parseRename(args, flags);
  const folder = await openLocatedFolder(
    folderProfile(flags.sqlitePath).catalogPath,
    projectId,
    'write',
  );
  if (!folder) return runRenameNative(args, flags, json);

  let response: {
    version: 1;
    kind: 'project-renamed';
    projectId: string;
    title: string;
    baseRevision: string | null;
    resultingRevision: string;
    replayed: boolean;
  };
  let operationFailed = false;
  let closeFailed = false;
  try {
    const result = await withProjectFolderOperation(folder, projectId, true, (db) => {
      const head = readSavedProjectHeadFromDatabase(db, projectId);
      if (head === undefined)
        throw new CommandFailure(
          'PROJECT_HEAD_NOT_FOUND',
          'No saved native project matches that ID.',
        );
      const policyDigest = createHash('sha256')
        .update('joy-media-cli-native-project-rename-v1')
        .digest('hex');
      const operationDigest = createHash('sha256')
        .update(JSON.stringify({ operation: 'project.rename', projectId, title }))
        .digest('hex');
      const identity = { projectId, requestKey, expectedRevision, policyDigest, operationDigest };
      const store = new SqliteProjectHeadStore({ database: db });
      try {
        const prior = store.readOperationReceipt(identity);
        if (prior !== undefined)
          return {
            version: 1 as const,
            kind: 'project-renamed' as const,
            projectId,
            title,
            baseRevision: prior.baseRevision,
            resultingRevision: prior.resultingRevision,
            replayed: true,
          };
        if (head.revision !== expectedRevision) throw new StaleProjectHeadError(head.revision);
        const updatedAt = nextStableProjectUpdateTime(head.bundle.visual.updatedAt);
        const bundle = { ...head.bundle, visual: { ...head.bundle.visual, title, updatedAt } };
        flags.machine?.signal.throwIfAborted();
        const receipt = store.commitWithUndo({ ...identity, bundle });
        return {
          version: 1 as const,
          kind: 'project-renamed' as const,
          projectId,
          title,
          baseRevision: receipt.baseRevision,
          resultingRevision: receipt.resultingRevision,
          replayed: false,
        };
      } finally {
        store.close();
      }
    });
    if (!result.ok)
      throw new CommandFailure(
        'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
        result.message,
      );
    response = result.value;
  } catch (error) {
    operationFailed = true;
    if (error instanceof InvalidProjectHeadInputError)
      throw usageFailure('The project ID or request key is not valid for the native store.');
    if (error instanceof ProjectHeadRequestConflictError)
      throw new CommandFailure(
        'PROJECT_HEAD_REQUEST_CONFLICT',
        'That idempotency key is already bound to a different rename request.',
      );
    if (error instanceof ProjectHeadRequestRetiredError)
      throw new CommandFailure('PROJECT_HEAD_REQUEST_RETIRED', 'That rename request was retired.');
    if (error instanceof ProjectHeadTrashedError)
      throw new CommandFailure('PROJECT_TRASHED', 'Restore the saved project before editing it.');
    if (error instanceof ProjectHeadPublicationInProgressError)
      throw new CommandFailure(
        'PROJECT_HEAD_BUSY',
        'A saved project operation is in progress. Retry after it finishes.',
      );
    throw error;
  } finally {
    try {
      await folder.close();
    } catch {
      if (!operationFailed) closeFailed = true;
    }
  }
  if (closeFailed) {
    throw new CommandFailure(
      'PROJECT_RENAME_OUTCOME_UNKNOWN',
      'The rename may have completed, but the project folder did not close cleanly. ' +
        'Inspect the saved project. Retry only the exact original rename request, including its expected revision and idempotency key.',
    );
  }
  if (json) emitJson(response);
  else logSuccess(`Renamed saved project to ${c(title, 'bold')} (${projectId}).`);
  return 0;
}

function runRenameNative(args: string[], flags: CliFlags, json: boolean): number {
  const { projectId, title, expectedRevision, requestKey } = parseRename(args, flags);
  const databasePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  let head: ReturnType<typeof readSavedProjectHead>;
  try {
    head = readSavedProjectHead(databasePath, projectId);
  } catch (error) {
    if (error instanceof InvalidProjectHeadInputError)
      throw usageFailure('The project ID must be a valid native catalog ID.');
    throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be read.');
  }
  if (head === undefined)
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'No saved native project matches that ID.');
  const policyDigest = createHash('sha256')
    .update('joy-media-cli-native-project-rename-v1')
    .digest('hex');
  const operationDigest = createHash('sha256')
    .update(JSON.stringify({ operation: 'project.rename', projectId, title }))
    .digest('hex');
  let store: SqliteProjectHeadStore;
  try {
    store = new SqliteProjectHeadStore(databasePath);
  } catch {
    throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be opened.');
  }
  try {
    const identity = { projectId, requestKey, expectedRevision, policyDigest, operationDigest };
    const priorReceipt = store.readOperationReceipt(identity);
    if (priorReceipt !== undefined) {
      const response = {
        version: 1,
        kind: 'project-renamed',
        projectId,
        title,
        baseRevision: priorReceipt.baseRevision,
        resultingRevision: priorReceipt.resultingRevision,
        replayed: true,
      };
      if (json) emitJson(response);
      else logSuccess(`Renamed saved project to ${c(title, 'bold')} (${projectId}).`);
      return 0;
    }

    if (head.revision !== expectedRevision) throw new StaleProjectHeadError(head.revision);

    const updatedAt = nextStableProjectUpdateTime(head.bundle.visual.updatedAt);
    const bundle = {
      ...head.bundle,
      visual: { ...head.bundle.visual, title, updatedAt },
    };
    flags.machine?.signal.throwIfAborted();
    const receipt = store.commitWithUndo({
      ...identity,
      bundle,
    });
    const response = {
      version: 1,
      kind: 'project-renamed',
      projectId,
      title,
      baseRevision: receipt.baseRevision,
      resultingRevision: receipt.resultingRevision,
      replayed: false,
    };
    if (json) emitJson(response);
    else logSuccess(`Renamed saved project to ${c(title, 'bold')} (${projectId}).`);
    return 0;
  } catch (error) {
    if (error instanceof InvalidProjectHeadInputError)
      throw usageFailure('The project ID or request key is not valid for the native store.');
    if (error instanceof ProjectHeadRequestConflictError)
      throw new CommandFailure(
        'PROJECT_HEAD_REQUEST_CONFLICT',
        'That idempotency key is already bound to a different rename request.',
      );
    if (error instanceof ProjectHeadRequestRetiredError)
      throw new CommandFailure('PROJECT_HEAD_REQUEST_RETIRED', 'That rename request was retired.');
    if (error instanceof ProjectHeadTrashedError)
      throw new CommandFailure('PROJECT_TRASHED', 'Restore the saved project before editing it.');
    if (error instanceof ProjectHeadPublicationInProgressError)
      throw new CommandFailure(
        'PROJECT_HEAD_BUSY',
        'A saved project operation is in progress. Retry after it finishes.',
      );
    throw error;
  } finally {
    store.close();
  }
}

/** A deterministic one-millisecond tick keeps exact request bytes replayable. */
function nextStableProjectUpdateTime(previous: string): string {
  const parsed = Date.parse(previous);
  if (!Number.isFinite(parsed))
    throw new CommandFailure(
      'PROJECT_HEAD_UNREADABLE',
      'The saved project has invalid update metadata and was left unchanged.',
    );
  return new Date(parsed + 1).toISOString();
}

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0)!;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
}

async function runOpen(args: string[], flags: CliFlags, json: boolean): Promise<number> {
  let projectId = args[1];
  if (args.length > 2 || (projectId === undefined && flags.projectFolder === undefined)) {
    throw usageFailure(
      'Usage: joy-media project open [catalog-id] [--project-folder <directory>] [--sqlite-path <path>] [--json].',
    );
  }
  const databasePath = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
  const folder = await openSelectedFolder(
    folderProfile(flags.sqlitePath).catalogPath,
    projectId,
    flags.projectFolder,
    'read-only',
  );
  projectId = folder?.projectId ?? projectId;
  if (projectId === undefined) throw usageFailure('A project ID or folder is required.');
  let lifecycle: ReturnType<typeof readSavedProjectLifecycle>;
  try {
    if (folder) {
      const result = await withProjectFolderOperation(folder, projectId, false, (db) =>
        readSavedProjectLifecycleFromDatabase(db, projectId),
      );
      if (!result.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
          result.message,
        );
      lifecycle = result.value;
    } else lifecycle = readSavedProjectLifecycle(databasePath, projectId);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof InvalidProjectHeadInputError) throw usageFailure(error.message);
    throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be read.');
  } finally {
    if (folder) await folder.close();
  }
  if (lifecycle.kind !== 'found') {
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'No saved project matches that catalog ID.');
  }
  if (lifecycle.state === 'trashed' || lifecycle.state === 'trashed-changed')
    throw new CommandFailure('PROJECT_TRASHED', 'Restore this saved project before opening it.');
  if (lifecycle.state === 'unsupported')
    throw new CommandFailure(
      'PROJECT_LIFECYCLE_UNSUPPORTED',
      'The saved project lifecycle schema is newer than this CLI supports.',
    );
  const head = lifecycle.head;
  const { timeline, visual, lookInstances, artifacts, graph } = head.bundle;
  const tracks = Object.values(timeline.compositions).flatMap((composition) => composition.tracks);
  const audioTracks = tracks.filter((track) => track.family === 'audio').length;
  const visualTracks = tracks.length - audioTracks;
  const summary = {
    version: 1,
    kind: 'project-head',
    projectId: head.projectId,
    revision: head.revision,
    title: visual.title,
    counts: {
      tracks: tracks.length,
      visualTracks,
      audioTracks,
      clips: tracks.reduce((count, track) => count + track.clips.length, 0),
      visualObjects: Object.keys(visual.visualObjects).length,
      assets: Object.keys(visual.assets).length,
      graphNodes: graph?.nodes.length ?? 0,
      artifacts: Object.keys(artifacts?.artifacts ?? {}).length,
      lookInstances: Object.keys(lookInstances.instances).length,
    },
  };
  if (json) emitJson(summary);
  else {
    logStep('Project', summary.title);
    logStep('Catalog ID', summary.projectId);
    logStep('Saved revision', summary.revision);
  }
  return 0;
}

async function runListNative(flags: CliFlags, json: boolean): Promise<number> {
  if (flags.apply) throw usageFailure('Listing projects is a read-only operation.');
  const database = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  const limit = flags.limit ?? 50;
  const profile = createHash('sha256').update(database).digest('hex');
  let cursor: string | undefined;
  if (flags.cursor !== undefined) {
    try {
      if (!/^[A-Za-z0-9_-]{1,768}$/u.test(flags.cursor)) throw new Error();
      const value: unknown = JSON.parse(Buffer.from(flags.cursor, 'base64url').toString('utf8'));
      if (
        !Array.isArray(value) ||
        value.length !== 2 ||
        value[0] !== profile ||
        typeof value[1] !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(value[1])
      ) {
        throw new Error();
      }
      cursor = value[1];
    } catch {
      throw usageFailure('Use a cursor from the same saved-project catalog.');
    }
  }
  type NativeListedItem = {
    readonly projectId: string;
    readonly title: string;
    readonly revision: string;
    readonly lifecycleState: 'active' | 'trashed' | 'trashed-changed' | 'unsupported';
    readonly lifecycleGeneration: number;
    readonly sourceKind?: 'sqlite-native' | 'joyproj-folder';
    readonly path?: string;
  };
  const merged = new Map<string, NativeListedItem>();
  try {
    let headCursor: string | undefined = cursor;
    for (;;) {
      const batch = listSavedProjectHeads(database, headCursor, 200);
      for (const entry of batch) {
        merged.set(entry.projectId, {
          ...entry,
          sourceKind: 'sqlite-native',
        });
      }
      if (batch.length < 200) break;
      headCursor = batch.at(-1)!.projectId;
    }
  } catch {
    throw new CommandFailure(
      'PROJECT_HEAD_UNREADABLE',
      'The saved project catalog could not be read.',
    );
  }
  const catalogPath = folderProfile(flags.sqlitePath).catalogPath;
  for (const location of listFolderLocations(catalogPath)) {
    if (cursor !== undefined && location.projectId <= cursor) continue;
    let folder;
    try {
      const readLifecycle = (db: DatabaseSync) =>
        readSavedProjectLifecycleFromDatabase(db, location.projectId);
      let result;
      try {
        folder = await openLocatedFolder(catalogPath, location.projectId, 'read-only');
        if (!folder) throw new Error('Folder locator was removed');
        result = await withProjectFolderOperation(folder, location.projectId, false, readLifecycle);
      } catch (error) {
        if (
          !(error instanceof CommandFailure) ||
          error.code !== 'PROJECT_FOLDER_BUSY' ||
          location.binding === undefined
        )
          throw error;
        result = readBoundProjectFolderWalSnapshot(
          location.root,
          location.projectId,
          location.binding,
          readLifecycle,
        );
      }
      if (!result.ok || result.value.kind !== 'found') {
        continue;
      }
      const { head, state, generation } = result.value;
      merged.set(location.projectId, {
        projectId: location.projectId,
        title: head.bundle.visual.title,
        revision: head.revision,
        lifecycleState: state,
        lifecycleGeneration: generation,
        sourceKind: 'joyproj-folder',
        path: folder?.root ?? location.root,
      });
    } catch {
      merged.set(location.projectId, {
        projectId: location.projectId,
        title: location.projectId,
        revision: '',
        lifecycleState: 'unsupported',
        lifecycleGeneration: 0,
        sourceKind: 'joyproj-folder',
        path: location.root,
      });
    } finally {
      if (folder) await folder.close();
    }
  }
  const sorted = [...merged.values()].sort((a, b) =>
    a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0,
  );
  const page = sorted.slice(0, limit + 1);
  const items = page.slice(0, limit);
  const nextCursor =
    page.length <= limit
      ? null
      : Buffer.from(JSON.stringify([profile, items.at(-1)!.projectId])).toString('base64url');
  if (json) emitJson({ version: 1, kind: 'saved-project-list', items, nextCursor });
  else {
    printTable(
      ['Project ID', 'Title', 'Saved revision', 'Lifecycle'],
      items.map(({ projectId, title, revision, lifecycleState }) => [
        projectId,
        title,
        revision,
        lifecycleState,
      ]),
    );
    if (nextCursor !== null) logStep('Next page', '--cursor ' + nextCursor);
  }
  return 0;
}

async function runList(flags: CliFlags, json: boolean): Promise<number> {
  if (flags.native) return await runListNative(flags, json);
  if (flags.limit !== undefined || flags.cursor !== undefined)
    throw usageFailure('Project paging requires project list --native.');
  const legacy = listProjects(flags.sqlitePath, (id, why) =>
    logError(`Skipped project "${id}": its stored data is unreadable (${why}).`),
  );
  const projects: Array<{
    id: string;
    title: string;
    revision: string | number;
    trackCount: number;
    clipCount: number;
    durationSeconds: number;
    updatedAt: string;
    path?: string;
    status?: string;
  }> = [...legacy];
  const catalogPath = folderProfile(flags.sqlitePath).catalogPath;
  for (const location of listFolderLocations(catalogPath)) {
    const index = projects.findIndex((project) => project.id === location.projectId);
    if (index >= 0) projects.splice(index, 1);
    let folder;
    try {
      const readLifecycle = (db: DatabaseSync) =>
        readSavedProjectLifecycleFromDatabase(db, location.projectId);
      let result;
      try {
        folder = await openLocatedFolder(catalogPath, location.projectId, 'read-only');
        if (!folder) throw new Error('Folder locator was removed');
        result = await withProjectFolderOperation(folder, location.projectId, false, readLifecycle);
      } catch (error) {
        if (
          !(error instanceof CommandFailure) ||
          error.code !== 'PROJECT_FOLDER_BUSY' ||
          location.binding === undefined
        )
          throw error;
        result = readBoundProjectFolderWalSnapshot(
          location.root,
          location.projectId,
          location.binding,
          readLifecycle,
        );
      }
      if (!result.ok || result.value.kind !== 'found')
        throw new Error('Folder project cannot be read');
      const { head, state } = result.value;
      const visual = head.bundle.visual;
      const timeline = head.bundle.timeline;
      const root = timeline.compositions[timeline.rootCompositionId];
      const tracks = root?.tracks ?? [];
      projects.push({
        id: location.projectId,
        title: visual.title,
        revision: head.revision,
        trackCount: tracks.length,
        clipCount: tracks.reduce((count, track) => count + track.clips.length, 0),
        durationSeconds: Math.round((root?.durationUs ?? 0) / 1_000_000),
        updatedAt: visual.updatedAt,
        path: folder?.root ?? location.root,
        status: state === 'active' ? (folder ? 'ready' : 'open') : state,
      });
    } catch {
      projects.push({
        id: location.projectId,
        title: location.projectId,
        revision: '',
        trackCount: 0,
        clipCount: 0,
        durationSeconds: 0,
        updatedAt: '',
        path: location.root,
        status: 'unavailable',
      });
    } finally {
      if (folder) await folder.close();
    }
  }
  if (json) {
    emitJson(projects);
    return 0;
  }
  if (projects.length === 0) {
    logWarn(
      `No projects found in SQLite database (${flags.sqlitePath ?? getDefaultSqlitePath()}).`,
    );
    console.log(`Create one via: ${c('joy-media project create "My Project"', 'cyan')}`);
    return 0;
  }

  printBanner();
  console.log(`  ${c(`Local Projects (${projects.length}):`, 'bold')}\n`);

  const headers = [
    'ID',
    'Title',
    'Rev',
    'Tracks',
    'Clips',
    'Duration',
    'Updated',
    'Status',
    'Path',
  ];
  const rows = projects.map((p) => [
    p.id,
    p.title,
    String(p.revision),
    String(p.trackCount),
    String(p.clipCount),
    `${p.durationSeconds}s`,
    p.updatedAt.slice(0, 16).replace('T', ' '),
    p.status ?? 'legacy',
    p.path ?? '',
  ]);

  printTable(headers, rows);
  return 0;
}

async function runCreate(args: string[], flags: CliFlags, json: boolean): Promise<number> {
  // The name may be given positionally (`project create "My Project"`, as
  // `project list` suggests) or as `--name`/`-n`; both spellings work.
  const positional = args.length > 1 ? args.slice(1).join(' ').trim() : undefined;
  const named = flags.name?.trim();
  if (positional === '' || named === '') {
    throw usageFailure('The project name is empty. Give a name, e.g. project create "My Project".');
  }
  if (positional !== undefined && named !== undefined && positional !== named) {
    throw usageFailure(
      `Two different project names were given ("${positional}" and --name "${named}"). Use only one.`,
    );
  }
  const title = named ?? positional ?? 'Untitled Project';
  if (flags.output !== undefined)
    throw usageFailure('--output is not supported for project create; use project export.');
  if (flags.machine !== undefined) {
    if (flags.project !== undefined)
      throw usageFailure('--project is not supported for project create.');
    const key = flags.idempotencyKey;
    if (key === undefined || !key.trim() || key.length > 256 || !isWellFormedUnicode(key))
      throw new CommandFailure(
        'PROJECT_CREATE_KEY_REQUIRED',
        'Versioned project create requires a valid --idempotency-key.',
        2,
      );
  }
  // `--projects-root` always creates a native `.joyproj` folder project, so
  // `--native --projects-root` is compatible and routes directly to folder create.
  if (flags.native && flags.projectsRoot === undefined) return runCreateNative(title, flags, json);
  return await runCreateFolder(title, flags, json);
}

async function runCreateFolder(title: string, flags: CliFlags, json: boolean): Promise<number> {
  if (flags.sqlitePath !== undefined && !flags.projectsRoot)
    throw usageFailure(
      'Folder project creation with --sqlite-path requires --projects-root <directory>.',
    );
  validateRange(flags.duration, NUMERIC_RANGES.duration, 'duration');
  if (title.length > 255 || hasControlCharacter(title))
    throw usageFailure('The project title is invalid.');
  const requestKey = flags.idempotencyKey ?? randomUUID();
  if (!requestKey.trim() || requestKey.length > 256 || !isWellFormedUnicode(requestKey))
    throw usageFailure('The idempotency key is invalid.');
  const projectId =
    'project-' +
    createHash('sha256')
      .update('joy-cli-folder-create-v1\0')
      .update(requestKey)
      .digest('hex')
      .slice(0, 32);
  const catalogPath = resolve(flags.sqlitePath ?? getDefaultSqlitePath());
  const width = flags.width ?? 1920,
    height = flags.height ?? 1080,
    fps = flags.fps ?? 30;
  const durationUs = flags.duration === undefined ? null : Math.round(flags.duration * 1_000_000);
  const requestKeyDigest = createHash('sha256').update(requestKey).digest('hex');
  let cleanupWarning = false;
  let reservationAttempted = false;
  const knownRefusals = new WeakSet<CommandFailure>();
  const refuse = (code: string, message: string): never => {
    const failure = new CommandFailure(code, message);
    knownRefusals.add(failure);
    throw failure;
  };
  try {
    mkdirSync(dirname(catalogPath), { recursive: true });
    const catalog = new SqliteProjectFolderCatalog(catalogPath);
    let seed;
    let projectsRoot: string;
    let inputDigest: string;
    try {
      if (flags.projectsRoot) projectsRoot = resolve(flags.projectsRoot);
      else {
        const home = homedir();
        let resolvedDocuments = '';
        if (process.platform === 'win32') {
          try {
            resolvedDocuments = execFileSync(
              'powershell.exe',
              [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                "[Environment]::GetFolderPath('MyDocuments')",
              ],
              { encoding: 'utf8', timeout: 10000 },
            ).trim();
          } catch {
            resolvedDocuments = '';
          }
        }
        const documents = resolvedDocuments || join(home, 'Documents');
        const configuredRoot = catalog.getProjectsRoot();
        projectsRoot = selectProjectFoldersDirectory({
          platform: process.platform === 'win32' ? 'win32' : 'posix',
          ...(configuredRoot === undefined ? {} : { configuredRoot }),
          isPackaged: true,
          documentsDirectory: documents,
          homeDirectory: home,
          oneDriveRoots: [
            process.env.OneDrive,
            process.env.OneDriveCommercial,
            process.env.OneDriveConsumer,
          ].filter((root): root is string => Boolean(root)),
        });
      }
      try {
        mkdirSync(projectsRoot, { recursive: true });
        if (!statSync(projectsRoot).isDirectory()) throw new Error('Not a directory');
        accessSync(projectsRoot, constants.R_OK | constants.W_OK);
      } catch {
        refuse(
          'PROJECT_FOLDER_ROOT_UNAVAILABLE',
          `The project folder root is not accessible: ${projectsRoot}`,
        );
      }
      inputDigest = createHash('sha256')
        .update(JSON.stringify({ version: 1, title, projectsRoot, width, height, fps, durationUs }))
        .digest('hex');
      reservationAttempted = true;
      seed = catalog.reserveCreateSeed(projectId, requestKeyDigest, inputDigest);
    } finally {
      catalog.close();
    }
    if (seed.kind === 'conflict')
      return refuse(
        'PROJECT_CREATE_CONFLICT',
        'The requested project identity conflicts with an existing project or create request.',
      );
    const { timeline, visual } = createEmptyEditorProject({
      projectId,
      title,
      now: seed.createdAt,
      width,
      height,
      fps,
      durationUs: durationUs === null ? undefined : durationUs,
      exportPreset: 'custom',
    });
    const result = await createFolderProject({
      catalogPath,
      projectsRoot,
      title,
      commit: {
        projectId,
        requestKey,
        expectedRevision: null,
        policyDigest: 'cli-folder-create-v1',
        operationDigest: inputDigest,
        bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(projectId) },
      },
    });
    cleanupWarning = result.cleanupWarning === true;
    if (!result.ok)
      return refuse(
        'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
        result.message,
      );
    const tracks = timeline.compositions[timeline.rootCompositionId]?.tracks.map(
      ({ id, name, family }) => ({ id, name, family }),
    );
    if (json)
      emitJson({
        version: 1,
        kind: 'project-created',
        projectId,
        title,
        revision: result.value.revision,
        width,
        height,
        fps,
        tracks,
        requestKey,
        replayed: result.value.replayed,
        ...(cleanupWarning
          ? { cleanupWarning: true, warnings: [FOLDER_CREATION_CLEANUP_WARNING] }
          : {}),
      });
    else {
      logSuccess(`Created saved project ${title} (${projectId}).`);
      logStep('Recovery key', requestKey);
      if (cleanupWarning) logWarn(FOLDER_CREATION_CLEANUP_WARNING);
    }
    return 0;
  } catch (error) {
    const known = error instanceof CommandFailure && knownRefusals.has(error) ? error : undefined;
    const code = known
      ? known.code
      : reservationAttempted
        ? 'PROJECT_CREATE_OUTCOME_UNKNOWN'
        : 'PROJECT_CREATE_FAILED';
    const message = known
      ? known.message
      : reservationAttempted
        ? 'Creation did not complete. Retry with the same recovery key to reconcile it.'
        : 'Project creation could not start. Check the catalog and project folder settings.';
    if (json)
      emitJson({
        type: 'error',
        code,
        message,
        projectId,
        requestKey,
        ...(cleanupWarning
          ? { cleanupWarning: true, warnings: [FOLDER_CREATION_CLEANUP_WARNING] }
          : {}),
      });
    else {
      logError(message);
      logStep('Project ID', projectId);
      logStep('Recovery key', requestKey);
      if (cleanupWarning) logWarn(FOLDER_CREATION_CLEANUP_WARNING);
    }
    return 1;
  }
}

function _runCreateLegacy(title: string, flags: CliFlags, json: boolean): number {
  const project = createDefaultProject(title, {
    width: flags.width,
    height: flags.height,
    fps: flags.fps,
  });

  const dbPath = flags.sqlitePath ?? getDefaultSqlitePath();
  const rev = saveProject(project, { source: 'sqlite', path: dbPath, revision: 0 }).revision;

  if (json) {
    const root = project.compositions[project.rootCompositionId];
    emitJson({
      id: project.id,
      title: project.title,
      revision: rev,
      width: root?.width,
      height: root?.height,
      fps: root?.frameRate.num,
      sqlitePath: resolve(dbPath),
    });
    return 0;
  }
  logSuccess(
    `Created project: ${c(project.title, 'bold')} (${c(project.id, 'cyan')}) at revision ${rev}.`,
  );
  return 0;
}

function runCreateNative(title: string, flags: CliFlags, json: boolean): number {
  validateRange(flags.duration, NUMERIC_RANGES.duration, 'duration');
  const requestKey = flags.machine === undefined ? undefined : flags.idempotencyKey!;
  const projectId =
    requestKey === undefined
      ? randomUUID()
      : 'project-' +
        createHash('sha256')
          .update('joy-cli-native-create-v1\0')
          .update(requestKey)
          .digest('hex')
          .slice(0, 32);
  const width = flags.width ?? 1920;
  const height = flags.height ?? 1080;
  const fps = flags.fps ?? 30;
  const durationUs = flags.duration === undefined ? null : Math.round(flags.duration * 1_000_000);
  const { timeline, visual } = createEmptyEditorProject({
    projectId,
    title,
    now: new Date().toISOString(),
    width,
    height,
    fps,
    durationUs: durationUs ?? undefined,
    exportPreset: 'custom',
  });
  const databasePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath());
  const store = new SqliteProjectHeadStore(databasePath);
  const identity = {
    projectId,
    requestKey: requestKey ?? projectId,
    expectedRevision: null,
    policyDigest:
      requestKey === undefined
        ? 'cli-native-project-create-v1'
        : 'cli-native-project-create-keyed-v1',
    operationDigest:
      requestKey === undefined
        ? 'project.create-native'
        : createHash('sha256')
            .update(JSON.stringify({ version: 1, title, width, height, fps, durationUs }))
            .digest('hex'),
  };
  let attempted = false;
  try {
    try {
      const previous =
        requestKey === undefined ? undefined : store.readGuardedOperationReceipt(identity);
      let receipt = previous;
      if (receipt === undefined) {
        flags.machine?.signal.throwIfAborted();
        attempted = true;
        receipt = store.commit({
          ...identity,
          bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(projectId) },
        });
      }
      const revision = receipt.resultingRevision;
      const tracks = timeline.compositions[timeline.rootCompositionId]?.tracks.map(
        ({ id, name, family }) => ({ id, name, family }),
      );
      if (json)
        emitJson({
          version: 1,
          kind: 'project-created',
          projectId,
          title,
          revision,
          width,
          height,
          fps,
          ...(previous === undefined ? { tracks } : {}),
          ...(requestKey === undefined ? {} : { requestKey }),
          ...(previous === undefined ? {} : { replayed: true }),
        });
      else {
        logSuccess(`Created saved project ${title} (${projectId}).`);
        logStep(
          'Desktop',
          'Choose Open saved project in the Projects Library and enter the project ID.',
        );
      }
      return 0;
    } finally {
      store.close();
    }
  } catch (error) {
    if (requestKey === undefined) throw error;
    if (error instanceof ProjectHeadRequestConflictError)
      throw new CommandFailure(
        'PROJECT_HEAD_REQUEST_CONFLICT',
        'That idempotency key is already bound to a different native create request.',
      );
    if (error instanceof ProjectHeadRequestRetiredError)
      throw new CommandFailure(
        'PROJECT_HEAD_REQUEST_RETIRED',
        'That native create request was retired.',
      );
    if (error instanceof InvalidProjectHeadInputError)
      throw usageFailure('The native create request or idempotency key is invalid.');
    if (!attempted) throw error;
    emitJson({ type: 'error', code: 'PROJECT_CREATE_OUTCOME_UNKNOWN', projectId, requestKey });
    return 1;
  }
}

/** `<projectId|file.json>` as a positional or, since `-p/--project` is global, as that flag. */
function projectArgument(args: string[], flags: CliFlags, usage: string): string {
  const positional = args[1];
  if (args.length > 2) {
    throw usageFailure(
      `Unexpected extra argument "${args[2]}" (quote names that contain spaces). ${usage}`,
    );
  }
  if (positional !== undefined && flags.project !== undefined && positional !== flags.project) {
    throw usageFailure(
      `Two different projects were given ("${positional}" and --project "${flags.project}"). ${usage}`,
    );
  }
  const id = positional ?? flags.project;
  if (!id) throw usageFailure(usage);
  return id;
}

async function runShow(
  args: string[],
  flags: CliFlags,
  json: boolean,
  withCapabilities = false,
): Promise<number> {
  if (flags.budget !== undefined) {
    if (flags.compact !== true) {
      throw usageFailure('--budget requires --compact.');
    }
    if (flags.budget !== '4k' && flags.budget !== 'standard') {
      throw usageFailure('Use --budget 4k or --budget standard.');
    }
  }
  const budgetTier: CompactGroundingBudgetTier = flags.budget === '4k' ? '4k' : 'standard';
  let id =
    flags.projectFolder !== undefined && args.length === 1 && flags.project === undefined
      ? undefined
      : projectArgument(args, flags, 'Usage: joy-media project show <projectId|file.json>');
  const folder = await openSelectedFolder(
    folderProfile(flags.sqlitePath).catalogPath,
    id,
    flags.projectFolder,
    'read-only',
  );
  id = folder?.projectId ?? id;
  if (id === undefined) throw usageFailure('A project ID or folder is required.');
  let res;
  let canonicalTimeline: ProjectDocumentBundle['timeline'] | undefined;
  if (folder) {
    try {
      const result = await withProjectFolderOperation(folder, id, false, (db) =>
        readSavedProjectLifecycleFromDatabase(db, id),
      );
      if (!result.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
          result.message,
        );
      if (result.value.kind !== 'found')
        throw new CommandFailure(
          'PROJECT_HEAD_NOT_FOUND',
          'No saved project matches that catalog ID.',
        );
      if (result.value.state === 'unsupported')
        throw new CommandFailure(
          'PROJECT_LIFECYCLE_UNSUPPORTED',
          'The saved project lifecycle schema is newer than this CLI supports.',
        );
      if (result.value.state !== 'active')
        throw new CommandFailure(
          'PROJECT_TRASHED',
          'Restore or repair this project before opening it.',
        );
      canonicalTimeline = result.value.head.bundle.timeline;
      res = {
        project: result.value.head.bundle.visual,
        revision: result.value.head.revision,
        source: 'folder',
        path: folder.root,
      };
    } finally {
      await folder.close();
    }
  } else {
    // Use the same native-head precedence as `project open` before falling back
    // to legacy SQLite snapshots or an explicitly selected JSON project file.
    // A native project may have been created by package unpack, not by the
    // legacy snapshot writer, so the old loader alone cannot show it.
    const legacyDatabasePath = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
    const databasePath = resolve(legacyDatabasePath);
    let native: ReturnType<typeof readSavedProjectLifecycle> | undefined;
    if (
      locateProject(id, databasePath).source !== 'file' &&
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(id)
    ) {
      try {
        native = readSavedProjectLifecycle(databasePath, id);
      } catch {
        throw new CommandFailure(
          'PROJECT_HEAD_UNREADABLE',
          'The saved native project could not be read.',
        );
      }
    }
    if (native?.kind === 'purged')
      throw new CommandFailure(
        'PROJECT_HEAD_NOT_FOUND',
        'No saved project matches that catalog ID.',
      );
    if (native?.kind === 'found') {
      if (native.state === 'unsupported')
        throw new CommandFailure(
          'PROJECT_LIFECYCLE_UNSUPPORTED',
          'The saved project lifecycle schema is newer than this CLI supports.',
        );
      if (native.state !== 'active')
        throw new CommandFailure(
          'PROJECT_TRASHED',
          'Restore this saved project before showing it.',
        );
      canonicalTimeline = native.head.bundle.timeline;
      res = {
        project: native.head.bundle.visual,
        revision: native.head.revision,
        source: 'native',
        path: databasePath,
      };
    } else {
      res = loadProject(id, legacyDatabasePath);
    }
  }
  // Saved heads have separate editable and visual documents. Editable timing
  // wins for corresponding clips, not for every matching ID: independent
  // documents can reuse an ID for a different clip kind, track or source.
  // Populated visual-only rows remain visible; empty visual placeholders are
  // not additional editable tracks. Legacy documents retain their own rows.
  const visualRoot = res.project.compositions[res.project.rootCompositionId];
  const root =
    canonicalTimeline === undefined
      ? visualRoot
      : canonicalTimeline.compositions[canonicalTimeline.rootCompositionId];
  const summarizeTrack = (track: NonNullable<typeof root>['tracks'][number]) => ({
    id: track.id,
    name: track.name ?? track.id,
    family: track.family ?? 'visual',
    order: track.order,
    clips: track.clips.map((clip) => ({
      id: clip.id,
      assetId: 'assetId' in clip ? clip.assetId : null,
      startUs: clip.startUs,
      durationUs: clip.durationUs,
      endUs: clip.startUs + clip.durationUs,
      sourceInUs: 'sourceInUs' in clip ? clip.sourceInUs : null,
    })),
  });
  const tracks = (root?.tracks ?? []).map(summarizeTrack);
  if (canonicalTimeline !== undefined) {
    const editableMirrors = new Map<string, number>();
    // Consume only matching editable occurrences. Distinct visual-only clips
    // never suppress one another, even when their IDs happen to coincide.
    if (root !== undefined) {
      for (const track of root.tracks) {
        for (const clip of track.clips) {
          const key = clipMirrorKey(root.id, track.id, clip);
          editableMirrors.set(key, (editableMirrors.get(key) ?? 0) + 1);
        }
      }
    }
    const tracksById = new Map(tracks.map((track) => [track.id, track]));
    for (const visualTrack of visualRoot?.tracks ?? []) {
      const summary = summarizeTrack(visualTrack);
      const extraClips = summary.clips.filter((_, index) => {
        const clip = visualTrack.clips[index]!;
        const key = clipMirrorKey(visualRoot!.id, visualTrack.id, clip);
        const remaining = editableMirrors.get(key) ?? 0;
        if (remaining === 0) return true;
        editableMirrors.set(key, remaining - 1);
        return false;
      });
      if (extraClips.length === 0) continue;
      const editableTrack = tracksById.get(summary.id);
      if (editableTrack) {
        editableTrack.clips.push(...extraClips);
      } else {
        const extraTrack = { ...summary, clips: extraClips };
        tracks.push(extraTrack);
        tracksById.set(extraTrack.id, extraTrack);
      }
    }
  }

  const buildCompactGrounding = (): string | undefined => {
    if (flags.compact !== true) return undefined;
    const compositionId = root?.id ?? res.project.rootCompositionId;
    const { clips: projectedClips, visualObjects: projectedObjects } =
      projectInspectClipsAndObjects(res.project, root?.tracks ?? [], compositionId);
    const clipById = new Map(projectedClips.map((clip) => [clip.id, clip]));
    const objectById = new Map(projectedObjects.map((obj) => [obj.id, obj]));
    const agentHtmlScenes =
      (
        res.project as JoyProjectV1 & {
          readonly agentHtmlScenes?: Readonly<Record<string, { readonly title?: string }>>;
        }
      ).agentHtmlScenes ?? {};

    const compactInput: CompactTimelineGroundingInput = {
      projectId: res.project.id,
      revision: String(res.revision),
      width: root?.width ?? 1080,
      height: root?.height ?? 1920,
      fps: root?.frameRate ?? { num: 30, den: 1 },
      durationUs: root?.durationUs ?? 0,
      tracks: tracks.map((track) => ({
        id: track.id,
        kind: track.family,
        label: track.name,
        clips: track.clips.map((clip) => {
          const projected = clipById.get(clip.id);
          const objId = projected?.visualObjectId;
          const rawObj = objId !== undefined ? res.project.visualObjects?.[objId] : undefined;
          const projectedObj = objId !== undefined ? objectById.get(objId) : undefined;
          const sceneTitle =
            rawObj?.kind === 'html-scene' && rawObj.agentSceneId !== undefined
              ? agentHtmlScenes[rawObj.agentSceneId]?.title
              : undefined;
          const assetName =
            typeof clip.assetId === 'string'
              ? res.project.assets?.[clip.assetId]?.displayName
              : undefined;
          const label = projectedObj?.text ?? rawObj?.text ?? sceneTitle ?? assetName;
          return {
            id: clip.id,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            ...(projected?.kind === undefined ? {} : { kind: projected.kind }),
            ...(label === undefined || label.length === 0 ? {} : { label }),
          };
        }),
      })),
    };
    return buildTimelineCompact(compactInput, { budgetTier });
  };
  const compactGrounding = buildCompactGrounding();

  if (json) {
    const audioTracksCount = tracks.filter((track) => track.family === 'audio').length;
    const visualTracksCount = tracks.length - audioTracksCount;
    const basePayload = {
      id: res.project.id,
      title: res.project.title,
      revision: res.revision,
      source: res.source,
      path: res.path,
      width: root?.width ?? null,
      height: root?.height ?? null,
      frameRate: root ? root.frameRate.num / root.frameRate.den : null,
      durationUs: root?.durationUs ?? 0,
      assetCount: Object.keys(res.project.assets ?? {}).length,
      tracks,
      ...(compactGrounding === undefined ? {} : { compactGrounding }),
    };
    if (!withCapabilities) {
      emitJson(basePayload);
      return 0;
    }
    const summary = {
      tracksCount: tracks.length,
      visualTracksCount,
      audioTracksCount,
      clipsCount: tracks.reduce((sum, track) => sum + track.clips.length, 0),
      assetsCount: Object.keys(res.project.assets ?? {}).length,
    };
    const compositionFps = root ? root.frameRate.num / root.frameRate.den : 30;
    const compositionId = root?.id ?? res.project.rootCompositionId;
    const { clips, visualObjects } = projectInspectClipsAndObjects(
      res.project,
      root?.tracks ?? [],
      compositionId,
    );
    const scenes = Object.values(res.project.sceneDocuments ?? {}).map((scene) => ({
      sceneId: scene.id,
      nodeCount: Object.keys(scene.nodes).length,
    }));
    const assets = Object.values(res.project.assets ?? {}).map((asset) => ({
      id: asset.id,
      kind: asset.kind,
      displayName: asset.displayName,
    }));
    const fonts = CONTENT_FONT_CATALOG.map((font) => ({
      id: font.family
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, '-')
        .replace(/^-|-$/gu, ''),
      family: font.family,
      label: font.label,
      rtlCapable: font.scripts.includes('Persian') || font.scripts.includes('Arabic'),
    }));
    const geometryDiscovery = await discoverGeometrySidecar({
      ...(flags.scultaBin === undefined ? {} : { explicitBin: flags.scultaBin }),
      projectRoots: [flags.projectsRoot, flags.projectFolder, res.path].filter(
        (entry): entry is string => typeof entry === 'string' && entry.length > 0,
      ),
    });
    const geometryCapability = toMcpGeometrySidecarCapability(geometryDiscovery);
    emitJson({
      ...basePayload,
      summary,
      composition: {
        id: compositionId,
        width: root?.width ?? 1080,
        height: root?.height ?? 1920,
        fps: compositionFps,
        durationUs: root?.durationUs ?? 0,
      },
      clips,
      visualObjects,
      scenes,
      assets,
      capabilities: {
        supportedOperations: [...JOY_MCP_OPERATION_KINDS],
        renderPresets: ['png', 'rgba', 'mp4', 'prores'],
        supports3dScenes: true,
        supportsHtmlScenes: true,
        geometry: geometryCapability,
      },
      sidecars: {
        geometry: geometryCapability,
      },
      fonts,
    });
    return 0;
  }

  if (compactGrounding !== undefined) {
    console.log(compactGrounding);
    return 0;
  }

  printBanner();
  console.log(`  ${c('Project Details:', 'bold')}`);
  logStep('ID', res.project.id);
  logStep('Title', res.project.title);
  logStep('Revision', String(res.revision));
  logStep('Resolution', `${root?.width ?? 1080}×${root?.height ?? 1920}`);
  logStep('Duration', `${Math.round((root?.durationUs ?? 0) / 1_000_000)}s`);
  logStep('Assets', String(Object.keys(res.project.assets ?? {}).length));

  console.log(`\n  ${c('Tracks & Clips:', 'bold')}`);
  for (const track of tracks) {
    console.log(
      `    ${c(track.name ?? track.id, 'cyan')} [${track.family ?? 'visual'}] (order ${track.order}, ${track.clips.length} clip(s)):`,
    );
    for (const clip of track.clips) {
      const startSec = (clip.startUs / 1_000_000).toFixed(2);
      const durSec = (clip.durationUs / 1_000_000).toFixed(2);
      console.log(
        `      • ${c(clip.id, 'dim')} [${startSec}s -> ${(clip.startUs / 1_000_000 + clip.durationUs / 1_000_000).toFixed(2)}s (${durSec}s)]`,
      );
    }
  }
  return 0;
}

function clipMirrorKey(compositionId: string, trackId: string, clip: TrackV1['clips'][number]) {
  return JSON.stringify([
    compositionId,
    trackId,
    clip.id,
    clip.kind,
    clip.kind === 'video'
      ? clip.assetId
      : clip.kind === 'composition'
        ? clip.compositionId
        : clip.captionDocumentId,
  ]);
}

/** Include native timeline placements in the JSON document consumed by legacy readers. */
function folderJsonExportSource(bundle: ProjectDocumentBundle): JoyProjectV1 {
  const { visual, timeline } = bundle;
  const compositions = { ...visual.compositions };
  // Legacy clip-object bindings use project-wide IDs.
  const reservedClipIds = new Set(visual.universalTimeline?.items.map((item) => item.id));
  for (const document of [visual, timeline]) {
    for (const composition of Object.values(document.compositions)) {
      for (const track of composition.tracks) {
        for (const clip of track.clips) reservedClipIds.add(clip.id);
      }
    }
  }
  for (const [id, native] of Object.entries(timeline.compositions)) {
    const composition = compositions[id];
    if (!composition) continue;
    const nativeTrackIds = new Set(native.tracks.map((track) => track.id));
    const visualKeysById = new Map(
      composition.tracks.flatMap((track) =>
        track.clips.map((clip) => [clip.id, clipMirrorKey(id, track.id, clip)] as const),
      ),
    );
    const nativeMirrors = new Set<string>();
    const nativeTracks = native.tracks.map((track) => ({
      ...track,
      clips: track.clips.map((clip) => {
        const visualKey = visualKeysById.get(clip.id);
        if (visualKey === undefined) return clip;
        if (clipMirrorKey(id, track.id, clip) === visualKey) {
          nativeMirrors.add(visualKey);
          return clip;
        }
        // Preserve visual IDs so existing object bindings and timeline references stay valid.
        const base = clip.id + ':native';
        let candidate = base;
        for (let suffix = 2; reservedClipIds.has(candidate); suffix++) {
          candidate = base + ':' + suffix;
        }
        reservedClipIds.add(candidate);
        return { ...clip, id: candidate };
      }),
    }));
    compositions[id] = {
      ...composition,
      durationUs: Math.max(composition.durationUs, native.durationUs),
      tracks: [
        ...nativeTracks.map((track): TrackV1 => {
          const previous = composition.tracks.find((candidate) => candidate.id === track.id);
          return {
            ...previous,
            ...track,
            kind: previous?.kind ?? (track.family === 'audio' ? 'audio' : 'video'),
            name: track.name ?? previous?.name ?? track.id,
            locked: track.locked ?? previous?.locked ?? false,
            clips: [
              ...track.clips,
              ...(previous?.clips.filter(
                (clip) => !nativeMirrors.has(clipMirrorKey(id, track.id, clip)),
              ) ?? []),
            ],
          };
        }),
        ...composition.tracks
          .filter((track) => !nativeTrackIds.has(track.id))
          .map((track) => ({
            ...track,
            clips: track.clips.filter(
              (clip) => !nativeMirrors.has(clipMirrorKey(id, track.id, clip)),
            ),
          })),
      ],
    };
  }
  // Older saves can have placements beyond both nominal durations. Use the
  // merged clips so stale duplicate placements do not extend the export.
  for (const [id, composition] of Object.entries(compositions)) {
    let durationUs = composition.durationUs;
    for (const track of composition.tracks) {
      for (const clip of track.clips) {
        durationUs = Math.max(durationUs, clip.startUs + clip.durationUs);
      }
    }
    if (durationUs !== composition.durationUs) compositions[id] = { ...composition, durationUs };
  }
  return { ...visual, compositions };
}

async function runExport(args: string[], flags: CliFlags, json: boolean): Promise<number> {
  const id =
    flags.projectFolder !== undefined && args.length === 1 && flags.project === undefined
      ? undefined
      : projectArgument(
          args,
          flags,
          'Usage: joy-media project export [projectId|folder.joyproj] [--project-folder <directory>] [--output <file.json>]',
        );
  const folder = await selectFolderSnapshot(id, flags.projectFolder, flags.sqlitePath);
  const res = folder
    ? {
        source: 'folder' as const,
        project: folderJsonExportSource(folder.head.bundle),
        revision: folder.head.revision,
      }
    : loadProject(id!, flags.sqlitePath);
  // `--out` is the render flag; agents mix the two up, so accept it here too.
  const outPath = flags.output ?? flags.out ?? `${res.project.id}.json`;
  const exported = {
    format: 'joy-media-project',
    schemaVersion: 1,
    app: 'JOY Media CLI',
    exportedAt: new Date().toISOString(),
    id: res.project.id,
    title: res.project.title,
    revision: res.revision,
    source: res.project,
    ...(folder ? { timeline: folder.head.bundle.timeline } : {}),
  };

  try {
    const destination = folder ? await otiozOutsideProject(folder.path, outPath) : outPath;
    withExclusiveLock(destination, (lockedPath) =>
      writeFileAtomic(lockedPath, JSON.stringify(exported, null, 2), () => {
        if (res.source === 'file' && sameProjectFilePath(res.resolvedPath, lockedPath)) {
          assertProjectFileUnchanged(res, lockedPath);
        }
      }),
    );
  } catch (err) {
    if (err instanceof CommandFailure) throw err;
    throw new CommandFailure('IO_ERROR', `Export failed: cannot write ${outPath}: ${reason(err)}`);
  }

  if (json) {
    emitJson({
      id: res.project.id,
      title: res.project.title,
      revision: res.revision,
      path: outPath,
    });
    return 0;
  }
  logSuccess(`Exported project to ${c(outPath, 'bold')}.`);
  return 0;
}

function runImport(args: string[], flags: CliFlags, json: boolean): number {
  const usage = 'Usage: joy-media project import <file.json>';
  const filePath = args[1];
  if (!filePath) throw usageFailure(usage);
  if (args.length > 2) {
    throw usageFailure(`Unexpected extra argument "${args[2]}". ${usage}`);
  }
  if (!existsSync(filePath)) {
    throw new CommandFailure('PROJECT_NOT_FOUND', `File not found: ${filePath}`);
  }

  const parsed = readProjectJson(filePath);
  const project: JoyProjectV1 = extractProject(parsed, filePath);
  const fileRevision =
    typeof parsed === 'object' &&
    parsed !== null &&
    Number.isInteger((parsed as { revision?: unknown }).revision) &&
    (parsed as { revision: number }).revision >= 0
      ? (parsed as { revision: number }).revision
      : 0;

  // The imported copy becomes the newest revision. Numbering it from the file's
  // own revision alone could collide with (or sort below) what the database
  // already holds, so the import would fail or be silently shadowed.
  const dbPath = flags.sqlitePath ?? getDefaultSqlitePath();
  const { rev, replaced } = withExclusiveLock(dbPath, () => {
    const head = latestRevision(project.id, dbPath);
    return {
      rev: saveProject(
        project,
        {
          source: 'sqlite',
          path: dbPath,
          revision: head,
        },
        { revisionFloor: fileRevision },
      ).revision,
      replaced: head > 0,
    };
  });

  if (json) {
    emitJson({ id: project.id, title: project.title ?? project.id, revision: rev, replaced });
    return 0;
  }
  logSuccess(
    `Imported project ${c(project.title ?? project.id, 'bold')} (${project.id}) at revision ${rev}` +
      (replaced ? ' (replaced the existing project; earlier revisions are kept).' : '.'),
  );
  return 0;
}

function reason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return 'the folder does not exist';
  if (code === 'EISDIR') return 'that path is a folder';
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
  return errorMessage(err);
}

function validateRange(
  value: number | undefined,
  range: { min: number; max: number },
  flag: string,
): void {
  if (value === undefined) return;
  if (!Number.isFinite(value)) {
    throw new FlagValidationError(flag, 'value is not a finite number', value);
  }
  if (value < range.min) {
    throw new FlagValidationError(flag, `value must be >= ${range.min}`, value);
  }
  if (value > range.max) {
    throw new FlagValidationError(flag, `value must be <= ${range.max}`, value);
  }
}
