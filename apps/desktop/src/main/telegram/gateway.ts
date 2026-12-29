import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateTelegramCompositionSnapshotJson } from '@joy-media/joy-agent-engine';
import { isSafeLocalPathSyntax } from '../../file-boundary.js';
import { isAllowedEditorOrigin } from '../../origin-policy.js';
import { isElectronObjectDestroyedError } from '../trusted-window-delivery.js';
import type {
  ApprovedAcpModelRoute,
  ApprovedModelRoute,
  SaveTelegramSessionGrantInput,
  SqliteTelegramStateStore,
  TelegramEditProposalRecord,
  TelegramSessionGrantRecord,
} from '../../store/telegram-state.js';
import { isApprovedAcpModelRoute } from '../../store/telegram-state.js';
import type {
  TelegramRemoteAcpCancelRequest,
  TelegramRemoteAcpExecuteErrorCode,
  TelegramRemoteAcpExecuteRequest,
} from '../../ipc.js';
import type { ElectronSecretStore, SafeStorageLike } from '../secrets/electron-secret-store.js';
import {
  createTelegramBotClient,
  TelegramBotError,
  type TelegramBotClient,
  type TelegramHttpTransport,
  type TelegramMultipartTransport,
} from './bot-client.js';
import { screenOutboundTelegramText } from './delivery.js';
import {
  createPairingManager,
  type BeginChallengeResult,
  type ConfirmPairingResult,
  type PairingChallengeSnapshot,
} from './pairing.js';
import {
  createTelegramPoller,
  type PollerFatalStopEvent,
  type PollerUpdateDisposition,
  type TelegramPoller,
} from './poller.js';
import {
  createRecoveryCoordinator,
  reconcileInterruptedUpdates,
  reconcileJournalWithProjectStore,
  type CrashRecoveryReport,
  type InspectProjectSessionFn,
  type LiveTaskItem,
} from './recovery.js';
import {
  createTelegramRouter,
  type EditProposalDecisionResult,
  type TelegramCodingHostBridge,
  type TelegramRouter,
} from './router.js';
import type { PendingCodingApprovalRequest } from '../coding/index.js';
import {
  CHANNEL_CONTRACT_VERSION,
  isPositiveTelegramId,
  isValidBotTokenFormat,
  isValidChannelOutcome,
  isValidChannelRequest,
  JOYCODE_TELEGRAM_BOT_COMMANDS,
  stripTelegramSecrets,
  telegramSecretHandleForProfile,
  type ChannelOutcome,
  type ChannelRequest,
  type TelegramApprovalMode,
  type TelegramEditProposalPublicSummary,
  type TelegramExportPreset,
  type TelegramRoutePolicy,
  type TelegramUpdate,
  type VerifiedExportDeliverable,
  type VerifiedExportPathRef,
} from './types.js';

const DEFAULT_EDITOR_REQUEST_TIMEOUT_MS = 60_000;
const REMOTE_ACP_TICKET_TTL_MS = 90_000;
const VERIFIED_EXPORT_SCREENING_TTL_MS = 15 * 60 * 1000;
const MAX_VERIFIED_EXPORT_CACHE = 16;
const DEFAULT_FFMPEG_TIMEOUT_MS = 120_000;

export const MAX_TELEGRAM_VIDEO_BYTES = 49 * 1024 * 1024;
export const TARGET_TELEGRAM_PREVIEW_BYTES = 45 * 1024 * 1024;

export type {
  TelegramExportPreset,
  VerifiedExportDeliverable,
  VerifiedExportPathRef,
} from './types.js';

export interface RunHeadlessExportInput {
  readonly profileId: string;
  readonly catalogProjectId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly profile: TelegramExportPreset;
  /** Safe suggested filename `<slug>-<ts>.mp4` for `<joyproj-parent>/exports/<slug>-<ts>.mp4`. */
  readonly suggestedFileName: string;
  readonly signal?: AbortSignal;
}

export type RunHeadlessExportCallback = (
  input: RunHeadlessExportInput,
) => Promise<VerifiedExportDeliverable>;

export interface CompressVideoForTelegramInput {
  readonly inputPath: string;
  readonly outputPath: string;
  readonly targetBytes: number;
  readonly durationSec: number;
  readonly width: number;
  readonly height: number;
  readonly signal?: AbortSignal;
}

export type CompressVideoForTelegramFn = (
  input: CompressVideoForTelegramInput,
) => Promise<{ readonly ok: boolean; readonly reason?: string }>;

export interface DeliverVerifiedExportInput {
  readonly profileId?: string;
  readonly catalogProjectId?: string;
  readonly projectId: string;
  readonly sessionId?: string;
  readonly record: VerifiedExportDeliverable;
}

export interface DeliverVerifiedExportResult {
  readonly sent: boolean;
  readonly reason?: string;
  readonly compressed?: boolean;
}

export interface AuthorizedRemoteAcpExecution {
  readonly profileId: string;
  readonly requestId: string;
  readonly grantId: string;
  readonly bindingId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly promptText: string;
  readonly historyContextText?: string;
  readonly compositionSnapshotJson?: string;
  readonly approvedRoute: ApprovedAcpModelRoute;
  /** Re-evaluates pairing, grant, editor, pause, and local-only state immediately before dispatch/return. */
  isStillAuthorized(): boolean;
}

export type AuthorizeRemoteAcpExecutionResult =
  | { readonly ok: true; readonly execution: AuthorizedRemoteAcpExecution }
  | {
      readonly ok: false;
      readonly code: TelegramRemoteAcpExecuteErrorCode;
      readonly message: string;
    };

export interface ActiveRemoteAcpRunRef {
  readonly requestId: string;
  readonly bindingId: string;
  readonly grantId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly conversationId: string;
  readonly agentId: ApprovedAcpModelRoute['acpAgentId'];
}

/**
 * Extended Electron `safeStorage` interface including optional Linux backend inspection so
 * plaintext `basic_text` storage is explicitly rejected.
 */
export interface TelegramSafeStorageLike extends SafeStorageLike {
  getSelectedStorageBackend?: () => string;
}

export interface EditorSenderIdentity {
  readonly windowId: number;
  readonly frameId: number;
  readonly origin: string;
  readonly isMainFrame: boolean;
}

export interface RegisterEditorInput extends EditorSenderIdentity {
  /**
   * Sends a channel request to the trusted main frame. Returning `false` signals that the target
   * window/frame is no longer alive so the gateway clears its timer and resolves `NOT_REGISTERED`
   * immediately instead of hanging until timeout.
   */
  readonly sendRequest: (request: ChannelRequest) => boolean | void;
}

export type RegisterEditorResult =
  | { readonly ok: true; readonly editorGeneration: number }
  | { readonly ok: false; readonly code: 'UNTRUSTED_FRAME'; readonly message: string };

export type ConnectBotErrorCode =
  | 'ENCRYPTION_UNAVAILABLE'
  | 'LOCAL_ONLY_POLICY'
  | 'INVALID_TOKEN'
  | 'UNAUTHORIZED'
  | 'WEBHOOK_PRESENT'
  | 'BOT_MISSING_USERNAME'
  | 'BOT_ALREADY_OWNED'
  | 'NETWORK_ERROR';

export type ConnectBotResult =
  | {
      readonly ok: true;
      readonly bot: { readonly id: string; readonly username: string; readonly firstName: string };
      readonly tokenReplaced: boolean;
      readonly recovery: CrashRecoveryReport;
    }
  | {
      readonly ok: false;
      readonly code: ConnectBotErrorCode;
      readonly message: string;
    };

export interface TelegramGatewayStatus {
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly pauseReason?: 'manual' | 'local-only';
  readonly connected: boolean;
  readonly polling: boolean;
  readonly localOnly: boolean;
  readonly grantGeneration: number;
  readonly editorGeneration: number;
  readonly editorRegistered: boolean;
  readonly bot?: {
    readonly id: string;
    readonly username?: string;
    readonly firstName: string;
  };
  readonly pairing: {
    readonly confirmed: boolean;
    readonly pairingId?: string;
    readonly senderLabel?: string;
    readonly pairedAt?: string;
    readonly challenge: PairingChallengeSnapshot;
  };
  readonly activeBinding?: {
    readonly bindingId: string;
    readonly grantId: string;
    readonly alias: string;
    readonly modelLabel: string;
    readonly running: boolean;
    readonly policy: TelegramRoutePolicy;
    readonly allowAutoSafeAdditions: boolean;
    readonly approvalMode: TelegramApprovalMode;
  };
  readonly pendingProposals: readonly TelegramEditProposalPublicSummary[];
  readonly activeGrantCount: number;
  readonly lastError?: {
    readonly code: string;
    readonly message: string;
  };
}

export interface TelegramGatewayOptions {
  readonly profileId: string;
  readonly stateStore: SqliteTelegramStateStore;
  readonly secretStore: ElectronSecretStore;
  readonly safeStorage: TelegramSafeStorageLike;
  readonly transport?: TelegramHttpTransport;
  readonly multipartTransport?: TelegramMultipartTransport;
  readonly compressVideoForTelegram?: CompressVideoForTelegramFn;
  readonly runHeadlessExport?: RunHeadlessExportCallback;
  readonly listVerifiedExports?: (scope?: {
    readonly catalogProjectId?: string;
    readonly projectId?: string;
  }) => readonly VerifiedExportPathRef[];
  readonly initialLocalOnly?: boolean;
  readonly packagedOnlyOrigins?: boolean;
  readonly editorRequestTimeoutMs?: number;
  readonly nowMs?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly onStatusChange?: (status: TelegramGatewayStatus) => void;
  /** Invoked whenever an active remote ACP execution must be cancelled due to /stop, revocation, or shutdown. */
  readonly onCancelRemoteAcpRun?: (run: ActiveRemoteAcpRunRef) => void | Promise<void>;
  /** Optional read-only project-store inspector used to reconcile interrupted journal rows against catalog / `.joyproj` sessions. */
  readonly inspectProjectSession?: InspectProjectSessionFn;
  /** Optional host coding session bridge for workspace diff, owned jobs, selective undo, and mid-loop steering. */
  readonly codingHost?: TelegramCodingHostBridge;
}

export interface TelegramGateway {
  /** Starts polling ONLY if already explicitly enabled in this profile and permitted by policy. */
  startIfEnabled(): Promise<void>;
  connectBot(input: { readonly token: string }): Promise<ConnectBotResult>;
  pause(): void;
  resume(): Promise<{ readonly ok: boolean; readonly message?: string }>;
  disconnect(): Promise<void>;
  shutdown(): Promise<void>;
  setLocalOnlyPolicy(localOnly: boolean): void;
  onSystemSuspend(): void;
  onSystemResume(): Promise<void>;
  onLocalSessionSwitched(): void;
  beginPairing(): BeginChallengeResult;
  confirmPairing(input: {
    readonly challengeId: string;
    readonly confirmationCode: string;
  }): ConfirmPairingResult;
  cancelPairing(): void;
  revokePairing(): boolean;
  shareSession(input: Omit<SaveTelegramSessionGrantInput, 'profileId'>): TelegramSessionGrantRecord;
  promoteAcpGrantToExact(
    grantId: string,
    promotion: {
      readonly bindingRefId: string;
      readonly bindingRevision: number;
      readonly modelId?: string | undefined;
    },
  ): TelegramSessionGrantRecord | undefined;
  revokeSessionGrant(grantId: string): boolean;
  listSessionGrants(projectScope?: {
    readonly catalogProjectId: string;
    readonly timelineProjectId: string;
  }): readonly TelegramSessionGrantRecord[];
  registerEditor(input: RegisterEditorInput): RegisterEditorResult;
  unregisterEditor(windowId?: number): void;
  receiveEditorOutcome(sender: EditorSenderIdentity, outcome: unknown): boolean;
  /** Single-use main-process authorization for a correlated remote ACP turn. */
  authorizeRemoteAcpExecution(
    sender: EditorSenderIdentity,
    request: TelegramRemoteAcpExecuteRequest,
  ): AuthorizeRemoteAcpExecutionResult;
  /** Validates and returns the active remote ACP run reference for scoped cancellation. */
  authorizeRemoteAcpCancel(
    sender: EditorSenderIdentity,
    request: TelegramRemoteAcpCancelRequest,
  ): ActiveRemoteAcpRunRef | undefined;
  /** Marks a remote ACP execution finished and clears its active cancel entry. */
  completeRemoteAcpExecution(requestId: string): void;
  /** Reconciles interrupted or deferred journal rows against the authoritative catalog or `.joyproj` project store. */
  reconcileProjectJournal(projectScope?: {
    readonly catalogProjectId?: string;
    readonly timelineProjectId?: string;
  }): Promise<CrashRecoveryReport>;
  /** Authoritative desktop-surface Approve once / Reject for a pending Telegram edit proposal. */
  decideEditProposalFromDesktop(input: {
    readonly proposalId: string;
    readonly decision: 'approve' | 'reject';
  }): Promise<EditProposalDecisionResult>;
  /** Updates (or sends) the single live Telegram progress card for an active coding turn. */
  updateCodingProgress(input: {
    readonly bindingId: string;
    readonly messageId?: number;
    readonly text: string;
    readonly html?: string;
    readonly includeStopButton?: boolean;
  }): Promise<number | undefined>;
  /** Sends a scoped coding action approval card to the paired Telegram chat. */
  sendCodingApprovalCard(input: {
    readonly bindingId: string;
    readonly grantId: string;
    readonly request: PendingCodingApprovalRequest;
  }): Promise<boolean>;
  /** Returns the current live Telegram approval mode for an active binding. */
  getApprovalModeForBinding(bindingId: string): TelegramApprovalMode;
  /** Syncs the live coding task checklist onto the active Telegram binding. */
  updateLiveTasks(grantId: string, tasks: readonly LiveTaskItem[]): void;
  /** Clears cached Telegram checklists for grants belonging to a project whose workspace changed/cleared. */
  clearLiveTasksForProject?(projectScope: {
    readonly catalogProjectId: string;
    readonly timelineProjectId: string;
  }): number;
  /**
   * Automatically delivers a verified desktop MP4 export to the paired Telegram `/rc` chat
   * with strict fail-closed authority, path, symlink, and TOCTOU verification.
   */
  deliverVerifiedExport(input: DeliverVerifiedExportInput): Promise<DeliverVerifiedExportResult>;
  getStatus(): TelegramGatewayStatus;
  /** Deterministic offline test hook to feed a single update directly through the active router. */
  processUpdateForTesting(
    update: TelegramUpdate,
    context?: { readonly batchMaxUpdateId?: number },
  ): Promise<PollerUpdateDisposition>;
}

interface PendingEditorRequest {
  readonly requestId: string;
  readonly windowId: number;
  readonly frameId: number;
  readonly editorGeneration: number;
  readonly resolve: (outcome: ChannelOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface InFlightTurnCorrelation {
  readonly requestId: string;
  readonly windowId: number;
  readonly frameId: number;
  readonly editorGeneration: number;
  readonly grantGeneration: number;
  readonly pairingId?: string;
  readonly bindingId: string;
  readonly runId: string;
}

interface PendingPromptTicket {
  readonly requestId: string;
  readonly windowId: number;
  readonly frameId: number;
  readonly bindingId: string;
  readonly grantId: string;
  readonly promptText: string;
  readonly editorGeneration: number;
  readonly grantGeneration: number;
  readonly pairingId?: string;
  readonly expiresAtMs: number;
  consumed: boolean;
}

interface TrackedRemoteAcpRun extends ActiveRemoteAcpRunRef {
  readonly windowId: number;
  readonly frameId: number;
  readonly editorGeneration: number;
  readonly grantGeneration: number;
  readonly pairingId?: string;
}

interface RegisteredEditor {
  readonly windowId: number;
  readonly frameId: number;
  readonly origin: string;
  readonly generation: number;
  readonly sendRequest: (request: ChannelRequest) => boolean | void;
}

function sha256Fingerprint(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

const DISALLOWED_EXPORT_SEGMENTS: ReadonlySet<string> = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.gemini',
  '.codex',
  '.claude',
  '.qwen',
  '.joy-media',
  '.git',
  '.kube',
  '.docker',
  '.config',
  '.env',
]);

function normalizePathForCompare(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isDisallowedExportPath(filePath: string): boolean {
  const normalized = path.resolve(filePath);
  const slashNorm = normalized.replaceAll('\\', '/');
  const lowerSlash = slashNorm.toLowerCase();
  const segments = slashNorm.split('/').filter(Boolean);

  for (const seg of segments) {
    const lowerSeg = seg.toLowerCase();
    if (lowerSeg.endsWith('.joyproj')) return true;
    if (DISALLOWED_EXPORT_SEGMENTS.has(lowerSeg)) return true;
  }

  // Reject Windows system directories & sensitive AppData subtrees (while allowing AppData/Local/Temp).
  if (
    /^[a-z]:\/(?:windows|program files|program files \(x86\)|programdata)(?:\/|$)/i.test(lowerSlash)
  ) {
    return true;
  }
  if (/^[a-z]:\/users\/[^/]+\/appdata\/roaming(?:\/|$)/i.test(lowerSlash)) {
    return true;
  }
  if (/^[a-z]:\/users\/[^/]+\/appdata\/local\/(?!temp(?:\/|$))/i.test(lowerSlash)) {
    return true;
  }

  // Reject POSIX system directories & macOS keychains/app-support (while allowing /var/folders & /tmp).
  if (/^\/(?:etc|usr|root|proc|sys|boot|dev)(?:\/|$)/.test(lowerSlash)) {
    return true;
  }
  if (/^\/var\/(?!folders(?:\/|$)|tmp(?:\/|$))/.test(lowerSlash)) {
    return true;
  }
  if (/^\/private\/var\/(?!folders(?:\/|$)|tmp(?:\/|$))/.test(lowerSlash)) {
    return true;
  }
  if (/^\/private\/etc(?:\/|$)/.test(lowerSlash)) {
    return true;
  }
  if (/\/library\/(?:keychains|application support\/joy-media)(?:\/|$)/.test(lowerSlash)) {
    return true;
  }

  return false;
}

function sanitizeExportDisplayFileName(rawName: string, fallbackPath: string): string {
  const leaf =
    (rawName && rawName.trim().length > 0 ? rawName : path.basename(fallbackPath))
      .split(/[\\/]/)
      .pop() ?? '';
  let out = '';
  for (let i = 0; i < leaf.length; i += 1) {
    const code = leaf.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) continue;
    const ch = leaf[i]!;
    if (ch === '"' || ch === "'" || ch === '`' || ch === '<' || ch === '>' || ch === '|') {
      continue;
    }
    out += ch;
  }
  const trimmed = out.trim();
  if (trimmed.length === 0 || trimmed === '.' || trimmed === '..') return 'export.mp4';
  return trimmed.slice(0, 180);
}

function formatDurationCompact(durationSec: number): string {
  const safeSec = Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec) : 0;
  const mins = Math.floor(safeSec / 60);
  const secs = safeSec % 60;
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, '0')}s` : `${secs}s`;
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildSuggestedExportFileName(alias: string | undefined, timestampMs: number): string {
  const rawSlug = (alias ?? 'project')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const slug = rawSlug.length > 0 ? rawSlug : 'project';
  const d = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const ts = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `${slug}-${ts}.mp4`;
}

function validateVerifiedExportFile(record: VerifiedExportDeliverable):
  | {
      readonly ok: true;
      readonly realPath: string;
      readonly sizeBytes: number;
      readonly safeFileName: string;
    }
  | { readonly ok: false; readonly reason: string } {
  if (
    typeof record.canonicalOutputPath !== 'string' ||
    record.canonicalOutputPath.trim().length === 0
  ) {
    return { ok: false, reason: 'invalid-output-path' };
  }
  if (!isSafeLocalPathSyntax(record.canonicalOutputPath)) {
    return { ok: false, reason: 'unsafe-output-path' };
  }
  if (!/\.mp4$/i.test(record.canonicalOutputPath)) {
    return { ok: false, reason: 'non-mp4-rejected' };
  }
  if (isDisallowedExportPath(record.canonicalOutputPath)) {
    return { ok: false, reason: 'disallowed-export-path' };
  }

  let lstatInfo;
  try {
    lstatInfo = lstatSync(record.canonicalOutputPath);
  } catch {
    return { ok: false, reason: 'file-not-found' };
  }
  if (lstatInfo.isSymbolicLink()) {
    return { ok: false, reason: 'symlink-rejected' };
  }
  if (!lstatInfo.isFile()) {
    return { ok: false, reason: 'not-regular-file' };
  }
  if (lstatInfo.size <= 0) {
    return { ok: false, reason: 'empty-file' };
  }

  let realPath: string;
  try {
    realPath = realpathSync(record.canonicalOutputPath);
  } catch {
    return { ok: false, reason: 'realpath-failed' };
  }
  if (!/\.mp4$/i.test(realPath) || isDisallowedExportPath(realPath)) {
    return { ok: false, reason: 'disallowed-realpath' };
  }
  if (normalizePathForCompare(realPath) !== normalizePathForCompare(record.canonicalOutputPath)) {
    return { ok: false, reason: 'toctou-realpath-mismatch' };
  }

  // Anti-TOCTOU verification against the verified export record
  if (!Number.isSafeInteger(record.bytes) || record.bytes <= 0 || lstatInfo.size !== record.bytes) {
    return { ok: false, reason: 'toctou-size-mismatch' };
  }
  if (record.dev !== undefined && lstatInfo.dev !== record.dev) {
    return { ok: false, reason: 'toctou-dev-mismatch' };
  }
  if (record.ino !== undefined && record.ino !== 0 && lstatInfo.ino !== record.ino) {
    return { ok: false, reason: 'toctou-ino-mismatch' };
  }
  if (record.mtimeMs !== undefined && Math.abs(lstatInfo.mtimeMs - record.mtimeMs) > 2) {
    return { ok: false, reason: 'toctou-mtime-mismatch' };
  }

  return {
    ok: true,
    realPath,
    sizeBytes: lstatInfo.size,
    safeFileName: sanitizeExportDisplayFileName(record.fileName, realPath),
  };
}

function defaultCompressVideoForTelegram(
  input: CompressVideoForTelegramInput,
): Promise<{ readonly ok: boolean; readonly reason?: string }> {
  const durationSec =
    Number.isFinite(input.durationSec) && input.durationSec > 0 ? input.durationSec : 15;
  const targetTotalKbps = Math.floor((input.targetBytes * 8) / (durationSec * 1000));
  const audioKbps = Math.min(128, Math.max(48, Math.floor(targetTotalKbps * 0.12)));
  const videoKbps = Math.max(250, Math.floor(targetTotalKbps * 0.85) - audioKbps);

  const args = [
    '-y',
    '-i',
    input.inputPath,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-b:v',
    `${videoKbps}k`,
    '-maxrate',
    `${Math.ceil(videoKbps * 1.2)}k`,
    '-bufsize',
    `${Math.ceil(videoKbps * 2)}k`,
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-c:a',
    'aac',
    '-b:a',
    `${audioKbps}k`,
    input.outputPath,
  ];

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { readonly ok: boolean; readonly reason?: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (input.signal !== undefined) {
        input.signal.removeEventListener('abort', onAbort);
      }
      resolve(result);
    };

    let child;
    try {
      child = spawn('ffmpeg', args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch {
      finish({ ok: false, reason: 'ffmpeg-spawn-failed' });
      return;
    }

    const onAbort = (): void => {
      try {
        child.kill();
      } catch {
        // Ignore kill error.
      }
      finish({ ok: false, reason: 'aborted' });
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill error.
      }
      finish({ ok: false, reason: 'ffmpeg-timeout' });
    }, DEFAULT_FFMPEG_TIMEOUT_MS);

    if (input.signal !== undefined) {
      if (input.signal.aborted) {
        onAbort();
        return;
      }
      input.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stderr?.resume();
    child.on('error', () => {
      finish({ ok: false, reason: 'ffmpeg-unavailable' });
    });
    child.on('close', (code) => {
      if (code === 0) {
        finish({ ok: true });
      } else {
        finish({ ok: false, reason: `ffmpeg-exit-${String(code ?? 'unknown')}` });
      }
    });
  });
}

export function isSafeStorageStrongEnough(safeStorage: TelegramSafeStorageLike): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false;
  if (typeof safeStorage.getSelectedStorageBackend === 'function') {
    const backend = safeStorage.getSelectedStorageBackend();
    if (backend === 'basic_text' || backend === 'unknown' || backend.trim().length === 0) {
      return false;
    }
  }
  return true;
}

export function createTelegramGateway(options: TelegramGatewayOptions): TelegramGateway {
  const nowMs = options.nowMs ?? (() => Date.now());
  const editorRequestTimeoutMs =
    options.editorRequestTimeoutMs ?? DEFAULT_EDITOR_REQUEST_TIMEOUT_MS;
  const packagedOnly = options.packagedOnlyOrigins ?? false;
  const ownerLockId = `gw_${randomBytes(12).toString('base64url')}`;
  const secretHandleId = telegramSecretHandleForProfile(options.profileId);

  let localOnly =
    options.initialLocalOnly ??
    options.stateStore.getBotConfig(options.profileId)?.localOnly ??
    false;
  let editorGeneration = 0;
  let registeredEditor: RegisteredEditor | undefined;
  let activeBotClient: TelegramBotClient | undefined;
  let activePoller: TelegramPoller | undefined;
  let activeRouter: TelegramRouter | undefined;
  let activeTokenForRedaction: string | undefined;
  let lastError: { readonly code: string; readonly message: string } | undefined;
  let resumeInFlight: Promise<{ readonly ok: boolean; readonly message?: string }> | undefined;

  const pendingEditorRequests = new Map<string, PendingEditorRequest>();
  const inFlightEditorTurns = new Map<string, InFlightTurnCorrelation>();
  const detachedEditorTurns = new Map<
    string,
    { readonly correlation: InFlightTurnCorrelation; readonly expiresAtMs: number }
  >();
  const pendingPromptTickets = new Map<string, PendingPromptTicket>();
  const activeRemoteAcpRuns = new Map<string, TrackedRemoteAcpRun>();
  const activeSyncUpdateIds = new Set<number>();
  const recentVerifiedExports: Array<{
    readonly canonicalOutputPath: string;
    readonly fileName: string;
    readonly catalogProjectId: string;
    readonly timelineProjectId: string;
    readonly recordedAtMs: number;
  }> = [];
  let exportInFlight = false;

  const compressVideoForTelegram =
    options.compressVideoForTelegram ?? defaultCompressVideoForTelegram;

  function pruneRecentVerifiedExports(): void {
    const cutoff = nowMs() - VERIFIED_EXPORT_SCREENING_TTL_MS;
    for (let i = recentVerifiedExports.length - 1; i >= 0; i -= 1) {
      if (recentVerifiedExports[i]!.recordedAtMs < cutoff) {
        recentVerifiedExports.splice(i, 1);
      }
    }
  }

  function recordRecentVerifiedExport(entry: {
    readonly canonicalOutputPath: string;
    readonly fileName: string;
    readonly catalogProjectId: string;
    readonly timelineProjectId: string;
  }): void {
    pruneRecentVerifiedExports();
    const norm = normalizePathForCompare(entry.canonicalOutputPath);
    const existingIdx = recentVerifiedExports.findIndex(
      (item) => normalizePathForCompare(item.canonicalOutputPath) === norm,
    );
    if (existingIdx !== -1) {
      recentVerifiedExports.splice(existingIdx, 1);
    }
    recentVerifiedExports.push({
      ...entry,
      recordedAtMs: nowMs(),
    });
    if (recentVerifiedExports.length > MAX_VERIFIED_EXPORT_CACHE) {
      recentVerifiedExports.splice(0, recentVerifiedExports.length - MAX_VERIFIED_EXPORT_CACHE);
    }
  }

  function getVerifiedExportsForBinding(bindingId?: string): readonly VerifiedExportPathRef[] {
    pruneRecentVerifiedExports();
    const live = recovery.getLiveBinding();
    const effectiveBinding =
      bindingId !== undefined && live?.bindingId !== bindingId ? undefined : live;
    if (effectiveBinding === undefined) return [];
    const grant = options.stateStore.getActiveGrantForCurrentPairing(
      options.profileId,
      effectiveBinding.grantId,
    );
    if (grant === undefined) return [];

    const refs: VerifiedExportPathRef[] = [];
    const seen = new Set<string>();
    const addRef = (ref: VerifiedExportPathRef): void => {
      const key = normalizePathForCompare(ref.canonicalOutputPath);
      if (seen.has(key)) return;
      seen.add(key);
      refs.push(ref);
    };

    for (const item of recentVerifiedExports) {
      if (
        item.catalogProjectId === grant.catalogProjectId &&
        item.timelineProjectId === grant.timelineProjectId
      ) {
        addRef({ canonicalOutputPath: item.canonicalOutputPath, fileName: item.fileName });
      }
    }
    if (options.listVerifiedExports !== undefined) {
      for (const item of options.listVerifiedExports({
        catalogProjectId: grant.catalogProjectId,
        projectId: grant.timelineProjectId,
      })) {
        addRef(item);
      }
    }
    return refs;
  }

  async function deliverVerifiedExport(
    input: DeliverVerifiedExportInput,
  ): Promise<DeliverVerifiedExportResult> {
    if (input.profileId !== undefined && input.profileId !== options.profileId) {
      return { sent: false, reason: 'profile-mismatch' };
    }
    if (localOnly) {
      return { sent: false, reason: 'local-only-policy' };
    }
    const cfg = options.stateStore.getBotConfig(options.profileId);
    if (
      cfg === undefined ||
      !cfg.enabled ||
      cfg.botId === undefined ||
      activeBotClient === undefined
    ) {
      return { sent: false, reason: 'bot-not-connected' };
    }
    if (cfg.localOnly) {
      return { sent: false, reason: 'local-only-policy' };
    }
    if (cfg.paused) {
      return { sent: false, reason: 'paused' };
    }
    if (activeBotClient.sendVideoStream === undefined) {
      return { sent: false, reason: 'video-upload-unsupported' };
    }

    const activePairing = options.stateStore.getActivePairing(options.profileId, cfg.botId);
    if (
      activePairing === undefined ||
      !isPositiveTelegramId(activePairing.chatId) ||
      !isPositiveTelegramId(activePairing.senderId)
    ) {
      return { sent: false, reason: 'no-active-pairing' };
    }

    const activeGrants = options.stateStore.listActiveGrants(options.profileId);
    const matchedGrant = activeGrants.find((grant) => {
      if (grant.status !== 'active' || grant.pairingId !== activePairing.pairingId) return false;
      const projectMatches =
        input.catalogProjectId !== undefined
          ? grant.catalogProjectId === input.catalogProjectId &&
            (grant.timelineProjectId === input.projectId ||
              grant.catalogProjectId === input.projectId)
          : grant.timelineProjectId === input.projectId ||
            grant.catalogProjectId === input.projectId;
      if (!projectMatches) return false;
      if (input.sessionId !== undefined && grant.sessionId !== input.sessionId) {
        return false;
      }
      return true;
    });
    if (matchedGrant === undefined) {
      return { sent: false, reason: 'no-matching-grant' };
    }

    const validated = validateVerifiedExportFile(input.record);
    if (!validated.ok) {
      return { sent: false, reason: validated.reason };
    }

    const captionScreenOpts = {
      secretStore: options.secretStore,
      extraSecrets: activeTokenForRedaction ? [activeTokenForRedaction] : [],
    };
    const screenedFileName = screenOutboundTelegramText(validated.safeFileName, captionScreenOpts);
    const safeOutboundFileName = screenedFileName.safe ? validated.safeFileName : 'export.mp4';

    // Register this verified export for basename preservation in outbound replies.
    recordRecentVerifiedExport({
      canonicalOutputPath: validated.realPath,
      fileName: safeOutboundFileName,
      catalogProjectId: matchedGrant.catalogProjectId,
      timelineProjectId: matchedGrant.timelineProjectId,
    });

    const dims =
      input.record.width > 0 && input.record.height > 0
        ? `${Math.round(input.record.width)}×${Math.round(input.record.height)}`
        : undefined;
    const durationLabel =
      input.record.durationSec > 0 ? formatDurationCompact(input.record.durationSec) : undefined;
    const fullSizeLabel = formatMegabytes(validated.sizeBytes);
    const metaParts = [dims, durationLabel, fullSizeLabel].filter(
      (part): part is string => part !== undefined,
    );

    const pinnedBotId = cfg.botId;
    const isStillPermitted = (): boolean => {
      if (localOnly || activeBotClient === undefined) return false;
      const latestCfg = options.stateStore.getBotConfig(options.profileId);
      if (
        !latestCfg?.enabled ||
        latestCfg.paused ||
        latestCfg.localOnly ||
        latestCfg.botId !== pinnedBotId
      ) {
        return false;
      }
      const latestPairing = options.stateStore.getActivePairing(options.profileId, pinnedBotId);
      if (latestPairing === undefined || latestPairing.pairingId !== activePairing.pairingId) {
        return false;
      }
      const latestGrant = options.stateStore.getActiveGrantForCurrentPairing(
        options.profileId,
        matchedGrant.grantId,
      );
      return latestGrant !== undefined && latestGrant.status === 'active';
    };

    if (validated.sizeBytes <= MAX_TELEGRAM_VIDEO_BYTES) {
      const rawCaption =
        metaParts.length > 0
          ? `Export ready: ${safeOutboundFileName} (${metaParts.join(' · ')})`
          : `Export ready: ${safeOutboundFileName}`;
      const screenedCaption = screenOutboundTelegramText(rawCaption, captionScreenOpts);
      const effectiveFileName = screenedCaption.safe ? safeOutboundFileName : 'export.mp4';
      const effectiveCaption = screenedCaption.safe
        ? screenedCaption.text
        : 'Export ready: export.mp4';
      try {
        await activeBotClient.sendVideoStream({
          chatId: activePairing.chatId,
          filePath: validated.realPath,
          fileName: effectiveFileName,
          width: input.record.width,
          height: input.record.height,
          durationSec: input.record.durationSec,
          supportsStreaming: true,
          caption: effectiveCaption,
        });
        return { sent: true, compressed: false };
      } catch (error) {
        return {
          sent: false,
          compressed: false,
          reason:
            error instanceof TelegramBotError ? `upload-failed:${error.code}` : 'upload-failed',
        };
      }
    }

    // File exceeds 49 MiB: compress a temporary preview copy targeting <= 45 MiB in os.tmpdir().
    const tempPreviewPath = path.join(
      tmpdir(),
      `joy-tg-preview-${randomBytes(8).toString('hex')}.mp4`,
    );
    let compressionReason = 'compression-unavailable';
    try {
      const compRes = await compressVideoForTelegram({
        inputPath: validated.realPath,
        outputPath: tempPreviewPath,
        targetBytes: TARGET_TELEGRAM_PREVIEW_BYTES,
        durationSec: input.record.durationSec,
        width: input.record.width,
        height: input.record.height,
      });

      if (compRes.ok) {
        let previewStat;
        try {
          previewStat = lstatSync(tempPreviewPath);
        } catch {
          previewStat = undefined;
        }
        if (
          previewStat !== undefined &&
          !previewStat.isSymbolicLink() &&
          previewStat.isFile() &&
          previewStat.size > 0 &&
          previewStat.size <= MAX_TELEGRAM_VIDEO_BYTES
        ) {
          if (!isStillPermitted()) {
            return { sent: false, compressed: false, reason: 'revoked-before-upload' };
          }
          const previewMeta = [dims, durationLabel].filter(
            (part): part is string => part !== undefined,
          );
          const rawPreviewCaption = [
            safeOutboundFileName + (previewMeta.length > 0 ? ` (${previewMeta.join(' · ')})` : ''),
            `Telegram preview copy (full ${fullSizeLabel} master saved on desktop)`,
          ].join('\n');
          const screenedPreviewCaption = screenOutboundTelegramText(
            rawPreviewCaption,
            captionScreenOpts,
          );
          const effectivePreviewFileName = screenedPreviewCaption.safe
            ? safeOutboundFileName
            : 'export.mp4';
          const effectivePreviewCaption = screenedPreviewCaption.safe
            ? screenedPreviewCaption.text
            : `Export ready: export.mp4\nTelegram preview copy (full ${fullSizeLabel} master saved on desktop)`;
          try {
            await activeBotClient.sendVideoStream({
              chatId: activePairing.chatId,
              filePath: tempPreviewPath,
              fileName: effectivePreviewFileName,
              width: input.record.width,
              height: input.record.height,
              durationSec: input.record.durationSec,
              supportsStreaming: true,
              caption: effectivePreviewCaption,
            });
            return { sent: true, compressed: true };
          } catch (error) {
            return {
              sent: false,
              compressed: true,
              reason:
                error instanceof TelegramBotError
                  ? `preview-upload-failed:${error.code}`
                  : 'preview-upload-failed',
            };
          }
        }
        compressionReason = 'compressed-preview-still-too-large';
      } else {
        compressionReason = compRes.reason ?? 'compression-failed';
      }
    } finally {
      try {
        rmSync(tempPreviewPath, { force: true });
      } catch {
        // Ignore cleanup errors on temp preview.
      }
    }

    // Fallback when ffmpeg fails/unavailable: send safe text notice with basename/dimensions/size (zero raw local path!).
    if (isStillPermitted()) {
      const noticeParts = [dims, durationLabel, fullSizeLabel].filter(
        (part): part is string => part !== undefined,
      );
      const fallbackText =
        `Export saved on desktop: ${safeOutboundFileName}` +
        (noticeParts.length > 0 ? ` (${noticeParts.join(' · ')})` : '') +
        `. Exceeds Telegram's 49 MB video limit and preview compression was unavailable.`;
      const screenedNotice = screenOutboundTelegramText(fallbackText, captionScreenOpts);
      await activeBotClient
        .sendMessage({
          chatId: activePairing.chatId,
          text: screenedNotice.text,
        })
        .catch(() => undefined);
    }

    return { sent: false, compressed: false, reason: compressionReason };
  }

  function collectActiveUpdateIds(): ReadonlySet<number> {
    const ids = new Set<number>(activeSyncUpdateIds);
    for (const id of activeRouter?.getActiveUpdateIds() ?? []) {
      ids.add(id);
    }
    return ids;
  }
  const pairing = createPairingManager({
    now: nowMs,
    onChallengeChange: () => {
      emitStatus();
    },
  });

  function stashInFlightTurnsForLateSave(reason: string): void {
    const expiresAtMs = nowMs() + 5 * 60 * 1000;
    for (const [reqId, corr] of inFlightEditorTurns) {
      detachedEditorTurns.set(reqId, { correlation: corr, expiresAtMs });
    }
    inFlightEditorTurns.clear();
    activeRouter?.markInFlightTurnsInterrupted(reason);
  }

  const recovery = createRecoveryCoordinator({
    now: nowMs,
    onBindingInvalidated: (reason) => {
      activeRouter?.invalidateAllCallbacks();
      options.stateStore.invalidatePendingEditProposals(options.profileId, 'cancelled');
      stashInFlightTurnsForLateSave(reason);
      pendingPromptTickets.clear();
      cancelActiveRemoteAcpRuns();
      emitStatus();
    },
  });

  function toPublicProposalSummary(
    row: TelegramEditProposalRecord,
  ): TelegramEditProposalPublicSummary {
    return {
      proposalId: row.proposalId,
      bindingId: row.bindingId,
      grantId: row.grantId,
      sessionId: row.sessionId,
      alias: row.alias,
      compositionId: row.compositionId,
      planDigest: row.planDigest,
      riskLevel: row.riskLevel,
      destructive: row.destructive,
      summary: row.summary,
      details: row.details,
      approveLabel: row.approveLabel,
      status: row.status,
      expiresAtMs: row.expiresAtMs,
      createdAt: row.createdAt,
    };
  }

  const inFlightAutoApplies = new Set<Promise<unknown>>();

  function markProposalSourceJournalTerminal(
    existing: TelegramEditProposalRecord,
    patch: {
      readonly stage: 'rejected' | 'interrupted';
      readonly disposition: string;
      readonly savedOutcomeKind: 'refusal' | 'interruption';
      readonly assistantMessageId?: string;
    },
  ): void {
    options.stateStore.updateJournalStage(existing.botId, existing.updateId, {
      stage: patch.stage,
      disposition: patch.disposition,
      savedOutcomeKind: patch.savedOutcomeKind,
      reconciliationState: 'delivered',
      bindingId: existing.bindingId,
      grantId: existing.grantId,
      ...(patch.assistantMessageId !== undefined
        ? { assistantMessageId: patch.assistantMessageId }
        : {}),
    });
  }

  async function decideProposalInternal(input: {
    readonly proposalId: string;
    readonly decision: 'approve' | 'reject';
    readonly decisionSurface: 'telegram' | 'desktop';
    readonly autoApplied?: boolean;
  }): Promise<EditProposalDecisionResult> {
    const run = async (): Promise<EditProposalDecisionResult> => decideProposalInternalBody(input);
    const promise = run();
    if (input.autoApplied === true) {
      inFlightAutoApplies.add(promise);
      void promise.finally(() => {
        inFlightAutoApplies.delete(promise);
      });
    }
    return promise;
  }

  async function decideProposalInternalBody(input: {
    readonly proposalId: string;
    readonly decision: 'approve' | 'reject';
    readonly decisionSurface: 'telegram' | 'desktop';
    readonly autoApplied?: boolean;
  }): Promise<EditProposalDecisionResult> {
    const existing = options.stateStore.getEditProposal(input.proposalId);
    if (existing === undefined || existing.profileId !== options.profileId) {
      return {
        ok: false,
        code: 'ALREADY_DECIDED',
        message: 'This edit proposal is no longer available.',
      };
    }

    const cfg = options.stateStore.getBotConfig(options.profileId);
    const activePairing =
      cfg?.botId !== undefined
        ? options.stateStore.getActivePairing(options.profileId, cfg.botId)
        : undefined;
    const liveBinding = recovery.getLiveBinding();
    const activeGrant = options.stateStore.getActiveGrantForCurrentPairing(
      options.profileId,
      existing.grantId,
    );

    if (input.decision === 'approve') {
      if (
        localOnly ||
        !cfg?.enabled ||
        cfg.paused ||
        cfg.localOnly ||
        activePairing === undefined ||
        activePairing.pairingId !== existing.pairingId ||
        cfg.grantGeneration !== existing.grantGeneration ||
        registeredEditor === undefined ||
        registeredEditor.generation !== existing.editorGeneration ||
        liveBinding === undefined ||
        liveBinding.bindingId !== existing.bindingId ||
        liveBinding.grantId !== existing.grantId ||
        activeGrant === undefined ||
        activeGrant.approvedRoute.policy !== 'timeline-editing'
      ) {
        options.stateStore.decideEditProposal(existing.proposalId, 'stale', 'system');
        markProposalSourceJournalTerminal(existing, {
          stage: 'rejected',
          disposition: 'proposal-stale-authority',
          savedOutcomeKind: 'refusal',
        });
        activeRouter?.invalidateProposalCallbacks(existing.proposalId);
        emitStatus();
        return {
          ok: false,
          code: 'UNAUTHORIZED',
          sourceUpdateId: existing.updateId,
          message:
            'Session, permission, or desktop editor state changed before approval. No timeline changes were made.',
        };
      }
      if (input.autoApplied === true) {
        const autoSafeOk =
          liveBinding.approvalMode === 'auto-safe' &&
          !existing.destructive &&
          existing.riskLevel === 'safe-addition' &&
          activeGrant.approvedRoute.allowAutoSafeAdditions !== false;
        const autoAllOk = liveBinding.approvalMode === 'auto-all';
        if (!autoSafeOk && !autoAllOk) {
          return {
            ok: false,
            code: 'UNAUTHORIZED',
            sourceUpdateId: existing.updateId,
            message: existing.destructive
              ? 'Destructive edits require Approve once (or /approve all).'
              : 'Auto-apply is not enabled for this edit.',
          };
        }
      }
    }

    const nextStatus = input.decision === 'approve' ? 'approved' : 'rejected';
    const transition = options.stateStore.decideEditProposal(
      existing.proposalId,
      nextStatus,
      input.decisionSurface,
    );
    activeRouter?.invalidateProposalCallbacks(existing.proposalId);
    if (!transition.ok) {
      emitStatus();
      if (transition.current?.status === 'expired') {
        return {
          ok: false,
          code: 'EXPIRED',
          message: 'This approval expired before it could be applied. Request the edit again.',
        };
      }
      return {
        ok: false,
        code: 'ALREADY_DECIDED',
        message: 'This edit was already decided.',
      };
    }
    emitStatus();

    const dispatchRequestId = `prop_${randomBytes(10).toString('base64url')}`;
    if (input.decision === 'reject') {
      const rejectOutcome = await dispatchChannelToEditor({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: dispatchRequestId,
        editorGeneration: existing.editorGeneration,
        grantGeneration: existing.grantGeneration,
        intent: {
          kind: 'reject-proposal',
          bindingId: existing.bindingId,
          proposalId: existing.proposalId,
          reason: 'rejected',
          decisionSurface: input.decisionSurface,
        },
      });
      const msgId = rejectOutcome.kind === 'edit-rejected' ? rejectOutcome.messageId : undefined;
      options.stateStore.completeEditProposal(existing.proposalId, {
        status: 'rejected',
        ...(msgId !== undefined ? { terminalMessageId: msgId } : {}),
      });
      markProposalSourceJournalTerminal(existing, {
        stage: 'rejected',
        disposition:
          input.decisionSurface === 'desktop'
            ? 'proposal-rejected-desktop'
            : 'proposal-rejected-telegram',
        savedOutcomeKind: 'refusal',
        ...(msgId !== undefined ? { assistantMessageId: msgId } : {}),
      });
      const declinedText =
        input.decisionSurface === 'desktop'
          ? 'Edit declined on desktop. No timeline changes were made.'
          : 'Edit declined. No timeline changes were made.';
      emitStatus();
      if (
        input.decisionSurface === 'desktop' &&
        activePairing !== undefined &&
        !localOnly &&
        cfg?.enabled === true &&
        cfg?.paused !== true
      ) {
        await activeRouter
          ?.sendNoticeToChat({
            chatId: activePairing.chatId,
            text: declinedText,
          })
          .catch(() => false);
      }
      return {
        ok: true,
        outcome: 'rejected',
        sourceUpdateId: existing.updateId,
        ...(msgId !== undefined ? { messageId: msgId } : {}),
        text: declinedText,
      };
    }

    // Approved: dispatch frozen proposal commit to renderer (ZERO second model call!).
    const commitOutcome = await dispatchChannelToEditor({
      version: CHANNEL_CONTRACT_VERSION,
      requestId: dispatchRequestId,
      editorGeneration: existing.editorGeneration,
      grantGeneration: existing.grantGeneration,
      intent: {
        kind: 'commit-proposal',
        bindingId: existing.bindingId,
        proposalId: existing.proposalId,
        planDigest: existing.planDigest,
        baseBrowserRevision: existing.baseBrowserRevision,
        baseNativeRevision: existing.baseNativeRevision,
        decisionSurface: input.decisionSurface,
        ...(input.autoApplied === true ? { autoApplied: true } : {}),
      },
    });

    if (commitOutcome.kind === 'edit-committed') {
      options.stateStore.completeEditProposal(existing.proposalId, {
        status: 'committed',
        commitReceiptId: commitOutcome.commitReceiptId,
        resultingRevision: commitOutcome.resultingRevision,
        terminalMessageId: commitOutcome.messageId,
      });
      options.stateStore.updateJournalStage(existing.botId, existing.updateId, {
        stage: 'reply-saved',
        assistantMessageId: commitOutcome.messageId,
        commitReceiptId: commitOutcome.commitReceiptId,
        savedOutcomeKind: 'committed-edit',
        reconciliationState: 'pending-delivery',
        bindingId: existing.bindingId,
        grantId: existing.grantId,
      });
      emitStatus();
      if (
        input.decisionSurface === 'desktop' &&
        activePairing !== undefined &&
        !localOnly &&
        cfg?.enabled === true &&
        cfg?.paused !== true
      ) {
        const sentOk = await activeRouter
          ?.sendNoticeToChat({
            chatId: activePairing.chatId,
            text: commitOutcome.receiptText,
          })
          .catch(() => false);
        if (sentOk === true) {
          options.stateStore.updateJournalStage(existing.botId, existing.updateId, {
            stage: 'delivered',
            disposition: 'desktop-approved-edit-delivered',
            assistantMessageId: commitOutcome.messageId,
            commitReceiptId: commitOutcome.commitReceiptId,
            savedOutcomeKind: 'committed-edit',
            reconciliationState: 'delivered',
            acknowledgedParts: 1,
            totalParts: 1,
          });
        }
      }
      return {
        ok: true,
        outcome: 'committed',
        sourceUpdateId: existing.updateId,
        messageId: commitOutcome.messageId,
        commitReceiptId: commitOutcome.commitReceiptId,
        resultingRevision: commitOutcome.resultingRevision,
        text: commitOutcome.receiptText,
      };
    }

    if (commitOutcome.kind === 'edit-rejected') {
      const nextFinal = commitOutcome.reason === 'stale' ? 'stale' : 'failed';
      options.stateStore.completeEditProposal(existing.proposalId, {
        status: nextFinal,
        ...(commitOutcome.messageId !== undefined
          ? { terminalMessageId: commitOutcome.messageId }
          : {}),
      });
      markProposalSourceJournalTerminal(existing, {
        stage: 'rejected',
        disposition: `proposal-commit-${commitOutcome.reason}`,
        savedOutcomeKind: 'refusal',
        ...(commitOutcome.messageId !== undefined
          ? { assistantMessageId: commitOutcome.messageId }
          : {}),
      });
      emitStatus();
      if (
        input.decisionSurface === 'desktop' &&
        activePairing !== undefined &&
        !localOnly &&
        cfg?.enabled === true &&
        cfg?.paused !== true
      ) {
        await activeRouter
          ?.sendNoticeToChat({
            chatId: activePairing.chatId,
            text: commitOutcome.text,
          })
          .catch(() => false);
      }
      return {
        ok: false,
        code: commitOutcome.reason === 'stale' ? 'STALE' : 'FAILED',
        sourceUpdateId: existing.updateId,
        message: commitOutcome.text,
      };
    }

    const failMsg =
      commitOutcome.kind === 'refused'
        ? commitOutcome.message
        : 'Could not apply the approved edit safely. No timeline changes were made.';
    const failStatus =
      commitOutcome.kind === 'refused' && commitOutcome.code === 'PROPOSAL_STALE'
        ? 'stale'
        : 'failed';
    options.stateStore.completeEditProposal(existing.proposalId, { status: failStatus });
    markProposalSourceJournalTerminal(existing, {
      stage: 'rejected',
      disposition: `proposal-commit-${failStatus}`,
      savedOutcomeKind: 'refusal',
    });
    emitStatus();
    return {
      ok: false,
      code: failStatus === 'stale' ? 'STALE' : 'FAILED',
      sourceUpdateId: existing.updateId,
      message: failMsg,
    };
  }

  function cancelActiveRemoteAcpRuns(filterGrantId?: string): void {
    for (const [reqId, run] of activeRemoteAcpRuns) {
      if (filterGrantId !== undefined && run.grantId !== filterGrantId) continue;
      activeRemoteAcpRuns.delete(reqId);
      void Promise.resolve(options.onCancelRemoteAcpRun?.(run)).catch(() => undefined);
    }
  }

  function isTrustedEditorSender(sender: EditorSenderIdentity): boolean {
    return (
      sender.isMainFrame === true &&
      Number.isSafeInteger(sender.windowId) &&
      Number.isSafeInteger(sender.frameId) &&
      isAllowedEditorOrigin(sender.origin, packagedOnly)
    );
  }

  function scrubText(text: string): string {
    const extras = activeTokenForRedaction ? [activeTokenForRedaction] : [];
    return options.secretStore.redact(stripTelegramSecrets(text, extras), 'telegram');
  }

  function emitStatus(): void {
    options.onStatusChange?.(getStatus());
  }

  function rejectAllPendingEditorRequests(
    code: 'NOT_REGISTERED' | 'STALE_GENERATION',
    message: string,
  ): void {
    for (const [requestId, pending] of pendingEditorRequests) {
      clearTimeout(pending.timer);
      pending.resolve({
        version: CHANNEL_CONTRACT_VERSION,
        requestId,
        editorGeneration: Math.max(1, pending.editorGeneration),
        kind: 'refused',
        code,
        message,
      });
    }
    pendingEditorRequests.clear();
    inFlightEditorTurns.clear();
    pendingPromptTickets.clear();
    cancelActiveRemoteAcpRuns();
    activeRouter?.clearInFlightTurns();
  }

  function dispatchChannelToEditor(request: ChannelRequest): Promise<ChannelOutcome> {
    if (!isValidChannelRequest(request as unknown)) {
      return Promise.resolve({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: request.requestId,
        editorGeneration: Math.max(1, editorGeneration),
        kind: 'refused',
        code: 'INTERNAL_ERROR',
        message: 'Invalid channel request.',
      });
    }
    const editor = registeredEditor;
    if (editor === undefined || editor.generation !== request.editorGeneration) {
      return Promise.resolve({
        version: CHANNEL_CONTRACT_VERSION,
        requestId: request.requestId,
        editorGeneration: Math.max(1, editorGeneration),
        kind: 'refused',
        code: 'NOT_REGISTERED',
        message: 'Desktop editor is not registered.',
      });
    }

    return new Promise<ChannelOutcome>((resolve) => {
      const timer = setTimeout(() => {
        pendingEditorRequests.delete(request.requestId);
        resolve({
          version: CHANNEL_CONTRACT_VERSION,
          requestId: request.requestId,
          editorGeneration: editor.generation,
          kind: 'refused',
          code: 'INTERNAL_ERROR',
          message: 'Desktop editor did not respond in time.',
        });
      }, editorRequestTimeoutMs);

      pendingEditorRequests.set(request.requestId, {
        requestId: request.requestId,
        windowId: editor.windowId,
        frameId: editor.frameId,
        editorGeneration: editor.generation,
        resolve,
        timer,
      });

      const failNotRegistered = (): void => {
        clearTimeout(timer);
        pendingEditorRequests.delete(request.requestId);
        if (registeredEditor?.generation === editor.generation) {
          registeredEditor = undefined;
          editorGeneration += 1;
          rejectAllPendingEditorRequests(
            'NOT_REGISTERED',
            'Desktop editor window is no longer available.',
          );
          recovery.invalidateForEditorLoss();
          activeRouter?.invalidateAllCallbacks();
          emitStatus();
        }
        resolve({
          version: CHANNEL_CONTRACT_VERSION,
          requestId: request.requestId,
          editorGeneration: editor.generation,
          kind: 'refused',
          code: 'NOT_REGISTERED',
          message: 'Failed to reach the desktop editor window.',
        });
      };

      try {
        const delivered = editor.sendRequest(request);
        if (delivered === false) {
          failNotRegistered();
        }
      } catch (error) {
        if (isElectronObjectDestroyedError(error)) {
          failNotRegistered();
          return;
        }
        clearTimeout(timer);
        pendingEditorRequests.delete(request.requestId);
        resolve({
          version: CHANNEL_CONTRACT_VERSION,
          requestId: request.requestId,
          editorGeneration: editor.generation,
          kind: 'refused',
          code: 'NOT_REGISTERED',
          message: 'Failed to reach the desktop editor window.',
        });
      }
    });
  }

  function stopPollingInternal(): void {
    activePoller?.stop();
    activePoller = undefined;
  }

  function buildRouterForBot(botId: string, botClient: TelegramBotClient): TelegramRouter {
    return createTelegramRouter({
      botClient,
      pairing,
      recovery,
      secretStore: options.secretStore,
      getExtraSecrets: () => (activeTokenForRedaction ? [activeTokenForRedaction] : []),
      getVerifiedExports: (bindingId) => getVerifiedExportsForBinding(bindingId),
      ...(options.runHeadlessExport !== undefined
        ? {
            onExportCommand: async ({ bindingId, grantId, preset, chatId }) => {
              const grant = options.stateStore.getActiveGrantForCurrentPairing(
                options.profileId,
                grantId,
              );
              if (grant === undefined) {
                return {
                  ok: false,
                  disposition: 'export-grant-revoked',
                  message:
                    'This conversation is no longer shared. Use /sessions to choose an active shared conversation.',
                };
              }
              if (exportInFlight) {
                return {
                  ok: false,
                  disposition: 'export-busy',
                  message: 'An export is already in progress. Please wait for it to finish.',
                };
              }
              exportInFlight = true;
              try {
                const suggestedFileName = buildSuggestedExportFileName(grant.alias, nowMs());
                await activeBotClient
                  ?.sendMessage({
                    chatId,
                    text: `Rendering ${preset} export (${suggestedFileName})...`,
                  })
                  .catch(() => undefined);
                let record: VerifiedExportDeliverable;
                try {
                  record = await options.runHeadlessExport!({
                    profileId: options.profileId,
                    catalogProjectId: grant.catalogProjectId,
                    projectId: grant.timelineProjectId,
                    sessionId: grant.sessionId,
                    profile: preset,
                    suggestedFileName,
                  });
                } catch (error) {
                  const rawMsg =
                    error instanceof Error && error.message.trim().length > 0
                      ? error.message
                      : 'Export failed on desktop.';
                  const screened = screenOutboundTelegramText(rawMsg, {
                    secretStore: options.secretStore,
                    extraSecrets: activeTokenForRedaction ? [activeTokenForRedaction] : [],
                  });
                  return {
                    ok: false,
                    disposition: 'export-failed',
                    message: screened.safe
                      ? `Export failed: ${screened.text}`
                      : 'Export failed on desktop. Check JOY Media for details.',
                  };
                }
                const delivered = await deliverVerifiedExport({
                  profileId: options.profileId,
                  catalogProjectId: grant.catalogProjectId,
                  projectId: grant.timelineProjectId,
                  sessionId: grant.sessionId,
                  record,
                });
                if (!delivered.sent) {
                  // If compression fallback already sent a safe text notice, avoid sending a duplicate message.
                  const alreadyNotified =
                    delivered.reason !== undefined &&
                    (delivered.reason.startsWith('ffmpeg-') ||
                      delivered.reason.startsWith('compression-') ||
                      delivered.reason === 'compressed-preview-still-too-large');
                  return {
                    ok: false,
                    delivered: false,
                    disposition: `export-delivery-failed:${delivered.reason ?? 'unknown'}`,
                    ...(alreadyNotified
                      ? {}
                      : {
                          message:
                            'Export completed on desktop, but could not be delivered to Telegram.',
                        }),
                  };
                }
                return {
                  ok: true,
                  delivered: true,
                  disposition: delivered.compressed
                    ? 'export-delivered-compressed'
                    : 'export-delivered',
                };
              } finally {
                exportInFlight = false;
                void bindingId;
              }
            },
          }
        : {}),
      now: nowMs,
      getScope: () => {
        const cfg = options.stateStore.getBotConfig(options.profileId);
        const activePairing = options.stateStore.getActivePairing(options.profileId, botId);
        return {
          profileId: options.profileId,
          botId,
          ...(cfg?.botUsername !== undefined ? { botUsername: cfg.botUsername } : {}),
          grantGeneration: cfg?.grantGeneration ?? 1,
          editorGeneration,
          ...(activePairing !== undefined
            ? {
                pairing: {
                  profileId: activePairing.profileId,
                  botId: activePairing.botId,
                  pairingId: activePairing.pairingId,
                  chatId: activePairing.chatId,
                  senderId: activePairing.senderId,
                },
              }
            : {}),
          isTransferAllowed: () => !localOnly && cfg?.enabled === true && cfg?.paused !== true,
          isPaused: cfg?.paused === true,
        };
      },
      dispatchChannel: dispatchChannelToEditor,
      onPromptDispatched: (ticket) => {
        const editor = registeredEditor;
        if (editor === undefined || editor.generation !== ticket.editorGeneration) return;
        const currentMs = nowMs();
        for (const [id, existing] of pendingPromptTickets) {
          if (existing.consumed || currentMs > existing.expiresAtMs) {
            pendingPromptTickets.delete(id);
          }
        }
        pendingPromptTickets.set(ticket.requestId, {
          requestId: ticket.requestId,
          windowId: editor.windowId,
          frameId: editor.frameId,
          bindingId: ticket.bindingId,
          grantId: ticket.grantId,
          promptText: ticket.promptText,
          editorGeneration: ticket.editorGeneration,
          grantGeneration: ticket.grantGeneration,
          ...(ticket.pairingId !== undefined ? { pairingId: ticket.pairingId } : {}),
          expiresAtMs: currentMs + REMOTE_ACP_TICKET_TTL_MS,
          consumed: false,
        });
      },
      onControlUpdated: (grantId, patch) => {
        if (patch.alias !== undefined) {
          let updatedGrant: TelegramSessionGrantRecord | undefined;
          try {
            updatedGrant = options.stateStore.updateGrantAlias(
              options.profileId,
              grantId,
              patch.alias,
            );
          } catch {
            return false;
          }
          if (updatedGrant === undefined) {
            return false;
          }
        }
        if (
          patch.modelId !== undefined ||
          patch.modelLabel !== undefined ||
          patch.effort !== undefined ||
          patch.continuationMode !== undefined
        ) {
          options.stateStore.updateGrantModelOrEffort(options.profileId, grantId, {
            ...(patch.modelId !== undefined ? { modelId: patch.modelId } : {}),
            ...(patch.modelLabel !== undefined ? { modelLabel: patch.modelLabel } : {}),
            ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
            ...(patch.continuationMode !== undefined
              ? { continuationMode: patch.continuationMode }
              : {}),
          });
        }
        recovery.updateLiveBindingMetadata(grantId, {
          ...(patch.alias !== undefined ? { alias: patch.alias } : {}),
          ...(patch.modelLabel !== undefined ? { modelLabel: patch.modelLabel } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
          ...(patch.continuationMode !== undefined
            ? { continuationMode: patch.continuationMode }
            : {}),
          ...(patch.activeGoal !== undefined ? { activeGoal: patch.activeGoal } : {}),
          ...(patch.goalState !== undefined ? { goalState: patch.goalState } : {}),
          ...(patch.tasks !== undefined ? { tasks: patch.tasks } : {}),
        });
        emitStatus();
        return true;
      },
      ...(options.codingHost !== undefined ? { codingHost: options.codingHost } : {}),
      onDetachGrant: (grantId) => {
        options.stateStore.invalidatePendingEditProposals(options.profileId, 'cancelled', {
          grantId,
        });
        const revoked = options.stateStore.revokeSessionGrant(options.profileId, grantId);
        if (revoked) {
          cancelActiveRemoteAcpRuns(grantId);
          activeRouter?.invalidateAllCallbacks();
          emitStatus();
        }
      },
      onEditProposed: (input) => {
        const grant = options.stateStore.getActiveGrantForCurrentPairing(
          options.profileId,
          input.grantId,
        );
        if (grant === undefined || grant.approvedRoute.policy !== 'timeline-editing') {
          return undefined;
        }
        const pairingId = input.pairingId ?? grant.pairingId;
        if (pairingId === undefined || pairingId.length === 0) return undefined;
        // Invalidate any prior pending proposal on this binding so at most one active review card exists.
        const prior = options.stateStore.listPendingEditProposals(options.profileId, {
          bindingId: input.bindingId,
        });
        for (const p of prior) {
          options.stateStore.decideEditProposal(p.proposalId, 'cancelled', 'system');
          markProposalSourceJournalTerminal(p, {
            stage: 'interrupted',
            disposition: 'proposal-superseded',
            savedOutcomeKind: 'refusal',
          });
          activeRouter?.invalidateProposalCallbacks(p.proposalId);
        }
        const created = options.stateStore.createEditProposal({
          proposalId: input.outcome.proposalId,
          profileId: options.profileId,
          botId,
          updateId: input.updateId,
          requestId: input.requestId,
          bindingId: input.bindingId,
          grantId: input.grantId,
          pairingId,
          grantGeneration: input.grantGeneration,
          editorGeneration: input.editorGeneration,
          catalogProjectId: grant.catalogProjectId,
          timelineProjectId: grant.timelineProjectId,
          sessionId: grant.sessionId,
          alias: input.alias,
          compositionId: input.outcome.compositionId,
          baseBrowserRevision: input.outcome.baseBrowserRevision,
          baseNativeRevision: input.outcome.baseNativeRevision,
          planDigest: input.outcome.planDigest,
          riskLevel: input.outcome.riskLevel,
          destructive: input.outcome.destructive,
          summary: input.outcome.summary,
          details: input.outcome.details,
          approveLabel: input.outcome.approveLabel,
          expiresAtMs: input.outcome.expiresAtMs,
        });
        emitStatus();
        return { proposalId: created.proposalId, expiresAtMs: created.expiresAtMs };
      },
      onDecideProposal: decideProposalInternal,
      waitForInFlightAutoApplies: async () => {
        if (inFlightAutoApplies.size > 0) {
          await Promise.allSettled([...inFlightAutoApplies]);
        }
      },
      getPendingProposalsForBinding: (bindingId) => {
        const currentMs = nowMs();
        const rows = options.stateStore.listPendingEditProposals(options.profileId, { bindingId });
        const valid: TelegramEditProposalRecord[] = [];
        for (const row of rows) {
          if (currentMs > row.expiresAtMs) {
            options.stateStore.decideEditProposal(row.proposalId, 'expired', 'system');
            markProposalSourceJournalTerminal(row, {
              stage: 'interrupted',
              disposition: 'proposal-expired',
              savedOutcomeKind: 'interruption',
            });
            activeRouter?.invalidateProposalCallbacks(row.proposalId);
          } else {
            valid.push(row);
          }
        }
        return valid.map((row) => ({
          proposalId: row.proposalId,
          summary: row.summary,
          approveLabel: row.approveLabel,
          destructive: row.destructive,
          planDigest: row.planDigest,
          expiresAtMs: row.expiresAtMs,
        }));
      },
      onCancelPendingProposals: async (bindingId, reason) => {
        const pending = options.stateStore.listPendingEditProposals(options.profileId, {
          bindingId,
        });
        let count = 0;
        for (const row of pending) {
          const decided = options.stateStore.decideEditProposal(
            row.proposalId,
            'cancelled',
            'system',
          );
          activeRouter?.invalidateProposalCallbacks(row.proposalId);
          if (decided.ok) {
            count += 1;
            let termMsgId: string | undefined;
            if (registeredEditor?.generation === row.editorGeneration) {
              const cancelRes = await dispatchChannelToEditor({
                version: CHANNEL_CONTRACT_VERSION,
                requestId: `cancel_${randomBytes(8).toString('base64url')}`,
                editorGeneration: row.editorGeneration,
                grantGeneration: row.grantGeneration,
                intent: {
                  kind: 'reject-proposal',
                  bindingId,
                  proposalId: row.proposalId,
                  reason,
                  decisionSurface: 'telegram',
                },
              }).catch(() => undefined);
              if (cancelRes?.kind === 'edit-rejected') {
                termMsgId = cancelRes.messageId;
              }
            }
            markProposalSourceJournalTerminal(row, {
              stage: 'interrupted',
              disposition: `proposal-${reason}`,
              savedOutcomeKind: 'interruption',
              ...(termMsgId !== undefined ? { assistantMessageId: termMsgId } : {}),
            });
          }
        }
        if (count > 0) emitStatus();
        return count;
      },
      onStateChanged: () => {
        emitStatus();
      },
      getPendingSavedReply: async (grantId) => {
        if (options.inspectProjectSession === undefined) return undefined;
        const activeGrant = options.stateStore.getActiveGrantForCurrentPairing(
          options.profileId,
          grantId,
        );
        if (activeGrant === undefined) return undefined;
        const pendingRows = options.stateStore.listPendingDeliveryJournalEntries(botId, grantId);
        for (const row of pendingRows) {
          if (row.assistantMessageId === undefined) continue;
          const inspected = await options.inspectProjectSession({
            catalogProjectId: activeGrant.catalogProjectId,
            timelineProjectId: activeGrant.timelineProjectId,
            sessionId: activeGrant.sessionId,
          });
          if (inspected.status !== 'found') continue;
          const msg = inspected.messages.find(
            (m) => m.id === row.assistantMessageId && m.role === 'assistant',
          );
          if (msg !== undefined && msg.body.trim().length > 0) {
            return {
              updateId: row.updateId,
              messageId: msg.id,
              text: msg.body,
            };
          }
        }
        return undefined;
      },
      onJournalProgress: (updateId, patch) => {
        const grantScope =
          patch.grantId !== undefined
            ? options.stateStore.getSessionGrant(patch.grantId)
            : undefined;
        const catalogProjectId = patch.catalogProjectId ?? grantScope?.catalogProjectId;
        const timelineProjectId = patch.timelineProjectId ?? grantScope?.timelineProjectId;
        const sessionId = patch.sessionId ?? grantScope?.sessionId;

        if (patch.stage === 'claimed' && patch.requestId && patch.operationId) {
          options.stateStore.claimUpdate({
            botId,
            updateId,
            requestId: patch.requestId,
            operationId: patch.operationId,
            ...(catalogProjectId !== undefined ? { catalogProjectId } : {}),
            ...(timelineProjectId !== undefined ? { timelineProjectId } : {}),
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(patch.bindingId !== undefined ? { bindingId: patch.bindingId } : {}),
            ...(patch.grantId !== undefined ? { grantId: patch.grantId } : {}),
          });
        } else if (patch.stage !== undefined) {
          if (
            patch.disposition === 'saved-after-detach' &&
            patch.reconciliationState !== undefined
          ) {
            options.stateStore.reconcileJournalEntry(botId, updateId, {
              stage: 'interrupted',
              disposition: patch.disposition,
              ...(patch.userMessageId !== undefined ? { userMessageId: patch.userMessageId } : {}),
              ...(patch.assistantMessageId !== undefined
                ? { assistantMessageId: patch.assistantMessageId }
                : {}),
              ...(patch.terminalOperationId !== undefined
                ? { terminalOperationId: patch.terminalOperationId }
                : {}),
              ...(patch.commitReceiptId !== undefined
                ? { commitReceiptId: patch.commitReceiptId }
                : {}),
              ...(patch.savedOutcomeKind !== undefined
                ? { savedOutcomeKind: patch.savedOutcomeKind }
                : {}),
              reconciliationState: patch.reconciliationState,
              ...(patch.autoResubmitBlocked !== undefined
                ? { autoResubmitBlocked: patch.autoResubmitBlocked }
                : {}),
              ...(patch.savedReplyHash !== undefined
                ? { savedReplyHash: patch.savedReplyHash }
                : {}),
            });
            return;
          }
          options.stateStore.updateJournalStage(botId, updateId, {
            stage: patch.stage,
            ...(patch.disposition !== undefined ? { disposition: patch.disposition } : {}),
            ...(catalogProjectId !== undefined ? { catalogProjectId } : {}),
            ...(timelineProjectId !== undefined ? { timelineProjectId } : {}),
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(patch.userMessageId !== undefined ? { userMessageId: patch.userMessageId } : {}),
            ...(patch.assistantMessageId !== undefined
              ? { assistantMessageId: patch.assistantMessageId }
              : {}),
            ...(patch.terminalOperationId !== undefined
              ? { terminalOperationId: patch.terminalOperationId }
              : {}),
            ...(patch.commitReceiptId !== undefined
              ? { commitReceiptId: patch.commitReceiptId }
              : {}),
            ...(patch.savedOutcomeKind !== undefined
              ? { savedOutcomeKind: patch.savedOutcomeKind }
              : {}),
            ...(patch.reconciliationState !== undefined
              ? { reconciliationState: patch.reconciliationState }
              : {}),
            ...(patch.autoResubmitBlocked !== undefined
              ? { autoResubmitBlocked: patch.autoResubmitBlocked }
              : {}),
            ...(patch.bindingId !== undefined ? { bindingId: patch.bindingId } : {}),
            ...(patch.grantId !== undefined ? { grantId: patch.grantId } : {}),
            ...(patch.acknowledgedParts !== undefined
              ? { acknowledgedParts: patch.acknowledgedParts }
              : {}),
            ...(patch.totalParts !== undefined ? { totalParts: patch.totalParts } : {}),
            ...(patch.savedReplyHash !== undefined ? { savedReplyHash: patch.savedReplyHash } : {}),
          });
        }
      },
    });
  }

  async function startPollerForBot(
    botId: string,
    botClient: TelegramBotClient,
  ): Promise<
    { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string }
  > {
    if (localOnly) {
      return {
        ok: false,
        code: 'LOCAL_ONLY_POLICY',
        message: 'Local-only privacy mode is active.',
      };
    }
    stopPollingInternal();
    if (!options.stateStore.acquireOwnerLock(options.profileId, ownerLockId)) {
      return {
        ok: false,
        code: 'BOT_ALREADY_OWNED',
        message: 'Another JOY Media instance already owns this Telegram bot in this profile.',
      };
    }

    activeRouter = buildRouterForBot(botId, botClient);
    recovery.markGatewayStarted();
    options.stateStore.invalidatePendingEditProposals(options.profileId, 'expired');
    reconcileInterruptedUpdates(options.stateStore, botId);
    if (options.inspectProjectSession !== undefined) {
      void reconcileJournalWithProjectStore(options.stateStore, botId, {
        profileId: options.profileId,
        inspectProjectSession: options.inspectProjectSession,
        includeStartupCrashSweep: false,
        excludeUpdateIds: collectActiveUpdateIds(),
      }).catch(() => undefined);
    }

    const poller = createTelegramPoller({
      profileId: options.profileId,
      botId,
      botClient,
      stateStore: options.stateStore,
      nowMs,
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      onPollHeartbeat: () => options.stateStore.renewOwnerLock(options.profileId, ownerLockId),
      onUpdate: async (update, ctx) => {
        if (activeRouter === undefined) {
          return {
            requestId: `req_${randomBytes(8).toString('base64url')}`,
            operationId: `op_${randomBytes(8).toString('base64url')}`,
            stage: 'rejected',
            disposition: 'router-unavailable',
          };
        }
        activeSyncUpdateIds.add(update.update_id);
        try {
          return await activeRouter.handleUpdate(update, {
            batchMaxUpdateId: ctx.batchMaxUpdateId,
          });
        } finally {
          activeSyncUpdateIds.delete(update.update_id);
        }
      },
      onFatalStop: (event: PollerFatalStopEvent) => {
        lastError = { code: event.code, message: scrubText(event.message) };
        options.stateStore.releaseOwnerLock(options.profileId, ownerLockId);
        emitStatus();
      },
    });

    activePoller = poller;
    const started = await poller.start();
    if (!started.ok) {
      activePoller = undefined;
      options.stateStore.releaseOwnerLock(options.profileId, ownerLockId);
      lastError = { code: started.code, message: scrubText(started.message) };
      emitStatus();
      return { ok: false, code: started.code, message: scrubText(started.message) };
    }

    lastError = undefined;
    emitStatus();
    // Register Telegram's private-chat slash command menu best-effort (never blocks polling).
    void botClient.setMyCommands?.(JOYCODE_TELEGRAM_BOT_COMMANDS).catch(() => undefined);
    return { ok: true };
  }

  function getStatus(): TelegramGatewayStatus {
    const cfg = options.stateStore.getBotConfig(options.profileId);
    const activePairing =
      cfg?.botId !== undefined
        ? options.stateStore.getActivePairing(options.profileId, cfg.botId)
        : undefined;
    const binding = recovery.getLiveBinding();
    const activeGrantCount = options.stateStore.listActiveGrants(options.profileId).length;
    const currentMs = nowMs();
    const pendingProposals =
      binding === undefined
        ? []
        : options.stateStore
            .listPendingEditProposals(options.profileId, { bindingId: binding.bindingId })
            .filter((row) => currentMs <= row.expiresAtMs)
            .map(toPublicProposalSummary);

    return {
      enabled: cfg?.enabled === true,
      paused: cfg?.paused === true,
      ...(cfg?.pauseReason !== undefined ? { pauseReason: cfg.pauseReason } : {}),
      connected: cfg?.enabled === true && cfg.botId !== undefined && activeBotClient !== undefined,
      polling: activePoller?.isRunning() === true,
      localOnly,
      grantGeneration: cfg?.grantGeneration ?? 1,
      editorGeneration,
      editorRegistered: registeredEditor !== undefined,
      ...(cfg?.botId !== undefined
        ? {
            bot: {
              id: cfg.botId,
              ...(cfg.botUsername !== undefined ? { username: cfg.botUsername } : {}),
              firstName: cfg.botFirstName ?? 'Telegram Bot',
            },
          }
        : {}),
      pairing: {
        confirmed: activePairing !== undefined,
        ...(activePairing !== undefined
          ? {
              pairingId: activePairing.pairingId,
              senderLabel: activePairing.senderLabel,
              pairedAt: activePairing.pairedAt,
            }
          : {}),
        challenge: pairing.getStateSnapshot(),
      },
      ...(binding !== undefined
        ? {
            activeBinding: {
              bindingId: binding.bindingId,
              grantId: binding.grantId,
              alias: binding.alias,
              modelLabel: binding.modelLabel,
              running: binding.activeRun !== undefined,
              policy: binding.policy,
              allowAutoSafeAdditions: binding.allowAutoSafeAdditions,
              approvalMode: binding.approvalMode,
            },
          }
        : {}),
      pendingProposals,
      activeGrantCount,
      ...(lastError !== undefined ? { lastError } : {}),
    };
  }

  return {
    async startIfEnabled(): Promise<void> {
      const cfg = options.stateStore.getBotConfig(options.profileId);
      // OFF by default: zero network calls unless explicitly enabled, unpaused, and permitted!
      if (
        cfg === undefined ||
        !cfg.enabled ||
        cfg.paused ||
        localOnly ||
        cfg.localOnly ||
        cfg.botId === undefined ||
        cfg.secretHandleId === undefined
      ) {
        return;
      }
      if (!isSafeStorageStrongEnough(options.safeStorage)) {
        lastError = {
          code: 'ENCRYPTION_UNAVAILABLE',
          message:
            'OS-level credential encryption is unavailable; Telegram gateway remains stopped.',
        };
        emitStatus();
        return;
      }
      const acquired = await options.secretStore.acquireOrReason(cfg.secretHandleId);
      if (!acquired.ok) {
        lastError = {
          code: 'CREDENTIAL_UNAVAILABLE',
          message: 'Saved Telegram bot token could not be decrypted. Reconnect your bot.',
        };
        emitStatus();
        return;
      }
      activeTokenForRedaction = acquired.secret;
      activeBotClient = createTelegramBotClient({
        token: acquired.secret,
        ...(options.transport !== undefined ? { transport: options.transport } : {}),
        ...(options.multipartTransport !== undefined
          ? { multipartTransport: options.multipartTransport }
          : {}),
      });
      await startPollerForBot(cfg.botId, activeBotClient);
    },

    async connectBot({ token }): Promise<ConnectBotResult> {
      if (!isSafeStorageStrongEnough(options.safeStorage)) {
        return {
          ok: false,
          code: 'ENCRYPTION_UNAVAILABLE',
          message:
            'OS-level secret encryption is unavailable (or Linux basic_text is active); refusing to store a Telegram bot token in plaintext.',
        };
      }
      if (localOnly) {
        return {
          ok: false,
          code: 'LOCAL_ONLY_POLICY',
          message: 'Disable local-only privacy mode before connecting a Telegram bot.',
        };
      }

      const trimmedToken = token.trim();
      if (!isValidBotTokenFormat(trimmedToken)) {
        return {
          ok: false,
          code: 'INVALID_TOKEN',
          message: 'Bot token format is invalid. Paste a dedicated BotFather token.',
        };
      }

      // Acquire ownership check before making live polling commitments if an unexpired lock belongs to another instance.
      const existingBefore = options.stateStore.getBotConfig(options.profileId);
      if (options.stateStore.isOwnerLockHeldByOther(options.profileId, ownerLockId)) {
        return {
          ok: false,
          code: 'BOT_ALREADY_OWNED',
          message: 'Another JOY Media instance already owns this Telegram bot in this profile.',
        };
      }

      let candidateClient: TelegramBotClient;
      try {
        candidateClient = createTelegramBotClient({
          token: trimmedToken,
          ...(options.transport !== undefined ? { transport: options.transport } : {}),
          ...(options.multipartTransport !== undefined
            ? { multipartTransport: options.multipartTransport }
            : {}),
        });
      } catch {
        return {
          ok: false,
          code: 'INVALID_TOKEN',
          message: 'Bot token format is invalid.',
        };
      }

      let profile;
      let webhook;
      try {
        profile = await candidateClient.getMe();
        webhook = await candidateClient.getWebhookInfo();
      } catch (error) {
        const message = stripTelegramSecrets(
          error instanceof Error ? error.message : 'Unable to reach Telegram Bot API.',
          [trimmedToken],
        );
        if (error instanceof TelegramBotError && error.code === 'UNAUTHORIZED') {
          return { ok: false, code: 'UNAUTHORIZED', message };
        }
        return { ok: false, code: 'NETWORK_ERROR', message };
      }

      if (!profile.isBot || !profile.username) {
        return {
          ok: false,
          code: 'BOT_MISSING_USERNAME',
          message: 'Dedicated BotFather bot must have a public username for pairing links.',
        };
      }

      if (webhook.url.trim().length > 0) {
        return {
          ok: false,
          code: 'WEBHOOK_PRESENT',
          message:
            'This bot already has a webhook configured. Create a dedicated bot with BotFather; JOY will not delete an existing webhook.',
        };
      }

      // Stop any prior poller before mutating state
      stopPollingInternal();
      recovery.invalidateForRevocation();
      pairing.cancelPending();
      activeRouter?.invalidateAllCallbacks();
      activeRouter?.clearSavedReplies();

      const fingerprint = sha256Fingerprint(trimmedToken);
      const tokenReplaced =
        existingBefore?.tokenFingerprint !== undefined &&
        existingBefore.tokenFingerprint !== fingerprint;

      await options.secretStore.set(secretHandleId, trimmedToken);
      activeTokenForRedaction = trimmedToken;
      activeBotClient = candidateClient;

      if (
        tokenReplaced ||
        (existingBefore?.botId !== undefined && existingBefore.botId !== profile.id)
      ) {
        options.stateStore.rotateBotConfig({
          profileId: options.profileId,
          botId: profile.id,
          botUsername: profile.username,
          botFirstName: profile.firstName,
          secretHandleId,
          tokenFingerprint: fingerprint,
          enabled: true,
        });
      } else {
        options.stateStore.saveBotConfig({
          profileId: options.profileId,
          enabled: true,
          paused: false,
          botId: profile.id,
          botUsername: profile.username,
          botFirstName: profile.firstName,
          secretHandleId,
          tokenFingerprint: fingerprint,
        });
      }

      const recoveryReport = reconcileInterruptedUpdates(options.stateStore, profile.id);
      const started = await startPollerForBot(profile.id, candidateClient);
      if (!started.ok) {
        // Roll back enabled state so a failed poller startup never leaves the bot marked enabled.
        options.stateStore.setEnabled(options.profileId, false);
        activeBotClient = undefined;
        activeRouter = undefined;
        emitStatus();
        return {
          ok: false,
          code: started.code === 'BOT_ALREADY_OWNED' ? 'BOT_ALREADY_OWNED' : 'NETWORK_ERROR',
          message: started.message,
        };
      }

      return {
        ok: true,
        bot: { id: profile.id, username: profile.username, firstName: profile.firstName },
        tokenReplaced,
        recovery: recoveryReport,
      };
    },

    pause(): void {
      stopPollingInternal();
      options.stateStore.setPaused(options.profileId, true, 'manual');
      options.stateStore.releaseOwnerLock(options.profileId, ownerLockId);
      recovery.clearBinding();
      activeRouter?.invalidateAllCallbacks();
      emitStatus();
    },

    async resume(): Promise<{ readonly ok: boolean; readonly message?: string }> {
      if (resumeInFlight !== undefined) {
        return resumeInFlight;
      }
      const runResume = async (): Promise<{ readonly ok: boolean; readonly message?: string }> => {
        const cfg = options.stateStore.getBotConfig(options.profileId);
        if (localOnly || cfg?.localOnly === true) {
          return { ok: false, message: 'Local-only privacy mode is active.' };
        }
        if (!cfg?.enabled || cfg.botId === undefined) {
          return { ok: false, message: 'No Telegram bot is connected.' };
        }
        if (activePoller?.isRunning() === true) {
          if (cfg.paused) {
            options.stateStore.setPaused(options.profileId, false);
            emitStatus();
          }
          return { ok: true };
        }
        const previousPauseReason = cfg.pauseReason ?? 'manual';
        options.stateStore.setPaused(options.profileId, false);
        if (activeBotClient === undefined) {
          await this.startIfEnabled();
          if (activePoller?.isRunning() === true) {
            return { ok: true };
          }
          options.stateStore.setPaused(options.profileId, true, previousPauseReason);
          emitStatus();
          return {
            ok: false,
            ...(lastError?.message !== undefined ? { message: lastError.message } : {}),
          };
        }
        const started = await startPollerForBot(cfg.botId, activeBotClient);
        if (!started.ok) {
          options.stateStore.setPaused(options.profileId, true, previousPauseReason);
          emitStatus();
          return { ok: false, message: started.message };
        }
        return { ok: true };
      };
      resumeInFlight = runResume().finally(() => {
        resumeInFlight = undefined;
      });
      return resumeInFlight;
    },

    async disconnect(): Promise<void> {
      stopPollingInternal();
      rejectAllPendingEditorRequests('STALE_GENERATION', 'Telegram bot was disconnected.');
      recovery.invalidateForRevocation();
      pairing.cancelPending();
      activeRouter?.invalidateAllCallbacks();
      activeRouter?.clearSavedReplies();
      activeRouter = undefined;
      activeBotClient = undefined;
      lastError = undefined;
      recentVerifiedExports.length = 0;

      await options.secretStore.delete(secretHandleId);
      options.stateStore.disconnectBot(options.profileId);
      emitStatus();
    },

    async shutdown(): Promise<void> {
      stopPollingInternal();
      rejectAllPendingEditorRequests('NOT_REGISTERED', 'Application is shutting down.');
      options.stateStore.invalidatePendingEditProposals(options.profileId, 'expired');
      recovery.invalidateForEditorLoss();
      pairing.dispose();
      activeRouter?.invalidateAllCallbacks();
      activeRouter?.clearSavedReplies();
      options.stateStore.releaseOwnerLock(options.profileId, ownerLockId);
      registeredEditor = undefined;
    },

    setLocalOnlyPolicy(nextLocalOnly: boolean): void {
      const existing = options.stateStore.getBotConfig(options.profileId);
      const alreadySynced =
        localOnly === nextLocalOnly &&
        existing !== undefined &&
        existing.localOnly === nextLocalOnly &&
        (!nextLocalOnly || activePoller === undefined);
      localOnly = nextLocalOnly;
      options.stateStore.setLocalOnly(options.profileId, nextLocalOnly);
      if (localOnly) {
        stopPollingInternal();
        rejectAllPendingEditorRequests('STALE_GENERATION', 'Local-only privacy mode enabled.');
        recovery.invalidateForRevocation();
        activeRouter?.invalidateAllCallbacks();
        activeRouter?.clearSavedReplies();
        activeRouter?.clearInFlightTurns();
        recentVerifiedExports.length = 0;
        options.stateStore.releaseOwnerLock(options.profileId, ownerLockId);
      }
      if (!alreadySynced) {
        emitStatus();
      }
    },

    onSystemSuspend(): void {
      stopPollingInternal();
      recovery.invalidateForSystemSleep();
      activeRouter?.invalidateAllCallbacks();
      options.stateStore.releaseOwnerLock(options.profileId, ownerLockId);
      emitStatus();
    },

    async onSystemResume(): Promise<void> {
      recovery.markSystemResumed();
      await this.startIfEnabled();
      emitStatus();
    },

    onLocalSessionSwitched(): void {
      recovery.invalidateForLocalSwitch();
      activeRouter?.invalidateAllCallbacks();
      emitStatus();
    },

    beginPairing(): BeginChallengeResult {
      const cfg = options.stateStore.getBotConfig(options.profileId);
      if (!cfg?.enabled || !cfg.botUsername) {
        return {
          ok: false,
          code: 'INVALID_BOT_USERNAME',
          message: 'Connect a dedicated BotFather bot first.',
        };
      }
      const res = pairing.beginChallenge({ botUsername: cfg.botUsername });
      emitStatus();
      return res;
    },

    confirmPairing({ challengeId, confirmationCode }): ConfirmPairingResult {
      const cfg = options.stateStore.getBotConfig(options.profileId);
      if (!cfg?.botId) {
        return {
          ok: false,
          code: 'NO_PENDING_PAIRING',
          message: 'No Telegram bot is connected.',
        };
      }
      const result = pairing.confirmPairing(challengeId, confirmationCode);
      if (result.ok) {
        // Atomically replace pairing identity and revoke any prior account's grants in SQLite,
        // and immediately clear all in-memory bindings, callbacks, cached replies, and in-flight turns.
        rejectAllPendingEditorRequests('STALE_GENERATION', 'Telegram pairing changed.');
        recovery.invalidateForRevocation();
        activeRouter?.invalidateAllCallbacks();
        activeRouter?.clearSavedReplies();
        activeRouter?.clearInFlightTurns();
        options.stateStore.savePairing({
          profileId: options.profileId,
          botId: cfg.botId,
          chatId: result.pairing.chatId,
          senderId: result.pairing.senderId,
          senderLabel: result.pairing.senderLabel,
        });
        emitStatus();
      }
      return result;
    },

    cancelPairing(): void {
      pairing.cancelPending();
      emitStatus();
    },

    revokePairing(): boolean {
      const revoked = options.stateStore.revokePairing(options.profileId);
      rejectAllPendingEditorRequests('STALE_GENERATION', 'Telegram pairing was revoked.');
      recovery.invalidateForRevocation();
      activeRouter?.invalidateAllCallbacks();
      activeRouter?.clearSavedReplies();
      activeRouter?.clearInFlightTurns();
      recentVerifiedExports.length = 0;
      emitStatus();
      return revoked;
    },

    shareSession(
      input: Omit<SaveTelegramSessionGrantInput, 'profileId'>,
    ): TelegramSessionGrantRecord {
      const prevGen = options.stateStore.getBotConfig(options.profileId)?.grantGeneration ?? 1;
      const saved = options.stateStore.saveSessionGrant({
        ...input,
        profileId: options.profileId,
      });
      const nextGen =
        options.stateStore.getBotConfig(options.profileId)?.grantGeneration ?? prevGen;
      if (nextGen !== prevGen) {
        options.stateStore.invalidatePendingEditProposals(options.profileId, 'cancelled');
        recovery.invalidateForRevocation();
        activeRouter?.invalidateAllCallbacks();
      }
      emitStatus();
      return saved;
    },

    promoteAcpGrantToExact(
      grantId: string,
      promotion: {
        readonly bindingRefId: string;
        readonly bindingRevision: number;
        readonly modelId?: string | undefined;
      },
    ): TelegramSessionGrantRecord | undefined {
      const updated = options.stateStore.promoteAcpGrantToExact(
        options.profileId,
        grantId,
        promotion,
      );
      if (updated !== undefined) {
        recovery.updateLiveBindingContinuationMode(grantId, 'exact');
        emitStatus();
      }
      return updated;
    },

    revokeSessionGrant(grantId: string): boolean {
      const existingGrant = options.stateStore.getSessionGrant(grantId);
      const revoked = options.stateStore.revokeSessionGrant(options.profileId, grantId);
      if (revoked) {
        if (existingGrant !== undefined) {
          for (let i = recentVerifiedExports.length - 1; i >= 0; i -= 1) {
            const item = recentVerifiedExports[i]!;
            if (
              item.catalogProjectId === existingGrant.catalogProjectId &&
              item.timelineProjectId === existingGrant.timelineProjectId
            ) {
              recentVerifiedExports.splice(i, 1);
            }
          }
        }
        options.stateStore.invalidatePendingEditProposals(options.profileId, 'cancelled', {
          grantId,
        });
        cancelActiveRemoteAcpRuns(grantId);
        const current = recovery.getLiveBinding();
        if (current?.grantId === grantId) {
          recovery.invalidateForRevocation();
        }
        activeRouter?.invalidateAllCallbacks();
        emitStatus();
      }
      return revoked;
    },

    listSessionGrants(projectScope?: {
      readonly catalogProjectId: string;
      readonly timelineProjectId: string;
    }): readonly TelegramSessionGrantRecord[] {
      if (projectScope !== undefined) {
        return options.stateStore.listActiveGrantsForProject(
          options.profileId,
          projectScope.catalogProjectId,
          projectScope.timelineProjectId,
        );
      }
      return options.stateStore.listActiveGrants(options.profileId);
    },

    registerEditor(input: RegisterEditorInput): RegisterEditorResult {
      if (!isTrustedEditorSender(input)) {
        return {
          ok: false,
          code: 'UNTRUSTED_FRAME',
          message: 'Only the trusted main editor frame may register for Telegram continuation.',
        };
      }
      rejectAllPendingEditorRequests('STALE_GENERATION', 'Editor window re-registered.');
      recovery.invalidateForEditorLoss();
      activeRouter?.invalidateAllCallbacks();
      editorGeneration += 1;
      registeredEditor = {
        windowId: input.windowId,
        frameId: input.frameId,
        origin: input.origin,
        generation: editorGeneration,
        sendRequest: input.sendRequest,
      };
      emitStatus();
      return { ok: true, editorGeneration };
    },

    unregisterEditor(windowId?: number): void {
      if (
        windowId !== undefined &&
        registeredEditor !== undefined &&
        registeredEditor.windowId !== windowId
      ) {
        return;
      }
      if (
        registeredEditor === undefined &&
        pendingEditorRequests.size === 0 &&
        inFlightEditorTurns.size === 0 &&
        recovery.getLiveBinding() === undefined
      ) {
        return;
      }
      registeredEditor = undefined;
      editorGeneration += 1;
      rejectAllPendingEditorRequests('NOT_REGISTERED', 'Editor window closed or navigated.');
      recovery.invalidateForEditorLoss();
      activeRouter?.invalidateAllCallbacks();
      emitStatus();
    },

    receiveEditorOutcome(sender: EditorSenderIdentity, rawOutcome: unknown): boolean {
      if (!isTrustedEditorSender(sender)) return false;
      if (!isValidChannelOutcome(rawOutcome)) return false;

      const pending = pendingEditorRequests.get(rawOutcome.requestId);
      if (pending !== undefined) {
        if (
          pending.windowId !== sender.windowId ||
          pending.frameId !== sender.frameId ||
          pending.editorGeneration !== rawOutcome.editorGeneration ||
          registeredEditor === undefined ||
          registeredEditor.generation !== rawOutcome.editorGeneration
        ) {
          return false;
        }
        clearTimeout(pending.timer);
        pendingEditorRequests.delete(rawOutcome.requestId);

        // Two-phase async prompt lifecycle: if the editor accepts the prompt immediately,
        // keep a correlated in-flight record so the deferred `prompt-completed` (or terminal
        // `refused`) outcome can be delivered while polling stays responsive for /status & /stop!
        if (rawOutcome.kind === 'prompt-accepted') {
          const cfg = options.stateStore.getBotConfig(options.profileId);
          const activePairing =
            cfg?.botId !== undefined
              ? options.stateStore.getActivePairing(options.profileId, cfg.botId)
              : undefined;
          inFlightEditorTurns.set(rawOutcome.requestId, {
            requestId: rawOutcome.requestId,
            windowId: sender.windowId,
            frameId: sender.frameId,
            editorGeneration: rawOutcome.editorGeneration,
            grantGeneration: cfg?.grantGeneration ?? 1,
            ...(activePairing !== undefined ? { pairingId: activePairing.pairingId } : {}),
            bindingId: rawOutcome.bindingId,
            runId: rawOutcome.runId,
          });
        }

        pending.resolve(rawOutcome);
        return true;
      }

      // Deferred turn progress/completion for an already-accepted prompt
      const inFlight = inFlightEditorTurns.get(rawOutcome.requestId);
      if (inFlight === undefined) {
        // Allow a late `reply-saved` durability signal after `/detach` or revocation to update
        // main's journal truthfully WITHOUT ever delivering a reply to the detached/revoked chat!
        if (rawOutcome.kind === 'prompt-accepted' && rawOutcome.stage === 'reply-saved') {
          const detached = detachedEditorTurns.get(rawOutcome.requestId);
          if (
            detached !== undefined &&
            nowMs() <= detached.expiresAtMs &&
            detached.correlation.windowId === sender.windowId &&
            detached.correlation.frameId === sender.frameId &&
            detached.correlation.editorGeneration === rawOutcome.editorGeneration
          ) {
            detachedEditorTurns.delete(rawOutcome.requestId);
            activeRouter?.recordDetachedReplySaved(rawOutcome.requestId, rawOutcome);
            return true;
          }
        }
        return false;
      }
      const cfgNow = options.stateStore.getBotConfig(options.profileId);
      const activePairingNow =
        cfgNow?.botId !== undefined
          ? options.stateStore.getActivePairing(options.profileId, cfgNow.botId)
          : undefined;
      if (
        inFlight.windowId !== sender.windowId ||
        inFlight.frameId !== sender.frameId ||
        inFlight.editorGeneration !== rawOutcome.editorGeneration ||
        registeredEditor === undefined ||
        registeredEditor.generation !== rawOutcome.editorGeneration
      ) {
        inFlightEditorTurns.delete(rawOutcome.requestId);
        return false;
      }
      if (
        (cfgNow?.grantGeneration ?? 1) !== inFlight.grantGeneration ||
        (inFlight.pairingId !== undefined && activePairingNow?.pairingId !== inFlight.pairingId)
      ) {
        inFlightEditorTurns.delete(rawOutcome.requestId);
        if (rawOutcome.kind === 'prompt-accepted' && rawOutcome.stage === 'reply-saved') {
          activeRouter?.recordDetachedReplySaved(rawOutcome.requestId, rawOutcome);
          return true;
        }
        return false;
      }
      if (
        rawOutcome.kind !== 'prompt-accepted' &&
        rawOutcome.kind !== 'prompt-completed' &&
        rawOutcome.kind !== 'edit-proposed' &&
        rawOutcome.kind !== 'refused'
      ) {
        return false;
      }
      if (
        (rawOutcome.kind === 'prompt-completed' || rawOutcome.kind === 'edit-proposed') &&
        (rawOutcome.bindingId !== inFlight.bindingId || rawOutcome.runId !== inFlight.runId)
      ) {
        return false;
      }
      if (rawOutcome.kind !== 'prompt-accepted') {
        inFlightEditorTurns.delete(rawOutcome.requestId);
      }
      void activeRouter
        ?.handleAsyncTurnOutcome(rawOutcome)
        .then(() => {
          emitStatus();
        })
        .catch(() => {
          emitStatus();
        });
      return true;
    },

    authorizeRemoteAcpExecution(
      sender: EditorSenderIdentity,
      request: TelegramRemoteAcpExecuteRequest,
    ): AuthorizeRemoteAcpExecutionResult {
      if (!isTrustedEditorSender(sender)) {
        return {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'Remote ACP execution requires the trusted desktop editor frame.',
        };
      }
      if (localOnly) {
        return {
          ok: false,
          code: 'LOCAL_ONLY_POLICY',
          message: 'Local-only privacy mode blocks Telegram ACP execution.',
        };
      }
      const cfg = options.stateStore.getBotConfig(options.profileId);
      if (!cfg?.enabled || cfg.paused || cfg.localOnly || cfg.botId === undefined) {
        return {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'Telegram gateway is disabled or paused.',
        };
      }
      const activePairing = options.stateStore.getActivePairing(options.profileId, cfg.botId);
      if (activePairing === undefined) {
        return {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'No confirmed Telegram pairing exists.',
        };
      }
      const editor = registeredEditor;
      if (
        editor === undefined ||
        editor.windowId !== sender.windowId ||
        editor.frameId !== sender.frameId ||
        editor.generation !== request.editorGeneration
      ) {
        return {
          ok: false,
          code: 'STALE_GENERATION',
          message: 'Editor registration changed before ACP execution.',
        };
      }
      if (cfg.grantGeneration !== request.grantGeneration) {
        return {
          ok: false,
          code: 'STALE_GENERATION',
          message: 'Session share generation changed before ACP execution.',
        };
      }

      const ticket = pendingPromptTickets.get(request.requestId);
      if (ticket === undefined || ticket.consumed) {
        return {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'No unused Telegram prompt authorization exists for this request.',
        };
      }
      if (nowMs() > ticket.expiresAtMs) {
        pendingPromptTickets.delete(request.requestId);
        return {
          ok: false,
          code: 'STALE_GENERATION',
          message: 'Telegram prompt authorization expired.',
        };
      }
      if (
        ticket.windowId !== sender.windowId ||
        ticket.frameId !== sender.frameId ||
        ticket.editorGeneration !== request.editorGeneration ||
        ticket.grantGeneration !== request.grantGeneration ||
        ticket.bindingId !== request.bindingId ||
        ticket.grantId !== request.grantId ||
        ticket.promptText !== request.promptText ||
        (ticket.pairingId !== undefined && ticket.pairingId !== activePairing.pairingId)
      ) {
        return {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'Remote ACP request does not match the authenticated Telegram prompt.',
        };
      }

      const liveBinding = recovery.getLiveBinding();
      if (
        liveBinding === undefined ||
        liveBinding.bindingId !== request.bindingId ||
        liveBinding.grantId !== request.grantId ||
        liveBinding.editorGeneration !== request.editorGeneration ||
        liveBinding.grantGeneration !== request.grantGeneration ||
        (liveBinding.pairingId !== undefined && liveBinding.pairingId !== activePairing.pairingId)
      ) {
        return {
          ok: false,
          code: 'STALE_GENERATION',
          message: 'Telegram conversation binding is no longer active.',
        };
      }

      const grant = options.stateStore.getActiveGrantForCurrentPairing(
        options.profileId,
        request.grantId,
      );
      if (
        grant === undefined ||
        grant.catalogProjectId !== request.catalogProjectId ||
        grant.timelineProjectId !== request.timelineProjectId ||
        grant.sessionId !== request.sessionId
      ) {
        return {
          ok: false,
          code: 'GRANT_REVOKED',
          message: 'Telegram share grant is revoked or does not match this project session.',
        };
      }

      if (
        !isApprovedAcpModelRoute(grant.approvedRoute) ||
        (grant.approvedRoute.policy !== 'replies-only' &&
          grant.approvedRoute.policy !== 'timeline-editing')
      ) {
        return {
          ok: false,
          code: 'MODEL_UNAVAILABLE',
          message: 'This shared conversation is not authorized for remote ACP continuation.',
        };
      }

      let validatedSnapshotJson: string | undefined;
      if (request.compositionSnapshotJson !== undefined) {
        if (grant.approvedRoute.policy !== 'timeline-editing') {
          return {
            ok: false,
            code: 'UNAUTHORIZED',
            message: 'Replies-only grants do not accept composition snapshots.',
          };
        }
        validatedSnapshotJson = validateTelegramCompositionSnapshotJson(
          request.compositionSnapshotJson,
        );
        if (validatedSnapshotJson === undefined) {
          return {
            ok: false,
            code: 'UNAUTHORIZED',
            message: 'Invalid or unsafe composition snapshot payload.',
          };
        }
      }

      const isBtwRequest = request.promptText.startsWith('[BTW side question');
      if (
        !isBtwRequest &&
        grant.approvedRoute.continuationMode === 'exact' &&
        request.historyContextText !== undefined
      ) {
        return {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'Exact-resume ACP grants do not accept history-mode fallback context.',
        };
      }

      // Single-use: consume the prompt ticket immediately!
      ticket.consumed = true;
      pendingPromptTickets.delete(request.requestId);

      const pinnedRoute = grant.approvedRoute;
      const pinnedBotId = cfg.botId;
      const pinnedPairingId = activePairing.pairingId;

      const trackedRun: TrackedRemoteAcpRun = {
        requestId: request.requestId,
        bindingId: request.bindingId,
        grantId: request.grantId,
        runId: request.runId,
        epoch: request.epoch,
        conversationId: request.conversationId,
        agentId: pinnedRoute.acpAgentId,
        windowId: sender.windowId,
        frameId: sender.frameId,
        editorGeneration: request.editorGeneration,
        grantGeneration: request.grantGeneration,
        pairingId: pinnedPairingId,
      };
      activeRemoteAcpRuns.set(request.requestId, trackedRun);

      const isStillAuthorized = (): boolean => {
        if (localOnly) return false;
        const latestCfg = options.stateStore.getBotConfig(options.profileId);
        if (
          !latestCfg?.enabled ||
          latestCfg.paused ||
          latestCfg.localOnly ||
          latestCfg.botId !== pinnedBotId ||
          latestCfg.grantGeneration !== request.grantGeneration
        ) {
          return false;
        }
        const latestPairing = options.stateStore.getActivePairing(options.profileId, pinnedBotId);
        if (latestPairing === undefined || latestPairing.pairingId !== pinnedPairingId) {
          return false;
        }
        if (
          registeredEditor === undefined ||
          registeredEditor.windowId !== sender.windowId ||
          registeredEditor.frameId !== sender.frameId ||
          registeredEditor.generation !== request.editorGeneration
        ) {
          return false;
        }
        const latestBinding = recovery.getLiveBinding();
        if (
          latestBinding === undefined ||
          latestBinding.bindingId !== request.bindingId ||
          latestBinding.grantId !== request.grantId
        ) {
          return false;
        }
        const latestGrant = options.stateStore.getActiveGrantForCurrentPairing(
          options.profileId,
          request.grantId,
        );
        return latestGrant !== undefined && isApprovedAcpModelRoute(latestGrant.approvedRoute);
      };

      return {
        ok: true,
        execution: {
          profileId: options.profileId,
          requestId: request.requestId,
          grantId: request.grantId,
          bindingId: request.bindingId,
          runId: request.runId,
          epoch: request.epoch,
          catalogProjectId: request.catalogProjectId,
          timelineProjectId: request.timelineProjectId,
          sessionId: request.sessionId,
          conversationId: request.conversationId,
          promptText: request.promptText,
          ...(request.historyContextText !== undefined
            ? { historyContextText: request.historyContextText }
            : {}),
          ...(validatedSnapshotJson !== undefined
            ? { compositionSnapshotJson: validatedSnapshotJson }
            : {}),
          approvedRoute: pinnedRoute,
          isStillAuthorized,
        },
      };
    },

    authorizeRemoteAcpCancel(
      sender: EditorSenderIdentity,
      request: TelegramRemoteAcpCancelRequest,
    ): ActiveRemoteAcpRunRef | undefined {
      if (!isTrustedEditorSender(sender)) return undefined;
      const run = activeRemoteAcpRuns.get(request.requestId);
      if (run === undefined) return undefined;
      if (
        run.windowId !== sender.windowId ||
        run.frameId !== sender.frameId ||
        run.editorGeneration !== request.editorGeneration ||
        run.bindingId !== request.bindingId ||
        run.runId !== request.runId ||
        run.epoch !== request.epoch
      ) {
        return undefined;
      }
      return run;
    },

    completeRemoteAcpExecution(requestId: string): void {
      activeRemoteAcpRuns.delete(requestId);
    },

    async reconcileProjectJournal(projectScope?: {
      readonly catalogProjectId?: string;
      readonly timelineProjectId?: string;
    }): Promise<CrashRecoveryReport> {
      const cfg = options.stateStore.getBotConfig(options.profileId);
      if (cfg?.botId === undefined) {
        return {
          interruptedCount: 0,
          deliveryUncertainCount: 0,
          savedReplyPendingCount: 0,
          deferredUnavailableCount: 0,
          reconciledCount: 0,
        };
      }
      return reconcileJournalWithProjectStore(options.stateStore, cfg.botId, {
        profileId: options.profileId,
        ...(options.inspectProjectSession !== undefined
          ? { inspectProjectSession: options.inspectProjectSession }
          : {}),
        ...(projectScope !== undefined ? { projectScope } : {}),
        includeStartupCrashSweep: false,
        excludeUpdateIds: collectActiveUpdateIds(),
      });
    },

    async decideEditProposalFromDesktop(input: {
      readonly proposalId: string;
      readonly decision: 'approve' | 'reject';
    }): Promise<EditProposalDecisionResult> {
      return decideProposalInternal({
        proposalId: input.proposalId,
        decision: input.decision,
        decisionSurface: 'desktop',
      });
    },

    async updateCodingProgress(input: {
      readonly bindingId: string;
      readonly messageId?: number;
      readonly text: string;
      readonly html?: string;
      readonly includeStopButton?: boolean;
    }): Promise<number | undefined> {
      if (activeRouter === undefined) return input.messageId;
      const cfg = options.stateStore.getBotConfig(options.profileId);
      const activePairing =
        cfg?.botId !== undefined
          ? options.stateStore.getActivePairing(options.profileId, cfg.botId)
          : undefined;
      if (activePairing === undefined) return input.messageId;
      return activeRouter.updateTurnProgress({
        chatId: activePairing.chatId,
        bindingId: input.bindingId,
        ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
        text: input.text,
        ...(input.html !== undefined ? { html: input.html } : {}),
        ...(input.includeStopButton !== undefined
          ? { includeStopButton: input.includeStopButton }
          : {}),
      });
    },

    async sendCodingApprovalCard(input: {
      readonly bindingId: string;
      readonly grantId: string;
      readonly request: PendingCodingApprovalRequest;
    }): Promise<boolean> {
      if (activeRouter === undefined) return false;
      const cfg = options.stateStore.getBotConfig(options.profileId);
      const activePairing =
        cfg?.botId !== undefined
          ? options.stateStore.getActivePairing(options.profileId, cfg.botId)
          : undefined;
      if (activePairing === undefined) return false;
      return activeRouter.sendCodingApprovalCard({
        chatId: activePairing.chatId,
        senderId: activePairing.senderId,
        bindingId: input.bindingId,
        grantId: input.grantId,
        request: input.request,
      });
    },

    getApprovalModeForBinding(bindingId: string): TelegramApprovalMode {
      const live = recovery.getLiveBinding();
      if (live === undefined || live.bindingId !== bindingId) return 'off';
      return live.approvalMode;
    },

    updateLiveTasks(grantId: string, tasks: readonly LiveTaskItem[]): void {
      recovery.updateLiveBindingMetadata(grantId, { tasks });
    },

    clearLiveTasksForProject(projectScope: {
      readonly catalogProjectId: string;
      readonly timelineProjectId: string;
    }): number {
      const grants = options.stateStore.listActiveGrantsForProject(
        options.profileId,
        projectScope.catalogProjectId,
        projectScope.timelineProjectId,
      );
      let cleared = 0;
      for (const grant of grants) {
        recovery.updateLiveBindingMetadata(grant.grantId, { tasks: [] });
        cleared += 1;
      }
      return cleared;
    },

    deliverVerifiedExport,

    getStatus,

    async processUpdateForTesting(
      update: TelegramUpdate,
      context?: { readonly batchMaxUpdateId?: number },
    ): Promise<PollerUpdateDisposition> {
      if (activeRouter === undefined) {
        throw new Error('TelegramGateway has no active router (bot not connected).');
      }
      return activeRouter.handleUpdate(update, context);
    },
  };
}

export type { ApprovedModelRoute };
