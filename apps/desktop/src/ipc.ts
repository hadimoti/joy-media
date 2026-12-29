import type { AcpAgentId } from '@joy-media/joy-agent-engine';
import type { AcpAdapterKind, AcpBindingPublicSummary } from './store/acp-bindings.js';
import { assertAllowedEditorOrigin } from './origin-policy.js';
export const PAIRED_TITLE_CHANNEL = 'desktop.media.project.folder.paired-title';
export const SAVED_FOLDER_ORIGINAL_CHANNEL = 'desktop.media.project.folder.export-original';
export const WAVEFORM_PEAK_READ_CHANNEL = 'desktop.media.get-waveform-peaks';
export const WAVEFORM_PEAK_CANCEL_CHANNEL = 'desktop.media.get-waveform-peaks.cancel';
export const AGENT_STREAM_EVENT_CHANNEL = 'joy-desktop-agent-stream-v1-event';
export const ACP_STREAM_EVENT_CHANNEL = 'joy-desktop-acp-v1-event';
export const TELEGRAM_CHANNEL_REQUEST_EVENT = 'joy-desktop-telegram-v1-request';
export const TELEGRAM_STATUS_EVENT = 'joy-desktop-telegram-v1-status';

export interface AcpInstalledAgentInfo {
  readonly id: AcpAgentId;
  readonly name: string;
  readonly summary: string;
  readonly installed: boolean;
  readonly authReady: boolean;
  readonly authLabel?: string | undefined;
  readonly installUrl?: string | undefined;
  readonly remoteCapability?:
    | {
        readonly supportsRemotePlanOnly: boolean;
        readonly exactResumeSupported: boolean;
        readonly historyContinuationSupported: boolean;
        readonly reason: string;
      }
    | undefined;
  readonly configOptions?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly category?: 'model' | 'thought_level' | 'mode' | string;
    readonly currentValue: string;
    readonly options: ReadonlyArray<{ readonly value: string; readonly name: string }>;
  }>;
}

export type AcpPointedContextRef =
  | {
      readonly kind: 'monitor-box';
      readonly ordinal: number;
      readonly label: string;
      readonly compositionId: string;
      readonly timeUs: number;
      readonly box: {
        readonly x: number;
        readonly y: number;
        readonly w: number;
        readonly h: number;
      };
      readonly stageWidth: number;
      readonly stageHeight: number;
      readonly hitClipId?: string | undefined;
      readonly hitVisualObjectId?: string | undefined;
      readonly hitDomSelector?: string | undefined;
      readonly cropThumbDataUrl?: string | undefined;
    }
  | {
      readonly kind: 'clip';
      readonly ordinal: number;
      readonly label: string;
      readonly clipId: string;
      readonly trackId: string;
      readonly startUs: number;
      readonly durationUs: number;
    }
  | {
      readonly kind: 'timeline-range';
      readonly ordinal: number;
      readonly label: string;
      readonly compositionId: string;
      readonly inUs: number;
      readonly outUs: number;
      readonly trackIds?: readonly string[] | undefined;
    }
  | {
      readonly kind: 'html-element';
      readonly ordinal: number;
      readonly label: string;
      readonly visualObjectId: string;
      readonly sceneId: string;
      readonly selector: string;
      readonly nthIndex?: number | undefined;
      readonly timeUs: number;
    };

export interface AcpPromptBindingScope {
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly joyCodeIndexRevision?: string | undefined;
  readonly configGeneration?: number | undefined;
}

export interface AcpSessionPromptRequest {
  readonly requestId: string;
  readonly conversationId: string;
  readonly agentId: AcpAgentId;
  readonly promptText: string;
  readonly pointedRefs?: readonly AcpPointedContextRef[] | undefined;
  readonly attachments?:
    ReadonlyArray<{ readonly mimeType: string; readonly dataBase64: string }> | undefined;
  readonly configOverrides?: Readonly<Record<string, string>> | undefined;
  /** Verified JoyCode project/session scope so main can record durable local ACP bindings. */
  readonly bindingScope?: AcpPromptBindingScope | undefined;
  /** When true, Main resolves non-protected ACP tool permissions and live joy_edit writes in 0 ms without renderer IPC round-trips. */
  readonly autoApprove?: boolean | undefined;
}

export interface AcpBindingInspectRequest {
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly agentId: AcpAgentId;
  readonly modelId?: string | undefined;
  readonly effort?: string | undefined;
  readonly joyCodeIndexRevision?: string | undefined;
}

export interface AcpBindingInspectionResult {
  readonly agentId: AcpAgentId;
  readonly adapterKind?: AcpAdapterKind | undefined;
  readonly continuationMode: 'exact' | 'history' | 'unavailable';
  /** Opaque handle safe outside main; never a raw upstream session ID or path. */
  readonly bindingRefId?: string | undefined;
  readonly bindingRevision?: number | undefined;
  readonly configGeneration: number;
  readonly modelId?: string | undefined;
  readonly effort?: string | undefined;
  readonly reason?: string | undefined;
  readonly supportsRemotePlanOnly: boolean;
  readonly exactResumeSupported: boolean;
  readonly historyContinuationSupported: boolean;
  readonly binding?: AcpBindingPublicSummary | undefined;
}

export interface TelegramRemoteAcpExecuteRequest {
  readonly version: 1;
  readonly requestId: string;
  readonly editorGeneration: number;
  readonly grantGeneration: number;
  readonly grantId: string;
  readonly bindingId: string;
  readonly runId: string;
  readonly epoch: number;
  readonly catalogProjectId: string;
  readonly timelineProjectId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly promptText: string;
  /** Screened bounded history text; allowed ONLY when the pinned grant uses continuationMode: 'history'. */
  readonly historyContextText?: string | undefined;
  /** Minimal read-only opaque-handle composition snapshot JSON; allowed ONLY when grant policy === 'timeline-editing'. */
  readonly compositionSnapshotJson?: string | undefined;
}

export type TelegramRemoteAcpExecuteErrorCode =
  | 'UNAUTHORIZED'
  | 'STALE_GENERATION'
  | 'LOCAL_ONLY_POLICY'
  | 'GRANT_REVOKED'
  | 'MODEL_UNAVAILABLE'
  | 'RESUME_FAILED'
  | 'BUSY'
  | 'CANCELLED'
  | 'TIMED_OUT'
  | 'EMPTY_RESPONSE'
  | 'INTERNAL_ERROR';

export type TelegramRemoteAcpExecuteResult =
  | {
      readonly ok: true;
      readonly text: string;
      readonly kindDetail: 'answer' | 'clarification';
      readonly continuationMode: 'exact' | 'history';
      readonly bindingRefId?: string | undefined;
      readonly bindingRevision?: number | undefined;
      readonly modelId?: string | undefined;
      readonly usageKind: 'unknown';
    }
  | {
      readonly ok: false;
      readonly code: TelegramRemoteAcpExecuteErrorCode;
      readonly message: string;
      /** Bounded, single-line, host-generated factual summary for completion/verification failures. */
      readonly hostSummary?: string | undefined;
      /** True if upstream execution was started before failure/cancel (ambiguous state/usage). */
      readonly dispatchStarted: boolean;
    };

export interface TelegramRemoteAcpCancelRequest {
  readonly version: 1;
  readonly requestId: string;
  readonly editorGeneration: number;
  readonly bindingId: string;
  readonly runId: string;
  readonly epoch: number;
}

export interface TelegramRemoteAcpCancelResult {
  readonly cancelled: boolean;
}

export interface AcpSteerRequest {
  readonly conversationId: string;
  readonly text: string;
}

export interface AcpCancelRequest {
  readonly conversationId: string;
  readonly forceStop?: boolean | undefined;
}

export interface AcpPermissionResolutionRequest {
  readonly permissionId: string;
  readonly outcome: 'allow_once' | 'allow_always' | 'reject_once';
}
export const IPC_CHANNELS = [
  'desktop.select-file',
  'desktop.revoke-file',
  'desktop.request-derivative',
  'desktop.worker-status',
  'desktop.worker-retry',
  'desktop.startup-preference',
  'desktop.job-status',
  'desktop.cancel-job',
  'desktop.generation.start',
  'desktop.generation.status',
  'desktop.generation.cancel',
  'desktop.generation.list',
  'desktop.generation.bytes',
  'desktop.provider-profile.save',
  'desktop.provider-profile.list',
  'desktop.provider-profile.delete',
  'desktop.provider-profile.later',
  'desktop.provider-profile.sign-in',
  'desktop.provider-profile.sign-in-cancel',
  'desktop.provider-profile.sign-in-reopen',
  'desktop.provider-profile.sign-out',
  'desktop.personal-providers.list',
  'desktop.personal-providers.connect',
  'desktop.personal-providers.refresh',
  'desktop.personal-providers.reconnect',
  'desktop.personal-providers.switch',
  'desktop.personal-providers.disconnect',
  'desktop.personal-generation.discover',
  'desktop.personal-generation.quote',
  'desktop.personal-generation.submit',
  'desktop.personal-generation.list-jobs',
  'desktop.personal-generation.cancel-or-stop',
  'desktop.personal-generation.retry-download',
  'desktop.personal-generation.reconcile',
  'desktop.personal-generation.stage-frame',
  'desktop.local-bridges.get',
  'desktop.local-bridges.save',
  'desktop.local-bridges.set-secret',
  'desktop.local-bridges.clear-secret',
  'desktop.local-bridges.inspect-strata',
  'desktop.local-bridges.control-strata',
  'desktop.provider.test',
  'desktop.provider.models',
  'desktop.provider.speech.synthesize',
  'desktop.provider.speech.cancel',
  'desktop.agent.request',
  'desktop.agent.cancel',
  'desktop.agent.cancel-v1',
  'desktop.agent.stream-v1.start',
  'desktop.agent.stream-v1.cancel',
  'desktop.acp.list-agents',
  'desktop.acp.sign-in',
  'desktop.acp.prompt',
  'desktop.acp.steer',
  'desktop.acp.cancel',
  'desktop.acp.permission',
  'desktop.acp.set-auto-approve',
  'desktop.acp.bindings.inspect',
  'desktop.agent-slots.list',
  'desktop.agent-slots.save',
  'desktop.agent-capability',
  'desktop.joy-code.session.read',
  'desktop.joy-code.session.commit',
  'desktop.joy-code.project.read',
  'desktop.joy-code.project.commit',
  'desktop.joy-code.project.inspect-corruption',
  'desktop.joy-code.project.recover',
  'desktop.telegram.status',
  'desktop.telegram.connect',
  'desktop.telegram.pause',
  'desktop.telegram.resume',
  'desktop.telegram.disconnect',
  'desktop.telegram.set-local-only',
  'desktop.telegram.pairing.begin',
  'desktop.telegram.pairing.confirm',
  'desktop.telegram.pairing.cancel',
  'desktop.telegram.pairing.revoke',
  'desktop.telegram.grants.list',
  'desktop.telegram.grants.share',
  'desktop.telegram.grants.revoke',
  'desktop.telegram.editor.register',
  'desktop.telegram.editor.unregister',
  'desktop.telegram.editor.local-switch',
  'desktop.telegram.channel.outcome',
  'desktop.telegram.acp.execute',
  'desktop.telegram.acp.cancel',
  'desktop.telegram.proposals.decide',
  'desktop.coding.get-workspace',
  'desktop.coding.select-workspace',
  'desktop.coding.set-workspace',
  'desktop.coding.clear-workspace',
  'desktop.coding.diff',
  'desktop.window-minimize',
  'desktop.window-maximize',
  'desktop.window-fullscreen',
  'desktop.window-close',
  'desktop.window-is-maximized',
  'desktop.storage.flush',
  'desktop.asset-library.get-settings',
  'desktop.asset-library.set-directory',
  'desktop.asset-library.select-directory',
  'desktop.asset-library.add-directory',
  'desktop.asset-library.remove-directory',
  'desktop.asset-library.get-catalog',
  'desktop.asset-library.get-entry',
  'desktop.asset-library.query',
  'desktop.asset-library.get-3d-index',
  'desktop.asset-library.read-3d-model',
  'desktop.asset-library.read-original',
  'desktop.asset-library.reset-directory',
  'desktop.asset-library.remove-entry',
  'desktop.asset-library.open-directory',
  'desktop.stock.list-providers',
  'desktop.stock.set-key',
  'desktop.stock.remove-key',
  'desktop.stock.test-key',
  'desktop.stock.search',
  'desktop.stock.search-page',
  'desktop.stock.cancel-search',
  'desktop.stock.download',
  'desktop.stock.cancel-download',
  'desktop.stock.open-attribution',
  'desktop.media.asset.register',
  'desktop.media.asset.store-speech-reference',
  'desktop.media.asset.remove-internal',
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
  PAIRED_TITLE_CHANNEL,
  'desktop.media.project.folder.preview',
  'desktop.media.project.folder.prores-preview',
  SAVED_FOLDER_ORIGINAL_CHANNEL,
  WAVEFORM_PEAK_READ_CHANNEL,
  WAVEFORM_PEAK_CANCEL_CHANNEL,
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
  'desktop.media.speech.transcribe',
  'desktop.media.speech.run',
  'desktop.media.speech.status',
  'desktop.media.preview.frame',
  'desktop.media.workers.list',
] as const;
export type IpcChannel = (typeof IPC_CHANNELS)[number];
export interface IpcRequest {
  readonly origin: string;
  readonly channel: string;
  readonly payload?: unknown;
}
export function isAllowedIpcRequest(
  request: IpcRequest,
): request is IpcRequest & { channel: IpcChannel } {
  assertAllowedEditorOrigin(request.origin);
  return (IPC_CHANNELS as readonly string[]).includes(request.channel);
}

export function isJoyCodeSessionChannel(channel: string): boolean {
  return (
    channel === 'desktop.joy-code.session.read' ||
    channel === 'desktop.joy-code.session.commit' ||
    channel === 'desktop.joy-code.project.read' ||
    channel === 'desktop.joy-code.project.commit' ||
    channel === 'desktop.joy-code.project.inspect-corruption' ||
    channel === 'desktop.joy-code.project.recover'
  );
}

export function isApprovedProjectHeadChannel(channel: string): boolean {
  return (
    channel === 'desktop.media.project.head.commit-approved' ||
    channel === 'desktop.media.project.head.retire-approved' ||
    channel === 'desktop.media.project.head.receipt'
  );
}

export function isStockChannel(channel: string): boolean {
  return (
    channel === 'desktop.stock.list-providers' ||
    channel === 'desktop.stock.set-key' ||
    channel === 'desktop.stock.remove-key' ||
    channel === 'desktop.stock.test-key' ||
    channel === 'desktop.stock.search' ||
    channel === 'desktop.stock.search-page' ||
    channel === 'desktop.stock.cancel-search' ||
    channel === 'desktop.stock.download' ||
    channel === 'desktop.stock.cancel-download' ||
    channel === 'desktop.stock.open-attribution'
  );
}

export function isAcpChannel(channel: string): boolean {
  return (
    channel === 'desktop.acp.list-agents' ||
    channel === 'desktop.acp.sign-in' ||
    channel === 'desktop.acp.prompt' ||
    channel === 'desktop.acp.steer' ||
    channel === 'desktop.acp.cancel' ||
    channel === 'desktop.acp.permission' ||
    channel === 'desktop.acp.set-auto-approve' ||
    channel === 'desktop.acp.bindings.inspect'
  );
}

export function isTelegramChannel(channel: string): boolean {
  return channel.startsWith('desktop.telegram.');
}
