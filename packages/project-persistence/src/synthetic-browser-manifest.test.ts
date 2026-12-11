import { describe, expect, it, vi } from 'vitest';
import {
  captureBrowserSources,
  compareSyntheticBrowserManifest,
  createSyntheticBrowserManifest,
} from './browser.js';
import type { BrowserCaptureResult } from './browser-source-capture.js';

type Capture = Extract<BrowserCaptureResult, { status: 'captured' }>;

const limits = {
  trust: 'untrusted',
  completeness: 'unproven',
  atomicityProven: false,
  writerExclusionProven: false,
  sourceIdentityProven: false,
  backup: false,
  migrationEligible: false,
} as const;

function fixture(): Capture {
  return {
    status: 'captured',
    trust: 'untrusted',
    completeness: 'unproven',
    provenance: {
      origin: 'synthetic://port-02',
      profileId: 'synthetic-port-02',
      verification: 'caller-supplied-unverified',
    },
    backup: false,
    migrationEligible: false,
    localStorage: [{ key: 'K', value: '\ud800' }],
    opfs: {
      state: 'available',
      directories: ['x', 'z'],
      files: [{ path: 'x/f', bytes: new Uint8Array([0, 255]) }],
    },
  };
}

async function manifest(input: unknown) {
  const result = await createSyntheticBrowserManifest(input);
  expect(result.status).toBe('manifest');
  if (result.status !== 'manifest') throw new Error('synthetic manifest unavailable');
  return result.manifest;
}

describe('synthetic browser comparison manifests', () => {
  it('binds a canonical byte encoding to a known SHA-256 vector regardless of entry order', async () => {
    const initial = fixture();
    const reordered = {
      ...initial,
      opfs: { ...initial.opfs, directories: [...initial.opfs.directories].reverse() },
    };
    const result = await createSyntheticBrowserManifest(initial);
    expect(result).toEqual({
      status: 'manifest',
      ...limits,
      manifest: {
        format: 'joy-port02-synthetic-capture-v1',
        sha256: '437bc5e6913a2c55772aa27fac2831462c0fbebd584a79c42e974610529c3793',
      },
    });
    expect(await manifest(reordered)).toEqual(await manifest(initial));
  });

  it('detects a later synthetic browser edit using real capture capabilities and a serialized manifest', async () => {
    const values = new Map([['private-key', 'synthetic-provider-secret']]);
    const data = new Uint8Array([1, 3, 7, 255]);
    let writes = 0;
    const rejectWrite = () => {
      writes++;
      throw new Error('unexpected write');
    };
    const storage = {
      get length() {
        return values.size;
      },
      key: (i: number) => [...values.keys()][i] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: rejectWrite,
      removeItem: rejectWrite,
      clear: rejectWrite,
    };
    const file = {
      name: 'secret-file',
      kind: 'file' as const,
      isSameEntry: async (other: unknown) => other === file,
      getFile: async () => ({
        size: data.length,
        lastModified: 5,
        stream: () => new Blob([data.slice()]).stream(),
      }),
      createWritable: rejectWrite,
    };
    const root = {
      kind: 'directory' as const,
      async *entries() {
        yield ['secret-file', file];
      },
      removeEntry: rejectWrite,
    };
    const input = {
      provenance: { origin: 'synthetic://port-02', profileId: 'synthetic-port-02' },
      storage,
      opfsRoot: root,
    };
    const before = await captureBrowserSources(input);
    expect(before.status).toBe('captured');
    const sourceBefore = structuredClone(before);
    const saved = JSON.parse(JSON.stringify(await manifest(before))) as unknown;
    expect(JSON.stringify(saved)).not.toMatch(/private-key|provider|secret|file|1,3,7,255/i);
    expect(await compareSyntheticBrowserManifest(saved, before)).toEqual({
      status: 'match',
      ...limits,
    });

    values.set('private-key', 'synthetic-later-edit');
    data[0] = 99;
    const after = await captureBrowserSources(input);
    expect(await compareSyntheticBrowserManifest(saved, after)).toEqual({
      status: 'changed',
      ...limits,
    });
    expect(before).toEqual(sourceBefore);
    expect([...data]).toEqual([99, 3, 7, 255]);
    expect(values.get('private-key')).toBe('synthetic-later-edit');
    expect(writes).toBe(0);
  });

  it('binds all supplied names, exact string code units, empty directories, and file bytes', async () => {
    const base = fixture();
    const baseline = await manifest(base);
    const variants: Capture[] = [
      { ...base, localStorage: [{ key: 'L', value: '\ud800' }] },
      { ...base, localStorage: [{ key: 'K', value: '\ud801' }] },
      { ...base, localStorage: [...base.localStorage, { key: '', value: '' }] },
      { ...base, localStorage: [] },
      { ...base, opfs: { ...base.opfs, directories: ['x', 'zz'] } },
      { ...base, opfs: { ...base.opfs, directories: ['x'] } },
      {
        ...base,
        opfs: { ...base.opfs, files: [{ path: 'x/g', bytes: new Uint8Array([0, 255]) }] },
      },
      {
        ...base,
        opfs: { ...base.opfs, files: [{ path: 'x/f', bytes: new Uint8Array([0, 254]) }] },
      },
      { ...base, opfs: { ...base.opfs, files: [{ path: 'x/f', bytes: new Uint8Array([0]) }] } },
      { ...base, opfs: { ...base.opfs, files: [] } },
    ];
    for (const later of variants) {
      expect(await compareSyntheticBrowserManifest(baseline, later)).toEqual({
        status: 'changed',
        ...limits,
      });
    }
    const splitA = { ...base, localStorage: [{ key: 'ab', value: 'c' }] };
    const splitB = { ...base, localStorage: [{ key: 'a', value: 'bc' }] };
    expect(await compareSyntheticBrowserManifest(await manifest(splitA), splitB)).toEqual({
      status: 'changed',
      ...limits,
    });
    expect(base).toEqual(fixture());
  });

  it('sorts all entries while keeping each value and byte sequence bound to its name', async () => {
    const base = fixture();
    const first: Capture = {
      ...base,
      localStorage: [
        { key: 'b', value: 'two' },
        { key: 'a', value: 'one' },
      ],
      opfs: {
        ...base.opfs,
        files: [
          { path: 'x/b', bytes: new Uint8Array([2]) },
          { path: 'x/a', bytes: new Uint8Array([1]) },
        ],
      },
    };
    const reordered = {
      ...first,
      localStorage: [...first.localStorage].reverse(),
      opfs: { ...first.opfs, files: [...first.opfs.files].reverse() },
    };
    const baseline = await manifest(first);
    expect(await compareSyntheticBrowserManifest(baseline, reordered)).toEqual({
      status: 'match',
      ...limits,
    });
    const swapped = {
      ...first,
      localStorage: [
        { key: 'b', value: 'one' },
        { key: 'a', value: 'two' },
      ],
    };
    const swappedFiles = {
      ...first,
      opfs: {
        ...first.opfs,
        files: [
          { path: 'x/b', bytes: new Uint8Array([1]) },
          { path: 'x/a', bytes: new Uint8Array([2]) },
        ],
      },
    };
    for (const later of [swapped, swappedFiles]) {
      expect(await compareSyntheticBrowserManifest(baseline, later)).toEqual({
        status: 'changed',
        ...limits,
      });
    }
  });

  it('uses a private copy when the caller changes bytes while hashing is pending', async () => {
    const capture = fixture();
    const expected = await manifest(capture);
    const originalDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const digest = vi
      .spyOn(globalThis.crypto.subtle, 'digest')
      .mockImplementationOnce(async (algorithm, data) => {
        await paused;
        return originalDigest(algorithm, data);
      });
    try {
      const pending = createSyntheticBrowserManifest(capture);
      capture.opfs.files[0]!.bytes[0] = 77;
      resume();
      expect(await pending).toEqual({ status: 'manifest', ...limits, manifest: expected });
      expect([...capture.opfs.files[0]!.bytes]).toEqual([77, 255]);
    } finally {
      resume();
      digest.mockRestore();
    }
  });

  it('refuses incomplete, malformed and unsupported-origin or profile captures without disclosing input', async () => {
    const base = fixture();
    const baseline = await manifest(base);
    const cases: [unknown, string][] = [
      [{ status: 'incomplete', diagnostic: { secret: 'do-not-return' } }, 'incomplete-capture'],
      [
        { ...base, provenance: { ...base.provenance, origin: 'joy-media-app://renderer' } },
        'unsupported-provenance',
      ],
      [
        { ...base, provenance: { ...base.provenance, profileId: 'real-private-profile' } },
        'unsupported-provenance',
      ],
      [
        { ...base, provenance: { ...base.provenance, verification: 'verified' } },
        'invalid-capture',
      ],
      [{ ...base, localStorage: undefined }, 'invalid-capture'],
      [{ ...base, opfs: { ...base.opfs, state: 'unavailable' } }, 'invalid-capture'],
      [{ ...base, localStorage: [...base.localStorage, base.localStorage[0]] }, 'invalid-capture'],
      [{ ...base, opfs: { ...base.opfs, directories: [] } }, 'invalid-capture'],
      [
        { ...base, opfs: { ...base.opfs, files: [{ path: 'x/f', bytes: [0, 255] }] } },
        'invalid-capture',
      ],
      [
        {
          ...base,
          opfs: {
            ...base.opfs,
            files: [{ path: 'x/f', bytes: new Uint8Array(new SharedArrayBuffer(2)) }],
          },
        },
        'invalid-capture',
      ],
      [{ ...base, localStorage: new Array(10_001) }, 'invalid-capture'],
    ];
    for (const [input, code] of cases) {
      const created = await createSyntheticBrowserManifest(input);
      const compared = await compareSyntheticBrowserManifest(baseline, input);
      expect(created).toEqual({ status: 'incomparable', ...limits, diagnostic: { code } });
      expect(compared).toEqual({ status: 'incomparable', ...limits, diagnostic: { code } });
      expect(JSON.stringify([created, compared])).not.toMatch(
        /do-not-return|real-private-profile|joy-media-app/,
      );
    }
    const detached = fixture();
    structuredClone(detached.opfs.files[0]!.bytes.buffer, {
      transfer: [detached.opfs.files[0]!.bytes.buffer as ArrayBuffer],
    });
    expect(await createSyntheticBrowserManifest(detached)).toMatchObject({
      status: 'incomparable',
      diagnostic: { code: 'invalid-capture' },
    });
  });

  it('rejects malformed or extended manifests and redacts hash errors', async () => {
    const base = fixture();
    const baseline = await manifest(base);
    for (const invalid of [
      null,
      {},
      { ...baseline, sha256: 'a' },
      { ...baseline, sha256: 'A'.repeat(64) },
      { ...baseline, format: 'unknown' },
      { ...baseline, secret: 'do-not-return' },
      { ...baseline, [Symbol('extra')]: 1 },
    ]) {
      const result = await compareSyntheticBrowserManifest(invalid, base);
      expect(result).toEqual({
        status: 'incomparable',
        ...limits,
        diagnostic: { code: 'invalid-manifest' },
      });
      expect(JSON.stringify(result)).not.toContain('do-not-return');
    }
    const digest = vi
      .spyOn(globalThis.crypto.subtle, 'digest')
      .mockRejectedValueOnce(new Error('secret-crypto-failure'));
    try {
      const result = await createSyntheticBrowserManifest(base);
      expect(result).toEqual({
        status: 'incomparable',
        ...limits,
        diagnostic: { code: 'hash-unavailable' },
      });
      expect(JSON.stringify(result)).not.toContain('secret-crypto-failure');
    } finally {
      digest.mockRestore();
    }
    const malformedDigest = vi
      .spyOn(globalThis.crypto.subtle, 'digest')
      .mockResolvedValueOnce(new ArrayBuffer(1));
    try {
      expect(await createSyntheticBrowserManifest(base)).toEqual({
        status: 'incomparable',
        ...limits,
        diagnostic: { code: 'hash-unavailable' },
      });
    } finally {
      malformedDigest.mockRestore();
    }
  });
});
