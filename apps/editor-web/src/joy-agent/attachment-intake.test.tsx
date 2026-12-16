// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_ATTACHMENT_BYTES_BY_KIND,
  intakeUnifiedAttachments,
  pruneStaleAttachments,
  resolveAttachmentDeliveryPlan,
} from './attachment-intake.js';
import { JoyAttachmentChips } from './ui/JoyAttachmentChips.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('6C-04 unified disk, Media, selected-clip, and current-frame attachment intake', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it('accepts image, video, audio, and Markdown across all 4 sources, disambiguates same names, bounds oversized/missing/duplicates, and keeps Markdown untrusted', () => {
    const owner = { projectId: 'proj-1', sessionId: 'sess-A' };
    const outcome = intakeUnifiedAttachments({
      existing: [],
      owner,
      candidates: [
        {
          source: 'disk',
          name: 'poster.png',
          mimeType: 'image/png',
          bytes: 420_000,
          sha256: 'sha-poster',
          thumbnailUrl: 'data:image/png;base64,AA==',
        },
        {
          source: 'project-media',
          assetId: 'audio-winter',
          name: 'winter.mp3',
          mimeType: 'audio/mpeg',
          bytes: 4_800_000,
          durationUs: 125_000_000,
        },
        {
          source: 'selected-clip',
          clipId: 'clip-intro-1',
          name: 'intro.mp4',
          mimeType: 'video/mp4',
          bytes: 12_500_000,
          durationUs: 8_000_000,
        },
        {
          source: 'current-frame',
          assetId: 'frame-0042',
          name: 'frame-0042.png',
          mimeType: 'image/png',
          bytes: 180_000,
        },
        {
          source: 'disk',
          name: 'notes.md',
          mimeType: 'text/markdown',
          bytes: 2_048,
          sha256: 'sha-notes-1',
        },
        // Same-name distinct Markdown file -> disambiguated, NOT collapsed!
        {
          source: 'disk',
          name: 'notes.md',
          mimeType: 'text/markdown',
          bytes: 3_072,
          sha256: 'sha-notes-2',
        },
        // Exact duplicate sha256 -> rejected cleanly.
        {
          source: 'disk',
          name: 'poster.png',
          mimeType: 'image/png',
          bytes: 420_000,
          sha256: 'sha-poster',
        },
        // Missing input -> rejected.
        {
          source: 'project-media',
          assetId: 'missing-1',
          name: 'gone.wav',
          missing: true,
        },
        // Oversized audio -> rejected.
        {
          source: 'disk',
          name: 'huge.wav',
          mimeType: 'audio/wav',
          bytes: MAX_ATTACHMENT_BYTES_BY_KIND.audio + 1,
        },
        // Unsupported executable -> rejected.
        {
          source: 'disk',
          name: 'script.exe',
          mimeType: 'application/octet-stream',
          bytes: 512,
        },
      ],
    });

    expect(outcome.added.map((a) => `${a.kind}:${a.source}:${a.displayName}`)).toEqual([
      'image:disk:poster.png',
      'audio:project-media:winter.mp3',
      'video:selected-clip:intro.mp4',
      'image:current-frame:frame-0042.png',
      'markdown:disk:notes.md',
      'markdown:disk:notes (2).md',
    ]);
    expect(outcome.rejected.map((r) => r.code)).toEqual([
      'DUPLICATE',
      'MISSING_INPUT',
      'OVERSIZED',
      'UNSUPPORTED_TYPE',
    ]);

    // Markdown MUST remain explicitly untrusted content.
    const mdItems = outcome.items.filter((i) => i.kind === 'markdown');
    expect(mdItems).toHaveLength(2);
    for (const md of mdItems) {
      expect(md.trustLevel).toBe('untrusted-content');
    }

    // Stale selected-clip pruning + session ownership enforcement.
    const pruned = pruneStaleAttachments({
      items: outcome.items,
      activeOwner: owner,
      validClipIds: new Set(['clip-other']),
    });
    expect(pruned.prunedIds).toHaveLength(1);
    expect(pruned.items.some((i) => i.clipId === 'clip-intro-1')).toBe(false);

    // Switching sessions isolates originating draft ownership cleanly.
    const switched = pruneStaleAttachments({
      items: outcome.items,
      activeOwner: { projectId: 'proj-1', sessionId: 'sess-B' },
      validClipIds: new Set(['clip-intro-1']),
    });
    expect(switched.items).toHaveLength(0);

    // Remote delivery requires explicit consent; local references stay separate.
    const blockedPlan = resolveAttachmentDeliveryPlan({
      items: pruned.items,
      activeOwner: owner,
      remoteProvider: true,
      remoteConsentApproved: false,
    });
    expect(blockedPlan.remoteDeliverables).toHaveLength(0);
    expect(blockedPlan.blockedForConsent).toHaveLength(pruned.items.length);
  });

  it('renders compact thumbnail, audio icon badge, duration/size, untrusted Markdown label, and removal button', async () => {
    const owner = { projectId: 'proj-1', sessionId: 'sess-A' };
    const { items } = intakeUnifiedAttachments({
      existing: [],
      owner,
      candidates: [
        {
          source: 'disk',
          name: 'shot.png',
          mimeType: 'image/png',
          bytes: 512_000,
          thumbnailUrl: 'data:image/png;base64,AA==',
        },
        {
          source: 'project-media',
          assetId: 'audio-1',
          name: 'winter.mp3',
          mimeType: 'audio/mpeg',
          bytes: 4_823_449,
          durationUs: 92_000_000,
        },
        {
          source: 'disk',
          name: 'brief.md',
          mimeType: 'text/markdown',
          bytes: 1_536,
        },
      ],
    });
    const onRemove = vi.fn();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<JoyAttachmentChips items={items} onRemove={onRemove} />);
    });

    expect(container.querySelectorAll('.joy-attachment-chip')).toHaveLength(3);
    expect(container.querySelector('[data-attachment-kind="image"] img')).not.toBeNull();
    const audioChip = container.querySelector('[data-attachment-kind="audio"]');
    expect(audioChip?.textContent).toContain('winter.mp3');
    expect(audioChip?.textContent).toContain('1:32');
    expect(audioChip?.textContent).toContain('4.6 MB');
    const mdChip = container.querySelector('[data-attachment-kind="markdown"]');
    expect(mdChip?.getAttribute('data-attachment-trust')).toBe('untrusted-content');
    expect(mdChip?.textContent).toContain('Untrusted text');

    const detachBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Detach winter.mp3"]',
    );
    await act(async () => detachBtn?.click());
    expect(onRemove).toHaveBeenCalledWith('audio-1');
  });
});
