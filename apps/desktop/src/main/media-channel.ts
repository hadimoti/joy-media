import { lstat, readFile, realpath, stat as statFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createHash, randomBytes, type Hash } from 'node:crypto';
import {
  NativeExportDestinationUnverified,
  NativeExportDestinationUnsupported,
  publishVerifiedMp4,
} from './native-verified-export.js';
import { createNativeExactRestore } from './native-exact-restore.js';
import {
  parseFolderDuplicateRequest,
  parseFolderDuplicateOutcome,
  type FolderDuplicateRequest,
} from '@joy-media/project-persistence';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  ProviderUnavailableError,
  VoiceConsentError,
  createVoiceConsentManager,
  evaluateEndpoint,
  requireVoiceConsent,
} from '@joy-media/provider-sdk';
import type { VoiceConsentManager } from '@joy-media/provider-sdk';
import {
  parseSpeechSynthesisTiming,
  parseSpeechSynthesizeV1,
  parseSpeechTranscribeV1,
} from '@joy-media/job-protocol';
import { isUnresolvedImportAssetId } from '@joy-media/project-schema';
import type { DispatchJob, JobDispatchStore } from '../jobs/job-dispatch.js';
import type { CancelResult, JobOrchestrator, SubmitResult } from '../jobs/job-orchestrator.js';
import { BUILTIN_SPEECH_OUTPUT_REF_ID } from '../jobs/job-orchestrator.js';
import type {
  LocalAsset,
  LocalAssetRegistration,
  LocalAssetRegistrationResult,
} from '../store/local-assets.js';
import {
  ASSET_LIBRARY_ROOT_CHANGED,
  type AssetLibraryCatalogWitnesses,
  type AssetLibraryPort,
  type AssetLibraryRootBinding,
} from '../store/asset-library.js';
import type { WorkerStatus } from '../worker-status.js';
import {
  createApprovedHeadAdmission,
  stopApprovedHeadAdmission,
} from '../store/approved-head-admission.js';
import {
  InvalidProjectHeadInputError,
  MAX_PROJECT_HEAD_RESPONSE_BYTES,
  ProjectHeadPublicationInProgressError,
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  ProjectHeadTrashedError,
  ProjectLifecycleConflictError,
  StaleProjectHeadError,
} from '@joy-media/project-persistence/desktop';
import type {
  ProjectHead,
  ProjectHeadCommitRequest,
  ProjectHeadReceipt,
  ProjectHeadRequestLookup,
  ProjectHeadRetirementResult,
  ProjectHeadStatus,
} from '@joy-media/project-persistence/desktop';
import type {
  ProjectDocumentWrite,
  ProjectDocumentWriteResult,
  StoredProjectDocument,
} from '../store/project-documents.js';
import type { DroppedMediaImportService } from './dropped-media-import.js';
import { MAX_FOLDER_ORIGINAL_BYTES } from '@joy-media/project-persistence/desktop';
import { FOLDER_PREVIEW_TOKEN } from '../store/project-folder-preview-snapshots.js';
import { SAVED_FOLDER_ORIGINAL_CHANNEL } from '../ipc.js';
import {
  parseSavedOriginalRequest,
  SAVED_ORIGINAL_TOKEN,
  type SavedOriginalRequest,
} from '../store/saved-folder-original.js';
import { ProjectFolderServiceError } from '../store/project-folder-worker-protocol.js';
import {
  parseFolderRecoveryRequest,
  RECOVERY_TOKEN,
  type FolderRecoveryRequest,
} from '../store/project-folder-recovery.js';
import {
  MAX_FOLDER_PREVIEW_BYTES,
  parseFolderPreviewRequest,
  parseFolderRestoreRequest,
  parseFolderReplacementRequest,
  type FolderPreviewRequest,
  type FolderReplacementRequest,
} from '../store/project-folder-preview.js';
import {
  MAX_LOCAL_ORIGINAL_BYTES,
  MAX_ORIGINAL_CHUNK_BYTES,
  type LocalOriginalWriter,
  type StoreOriginalResult,
} from './local-originals.js';

/**
 * The `desktop.media.*` channels (PLAN-v4 §6i). The editor reaches the local host through these,
 * and each one calls the existing job orchestrator directly. There is no second job API.
 *
 * Paths never leave the main process: a job's derivative path is read here, and only its bytes
 * and checksum are returned. Operations whose local stores are not built yet return an explicit
 * "not available" result. They are not silently routed to a remote host.
 */

const CHATTERBOX_PRESET_VOICE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;

export type MediaResult = {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly error?: string;
};

export const MEDIA_CHANNELS = [
  'desktop.asset-library.remove-entry',
  'desktop.media.asset.remove-internal',
  'desktop.media.speech.transcribe',
  'desktop.media.speech.run',
  'desktop.media.speech.status',
  'desktop.media.asset.register',
  'desktop.media.asset.store-speech-reference',
  'desktop.media.asset.upload-original',
  'desktop.media.asset.upload-original-chunk',
  'desktop.media.asset.upload-original-finish',
  'desktop.media.asset.upload-original-abort',
  'desktop.media.asset.import-dropped',
  'desktop.media.asset.cancel-dropped-import',
  'desktop.media.asset.revoke-dropped',
  'desktop.media.project.import.asset.begin',
  'desktop.media.project.import.asset.chunk',
  'desktop.media.project.import.asset.finish',
  'desktop.media.project.import.commit',
  'desktop.media.project.import.abort',
  'desktop.media.project.original.restore.begin',
  'desktop.media.project.original.restore.chunk',
  'desktop.media.project.original.restore.finish',
  'desktop.media.project.original.restore.abort',
  'desktop.media.project.folder.create',
  'desktop.media.project.folder.pick',
  'desktop.media.project.folder.duplicate',
  'desktop.media.project.folder.package-import',
  'desktop.media.project.folder.close',
  'desktop.media.project.folder.preview',
  'desktop.media.project.folder.prores-preview',
  SAVED_FOLDER_ORIGINAL_CHANNEL,
  'desktop.media.project.folder.preview.release',
  'desktop.media.project.folder.proxy',
  'desktop.media.project.folder.restore-original',
  'desktop.media.project.folder.recovery',
  'desktop.media.project.folder.replacement-stream',
  'desktop.media.project.folder.import-stream',
  'desktop.media.project.folder.font-read',
  'desktop.media.project.folder.font-import',
  'desktop.media.project.folder.import-dropped',
  'desktop.media.project.folder.import-replacement',
  'desktop.media.project.document.get',
  'desktop.media.project.document.put',
  'desktop.media.project.head.get',
  'desktop.media.project.head.inspect',
  'desktop.media.project.head.put',
  'desktop.media.project.head.commit-approved',
  'desktop.media.project.head.retire-approved',
  'desktop.media.project.head.receipt',
  'desktop.media.project.head.purge',
  'desktop.media.project.lifecycle.get',
  'desktop.media.project.lifecycle.transition',
  'desktop.media.render.enqueue',
  'desktop.media.render.save-verified',
  'desktop.media.qc.run',
  'desktop.media.mask.run',
  'desktop.media.job.status',
  'desktop.media.job.cancel',
  'desktop.media.derivative.bytes',
  'desktop.media.derivative.transfer.begin',
  'desktop.media.derivative.transfer.chunk',
  'desktop.media.derivative.transfer.finish',
  'desktop.media.derivative.transfer.cancel',
  'desktop.media.audio.denoise',
  'desktop.media.preview.frame',
  'desktop.media.workers.list',
] as const;

export type MediaChannel = (typeof MEDIA_CHANNELS)[number];
export type MediaChannelHandlers = Readonly<
  Record<MediaChannel, (payload: unknown) => MediaResult | Promise<MediaResult>>
> & { discardProjectImports(): Promise<void> };

export interface ProjectDocumentPort {
  get(projectId: string, revisionId?: string): StoredProjectDocument | undefined;
  put(write: ProjectDocumentWrite): ProjectDocumentWriteResult;
}

export interface ProjectHeadPort {
  readHead(projectId: string): ProjectHead | undefined;
  inspectHead(projectId: string): ProjectHeadStatus;
  commit(request: ProjectHeadCommitRequest): ProjectHeadReceipt;
  commitWithUndo?(request: ProjectHeadCommitRequest): ProjectHeadReceipt;
  retireApproved?(request: ProjectHeadCommitRequest): ProjectHeadRetirementResult;
  readReceiptForRequest?(request: ProjectHeadCommitRequest): ProjectHeadRequestLookup;
  purgeHead(
    projectId: string,
    expectedRevision: string | null,
    expectedLifecycleGeneration?: number,
  ): void;
  projectLifecycle?(projectId: string): {
    readonly kind: 'found' | 'missing' | 'purged';
    readonly state?: string;
    readonly generation?: number;
    readonly headRevision?: string;
  };
  transitionProjectLifecycle?(request: {
    readonly action: 'trash' | 'restore';
    readonly projectId: string;
    readonly requestKey: string;
    readonly expectedRevision: string;
    readonly expectedGeneration: number;
    readonly policyDigest: string;
    readonly operationDigest: string;
  }): {
    readonly projectId: string;
    readonly action: 'trash' | 'restore';
    readonly state: 'trashed' | 'active';
    readonly baseRevision: string;
    readonly resultingRevision: string;
    readonly replayed: boolean;
  };
}

/** Optional asynchronous ports run filesystem-bound folder work off the main thread. */
export type AsyncProjectHeadPort = {
  [K in keyof ProjectHeadPort as K extends 'commitWithUndo' ? never : K]: NonNullable<
    ProjectHeadPort[K]
  > extends (...args: infer A) => infer R
    ? (...args: A) => Promise<R>
    : never;
} & {
  commitWithUndo?(
    request: ProjectHeadCommitRequest,
    admission?: Int32Array,
  ): Promise<ProjectHeadReceipt>;
};

export interface AsyncProjectDocumentPort {
  get(projectId: string, revisionId?: string): Promise<StoredProjectDocument | undefined>;
  put(write: ProjectDocumentWrite): Promise<ProjectDocumentWriteResult>;
}

export interface LocalAssetPort {
  register(asset: LocalAssetRegistration): LocalAssetRegistrationResult;
  get(assetId: string): LocalAsset | undefined;
  remove?(assetId: string): boolean;
}

export interface MediaChannelDeps {
  readonly nativeRestoreDatabasePath?: string;
  readonly orchestrator: JobOrchestrator;
  readonly jobStore: JobDispatchStore;
  /** Current supervised process state; persisted hello is only historical without this source. */
  readonly workerStatus?: () => WorkerStatus;
  /** Private current child binding used to prove which process sent persisted capabilities. */
  readonly workerRunNonce?: () => string | undefined;
  readonly projectDocuments: ProjectDocumentPort;
  readonly projectHeads?: ProjectHeadPort;
  readonly asyncProjectDocuments?: AsyncProjectDocumentPort;
  readonly asyncProjectHeads?: AsyncProjectHeadPort;
  readonly folderPackageImport?: { invoke(payload: unknown): Promise<unknown> };
  readonly pickProjectDirectory?: (kind: 'open' | 'location') => Promise<unknown>;
  readonly folderProjects?: {
    discardStock?(projectId: string, assetId: string): Promise<boolean>;
    create(
      title: string,
      request: ProjectHeadCommitRequest,
      locationToken?: string,
    ): Promise<unknown>;
    duplicate?(request: FolderDuplicateRequest): Promise<unknown>;
    close(projectId: string): Promise<unknown>;
    readFont?(projectId: string, fontId: string): Promise<unknown>;
    preview?(projectId: string, request: FolderPreviewRequest): Promise<unknown>;
    openSavedOriginal?(projectId: string, request: SavedOriginalRequest): Promise<unknown>;
    openProresPreview?(
      projectId: string,
      request: SavedOriginalRequest,
      sha256: string,
    ): Promise<unknown>;
    releaseProresPreview?(projectId: string, token: string): Promise<void>;
    releaseSavedOriginal?(projectId: string, token: string): Promise<void>;
    checkSavedOriginalLive?(projectId: string, token: string): Promise<unknown>;
    releasePreview?(projectId: string, token: string): Promise<unknown>;
    proxy?(
      projectId: string,
      request: {
        action: 'start' | 'status' | 'cancel' | 'release';
        revision: string;
        assetId?: string;
        maxHeight?: number;
        jobId?: string;
      },
    ): Promise<unknown>;
    importReplacement?(projectId: string, request: FolderReplacementRequest): Promise<unknown>;
    inspectImport?(projectId: string): Promise<unknown>;
    restoreStream?(
      projectId: string,
      request: FolderRecoveryRequest,
      mode?: boolean | 'import' | 'font',
    ): Promise<unknown>;
    restoreOriginal?(
      projectId: string,
      request: { assetId: string; expectedRevision: string; dataBase64: string },
    ): Promise<unknown>;
  };
  readonly assets: LocalAssetPort;
  readonly originals: LocalOriginalWriter;
  /** Main-process drop tickets and streaming imports. Absent means the import route refuses. */
  readonly droppedMediaImports?: Pick<
    DroppedMediaImportService,
    'importTicket' | 'cancel' | 'revokeTickets'
  > &
    Partial<Pick<DroppedMediaImportService, 'cancelFolderImports' | 'prepareLibraryFolderSource'>>;
  readonly library?: AssetLibraryPort;
  readonly assetLibraryWitnesses?: AssetLibraryCatalogWitnesses;
  readonly whisper?: {
    readonly getEndpoint: () => { readonly endpoint: string; readonly modelId: string } | undefined;
  };
  readonly voiceConsent?: VoiceConsentManager;
  /** Test seam for reading a derivative file. Defaults to the real filesystem. */
  readonly chooseExportDestination?: (filename: string) => Promise<string | undefined>;
  readonly readDerivative?: (path: string) => Promise<Uint8Array>;
  /** Test seams for bounded derivative transfer reads. */
  readonly statDerivative?: (path: string) => Promise<{ readonly size: number }>;
  readonly readDerivativeRange?: (
    path: string,
    start: number,
    end: number,
    signal: AbortSignal,
  ) => Promise<Uint8Array>;
}

const NATIVE_EXPORT_CACHE_ID = /^export-cache-[0-9a-f-]{36}$/u;
const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_PAYLOAD_JSON_BYTES = 1024 * 1024;
const MAX_DOCUMENT_JSON_BYTES = 32 * 1024 * 1024;
const MAX_REVISION_ID_LENGTH = 256;
const MAX_DISPLAY_NAME_LENGTH = 255;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const ASSET_LIBRARY_ENTRY_ID_PATTERN = /^joylib-[a-f0-9]{64}$/;
const ASSET_KIND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const SPEECH_LANGUAGES = ['fa-IR', 'en-US'] as const;
const MAX_WHISPER_MEDIA_BYTES = 200 * 1024 * 1024;
const MAX_WHISPER_RESPONSE_BYTES = 64 * 1024 * 1024;
const WHISPER_REQUEST_TIMEOUT_MS = 15 * 60 * 1000;
const WHISPER_UNAVAILABLE = 'The local Whisper server could not process the media.';
const WHISPER_MEDIA_TOO_LARGE = 'Local Whisper media exceeds the 200 MB limit.';
const WHISPER_RESPONSE_TOO_LARGE = 'The local Whisper server response exceeds the 64 MB limit.';
const DERIVATIVE_TRANSFER_CHUNK_BYTES = 4 * 1024 * 1024;
const DERIVATIVE_TRANSFER_TTL_MS = 30 * 60 * 1000;
const MAX_ACTIVE_DERIVATIVE_TRANSFERS = 2;

interface DerivativeTransfer {
  readonly id: string;
  readonly jobId: string;
  readonly path: string;
  readonly mimeType: string;
  readonly expectedSha256: string;
  readonly expectedBytes: number;
  readonly hash: Hash;
  nextOffset: number;
  lastActiveAt: number;
  activeRead?: AbortController;
}

function readDerivativeFileRange(
  path: string,
  start: number,
  end: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const expectedBytes = end - start + 1;
  return new Promise((resolve, reject) => {
    const result = new Uint8Array(expectedBytes);
    let written = 0;
    const stream = createReadStream(path, { start, end, signal });
    stream.on('data', (chunk) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      if (written + bytes.byteLength > result.byteLength) {
        stream.destroy(new Error('Derivative range exceeded its requested size'));
        return;
      }
      result.set(bytes, written);
      written += bytes.byteLength;
    });
    stream.once('error', reject);
    stream.once('end', () => resolve(result.subarray(0, written)));
  });
}

function requestWhisper(
  url: URL,
  boundary: string,
  body: readonly Buffer[],
  bodyLength: number,
): Promise<{ statusCode: number; body: Buffer; tooLarge: boolean }> {
  let request: ReturnType<typeof httpRequest>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const requestPromise = new Promise<{ statusCode: number; body: Buffer; tooLarge: boolean }>(
    (resolve, reject) => {
      let settled = false;
      let responseTooLarge = false;
      const finish = (result: { statusCode: number; body: Buffer; tooLarge: boolean }) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const options = {
        protocol: url.protocol,
        hostname: '127.0.0.1',
        ...(url.port.length > 0 ? { port: Number(url.port) } : {}),
        ...(url.protocol === 'https:' && url.hostname === 'localhost'
          ? { servername: 'localhost' }
          : {}),
        method: 'POST',
        path: `${url.pathname.replace(/\/+$/, '')}/audio/transcriptions`,
        headers: {
          Host: url.host,
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'content-length': String(bodyLength),
        },
      };
      request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
        options,
        (response: IncomingMessage) => {
          response.on('error', (error) => {
            if (!responseTooLarge) fail(error);
          });
          const statusCode = response.statusCode ?? 0;
          if (statusCode >= 300 && statusCode < 400) {
            request.destroy();
            finish({ statusCode, body: Buffer.alloc(0), tooLarge: false });
            return;
          }
          const contentLength = response.headers['content-length'];
          if (contentLength !== undefined && Number(contentLength) > MAX_WHISPER_RESPONSE_BYTES) {
            responseTooLarge = true;
            request.destroy();
            finish({ statusCode, body: Buffer.alloc(0), tooLarge: true });
            return;
          }
          const chunks: Buffer[] = [];
          let received = 0;
          response.on('data', (chunk: Buffer | Uint8Array) => {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            received += bytes.byteLength;
            if (received > MAX_WHISPER_RESPONSE_BYTES) {
              responseTooLarge = true;
              request.destroy();
              finish({ statusCode, body: Buffer.alloc(0), tooLarge: true });
              return;
            }
            chunks.push(bytes);
          });
          response.on('end', () =>
            finish({ statusCode, body: Buffer.concat(chunks, received), tooLarge: false }),
          );
        },
      );
      request.on('error', (error) => {
        if (responseTooLarge) return;
        fail(error);
      });

      timer = setTimeout(
        () => request.destroy(new Error('Local Whisper request timed out')),
        WHISPER_REQUEST_TIMEOUT_MS,
      );
      void (async () => {
        try {
          for (const part of body) {
            for (let offset = 0; offset < part.byteLength; offset += 64 * 1024) {
              if (!request.write(part.subarray(offset, offset + 64 * 1024))) {
                await new Promise<void>((resolveDrain, rejectDrain) => {
                  request.once('drain', resolveDrain);
                  request.once('error', rejectDrain);
                });
              }
            }
          }
          request.end();
        } catch (error) {
          request.destroy(error instanceof Error ? error : new Error('Request body write failed'));
        }
      })();
    },
  );
  return (async () => {
    try {
      return await requestPromise;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  })();
}

const NOT_AVAILABLE_YET =
  'This media operation is not available in this build yet; its local store is still being built';

function asId(value: unknown): string | undefined {
  return typeof value === 'string' && ID_PATTERN.test(value) ? value : undefined;
}

function asRequest(
  payload: unknown,
): { refId: string; payload: Record<string, unknown> } | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const candidate = payload as Record<string, unknown>;
  const refId = asId(candidate['refId']);
  const body = candidate['payload'];
  if (refId === undefined) return undefined;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_PAYLOAD_JSON_BYTES) return undefined;
  return { refId, payload: body as Record<string, unknown> };
}

function asJobId(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  return asId((payload as Record<string, unknown>)['jobId']);
}

/**
 * A Worker error can name the file a job failed on, so an error with a path separator is replaced
 * by a fixed sentence. The job record keeps the full text.
 */
export function publicJobError(error: string | undefined): string | undefined {
  if (error === undefined) return undefined;
  return /[\\/]/.test(error) ? 'The job failed. Its details are not shown here.' : error;
}

/**
 * The report of a finished `media.qc` job. It holds numbers, time ranges and plain sentences, never a path,
 * so it is safe to hand to the editor. Any other job, or an unreadable result, adds nothing.
 */
function qcReportOf(job: DispatchJob): { readonly report?: unknown } {
  if (job.jobType !== 'media.qc' || job.status !== 'done' || job.resultJson === undefined)
    return {};
  try {
    const parsed: unknown = JSON.parse(job.resultJson);
    if (typeof parsed !== 'object' || parsed === null) return {};
    const { kind, report } = parsed as { kind?: unknown; report?: unknown };
    return kind === 'media.qc' && typeof report === 'object' && report !== null ? { report } : {};
  } catch {
    return {};
  }
}

function speechTimingOf(job: DispatchJob): { readonly speech?: unknown } {
  if (job.jobType !== 'speech.synthesize' || job.status !== 'done' || job.resultJson === undefined)
    return {};
  try {
    const parsed: unknown = JSON.parse(job.resultJson);
    if (!isPlainObject(parsed)) return {};
    const speech = parseSpeechSynthesisTiming(parsed['speech']);
    return speech === undefined ? {} : { speech };
  } catch {
    return {};
  }
}

/** The job as the editor may see it: never the lease token, the worker ID, or any path. */
function publicJob(job: DispatchJob): Record<string, unknown> {
  const error =
    job.jobType.startsWith('speech.') && job.status === 'cancelled'
      ? 'CANCELED'
      : publicJobError(job.error);
  return {
    id: job.id,
    jobType: job.jobType,
    status: job.status,
    progress: job.progress,
    attempts: job.attempts,
    error,
    cancelRequested: job.cancelRequested,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...qcReportOf(job),
    ...speechTimingOf(job),
    ...(job.derivative === undefined
      ? {}
      : {
          derivative: {
            sha256: job.derivative.sha256,
            bytes: job.derivative.bytes,
            mimeType: job.derivative.mimeType,
          },
        }),
  };
}

function fromSubmit(result: SubmitResult): MediaResult {
  if (result.ok) return { ok: true, data: { jobId: result.jobId } };
  return { ok: false, error: result.message };
}

function fromCancel(result: CancelResult): MediaResult {
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: true, data: publicJob(result.job) };
}

function asRevisionId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_REVISION_ID_LENGTH
    ? value
    : undefined;
}

function asDocumentRead(payload: unknown): { projectId: string; revisionId?: string } | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const candidate = payload as Record<string, unknown>;
  const projectId = asId(candidate['projectId']);
  if (projectId === undefined) return undefined;
  if (candidate['revisionId'] === undefined) return { projectId };
  const revisionId = asRevisionId(candidate['revisionId']);
  return revisionId === undefined ? undefined : { projectId, revisionId };
}

function asDocumentWrite(payload: unknown): ProjectDocumentWrite | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const candidate = payload as Record<string, unknown>;
  const projectId = asId(candidate['projectId']);
  const revisionId = asRevisionId(candidate['revisionId']);
  // The empty string is the base of a project's first save.
  const baseRevisionId =
    candidate['baseRevisionId'] === '' ? '' : asRevisionId(candidate['baseRevisionId']);
  const document = candidate['document'];
  const lookInstances = candidate['lookInstances'];
  if (projectId === undefined || revisionId === undefined || baseRevisionId === undefined) {
    return undefined;
  }
  if (typeof document !== 'object' || document === null || Array.isArray(document))
    return undefined;
  if (Buffer.byteLength(JSON.stringify(document)) > MAX_DOCUMENT_JSON_BYTES) return undefined;
  if (lookInstances !== undefined) {
    if (typeof lookInstances !== 'object' || lookInstances === null) return undefined;
    if (Buffer.byteLength(JSON.stringify(lookInstances)) > MAX_DOCUMENT_JSON_BYTES)
      return undefined;
  }
  return {
    projectId,
    baseRevisionId,
    revisionId,
    document,
    ...(lookInstances === undefined ? {} : { lookInstances }),
  };
}

function asProjectHeadRead(
  payload: unknown,
): { readonly version: 1; readonly projectId: string } | undefined {
  if (!isPlainObject(payload) || payload['version'] !== 1) return undefined;
  const projectId = asProjectHeadProjectId(payload['projectId']);
  return projectId === undefined ? undefined : { version: 1, projectId };
}

function asProjectLifecycleTransition(payload: unknown):
  | {
      readonly version: 1;
      readonly action: 'trash' | 'restore';
      readonly projectId: string;
      readonly requestKey: string;
      readonly expectedRevision: string;
      readonly expectedGeneration: number;
      readonly policyDigest: string;
      readonly operationDigest: string;
    }
  | undefined {
  if (!isPlainObject(payload) || payload['version'] !== 1) return undefined;
  const projectId = asProjectHeadProjectId(payload['projectId']);
  const action = payload['action'];
  const requestKey = asProjectHeadOpaque(payload['requestKey'], 256);
  const expectedRevision = asProjectHeadOpaque(payload['expectedRevision'], 256);
  const expectedGeneration = payload['expectedGeneration'];
  const policyDigest = asProjectHeadOpaque(payload['policyDigest'], 256);
  const operationDigest = asProjectHeadOpaque(payload['operationDigest'], 256);
  if (
    projectId === undefined ||
    (action !== 'trash' && action !== 'restore') ||
    requestKey === undefined ||
    expectedRevision === undefined ||
    !Number.isSafeInteger(expectedGeneration) ||
    (expectedGeneration as number) < 0 ||
    policyDigest === undefined ||
    operationDigest === undefined ||
    !hasExactKeys(payload, [
      'version',
      'action',
      'projectId',
      'requestKey',
      'expectedRevision',
      'expectedGeneration',
      'policyDigest',
      'operationDigest',
    ])
  )
    return undefined;
  return {
    version: 1,
    action,
    projectId,
    requestKey,
    expectedRevision,
    expectedGeneration: expectedGeneration as number,
    policyDigest,
    operationDigest,
  };
}

function asProjectHeadWrite(
  payload: unknown,
): (ProjectHeadCommitRequest & { readonly version: 1 }) | undefined {
  if (!isPlainObject(payload) || payload['version'] !== 1) return undefined;
  const projectId = asProjectHeadProjectId(payload['projectId']);
  const requestKey = asProjectHeadOpaque(payload['requestKey'], 256);
  const expectedRevision =
    payload['expectedRevision'] === null
      ? null
      : asProjectHeadOpaque(payload['expectedRevision'], 256);
  const policyDigest = asProjectHeadOpaque(payload['policyDigest'], 256);
  const operationDigest = asProjectHeadOpaque(payload['operationDigest'], 256);
  const bundle = payload['bundle'];
  if (
    projectId === undefined ||
    requestKey === undefined ||
    expectedRevision === undefined ||
    policyDigest === undefined ||
    operationDigest === undefined ||
    !isPlainObject(bundle)
  )
    return undefined;
  try {
    const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (bytes > MAX_DOCUMENT_JSON_BYTES) return undefined;
  } catch {
    return undefined;
  }
  return {
    version: 1,
    projectId,
    requestKey,
    expectedRevision,
    policyDigest,
    operationDigest,
    bundle: bundle as unknown as ProjectHeadCommitRequest['bundle'],
  };
}

function asProjectHeadApprovedWrite(
  payload: unknown,
): (ProjectHeadCommitRequest & { readonly version: 1 }) | undefined {
  if (
    !isPlainObject(payload) ||
    !hasExactKeys(payload, [
      'version',
      'projectId',
      'requestKey',
      'expectedRevision',
      'policyDigest',
      'operationDigest',
      'bundle',
    ]) ||
    payload['expectedRevision'] === null
  )
    return undefined;
  return asProjectHeadWrite(payload);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function asProjectHeadProjectId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value)
    ? value
    : undefined;
}

function asProjectHeadOpaque(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return undefined;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return undefined;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return undefined;
  }
  return value;
}

function asAssetRegistration(payload: unknown): LocalAssetRegistration | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const candidate = payload as Record<string, unknown>;
  const id = asId(candidate['id']);
  const kind = candidate['kind'];
  const displayName = candidate['displayName'];
  const sha256 = candidate['sha256'];
  const bytes = candidate['bytes'];
  const descriptor = candidate['descriptor'];
  const internal = candidate['internal'];
  if (id === undefined || typeof kind !== 'string' || !ASSET_KIND_PATTERN.test(kind)) {
    return undefined;
  }
  if (typeof displayName !== 'string' || displayName.length > MAX_DISPLAY_NAME_LENGTH) {
    return undefined;
  }
  if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) return undefined;
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes)) return undefined;
  if (bytes < 0 || bytes > MAX_LOCAL_ORIGINAL_BYTES) return undefined;
  if (descriptor !== undefined && !isPlainObject(descriptor)) return undefined;
  if (internal !== undefined && typeof internal !== 'boolean') return undefined;
  return {
    id,
    kind,
    displayName,
    sha256,
    bytes,
    ...(descriptor === undefined ? {} : { descriptor }),
    ...(internal === true ? { internal: true } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Says why an original is refused when it is above the local limit, so the editor can tell the user. */
const OVERSIZED_ORIGINAL_MESSAGE = `The original is larger than the ${MAX_LOCAL_ORIGINAL_BYTES / 1024 ** 3} GiB local limit`;

function isOversizedRegistration(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) return false;
  const bytes = (payload as Record<string, unknown>)['bytes'];
  return typeof bytes === 'number' && bytes > MAX_LOCAL_ORIGINAL_BYTES;
}

function asOriginalUpload(payload: unknown): { assetId: string; bytes: Uint8Array } | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const candidate = payload as Record<string, unknown>;
  const assetId = asId(candidate['assetId']);
  const raw = candidate['bytes'];
  if (assetId === undefined) return undefined;
  const bytes =
    raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : undefined;
  if (bytes === undefined || bytes.byteLength > MAX_LOCAL_ORIGINAL_BYTES) return undefined;
  return { assetId, bytes };
}

/** One piece of a chunked upload: which asset, where the piece starts in the file, and its bytes. */
function asOriginalChunk(
  payload: unknown,
): { assetId: string; offset: number; bytes: Uint8Array } | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const candidate = payload as Record<string, unknown>;
  const assetId = asId(candidate['assetId']);
  const offset = candidate['offset'];
  const raw = candidate['bytes'];
  if (assetId === undefined || typeof offset !== 'number' || !Number.isSafeInteger(offset)) {
    return undefined;
  }
  if (offset < 0) return undefined;
  const bytes =
    raw instanceof Uint8Array ? raw : raw instanceof ArrayBuffer ? new Uint8Array(raw) : undefined;
  if (bytes === undefined || bytes.byteLength > MAX_ORIGINAL_CHUNK_BYTES) return undefined;
  return { assetId, offset, bytes };
}

/** A request about one chunked upload, identified by its asset. */
function asAssetRequest(payload: unknown): { assetId: string } | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const assetId = asId((payload as Record<string, unknown>)['assetId']);
  return assetId === undefined ? undefined : { assetId };
}

export function createMediaChannelHandlers(deps: MediaChannelDeps): MediaChannelHandlers {
  // These bindings are issued by the catalog write itself and stay in the main process.
  // A process restart or an incomplete upload therefore fails closed on later cleanup.
  const stagedExportCaches = new Set<string>();
  const internalAssetRoots = new Map<string, { readonly binding: AssetLibraryRootBinding }>();
  const internalUploadAttempts = new Map<string, symbol>();
  const beginInternalUpload = (assetId: string): symbol | undefined => {
    if (deps.assets.get(assetId)?.internal !== true) return undefined;
    const attempt = Symbol(assetId);
    internalAssetRoots.delete(assetId);
    internalUploadAttempts.set(assetId, attempt);
    return attempt;
  };
  const abandonInternalUpload = (assetId: string, attempt: symbol | undefined): void => {
    if (attempt !== undefined && internalUploadAttempts.get(assetId) === attempt) {
      internalAssetRoots.delete(assetId);
      internalUploadAttempts.delete(assetId);
    }
  };
  const addUploadedAssetToLibrary = async (
    assetId: string,
    attempt: symbol | undefined,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
    if (deps.library === undefined) return { ok: true };
    if (attempt === undefined) return deps.library.addAsset(assetId);
    return deps.library.addAsset(assetId, undefined, (binding) => {
      if (internalUploadAttempts.get(assetId) === attempt) {
        internalAssetRoots.set(assetId, { binding });
      }
    });
  };
  const readDerivative = deps.readDerivative ?? ((path: string) => readFile(path));
  const statDerivative =
    deps.statDerivative ?? (async (path: string) => ({ size: (await statFile(path)).size }));
  const readDerivativeRange = deps.readDerivativeRange ?? readDerivativeFileRange;
  interface ProjectImportAssetState {
    finished: boolean;
    committed: boolean;
  }
  const derivativeTransfers = new Map<string, DerivativeTransfer>();
  let nativeExportSaving = false;
  const projectImportAssets = new Map<string, Map<string, ProjectImportAssetState>>();
  const nativeRestore =
    deps.nativeRestoreDatabasePath && deps.projectHeads
      ? createNativeExactRestore(deps.nativeRestoreDatabasePath, (id) =>
          deps.projectHeads!.readHead(id),
        )
      : undefined;
  const projectImportQueues = new Map<string, Promise<void>>();
  const abortingProjectImports = new Set<string>();
  const rollingBackCommittedAssets = new Set<string>();
  const unsettledCommittedProjectImports = new Map<string, Map<string, ProjectImportAssetState>>();
  const committedProjectImports = new Map<string, readonly string[]>();
  const settledAttachedProjectImports = new Set<string>();
  const closedProjectImports = new Map<string, 'aborted' | 'committed'>();
  const isAssetPendingProjectImportRollback = (assetId: string): boolean => {
    if (rollingBackCommittedAssets.has(assetId)) return true;
    for (const importId of abortingProjectImports) {
      if (projectImportAssets.get(importId)?.has(assetId) === true) return true;
      if (unsettledCommittedProjectImports.get(importId)?.has(assetId) === true) return true;
      if (committedProjectImports.get(importId)?.includes(assetId) === true) return true;
    }
    return false;
  };
  const queueProjectImport = <T>(importId: string, step: () => Promise<T>): Promise<T> => {
    const previous = projectImportQueues.get(importId) ?? Promise.resolve();
    const current = previous.then(step);
    const settled = current.then(
      () => undefined,
      () => undefined,
    );
    projectImportQueues.set(importId, settled);
    void settled.then(() => {
      if (projectImportQueues.get(importId) === settled) projectImportQueues.delete(importId);
    });
    return current;
  };
  const MAX_SETTLED_COMMITTED_PROJECT_IMPORTS = 64;
  const evictSettledCommittedProjectImports = (): void => {
    let settledCount = 0;
    for (const id of committedProjectImports.keys()) {
      if (settledAttachedProjectImports.has(id) && !abortingProjectImports.has(id)) {
        settledCount += 1;
      }
    }
    if (settledCount <= MAX_SETTLED_COMMITTED_PROJECT_IMPORTS) return;
    for (const id of committedProjectImports.keys()) {
      if (settledCount <= MAX_SETTLED_COMMITTED_PROJECT_IMPORTS) break;
      if (!settledAttachedProjectImports.has(id) || abortingProjectImports.has(id)) continue;
      committedProjectImports.delete(id);
      settledAttachedProjectImports.delete(id);
      settledCount -= 1;
    }
  };
  const recordCommittedProjectImport = (
    importId: string,
    assetIds: readonly string[],
    settledAttached: boolean,
  ): void => {
    committedProjectImports.delete(importId);
    committedProjectImports.set(importId, assetIds);
    if (settledAttached) {
      settledAttachedProjectImports.add(importId);
      evictSettledCommittedProjectImports();
    } else {
      settledAttachedProjectImports.delete(importId);
    }
  };
  const closeProjectImport = (importId: string, state: 'aborted' | 'committed'): void => {
    abortingProjectImports.delete(importId);
    closedProjectImports.delete(importId);
    closedProjectImports.set(importId, state);
    while (closedProjectImports.size > 512)
      closedProjectImports.delete(closedProjectImports.keys().next().value!);
  };
  const voiceConsent = deps.voiceConsent ?? createVoiceConsentManager();
  const sessionVoiceBindings = new Map<
    string,
    { readonly assetId: string; readonly userId: string; readonly purpose: string }
  >();
  const pruneDerivativeTransfers = (): void => {
    const expiredBefore = Date.now() - DERIVATIVE_TRANSFER_TTL_MS;
    for (const [id, transfer] of derivativeTransfers) {
      if (transfer.lastActiveAt < expiredBefore) {
        derivativeTransfers.delete(id);
        transfer.activeRead?.abort();
      }
    }
  };

  const submitJob = (jobType: string, payload: unknown): MediaResult => {
    const request = asRequest(payload);
    if (request === undefined) return { ok: false, error: 'Invalid media request' };
    if (isUnresolvedImportAssetId(request.refId)) return { ok: false, error: 'SOURCE_UNAVAILABLE' };
    return fromSubmit(
      deps.orchestrator.submit({
        jobType,
        refId: request.refId,
        kind: jobType,
        payload: request.payload,
      }),
    );
  };

  const removeLibraryEntry = async (payload: unknown): Promise<MediaResult> => {
    if (typeof payload !== 'object' || payload === null) {
      return { ok: false, error: 'Invalid asset library entry id' };
    }
    const id = (payload as Record<string, unknown>)['id'];
    if (
      typeof id !== 'string' ||
      !ASSET_LIBRARY_ENTRY_ID_PATTERN.test(id) ||
      id.includes('..') ||
      /[\\/]/.test(id)
    ) {
      return {
        ok: false,
        error:
          'Invalid asset library entry id: expected joylib- followed by 64 lowercase hexadecimal characters',
      };
    }
    const witness = (payload as Record<string, unknown>)['witness'];
    if (typeof witness !== 'string' || witness.trim().length === 0) {
      return { ok: false, error: 'The asset library identity is required for catalog removal.' };
    }
    if (deps.library === undefined) {
      return { ok: false, error: 'Asset library is not available in this build' };
    }
    const binding = deps.assetLibraryWitnesses?.resolve(witness);
    if (binding === undefined) return { ok: false, error: ASSET_LIBRARY_ROOT_CHANGED };
    try {
      return { ok: true, data: await deps.library.removeEntry(id, binding) };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : undefined;
      if (
        errorMessage === ASSET_LIBRARY_ROOT_CHANGED ||
        errorMessage === 'The asset library is busy. Try the import again.' ||
        errorMessage ===
          'Invalid asset library entry id: expected joylib- followed by 64 lowercase hexadecimal characters'
      ) {
        return { ok: false, error: errorMessage };
      }
      console.error('Catalog removal failed', error);
      return { ok: false, error: 'Catalog removal failed' };
    }
  };

  const removeInternalAsset = async (payload: unknown): Promise<MediaResult> => {
    if (typeof payload !== 'object' || payload === null) {
      return { ok: false, error: 'Invalid internal asset id' };
    }
    const assetId = asId((payload as Record<string, unknown>)['assetId']);
    if (assetId === undefined) return { ok: false, error: 'Invalid internal asset id' };
    const asset = deps.assets.get(assetId);
    if (NATIVE_EXPORT_CACHE_ID.test(assetId)) {
      if (asset === undefined) return { ok: true, data: { removed: true } };
      if (asset.internal !== true || (asset.storedPath && !stagedExportCaches.has(assetId)))
        return { ok: false, error: 'Temporary export cleanup could not be verified' };
      try {
        if (!deps.originals.rollbackCommittedOriginalUpload)
          throw new Error('Temporary cleanup unavailable');
        await deps.originals.abortOriginalUpload(assetId);
        await deps.originals.rollbackCommittedOriginalUpload(assetId, {
          retireAssetRegistration: true,
        });
        stagedExportCaches.delete(assetId);
        return { ok: true, data: { removed: true } };
      } catch {
        return { ok: false, error: 'Temporary export cleanup could not be verified' };
      }
    }
    if (asset?.internal !== true) {
      return { ok: true, data: { removed: false } };
    }
    if (deps.library === undefined) {
      return { ok: false, error: 'Asset library is not available in this build' };
    }
    const provenance = internalAssetRoots.get(assetId);
    if (provenance === undefined) return { ok: false, error: 'Internal asset cleanup failed' };
    try {
      const result = await deps.library.removeInternalAsset(assetId, provenance.binding);
      if (internalAssetRoots.get(assetId) === provenance) {
        internalAssetRoots.delete(assetId);
        internalUploadAttempts.delete(assetId);
      }
      return { ok: true, data: result };
    } catch (error) {
      console.error('Internal asset cleanup failed', error);
      return { ok: false, error: 'Internal asset cleanup failed' };
    }
  };

  const notAvailable = (): MediaResult => ({ ok: false, error: NOT_AVAILABLE_YET });

  const transcribeSpeech = async (payload: unknown): Promise<MediaResult> => {
    const unavailable = (message: string): never => {
      throw new ProviderUnavailableError(message);
    };
    if (deps.whisper === undefined) return unavailable('Local Whisper is not configured.');
    if (!isPlainObject(payload)) return unavailable('Invalid local Whisper request.');
    const language = payload['language'];
    const mediaType = payload['mediaType'];
    const rawMedia = payload['media'];
    const media =
      rawMedia instanceof Uint8Array
        ? rawMedia
        : rawMedia instanceof ArrayBuffer
          ? new Uint8Array(rawMedia)
          : undefined;
    if (
      typeof mediaType !== 'string' ||
      !/^(audio|video)\/[^\s;\r\n]+(?:\s*;[^\r\n]*)?$/i.test(mediaType)
    ) {
      return unavailable('Local Whisper only accepts audio or video media.');
    }
    if (
      !(SPEECH_LANGUAGES as readonly unknown[]).includes(language) ||
      media === undefined ||
      media.byteLength === 0
    ) {
      return unavailable('Invalid local Whisper request.');
    }
    if (media.byteLength > MAX_WHISPER_MEDIA_BYTES) return unavailable(WHISPER_MEDIA_TOO_LARGE);
    const saved = deps.whisper.getEndpoint();
    if (saved === undefined) return unavailable('Local Whisper is not configured.');
    const { endpoint, modelId } = saved;
    const verdict = evaluateEndpoint('custom', endpoint);
    if (!verdict.allowed || verdict.kind !== 'loopback') {
      return unavailable('The saved local Whisper endpoint was refused.');
    }
    const url = new URL(endpoint);
    if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
      return unavailable('The saved local Whisper endpoint was refused.');
    }

    const boundary = `joy-whisper-${randomBytes(18).toString('hex')}`;
    const fields = [
      ['model', modelId],
      ['language', language === 'fa-IR' ? 'fa' : 'en'],
      ['response_format', 'verbose_json'],
      ['timestamp_granularities[]', 'word'],
    ] as const;
    const prefix = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio"\r\nContent-Type: ${mediaType}\r\n\r\n`,
    );
    const fieldParts = fields.map(([name, value]) =>
      Buffer.from(
        `\r\n--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}`,
      ),
    );
    const ending = Buffer.from(`\r\n--${boundary}--\r\n`);
    const body = [
      prefix,
      Buffer.from(media.buffer, media.byteOffset, media.byteLength),
      ...fieldParts,
      ending,
    ];
    const bodyLength = body.reduce((sum, part) => sum + part.length, 0);
    let response: { statusCode: number; body: Buffer; tooLarge: boolean };
    try {
      response = await requestWhisper(url, boundary, body, bodyLength);
    } catch {
      return unavailable(WHISPER_UNAVAILABLE);
    }
    if (response.tooLarge) return unavailable(WHISPER_RESPONSE_TOO_LARGE);
    if (response.statusCode >= 300 && response.statusCode < 400)
      return unavailable(WHISPER_UNAVAILABLE);
    if (response.statusCode < 200 || response.statusCode >= 300)
      return unavailable(WHISPER_UNAVAILABLE);

    let reply: unknown;
    try {
      reply = JSON.parse(response.body.toString('utf8')) as unknown;
    } catch {
      return unavailable('The local Whisper server returned an invalid reply.');
    }
    const parseWords = (candidates: readonly unknown[]) =>
      candidates.flatMap((candidate) => {
        if (!isPlainObject(candidate)) return [];
        const text = candidate['word'] ?? candidate['text'];
        const start = candidate['start'];
        const end = candidate['end'];
        if (
          typeof text !== 'string' ||
          text.trim().length === 0 ||
          typeof start !== 'number' ||
          !Number.isFinite(start) ||
          start < 0 ||
          typeof end !== 'number' ||
          !Number.isFinite(end) ||
          end < start ||
          !Number.isSafeInteger(Math.round(start * 1_000_000)) ||
          !Number.isSafeInteger(Math.round(end * 1_000_000)) ||
          Math.round(end * 1_000_000) <= Math.round(start * 1_000_000)
        ) {
          return [];
        }
        const probability = candidate['probability'];
        return [
          {
            text,
            startUs: Math.round(start * 1_000_000),
            endUs: Math.round(end * 1_000_000),
            ...(typeof probability === 'number' &&
            Number.isFinite(probability) &&
            probability >= 0 &&
            probability <= 1
              ? { confidence: probability }
              : {}),
          },
        ];
      });
    const topLevelWords =
      isPlainObject(reply) && Array.isArray(reply['words']) ? parseWords(reply['words']) : [];
    let words = topLevelWords;
    if (words.length === 0 && isPlainObject(reply) && Array.isArray(reply['segments'])) {
      const nested: unknown[] = [];
      for (const segment of reply['segments']) {
        if (isPlainObject(segment) && Array.isArray(segment['words']))
          nested.push(...segment['words']);
      }
      words = parseWords(nested);
    }
    if (words.length === 0) return unavailable('The local Whisper reply has no timed words.');
    return {
      ok: true,
      data: {
        language,
        words,
        speakers: [],
        provenance: {
          providerId: 'joy.local-whisper',
          modelId,
          createdAt: new Date().toISOString(),
        },
      },
    };
  };

  const speechModels = (): MediaResult => {
    const presence = deps.jobStore.presence();
    const workerStatus = deps.workerStatus?.();
    const models = [
      ['faster-whisper-large-v3-turbo', 'speech.transcribe'],
      ['kokoro-82m', 'speech.synthesize'],
      ['chatterbox-en', 'speech.synthesize'],
      ['chatterbox-fa', 'speech.synthesize'],
    ] as const;
    const currentRunNonce = deps.workerRunNonce?.();
    const helloAt = presence?.lastHelloAt;
    const hasCurrentWorkerHello =
      workerStatus?.connection === 'online' &&
      currentRunNonce !== undefined &&
      presence?.runNonce === currentRunNonce &&
      helloAt !== undefined &&
      Number.isFinite(Date.parse(helloAt)) &&
      Date.now() - Date.parse(helloAt) >= 0 &&
      Date.now() - Date.parse(helloAt) <= 60_000;
    const currentPresence = hasCurrentWorkerHello ? presence : undefined;
    if (presence === undefined) {
      return {
        ok: true,
        data: {
          models: models.map(([modelId]) => ({
            modelId,
            state: 'unavailable',
            reasonCode:
              workerStatus?.connection === 'online'
                ? 'CURRENT_WORKER_HELLO_NOT_CONFIRMED'
                : 'WORKER_UNAVAILABLE',
          })),
        },
      };
    }
    return {
      ok: true,
      data: {
        models: models.map(([modelId, jobCapability]) => {
          const observedJobReady = presence.capabilities.includes(jobCapability);
          const jobReady = currentPresence?.capabilities.includes(jobCapability) === true;
          // Only the synthesis engines have a worker flag per model; speech.transcribe already means the Whisper
          // model and its dependencies were verified.
          const observedModelReady =
            jobCapability === 'speech.transcribe'
              ? observedJobReady
              : presence.capabilities.includes(`speech.model.${modelId}`);
          const modelReady =
            jobCapability === 'speech.transcribe'
              ? jobReady
              : currentPresence?.capabilities.includes(`speech.model.${modelId}`) === true;
          const state =
            currentPresence === undefined
              ? 'last-observed'
              : modelReady && jobReady
                ? 'preflight-ready'
                : modelReady && !jobReady
                  ? 'incompatible'
                  : 'setup-required';
          const lastObservedState =
            observedModelReady && !observedJobReady
              ? 'incompatible'
              : observedModelReady && observedJobReady
                ? 'preflight-ready'
                : 'setup-required';
          return {
            modelId,
            state,
            ...(state === 'last-observed'
              ? {
                  lastObservedState,
                  lastObservedAt: presence.lastHelloAt,
                  reasonCode:
                    workerStatus === undefined
                      ? 'WORKER_LIVENESS_UNKNOWN'
                      : workerStatus.connection === 'online'
                        ? 'CURRENT_WORKER_HELLO_NOT_CONFIRMED'
                        : 'WORKER_NOT_LIVE',
                }
              : state === 'setup-required'
                ? { reasonCode: 'SETUP_REQUIRED' }
                : state === 'incompatible'
                  ? { reasonCode: 'INCOMPATIBLE_ENGINE' }
                  : {}),
          };
        }),
      },
    };
  };

  const runSpeech = async (payload: unknown): Promise<MediaResult> => {
    if (!isPlainObject(payload)) return { ok: false, error: 'Invalid media request' };
    const jobType = payload['jobType'];
    const input = payload['payload'];
    const refId = payload['refId'];
    if (jobType !== 'speech.transcribe' && jobType !== 'speech.synthesize') {
      return { ok: false, error: 'Invalid media request' };
    }
    if (!isPlainObject(input)) return { ok: false, error: 'Invalid media request' };
    if (
      jobType === 'speech.synthesize' &&
      input['modelId'] === 'kokoro-82m' &&
      (refId !== undefined || input['voiceId'] !== undefined)
    ) {
      return { ok: false, error: 'KOKORO_REFERENCE_UNSUPPORTED' };
    }

    let folderSource:
      | { projectId: string; revision: string; assetId: string; sha256: string; bytes: number }
      | undefined;
    if (jobType === 'speech.transcribe' && Object.hasOwn(payload, 'folderSource')) {
      const requested = payload['folderSource'];
      if (
        !isPlainObject(requested) ||
        !hasExactKeys(requested, ['projectId', 'revision']) ||
        deps.folderProjects?.openSavedOriginal === undefined ||
        deps.folderProjects.releaseSavedOriginal === undefined
      )
        return { ok: false, error: 'SOURCE_UNAVAILABLE' };
      const folderProjectId = asProjectHeadProjectId(requested['projectId']);
      const request = parseSavedOriginalRequest({
        assetId: refId,
        revision: requested['revision'],
      });
      if (
        folderProjectId === undefined ||
        request === undefined ||
        isUnresolvedImportAssetId(request.assetId)
      )
        return { ok: false, error: 'SOURCE_UNAVAILABLE' };
      const opened = await deps.folderProjects
        .openSavedOriginal(folderProjectId, request)
        .catch(() => undefined);
      if (
        !isPlainObject(opened) ||
        typeof opened.token !== 'string' ||
        !SAVED_ORIGINAL_TOKEN.test(opened.token)
      )
        return { ok: false, error: 'SOURCE_UNAVAILABLE' };
      try {
        if (
          opened.kind !== 'opened' ||
          opened.projectId !== folderProjectId ||
          opened.revision !== request.revision ||
          opened.assetId !== request.assetId ||
          typeof opened.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(opened.sha256) ||
          typeof opened.bytes !== 'number' ||
          !Number.isSafeInteger(opened.bytes) ||
          opened.bytes < 1 ||
          opened.bytes > MAX_FOLDER_ORIGINAL_BYTES ||
          typeof opened.mimeType !== 'string' ||
          !/^(audio|video)\/[a-z0-9.+-]+$/u.test(opened.mimeType)
        )
          return { ok: false, error: 'SOURCE_UNAVAILABLE' };
        folderSource = {
          projectId: folderProjectId,
          ...request,
          sha256: opened.sha256,
          bytes: opened.bytes,
        };
      } finally {
        await deps.folderProjects
          .releaseSavedOriginal(folderProjectId, opened.token)
          .catch(() => undefined);
      }
    }
    let sourceAsset: LocalAsset | undefined;
    if ((jobType === 'speech.transcribe' || refId !== undefined) && folderSource === undefined) {
      const sourceId = asId(refId);
      if (sourceId === undefined || isUnresolvedImportAssetId(sourceId))
        return { ok: false, error: 'SOURCE_UNAVAILABLE' };
      sourceAsset = deps.assets.get(sourceId);
      const validKind =
        jobType === 'speech.transcribe'
          ? sourceAsset?.kind === 'audio' || sourceAsset?.kind === 'video'
          : sourceAsset?.kind === 'audio';
      if (
        sourceAsset === undefined ||
        sourceAsset.internal === true ||
        !validKind ||
        sourceAsset.storedPath === undefined
      ) {
        return { ok: false, error: 'SOURCE_UNAVAILABLE' };
      }
      if (jobType === 'speech.synthesize' && sourceAsset.id.startsWith('joylib-')) {
        const id = /^joylib-([a-f0-9]{64})$/u.exec(sourceAsset.id);
        if (
          id === null ||
          id[1] !== sourceAsset.sha256 ||
          !Number.isSafeInteger(sourceAsset.bytes) ||
          sourceAsset.bytes < 1 ||
          sourceAsset.bytes > 32 * 1024 * 1024
        )
          return { ok: false, error: 'SOURCE_UNAVAILABLE' };
      }
    }

    const presence = deps.jobStore.presence();
    const parsed =
      jobType === 'speech.transcribe'
        ? parseSpeechTranscribeV1(input)
        : parseSpeechSynthesizeV1(input);
    if (parsed === undefined) return { ok: false, error: 'Invalid media request' };
    // The worker advertises speech.transcribe only after it verified the Whisper model and its dependencies, and it
    // has no per-model flag for Whisper (only the synthesis engines do), so speech.transcribe is the whole signal.
    const engineReady =
      jobType === 'speech.transcribe' ||
      presence?.capabilities.includes(`speech.model.${parsed.modelId}`) === true;
    const capability = jobType;
    if (!engineReady || presence?.capabilities.includes(capability) !== true) {
      return { ok: false, error: 'SETUP_REQUIRED' };
    }
    const isChatterboxModel =
      jobType === 'speech.synthesize' &&
      (parsed.modelId === 'chatterbox-fa' || parsed.modelId === 'chatterbox-en');
    const requestedVoiceId =
      jobType === 'speech.synthesize' && 'voiceId' in parsed ? parsed.voiceId : undefined;
    const isValidPresetVoiceId =
      isChatterboxModel &&
      requestedVoiceId !== undefined &&
      CHATTERBOX_PRESET_VOICE_ID.test(requestedVoiceId);
    if (
      jobType === 'speech.synthesize' &&
      sourceAsset === undefined &&
      requestedVoiceId !== undefined &&
      !isValidPresetVoiceId
    ) {
      return { ok: false, error: 'Invalid media request' };
    }
    if (
      jobType === 'speech.synthesize' &&
      parsed.modelId === 'chatterbox-fa' &&
      sourceAsset === undefined &&
      !isValidPresetVoiceId
    ) {
      return { ok: false, error: 'SOURCE_UNAVAILABLE' };
    }

    let jobPayload: unknown = folderSource === undefined ? parsed : { ...parsed, folderSource };
    let jobRefId = folderSource?.assetId ?? sourceAsset?.id ?? '';
    if (jobType === 'speech.synthesize') {
      const consent = payload['consent'];
      if (
        !isPlainObject(consent) ||
        consent['acknowledged'] !== true ||
        (consent['purpose'] !== 'general' && consent['purpose'] !== 'personal-noncommercial')
      ) {
        return { ok: false, error: 'CONSENT_DENIED' };
      }
      const consentPurpose = consent['purpose'];
      if (
        'purpose' in parsed &&
        parsed.purpose !== undefined &&
        parsed.purpose !== consentPurpose
      ) {
        return { ok: false, error: 'CONSENT_DENIED' };
      }
      const purpose = consentPurpose;
      if (sourceAsset !== undefined && requestedVoiceId !== undefined) {
        return { ok: false, error: 'CONSENT_DENIED' };
      }

      let voiceId: string | undefined = isValidPresetVoiceId ? requestedVoiceId : undefined;
      if (sourceAsset !== undefined) {
        const userId = 'desktop-local';
        const voice = await voiceConsent.enrollVoice({
          displayName: 'Local speech reference',
          ownerUserId: userId,
          allowedPurposes: [purpose],
          allowedUsersOrTeams: [userId],
          consentGrantedBy: userId,
        });
        voiceId = voice.id;
        sessionVoiceBindings.set(voice.id, { assetId: sourceAsset.id, userId, purpose });
        const binding = sessionVoiceBindings.get(voice.id);
        try {
          if (
            binding?.assetId !== sourceAsset.id ||
            binding.userId !== userId ||
            binding.purpose !== purpose
          ) {
            return { ok: false, error: 'CONSENT_DENIED' };
          }
          requireVoiceConsent(voiceConsent, voice.id, { purpose, userId });
        } catch (error) {
          return {
            ok: false,
            error: error instanceof VoiceConsentError ? error.code : 'CONSENT_DENIED',
          };
        } finally {
          sessionVoiceBindings.delete(voice.id);
        }
      }
      jobPayload = {
        ...parsed,
        purpose,
        worker: { consent: { acknowledged: true, purpose } },
        ...(voiceId === undefined ? {} : { voiceId }),
      };
      jobRefId = sourceAsset?.id ?? BUILTIN_SPEECH_OUTPUT_REF_ID;
    }

    const result = deps.orchestrator.submit({
      jobType,
      refId: jobRefId,
      kind: jobType,
      payload: jobPayload,
    });
    return fromSubmit(result);
  };

  const registerAsset = (payload: unknown): MediaResult => {
    const registration = asAssetRegistration(payload);
    if (registration === undefined) {
      return isOversizedRegistration(payload)
        ? { ok: false, error: OVERSIZED_ORIGINAL_MESSAGE }
        : { ok: false, error: 'Invalid media request' };
    }
    if (deps.assets.register(registration).kind === 'conflict') {
      return { ok: false, error: 'Asset ID is already registered with other content' };
    }
    if (registration.internal === true) {
      internalAssetRoots.delete(registration.id);
      internalUploadAttempts.delete(registration.id);
    }
    return { ok: true, data: { id: registration.id } };
  };

  // Copy a selected content-addressed WAV into managed originals without rewriting the user's catalog.
  const storeSpeechReference = async (payload: unknown): Promise<MediaResult> => {
    if (!isPlainObject(payload)) return { ok: false, error: 'Invalid speech reference' };
    const registration = asAssetRegistration(payload);
    const original =
      payload['original'] instanceof Uint8Array
        ? payload['original']
        : payload['original'] instanceof ArrayBuffer
          ? new Uint8Array(payload['original'])
          : undefined;
    if (
      registration === undefined ||
      registration.internal === true ||
      registration.kind !== 'audio' ||
      registration.displayName.length === 0 ||
      /[/\\\p{C}]/u.test(registration.displayName) ||
      registration.descriptor === undefined ||
      typeof registration.descriptor['mimeType'] !== 'string' ||
      !/^audio\/(?:wav|x-wav|wave)$/iu.test(registration.descriptor['mimeType']) ||
      (registration.descriptor['durationUs'] !== undefined &&
        (!Number.isSafeInteger(registration.descriptor['durationUs']) ||
          Number(registration.descriptor['durationUs']) < 1)) ||
      registration.id !== `joylib-${registration.sha256}` ||
      registration.bytes < 44 ||
      registration.bytes > 32 * 1024 * 1024 ||
      original === undefined ||
      original.byteLength !== registration.bytes ||
      Buffer.from(original.subarray(0, 4)).toString('ascii') !== 'RIFF' ||
      Buffer.from(original.subarray(8, 12)).toString('ascii') !== 'WAVE' ||
      createHash('sha256').update(original).digest('hex') !== registration.sha256
    )
      return { ok: false, error: 'Invalid or changed speech reference' };
    const existing = deps.assets.get(registration.id);
    if (
      existing !== undefined &&
      (existing.internal === true ||
        existing.kind !== 'audio' ||
        existing.sha256 !== registration.sha256 ||
        existing.bytes !== registration.bytes)
    )
      return { ok: false, error: 'Speech reference registration conflicts with existing media' };
    const descriptor = registration.descriptor!;
    const safeRegistration: LocalAssetRegistration = {
      ...registration,
      descriptor: {
        mimeType: descriptor['mimeType'],
        ...(descriptor['durationUs'] === undefined ? {} : { durationUs: descriptor['durationUs'] }),
      },
    };
    // The writer verifies the shared checksum blob before one atomic registration statement.
    // A failed staging step never leaves a newly registered asset behind.
    if (deps.originals.storeRegisteredOriginal === undefined)
      return { ok: false, error: 'Speech reference import is unavailable' };
    const saved = await deps.originals.storeRegisteredOriginal(safeRegistration, original);
    if (!saved.ok) return { ok: false, error: saved.error };
    return { ok: true, data: { id: registration.id } };
  };

  // Portable project originals are private to the imported project. This path deliberately
  // bypasses AssetLibraryPort: the shared library is a separate user action and checksum index.
  const beginProjectImportAsset = async (payload: unknown): Promise<MediaResult> => {
    if (!isPlainObject(payload)) return { ok: false, error: 'Invalid project import asset' };
    if (payload['action'] === 'probe-committed') {
      const assetId = asId(payload['assetId']);
      const sha256 =
        typeof payload['sha256'] === 'string' && SHA256_PATTERN.test(payload['sha256'])
          ? payload['sha256']
          : undefined;
      const bytes =
        typeof payload['bytes'] === 'number' &&
        Number.isSafeInteger(payload['bytes']) &&
        payload['bytes'] >= 1 &&
        payload['bytes'] <= MAX_LOCAL_ORIGINAL_BYTES
          ? payload['bytes']
          : undefined;
      if (assetId === undefined || sha256 === undefined || bytes === undefined) {
        return { ok: false, error: 'Invalid project import asset' };
      }
      if (isAssetPendingProjectImportRollback(assetId)) {
        return { ok: true, data: { available: false } };
      }
      const existing = deps.assets.get(assetId);
      if (
        existing === undefined ||
        existing.sha256 !== sha256 ||
        existing.bytes !== bytes ||
        existing.storedPath === undefined
      ) {
        return { ok: true, data: { available: false } };
      }
      if (deps.originals.verifyStoredOriginal !== undefined) {
        const available = await deps.originals.verifyStoredOriginal(existing);
        return { ok: true, data: { available } };
      }
      try {
        const parentDir = dirname(existing.storedPath);
        const dirInfo = await lstat(parentDir);
        const info = await lstat(existing.storedPath);
        if (
          !dirInfo.isDirectory() ||
          dirInfo.isSymbolicLink() ||
          !info.isFile() ||
          info.isSymbolicLink() ||
          info.size !== bytes ||
          (await realpath(existing.storedPath)) !==
            join(await realpath(parentDir), `${existing.sha256}.bin`)
        ) {
          return { ok: true, data: { available: false } };
        }
        const hash = createHash('sha256');
        for await (const piece of createReadStream(existing.storedPath)) {
          hash.update(piece);
        }
        return { ok: true, data: { available: hash.digest('hex') === sha256 } };
      } catch {
        return { ok: true, data: { available: false } };
      }
    }
    const importId = asProjectHeadOpaque(payload['importId'], 128);
    const registration = asAssetRegistration({ ...payload, internal: true });
    if (importId === undefined || registration === undefined || registration.bytes < 1)
      return { ok: false, error: 'Invalid project import asset' };
    return queueProjectImport(importId, async () => {
      if (
        closedProjectImports.has(importId) ||
        abortingProjectImports.has(importId) ||
        unsettledCommittedProjectImports.has(importId) ||
        settledAttachedProjectImports.has(importId) ||
        committedProjectImports.has(importId)
      )
        return { ok: false, error: 'Project import is already closed' };
      let assets = projectImportAssets.get(importId);
      if (assets === undefined) {
        if (projectImportAssets.size >= 8)
          return { ok: false, error: 'Too many project imports are active' };
        assets = new Map();
        projectImportAssets.set(importId, assets);
      }
      if (assets.has(registration.id) || deps.assets.get(registration.id) !== undefined)
        return { ok: false, error: 'Project import asset ID is already in use' };
      try {
        if (deps.assets.register(registration).kind === 'conflict') {
          if (assets.size === 0) projectImportAssets.delete(importId);
          return { ok: false, error: 'Project import asset could not be registered' };
        }
      } catch {
        if (assets.size === 0) projectImportAssets.delete(importId);
        return { ok: false, error: 'Project import asset could not be registered' };
      }
      // Reserve ownership before the first await so abort/shutdown can always find this row.
      const stagedAsset: ProjectImportAssetState = { finished: false, committed: false };
      assets.set(registration.id, stagedAsset);
      let started: StoreOriginalResult;
      try {
        started = await deps.originals.beginOriginalUpload(registration.id, registration.bytes);
      } catch {
        assets.delete(registration.id);
        deps.assets.remove?.(registration.id);
        if (assets.size === 0) projectImportAssets.delete(importId);
        return { ok: false, error: 'Project import media could not be staged' };
      }
      if (!started.ok) {
        assets.delete(registration.id);
        deps.assets.remove?.(registration.id);
        if (assets.size === 0) projectImportAssets.delete(importId);
        return { ok: false, error: started.error };
      }
      return { ok: true, data: { assetId: registration.id } };
    });
  };

  const appendProjectImportAsset = async (payload: unknown): Promise<MediaResult> => {
    if (!isPlainObject(payload)) return { ok: false, error: 'Invalid project import asset' };
    const importId = asProjectHeadOpaque(payload['importId'], 128);
    const chunk = asOriginalChunk(payload);
    if (importId === undefined || chunk === undefined)
      return { ok: false, error: 'Invalid project import asset' };
    return queueProjectImport(importId, async () => {
      if (abortingProjectImports.has(importId))
        return { ok: false, error: 'Project import asset is not active' };
      const asset = projectImportAssets.get(importId)?.get(chunk.assetId);
      if (asset === undefined || asset.finished)
        return { ok: false, error: 'Project import asset is not active' };
      const result = await deps.originals.appendOriginalChunk(
        chunk.assetId,
        chunk.offset,
        chunk.bytes,
      );
      return result.ok
        ? { ok: true, data: { assetId: chunk.assetId } }
        : { ok: false, error: result.error };
    });
  };

  const finishProjectImportAsset = async (payload: unknown): Promise<MediaResult> => {
    if (!isPlainObject(payload)) return { ok: false, error: 'Invalid project import asset' };
    const importId = asProjectHeadOpaque(payload['importId'], 128);
    const request = asAssetRequest(payload);
    if (importId === undefined || request === undefined)
      return { ok: false, error: 'Invalid project import asset' };
    return queueProjectImport(importId, async () => {
      if (abortingProjectImports.has(importId))
        return { ok: false, error: 'Project import asset is not active' };
      const asset = projectImportAssets.get(importId)?.get(request.assetId);
      if (asset === undefined || asset.finished)
        return { ok: false, error: 'Project import asset is not active' };
      const result =
        deps.originals.stageProjectOriginalUpload !== undefined
          ? await deps.originals.stageProjectOriginalUpload(request.assetId, request.assetId)
          : await deps.originals.finishOriginalUpload(request.assetId, request.assetId);
      if (!result.ok) return { ok: false, error: result.error };
      asset.finished = true;
      return { ok: true, data: { assetId: request.assetId } };
    });
  };

  const cleanupProjectImportAssets = async (
    assets: Map<string, ProjectImportAssetState>,
  ): Promise<boolean> => {
    let cleanupFailed = false;
    for (const [assetId] of [...assets.entries()].reverse()) {
      try {
        await deps.originals.abortOriginalUpload(assetId);
      } catch {
        cleanupFailed = true;
        continue;
      }
      try {
        await deps.originals.rollbackCommittedOriginalUpload?.(assetId, {
          retireAssetRegistration: true,
        });
      } catch {
        cleanupFailed = true;
        continue;
      }
      try {
        deps.assets.remove?.(assetId);
        assets.delete(assetId);
      } catch {
        cleanupFailed = true;
      }
    }
    return !cleanupFailed;
  };

  const finishProjectImport = async (payload: unknown): Promise<MediaResult> => {
    if (!isPlainObject(payload)) return { ok: false, error: 'Invalid project import' };
    const importId = asProjectHeadOpaque(payload['importId'], 128);
    if (importId === undefined) return { ok: false, error: 'Invalid project import' };
    const settleAttached = payload['settleAttached'] === true;
    return queueProjectImport(importId, async () => {
      if (abortingProjectImports.has(importId)) {
        return {
          ok: false,
          error: settleAttached ? 'Project import is aborting' : 'Project import is already closed',
        };
      }
      if (settleAttached) {
        const unsettledAssets = unsettledCommittedProjectImports.get(importId);
        if (unsettledAssets !== undefined) {
          unsettledCommittedProjectImports.delete(importId);
          recordCommittedProjectImport(importId, [...unsettledAssets.keys()], true);
          return { ok: true, data: { committed: true, settled: true } };
        }
        if (settledAttachedProjectImports.has(importId)) {
          return { ok: true, data: { committed: true, settled: true } };
        }
        if (!projectImportAssets.has(importId)) {
          return { ok: false, error: 'Project import is not awaiting attachment settlement' };
        }
      } else if (
        unsettledCommittedProjectImports.has(importId) ||
        settledAttachedProjectImports.has(importId) ||
        committedProjectImports.has(importId) ||
        closedProjectImports.has(importId)
      ) {
        return { ok: false, error: 'Project import is already closed' };
      }
      const assets = projectImportAssets.get(importId);
      if (assets === undefined) {
        closeProjectImport(importId, 'committed');
        return { ok: true, data: { committed: true } };
      }
      if ([...assets.values()].some((asset) => !asset.finished))
        return { ok: false, error: 'Project import has unfinished media' };
      const committedAssetIds: string[] = [];
      for (const [assetId, entry] of assets.entries()) {
        let committed: StoreOriginalResult | void;
        let commitError: string | undefined;
        try {
          committed = await deps.originals.commitOriginalUpload(assetId);
          if (committed !== undefined && !committed.ok) {
            commitError = committed.error;
          }
        } catch {
          commitError = 'Original could not be stored';
        }
        if (commitError !== undefined) {
          abortingProjectImports.add(importId);
          const cleanedUp = await cleanupProjectImportAssets(assets);
          if (cleanedUp) {
            projectImportAssets.delete(importId);
            closeProjectImport(importId, 'aborted');
            return { ok: false, error: commitError };
          }
          return {
            ok: false,
            error: `${commitError}; project import media cleanup is incomplete`,
          };
        }
        entry.committed = true;
        committedAssetIds.push(assetId);
      }
      projectImportAssets.delete(importId);
      if (settleAttached) {
        recordCommittedProjectImport(importId, committedAssetIds, true);
        closeProjectImport(importId, 'committed');
        return { ok: true, data: { committed: true, settled: true } };
      }
      unsettledCommittedProjectImports.set(importId, assets);
      recordCommittedProjectImport(importId, committedAssetIds, false);
      closeProjectImport(importId, 'committed');
      return { ok: true, data: { committed: true } };
    });
  };

  const abortProjectImport = async (payload: unknown): Promise<MediaResult> => {
    if (!isPlainObject(payload)) return { ok: false, error: 'Invalid project import' };
    const importId = asProjectHeadOpaque(payload['importId'], 128);
    if (importId === undefined) return { ok: false, error: 'Invalid project import' };
    const rollbackCommitted = payload['rollbackCommitted'] === true;
    return queueProjectImport(importId, async () => {
      if (
        (rollbackCommitted || abortingProjectImports.has(importId)) &&
        (unsettledCommittedProjectImports.has(importId) || committedProjectImports.has(importId))
      ) {
        const unsettledAssets = unsettledCommittedProjectImports.get(importId);
        const assetIdsToRollback =
          committedProjectImports.get(importId) ??
          (unsettledAssets === undefined ? [] : [...unsettledAssets.keys()]);
        abortingProjectImports.add(importId);
        unsettledCommittedProjectImports.delete(importId);
        settledAttachedProjectImports.delete(importId);
        closedProjectImports.delete(importId);
        const remaining: string[] = [];
        for (const assetId of [...assetIdsToRollback].reverse()) {
          rollingBackCommittedAssets.add(assetId);
          let rolledBack = false;
          try {
            await deps.originals.rollbackCommittedOriginalUpload?.(assetId, {
              retireAssetRegistration: true,
            });
            rolledBack = true;
          } catch {
            remaining.unshift(assetId);
          }
          if (!rolledBack) continue;
          try {
            deps.assets.remove?.(assetId);
            rollingBackCommittedAssets.delete(assetId);
          } catch {
            remaining.unshift(assetId);
          }
        }
        if (remaining.length > 0) {
          committedProjectImports.set(importId, remaining);
          return { ok: false, error: 'Project import media cleanup is incomplete' };
        }
        committedProjectImports.delete(importId);
        unsettledCommittedProjectImports.delete(importId);
        settledAttachedProjectImports.delete(importId);
        closeProjectImport(importId, 'aborted');
        evictSettledCommittedProjectImports();
        return { ok: true, data: { aborted: true } };
      }
      if (
        unsettledCommittedProjectImports.has(importId) ||
        settledAttachedProjectImports.has(importId) ||
        closedProjectImports.has(importId)
      )
        return { ok: true, data: { aborted: true } };
      const assets = projectImportAssets.get(importId);
      if (assets === undefined) {
        closeProjectImport(importId, 'aborted');
        return { ok: true, data: { aborted: true } };
      }
      abortingProjectImports.add(importId);
      const cleanedUp = await cleanupProjectImportAssets(assets);
      if (!cleanedUp) return { ok: false, error: 'Project import media cleanup is incomplete' };
      projectImportAssets.delete(importId);
      closeProjectImport(importId, 'aborted');
      return { ok: true, data: { aborted: true } };
    });
  };

  const storeOriginal = async (payload: unknown): Promise<MediaResult> => {
    const upload = asOriginalUpload(payload);
    if (upload === undefined) return { ok: false, error: 'Invalid media request' };
    const attempt = beginInternalUpload(upload.assetId);
    const result = await deps.originals.storeOriginal(upload.assetId, upload.bytes);
    if (!result.ok) {
      abandonInternalUpload(upload.assetId, attempt);
      return { ok: false, error: result.error };
    }
    if (attempt !== undefined && NATIVE_EXPORT_CACHE_ID.test(upload.assetId)) {
      stagedExportCaches.add(upload.assetId);
      abandonInternalUpload(upload.assetId, attempt);
      return { ok: true, data: { assetId: upload.assetId } };
    }
    if (deps.library !== undefined) {
      const libraryResult = await addUploadedAssetToLibrary(upload.assetId, attempt);
      if (!libraryResult.ok) abandonInternalUpload(upload.assetId, attempt);
      if (!libraryResult.ok && attempt === undefined)
        return { ok: false, error: libraryResult.error };
    } else abandonInternalUpload(upload.assetId, attempt);
    return { ok: true, data: { assetId: upload.assetId } };
  };

  const appendOriginalChunk = async (payload: unknown): Promise<MediaResult> => {
    const chunk = asOriginalChunk(payload);
    if (chunk === undefined) return { ok: false, error: 'Invalid media request' };
    const result = await deps.originals.appendOriginalChunk(
      chunk.assetId,
      chunk.offset,
      chunk.bytes,
    );
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, data: { assetId: chunk.assetId } };
  };

  const finishOriginalUpload = async (payload: unknown): Promise<MediaResult> => {
    const request = asAssetRequest(payload);
    if (request === undefined) return { ok: false, error: 'Invalid media request' };
    const attempt = beginInternalUpload(request.assetId);
    const result = await deps.originals.finishOriginalUpload(request.assetId);
    if (!result.ok) {
      abandonInternalUpload(request.assetId, attempt);
      return { ok: false, error: result.error };
    }
    try {
      if (attempt !== undefined && NATIVE_EXPORT_CACHE_ID.test(request.assetId)) {
        stagedExportCaches.add(request.assetId);
        abandonInternalUpload(request.assetId, attempt);
        return { ok: true, data: { assetId: request.assetId } };
      }
      if (deps.library !== undefined) {
        const libraryResult = await addUploadedAssetToLibrary(request.assetId, attempt);
        if (!libraryResult.ok) abandonInternalUpload(request.assetId, attempt);
        if (!libraryResult.ok && attempt === undefined)
          return { ok: false, error: libraryResult.error };
      } else abandonInternalUpload(request.assetId, attempt);
      return { ok: true, data: { assetId: request.assetId } };
    } finally {
      await deps.originals.commitOriginalUpload(request.assetId);
    }
  };

  const abortOriginalUpload = async (payload: unknown): Promise<MediaResult> => {
    const request = asAssetRequest(payload);
    if (request === undefined) return { ok: false, error: 'Invalid media request' };
    await deps.originals.abortOriginalUpload(request.assetId);
    return { ok: true, data: { assetId: request.assetId } };
  };

  const importDroppedMedia = async (payload: unknown): Promise<MediaResult> => {
    if (deps.droppedMediaImports === undefined) return notAvailable();
    if (typeof payload !== 'object' || payload === null) {
      return { ok: false, error: 'Invalid dropped media ticket' };
    }
    const candidate = payload as Record<string, unknown>;
    const ticketId = asId(candidate['ticketId']);
    if (ticketId === undefined) return { ok: false, error: 'Invalid dropped media ticket' };
    return deps.droppedMediaImports.importTicket(ticketId, candidate['descriptor']);
  };

  const importFolderDroppedMedia = async (payload: unknown): Promise<MediaResult> => {
    if (deps.droppedMediaImports === undefined || deps.folderProjects?.restoreStream === undefined)
      return notAvailable();
    if (isPlainObject(payload) && payload.action === 'discard-stock') {
      const projectId = asProjectHeadProjectId(payload.projectId);
      if (
        !projectId ||
        payload.version !== 1 ||
        !hasExactKeys(payload, ['version', 'action', 'assetId', 'projectId']) ||
        typeof payload.assetId !== 'string' ||
        !/^folder-import-570caa11[a-f0-9]{24}$/u.test(payload.assetId) ||
        !deps.folderProjects.discardStock
      )
        return { ok: false, error: 'Invalid stock reservation' };
      const clean = await deps.folderProjects
        .discardStock(projectId, payload.assetId)
        .catch(() => false);
      return {
        ok: true,
        data: clean ? { kind: 'discarded' } : { kind: 'unavailable', cleanupWarning: true },
      };
    }
    if (
      isPlainObject(payload) &&
      (payload.action === 'prepare-library' || payload.action === 'prepare-stock')
    ) {
      if (
        !hasExactKeys(payload, ['version', 'action', 'witness', 'assetId', 'projectId']) ||
        payload.version !== 1 ||
        typeof payload.witness !== 'string' ||
        typeof payload.assetId !== 'string' ||
        !/^joylib-[a-f0-9]{64}$/u.test(payload.assetId)
      )
        return { ok: false, error: 'Invalid library import request' };
      const projectId = asProjectHeadProjectId(payload.projectId);
      if (projectId === undefined) return { ok: false, error: 'Invalid folder project' };
      const binding = deps.assetLibraryWitnesses?.resolve(payload.witness);
      if (binding === undefined) return { ok: false, error: ASSET_LIBRARY_ROOT_CHANGED };
      if (deps.droppedMediaImports.prepareLibraryFolderSource === undefined) return notAvailable();
      try {
        return {
          ok: true,
          data: await deps.droppedMediaImports.prepareLibraryFolderSource(
            binding,
            payload.assetId,
            projectId,
            ...(payload.action === 'prepare-stock' ? ([true] as const) : []),
          ),
        };
      } catch {
        return { ok: false, error: 'The library original is unavailable or changed.' };
      }
    }
    if (
      !isPlainObject(payload) ||
      !hasExactKeys(payload, [
        'version',
        'projectId',
        'expectedRevision',
        'ticketId',
        'descriptor',
      ]) ||
      payload.version !== 1
    )
      return { ok: false, error: 'Invalid folder dropped import request' };
    const projectId = asProjectHeadProjectId(payload.projectId),
      revision = asProjectHeadOpaque(payload.expectedRevision, 256),
      ticketId = asId(payload.ticketId);
    if (projectId === undefined || revision === undefined || ticketId === undefined)
      return { ok: false, error: 'Invalid folder dropped import request' };
    const port = deps.folderProjects;
    return deps.droppedMediaImports.importTicket(ticketId, payload.descriptor, {
      projectId,
      expectedRevision: revision,
      request: (request) => port.restoreStream!(projectId, request, 'import'),
    });
  };

  const cancelDroppedMediaImport = async (payload: unknown): Promise<MediaResult> => {
    if (deps.droppedMediaImports === undefined) return notAvailable();
    if (typeof payload !== 'object' || payload === null) {
      return { ok: false, error: 'Invalid dropped media ticket' };
    }
    const ticketId = asId((payload as Record<string, unknown>)['ticketId']);
    if (ticketId === undefined) return { ok: false, error: 'Invalid dropped media ticket' };
    const result = await deps.droppedMediaImports.cancel(ticketId);
    return result.ok
      ? { ok: true, data: { cancelled: true } }
      : { ok: false, error: 'Import is not running' };
  };

  const revokeDroppedMediaTickets = (payload: unknown): MediaResult => {
    if (deps.droppedMediaImports === undefined) return notAvailable();
    if (typeof payload !== 'object' || payload === null) {
      return { ok: false, error: 'Invalid dropped media ticket batch' };
    }
    const ticketIds = (payload as Record<string, unknown>)['ticketIds'];
    if (
      !Array.isArray(ticketIds) ||
      ticketIds.length > 512 ||
      !ticketIds.every((ticketId) => typeof ticketId === 'string' && ID_PATTERN.test(ticketId))
    ) {
      return { ok: false, error: 'Invalid dropped media ticket batch' };
    }
    deps.droppedMediaImports.revokeTickets(ticketIds);
    return { ok: true, data: { revoked: true } };
  };

  const duplicateFolderProject = async (payload: unknown): Promise<MediaResult> => {
    if (deps.folderProjects?.duplicate === undefined) return notAvailable();
    const request = parseFolderDuplicateRequest(payload);
    if (!request) return { ok: false, error: 'Invalid project duplicate request' };
    try {
      const value = parseFolderDuplicateOutcome(
        await deps.folderProjects.duplicate(request),
        request,
      );
      if (value) return { ok: true, data: { version: 1, ...value } };
    } catch {
      /* lost reply is indeterminate */
    }
    return {
      ok: true,
      data: {
        version: 1,
        kind: 'pending',
        projectId: request.projectId,
        requestKey: request.requestKey,
        bundleSha256: request.bundleSha256,
        code: 'DUPLICATE_UNCONFIRMED',
      },
    };
  };

  const pickProjectDirectory = async (payload: unknown): Promise<MediaResult> => {
    if (deps.pickProjectDirectory === undefined) return notAvailable();
    if (
      !isPlainObject(payload) ||
      !hasExactKeys(payload, ['kind']) ||
      (payload.kind !== 'open' && payload.kind !== 'location')
    )
      return { ok: false, error: 'Invalid project directory picker request' };
    return { ok: true, data: await deps.pickProjectDirectory(payload.kind) };
  };

  const createFolderProject = async (payload: unknown): Promise<MediaResult> => {
    if (deps.folderProjects === undefined) return notAvailable();
    if (
      !isPlainObject(payload) ||
      !hasExactKeys(payload, [
        'version',
        'title',
        'request',
        ...(Object.hasOwn(payload, 'locationToken') ? ['locationToken'] : []),
      ]) ||
      (Object.hasOwn(payload, 'locationToken') &&
        (typeof payload.locationToken !== 'string' ||
          !/^[a-f0-9-]{36}$/u.test(payload.locationToken))) ||
      payload['version'] !== 1 ||
      typeof payload['title'] !== 'string' ||
      payload['title'].trim() !== payload['title'] ||
      payload['title'].length === 0 ||
      payload['title'].length > 255 ||
      [...payload['title']].some((character) => character.charCodeAt(0) < 32) ||
      !isPlainObject(payload['request']) ||
      !hasExactKeys(payload['request'], [
        'version',
        'projectId',
        'requestKey',
        'expectedRevision',
        'policyDigest',
        'operationDigest',
        'bundle',
      ])
    )
      return { ok: false, error: 'Invalid project folder request' };
    const request = asProjectHeadWrite(payload['request']);
    if (
      request === undefined ||
      request.expectedRevision !== null ||
      !isPlainObject(request.bundle.timeline) ||
      request.bundle.timeline.id !== request.projectId ||
      !isPlainObject(request.bundle.visual) ||
      request.bundle.visual.id !== request.projectId ||
      request.bundle.visual.title !== payload['title'] ||
      !isPlainObject(request.bundle.lookInstances) ||
      request.bundle.lookInstances.id !== request.projectId
    )
      return { ok: false, error: 'Invalid project folder request' };
    const { version: _version, ...commit } = request;
    try {
      const value =
        typeof payload.locationToken === 'string'
          ? await deps.folderProjects.create(payload['title'], commit, payload.locationToken)
          : await deps.folderProjects.create(payload['title'], commit);
      if (!isPlainObject(value)) throw new Error('Invalid response');
      if (value.kind === 'location-unavailable')
        return { ok: true, data: { version: 1, kind: 'location-unavailable' } };
      if (
        value['kind'] === 'created' &&
        value['projectId'] === request.projectId &&
        asProjectHeadOpaque(value['revision'], 256) !== undefined &&
        typeof value['replayed'] === 'boolean'
      )
        return {
          ok: true,
          data: {
            version: 1,
            kind: 'created',
            projectId: request.projectId,
            revision: value['revision'],
            replayed: value['replayed'],
            ...(value['cleanupWarning'] === true ? { cleanupWarning: true } : {}),
          },
        };
      if (
        value['kind'] === 'error' &&
        typeof value['code'] === 'string' &&
        [
          'invalid-input',
          'exists',
          'missing',
          'wrong-project',
          'damaged',
          'busy',
          'changed',
          'unsafe-path',
          'read-only',
          'closed',
          'unsupported',
          'recovery',
          'io',
        ].includes(value['code'])
      ) {
        const info = value['recovery'];
        const recovery =
          isPlainObject(info) &&
          typeof info['path'] === 'string' &&
          info['path'].length <= 4096 &&
          info['projectId'] === request.projectId &&
          typeof info['operationId'] === 'string' &&
          /^[a-f0-9]{64}$/u.test(info['operationId']) &&
          typeof info['action'] === 'string' &&
          info['action'].length <= 512
            ? {
                path: info['path'],
                projectId: info['projectId'],
                operationId: info['operationId'],
                action: info['action'],
              }
            : undefined;
        return {
          ok: true,
          data: {
            version: 1,
            kind: 'error',
            code: value['code'],
            ...(recovery === undefined ? {} : { recovery }),
            ...(value['cleanupWarning'] === true ? { cleanupWarning: true } : {}),
          },
        };
      }
    } catch {
      /* a lost reply is indeterminate; caller retains its immutable request */
    }
    return { ok: true, data: { version: 1, kind: 'pending', projectId: request.projectId } };
  };

  const previewFolderProject = async (payload: unknown): Promise<MediaResult> => {
    if (deps.folderProjects?.preview === undefined) return notAvailable();
    if (
      !isPlainObject(payload) ||
      !hasExactKeys(
        payload,
        payload.draft === undefined
          ? ['version', 'projectId', 'assetId', 'mode']
          : ['version', 'projectId', 'assetId', 'mode', 'draft'],
      ) ||
      payload.version !== 1
    )
      return { ok: false, error: 'Invalid project preview request' };
    const projectId = asProjectHeadProjectId(payload.projectId);
    const request = parseFolderPreviewRequest({
      assetId: payload.assetId,
      mode: payload.mode,
      ...(payload.draft === undefined ? {} : { draft: payload.draft }),
    });
    if (projectId === undefined || request === undefined)
      return { ok: false, error: 'Invalid project preview request' };
    const unavailable = { ok: true, data: { kind: 'unavailable' } } as const;
    try {
      const value = await deps.folderProjects.preview(projectId, request);
      if (!isPlainObject(value)) return unavailable;
      if (value.kind === 'unbound' || value.kind === 'not-declared' || value.kind === 'unavailable')
        return { ok: true, data: { kind: value.kind } };
      if (
        typeof value.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(value.sha256) ||
        typeof value.bytes !== 'number' ||
        !Number.isSafeInteger(value.bytes) ||
        value.bytes < 1 ||
        value.bytes >
          (request.mode === 'stream' ||
          request.mode === 'probe-stream' ||
          request.mode === 'probe-recovery'
            ? MAX_FOLDER_ORIGINAL_BYTES
            : MAX_FOLDER_PREVIEW_BYTES) ||
        typeof value.mimeType !== 'string' ||
        !/^[a-z]+\/[a-z0-9.+-]+$/iu.test(value.mimeType)
      )
        return unavailable;
      const identity = { sha256: value.sha256, bytes: value.bytes, mimeType: value.mimeType };
      if (
        (request.mode === 'probe' || request.mode === 'probe-recovery') &&
        value.kind === 'missing' &&
        asProjectHeadOpaque(value.revision, 256) !== undefined
      )
        return { ok: true, data: { kind: 'missing', ...identity, revision: value.revision } };
      if (
        (request.mode === 'probe' ||
          request.mode === 'probe-stream' ||
          request.mode === 'probe-recovery') &&
        value.kind === 'available'
      )
        return { ok: true, data: { kind: 'available', ...identity } };
      if (
        request.mode === 'stream' &&
        value.kind === 'stream' &&
        typeof value.token === 'string' &&
        FOLDER_PREVIEW_TOKEN.test(value.token) &&
        identity.bytes > MAX_FOLDER_PREVIEW_BYTES
      )
        return { ok: true, data: { kind: 'stream', ...identity, token: value.token } };
      if (
        request.mode === 'read' &&
        value.kind === 'ready' &&
        value.data instanceof Uint8Array &&
        value.data.byteLength === identity.bytes
      )
        return { ok: true, data: { kind: 'ready', ...identity, data: value.data } };
      return unavailable;
    } catch {
      return unavailable;
    }
  };

  const proresPreview = async (payload: unknown): Promise<MediaResult> => {
    const invalid = { ok: false, error: 'Invalid ProRes preview request' } as const;
    const unavailable = { ok: true, data: { kind: 'unavailable' } } as const;
    if (!isPlainObject(payload) || payload.version !== 1) return invalid;
    const projectId = asProjectHeadProjectId(payload.projectId);
    if (projectId === undefined) return invalid;
    if (payload.action === 'release') {
      if (
        !hasExactKeys(payload, ['version', 'action', 'projectId', 'token']) ||
        typeof payload.token !== 'string' ||
        !FOLDER_PREVIEW_TOKEN.test(payload.token)
      )
        return invalid;
      await deps.folderProjects?.releaseProresPreview?.(projectId, payload.token);
      return { ok: true, data: { kind: 'released' } };
    }
    if (
      payload.action !== 'open' ||
      !hasExactKeys(payload, ['version', 'action', 'projectId', 'assetId', 'revision', 'sha256']) ||
      typeof payload.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(payload.sha256)
    )
      return invalid;
    const request = parseSavedOriginalRequest({
      assetId: payload.assetId,
      revision: payload.revision,
    });
    if (!request || !deps.folderProjects?.openProresPreview) return unavailable;
    const value = await deps.folderProjects
      .openProresPreview(projectId, request, payload.sha256)
      .catch(() => undefined);
    if (isPlainObject(value) && value.kind === 'unsupported')
      return { ok: true, data: { kind: 'unsupported' } };
    if (
      !isPlainObject(value) ||
      value.kind !== 'ready' ||
      typeof value.token !== 'string' ||
      !FOLDER_PREVIEW_TOKEN.test(value.token) ||
      value.sourceSha256 !== payload.sha256 ||
      typeof value.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(value.sha256) ||
      typeof value.bytes !== 'number' ||
      !Number.isSafeInteger(value.bytes) ||
      value.bytes < 1 ||
      value.bytes >= 1024 ** 3 ||
      value.mimeType !== 'video/webm'
    )
      return unavailable;
    return {
      ok: true,
      data: {
        kind: 'ready',
        token: value.token,
        sourceSha256: value.sourceSha256,
        sha256: value.sha256,
        bytes: value.bytes,
        mimeType: value.mimeType,
      },
    };
  };

  const savedFolderOriginal = async (payload: unknown): Promise<MediaResult> => {
    const invalid = { ok: false, error: 'Invalid saved original request' } as const;
    const unavailable = { ok: true, data: { kind: 'unavailable' } } as const;
    if (!isPlainObject(payload) || payload.version !== 1) return invalid;
    const projectId = asProjectHeadProjectId(payload.projectId);
    if (projectId === undefined) return invalid;
    try {
      if (payload.action === 'live') {
        if (
          !hasExactKeys(payload, ['version', 'action', 'projectId', 'token']) ||
          typeof payload.token !== 'string' ||
          !SAVED_ORIGINAL_TOKEN.test(payload.token)
        )
          return invalid;
        if (!deps.folderProjects?.checkSavedOriginalLive) return notAvailable();
        const result = await deps.folderProjects.checkSavedOriginalLive(projectId, payload.token);
        if (
          !isPlainObject(result) ||
          (result.kind !== 'current' && result.kind !== 'changed') ||
          typeof result.revision !== 'string'
        )
          return unavailable;
        return { ok: true, data: { kind: result.kind, revision: result.revision } };
      }
      if (payload.action === 'release') {
        if (
          !hasExactKeys(payload, ['version', 'action', 'projectId', 'token']) ||
          typeof payload.token !== 'string' ||
          !SAVED_ORIGINAL_TOKEN.test(payload.token)
        )
          return invalid;
        if (!deps.folderProjects?.releaseSavedOriginal) return notAvailable();
        await deps.folderProjects.releaseSavedOriginal(projectId, payload.token);
        return { ok: true, data: { kind: 'released' } };
      }
      if (
        payload.action !== 'open' ||
        !hasExactKeys(payload, ['version', 'action', 'projectId', 'revision', 'assetId'])
      )
        return invalid;
      const request = parseSavedOriginalRequest({
        assetId: payload.assetId,
        revision: payload.revision,
      });
      if (request === undefined) return invalid;
      if (!deps.folderProjects?.openSavedOriginal) return notAvailable();
      const value = await deps.folderProjects.openSavedOriginal(projectId, request);
      if (!isPlainObject(value)) return unavailable;
      if (value.kind === 'unbound' || value.kind === 'busy' || value.kind === 'unsupported-size')
        return { ok: true, data: { kind: value.kind } };
      const { token, sha256, bytes, mimeType } = value;
      if (
        value.kind !== 'opened' ||
        value.projectId !== projectId ||
        value.revision !== request.revision ||
        value.assetId !== request.assetId ||
        typeof token !== 'string' ||
        !SAVED_ORIGINAL_TOKEN.test(token) ||
        typeof sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(sha256) ||
        typeof bytes !== 'number' ||
        !Number.isSafeInteger(bytes) ||
        bytes < 1 ||
        bytes > MAX_FOLDER_ORIGINAL_BYTES ||
        typeof mimeType !== 'string' ||
        mimeType.length > 255 ||
        !/^[a-z]+\/[a-z0-9.+-]+$/u.test(mimeType)
      )
        return unavailable;
      return {
        ok: true,
        data: { kind: 'opened', projectId, ...request, token, sha256, bytes, mimeType },
      };
    } catch {
      return unavailable;
    }
  };

  const releaseFolderProjectPreview = async (payload: unknown): Promise<MediaResult> => {
    if (deps.folderProjects?.releasePreview === undefined) return notAvailable();
    if (
      !isPlainObject(payload) ||
      !hasExactKeys(payload, ['version', 'projectId', 'token']) ||
      payload.version !== 1 ||
      typeof payload.token !== 'string' ||
      !FOLDER_PREVIEW_TOKEN.test(payload.token)
    )
      return { ok: false, error: 'Invalid preview release request' };
    const projectId = asProjectHeadProjectId(payload.projectId);
    if (projectId === undefined) return { ok: false, error: 'Invalid preview release request' };
    try {
      const value = await deps.folderProjects.releasePreview(projectId, payload.token);
      if (isPlainObject(value) && value.kind === 'released')
        return { ok: true, data: { kind: 'released' } };
    } catch {
      /* token cannot be used again; worker cleanup may need reconciliation */
    }
    return { ok: true, data: { kind: 'pending' } };
  };

  const proxyFolderProject = async (payload: unknown): Promise<MediaResult> => {
    if (deps.folderProjects?.proxy === undefined) return notAvailable();
    if (
      !isPlainObject(payload) ||
      payload.version !== 1 ||
      (payload.action !== 'start' &&
        payload.action !== 'status' &&
        payload.action !== 'cancel' &&
        payload.action !== 'release')
    )
      return { ok: false, error: 'Invalid proxy request' };
    const start = payload.action === 'start';
    if (
      !hasExactKeys(
        payload,
        start
          ? ['version', 'projectId', 'action', 'revision', 'assetId', 'maxHeight']
          : ['version', 'projectId', 'action', 'revision', 'jobId'],
      )
    )
      return { ok: false, error: 'Invalid proxy request' };
    const projectId = asProjectHeadProjectId(payload.projectId);
    const revision = asProjectHeadOpaque(payload.revision, 256);
    const asset = start
      ? parseFolderPreviewRequest({ assetId: payload.assetId, mode: 'read' })
      : undefined;
    if (
      projectId === undefined ||
      revision === undefined ||
      (start
        ? asset === undefined ||
          /[\\/]/u.test(asset.assetId) ||
          !Number.isSafeInteger(payload.maxHeight) ||
          (payload.maxHeight as number) < 2 ||
          (payload.maxHeight as number) > 2160
        : typeof payload.jobId !== 'string' || !/^[a-f0-9]{32}$/u.test(payload.jobId))
    )
      return { ok: false, error: 'Invalid proxy request' };
    const unavailable = { ok: true, data: { kind: 'unavailable' } } as const;
    try {
      const value = await deps.folderProjects.proxy(projectId, {
        action: payload.action,
        revision,
        ...(start
          ? { assetId: asset!.assetId, maxHeight: payload.maxHeight as number }
          : { jobId: payload.jobId as string }),
      });
      if (!isPlainObject(value)) return unavailable;
      if (
        value.kind === 'started' &&
        start &&
        typeof value.jobId === 'string' &&
        /^[a-f0-9]{32}$/u.test(value.jobId)
      )
        return { ok: true, data: { kind: 'started', jobId: value.jobId } };
      if (
        value.kind === 'ready' &&
        payload.action === 'status' &&
        value.data instanceof Uint8Array &&
        value.data.byteLength > 0 &&
        value.data.byteLength <= 8 * 1024 * 1024 &&
        value.mimeType === 'video/mp4' &&
        typeof value.sourceSha256 === 'string' &&
        /^[a-f0-9]{64}$/u.test(value.sourceSha256)
      )
        return {
          ok: true,
          data: {
            kind: 'ready',
            data: value.data,
            sourceSha256: value.sourceSha256,
            mimeType: value.mimeType,
          },
        };
      if (
        typeof value.kind === 'string' &&
        [
          'unavailable',
          'busy',
          'full',
          'closed',
          'running',
          'failed',
          'cancelled',
          'released',
        ].includes(value.kind)
      )
        return { ok: true, data: { kind: value.kind } };
      return unavailable;
    } catch {
      return unavailable;
    }
  };

  const readFolderProjectFont = async (payload: unknown): Promise<MediaResult> => {
    if (deps.folderProjects?.readFont === undefined) return notAvailable();
    if (
      !isPlainObject(payload) ||
      !hasExactKeys(payload, ['version', 'projectId', 'fontId']) ||
      payload.version !== 1
    )
      return { ok: false, error: 'Invalid project font request' };
    const projectId = asProjectHeadProjectId(payload.projectId);
    const fontId = asProjectHeadOpaque(payload.fontId, 1024);
    if (projectId === undefined || fontId === undefined || /[\\/:]/u.test(fontId))
      return { ok: false, error: 'Invalid project font request' };
    const unavailable = { ok: true, data: { kind: 'unavailable' } } as const;
    try {
      const value = await deps.folderProjects.readFont(projectId, fontId);
      if (
        !isPlainObject(value) ||
        value.kind !== 'ready' ||
        typeof value.sha256 !== 'string' ||
        !SHA256_PATTERN.test(value.sha256) ||
        typeof value.bytes !== 'number' ||
        !Number.isSafeInteger(value.bytes) ||
        value.bytes < 12 ||
        value.bytes > 20 * 1024 * 1024 ||
        typeof value.mimeType !== 'string' ||
        !['font/ttf', 'font/otf', 'font/woff', 'font/woff2'].includes(value.mimeType) ||
        !(value.data instanceof Uint8Array) ||
        value.data.byteLength !== value.bytes
      )
        return unavailable;
      const data = new Uint8Array(value.data);
      if (createHash('sha256').update(data).digest('hex') !== value.sha256) return unavailable;
      return {
        ok: true,
        data: {
          kind: 'ready',
          sha256: value.sha256,
          bytes: value.bytes,
          mimeType: value.mimeType,
          data,
        },
      };
    } catch {
      return unavailable;
    }
  };

  const streamFolderRecovery = async (
    payload: unknown,
    mode: boolean | 'import' | 'font' = false,
  ): Promise<MediaResult> => {
    const replacement = mode === true,
      adding = mode === 'import' || mode === 'font';
    if (deps.folderProjects?.restoreStream === undefined) return notAvailable();
    if (
      !isPlainObject(payload) ||
      !hasExactKeys(payload, ['version', 'projectId', 'request']) ||
      payload.version !== 1
    )
      return { ok: false, error: 'Invalid folder recovery request' };
    const projectId = asProjectHeadProjectId(payload.projectId);
    if (
      mode === 'import' &&
      projectId !== undefined &&
      isPlainObject(payload.request) &&
      hasExactKeys(payload.request, ['action']) &&
      payload.request.action === 'inspect'
    ) {
      try {
        const value = await deps.folderProjects.inspectImport?.(projectId);
        if (isPlainObject(value) && value.kind === 'unbound')
          return { ok: true, data: { kind: 'unbound' } };
        if (
          isPlainObject(value) &&
          value.kind === 'ready' &&
          asProjectHeadOpaque(value.revision, 256) !== undefined
        )
          return { ok: true, data: { kind: 'ready', revision: value.revision } };
      } catch {
        /* Return unavailable when inspection fails. */
      }
      return { ok: true, data: { kind: 'unavailable' } };
    }
    const request = parseFolderRecoveryRequest(payload.request);
    if (
      request?.action === 'begin-import' &&
      /^folder-import-570caa11[a-f0-9]{24}$/u.test(request.assetId)
    )
      return { ok: false, error: 'Reserved stock identity' };
    if (
      projectId === undefined ||
      request === undefined ||
      ((request.action === 'begin' ||
        request.action === 'begin-replacement' ||
        request.action === 'begin-import' ||
        request.action === 'begin-font-import') &&
        (request.action === 'begin-font-import'
          ? 'font'
          : request.action === 'begin-import'
            ? 'import'
            : request.action === 'begin-replacement') !== mode)
    )
      return { ok: false, error: 'Invalid folder recovery request' };
    const unavailable = { ok: true, data: { kind: 'unavailable' } } as const;
    try {
      const value = await deps.folderProjects.restoreStream(projectId, request, mode);
      if (!isPlainObject(value)) return unavailable;
      const warning = value.cleanupWarning === true ? { cleanupWarning: true } : {};
      if (value.kind === 'stale' || value.kind === 'unavailable')
        return { ok: true, data: { kind: value.kind, ...warning } };
      if (
        (request.action === 'begin' ||
          request.action === 'begin-replacement' ||
          request.action === 'begin-import' ||
          request.action === 'begin-font-import') &&
        value.kind === 'begun' &&
        typeof value.token === 'string' &&
        RECOVERY_TOKEN.test(value.token) &&
        value.revision === request.expectedRevision &&
        value.sha256 === request.sha256 &&
        value.bytes === request.bytes &&
        value.replacementId ===
          (request.action === 'begin-replacement' ? request.replacementId : undefined) &&
        value.assetId ===
          (request.action === 'begin-import' || request.action === 'begin-font-import'
            ? request.assetId
            : undefined)
      )
        return {
          ok: true,
          data: {
            kind: 'begun',
            token: value.token,
            revision: value.revision,
            sha256: value.sha256,
            bytes: value.bytes,
            ...(request.action === 'begin-replacement'
              ? { replacementId: request.replacementId }
              : request.action === 'begin-import' || request.action === 'begin-font-import'
                ? { assetId: request.assetId }
                : {}),
          },
        };
      if (
        request.action === 'append' &&
        value.kind === 'appended' &&
        typeof value.nextOffset === 'number' &&
        Number.isSafeInteger(value.nextOffset) &&
        value.nextOffset > request.offset &&
        value.nextOffset <= MAX_FOLDER_ORIGINAL_BYTES
      )
        return { ok: true, data: { kind: 'appended', nextOffset: value.nextOffset } };
      if (
        request.action === 'finish' &&
        adding &&
        value.kind === 'added' &&
        typeof value.assetId === 'string' &&
        /^folder-import-[a-f0-9]{32}$/u.test(value.assetId) &&
        asProjectHeadOpaque(value.revision, 256) !== undefined &&
        typeof value.sha256 === 'string' &&
        /^[a-f0-9]{64}$/u.test(value.sha256) &&
        typeof value.bytes === 'number' &&
        Number.isSafeInteger(value.bytes) &&
        value.bytes > 0 &&
        value.bytes <= MAX_FOLDER_ORIGINAL_BYTES
      )
        return {
          ok: true,
          data: {
            kind: 'added',
            assetId: value.assetId,
            revision: value.revision,
            sha256: value.sha256,
            bytes: value.bytes,
            ...warning,
          },
        };
      if (
        request.action === 'finish' &&
        !adding &&
        (replacement
          ? value.kind === 'imported' &&
            typeof value.replacementId === 'string' &&
            /^folder-replacement-[a-f0-9]{16}$/u.test(value.replacementId)
          : value.kind === 'restored') &&
        asProjectHeadOpaque(value.revision, 256) !== undefined &&
        typeof value.sha256 === 'string' &&
        /^[a-f0-9]{64}$/u.test(value.sha256) &&
        typeof value.bytes === 'number' &&
        Number.isSafeInteger(value.bytes) &&
        value.bytes > (replacement ? 0 : 16 * 1024 * 1024) &&
        value.bytes <= MAX_FOLDER_ORIGINAL_BYTES
      )
        return {
          ok: true,
          data: {
            kind: replacement ? 'imported' : 'restored',
            revision: value.revision,
            sha256: value.sha256,
            bytes: value.bytes,
            ...(replacement ? { replacementId: value.replacementId } : {}),
            ...warning,
          },
        };
      if (request.action === 'abort' && value.kind === 'discarded')
        return { ok: true, data: { kind: 'discarded' } };
      return unavailable;
    } catch {
      return unavailable;
    }
  };

  const restoreFolderProjectOriginal = async (payload: unknown): Promise<MediaResult> => {
    if (deps.folderProjects?.restoreOriginal === undefined) return notAvailable();
    if (
      !isPlainObject(payload) ||
      !hasExactKeys(payload, [
        'version',
        'projectId',
        'assetId',
        'expectedRevision',
        'dataBase64',
      ]) ||
      payload.version !== 1
    )
      return { ok: false, error: 'Invalid folder restore request' };
    const projectId = asProjectHeadProjectId(payload.projectId);
    const request = parseFolderRestoreRequest({
      assetId: payload.assetId,
      expectedRevision: payload.expectedRevision,
      dataBase64: payload.dataBase64,
    });
    if (projectId === undefined || request === undefined)
      return { ok: false, error: 'Invalid folder restore request' };
    try {
      const value = await deps.folderProjects.restoreOriginal(projectId, request);
      if (
        isPlainObject(value) &&
        value.kind === 'restored' &&
        value.revision === request.expectedRevision
      )
        return { ok: true, data: { kind: 'restored', revision: value.revision } };
      if (isPlainObject(value) && value.kind === 'stale')
        return { ok: true, data: { kind: 'stale' } };
    } catch {
      /* failure to receive a verified receipt is not proof of rollback */
    }
    return { ok: true, data: { kind: 'unavailable' } };
  };

  const importFolderProjectReplacement = async (payload: unknown): Promise<MediaResult> => {
    if (deps.folderProjects?.importReplacement === undefined) return notAvailable();
    if (
      !isPlainObject(payload) ||
      !hasExactKeys(payload, [
        'version',
        'projectId',
        'assetId',
        'expectedRevision',
        'replacementId',
        'sha256',
        'bytes',
        'mimeType',
        'dataBase64',
      ]) ||
      payload.version !== 1
    )
      return { ok: false, error: 'Invalid folder replacement request' };
    const projectId = asProjectHeadProjectId(payload.projectId);
    const request = parseFolderReplacementRequest({
      assetId: payload.assetId,
      expectedRevision: payload.expectedRevision,
      replacementId: payload.replacementId,
      sha256: payload.sha256,
      bytes: payload.bytes,
      mimeType: payload.mimeType,
      dataBase64: payload.dataBase64,
    });
    if (projectId === undefined || request === undefined)
      return { ok: false, error: 'Invalid folder replacement request' };
    try {
      const value = await deps.folderProjects.importReplacement(projectId, request);
      if (
        isPlainObject(value) &&
        value.kind === 'imported' &&
        value.revision === request.expectedRevision &&
        value.replacementId === request.replacementId &&
        value.sha256 === request.sha256 &&
        value.bytes === request.bytes
      )
        return {
          ok: true,
          data: {
            kind: 'imported',
            revision: value.revision,
            replacementId: value.replacementId,
            sha256: value.sha256,
            bytes: value.bytes,
          },
        };
      if (isPlainObject(value) && value.kind === 'stale')
        return { ok: true, data: { kind: 'stale' } };
    } catch {
      /* an uncertain receipt cannot authorize a document change */
    }
    return { ok: true, data: { kind: 'unavailable' } };
  };

  const closeFolderProject = async (payload: unknown): Promise<MediaResult> => {
    if (deps.folderProjects === undefined) return notAvailable();
    if (!isPlainObject(payload) || !hasExactKeys(payload, ['version', 'projectId']))
      return { ok: false, error: 'Invalid project folder request' };
    const request = asProjectHeadRead(payload);
    if (request === undefined) return { ok: false, error: 'Invalid project folder request' };
    try {
      deps.droppedMediaImports?.cancelFolderImports?.(request.projectId);
      const value = await deps.folderProjects.close(request.projectId);
      if (isPlainObject(value) && value['kind'] === 'closed')
        return { ok: true, data: { version: 1, kind: 'closed', projectId: request.projectId } };
    } catch {
      /* preserve an indeterminate close as a pending outcome */
    }
    return { ok: true, data: { version: 1, kind: 'pending', projectId: request.projectId } };
  };

  const asyncProjectDocuments: AsyncProjectDocumentPort = deps.asyncProjectDocuments ?? {
    get: async (projectId, revisionId) => deps.projectDocuments.get(projectId, revisionId),
    put: async (write) => deps.projectDocuments.put(write),
  };
  const asyncProjectHeads: AsyncProjectHeadPort | undefined =
    deps.asyncProjectHeads ??
    (deps.projectHeads === undefined
      ? undefined
      : (new Proxy(deps.projectHeads, {
          get(target, key) {
            const value: unknown = Reflect.get(target, key);
            if (key === 'commitWithUndo' && typeof value === 'function')
              return (request: ProjectHeadCommitRequest) =>
                Promise.resolve(value.call(target, request));
            return typeof value === 'function'
              ? (...args: unknown[]) => Promise.resolve(value.apply(target, args))
              : value;
          },
        }) as unknown as AsyncProjectHeadPort));
  const getDocument = async (payload: unknown): Promise<MediaResult> => {
    const request = asDocumentRead(payload);
    if (request === undefined) return { ok: false, error: 'Invalid media request' };
    const stored = await asyncProjectDocuments.get(request.projectId, request.revisionId);
    return { ok: true, data: stored ?? null };
  };

  const putDocument = async (payload: unknown): Promise<MediaResult> => {
    const write = asDocumentWrite(payload);
    if (write === undefined) return { ok: false, error: 'Invalid media request' };
    // A conflict or a missing project is an answer, not a failure: the preload only passes a
    // result's data through, so the outcome travels in `data.kind`.
    const result = await asyncProjectDocuments.put(write);
    if (result.kind === 'saved') {
      return {
        ok: true,
        data: { kind: 'saved', projectId: write.projectId, revisionId: result.revisionId },
      };
    }
    if (result.kind === 'conflict') {
      return { ok: true, data: { kind: 'conflict', revisionId: result.revisionId } };
    }
    return { ok: true, data: { kind: 'missing' } };
  };

  const getProjectHead = async (payload: unknown): Promise<MediaResult> => {
    const request = asProjectHeadRead(payload);
    if (request === undefined) return { ok: false, error: 'Invalid project head request' };
    if (asyncProjectHeads === undefined) return notAvailable();
    try {
      const head = await asyncProjectHeads.readHead(request.projectId);
      if (head === undefined) {
        return {
          ok: true,
          data: { version: 1, kind: 'missing', projectId: request.projectId },
        };
      }
      const data = { version: 1, kind: 'found', ...head } as const;
      if (Buffer.byteLength(JSON.stringify(data), 'utf8') > MAX_PROJECT_HEAD_RESPONSE_BYTES) {
        return { ok: false, error: 'Project head exceeds the supported size limit' };
      }
      return { ok: true, data };
    } catch {
      return { ok: false, error: 'Project head could not be read' };
    }
  };

  const inspectProjectHead = async (payload: unknown): Promise<MediaResult> => {
    const request = asProjectHeadRead(payload);
    if (request === undefined) return { ok: false, error: 'Invalid project head request' };
    if (asyncProjectHeads === undefined) return notAvailable();
    try {
      return {
        ok: true,
        data: { ...request, ...(await asyncProjectHeads.inspectHead(request.projectId)) },
      };
    } catch {
      return { ok: false, error: 'Project head status could not be read' };
    }
  };

  const putProjectHead = async (payload: unknown): Promise<MediaResult> => {
    const request = asProjectHeadWrite(payload);
    if (request === undefined) return { ok: false, error: 'Invalid project head request' };
    if (asyncProjectHeads === undefined) return notAvailable();
    const { version: _version, ...commitRequest } = request;
    try {
      const receipt = await asyncProjectHeads.commit(commitRequest);
      return { ok: true, data: { version: 1, kind: 'saved', receipt } };
    } catch (error) {
      if (error instanceof StaleProjectHeadError) {
        return {
          ok: true,
          data: { version: 1, kind: 'stale', currentRevision: error.currentRevision },
        };
      }
      if (error instanceof ProjectHeadRequestConflictError) {
        return { ok: true, data: { version: 1, kind: 'request-conflict' } };
      }
      if (error instanceof ProjectHeadRequestRetiredError) {
        return { ok: true, data: { version: 1, kind: 'request-conflict' } };
      }
      if (error instanceof ProjectHeadTrashedError)
        return { ok: true, data: { version: 1, kind: 'trashed' } };
      if (error instanceof InvalidProjectHeadInputError) {
        return { ok: false, error: 'Invalid project head request' };
      }
      return { ok: false, error: 'Project head could not be saved' };
    }
  };

  const inFlightApprovals = new Map<
    string,
    { fingerprint: string; admissions: Set<Int32Array>; retirements: number }
  >();
  const approvedRequestKey = (request: ProjectHeadCommitRequest) =>
    JSON.stringify([request.projectId, request.requestKey]);
  const approvedRequestFingerprint = (request: ProjectHeadCommitRequest) =>
    createHash('sha256').update(JSON.stringify(request)).digest('hex');

  const inFlightApproval = (key: string, fingerprint: string) => {
    const active = inFlightApprovals.get(key);
    if (active !== undefined) return active;
    const created = { fingerprint, admissions: new Set<Int32Array>(), retirements: 0 };
    inFlightApprovals.set(key, created);
    return created;
  };
  const cleanApproval = (key: string) => {
    const active = inFlightApprovals.get(key);
    if (active?.admissions.size === 0 && active.retirements === 0) inFlightApprovals.delete(key);
  };

  const retireApprovedProjectHead = async (payload: unknown): Promise<MediaResult> => {
    const request = asProjectHeadApprovedWrite(payload);
    if (request === undefined) return { ok: false, error: 'Invalid approved project head request' };
    if (asyncProjectHeads?.retireApproved === undefined) return notAvailable();
    const { version: _version, ...commitRequest } = request;
    const key = approvedRequestKey(commitRequest);
    const fingerprint = approvedRequestFingerprint(commitRequest);
    const inFlight = inFlightApproval(key, fingerprint);
    if (inFlight.fingerprint !== fingerprint)
      return { ok: true, data: { version: 1, kind: 'request-conflict' } };
    inFlight.retirements += 1;
    try {
      for (const admission of inFlight.admissions) stopApprovedHeadAdmission(admission);
      const result = await asyncProjectHeads.retireApproved(commitRequest);
      return result.kind === 'retired'
        ? { ok: true, data: { version: 1, kind: 'retired' } }
        : { ok: true, data: { version: 1, kind: 'saved', receipt: result.receipt } };
    } catch (error) {
      if (error instanceof ProjectHeadRequestConflictError)
        return { ok: true, data: { version: 1, kind: 'request-conflict' } };
      if (error instanceof InvalidProjectHeadInputError)
        return { ok: false, error: 'Invalid approved project head request' };
      return { ok: false, error: 'Approved project head could not be retired' };
    } finally {
      inFlight.retirements -= 1;
      cleanApproval(key);
    }
  };

  const commitApprovedProjectHead = async (payload: unknown): Promise<MediaResult> => {
    const request = asProjectHeadApprovedWrite(payload);
    if (request === undefined) return { ok: false, error: 'Invalid approved project head request' };
    if (asyncProjectHeads?.commitWithUndo === undefined) return notAvailable();
    const { version: _version, ...commitRequest } = request;
    const key = approvedRequestKey(commitRequest);
    const fingerprint = approvedRequestFingerprint(commitRequest);
    const inFlight = inFlightApproval(key, fingerprint);
    if (inFlight.fingerprint !== fingerprint || inFlight.retirements > 0)
      return { ok: true, data: { version: 1, kind: 'request-conflict' } };
    const admission = createApprovedHeadAdmission();
    inFlight.admissions.add(admission);
    try {
      const receipt = await asyncProjectHeads.commitWithUndo(commitRequest, admission);
      return { ok: true, data: { version: 1, kind: 'saved', receipt } };
    } catch (error) {
      if (error instanceof StaleProjectHeadError) {
        return {
          ok: true,
          data: { version: 1, kind: 'stale', currentRevision: error.currentRevision },
        };
      }
      if (error instanceof ProjectHeadRequestConflictError) {
        return { ok: true, data: { version: 1, kind: 'request-conflict' } };
      }
      if (error instanceof ProjectHeadRequestRetiredError) {
        return { ok: true, data: { version: 1, kind: 'request-conflict' } };
      }
      if (error instanceof ProjectHeadTrashedError)
        return { ok: true, data: { version: 1, kind: 'trashed' } };
      if (error instanceof InvalidProjectHeadInputError) {
        return { ok: false, error: 'Invalid approved project head request' };
      }
      return { ok: false, error: 'Approved project head could not be committed' };
    } finally {
      inFlight.admissions.delete(admission);
      cleanApproval(key);
    }
  };

  const readApprovedProjectHeadReceipt = async (payload: unknown): Promise<MediaResult> => {
    const request = asProjectHeadApprovedWrite(payload);
    if (request === undefined)
      return { ok: false, error: 'Invalid approved project head receipt request' };
    if (asyncProjectHeads?.readReceiptForRequest === undefined) return notAvailable();
    const { version: _version, ...commitRequest } = request;
    try {
      const result = await asyncProjectHeads.readReceiptForRequest(commitRequest);
      if (result.kind === 'found')
        return { ok: true, data: { version: 1, kind: 'found', receipt: result.receipt } };
      return { ok: true, data: { version: 1, kind: result.kind } };
    } catch (error) {
      if (error instanceof ProjectHeadRequestConflictError)
        return { ok: true, data: { version: 1, kind: 'request-conflict' } };
      if (error instanceof InvalidProjectHeadInputError)
        return { ok: false, error: 'Invalid approved project head receipt request' };
      return { ok: false, error: 'Approved project head receipt could not be read' };
    }
  };

  const purgeProjectHead = async (payload: unknown): Promise<MediaResult> => {
    const request = asProjectHeadRead(payload);
    if (request === undefined || !isPlainObject(payload)) {
      return { ok: false, error: 'Invalid project purge request' };
    }
    const expectedRevision =
      payload['expectedRevision'] === null
        ? null
        : asProjectHeadOpaque(payload['expectedRevision'], 256);
    if (expectedRevision === undefined)
      return { ok: false, error: 'Invalid project purge request' };
    const lifecycleGeneration = payload['expectedLifecycleGeneration'];
    if (
      lifecycleGeneration !== undefined &&
      (!Number.isSafeInteger(lifecycleGeneration) || (lifecycleGeneration as number) < 0)
    )
      return { ok: false, error: 'Invalid project purge request' };
    if (asyncProjectHeads === undefined) return notAvailable();
    try {
      await asyncProjectHeads.purgeHead(
        request.projectId,
        expectedRevision,
        lifecycleGeneration as number | undefined,
      );
      return { ok: true, data: { ...request, kind: 'purged' } };
    } catch (error) {
      if (error instanceof StaleProjectHeadError) {
        return {
          ok: true,
          data: { ...request, kind: 'stale', currentRevision: error.currentRevision },
        };
      }
      if (error instanceof ProjectHeadPublicationInProgressError)
        return { ok: true, data: { ...request, kind: 'publication-in-progress' } };
      if (error instanceof ProjectLifecycleConflictError)
        return { ok: true, data: { ...request, kind: 'stale-lifecycle' } };
      if (error instanceof ProjectFolderServiceError && error.code === 'folder-purge-unsupported')
        return { ok: true, data: { ...request, kind: 'folder-purge-unsupported' } };
      return { ok: false, error: 'Project head could not be purged' };
    }
  };

  const getProjectLifecycle = async (payload: unknown): Promise<MediaResult> => {
    const request = asProjectHeadRead(payload);
    if (request === undefined) return { ok: false, error: 'Invalid project lifecycle request' };
    if (asyncProjectHeads?.projectLifecycle === undefined) return notAvailable();
    try {
      const state = await asyncProjectHeads.projectLifecycle(request.projectId);
      return { ok: true, data: { version: 1, projectId: request.projectId, ...state } };
    } catch {
      return { ok: false, error: 'Project lifecycle status could not be read' };
    }
  };

  const transitionProjectLifecycle = async (payload: unknown): Promise<MediaResult> => {
    const request = asProjectLifecycleTransition(payload);
    if (request === undefined) return { ok: false, error: 'Invalid project lifecycle request' };
    if (asyncProjectHeads?.transitionProjectLifecycle === undefined) return notAvailable();
    const { version: _version, ...transition } = request;
    try {
      const receipt = await asyncProjectHeads.transitionProjectLifecycle(transition);
      return { ok: true, data: { version: 1, kind: 'saved', receipt } };
    } catch (error) {
      if (error instanceof StaleProjectHeadError)
        return {
          ok: true,
          data: { version: 1, kind: 'stale', currentRevision: error.currentRevision },
        };
      if (error instanceof ProjectLifecycleConflictError)
        return { ok: true, data: { version: 1, kind: 'stale-lifecycle' } };
      if (error instanceof ProjectHeadRequestConflictError)
        return { ok: true, data: { version: 1, kind: 'request-conflict' } };
      if (error instanceof ProjectHeadRequestRetiredError)
        return { ok: true, data: { version: 1, kind: 'request-conflict' } };
      if (error instanceof InvalidProjectHeadInputError)
        return { ok: false, error: 'Invalid project lifecycle request' };
      return { ok: false, error: 'Project lifecycle transition could not be saved' };
    }
  };

  const handlers: Record<MediaChannel, (payload: unknown) => MediaResult | Promise<MediaResult>> = {
    'desktop.asset-library.remove-entry': removeLibraryEntry,
    'desktop.media.asset.remove-internal': removeInternalAsset,
    'desktop.media.speech.transcribe': transcribeSpeech,
    'desktop.media.speech.run': runSpeech,
    'desktop.media.speech.status': speechModels,
    'desktop.media.asset.register': registerAsset,
    'desktop.media.asset.store-speech-reference': storeSpeechReference,
    'desktop.media.asset.upload-original': storeOriginal,
    'desktop.media.asset.upload-original-chunk': appendOriginalChunk,
    'desktop.media.asset.upload-original-finish': finishOriginalUpload,
    'desktop.media.asset.upload-original-abort': abortOriginalUpload,
    'desktop.media.asset.import-dropped': importDroppedMedia,
    'desktop.media.asset.cancel-dropped-import': cancelDroppedMediaImport,
    'desktop.media.asset.revoke-dropped': revokeDroppedMediaTickets,
    'desktop.media.project.import.asset.begin': beginProjectImportAsset,
    'desktop.media.project.import.asset.chunk': appendProjectImportAsset,
    'desktop.media.project.import.asset.finish': finishProjectImportAsset,
    'desktop.media.project.import.commit': finishProjectImport,
    'desktop.media.project.import.abort': abortProjectImport,
    'desktop.media.project.original.restore.begin': (payload) =>
      nativeRestore?.begin(payload) ?? notAvailable(),
    'desktop.media.project.original.restore.chunk': (payload) =>
      nativeRestore?.chunk(payload) ?? notAvailable(),
    'desktop.media.project.original.restore.finish': (payload) =>
      nativeRestore?.finish(payload) ?? notAvailable(),
    'desktop.media.project.original.restore.abort': (payload) =>
      nativeRestore?.abort(payload) ?? notAvailable(),
    'desktop.media.project.folder.create': createFolderProject,
    'desktop.media.project.folder.pick': pickProjectDirectory,
    'desktop.media.project.folder.duplicate': duplicateFolderProject,
    'desktop.media.project.folder.package-import': async (payload) =>
      deps.folderPackageImport === undefined
        ? notAvailable()
        : { ok: true, data: await deps.folderPackageImport.invoke(payload) },
    'desktop.media.project.folder.close': closeFolderProject,
    'desktop.media.project.folder.preview': previewFolderProject,
    'desktop.media.project.folder.prores-preview': proresPreview,
    [SAVED_FOLDER_ORIGINAL_CHANNEL]: savedFolderOriginal,
    'desktop.media.project.folder.preview.release': releaseFolderProjectPreview,
    'desktop.media.project.folder.proxy': proxyFolderProject,
    'desktop.media.project.folder.restore-original': restoreFolderProjectOriginal,
    'desktop.media.project.folder.recovery': streamFolderRecovery,
    'desktop.media.project.folder.replacement-stream': (payload) =>
      streamFolderRecovery(payload, true),
    'desktop.media.project.folder.import-stream': (payload) =>
      streamFolderRecovery(payload, 'import'),
    'desktop.media.project.folder.font-read': readFolderProjectFont,
    'desktop.media.project.folder.font-import': (payload) => streamFolderRecovery(payload, 'font'),
    'desktop.media.project.folder.import-dropped': importFolderDroppedMedia,
    'desktop.media.project.folder.import-replacement': importFolderProjectReplacement,
    'desktop.media.project.document.get': getDocument,
    'desktop.media.project.document.put': putDocument,
    'desktop.media.project.head.get': getProjectHead,
    'desktop.media.project.head.inspect': inspectProjectHead,
    'desktop.media.project.head.put': putProjectHead,
    'desktop.media.project.head.commit-approved': commitApprovedProjectHead,
    'desktop.media.project.head.retire-approved': retireApprovedProjectHead,
    'desktop.media.project.head.receipt': readApprovedProjectHeadReceipt,
    'desktop.media.project.head.purge': purgeProjectHead,
    'desktop.media.project.lifecycle.get': getProjectLifecycle,
    'desktop.media.project.lifecycle.transition': transitionProjectLifecycle,
    'desktop.media.preview.frame': notAvailable,
    'desktop.media.render.enqueue': (payload) => submitJob('render.export', payload),
    'desktop.media.render.save-verified': async (payload) => {
      if (!deps.chooseExportDestination || !isPlainObject(payload))
        return { ok: false, error: 'Native export save is unavailable.' };
      const { filename, sha256, cacheAssetId } = payload;
      const jobId = asJobId(payload);
      const cacheSource =
        typeof cacheAssetId === 'string' && NATIVE_EXPORT_CACHE_ID.test(cacheAssetId)
          ? deps.assets.get(cacheAssetId)
          : undefined;
      if (
        Object.keys(payload).length !== (cacheAssetId === undefined ? 3 : 4) ||
        jobId === undefined ||
        (cacheAssetId !== undefined && cacheSource === undefined) ||
        typeof filename !== 'string' ||
        filename.length > 255 ||
        filename !== basename(filename) ||
        /[<>:"/\\|?*]/u.test(filename) ||
        [...filename].some((char) => char.charCodeAt(0) < 32) ||
        !filename.toLowerCase().endsWith('.mp4') ||
        typeof sha256 !== 'string' ||
        !SHA256_PATTERN.test(sha256)
      )
        return { ok: false, error: 'Invalid verified export request.' };
      const job = deps.orchestrator.get(jobId);
      const receipt =
        job?.jobType === 'render.export' && job.status === 'done' ? job.derivative : undefined;
      if (
        !receipt ||
        receipt.mimeType !== 'video/mp4' ||
        receipt.sha256 !== sha256 ||
        !Number.isSafeInteger(receipt.bytes) ||
        receipt.bytes < 1 ||
        receipt.bytes > MAX_LOCAL_ORIGINAL_BYTES
      )
        return {
          ok: false,
          error: 'The verified render receipt is unavailable. Render the MP4 again.',
        };
      if (
        cacheSource !== undefined &&
        (cacheSource.internal !== true ||
          cacheSource.kind !== 'video' ||
          cacheSource.descriptor?.mimeType !== receipt.mimeType ||
          cacheSource.sha256 !== receipt.sha256 ||
          cacheSource.bytes !== receipt.bytes ||
          !cacheSource.storedPath)
      )
        return { ok: false, error: 'The cached MP4 does not match the verified render receipt.' };
      const source = { ...receipt, path: cacheSource?.storedPath ?? receipt.path };
      if (nativeExportSaving) return { ok: false, error: 'An export save is already open.' };
      nativeExportSaving = true;
      try {
        const path = await deps.chooseExportDestination(filename);
        if (path === undefined) return { ok: true, data: { kind: 'cancelled' } };
        await publishVerifiedMp4(source, path);
        return { ok: true, data: { kind: 'saved' } };
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof NativeExportDestinationUnverified
              ? 'The chosen location may contain an unverified MP4. Inspect the file before removing it, or use a different filename when retrying.'
              : error instanceof NativeExportDestinationUnsupported
                ? 'This location does not support safe MP4 saving. Save to a local drive and copy the verified file to this location.'
                : (error as NodeJS.ErrnoException).code === 'EEXIST'
                  ? 'The destination already exists. Choose a new filename.'
                  : 'The export could not be saved and verified at the chosen destination.',
        };
      } finally {
        nativeExportSaving = false;
      }
    },
    // The technical quality check of one file (ADR-0045 layer 1). The report comes back in job status.
    'desktop.media.qc.run': (payload) => submitJob('media.qc', payload),
    // A picture or video mask (subject, person, prompt, points or box; tracked for video). The mask comes back as a
    // derivative (a PNG matte or a VP9 WebM with alpha) that the editor imports and links to the clip.
    'desktop.media.mask.run': (payload) => {
      const jobType = isPlainObject(payload) ? payload['jobType'] : undefined;
      if (jobType !== 'mask.image' && jobType !== 'mask.video')
        return { ok: false, error: 'Invalid mask job type' };
      return submitJob(jobType, payload);
    },
    // The orchestrator does not dispatch audio.ml-denoise yet (only asset.thumbnail, render.export
    // and upscale.image), so denoise is refused rather than queued.
    'desktop.media.audio.denoise': notAvailable,
    'desktop.media.job.status': (payload) => {
      const jobId = asJobId(payload);
      if (jobId === undefined) return { ok: false, error: 'Invalid job id' };
      const job = deps.orchestrator.get(jobId);
      if (job === undefined) return { ok: false, error: 'Unknown job' };
      return { ok: true, data: publicJob(job) };
    },
    'desktop.media.job.cancel': (payload) => {
      const jobId = asJobId(payload);
      if (jobId === undefined) return { ok: false, error: 'Invalid job id' };
      return fromCancel(deps.orchestrator.requestCancel(jobId));
    },
    'desktop.media.derivative.bytes': async (payload) => {
      const jobId = asJobId(payload);
      if (jobId === undefined) return { ok: false, error: 'Invalid job id' };
      const job = deps.orchestrator.get(jobId);
      if (job?.derivative === undefined) return { ok: false, error: 'No derivative for this job' };
      if (job.jobType === 'speech.transcribe' && job.status !== 'done')
        return { ok: false, error: 'No derivative for this job' };
      let fileSize: number;
      try {
        fileSize = (await statDerivative(job.derivative.path)).size;
      } catch {
        return { ok: false, error: 'Derivative file is not available' };
      }
      if (
        fileSize > MAX_LOCAL_ORIGINAL_BYTES ||
        fileSize !== job.derivative.bytes ||
        !Number.isSafeInteger(fileSize)
      ) {
        return { ok: false, error: 'Derivative failed its checksum' };
      }
      let bytes: Uint8Array;
      try {
        bytes = await readDerivative(job.derivative.path);
      } catch {
        return { ok: false, error: 'Derivative file is not available' };
      }
      if (bytes.byteLength !== fileSize)
        return { ok: false, error: 'Derivative failed its checksum' };
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (sha256 !== job.derivative.sha256) {
        return { ok: false, error: 'Derivative failed its checksum' };
      }
      return { ok: true, data: { mimeType: job.derivative.mimeType, sha256, bytes } };
    },
    'desktop.media.derivative.transfer.begin': async (payload) => {
      pruneDerivativeTransfers();
      const jobId = asJobId(payload);
      if (jobId === undefined) return { ok: false, error: 'Invalid job id' };
      const job = deps.orchestrator.get(jobId);
      if (job?.derivative === undefined) return { ok: false, error: 'No derivative for this job' };
      if (job.jobType === 'speech.transcribe' && job.status !== 'done')
        return { ok: false, error: 'No derivative for this job' };
      if (
        !Number.isSafeInteger(job.derivative.bytes) ||
        job.derivative.bytes < 0 ||
        job.derivative.bytes > MAX_LOCAL_ORIGINAL_BYTES
      ) {
        return { ok: false, error: 'Derivative exceeds the 5 GiB transfer limit' };
      }
      let size: number;
      try {
        size = (await statDerivative(job.derivative.path)).size;
      } catch {
        return { ok: false, error: 'Derivative file is not available' };
      }
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_LOCAL_ORIGINAL_BYTES) {
        return { ok: false, error: 'Derivative exceeds the 5 GiB transfer limit' };
      }
      if (size !== job.derivative.bytes) {
        return { ok: false, error: 'Derivative file size does not match its recorded size' };
      }
      if (derivativeTransfers.size >= MAX_ACTIVE_DERIVATIVE_TRANSFERS) {
        return { ok: false, error: 'Too many derivative transfers are active' };
      }
      const id = randomBytes(16).toString('hex');
      const transfer: DerivativeTransfer = {
        id,
        jobId,
        path: job.derivative.path,
        mimeType: job.derivative.mimeType,
        expectedSha256: job.derivative.sha256,
        expectedBytes: size,
        hash: createHash('sha256'),
        nextOffset: 0,
        lastActiveAt: Date.now(),
      };
      derivativeTransfers.set(id, transfer);
      return {
        ok: true,
        data: {
          transferId: id,
          mimeType: transfer.mimeType,
          sha256: transfer.expectedSha256,
          size,
          chunkBytes: DERIVATIVE_TRANSFER_CHUNK_BYTES,
        },
      };
    },
    'desktop.media.derivative.transfer.chunk': async (payload) => {
      pruneDerivativeTransfers();
      if (typeof payload !== 'object' || payload === null) {
        return { ok: false, error: 'Invalid derivative transfer request' };
      }
      const request = payload as Record<string, unknown>;
      const transferId = asId(request['transferId']);
      const offset = request['offset'];
      if (transferId === undefined || typeof offset !== 'number' || !Number.isSafeInteger(offset)) {
        return { ok: false, error: 'Invalid derivative transfer request' };
      }
      const transfer = derivativeTransfers.get(transferId);
      if (transfer === undefined) return { ok: false, error: 'Unknown derivative transfer' };
      if (transfer.activeRead !== undefined) {
        return { ok: false, error: 'A derivative transfer chunk is already being read' };
      }
      if (offset !== transfer.nextOffset || offset < 0 || offset >= transfer.expectedBytes) {
        return { ok: false, error: 'Invalid derivative transfer offset' };
      }
      const count = Math.min(
        DERIVATIVE_TRANSFER_CHUNK_BYTES,
        transfer.expectedBytes - transfer.nextOffset,
      );
      const controller = new AbortController();
      transfer.activeRead = controller;
      transfer.lastActiveAt = Date.now();
      try {
        const bytes = await readDerivativeRange(
          transfer.path,
          offset,
          offset + count - 1,
          controller.signal,
        );
        if (derivativeTransfers.get(transferId) !== transfer || controller.signal.aborted) {
          return { ok: false, error: 'Derivative transfer was cancelled' };
        }
        if (bytes.byteLength !== count) {
          derivativeTransfers.delete(transferId);
          return { ok: false, error: 'Derivative file changed during transfer' };
        }
        transfer.hash.update(bytes);
        transfer.nextOffset += bytes.byteLength;
        transfer.lastActiveAt = Date.now();
        return { ok: true, data: { offset, bytes } };
      } catch {
        if (derivativeTransfers.get(transferId) === transfer)
          derivativeTransfers.delete(transferId);
        return { ok: false, error: 'Derivative file is not available' };
      } finally {
        if (transfer.activeRead === controller) delete transfer.activeRead;
      }
    },
    'desktop.media.derivative.transfer.finish': (payload) => {
      pruneDerivativeTransfers();
      if (typeof payload !== 'object' || payload === null) {
        return { ok: false, error: 'Invalid derivative transfer request' };
      }
      const transferId = asId((payload as Record<string, unknown>)['transferId']);
      if (transferId === undefined)
        return { ok: false, error: 'Invalid derivative transfer request' };
      const transfer = derivativeTransfers.get(transferId);
      if (transfer === undefined) return { ok: false, error: 'Unknown derivative transfer' };
      if (transfer.activeRead !== undefined || transfer.nextOffset !== transfer.expectedBytes) {
        return { ok: false, error: 'Derivative transfer is incomplete' };
      }
      derivativeTransfers.delete(transferId);
      const sha256 = transfer.hash.digest('hex');
      if (sha256 !== transfer.expectedSha256) {
        return { ok: false, error: 'Derivative failed its checksum' };
      }
      return { ok: true, data: { sha256, size: transfer.expectedBytes } };
    },
    'desktop.media.derivative.transfer.cancel': (payload) => {
      pruneDerivativeTransfers();
      if (typeof payload !== 'object' || payload === null) return { ok: true };
      const transferId = asId((payload as Record<string, unknown>)['transferId']);
      if (transferId === undefined) return { ok: true };
      const transfer = derivativeTransfers.get(transferId);
      if (transfer !== undefined) {
        derivativeTransfers.delete(transferId);
        transfer.activeRead?.abort();
      }
      return { ok: true };
    },
    'desktop.media.workers.list': () => {
      const presence = deps.jobStore.presence();
      if (presence === undefined) return { ok: true, data: [] };
      return {
        ok: true,
        data: [
          {
            workerId: presence.workerId,
            capabilities: [...presence.capabilities],
            lastHelloAt: presence.lastHelloAt,
          },
        ],
      };
    },
  };
  return Object.assign(handlers, {
    async discardProjectImports() {
      nativeRestore?.discard();
      if (projectImportQueues.size > 0) {
        await Promise.allSettled([...projectImportQueues.values()]);
      }
      for (const importId of new Set([
        ...projectImportAssets.keys(),
        ...abortingProjectImports,
        ...unsettledCommittedProjectImports.keys(),
      ])) {
        const shouldRollbackCommitted =
          unsettledCommittedProjectImports.has(importId) ||
          (abortingProjectImports.has(importId) && committedProjectImports.has(importId));
        await abortProjectImport({
          importId,
          ...(shouldRollbackCommitted ? { rollbackCommitted: true } : {}),
        });
      }
    },
  });
}
