import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTTSAdapter } from './index.js';
import { createVoiceConsentManager, createSynthesisAuditLog } from '@joy-media/provider-sdk';
import {
  createPersianChatterboxManifest,
  PERSIAN_CHATTERBOX_CHECKPOINT_FILENAME,
  PERSIAN_CHATTERBOX_CHECKPOINT_SHA256,
  PERSIAN_CHATTERBOX_CHECKPOINT_SIZE_BYTES,
  PERSIAN_CHATTERBOX_LICENSE_METADATA,
  PERSIAN_CHATTERBOX_MIT_ATTRIBUTION_TEXT,
  PERSIAN_CHATTERBOX_MIT_COMMIT,
  reconcilePersianChatterboxLicenseNotice,
  verifyWeightManifest,
} from './chatterbox-manifest.js';
import {
  createVoiceCloningConsentStore,
  synthesizeWithConsent,
  VoiceConsentError,
} from './consent-tts.js';

describe('TTS with Consent', () => {
  const createTestSetup = async () => {
    const ttsAdapter = createTTSAdapter({
      execution: 'worker-local',
      engine: 'kokoro',
    });
    const consentManager = createVoiceConsentManager();
    const auditLog = createSynthesisAuditLog();
    return { ttsAdapter, consentManager, auditLog };
  };

  describe('synthesizeWithConsent', () => {
    it('allows synthesis when consent is granted', async () => {
      const { ttsAdapter, consentManager, auditLog } = await createTestSetup();
      const invoke = vi.spyOn(ttsAdapter, 'invoke');
      const voice = await consentManager.enrollVoice({
        displayName: 'Test Voice',
        allowedPurposes: ['narration'],
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      const result = await synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
        text: 'Hello world',
        voiceId: voice.id,
        purpose: 'narration',
        userId: 'user-1',
      });

      expect(result.status).toBe('succeeded');
      expect(result.outputs).toHaveLength(1);
      expect(result.outputs[0]!.metadata!.voiceIdentityId).toBe(voice.id);
      expect(result.outputs[0]!.metadata!.voiceDisplayName).toBe('Test Voice');
      expect(result.outputs[0]!.metadata!.isCloned).toBe(true);
      expect(result.outputs[0]!.metadata!.consentRecordId).toBe(voice.consentRecordId);
      expect(result.outputs[0]!.metadata!.purpose).toBe('narration');
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith('speech.synthesize', {
        text: 'Hello world',
        voiceId: voice.id,
      });

      const auditEntries = auditLog.getAllEntries();
      expect(auditEntries).toHaveLength(1);
      expect(auditEntries[0]!.voiceIdentityId).toBe(voice.id);
      expect(auditEntries[0]!.userId).toBe('user-1');
      expect(auditEntries[0]!.purpose).toBe('narration');
      expect(auditEntries[0]!.inputText).toBe('Hello world');
    });

    it('throws error when consent is denied', async () => {
      const { ttsAdapter, consentManager, auditLog } = await createTestSetup();
      const voice = await consentManager.enrollVoice({
        displayName: 'Test Voice',
        allowedPurposes: ['narration'],
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      consentManager.revokeConsent(voice.consentRecordId, 'Owner withdrew consent');

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Hello world',
          voiceId: voice.id,
          purpose: 'narration',
          userId: 'user-1',
        }),
      ).rejects.toThrow(VoiceConsentError);

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Hello world',
          voiceId: voice.id,
          purpose: 'narration',
          userId: 'user-1',
        }),
      ).rejects.toThrow('CONSENT_DENIED');

      const auditEntries = auditLog.getAllEntries();
      expect(auditEntries).toHaveLength(0);
    });

    it('throws error when voice is suspended', async () => {
      const { ttsAdapter, consentManager, auditLog } = await createTestSetup();
      const voice = await consentManager.enrollVoice({
        displayName: 'Test Voice',
        allowedPurposes: ['narration'],
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      consentManager.suspendVoice(voice.id, 'Under review');

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Hello world',
          voiceId: voice.id,
          purpose: 'narration',
          userId: 'user-1',
        }),
      ).rejects.toThrow(VoiceConsentError);

      const auditEntries = auditLog.getAllEntries();
      expect(auditEntries).toHaveLength(0);
    });

    it('throws error when voice is revoked', async () => {
      const { ttsAdapter, consentManager, auditLog } = await createTestSetup();
      const voice = await consentManager.enrollVoice({
        displayName: 'Test Voice',
        allowedPurposes: ['narration'],
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      consentManager.revokeVoice(voice.id, 'Voice revoked');

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Hello world',
          voiceId: voice.id,
          purpose: 'narration',
          userId: 'user-1',
        }),
      ).rejects.toThrow(VoiceConsentError);

      const auditEntries = auditLog.getAllEntries();
      expect(auditEntries).toHaveLength(0);
    });

    it('throws error when voice is deleted', async () => {
      const { ttsAdapter, consentManager, auditLog } = await createTestSetup();
      const voice = await consentManager.enrollVoice({
        displayName: 'Test Voice',
        allowedPurposes: ['narration'],
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      await consentManager.deleteVoice(voice.id);

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Hello world',
          voiceId: voice.id,
          purpose: 'narration',
          userId: 'user-1',
        }),
      ).rejects.toThrow(VoiceConsentError);

      const auditEntries = auditLog.getAllEntries();
      expect(auditEntries).toHaveLength(0);
    });

    it('throws error when voice not found', async () => {
      const { ttsAdapter, consentManager, auditLog } = await createTestSetup();

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Hello world',
          voiceId: 'non-existent',
          purpose: 'narration',
          userId: 'user-1',
        }),
      ).rejects.toThrow(VoiceConsentError);

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Hello world',
          voiceId: 'non-existent',
          purpose: 'narration',
          userId: 'user-1',
        }),
      ).rejects.toThrow('VOICE_NOT_FOUND');

      const auditEntries = auditLog.getAllEntries();
      expect(auditEntries).toHaveLength(0);
    });

    it('throws error when purpose not allowed', async () => {
      const { ttsAdapter, consentManager, auditLog } = await createTestSetup();
      const voice = await consentManager.enrollVoice({
        displayName: 'Test Voice',
        allowedPurposes: ['narration'],
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Hello world',
          voiceId: voice.id,
          purpose: 'demo',
          userId: 'user-1',
        }),
      ).rejects.toThrow(VoiceConsentError);

      const auditEntries = auditLog.getAllEntries();
      expect(auditEntries).toHaveLength(0);
    });

    it('throws error when user not authorized', async () => {
      const { ttsAdapter, consentManager, auditLog } = await createTestSetup();
      const invoke = vi.spyOn(ttsAdapter, 'invoke');
      const voice = await consentManager.enrollVoice({
        displayName: 'Test Voice',
        allowedPurposes: ['narration'],
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Hello world',
          voiceId: voice.id,
          purpose: 'narration',
          userId: 'user-2',
        }),
      ).rejects.toThrow(VoiceConsentError);

      expect(invoke).not.toHaveBeenCalled();
      const auditEntries = auditLog.getAllEntries();
      expect(auditEntries).toHaveLength(0);
    });

    it('allows synthesis without voiceId (no consent check)', async () => {
      const { ttsAdapter, consentManager, auditLog } = await createTestSetup();

      const result = await synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
        text: 'Hello world',
        purpose: 'narration',
        userId: 'user-1',
      });

      expect(result.status).toBe('succeeded');
      expect(result.outputs).toHaveLength(1);

      const auditEntries = auditLog.getAllEntries();
      expect(auditEntries).toHaveLength(0);
    });

    it('CRITICAL: cloned voice cannot be used without active consent', async () => {
      const { ttsAdapter, consentManager, auditLog } = await createTestSetup();
      const invoke = vi.spyOn(ttsAdapter, 'invoke');
      const voice = await consentManager.enrollVoice({
        displayName: 'Cloned Voice',
        allowedPurposes: ['narration'],
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      consentManager.revokeConsent(voice.consentRecordId, 'Owner withdrew consent');

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Hello world',
          voiceId: voice.id,
          purpose: 'narration',
          userId: 'user-1',
        }),
      ).rejects.toThrow(VoiceConsentError);

      expect(invoke).not.toHaveBeenCalled();
      const auditEntries = auditLog.getAllEntries();
      expect(auditEntries).toHaveLength(0);
    });
  });

  describe('SOUND-02-T1 revocable voice-cloning consent binding', () => {
    const referenceSha = 'a'.repeat(64);
    const otherSha = 'b'.repeat(64);

    it('binds consent to reference audio digest, speaker, and scope and records clone audit metadata', async () => {
      const ttsAdapter = createTTSAdapter({
        execution: 'worker-local',
        engine: 'chatterbox',
        modelId: 'chatterbox-fa',
      });
      const consentManager = createVoiceConsentManager();
      const auditLog = createSynthesisAuditLog();
      const cloningStore = createVoiceCloningConsentStore(consentManager);
      const invoke = vi.spyOn(ttsAdapter, 'invoke');

      const voice = await cloningStore.enrollVoiceWithConsent({
        displayName: 'Consented Persian Speaker',
        speakerId: 'speaker-fa-01',
        referenceAudioSha256: referenceSha,
        scope: {
          purposes: ['personal-noncommercial'],
          languages: ['fa-IR'],
          modelIds: ['chatterbox-fa'],
          allowCommercial: false,
        },
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      const result = await synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
        text: 'سلام! امروز می‌خواهیم شروع کنیم.',
        voiceId: voice.id,
        purpose: 'personal-noncommercial',
        userId: 'user-1',
        referenceAudioSha256: referenceSha,
        speakerId: 'speaker-fa-01',
        language: 'fa-IR',
        modelId: 'chatterbox-fa',
        commercial: false,
        cloningConsentStore: cloningStore,
      });

      expect(result.status).toBe('succeeded');
      expect(invoke).toHaveBeenCalledTimes(1);
      const entries = auditLog.getAllEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]!).toMatchObject({
        capability: 'voice.clone',
        voiceIdentityId: voice.id,
        purpose: 'personal-noncommercial',
        metadata: {
          referenceAudioSha256: referenceSha,
          speakerId: 'speaker-fa-01',
          allowCommercial: false,
          language: 'fa-IR',
          modelId: 'chatterbox-fa',
        },
      });
    });

    it('refuses unconsented cloning when voiceId or bound cloning store is omitted', async () => {
      const { ttsAdapter, consentManager, auditLog } = await createTestSetup();
      const invoke = vi.spyOn(ttsAdapter, 'invoke');

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Clone attempt without consent',
          purpose: 'narration',
          userId: 'user-1',
          referenceAudioSha256: referenceSha,
          speakerId: 'speaker-1',
        }),
      ).rejects.toThrow(VoiceConsentError);

      const voice = await consentManager.enrollVoice({
        displayName: 'Unbound Voice',
        allowedPurposes: ['narration'],
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Clone attempt without binding store',
          voiceId: voice.id,
          purpose: 'narration',
          userId: 'user-1',
          referenceAudioSha256: referenceSha,
          speakerId: 'speaker-1',
        }),
      ).rejects.toThrow('CONSENT_DENIED');

      expect(invoke).not.toHaveBeenCalled();
      expect(auditLog.getAllEntries()).toHaveLength(0);
    });

    it('refuses mismatched reference audio digest, speaker, language, model, or commercial scope', async () => {
      const ttsAdapter = createTTSAdapter({
        execution: 'worker-local',
        engine: 'chatterbox',
        modelId: 'chatterbox-fa',
      });
      const consentManager = createVoiceConsentManager();
      const auditLog = createSynthesisAuditLog();
      const cloningStore = createVoiceCloningConsentStore(consentManager);
      const invoke = vi.spyOn(ttsAdapter, 'invoke');

      const voice = await cloningStore.enrollVoiceWithConsent({
        displayName: 'Scoped Persian Speaker',
        speakerId: 'speaker-fa-01',
        referenceAudioSha256: referenceSha,
        scope: {
          purposes: ['personal-noncommercial'],
          languages: ['fa-IR'],
          modelIds: ['chatterbox-fa'],
          allowCommercial: false,
        },
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      const base = {
        text: 'متن آزمایشی',
        voiceId: voice.id,
        purpose: 'personal-noncommercial',
        userId: 'user-1',
        referenceAudioSha256: referenceSha,
        speakerId: 'speaker-fa-01',
        language: 'fa-IR',
        modelId: 'chatterbox-fa',
        commercial: false,
        cloningConsentStore: cloningStore,
      } as const;

      for (const mismatch of [
        { referenceAudioSha256: otherSha },
        { speakerId: 'speaker-other' },
        { language: 'en-US' },
        { modelId: 'chatterbox-en' },
        { commercial: true },
      ]) {
        await expect(
          synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
            ...base,
            ...mismatch,
          }),
        ).rejects.toThrow(VoiceConsentError);
      }

      expect(invoke).not.toHaveBeenCalled();
      expect(auditLog.getAllEntries()).toHaveLength(0);
    });

    it('refuses cloning when revoked before synthesis or right at pre-synthesis confirmation', async () => {
      const { ttsAdapter, consentManager, auditLog } = await createTestSetup();
      const cloningStore = createVoiceCloningConsentStore(consentManager);
      const invoke = vi.spyOn(ttsAdapter, 'invoke');

      const voice = await cloningStore.enrollVoiceWithConsent({
        displayName: 'Revocable Speaker',
        speakerId: 'speaker-1',
        referenceAudioSha256: referenceSha,
        scope: {
          purposes: ['narration'],
          languages: ['en-US'],
          modelIds: ['chatterbox-en'],
          allowCommercial: false,
        },
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Stop right before invoke',
          voiceId: voice.id,
          purpose: 'narration',
          userId: 'user-1',
          referenceAudioSha256: referenceSha,
          speakerId: 'speaker-1',
          language: 'en-US',
          modelId: 'chatterbox-en',
          cloningConsentStore: cloningStore,
          onBeforeInvoke: () => {
            cloningStore.revokeBinding(voice.id, 'User revoked before synthesis');
          },
        }),
      ).rejects.toThrow('CONSENT_DENIED');

      expect(invoke).not.toHaveBeenCalled();
      expect(auditLog.getAllEntries()).toHaveLength(0);
    });

    it('discards output and skips audit log if consent is revoked while synthesis is executing', async () => {
      const ttsAdapter = createTTSAdapter({ execution: 'worker-local', engine: 'chatterbox' });
      const consentManager = createVoiceConsentManager();
      const auditLog = createSynthesisAuditLog();
      const cloningStore = createVoiceCloningConsentStore(consentManager);

      const voice = await cloningStore.enrollVoiceWithConsent({
        displayName: 'Mid-flight Revocable Speaker',
        speakerId: 'speaker-1',
        referenceAudioSha256: referenceSha,
        scope: {
          purposes: ['narration'],
          languages: ['en-US'],
          modelIds: ['chatterbox-en'],
          allowCommercial: false,
        },
        allowedUsersOrTeams: ['user-1'],
        consentGrantedBy: 'user-1',
      });

      const originalInvoke = ttsAdapter.invoke.bind(ttsAdapter);
      vi.spyOn(ttsAdapter, 'invoke').mockImplementation(async (capability, input) => {
        const res = await originalInvoke(capability, input);
        cloningStore.revokeBinding(voice.id, 'Revoked mid-synthesis');
        return res;
      });

      await expect(
        synthesizeWithConsent(ttsAdapter, consentManager, auditLog, {
          text: 'Mid-flight test',
          voiceId: voice.id,
          purpose: 'narration',
          userId: 'user-1',
          referenceAudioSha256: referenceSha,
          speakerId: 'speaker-1',
          language: 'en-US',
          modelId: 'chatterbox-en',
          cloningConsentStore: cloningStore,
        }),
      ).rejects.toThrow('CONSENT_DENIED');

      expect(auditLog.getAllEntries()).toHaveLength(0);
    });
  });

  describe('SOUND-02-T1 Persian Chatterbox MIT license & weight manifest verifier', () => {
    it('reconciles the pinned 6afe503b MIT checkpoint against the bundled package notice file', () => {
      const noticePath = resolve(import.meta.dirname, '..', 'NOTICE.chatterbox-fa.txt');
      const noticeText = readFileSync(noticePath, 'utf8');
      const reconciled = reconcilePersianChatterboxLicenseNotice({
        sha256: PERSIAN_CHATTERBOX_CHECKPOINT_SHA256,
        sizeBytes: PERSIAN_CHATTERBOX_CHECKPOINT_SIZE_BYTES,
        noticeText,
        declaredLicense: 'MIT',
      });

      expect(reconciled).toMatchObject({
        reconciled: true,
        checkpointLicense: 'MIT',
        redistributable: true,
        author: 'Ramin Mahmoodi',
        upstreamMitCommit: PERSIAN_CHATTERBOX_MIT_COMMIT,
        historicalLicense: 'CC-BY-NC-4.0',
        productUsagePolicy: 'personal-noncommercial',
        diagnostics: [],
      });
      expect(PERSIAN_CHATTERBOX_LICENSE_METADATA.checkpointSha256).toBe(
        '6afe503b1b1202633ecaa3bc931358c26769d3532775cd4df1020ff014e53847',
      );
    });

    it('rejects unrecognized digest, wrong byte length, or missing MIT attribution notice', () => {
      expect(
        reconcilePersianChatterboxLicenseNotice({
          sha256: '0'.repeat(64),
          sizeBytes: PERSIAN_CHATTERBOX_CHECKPOINT_SIZE_BYTES,
          noticeText:
            PERSIAN_CHATTERBOX_MIT_ATTRIBUTION_TEXT + `\n${PERSIAN_CHATTERBOX_MIT_COMMIT}`,
        }),
      ).toMatchObject({
        reconciled: false,
        checkpointLicense: 'unrecognized',
        redistributable: false,
      });

      expect(
        reconcilePersianChatterboxLicenseNotice({
          sha256: PERSIAN_CHATTERBOX_CHECKPOINT_SHA256,
          sizeBytes: PERSIAN_CHATTERBOX_CHECKPOINT_SIZE_BYTES - 1,
          noticeText:
            PERSIAN_CHATTERBOX_MIT_ATTRIBUTION_TEXT + `\n${PERSIAN_CHATTERBOX_MIT_COMMIT}`,
        }),
      ).toMatchObject({
        reconciled: false,
        checkpointLicense: 'unrecognized',
      });

      expect(
        reconcilePersianChatterboxLicenseNotice({
          sha256: PERSIAN_CHATTERBOX_CHECKPOINT_SHA256,
          sizeBytes: PERSIAN_CHATTERBOX_CHECKPOINT_SIZE_BYTES,
          noticeText: 'No license attribution',
        }),
      ).toMatchObject({
        reconciled: false,
        redistributable: false,
        diagnostics: expect.arrayContaining([
          'MIT_LICENSE_TEXT_MISSING',
          'UPSTREAM_ATTRIBUTION_MISSING',
          'UPSTREAM_PROVENANCE_ANCHOR_MISSING',
        ]),
      });
    });

    it('verifies streamed disk weight manifests and rejects tampering or path traversal', () => {
      const dir = mkdtempSync(join(tmpdir(), 'joy-chatterbox-manifest-'));
      try {
        const companionBytes = Buffer.from('# Persian Chatterbox engine\n', 'utf8');
        const companionSha = createHash('sha256').update(companionBytes).digest('hex');
        const tokenizerBytes = Buffer.from('{"vocab":{}}\n', 'utf8');
        const tokenizerSha = createHash('sha256').update(tokenizerBytes).digest('hex');
        const noticeText = readFileSync(
          resolve(import.meta.dirname, '..', 'NOTICE.chatterbox-fa.txt'),
          'utf8',
        );

        writeFileSync(join(dir, 'persian_tts_engine.py'), companionBytes);
        writeFileSync(join(dir, 'grapheme_mtl_merged_expanded_v1.json'), tokenizerBytes);
        writeFileSync(join(dir, 'NOTICE.chatterbox-fa.txt'), noticeText, 'utf8');

        const manifest = createPersianChatterboxManifest({
          noticeRelativePath: 'NOTICE.chatterbox-fa.txt',
          companions: [
            {
              relativePath: 'persian_tts_engine.py',
              expectedSha256: companionSha,
              expectedBytes: companionBytes.byteLength,
              role: 'engine',
              license: 'MIT',
              redistributable: true,
            },
            {
              relativePath: 'grapheme_mtl_merged_expanded_v1.json',
              expectedSha256: tokenizerSha,
              expectedBytes: tokenizerBytes.byteLength,
              role: 'tokenizer',
              license: 'MIT',
              redistributable: true,
            },
          ],
        });

        // Verify disk files directly via streaming + pinned checkpoint via bounded reader.
        const diskOnlyManifest = {
          ...manifest,
          entries: manifest.entries.filter((entry) => entry.role !== 'checkpoint'),
        };
        expect(verifyWeightManifest(dir, diskOnlyManifest)).toMatchObject({
          verified: true,
          noticeVerified: true,
          redistributable: true,
        });

        const fullVerified = verifyWeightManifest(dir, manifest, {
          reader: (relativePath) => {
            if (relativePath === PERSIAN_CHATTERBOX_CHECKPOINT_FILENAME) {
              return {
                sha256: PERSIAN_CHATTERBOX_CHECKPOINT_SHA256,
                bytes: PERSIAN_CHATTERBOX_CHECKPOINT_SIZE_BYTES,
              };
            }
            if (relativePath === 'persian_tts_engine.py') {
              return { sha256: companionSha, bytes: companionBytes.byteLength };
            }
            if (relativePath === 'grapheme_mtl_merged_expanded_v1.json') {
              return { sha256: tokenizerSha, bytes: tokenizerBytes.byteLength };
            }
            return undefined;
          },
        });
        expect(fullVerified).toMatchObject({
          verified: true,
          modelId: 'chatterbox-fa',
          noticeVerified: true,
          redistributable: true,
        });

        // Same-length tamper triggers streaming SHA-256 digest-mismatch.
        const tamperedSameLength = Buffer.from(companionBytes);
        tamperedSameLength[2] = tamperedSameLength[2]! ^ 0x01;
        writeFileSync(join(dir, 'persian_tts_engine.py'), tamperedSameLength);
        expect(verifyWeightManifest(dir, diskOnlyManifest)).toMatchObject({
          verified: false,
          redistributable: false,
          entries: expect.arrayContaining([
            expect.objectContaining({
              relativePath: 'persian_tts_engine.py',
              status: 'digest-mismatch',
            }),
          ]),
        });

        // Different-length tamper triggers size-mismatch before digesting.
        writeFileSync(join(dir, 'persian_tts_engine.py'), Buffer.from('# Short\n'));
        expect(verifyWeightManifest(dir, diskOnlyManifest)).toMatchObject({
          verified: false,
          redistributable: false,
          entries: expect.arrayContaining([
            expect.objectContaining({
              relativePath: 'persian_tts_engine.py',
              status: 'size-mismatch',
            }),
          ]),
        });

        // Reject path traversal in manifest entries.
        const escapeManifest = {
          schemaVersion: 1 as const,
          modelId: 'chatterbox-fa' as const,
          entries: [
            {
              relativePath: '../escape.safetensors',
              expectedSha256: companionSha,
              expectedBytes: companionBytes.byteLength,
              role: 'base' as const,
              license: 'MIT',
              redistributable: false,
            },
          ],
        };
        expect(verifyWeightManifest(dir, escapeManifest)).toMatchObject({
          verified: false,
          entries: [expect.objectContaining({ status: 'invalid-path' })],
        });

        // Empty weight manifest must not report verified or redistributable.
        expect(
          verifyWeightManifest(dir, {
            schemaVersion: 1,
            modelId: 'chatterbox-fa',
            noticeRelativePath: 'NOTICE.chatterbox-fa.txt',
            entries: [],
          }),
        ).toMatchObject({
          verified: false,
          redistributable: false,
          diagnostics: expect.arrayContaining(['EMPTY_WEIGHT_MANIFEST']),
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
