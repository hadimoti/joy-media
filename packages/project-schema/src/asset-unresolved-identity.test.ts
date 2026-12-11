import { describe, expect, it } from 'vitest';
import * as schema from './index.js';

describe('unresolved imported original identity', () => {
  const source = schema.createEmptyEditorProject({
    projectId: 'source',
    title: 'Source',
    now: '2026-11-27T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
  }).visual;
  const validate = (originalIdentity: unknown, id = 'asset') =>
    schema
      .validateJoyProjectV1({
        ...source,
        assets: {
          [id]: {
            id,
            kind: 'image',
            displayName: 'Image',
            ...(originalIdentity === undefined ? {} : { originalIdentity }),
          },
        },
      })
      .filter((item) => item.path === `assets.${id}.originalIdentity`);

  it('accepts the exact marker and existing legacy records while rejecting invalid markers', () => {
    expect(validate(undefined)).toEqual([]);
    expect(validate({ state: 'unresolved-import' })).not.toEqual([]);
    expect(validate({ state: 'unresolved-import' }, 'unresolved-import-123')).toEqual([]);
    expect(
      validate(
        { state: 'unresolved-import', futureClaim: { version: 2 } },
        'unresolved-import-123',
      ),
    ).toEqual([]);
    expect(validate(undefined, 'unresolved-import-123')).toEqual([]);
    for (const invalid of [null, {}, { state: 'ready' }]) expect(validate(invalid)).not.toEqual([]);
  });

  it('identifies the reserved namespace without requiring a specific suffix format', () => {
    expect(schema.isUnresolvedImportAssetId('unresolved-import-' + 'a'.repeat(64))).toBe(true);
    expect(schema.isUnresolvedImportAssetId('unresolved-import-uuid-suffix')).toBe(true);
    expect(schema.isUnresolvedImportAssetId('asset-' + 'a'.repeat(64))).toBe(false);
  });
});
