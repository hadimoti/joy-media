import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  type AssetRecordV1,
} from '@joy-media/project-schema';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ProjectHeadRequestConflictError,
  ProjectPackageImportAssetConflictError,
  InvalidProjectHeadInputError,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  listSavedProjectHeads,
  readSavedProjectPackageImportPreflight,
} from './project-head-store.js';
import type { ProjectDocumentBundle } from './project-package.js';

const profiles: string[] = [];
const stores: SqliteProjectHeadStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const profile of profiles.splice(0)) rmSync(profile, { recursive: true, force: true });
});

function profile() {
  const root = mkdtempSync(join(tmpdir(), 'joy-package-db-import-'));
  profiles.push(root);
  return { root, databasePath: join(root, 'joy-media.sqlite3') };
}

function bundle(projectId: string, asset?: AssetRecordV1): ProjectDocumentBundle {
  const { visual, timeline } = createEmptyEditorProject({
    projectId,
    title: `Imported ${projectId}`,
    now: '2026-11-25T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
  });
  return {
    visual: {
      ...visual,
      ...(asset === undefined ? {} : { assets: { [String(asset['id'])]: asset } }),
    },
    timeline,
    lookInstances: emptyLookInstancesDocument(projectId),
  };
}

function makeOriginal(databasePath: string, bytes: Buffer) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const originalDirectory = join(dirname(databasePath), 'media', 'originals');
  mkdirSync(originalDirectory, { recursive: true });
  writeFileSync(join(originalDirectory, `${sha256}.bin`), bytes);
  return { sha256, bytes: bytes.byteLength };
}

function importRequest(
  databasePath: string,
  projectId: string,
  requestKey: string,
  content: Buffer,
) {
  const bytes = content;
  const integrity = makeOriginal(databasePath, bytes);
  const asset: AssetRecordV1 = {
    id: `imported-audio-${projectId}`,
    kind: 'audio',
    displayName: `${projectId}.wav`,
    bytes: integrity.bytes,
    sha256: integrity.sha256,
  };
  return {
    projectId,
    requestKey,
    contentDigest: createHash('sha256')
      .update(JSON.stringify({ projectId, requestKey, bytes: content.toString('base64') }))
      .digest('hex'),
    bundle: bundle(projectId, asset),
    assetIds: [asset.id],
    assets: [asset],
  };
}

function storeAt(databasePath: string): SqliteProjectHeadStore {
  const store = new SqliteProjectHeadStore(databasePath);
  stores.push(store);
  return store;
}

function holdWriterLockAndReplaceOriginal(
  databasePath: string,
  originalPath: string,
  replacement: Buffer,
): { readonly locked: Promise<void>; readonly released: Promise<void> } {
  const worker = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     const { writeFileSync } = require('node:fs');
     const { DatabaseSync } = require('node:sqlite');
     const database = new DatabaseSync(workerData.databasePath);
     database.exec('BEGIN IMMEDIATE');
     parentPort.postMessage('locked');
     setTimeout(() => {
       writeFileSync(workerData.originalPath, workerData.replacement);
       database.exec('COMMIT');
       database.close();
       parentPort.postMessage('released');
     }, 500);`,
    {
      eval: true,
      workerData: { databasePath, originalPath, replacement },
    },
  );
  let resolveReleased!: () => void;
  let rejectReleased!: (error: Error) => void;
  const releasedWithErrors = new Promise<void>((resolve, reject) => {
    resolveReleased = resolve;
    rejectReleased = reject;
  });
  const locked = new Promise<void>((resolve, reject) => {
    worker.on('message', (message: unknown) => {
      if (message === 'locked') resolve();
      if (message === 'released') resolveReleased();
    });
    worker.on('error', (error) => {
      reject(error);
      rejectReleased(error);
    });
    worker.on('exit', (code) => {
      if (code !== 0) {
        const error = new Error(`Lock worker exited with ${code}.`);
        reject(error);
        rejectReleased(error);
      }
    });
  });
  return { locked, released: releasedWithErrors };
}

function measureOriginalHashMilliseconds(path: string, bytes: number): number {
  const fd = openSync(path, 'r');
  const startedAt = performance.now();
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let offset = 0;
  try {
    while (offset < bytes) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.byteLength, bytes - offset), offset);
      if (count === 0) throw new Error('Test original ended unexpectedly.');
      hash.update(chunk.subarray(0, count));
      offset += count;
    }
    hash.digest();
    return performance.now() - startedAt;
  } finally {
    closeSync(fd);
  }
}

function replaceOriginalAfterDelay(
  originalPath: string,
  replacement: Buffer,
  delayMs: number,
): { readonly armed: Promise<void>; readonly replaced: Promise<void> } {
  const worker = new Worker(
    `const { parentPort, workerData } = require('node:worker_threads');
     const { writeFileSync } = require('node:fs');
     parentPort.postMessage('armed');
     setTimeout(() => {
       writeFileSync(workerData.originalPath, workerData.replacement);
       parentPort.postMessage('replaced');
     }, workerData.delayMs);`,
    { eval: true, workerData: { originalPath, replacement, delayMs } },
  );
  let resolveArmed!: () => void;
  let resolveReplaced!: () => void;
  let rejectWorker!: (error: Error) => void;
  const armed = new Promise<void>((resolve) => {
    resolveArmed = resolve;
  });
  const replaced = new Promise<void>((resolve, reject) => {
    resolveReplaced = resolve;
    rejectWorker = reject;
  });
  worker.on('message', (message: unknown) => {
    if (message === 'armed') resolveArmed();
    if (message === 'replaced') resolveReplaced();
  });
  worker.on('error', rejectWorker);
  worker.on('exit', (code) => {
    if (code !== 0) rejectWorker(new Error(`Replacement worker exited with ${code}.`));
  });
  return { armed, replaced };
}

describe('SQLite portable project package import boundary', () => {
  it('atomically registers private originals and publishes a native head with deterministic replay', () => {
    const isolated = profile();
    const store = storeAt(isolated.databasePath);
    const request = importRequest(
      isolated.databasePath,
      'package-import-a',
      'package-import-request-a',
      Buffer.from('verified wav bytes'),
    );

    const first = store.commitPackageImport(request);
    const replay = store.commitPackageImport(request);

    expect(replay).toEqual(first);
    expect(first).toMatchObject({
      kind: 'project-package-imported',
      projectId: request.projectId,
      baseRevision: null,
      contentDigest: request.contentDigest,
      assetIds: [request.assets[0]!.id],
    });
    expect(store.readHead(request.projectId)?.bundle).toEqual(request.bundle);
    expect(
      listSavedProjectHeads(isolated.databasePath, undefined, 20).map((head) => head.projectId),
    ).toContain(request.projectId);
    const database = new DatabaseSync(isolated.databasePath, { readOnly: true });
    try {
      expect(
        database
          .prepare(
            'SELECT kind, display_name, sha256, bytes, stored_path, internal FROM local_assets WHERE asset_id = ?',
          )
          .get(request.assets[0]!.id),
      ).toMatchObject({
        kind: 'audio',
        display_name: request.assets[0]!.displayName,
        sha256: request.assets[0]!.sha256,
        bytes: request.assets[0]!.bytes,
        stored_path: join(isolated.root, 'media', 'originals', `${request.assets[0]!.sha256}.bin`),
        internal: 1,
      });
      expect(
        database
          .prepare('SELECT COUNT(*) AS count FROM project_head_receipts WHERE project_id = ?')
          .get(request.projectId),
      ).toMatchObject({ count: 1 });
    } finally {
      database.close();
    }
  });

  it('reads exact replay and occupied target from one SQLite snapshot', () => {
    const isolated = profile();
    const store = storeAt(isolated.databasePath);
    const request = importRequest(
      isolated.databasePath,
      'package-import-preflight',
      'package-import-preflight-key',
      Buffer.from('preflight bytes'),
    );
    const operationDigest = createHash('sha256')
      .update(
        JSON.stringify({
          version: 1,
          contentDigest: request.contentDigest,
          assetIds: request.assetIds,
        }),
      )
      .digest('hex');
    const identity = {
      projectId: request.projectId,
      requestKey: request.requestKey,
      expectedRevision: null,
      policyDigest: 'project-package-import-v1',
      operationDigest,
    };

    expect(readSavedProjectPackageImportPreflight(isolated.databasePath, identity)).toEqual({
      kind: 'available',
    });
    const imported = store.commitPackageImport(request);
    expect(readSavedProjectPackageImportPreflight(isolated.databasePath, identity)).toEqual({
      kind: 'replay',
      receipt: expect.objectContaining({ resultingRevision: imported.resultingRevision }),
    });
    expect(
      readSavedProjectPackageImportPreflight(isolated.databasePath, {
        ...identity,
        requestKey: 'different-package-import-key',
      }),
    ).toEqual({ kind: 'project-conflict' });
  });

  it('rolls back private registrations and the head receipt when native head insertion fails', () => {
    const isolated = profile();
    const store = storeAt(isolated.databasePath);
    const request = importRequest(
      isolated.databasePath,
      'package-import-rollback',
      'package-import-request-rollback',
      Buffer.from('rollback bytes'),
    );
    const database = new DatabaseSync(isolated.databasePath);
    database.exec(`CREATE TABLE local_assets (
      asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL,
      sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, stored_path TEXT,
      created_at TEXT NOT NULL, descriptor_json TEXT, internal INTEGER NOT NULL DEFAULT 0
    )`);
    database.exec(`CREATE TRIGGER reject_package_head BEFORE INSERT ON project_heads
      BEGIN SELECT RAISE(ABORT, 'injected head failure'); END`);

    expect(() => store.commitPackageImport(request)).toThrow();
    expect(
      database
        .prepare('SELECT COUNT(*) AS count FROM local_assets WHERE asset_id = ?')
        .get(request.assets[0]!.id),
    ).toMatchObject({ count: 0 });
    expect(
      database
        .prepare('SELECT COUNT(*) AS count FROM project_heads WHERE project_id = ?')
        .get(request.projectId),
    ).toMatchObject({ count: 0 });
    expect(
      database
        .prepare('SELECT COUNT(*) AS count FROM project_head_receipts WHERE project_id = ?')
        .get(request.projectId),
    ).toMatchObject({ count: 0 });
    database.close();
  });

  it('refuses an original whose published content no longer matches normalized integrity', () => {
    const isolated = profile();
    const store = storeAt(isolated.databasePath);
    const request = importRequest(
      isolated.databasePath,
      'package-import-changed-original',
      'package-import-changed-original-key',
      Buffer.from('verified original'),
    );
    writeFileSync(
      join(isolated.root, 'media', 'originals', `${request.assets[0]!.sha256}.bin`),
      Buffer.from('replaced original'),
    );

    expect(() => store.commitPackageImport(request)).toThrow(InvalidProjectHeadInputError);
    expect(store.readHead(request.projectId)).toBeUndefined();
  });

  it('rechecks managed originals only after winning a contended SQLite writer lock', async () => {
    const isolated = profile();
    const store = storeAt(isolated.databasePath);
    const request = importRequest(
      isolated.databasePath,
      'package-import-lock-race',
      'package-import-lock-race-key',
      Buffer.from('A'.repeat(32)),
    );
    const originalPath = join(
      isolated.root,
      'media',
      'originals',
      `${request.assets[0]!.sha256}.bin`,
    );
    const writer = holdWriterLockAndReplaceOriginal(
      isolated.databasePath,
      originalPath,
      Buffer.from('B'.repeat(32)),
    );
    await writer.locked;

    try {
      expect(() => store.commitPackageImport(request)).toThrow(InvalidProjectHeadInputError);
    } finally {
      await writer.released;
    }
    expect(store.readHead(request.projectId)).toBeUndefined();
    expect(store.readReceipt(request.projectId, request.requestKey)).toBeUndefined();
    const database = new DatabaseSync(isolated.databasePath, { readOnly: true });
    try {
      const registrationTable = database
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'local_assets'")
        .get();
      expect(registrationTable).toBeUndefined();
    } finally {
      database.close();
    }
  });

  it('detects an earlier original changed during a later original content pass', async () => {
    const isolated = profile();
    const store = storeAt(isolated.databasePath);
    const firstBytes = Buffer.from('A'.repeat(64));
    let request = importRequest(
      isolated.databasePath,
      'package-import-two-file-race',
      'package-import-two-file-race-key',
      firstBytes,
    );
    const firstAsset = request.assets[0]!;
    const largeBytes = Buffer.alloc(112 * 1024 * 1024, 0x5a);
    const secondIntegrity = makeOriginal(isolated.databasePath, largeBytes);
    const secondAsset: AssetRecordV1 = {
      id: 'imported-audio-two-file-race-large',
      kind: 'audio',
      displayName: 'large.wav',
      bytes: secondIntegrity.bytes,
      sha256: secondIntegrity.sha256,
    };
    request = {
      ...request,
      bundle: {
        ...request.bundle,
        visual: {
          ...request.bundle.visual,
          assets: {
            [firstAsset.id]: firstAsset,
            [secondAsset.id]: secondAsset,
          },
        },
      },
      assetIds: [firstAsset.id, secondAsset.id],
      assets: [firstAsset, secondAsset],
    };
    const firstPath = join(isolated.root, 'media', 'originals', `${firstAsset.sha256}.bin`);
    const delayMs =
      Math.ceil(
        measureOriginalHashMilliseconds(
          join(isolated.root, 'media', 'originals', `${secondAsset.sha256}.bin`),
          secondAsset.bytes!,
        ) * 1.15,
      ) + 20;
    const replacement = replaceOriginalAfterDelay(
      firstPath,
      Buffer.from('B'.repeat(firstBytes.byteLength)),
      delayMs,
    );
    await replacement.armed;

    try {
      expect(() => store.commitPackageImport(request)).toThrow(InvalidProjectHeadInputError);
    } finally {
      await replacement.replaced;
    }
    expect(store.readHead(request.projectId)).toBeUndefined();
    expect(store.readReceipt(request.projectId, request.requestKey)).toBeUndefined();
  });

  it('verifies a shared digest path once for a bounded fanout of private asset IDs', () => {
    const isolated = profile();
    const store = storeAt(isolated.databasePath);
    let request = importRequest(
      isolated.databasePath,
      'package-import-fanout',
      'package-import-fanout-key',
      Buffer.from('x'),
    );
    const sourceAsset = request.assets[0]!;
    const assets = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, index) => {
        const id = `imported-audio-fanout-${index}`;
        return [id, { ...sourceAsset, id, displayName: `${id}.wav` }];
      }),
    );
    const assetIds = Object.keys(assets);
    request = {
      ...request,
      bundle: {
        ...request.bundle,
        visual: { ...request.bundle.visual, assets },
      },
      assetIds,
      assets: Object.values(assets),
    };

    const receipt = store.commitPackageImport(request);
    const database = new DatabaseSync(isolated.databasePath, { readOnly: true });
    try {
      expect(receipt.assetIds).toHaveLength(10_000);
      expect(
        database.prepare('SELECT COUNT(*) AS count FROM local_assets WHERE internal = 1').get(),
      ).toMatchObject({ count: 10_000 });
    } finally {
      database.close();
    }
  });

  it('replays the original package receipt after the saved head has moved', () => {
    const isolated = profile();
    const store = storeAt(isolated.databasePath);
    const request = importRequest(
      isolated.databasePath,
      'package-import-moved-head',
      'package-import-moved-head-key',
      Buffer.from('replay source bytes'),
    );
    const imported = store.commitPackageImport(request);
    store.commit({
      projectId: request.projectId,
      requestKey: 'move-package-imported-head',
      expectedRevision: imported.resultingRevision,
      bundle: request.bundle,
      policyDigest: 'test-policy',
      operationDigest: 'move-head',
    });

    expect(store.commitPackageImport(request)).toEqual(imported);
  });

  it('rejects conflicting request keys, occupied project IDs, and conflicting private asset IDs', () => {
    const isolated = profile();
    const store = storeAt(isolated.databasePath);
    const source = Buffer.from('unique source bytes');
    const committed = importRequest(
      isolated.databasePath,
      'package-import-conflicts',
      'same-import-key',
      source,
    );
    store.commitPackageImport(committed);

    const changedDigest = {
      ...committed,
      contentDigest: 'f'.repeat(64),
    };
    expect(() => store.commitPackageImport(changedDigest)).toThrow(ProjectHeadRequestConflictError);

    const occupiedProject = importRequest(
      isolated.databasePath,
      'package-import-conflicts',
      'another-key',
      Buffer.from('different bytes'),
    );
    expect(() => store.commitPackageImport(occupiedProject)).toThrow(StaleProjectHeadError);

    const conflictingAssetProject = 'package-import-asset-conflict';
    const conflictBytes = Buffer.from('asset conflict bytes');
    const conflict = importRequest(
      isolated.databasePath,
      conflictingAssetProject,
      'asset-conflict-key',
      conflictBytes,
    );
    const conflictAsset = conflict.assets[0]!;
    const database = new DatabaseSync(isolated.databasePath);
    database
      .prepare(
        `INSERT INTO local_assets
      (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, descriptor_json, internal)
      VALUES (?, 'audio', 'other.wav', ?, ?, ?, ?, NULL, 1)`,
      )
      .run(
        conflictAsset.id,
        conflictAsset.sha256!,
        conflictAsset.bytes!,
        join(isolated.root, 'media', 'originals', `${conflictAsset.sha256}.bin`),
        new Date().toISOString(),
      );
    database.close();
    expect(() => store.commitPackageImport(conflict)).toThrow(
      ProjectPackageImportAssetConflictError,
    );
    expect(store.readHead(conflictingAssetProject)).toBeUndefined();
  });

  it('allows an independent caller to publish another target from its own request', () => {
    const isolated = profile();
    const store = storeAt(isolated.databasePath);
    const first = importRequest(
      isolated.databasePath,
      'package-import-independent-a',
      'independent-key-a',
      Buffer.from('same original'),
    );
    const second = importRequest(
      isolated.databasePath,
      'package-import-independent-b',
      'independent-key-b',
      Buffer.from('same original'),
    );

    expect(store.commitPackageImport(first).projectId).toBe(first.projectId);
    expect(store.commitPackageImport(second).projectId).toBe(second.projectId);
    expect(store.readHead(first.projectId)).toBeDefined();
    expect(store.readHead(second.projectId)).toBeDefined();
  });
});
