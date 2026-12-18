/**
 * Qualified source-binding support matrix for retimed audio (4C.3-08).
 *
 * Explicitly classifies saved folder originals, offline sources, proxies,
 * replacement audio, and detached sound. Missing, stale, or partial coverage
 * fails closed — never silently substituting another source or faking silence,
 * and never introducing a weaker media access path.
 */

export type RetimeAudioBindingClass =
  | 'project-folder-original'
  | 'replacement-audio'
  | 'detached-audio'
  | 'proxy'
  | 'offline'
  | 'unverified-browser';

export type RetimeAudioCoverageState = 'complete' | 'partial' | 'missing' | 'no-audio-track';

export interface RetimeSourceBindingPolicyEntry {
  readonly bindingClass: RetimeAudioBindingClass;
  readonly qualifiedForRetime: boolean;
  readonly requiresSavedFolderOriginal: boolean;
  readonly allowsFallbackSubstitution: false;
  readonly allowsFakeSilenceOnFailure: false;
  readonly summary: string;
}

export const RETIME_AUDIO_SOURCE_BINDING_MATRIX: Readonly<
  Record<RetimeAudioBindingClass, RetimeSourceBindingPolicyEntry>
> = Object.freeze({
  'project-folder-original': {
    bindingClass: 'project-folder-original',
    qualifiedForRetime: true,
    requiresSavedFolderOriginal: true,
    allowsFallbackSubstitution: false,
    allowsFakeSilenceOnFailure: false,
    summary:
      'Qualified when revision, SHA-256/byte identity, and decoded audio coverage are verified.',
  },
  'replacement-audio': {
    bindingClass: 'replacement-audio',
    qualifiedForRetime: true,
    requiresSavedFolderOriginal: true,
    allowsFallbackSubstitution: false,
    allowsFakeSilenceOnFailure: false,
    summary:
      'Qualified only when the replacement asset is itself a revision-verified saved folder original with complete coverage and explicit caller opt-in.',
  },
  'detached-audio': {
    bindingClass: 'detached-audio',
    qualifiedForRetime: true,
    requiresSavedFolderOriginal: true,
    allowsFallbackSubstitution: false,
    allowsFakeSilenceOnFailure: false,
    summary:
      'Qualified only when the detached clip preserves verified saved-folder original identity, link provenance, and complete coverage.',
  },
  proxy: {
    bindingClass: 'proxy',
    qualifiedForRetime: false,
    requiresSavedFolderOriginal: true,
    allowsFallbackSubstitution: false,
    allowsFakeSilenceOnFailure: false,
    summary: 'Refused: proxies cannot substitute for original audio during time-remapped decode.',
  },
  offline: {
    bindingClass: 'offline',
    qualifiedForRetime: false,
    requiresSavedFolderOriginal: true,
    allowsFallbackSubstitution: false,
    allowsFakeSilenceOnFailure: false,
    summary:
      'Refused: offline sources fail closed without substituting another asset or faking silence.',
  },
  'unverified-browser': {
    bindingClass: 'unverified-browser',
    qualifiedForRetime: false,
    requiresSavedFolderOriginal: true,
    allowsFallbackSubstitution: false,
    allowsFakeSilenceOnFailure: false,
    summary: 'Refused: unverified browser/blob URLs cannot weaken retimed media access authority.',
  },
});

export interface RetimeSourceBindingRequest {
  readonly bindingClass: RetimeAudioBindingClass;
  readonly sourceHost: 'desktop' | 'browser' | 'cli';
  readonly savedRevision: string | undefined;
  readonly expectedRevision: string | undefined;
  readonly coverage: RetimeAudioCoverageState;
  readonly assetKind: 'video' | 'audio' | 'image' | 'other';
  /** True only when SHA-256 and byte length match the saved original record. */
  readonly hashAndBytesVerified: boolean;
  /** True when the caller route has qualified replacement-audio retiming enabled. */
  readonly allowQualifiedReplacement?: boolean | undefined;
  /** True when detached audio carries trusted link/provenance to its original source. */
  readonly detachedProvenanceVerified?: boolean | undefined;
}

export type RetimeSourceBindingDecision =
  | {
      readonly ok: true;
      readonly bindingClass: RetimeAudioBindingClass;
      readonly silentVideoOnly: boolean;
      readonly substitutedSource: false;
      readonly fakedSilence: false;
    }
  | {
      readonly ok: false;
      readonly bindingClass: RetimeAudioBindingClass;
      readonly code:
        | 'BINDING_CLASS_UNSUPPORTED'
        | 'WEAKER_ACCESS_PATH_REFUSED'
        | 'STALE_REVISION'
        | 'UNVERIFIED_IDENTITY'
        | 'MISSING_OR_PARTIAL_COVERAGE'
        | 'REPLACEMENT_NOT_QUALIFIED'
        | 'DETACHED_PROVENANCE_UNVERIFIED';
      readonly reason: string;
      readonly substitutedSource: false;
      readonly fakedSilence: false;
    };

export class RetimeSourceBindingError extends Error {
  readonly decision: Extract<RetimeSourceBindingDecision, { readonly ok: false }>;

  constructor(decision: Extract<RetimeSourceBindingDecision, { readonly ok: false }>) {
    super(`${decision.code}: ${decision.reason}`);
    this.name = 'RetimeSourceBindingError';
    this.decision = decision;
  }
}

/**
 * Evaluate whether a media binding is qualified for time-remapped audio decoding.
 * Fails closed on proxies, offline media, unverified hosts, stale revisions,
 * unverified identity, and missing or partial coverage.
 */
export function evaluateRetimeSourceBinding(
  request: RetimeSourceBindingRequest,
): RetimeSourceBindingDecision {
  const fail = (
    code: Extract<RetimeSourceBindingDecision, { readonly ok: false }>['code'],
    reason: string,
  ): RetimeSourceBindingDecision => ({
    ok: false,
    bindingClass: request.bindingClass,
    code,
    reason,
    substitutedSource: false,
    fakedSilence: false,
  });

  const policy = RETIME_AUDIO_SOURCE_BINDING_MATRIX[request.bindingClass];
  if (!policy.qualifiedForRetime) {
    return fail('BINDING_CLASS_UNSUPPORTED', policy.summary);
  }
  if (request.sourceHost !== 'desktop' && request.sourceHost !== 'cli') {
    return fail(
      'WEAKER_ACCESS_PATH_REFUSED',
      'Retimed audio requires verified desktop/CLI saved-folder original access (no weaker browser path).',
    );
  }
  if (
    request.expectedRevision === undefined ||
    request.savedRevision === undefined ||
    request.expectedRevision.trim().length === 0 ||
    request.savedRevision.trim().length === 0 ||
    request.savedRevision !== request.expectedRevision
  ) {
    return fail(
      'STALE_REVISION',
      'Saved original revision does not match the active project revision.',
    );
  }
  if (!request.hashAndBytesVerified) {
    return fail(
      'UNVERIFIED_IDENTITY',
      'Source SHA-256 and byte length must be verified before retimed audio decode.',
    );
  }
  if (request.bindingClass === 'replacement-audio' && request.allowQualifiedReplacement !== true) {
    return fail(
      'REPLACEMENT_NOT_QUALIFIED',
      'Replacement audio retiming requires explicit qualified replacement binding support.',
    );
  }
  if (request.bindingClass === 'detached-audio' && request.detachedProvenanceVerified !== true) {
    return fail(
      'DETACHED_PROVENANCE_UNVERIFIED',
      'Detached audio retiming requires verified source link provenance.',
    );
  }
  if (request.coverage === 'no-audio-track') {
    if (request.assetKind === 'video' && request.bindingClass === 'project-folder-original') {
      return {
        ok: true,
        bindingClass: request.bindingClass,
        silentVideoOnly: true,
        substitutedSource: false,
        fakedSilence: false,
      };
    }
    return fail(
      'MISSING_OR_PARTIAL_COVERAGE',
      'Audio-bearing binding reported no audio track; refusing to fake silence.',
    );
  }
  if (request.coverage !== 'complete') {
    return fail(
      'MISSING_OR_PARTIAL_COVERAGE',
      `Time-remapped audio has ${request.coverage} decoded coverage; refusing to substitute or fake silence.`,
    );
  }
  return {
    ok: true,
    bindingClass: request.bindingClass,
    silentVideoOnly: false,
    substitutedSource: false,
    fakedSilence: false,
  };
}

/**
 * Assert that a retimed audio source binding is qualified and fail closed with a
 * structured RetimeSourceBindingError otherwise.
 */
export function assertRetimeSourceBinding(
  request: RetimeSourceBindingRequest,
): Extract<RetimeSourceBindingDecision, { readonly ok: true }> {
  const decision = evaluateRetimeSourceBinding(request);
  if (!decision.ok) {
    throw new RetimeSourceBindingError(decision);
  }
  return decision;
}
