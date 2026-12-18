import { describe, expect, it } from 'vitest';
import { intakeUnifiedAttachments } from './attachment-intake.js';
import {
  frameUntrustedMarkdownAttachment,
  resolveVerifiedAttachmentDelivery,
} from './attachment-delivery.js';

describe('6C-05 verified attachment context delivery through consent guards', () => {
  it('revalidates ownership, source presence, modality support, and consent without unauthorized transfer or billable action', () => {
    const ownerA = { projectId: 'proj-A', sessionId: 'sess-1' };
    const { items } = intakeUnifiedAttachments({
      existing: [],
      owner: ownerA,
      candidates: [
        {
          source: 'disk',
          assetId: 'img-1',
          name: 'frame.png',
          mimeType: 'image/png',
          bytes: 256_000,
          thumbnailUrl: 'data:image/png;base64,AA==',
        },
        {
          source: 'project-media',
          assetId: 'aud-1',
          name: 'voice.mp3',
          mimeType: 'audio/mpeg',
          bytes: 1_200_000,
        },
        {
          source: 'disk',
          assetId: 'md-1',
          name: 'brief.md',
          mimeType: 'text/markdown',
          bytes: 1_024,
        },
      ],
    });

    // 1. Denied remote consent -> ZERO transfer, ZERO billable actions, thumbnail is NOT proof of delivery.
    const denied = resolveVerifiedAttachmentDelivery({
      items,
      activeOwner: ownerA,
      providerId: 'claude',
      remoteProvider: true,
      supportedModalities: ['image', 'markdown'],
      consentDecision: 'denied',
      verifiedAssetIds: new Set(['img-1', 'aud-1', 'md-1']),
    });
    expect(denied.thumbnailIsProofOfDelivery).toBe(false);
    expect(denied.unauthorizedTransferBytes).toBe(0);
    expect(denied.billableActionsTriggered).toBe(0);
    expect(denied.sentModalities).toEqual([]);
    expect(denied.unavailableItems).toHaveLength(3);
    expect(denied.items.find((i) => i.assetId === 'img-1')?.mode).toBe('blocked-consent');
    expect(denied.items.find((i) => i.assetId === 'aud-1')?.mode).toBe('unsupported-modality');

    // 2. Approved remote consent -> sends verified supported image + untrusted Markdown; blocks unsupported audio.
    const approved = resolveVerifiedAttachmentDelivery({
      items,
      activeOwner: ownerA,
      providerId: 'claude',
      remoteProvider: true,
      supportedModalities: ['image', 'markdown'],
      consentDecision: 'approved',
      verifiedAssetIds: new Set(['img-1', 'aud-1', 'md-1']),
      markdownContentsByAssetId: new Map([['md-1', '# Cut notes\nTrim intro to 4s']]),
    });
    expect(approved.sentModalities).toEqual(['image', 'markdown']);
    expect(approved.billableActionsTriggered).toBe(2);
    expect(approved.unavailableItems.map((i) => i.assetId)).toEqual(['aud-1']);
    const mdItem = approved.items.find((i) => i.assetId === 'md-1');
    expect(mdItem?.trustLevel).toBe('untrusted-content');
    expect(mdItem?.untrustedEnvelope).toBe(
      frameUntrustedMarkdownAttachment('brief.md', '# Cut notes\nTrim intro to 4s'),
    );

    // 3. Session/project switch invalidates stale scope cleanly with zero transfer.
    const staleOwner = resolveVerifiedAttachmentDelivery({
      items,
      activeOwner: { projectId: 'proj-B', sessionId: 'sess-1' },
      providerId: 'claude',
      remoteProvider: true,
      supportedModalities: ['image', 'audio', 'markdown'],
      consentDecision: 'approved',
      verifiedAssetIds: new Set(['img-1', 'aud-1', 'md-1']),
    });
    expect(staleOwner.sentModalities).toEqual([]);
    expect(staleOwner.billableActionsTriggered).toBe(0);
    expect(staleOwner.items.every((i) => i.mode === 'stale-scope')).toBe(true);
  });
});
