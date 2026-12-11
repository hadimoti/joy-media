import { describe, expect, it } from 'vitest';
import { captureLegacyBrowserFixture } from './legacy-browser-capture.js';
import type { LegacyBrowserFixture } from './legacy-browser-capture.js';
import { reconcileJoyCodeFixture } from './joycode-fixture-reconciliation.js';

const prefix = 'joy-media-assets/joycode/';
const hashHello = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
const bytes = (value: string) => new TextEncoder().encode(value);

function meta(assetId: string) {
  return {
    assetId,
    displayName: 'private-name.md',
    kind: 'markdown',
    mimeType: 'text/markdown',
    sha256: hashHello,
    bytes: 5,
    createdAt: '2024-01-01T00:00:00.000Z',
    futureField: { preserve: true },
  };
}

function fixture(index: unknown, files: readonly { path: string; bytes: Uint8Array }[] = []) {
  return captureLegacyBrowserFixture({
    fixtureId: 'synthetic-joycode',
    origin: 'synthetic://port-02',
    localStorage: [{ key: 'unknown', value: 'kept' }],
    opfs: {
      state: 'available',
      files: [{ path: `${prefix}index.json`, bytes: bytes(JSON.stringify(index)) }, ...files],
    },
  });
}

describe('Joy Code fixture reconciliation', () => {
  it('reconciles released-format metadata to bytes and counts unindexed files without leaking source data', () => {
    const captured = fixture(
      [meta('jc-private')],
      [
        { path: `${prefix}jc-private.bin`, bytes: bytes('hello') },
        { path: `${prefix}unknown.bin`, bytes: bytes('extra') },
        { path: 'outside/not-joycode.bin', bytes: bytes('other') },
      ],
    );
    const before = structuredClone(captured);
    const result = reconcileJoyCodeFixture(captured.opfs);

    expect(result).toEqual({
      status: 'analyzed',
      backup: false,
      migrationEligible: false,
      entries: [{ index: 0, status: 'matching-bytes' }],
      unindexedFileCount: 1,
    });
    expect(JSON.stringify(result)).not.toMatch(/private|hello|unknown|2cf24d/);
    expect(captured).toEqual(before);
  });

  it('distinguishes a missing indexed file from an altered file', () => {
    const captured = fixture(
      [meta('jc-missing'), meta('jc-altered'), { ...meta('jc-size'), bytes: 6 }],
      [
        { path: `${prefix}jc-altered.bin`, bytes: bytes('jello') },
        { path: `${prefix}jc-size.bin`, bytes: bytes('hello') },
      ],
    );
    expect(reconcileJoyCodeFixture(captured.opfs)).toMatchObject({
      status: 'analyzed',
      entries: [
        { index: 0, status: 'missing-file' },
        { index: 1, status: 'integrity-mismatch' },
        { index: 2, status: 'integrity-mismatch' },
      ],
      unindexedFileCount: 0,
      migrationEligible: false,
    });
  });

  it('hashes captured bytes again rather than trusting the captured digest', () => {
    const captured = fixture(
      [meta('jc-a')],
      [{ path: `${prefix}jc-a.bin`, bytes: bytes('hello') }],
    );
    if (captured.opfs.state !== 'available') throw new Error('synthetic OPFS expected');
    const capturedFile = captured.opfs.files.find((file) => file.path === `${prefix}jc-a.bin`)!;
    expect(capturedFile.sha256).toBe(hashHello);
    capturedFile.bytes[0] = 0;
    expect(reconcileJoyCodeFixture(captured.opfs)).toMatchObject({
      status: 'analyzed',
      entries: [{ index: 0, status: 'integrity-mismatch' }],
    });
  });

  it('refuses to verify malformed metadata even if the bytes happen to match', () => {
    const captured = fixture(
      [
        { ...meta('jc-a'), sha256: 'not-a-hash' },
        { ...meta('jc-b'), bytes: 0 },
      ],
      [
        { path: `${prefix}jc-a.bin`, bytes: bytes('hello') },
        { path: `${prefix}jc-b.bin`, bytes: bytes('hello') },
      ],
    );
    expect(reconcileJoyCodeFixture(captured.opfs)).toMatchObject({
      entries: [
        { index: 0, status: 'invalid-metadata' },
        { index: 1, status: 'invalid-metadata' },
      ],
    });
  });

  it('reports every duplicate identity and does not claim an unindexed-file count', () => {
    const captured = fixture(
      [meta('jc-a'), meta('jc-a')],
      [
        { path: `${prefix}jc-a.bin`, bytes: bytes('hello') },
        { path: `${prefix}orphan.bin`, bytes: bytes('extra') },
      ],
    );
    expect(reconcileJoyCodeFixture(captured.opfs)).toMatchObject({
      entries: [
        { index: 0, status: 'duplicate-identity' },
        { index: 1, status: 'duplicate-identity' },
      ],
      unindexedFileCount: null,
    });
  });

  it('refuses path-like and missing identities without claiming unindexed files', () => {
    const captured = fixture([{ ...meta('../outside') }, { ...meta('jc-a'), assetId: null }]);
    expect(reconcileJoyCodeFixture(captured.opfs)).toMatchObject({
      entries: [
        { index: 0, status: 'invalid-identity' },
        { index: 1, status: 'invalid-identity' },
      ],
      unindexedFileCount: null,
    });
  });

  it('distinguishes unavailable OPFS, absent index and an empty present index', () => {
    expect(reconcileJoyCodeFixture({ state: 'unavailable' })).toMatchObject({
      status: 'incomplete',
      reason: 'opfs-unavailable',
      migrationEligible: false,
    });
    expect(reconcileJoyCodeFixture({ state: 'available', files: [] })).toMatchObject({
      status: 'incomplete',
      reason: 'index-missing',
      migrationEligible: false,
    });
    expect(reconcileJoyCodeFixture(fixture([]).opfs)).toMatchObject({
      status: 'analyzed',
      entries: [],
      unindexedFileCount: 0,
      migrationEligible: false,
    });
  });

  it.each([
    [new Uint8Array([0xff]), 'invalid-index-encoding'],
    [bytes('{bad'), 'invalid-index-json'],
    [bytes('{"not":"an array"}'), 'invalid-index-shape'],
  ])('reports a corrupt index without treating it as empty', (content, reason) => {
    const source: LegacyBrowserFixture['opfs'] = {
      state: 'available',
      files: [
        { path: `${prefix}index.json`, bytes: content },
        { path: `${prefix}secret.bin`, bytes: bytes('hello') },
      ],
    };
    const result = reconcileJoyCodeFixture(source);
    expect(result).toEqual({
      status: 'incomplete',
      reason,
      backup: false,
      migrationEligible: false,
    });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('refuses duplicate fixture paths and oversized indexes', () => {
    expect(
      reconcileJoyCodeFixture({
        state: 'available',
        files: [
          { path: `${prefix}index.json`, bytes: bytes('[]') },
          { path: `${prefix}index.json`, bytes: bytes('[]') },
        ],
      }),
    ).toMatchObject({ status: 'incomplete', reason: 'invalid-fixture' });
    expect(
      reconcileJoyCodeFixture({
        state: 'available',
        files: [{ path: `${prefix}index.json`, bytes: new Uint8Array(1024 * 1024 + 1) }],
      }),
    ).toMatchObject({ status: 'incomplete', reason: 'index-too-large' });
  });

  it('refuses shared, detached and resizable buffers instead of relying on mutable or vanished bytes', () => {
    const shared = new Uint8Array(new SharedArrayBuffer(2));
    const detached = bytes('[]');
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    const resizable = new Uint8Array(
      Reflect.construct(ArrayBuffer, [2, { maxByteLength: 4 }]) as ArrayBuffer,
    );
    expect((resizable.buffer as ArrayBuffer & { resizable?: boolean }).resizable).toBe(true);
    for (const content of [shared, detached, resizable]) {
      expect(
        reconcileJoyCodeFixture({
          state: 'available',
          files: [{ path: `${prefix}index.json`, bytes: content }],
        }),
      ).toMatchObject({ status: 'incomplete', reason: 'invalid-fixture' });
    }
  });

  it('bounds both the supplied file count and the parsed index row count', () => {
    const files = Array.from({ length: 10_001 }, (_, index) => ({
      path: `synthetic/${index}`,
      bytes: new Uint8Array(),
    }));
    expect(reconcileJoyCodeFixture({ state: 'available', files })).toMatchObject({
      status: 'incomplete',
      reason: 'fixture-too-large',
    });
    const tooManyRows = fixture(Array.from({ length: 10_001 }, () => null));
    expect(reconcileJoyCodeFixture(tooManyRows.opfs)).toMatchObject({
      status: 'incomplete',
      reason: 'fixture-too-large',
    });
  });

  it('refuses a fixture whose aggregate declared bytes exceed the capture limit', () => {
    const content = new Uint8Array(33 * 1024 * 1024);
    expect(
      reconcileJoyCodeFixture({
        state: 'available',
        files: [
          { path: 'synthetic/a', bytes: content },
          { path: 'synthetic/b', bytes: content },
        ],
      }),
    ).toMatchObject({ status: 'incomplete', reason: 'fixture-too-large' });
  });
});
