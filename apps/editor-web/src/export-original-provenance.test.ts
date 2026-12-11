import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AssetRecordV1 } from '@joy-media/project-schema';
import {
  verifyExportOriginalCandidate,
  type ExportOriginalCandidate,
} from './export-original-provenance.js';

const bytes = 'synthetic original';
const hash = createHash('sha256').update(bytes).digest('hex');
const blob = new Blob([bytes], { type: 'video/mp4' });
const base: AssetRecordV1 = { id: 'clip', kind: 'video', displayName: 'Synthetic clip' };
const record: AssetRecordV1 = { ...base, sha256: hash, bytes: blob.size };
const original: ExportOriginalCandidate = { assetId: 'clip', provenance: 'project-original', blob };

describe('export original candidate contract', () => {
  it('accepts the same verified original bytes, including a SHA-only project record', async () => {
    expect(await verifyExportOriginalCandidate('clip', record, original)).toBe(blob);
    expect(await verifyExportOriginalCandidate('clip', { ...base, sha256: hash }, original)).toBe(
      blob,
    );
  });

  it('rejects proxies and unknown provenance even when their bytes match', async () => {
    for (const provenance of ['proxy', 'unknown'] as const) {
      expect(
        await verifyExportOriginalCandidate('clip', record, { ...original, provenance }),
      ).toBeUndefined();
    }
  });

  it('rejects wrong bytes, identities, unresolved imports and absent project identity', async () => {
    expect(
      await verifyExportOriginalCandidate('clip', record, {
        ...original,
        blob: new Blob(['synthetic proxy']),
      }),
    ).toBeUndefined();
    expect(await verifyExportOriginalCandidate('other', record, original)).toBeUndefined();
    expect(
      await verifyExportOriginalCandidate('clip', record, { ...original, assetId: 'other' }),
    ).toBeUndefined();
    expect(
      await verifyExportOriginalCandidate(
        'clip',
        { ...record, originalIdentity: { state: 'unresolved-import' } },
        original,
      ),
    ).toBeUndefined();
    expect(await verifyExportOriginalCandidate('clip', undefined, original)).toBeUndefined();
    expect(
      await verifyExportOriginalCandidate('clip', { ...base, bytes: blob.size }, original, {
        sha256: hash,
      }),
    ).toBeUndefined();
  });

  it('rejects malformed or conflicting project and catalog claims', async () => {
    expect(
      await verifyExportOriginalCandidate('clip', { ...record, bytes: 0 }, original),
    ).toBeUndefined();
    expect(
      await verifyExportOriginalCandidate('clip', record, original, { malformed: true }),
    ).toBeUndefined();
    expect(
      await verifyExportOriginalCandidate('clip', record, original, { sha256: '0'.repeat(64) }),
    ).toBeUndefined();
    expect(
      await verifyExportOriginalCandidate('clip', record, original, { bytes: blob.size + 1 }),
    ).toBeUndefined();
  });
});
