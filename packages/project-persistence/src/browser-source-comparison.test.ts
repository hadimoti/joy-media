import { describe, expect, it } from 'vitest';
import {
  BROWSER_CAPTURE_LIMITS,
  captureBrowserSources,
  compareBrowserCaptures,
} from './browser.js';
import type { BrowserCaptureResult } from './browser-source-capture.js';

type Captured = Extract<BrowserCaptureResult, { status: 'captured' }>;

function fixture(): Captured {
  return {
    status: 'captured',
    trust: 'untrusted',
    completeness: 'unproven',
    provenance: {
      origin: 'synthetic://private-origin',
      profileId: 'synthetic-private-profile',
      verification: 'caller-supplied-unverified',
    },
    backup: false,
    migrationEligible: false,
    localStorage: [
      { key: '__proto__', value: '\ud800\0x' },
      { key: 'private-key', value: 'private-value' },
    ],
    opfs: {
      state: 'available',
      directories: ['private-dir', 'empty-dir'],
      files: [{ path: 'private-dir/private-file', bytes: new Uint8Array([0, 128, 255]) }],
    },
  };
}

const unchanged = {
  localStorage: { added: false, removed: false, modified: false },
  opfsFiles: { added: false, removed: false, modified: false },
  opfsDirectories: { added: false, removed: false },
};

const limitations = {
  trust: 'untrusted',
  completeness: 'unproven',
  atomicityProven: false,
  writerExclusionProven: false,
  backup: false,
  sourceIdentityProven: false,
  migrationEligible: false,
};

describe('comparison of supplied browser captures', () => {
  it('accepts successful captures from synthetic capabilities', async () => {
    const contents = new Uint8Array([0, 128, 255]);
    const file = {
      name: 'private-file',
      kind: 'file',
      isSameEntry: async (other: unknown) => other === file,
      getFile: async () => ({
        size: contents.length,
        lastModified: 1,
        stream: () => new Blob([contents]).stream(),
      }),
    };
    const root = {
      kind: 'directory',
      async *entries() {
        yield ['private-file', file];
      },
    };
    const storage = {
      length: 1,
      key: () => 'private-key',
      getItem: () => 'private-value\ud800',
    };
    const input = {
      provenance: { origin: 'synthetic://renderer', profileId: 'synthetic-profile' },
      storage,
      opfsRoot: root,
    };
    const before = await captureBrowserSources(input);
    const after = await captureBrowserSources(input);
    expect(before.status).toBe('captured');
    expect(after.status).toBe('captured');
    expect(compareBrowserCaptures(before, after)).toEqual({
      status: 'match',
      ...limitations,
      changes: unchanged,
    });
  });

  it('compares content independent of entry order and respects byte-array views', () => {
    const before = fixture();
    const after = fixture();
    const view = new Uint8Array([9, 0, 128, 255, 9]).subarray(1, 4);
    const reordered = {
      ...after,
      localStorage: [...after.localStorage].reverse(),
      opfs: {
        ...after.opfs,
        directories: [...after.opfs.directories].reverse(),
        files: [{ path: 'private-dir/private-file', bytes: view }],
      },
    };
    expect(compareBrowserCaptures(before, reordered)).toEqual({
      status: 'match',
      ...limitations,
      changes: unchanged,
    });
  });

  it('detects all additions, removals, and modifications without returning source data', () => {
    const before = fixture();
    const after: Captured = {
      ...fixture(),
      localStorage: [
        { key: '__proto__', value: '\ud801\0x' },
        { key: 'added-secret-key', value: 'added-secret-value' },
      ],
      opfs: {
        state: 'available',
        directories: ['private-dir', 'added-secret-dir'],
        files: [
          { path: 'private-dir/private-file', bytes: new Uint8Array([0, 128, 254]) },
          { path: 'added-secret-dir/added-secret-file', bytes: new Uint8Array([]) },
        ],
      },
    };
    const withRemovedFile: Captured = {
      ...before,
      opfs: {
        ...before.opfs,
        files: [...before.opfs.files, { path: 'empty-dir/removed-file', bytes: new Uint8Array() }],
      },
    };
    const result = compareBrowserCaptures(withRemovedFile, after);
    expect(result).toEqual({
      status: 'changed',
      ...limitations,
      changes: {
        localStorage: { added: true, removed: true, modified: true },
        opfsFiles: { added: true, removed: true, modified: true },
        opfsDirectories: { added: true, removed: true },
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/private|secret|synthetic|\\ud80/i);
  });

  it('reports additions and removals relative to the input order', () => {
    const before = fixture();
    const after: Captured = {
      ...before,
      localStorage: [...before.localStorage, { key: 'new-key', value: '' }],
      opfs: {
        ...before.opfs,
        files: [...before.opfs.files, { path: 'private-dir/new-file', bytes: new Uint8Array() }],
      },
    };
    const forward = { added: true, removed: false, modified: false };
    const backward = { added: false, removed: true, modified: false };
    expect(compareBrowserCaptures(before, after)).toMatchObject({
      status: 'changed',
      changes: {
        localStorage: forward,
        opfsFiles: forward,
        opfsDirectories: unchanged.opfsDirectories,
      },
    });
    expect(compareBrowserCaptures(after, before)).toMatchObject({
      status: 'changed',
      changes: {
        localStorage: backward,
        opfsFiles: backward,
        opfsDirectories: unchanged.opfsDirectories,
      },
    });
  });

  it.each([
    [
      'different string code units',
      {
        localStorage: [
          { key: '__proto__', value: '\ud801\0x' },
          { key: 'private-key', value: 'private-value' },
        ],
      },
      'localStorage',
    ],
    [
      'different file length',
      {
        opfs: {
          ...fixture().opfs,
          files: [{ path: 'private-dir/private-file', bytes: new Uint8Array([0, 128]) }],
        },
      },
      'opfsFiles',
    ],
    [
      'one added empty directory',
      { opfs: { ...fixture().opfs, directories: [...fixture().opfs.directories, 'new-dir'] } },
      'opfsDirectories',
    ],
    [
      'one removed empty directory',
      { opfs: { ...fixture().opfs, directories: ['private-dir'] } },
      'opfsDirectories',
    ],
  ])('detects %s', (_name, patch, category) => {
    const result = compareBrowserCaptures(fixture(), { ...fixture(), ...patch });
    expect(result.status).toBe('changed');
    if (result.status !== 'changed') throw new Error('comparison unexpectedly unavailable');
    expect(Object.values(result.changes[category as keyof typeof unchanged])).toContain(true);
  });

  it('does not normalize strings before comparing them', () => {
    const before = { ...fixture(), localStorage: [{ key: 'x', value: '\u00e9' }] };
    const after = { ...fixture(), localStorage: [{ key: 'x', value: 'e\u0301' }] };
    expect(compareBrowserCaptures(before, after)).toMatchObject({
      status: 'changed',
      changes: { localStorage: { added: false, removed: false, modified: true } },
    });
  });

  it('refuses incomplete captures and mismatched declared provenance', () => {
    const incomplete = {
      status: 'incomplete',
      diagnostic: { source: 'opfs', code: 'read-error', secret: 'do-not-report' },
    };
    expect(compareBrowserCaptures(fixture(), incomplete)).toEqual({
      status: 'incomparable',
      ...limitations,
      diagnostic: { code: 'incomplete-capture', input: 'after' },
    });
    for (const provenance of [
      { ...fixture().provenance, origin: 'synthetic://other' },
      { ...fixture().provenance, profileId: 'other-profile' },
    ]) {
      const result = compareBrowserCaptures(fixture(), { ...fixture(), provenance });
      expect(result).toEqual({
        status: 'incomparable',
        ...limitations,
        diagnostic: { code: 'incompatible-provenance' },
      });
      expect(JSON.stringify(result)).not.toMatch(/private|synthetic|other-profile/);
    }
  });

  it.each([
    ['missing arrays', { ...fixture(), localStorage: undefined }],
    ['missing OPFS', { ...fixture(), opfs: undefined }],
    ['not untrusted', { ...fixture(), trust: 'trusted' }],
    ['claimed backup', { ...fixture(), backup: true }],
    ['claimed eligibility', { ...fixture(), migrationEligible: true }],
    ['missing provenance', { ...fixture(), provenance: undefined }],
    [
      'duplicate key',
      { ...fixture(), localStorage: [fixture().localStorage[0], fixture().localStorage[0]] },
    ],
    [
      'duplicate file',
      {
        ...fixture(),
        opfs: { ...fixture().opfs, files: [fixture().opfs.files[0], fixture().opfs.files[0]] },
      },
    ],
    [
      'file and directory collision',
      {
        ...fixture(),
        opfs: { ...fixture().opfs, files: [{ path: 'private-dir', bytes: new Uint8Array() }] },
      },
    ],
    ['missing parent directory', { ...fixture(), opfs: { ...fixture().opfs, directories: [] } }],
    [
      'malformed path',
      { ...fixture(), opfs: { ...fixture().opfs, directories: ['../private-dir'] } },
    ],
    [
      'non-byte file',
      {
        ...fixture(),
        opfs: {
          ...fixture().opfs,
          files: [{ path: 'private-dir/private-file', bytes: [0, 128, 255] }],
        },
      },
    ],
    [
      'different typed array',
      {
        ...fixture(),
        opfs: {
          ...fixture().opfs,
          files: [{ path: 'private-dir/private-file', bytes: new Uint16Array([0, 128, 255]) }],
        },
      },
    ],
    ['too many entries', { ...fixture(), localStorage: new Array(10_001) }],
  ])('refuses %s without exposing the input', (_name, invalid) => {
    const result = compareBrowserCaptures(invalid, fixture());
    expect(result).toEqual({
      status: 'incomparable',
      ...limitations,
      diagnostic: { code: 'invalid-capture', input: 'before' },
    });
    expect(JSON.stringify(result)).not.toMatch(/private|synthetic|\\ud80/i);
  });

  it('refuses detached and shared byte buffers', () => {
    const detached = fixture();
    structuredClone(detached.opfs.files[0]!.bytes.buffer, {
      transfer: [detached.opfs.files[0]!.bytes.buffer as ArrayBuffer],
    });
    const shared = fixture();
    const sharedCapture = {
      ...shared,
      opfs: {
        ...shared.opfs,
        files: [
          { path: 'private-dir/private-file', bytes: new Uint8Array(new SharedArrayBuffer(3)) },
        ],
      },
    };
    for (const input of [detached, sharedCapture]) {
      expect(compareBrowserCaptures(fixture(), input)).toEqual({
        status: 'incomparable',
        ...limitations,
        diagnostic: { code: 'invalid-capture', input: 'after' },
      });
    }
  });

  it('refuses file data beyond the capture byte limit', () => {
    const capture = fixture();
    const oversized = {
      ...capture,
      opfs: {
        ...capture.opfs,
        files: [
          {
            path: 'private-dir/private-file',
            bytes: new Uint8Array(BROWSER_CAPTURE_LIMITS.maxFileBytes + 1),
          },
        ],
      },
    };
    expect(compareBrowserCaptures(oversized, capture)).toEqual({
      status: 'incomparable',
      ...limitations,
      diagnostic: { code: 'invalid-capture', input: 'before' },
    });
  });

  it('redacts exceptions from untrusted input and leaves both inputs untouched', () => {
    const before = fixture();
    const after = fixture();
    const beforeCopy = fixture();
    const afterCopy = fixture();
    for (const capture of [before, after]) {
      Object.freeze(capture.provenance);
      capture.localStorage.forEach(Object.freeze);
      Object.freeze(capture.localStorage);
      capture.opfs.files.forEach(Object.freeze);
      Object.freeze(capture.opfs.files);
      Object.freeze(capture.opfs.directories);
      Object.freeze(capture.opfs);
      Object.freeze(capture);
    }
    expect(compareBrowserCaptures(before, after).status).toBe('match');
    expect(before).toEqual(beforeCopy);
    expect(after).toEqual(afterCopy);
    const hostile = Object.defineProperty({}, 'status', {
      get: () => {
        throw new Error('private-exception-content');
      },
    });
    const result = compareBrowserCaptures(before, hostile);
    expect(result).toEqual({
      status: 'incomparable',
      ...limitations,
      diagnostic: { code: 'invalid-capture', input: 'after' },
    });
    expect(JSON.stringify(result)).not.toContain('private-exception-content');
  });
});
