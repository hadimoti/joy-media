/**
 * TTS integration with revocable voice-cloning consent checking (WP-05.5, §2.14, §29.9).
 *
 * Wraps TTS synthesis with explicit consent validation bound to reference audio
 * SHA-256 digest, voice/speaker identity, and synthesis scope. Consent must be
 * checked BEFORE synthesis and re-verified at synthesis time before outputs or
 * audit entries are released. If consent is denied, mismatched, or revoked, no
 * synthesized cloning output is returned and no audit entry is recorded.
 */

import type {
  CapabilityResult,
  ProviderV2,
  VoiceConsentManager,
  SynthesisAuditLog,
} from '@joy-media/provider-sdk';
import {
  VoiceConsentError,
  attachVoiceMetadata,
  requireVoiceConsent,
} from '@joy-media/provider-sdk';
export { VoiceConsentError } from '@joy-media/provider-sdk';

type VoiceIdentity = NonNullable<ReturnType<VoiceConsentManager['getVoice']>>;

const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;

export interface VoiceCloningScope {
  readonly purposes: readonly string[];
  readonly languages?: readonly string[];
  readonly modelIds?: readonly string[];
  readonly allowCommercial: boolean;
}

export interface VoiceCloningConsentBinding {
  readonly voiceId: string;
  readonly consentRecordId: string;
  readonly referenceAudioSha256: string;
  readonly speakerId: string;
  readonly scope: VoiceCloningScope;
  readonly grantedBy: string;
  readonly grantedAt: string;
  readonly revokedAt?: string;
  readonly revocationReason?: string;
}

export interface EnrollClonedVoiceParams {
  readonly displayName: string;
  readonly speakerId: string;
  readonly referenceAudioSha256: string;
  readonly scope: VoiceCloningScope;
  readonly allowedUsersOrTeams: readonly string[];
  readonly consentGrantedBy: string;
  readonly ownerUserId?: string;
  readonly expiresAt?: string;
}

export interface VerifyVoiceCloningConsentParams {
  readonly purpose: string;
  readonly userId: string;
  readonly referenceAudioSha256?: string;
  readonly speakerId?: string;
  readonly language?: string;
  readonly modelId?: string;
  readonly commercial?: boolean;
}

export interface VoiceCloningConsentStore {
  enrollVoiceWithConsent(params: EnrollClonedVoiceParams): Promise<VoiceIdentity>;
  getBinding(voiceId: string): VoiceCloningConsentBinding | undefined;
  revokeBinding(voiceId: string, reason: string): void;
  verifyBinding(voiceId: string, params: VerifyVoiceCloningConsentParams): VoiceIdentity;
}

function normalizeSha256(digest: string): string {
  const normalized = digest.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalized)) {
    throw new VoiceConsentError(
      'CONSENT_DENIED',
      'CONSENT_DENIED: Reference audio digest must be a valid SHA-256 hex string',
    );
  }
  return normalized;
}

export function createVoiceCloningConsentStore(
  consentManager: VoiceConsentManager,
): VoiceCloningConsentStore {
  const bindings = new Map<string, VoiceCloningConsentBinding>();

  return {
    async enrollVoiceWithConsent(params: EnrollClonedVoiceParams): Promise<VoiceIdentity> {
      const referenceAudioSha256 = normalizeSha256(params.referenceAudioSha256);
      const speakerId = params.speakerId.trim();
      if (speakerId.length === 0) {
        throw new VoiceConsentError('CONSENT_DENIED', 'CONSENT_DENIED: speakerId is required');
      }
      if (params.scope.purposes.length === 0) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          'CONSENT_DENIED: At least one allowed purpose is required',
        );
      }
      if (
        params.scope.modelIds?.includes('chatterbox-fa') &&
        (params.scope.allowCommercial ||
          params.scope.purposes.some((purpose) => purpose !== 'personal-noncommercial'))
      ) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          'CONSENT_DENIED: Persian Chatterbox consent scope must be non-commercial (personal-noncommercial)',
        );
      }

      const voice = await consentManager.enrollVoice({
        displayName: params.displayName,
        ...(params.ownerUserId === undefined ? {} : { ownerUserId: params.ownerUserId }),
        allowedPurposes: [...params.scope.purposes],
        allowedUsersOrTeams: [...params.allowedUsersOrTeams],
        ...(params.expiresAt === undefined ? {} : { expiresAt: params.expiresAt }),
        consentGrantedBy: params.consentGrantedBy,
      });

      bindings.set(voice.id, {
        voiceId: voice.id,
        consentRecordId: voice.consentRecordId,
        referenceAudioSha256,
        speakerId,
        scope: {
          purposes: [...params.scope.purposes],
          ...(params.scope.languages === undefined
            ? {}
            : { languages: [...params.scope.languages] }),
          ...(params.scope.modelIds === undefined ? {} : { modelIds: [...params.scope.modelIds] }),
          allowCommercial: params.scope.allowCommercial,
        },
        grantedBy: params.consentGrantedBy,
        grantedAt: voice.createdAt,
      });

      return voice;
    },

    getBinding(voiceId: string): VoiceCloningConsentBinding | undefined {
      return bindings.get(voiceId);
    },

    revokeBinding(voiceId: string, reason: string): void {
      const existing = bindings.get(voiceId);
      if (existing === undefined) {
        throw new VoiceConsentError(
          'VOICE_NOT_FOUND',
          `VOICE_NOT_FOUND: Voice binding "${voiceId}" not found`,
        );
      }
      if (existing.revokedAt === undefined) {
        bindings.set(voiceId, {
          ...existing,
          revokedAt: new Date().toISOString(),
          revocationReason: reason,
        });
      }
      const consentRecord = consentManager.getConsentRecord(existing.consentRecordId);
      if (consentRecord !== undefined && !consentRecord.revoked) {
        consentManager.revokeConsent(existing.consentRecordId, reason);
      }
    },

    verifyBinding(voiceId: string, params: VerifyVoiceCloningConsentParams): VoiceIdentity {
      const voice = requireVoiceConsent(consentManager, voiceId, {
        purpose: params.purpose,
        userId: params.userId,
      });
      const binding = bindings.get(voiceId);
      if (binding === undefined || binding.consentRecordId !== voice.consentRecordId) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          `CONSENT_DENIED: Voice "${voiceId}" has no bound cloning consent record`,
        );
      }
      if (binding.revokedAt !== undefined) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          `CONSENT_DENIED: Cloning consent for voice "${voiceId}" was revoked`,
        );
      }
      if (params.referenceAudioSha256 === undefined) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          'CONSENT_DENIED: Cloning synthesis requires a matching referenceAudioSha256',
        );
      }
      const normalizedRef = normalizeSha256(params.referenceAudioSha256);
      if (normalizedRef !== binding.referenceAudioSha256) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          'CONSENT_DENIED: Reference audio SHA-256 digest does not match consented voice binding',
        );
      }
      if (params.speakerId === undefined || params.speakerId.trim() !== binding.speakerId) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          'CONSENT_DENIED: Speaker identity does not match consented voice binding',
        );
      }
      if (!binding.scope.purposes.includes(params.purpose)) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          `CONSENT_DENIED: Purpose "${params.purpose}" is outside the consented cloning scope`,
        );
      }
      if (
        binding.scope.languages !== undefined &&
        (params.language === undefined || !binding.scope.languages.includes(params.language))
      ) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          `CONSENT_DENIED: Language "${params.language ?? ''}" is outside the consented cloning scope`,
        );
      }
      if (
        binding.scope.modelIds !== undefined &&
        (params.modelId === undefined || !binding.scope.modelIds.includes(params.modelId))
      ) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          `CONSENT_DENIED: Model "${params.modelId ?? ''}" is outside the consented cloning scope`,
        );
      }
      if (!binding.scope.allowCommercial && params.commercial === true) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          'CONSENT_DENIED: Commercial synthesis is excluded from the consented cloning scope',
        );
      }
      if (
        params.modelId === 'chatterbox-fa' &&
        (binding.scope.allowCommercial || params.purpose !== 'personal-noncommercial')
      ) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          'CONSENT_DENIED: Chatterbox Persian cloning requires personal-noncommercial scope',
        );
      }
      return voice;
    },
  };
}

export interface TTSRequestWithConsent {
  readonly text: string;
  readonly voiceId?: string;
  readonly purpose: string;
  readonly userId: string;
  readonly referenceAudioSha256?: string;
  readonly speakerId?: string;
  readonly language?: string;
  readonly modelId?: string;
  readonly commercial?: boolean;
  readonly cloningConsentStore?: VoiceCloningConsentStore;
  readonly onBeforeInvoke?: () => void | Promise<void>;
}

export async function synthesizeWithConsent(
  ttsAdapter: ProviderV2,
  consentManager: VoiceConsentManager,
  auditLog: SynthesisAuditLog,
  request: TTSRequestWithConsent,
): Promise<CapabilityResult> {
  const cloningRequested =
    request.referenceAudioSha256 !== undefined ||
    request.speakerId !== undefined ||
    request.cloningConsentStore !== undefined;

  if (cloningRequested && !request.voiceId) {
    throw new VoiceConsentError(
      'CONSENT_DENIED',
      'CONSENT_DENIED: Voice cloning requires an enrolled consented voiceId',
    );
  }

  if (!request.voiceId) {
    if (request.onBeforeInvoke !== undefined) {
      await request.onBeforeInvoke();
    }
    const result = await ttsAdapter.invoke('speech.synthesize', {
      text: request.text,
      ...(request.language === undefined ? {} : { language: request.language }),
    });
    return result;
  }

  const assertAuthorized = (): VoiceIdentity => {
    if (cloningRequested) {
      if (request.cloningConsentStore === undefined) {
        throw new VoiceConsentError(
          'CONSENT_DENIED',
          'CONSENT_DENIED: Voice cloning requires a bound cloning consent store',
        );
      }
      return request.cloningConsentStore.verifyBinding(request.voiceId!, {
        purpose: request.purpose,
        userId: request.userId,
        ...(request.referenceAudioSha256 === undefined
          ? {}
          : { referenceAudioSha256: request.referenceAudioSha256 }),
        ...(request.speakerId === undefined ? {} : { speakerId: request.speakerId }),
        ...(request.language === undefined ? {} : { language: request.language }),
        ...(request.modelId === undefined ? {} : { modelId: request.modelId }),
        ...(request.commercial === undefined ? {} : { commercial: request.commercial }),
      });
    }
    return requireVoiceConsent(consentManager, request.voiceId!, {
      purpose: request.purpose,
      userId: request.userId,
    });
  };

  let voice = assertAuthorized();
  if (request.onBeforeInvoke !== undefined) {
    await request.onBeforeInvoke();
    voice = assertAuthorized();
  }

  const result = await ttsAdapter.invoke('speech.synthesize', {
    text: request.text,
    voiceId: request.voiceId,
    ...(request.language === undefined ? {} : { language: request.language }),
  });

  // Re-verify consent at synthesis completion so mid-flight revocation blocks output & audit.
  voice = assertAuthorized();

  if (result.status === 'succeeded' && result.outputs.length > 0) {
    const output = result.outputs[0]!;
    const resultWithMetadata = attachVoiceMetadata(result, voice, request.purpose);
    const binding = request.cloningConsentStore?.getBinding(voice.id);

    auditLog.record({
      voiceIdentityId: voice.id,
      voiceDisplayName: voice.displayName,
      capability: binding === undefined ? 'speech.synthesize' : 'voice.clone',
      userId: request.userId,
      purpose: request.purpose,
      inputText: request.text,
      outputAssetId: output.assetId,
      providerId: result.provenance.providerId,
      modelId: result.provenance.modelId,
      consentRecordId: voice.consentRecordId,
      ...(binding === undefined
        ? {}
        : {
            metadata: {
              referenceAudioSha256: binding.referenceAudioSha256,
              speakerId: binding.speakerId,
              allowCommercial: binding.scope.allowCommercial,
              ...(request.language === undefined ? {} : { language: request.language }),
              ...(request.modelId === undefined ? {} : { modelId: request.modelId }),
            },
          }),
    });

    return resultWithMetadata;
  }

  return result;
}
