import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { TEXT_TEMPLATES } from './text-template-catalog.js';
import { prepareTextTemplateInsertion } from './text-template-transaction.js';
import {
  mediaResolverAssetsSignature,
  needsPausedPreviewVideoResync,
  resolveRetainedPreviewClipId,
  shouldRetryPausedPreviewSync,
  shouldTreatMonitorOriginalCheckFailureAsChanged,
} from './preview-video-sync.js';

const APP_SOURCE = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), 'App.tsx'),
  'utf8',
);

describe('preview-video-sync (fresh-timeline black monitor regression)', () => {
  it('keeps mediaResolverAssetsSignature stable across cloned non-asset edits such as title insertion and post-export sync', () => {
    const { timeline, visual } = createEmptyEditorProject({
      projectId: 'fresh-qa',
      title: 'QA Verified After',
      now: '2026-12-23T00:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const withVideoAssets = {
      ...visual,
      assets: {
        'clip-a': {
          id: 'clip-a',
          kind: 'video' as const,
          displayName: 'qa-clip-a.mp4',
          sha256: 'a'.repeat(64),
          bytes: 2_421_516,
          descriptor: { mimeType: 'video/mp4', durationUs: 6_000_000, width: 1280, height: 720 },
        },
        'clip-b': {
          id: 'clip-b',
          kind: 'video' as const,
          displayName: 'qa-clip-b.mp4',
          sha256: 'b'.repeat(64),
          bytes: 76_661,
          descriptor: { mimeType: 'video/mp4', durationUs: 4_000_000, width: 1280, height: 720 },
        },
      },
    };
    const baseSig = mediaResolverAssetsSignature(withVideoAssets.id, withVideoAssets.assets);

    // 1. Inserting an RTL Persian title clones/replaces the visual document without altering assets.
    const rtlTemplate = TEXT_TEMPLATES.find((entry) => entry.id === 'rtl-editorial-title')!;
    const prepared = prepareTextTemplateInsertion(
      timeline,
      withVideoAssets,
      rtlTemplate,
      3_000_000,
      'test-1',
    );
    expect(prepared).toBeDefined();
    const clonedAfterTitle = structuredClone(prepared!.document);
    expect(clonedAfterTitle.assets).not.toBe(withVideoAssets.assets);
    expect(mediaResolverAssetsSignature(clonedAfterTitle.id, clonedAfterTitle.assets)).toBe(
      baseSig,
    );

    // 2. Post-export metadata synchronization clones the visual project with updated exportPreset/updatedAt.
    const postExport = structuredClone({
      ...clonedAfterTitle,
      exportPreset: 'youtube-1080' as const,
      updatedAt: '2026-12-23T00:05:00.000Z',
    });
    expect(mediaResolverAssetsSignature(postExport.id, postExport.assets)).toBe(baseSig);

    // 3. Actually modifying or adding an asset changes the signature so the resolver refreshes.
    const withNewAsset = {
      ...withVideoAssets,
      assets: {
        ...withVideoAssets.assets,
        'clip-c': {
          id: 'clip-c',
          kind: 'video' as const,
          displayName: 'qa-clip-c.mp4',
          sha256: 'c'.repeat(64),
          bytes: 123_456,
        },
      },
    };
    expect(mediaResolverAssetsSignature(withNewAsset.id, withNewAsset.assets)).not.toBe(baseSig);
  });

  it('prefers the currently displayed preview clip ID over a stale decoder ref', () => {
    expect(resolveRetainedPreviewClipId('v2-clip-b', 'v1-clip-a')).toBe('v2-clip-b');
    expect(resolveRetainedPreviewClipId('v2-clip-b', undefined)).toBe('v2-clip-b');
    expect(resolveRetainedPreviewClipId(undefined, 'v1-clip-a')).toBe('v1-clip-a');
    expect(resolveRetainedPreviewClipId(undefined, undefined)).toBeUndefined();
  });

  it('retries a paused preview sync when autosave or title insertion advances revision mid-decode, and stays bounded/fail-closed', () => {
    const base = {
      play: false,
      epochCurrent: true,
      sameProjectAndSession: true,
      ownerRevisionChanged: false,
      savedRevisionChanged: false,
      activeOriginalClearedByRevisionChange: false,
      originalMarkedChanged: false,
      attempt: 0,
      maxAttempts: 4,
    };

    // Autosave confirmedRevision advanced while paused preview sync was awaiting original/seek.
    expect(shouldRetryPausedPreviewSync({ ...base, savedRevisionChanged: true })).toBe(true);
    // Title insertion bumped session.projectRevisionId while paused seek was in-flight.
    expect(shouldRetryPausedPreviewSync({ ...base, ownerRevisionChanged: true })).toBe(true);
    // Revision-change cleanup cleared activePreviewOriginalRef mid-verify.
    expect(
      shouldRetryPausedPreviewSync({ ...base, activeOriginalClearedByRevisionChange: true }),
    ).toBe(true);

    // Fail-closed / non-retry cases:
    expect(shouldRetryPausedPreviewSync({ ...base, savedRevisionChanged: true, play: true })).toBe(
      false,
    );
    expect(
      shouldRetryPausedPreviewSync({ ...base, savedRevisionChanged: true, epochCurrent: false }),
    ).toBe(false);
    expect(
      shouldRetryPausedPreviewSync({
        ...base,
        savedRevisionChanged: true,
        sameProjectAndSession: false,
      }),
    ).toBe(false);
    expect(
      shouldRetryPausedPreviewSync({
        ...base,
        savedRevisionChanged: true,
        originalMarkedChanged: true,
      }),
    ).toBe(false);
    expect(shouldRetryPausedPreviewSync({ ...base, savedRevisionChanged: true, attempt: 4 })).toBe(
      false,
    );
    expect(shouldRetryPausedPreviewSync(base)).toBe(false);
  });

  it('detects when a paused fresh timeline is missing or showing the wrong video clip under the playhead', () => {
    const base = {
      playing: false,
      audioHydrated: true,
      hasDecoder: true,
      activeClipId: 'v2-clip-b',
      activeAssetId: 'asset-b',
      displayedClipId: undefined as string | undefined,
      isAssetOffline: false,
      isOriginalChanged: false,
    };

    // Fresh timeline at 3.000s with V2 video + RTL title, but previewVideoFrame is undefined (black monitor).
    expect(needsPausedPreviewVideoResync(base)).toBe(true);
    // V2 was stacked above V1, while Monitor still holds V1's decoded frame.
    expect(needsPausedPreviewVideoResync({ ...base, displayedClipId: 'v1-clip-a' })).toBe(true);
    // Once V2's frame is displayed, no further resync is needed.
    expect(needsPausedPreviewVideoResync({ ...base, displayedClipId: 'v2-clip-b' })).toBe(false);

    // Do not resync while playing, unhydrated, without decoder, offline, or when original failed integrity.
    expect(needsPausedPreviewVideoResync({ ...base, playing: true })).toBe(false);
    expect(needsPausedPreviewVideoResync({ ...base, audioHydrated: false })).toBe(false);
    expect(needsPausedPreviewVideoResync({ ...base, hasDecoder: false })).toBe(false);
    expect(needsPausedPreviewVideoResync({ ...base, activeClipId: undefined })).toBe(false);
    expect(needsPausedPreviewVideoResync({ ...base, isAssetOffline: true })).toBe(false);
    expect(needsPausedPreviewVideoResync({ ...base, isOriginalChanged: true })).toBe(false);
  });

  it('retires activePreviewOriginalRef on projectRevisionId changes and does not treat stale-revision poll failures as on-disk original tampering', () => {
    const start = APP_SOURCE.indexOf('const stopChangedMonitorOriginal = useCallback(');
    const end = APP_SOURCE.indexOf('const syncMediaToPlayhead = useCallback(', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const livenessBlock = APP_SOURCE.slice(start, end);
    const pollEffectStart = livenessBlock.indexOf(
      'const leases = previewOriginalLeasesRef.current;',
    );
    const pollEffectEnd = livenessBlock.indexOf(
      'if (proxyInterruptedRef.current)',
      pollEffectStart,
    );
    expect(pollEffectStart).toBeGreaterThan(-1);
    expect(pollEffectEnd).toBeGreaterThan(pollEffectStart);
    const pollEffectBlock = livenessBlock.slice(pollEffectStart, pollEffectEnd);

    // 1. Live grade edits (Monochrome -> Warm Cinema -> Undo) advance session.projectRevisionId
    //    and trigger flushNativeSave() before confirmedRevision updates. Retiring the prior
    //    revision's original lease in the layout effect prevents active.check() from polling
    //    the superseded revision against SQLite and blanking previewVideoFrame.
    expect(pollEffectBlock).toContain('session.projectRevisionId');
    expect(pollEffectBlock).toContain('shouldTreatMonitorOriginalCheckFailureAsChanged(');

    // 2. Unit contract for the fail-closed liveness check failure guard:
    const current = {
      activeStillCurrent: true,
      activeProjectId: 'qa-release-verify',
      currentProjectId: 'qa-release-verify',
      activeOwnerRevision: 'local-revision:v1:qa:document=1',
      currentOwnerRevision: 'local-revision:v1:qa:document=1',
      activeSavedRevision: 'revision-1',
      currentSavedRevision: 'revision-1',
      liveConfirmedRevision: 'revision-1',
    };
    // Real on-disk tamper/deletion with unchanged revisions MUST fail closed:
    expect(shouldTreatMonitorOriginalCheckFailureAsChanged(current)).toBe(true);
    // Live Clip Look edit (Monochrome -> Warm Cinema) or Undo advances ownerRevision before
    // confirmedRevision commits: MUST NOT blank video or poison changedOriginalsRef:
    expect(
      shouldTreatMonitorOriginalCheckFailureAsChanged({
        ...current,
        currentOwnerRevision: 'local-revision:v1:qa:document=2',
      }),
    ).toBe(false);
    // Native autosave already committed revision-2 before React re-rendered confirmedRevision:
    expect(
      shouldTreatMonitorOriginalCheckFailureAsChanged({
        ...current,
        liveConfirmedRevision: 'revision-2',
      }),
    ).toBe(false);
    expect(
      shouldTreatMonitorOriginalCheckFailureAsChanged({
        ...current,
        currentSavedRevision: 'revision-2',
      }),
    ).toBe(false);
    expect(
      shouldTreatMonitorOriginalCheckFailureAsChanged({ ...current, activeStillCurrent: false }),
    ).toBe(false);
    expect(
      shouldTreatMonitorOriginalCheckFailureAsChanged({
        ...current,
        currentProjectId: 'other-project',
      }),
    ).toBe(false);
  });
});
