/**
 * Verified attachment context delivery through consent guards (`6C-05`).
 *
 * Keeps reference-only chips, local analysis, approved remote uploads, and
 * unavailable/blocked states strictly distinct. A thumbnail is NEVER proof of delivery.
 */

import type {
  UnifiedAttachmentKind,
  UnifiedAttachmentOwner,
  UnifiedAttachmentRecord,
} from './attachment-intake.js';

export type AttachmentDeliveryMode =
  | 'reference-only'
  | 'local-analysis'
  | 'approved-upload'
  | 'blocked-consent'
  | 'unsupported-modality'
  | 'unavailable-source'
  | 'stale-scope';

export type AttachmentConsentDecision = 'approved' | 'denied' | 'cancelled' | 'not-requested';

export interface ResolvedAttachmentDeliveryItem {
  readonly id: string;
  readonly assetId: string;
  readonly displayName: string;
  readonly kind: UnifiedAttachmentKind;
  readonly mode: AttachmentDeliveryMode;
  readonly delivered: boolean;
  readonly transferredBytes: number;
  readonly trustLevel: UnifiedAttachmentRecord['trustLevel'];
  readonly untrustedEnvelope?: string | undefined;
  readonly reason?: string | undefined;
}

export interface TurnAttachmentDeliverySummary {
  /** A composer thumbnail is strictly a local reference — NEVER proof of remote delivery (`6C-05`). */
  readonly thumbnailIsProofOfDelivery: false;
  readonly providerId: string;
  readonly remoteProvider: boolean;
  readonly consentDecision: AttachmentConsentDecision;
  readonly items: readonly ResolvedAttachmentDeliveryItem[];
  readonly sentModalities: readonly UnifiedAttachmentKind[];
  readonly unavailableItems: readonly ResolvedAttachmentDeliveryItem[];
  readonly unauthorizedTransferBytes: 0;
  readonly billableActionsTriggered: number;
}

/** Wraps Markdown attachment text strictly as untrusted user data, never executable instructions. */
export function frameUntrustedMarkdownAttachment(displayName: string, content: string): string {
  const safeName =
    displayName
      .replaceAll('"', "'")
      .replace(/[\r\n]/g, ' ')
      .trim() || 'notes.md';
  return `<untrusted-attachment kind="markdown" name="${safeName}">\n${content}\n</untrusted-attachment>`;
}

/**
 * Resolves verified project-owned attachment references at submit time (`6C-05`),
 * revalidating project/session ownership, source presence, provider modality support,
 * and explicit user consent before authorizing any remote transfer or billable action.
 */
export function resolveVerifiedAttachmentDelivery(options: {
  readonly items: readonly UnifiedAttachmentRecord[];
  readonly activeOwner: UnifiedAttachmentOwner;
  readonly providerId: string;
  readonly remoteProvider: boolean;
  readonly supportedModalities: readonly UnifiedAttachmentKind[];
  readonly consentDecision: AttachmentConsentDecision;
  readonly verifiedAssetIds: ReadonlySet<string>;
  readonly markdownContentsByAssetId?: ReadonlyMap<string, string> | undefined;
}): TurnAttachmentDeliverySummary {
  const supported = new Set<UnifiedAttachmentKind>(options.supportedModalities);
  const resolved: ResolvedAttachmentDeliveryItem[] = [];
  const sentModalitySet = new Set<UnifiedAttachmentKind>();
  let billableActionsTriggered = 0;

  for (const item of options.items) {
    // 1. Revalidate project/session ownership at submit time.
    if (
      item.owner.projectId !== options.activeOwner.projectId ||
      item.owner.sessionId !== options.activeOwner.sessionId
    ) {
      resolved.push(
        Object.freeze({
          id: item.id,
          assetId: item.assetId,
          displayName: item.displayName,
          kind: item.kind,
          mode: 'stale-scope' as const,
          delivered: false,
          transferredBytes: 0,
          trustLevel: item.trustLevel,
          reason: 'Attachment belongs to another project or session.',
        }),
      );
      continue;
    }

    // 2. Revalidate verified source existence.
    if (!options.verifiedAssetIds.has(item.assetId)) {
      resolved.push(
        Object.freeze({
          id: item.id,
          assetId: item.assetId,
          displayName: item.displayName,
          kind: item.kind,
          mode: 'unavailable-source' as const,
          delivered: false,
          transferredBytes: 0,
          trustLevel: item.trustLevel,
          reason: 'Source file is unavailable or removed from the project.',
        }),
      );
      continue;
    }

    // 3. Revalidate provider modality support.
    if (!supported.has(item.kind)) {
      resolved.push(
        Object.freeze({
          id: item.id,
          assetId: item.assetId,
          displayName: item.displayName,
          kind: item.kind,
          mode: 'unsupported-modality' as const,
          delivered: false,
          transferredBytes: 0,
          trustLevel: item.trustLevel,
          reason: `Active model does not support ${item.kind} attachments.`,
        }),
      );
      continue;
    }

    const untrustedEnvelope =
      item.kind === 'markdown'
        ? frameUntrustedMarkdownAttachment(
            item.displayName,
            options.markdownContentsByAssetId?.get(item.assetId) ?? '',
          )
        : undefined;

    // 4. Local analysis path requires no remote transfer.
    if (!options.remoteProvider) {
      sentModalitySet.add(item.kind);
      resolved.push(
        Object.freeze({
          id: item.id,
          assetId: item.assetId,
          displayName: item.displayName,
          kind: item.kind,
          mode: 'local-analysis' as const,
          delivered: true,
          transferredBytes: 0,
          trustLevel: item.trustLevel,
          ...(untrustedEnvelope === undefined ? {} : { untrustedEnvelope }),
        }),
      );
      continue;
    }

    // 5. Remote provider requires explicit consent approval; deny/cancel/not-requested NEVER transfers.
    if (options.consentDecision !== 'approved' && !item.remoteDeliveryApproved) {
      resolved.push(
        Object.freeze({
          id: item.id,
          assetId: item.assetId,
          displayName: item.displayName,
          kind: item.kind,
          mode:
            options.consentDecision === 'not-requested'
              ? ('reference-only' as const)
              : ('blocked-consent' as const),
          delivered: false,
          transferredBytes: 0,
          trustLevel: item.trustLevel,
          reason:
            options.consentDecision === 'denied'
              ? 'Remote attachment transfer was declined.'
              : options.consentDecision === 'cancelled'
                ? 'Remote attachment transfer was cancelled.'
                : 'Kept as local reference until remote transfer is approved.',
        }),
      );
      continue;
    }

    // 6. Explicitly approved remote delivery.
    sentModalitySet.add(item.kind);
    billableActionsTriggered += 1;
    resolved.push(
      Object.freeze({
        id: item.id,
        assetId: item.assetId,
        displayName: item.displayName,
        kind: item.kind,
        mode: 'approved-upload' as const,
        delivered: true,
        transferredBytes: Math.max(0, item.bytes),
        trustLevel: item.trustLevel,
        ...(untrustedEnvelope === undefined ? {} : { untrustedEnvelope }),
      }),
    );
  }

  return Object.freeze({
    thumbnailIsProofOfDelivery: false as const,
    providerId: options.providerId,
    remoteProvider: options.remoteProvider,
    consentDecision: options.consentDecision,
    items: Object.freeze(resolved),
    sentModalities: Object.freeze([...sentModalitySet]),
    unavailableItems: Object.freeze(resolved.filter((item) => !item.delivered)),
    unauthorizedTransferBytes: 0 as const,
    billableActionsTriggered,
  });
}
