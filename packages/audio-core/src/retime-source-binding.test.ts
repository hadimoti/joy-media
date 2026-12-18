import { describe, expect, it } from 'vitest';
import {
  RETIME_AUDIO_SOURCE_BINDING_MATRIX,
  RetimeSourceBindingError,
  assertRetimeSourceBinding,
  evaluateRetimeSourceBinding,
} from './retime-source-binding.js';

describe('retimed audio source-binding support matrix (4C.3-08)', () => {
  const baseValid = {
    bindingClass: 'project-folder-original' as const,
    sourceHost: 'desktop' as const,
    savedRevision: 'rev-42',
    expectedRevision: 'rev-42',
    coverage: 'complete' as const,
    assetKind: 'video' as const,
    hashAndBytesVerified: true,
  };

  it('explicitly covers originals, replacement, detached, proxy, offline, and browser in the support matrix', () => {
    expect(Object.keys(RETIME_AUDIO_SOURCE_BINDING_MATRIX).sort()).toEqual([
      'detached-audio',
      'offline',
      'project-folder-original',
      'proxy',
      'replacement-audio',
      'unverified-browser',
    ]);
    for (const entry of Object.values(RETIME_AUDIO_SOURCE_BINDING_MATRIX)) {
      expect(entry.allowsFallbackSubstitution).toBe(false);
      expect(entry.allowsFakeSilenceOnFailure).toBe(false);
    }
  });

  it('approves verified saved folder originals, qualified replacement, and verified detached bindings', () => {
    expect(evaluateRetimeSourceBinding(baseValid)).toMatchObject({
      ok: true,
      silentVideoOnly: false,
      substitutedSource: false,
      fakedSilence: false,
    });
    expect(evaluateRetimeSourceBinding({ ...baseValid, coverage: 'no-audio-track' })).toMatchObject(
      { ok: true, silentVideoOnly: true },
    );
    expect(
      evaluateRetimeSourceBinding({
        ...baseValid,
        bindingClass: 'replacement-audio',
        assetKind: 'audio',
        allowQualifiedReplacement: true,
      }),
    ).toMatchObject({ ok: true, bindingClass: 'replacement-audio' });
    expect(
      evaluateRetimeSourceBinding({
        ...baseValid,
        bindingClass: 'detached-audio',
        assetKind: 'audio',
        sourceHost: 'cli',
        detachedProvenanceVerified: true,
      }),
    ).toMatchObject({ ok: true, bindingClass: 'detached-audio' });
  });

  it('fails closed on proxy, offline, browser path, stale revision, unverified hash, or partial/missing coverage', () => {
    expect(evaluateRetimeSourceBinding({ ...baseValid, bindingClass: 'proxy' })).toMatchObject({
      ok: false,
      code: 'BINDING_CLASS_UNSUPPORTED',
      substitutedSource: false,
      fakedSilence: false,
    });
    expect(evaluateRetimeSourceBinding({ ...baseValid, bindingClass: 'offline' })).toMatchObject({
      ok: false,
      code: 'BINDING_CLASS_UNSUPPORTED',
      fakedSilence: false,
    });
    expect(evaluateRetimeSourceBinding({ ...baseValid, sourceHost: 'browser' })).toMatchObject({
      ok: false,
      code: 'WEAKER_ACCESS_PATH_REFUSED',
    });
    expect(evaluateRetimeSourceBinding({ ...baseValid, savedRevision: 'rev-41' })).toMatchObject({
      ok: false,
      code: 'STALE_REVISION',
    });
    expect(
      evaluateRetimeSourceBinding({ ...baseValid, hashAndBytesVerified: false }),
    ).toMatchObject({ ok: false, code: 'UNVERIFIED_IDENTITY' });
    expect(evaluateRetimeSourceBinding({ ...baseValid, coverage: 'partial' })).toMatchObject({
      ok: false,
      code: 'MISSING_OR_PARTIAL_COVERAGE',
      fakedSilence: false,
    });
    expect(evaluateRetimeSourceBinding({ ...baseValid, coverage: 'missing' })).toMatchObject({
      ok: false,
      code: 'MISSING_OR_PARTIAL_COVERAGE',
      fakedSilence: false,
    });
    expect(
      evaluateRetimeSourceBinding({
        ...baseValid,
        bindingClass: 'replacement-audio',
        assetKind: 'audio',
        allowQualifiedReplacement: false,
      }),
    ).toMatchObject({ ok: false, code: 'REPLACEMENT_NOT_QUALIFIED' });
    expect(
      evaluateRetimeSourceBinding({
        ...baseValid,
        bindingClass: 'detached-audio',
        assetKind: 'audio',
        detachedProvenanceVerified: false,
      }),
    ).toMatchObject({ ok: false, code: 'DETACHED_PROVENANCE_UNVERIFIED' });
  });

  it('refuses empty revisions, no-audio on non-video-original bindings, and throws RetimeSourceBindingError via assertRetimeSourceBinding', () => {
    expect(evaluateRetimeSourceBinding({ ...baseValid, savedRevision: '   ' })).toMatchObject({
      ok: false,
      code: 'STALE_REVISION',
      fakedSilence: false,
      substitutedSource: false,
    });
    expect(
      evaluateRetimeSourceBinding({
        ...baseValid,
        bindingClass: 'project-folder-original',
        assetKind: 'audio',
        coverage: 'no-audio-track',
      }),
    ).toMatchObject({
      ok: false,
      code: 'MISSING_OR_PARTIAL_COVERAGE',
      fakedSilence: false,
    });
    expect(
      evaluateRetimeSourceBinding({
        ...baseValid,
        bindingClass: 'replacement-audio',
        assetKind: 'video',
        allowQualifiedReplacement: true,
        coverage: 'no-audio-track',
      }),
    ).toMatchObject({
      ok: false,
      code: 'MISSING_OR_PARTIAL_COVERAGE',
      fakedSilence: false,
    });
    expect(
      evaluateRetimeSourceBinding({
        ...baseValid,
        bindingClass: 'detached-audio',
        assetKind: 'video',
        detachedProvenanceVerified: true,
        coverage: 'no-audio-track',
      }),
    ).toMatchObject({
      ok: false,
      code: 'MISSING_OR_PARTIAL_COVERAGE',
      fakedSilence: false,
    });

    expect(assertRetimeSourceBinding(baseValid)).toMatchObject({
      ok: true,
      bindingClass: 'project-folder-original',
    });
    expect(() => assertRetimeSourceBinding({ ...baseValid, bindingClass: 'proxy' })).toThrow(
      RetimeSourceBindingError,
    );
  });
});
