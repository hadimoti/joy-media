import { assertAllowedEditorOrigin } from './origin-policy.js';
export const PAIRED_TITLE_CHANNEL = 'desktop.media.project.folder.paired-title';
export const SAVED_FOLDER_ORIGINAL_CHANNEL = 'desktop.media.project.folder.export-original';
export const WAVEFORM_PEAK_READ_CHANNEL = 'desktop.media.get-waveform-peaks';
export const WAVEFORM_PEAK_CANCEL_CHANNEL = 'desktop.media.get-waveform-peaks.cancel';
export const AGENT_STREAM_EVENT_CHANNEL = 'joy-desktop-agent-stream-v1-event';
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
  'desktop.provider.test',
  'desktop.provider.models',
  'desktop.provider.speech.synthesize',
  'desktop.provider.speech.cancel',
  'desktop.agent.request',
  'desktop.agent.cancel',
  'desktop.agent.cancel-v1',
  'desktop.agent.stream-v1.start',
  'desktop.agent.stream-v1.cancel',
  'desktop.agent-slots.list',
  'desktop.agent-slots.save',
  'desktop.agent-capability',
  'desktop.joy-code.session.read',
  'desktop.joy-code.session.commit',
  'desktop.joy-code.project.read',
  'desktop.joy-code.project.commit',
  'desktop.joy-code.project.inspect-corruption',
  'desktop.joy-code.project.recover',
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
