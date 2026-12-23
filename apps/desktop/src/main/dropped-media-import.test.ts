import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createFolderProject,
  SqliteProjectFolderCatalog,
} from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from '../store/project-folder-worker.js';
import type { BigIntStats } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  unlink,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createFileRegistry } from './file-registry.js';
import {
  createDroppedMediaImportService,
  sameCanonicalRealPath,
  type DroppedMediaImportService,
} from './dropped-media-import.js';
import type { LocalOriginalWriter } from './local-originals.js';
import type { LocalAssetRegistration } from '../store/local-assets.js';
import type {
  FolderRecoveryBegin,
  FolderRecoveryRequest,
} from '../store/project-folder-recovery.js';
import {
  createAssetLibrary,
  createAssetLibraryCatalogWitnesses,
  type AssetLibraryRootBinding,
} from '../store/asset-library.js';

const DROP_ROOT = path.join(tmpdir(), 'joy-dropped-media-test');

function dropPath(...segments: string[]): string {
  return path.join(DROP_ROOT, ...segments);
}

interface FakeFileInfo {
  readonly kind: 'file' | 'directory';
  readonly bytes?: Uint8Array;
  mtimeNs?: bigint;
  ctimeNs?: bigint;
}

interface TestFileSystem {
  readonly open: (filePath: string, flags: 'r') => Promise<FileHandle>;
  readonly opendir: (directory: string) => Promise<{
    readonly close: () => Promise<void>;
    readonly [Symbol.asyncIterator]: () => AsyncIterator<{
      readonly name: string;
      isFile(): boolean;
    }>;
  }>;
  readonly stat: (filePath: string) => Promise<BigIntStats>;
  readonly lstat?: (filePath: string) => Promise<BigIntStats>;
  readonly realpathNative: (filePath: string) => Promise<string>;
}

function makeHarness(
  options: {
    readonly onProgress?: (ticketId: string, stage: string) => void;
    readonly onFinished?: (assetId: string) => void;
    readonly libraryError?: string;
    readonly onLibraryAdd?: (
      id: string,
      onNewEntry?: (root: AssetLibraryRootBinding) => void,
    ) => Promise<{ ok: true } | { ok: false; error: string }>;
    readonly onLibraryRemove?: (
      id: string,
      root?: string | AssetLibraryRootBinding,
    ) => Promise<{ removed: boolean }>;
    readonly fileSystem?: TestFileSystem;
    readonly afterOpen?: (filePath: string, files: Map<string, FakeFileInfo>) => void;
    readonly beforeOpen?: (filePath: string, files: Map<string, FakeFileInfo>) => void;
    readonly afterStream?: (file: FakeFileInfo, streamNumber: number) => void;
    readonly duringStream?: (file: FakeFileInfo, streamNumber: number) => void;
    readonly sourceBytesForStream?: (
      file: FakeFileInfo,
      streamNumber: number,
    ) => Uint8Array | undefined;
    readonly zeroInode?: boolean;
  } = {},
) {
  const files = new Map<string, FakeFileInfo>();
  const assets = new Map<string, LocalAssetRegistration & { readonly storedPath?: string }>();
  const partial = new Map<string, Uint8Array>();
  const readPaths: string[] = [];
  const readHandles: FileHandle[] = [];
  const openedPaths: string[] = [];
  const directoryYieldCounts = new Map<string, number>();
  const pathByHandle = new WeakMap<object, string>();
  const fileByHandle = new WeakMap<object, FakeFileInfo>();
  const inodeByFile = new WeakMap<FakeFileInfo, bigint>();
  let nextInode = 1n;
  let streamNumber = 0;
  const getInode = (file: FakeFileInfo | undefined): bigint => {
    if (file === undefined) return 0n;
    let inode = inodeByFile.get(file);
    if (inode === undefined) {
      inode = nextInode++;
      inodeByFile.set(file, inode);
    }
    return inode;
  };
  const makeStats = (file: FakeFileInfo | undefined): BigIntStats =>
    ({
      dev: 1n,
      ino: options.zeroInode ? 0n : getInode(file),
      size: BigInt(file?.bytes?.byteLength ?? 0),
      mtimeNs: file?.mtimeNs ?? 1n,
      ctimeNs: file?.ctimeNs ?? 1n,
      isFile: () => file?.kind === 'file',
    }) as unknown as BigIntStats;
  const storedAssetIds: string[] = [];
  const storedAssetBytes = new Map<string, Uint8Array>();
  const abortedAssetIds: string[] = [];
  const libraryAddedAssetIds: string[] = [];
  let ticketSequence = 0;
  const ticketRegistry = createFileRegistry(() => `ticket-${++ticketSequence}`);
  const fileSystem = options.fileSystem ?? {
    open: async (filePath: string, _flags: 'r') => {
      openedPaths.push(filePath);
      options.beforeOpen?.(filePath, files);
      const found = files.get(filePath);
      if (found === undefined) throw new Error('test file does not exist');
      const handle = {
        stat: async () => makeStats(found),
        close: vi.fn(async () => undefined),
      } as unknown as FileHandle;
      pathByHandle.set(handle as object, filePath);
      fileByHandle.set(handle as object, found);
      options.afterOpen?.(filePath, files);
      return handle;
    },
    opendir: async (directory: string) => {
      const prefix = directory.endsWith(path.sep) ? directory : `${directory}${path.sep}`;
      return {
        close: async () => undefined,
        async *[Symbol.asyncIterator]() {
          for (const candidate of files.keys()) {
            if (!candidate.startsWith(prefix)) continue;
            const name = candidate.slice(prefix.length);
            if (name.includes(path.sep)) continue;
            directoryYieldCounts.set(directory, (directoryYieldCounts.get(directory) ?? 0) + 1);
            yield {
              name,
              isFile: () => files.get(prefix + name)?.kind === 'file',
            };
          }
        },
      };
    },
    stat: async (filePath: string) => makeStats(files.get(filePath)),
    realpathNative: async (filePath: string) => filePath,
  };
  const originals: LocalOriginalWriter = {
    storeOriginal: vi.fn(async (_assetId: string, _bytes: Uint8Array) => ({
      ok: false,
      error: 'unused',
    })),
    beginOriginalUpload: vi.fn(async (uploadId: string, _expectedBytes: number) => {
      partial.set(uploadId, new Uint8Array());
      return { ok: true as const };
    }),
    appendOriginalChunk: vi.fn(async (assetId: string, offset: number, bytes: Uint8Array) => {
      if (offset === 0) partial.set(assetId, new Uint8Array());
      const current = partial.get(assetId) ?? new Uint8Array();
      const next = new Uint8Array(current.byteLength + bytes.byteLength);
      next.set(current);
      next.set(bytes, current.byteLength);
      partial.set(assetId, next);
      return { ok: true as const };
    }),
    finishOriginalUpload: vi.fn(async (uploadId: string, assetId = uploadId) => {
      const bytes = partial.get(uploadId);
      partial.delete(uploadId);
      const asset = assets.get(assetId);
      if (
        bytes === undefined ||
        asset === undefined ||
        bytes.byteLength !== asset.bytes ||
        createHash('sha256').update(bytes).digest('hex') !== asset.sha256
      ) {
        return { ok: false as const, error: 'Original does not match its registered checksum' };
      }
      assets.set(assetId, { ...asset, storedPath: `stored:${assetId}` });
      storedAssetIds.push(assetId);
      storedAssetBytes.set(assetId, bytes);
      options.onFinished?.(assetId);
      return { ok: true as const };
    }),
    commitOriginalUpload: vi.fn(() => undefined),
    abortOriginalUpload: vi.fn(async (assetId: string) => {
      partial.delete(assetId);
      abortedAssetIds.push(assetId);
    }),
    abortAllOriginalUploads: vi.fn(async () => undefined),
  };
  const service: DroppedMediaImportService = createDroppedMediaImportService({
    fileRegistry: ticketRegistry,
    assets: {
      get: (id) => assets.get(id),
      remove: (id) => {
        assets.delete(id);
      },
      register: (asset) => {
        const current = assets.get(asset.id);
        if (
          current !== undefined &&
          (current.sha256 !== asset.sha256 || current.bytes !== asset.bytes)
        ) {
          return { kind: 'conflict' };
        }
        assets.set(asset.id, current ?? asset);
        return { kind: 'registered' };
      },
    },
    resolveDroppedPath: async (path: string) => {
      if (
        !/^[A-Za-z]:[\\/]/.test(path) ||
        path
          .replaceAll('/', '\\')
          .split('\\')
          .some((segment) => /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(segment))
      ) {
        throw new Error('Dropped path is not a supported local path');
      }
      const found = files.get(path);
      if (found === undefined) throw new Error('Dropped path does not exist');
      return {
        path,
        kind: found.kind,
        size: found.bytes?.byteLength ?? 0,
      };
    },
    originals,
    fileSystem,
    library: {
      addAsset: async (assetId: string, onNewEntry?: (root: AssetLibraryRootBinding) => void) => {
        libraryAddedAssetIds.push(assetId);
        if (options.onLibraryAdd !== undefined) return options.onLibraryAdd(assetId, onNewEntry);
        return options.libraryError === undefined
          ? { ok: true as const }
          : { ok: false as const, error: options.libraryError };
      },
      removeEntry: options.onLibraryRemove ?? (async () => ({ removed: true })),
      removeInternalAsset: async () => ({ removed: false }),
      removeInternalEntries: async () => undefined,
    },
    readChunks: async function* (handle) {
      readHandles.push(handle);
      const currentStream = ++streamNumber;
      const sourcePath = pathByHandle.get(handle as object);
      const file = fileByHandle.get(handle as object);
      if (sourcePath === undefined || file === undefined)
        throw new Error('test file handle is not registered');
      readPaths.push(sourcePath);
      const bytes =
        options.sourceBytesForStream?.(file, currentStream) ?? file.bytes ?? new Uint8Array();
      const midpoint = Math.max(1, Math.floor(bytes.byteLength / 2));
      yield bytes.subarray(0, midpoint);
      options.duringStream?.(file, currentStream);
      yield bytes.subarray(midpoint);
      options.afterStream?.(file, currentStream);
    },
    fileExists: async (path) => [...assets.values()].some((asset) => asset.storedPath === path),
    onProgress: (event) => options.onProgress?.(event.ticketId, event.stage),
  });
  return {
    files,
    assets,
    partial,
    readPaths,
    readHandles,
    openedPaths,
    directoryYieldCounts,
    storedAssetIds,
    storedAssetBytes,
    abortedAssetIds,
    libraryAddedAssetIds,
    originals,
    ticketRegistry,
    service,
  };
}

// The import service only runs in the Windows desktop app, and these cases rely on Windows file semantics (hard links,
// zero inodes, MAX_PATH, Win32 path rules), so they run on Windows only.
describe.skipIf(process.platform !== 'win32')('dropped media import', () => {
  function folderTarget(revision = 'r1', afterFinish?: () => void) {
    const token = 'a'.repeat(48);
    let begin: FolderRecoveryBegin | undefined;
    let offset = 0;
    const data: Buffer[] = [];
    const request = vi.fn(async (req: FolderRecoveryRequest): Promise<unknown> => {
      if (req.action === 'begin-import') {
        begin = req;
        return {
          kind: 'begun',
          token,
          assetId: req.assetId,
          revision,
          sha256: req.sha256,
          bytes: req.bytes,
        };
      }
      if (req.action === 'append') {
        expect(req.token).toBe(token);
        expect(req.offset).toBe(offset);
        const bytes = Buffer.from(req.dataBase64, 'base64');
        data.push(bytes);
        offset += bytes.length;
        return { kind: 'appended', nextOffset: offset };
      }
      if (req.action === 'finish') {
        expect(begin?.bytes).toBe(offset);
        expect(createHash('sha256').update(Buffer.concat(data)).digest('hex')).toBe(begin?.sha256);
        afterFinish?.();
        return {
          kind: 'added',
          assetId: begin?.assetId,
          revision,
          sha256: begin?.sha256,
          bytes: begin?.bytes,
          cleanupWarning: true,
        };
      }
      return { kind: 'discarded' };
    });
    return { projectId: 'native', expectedRevision: revision, request };
  }

  it('reserves and discards without touching saved folder bytes, then publishes only an approved ticket', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'stock-folder-'));
    const root = path.join(base, 'library');
    const projectsRoot = path.join(base, 'projects');
    const catalogPath = path.join(base, 'profile.sqlite3');
    const projectId = 'stock-approval';
    const bytes = Buffer.from('stock-approval-test-media');
    const otherBytes = Buffer.alloc(bytes.length, 0x71);
    const otherHash = createHash('sha256').update(otherBytes).digest('hex');
    const otherId = 'joylib-' + otherHash;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const id = 'joylib-' + sha256;
    const source = path.join(root, 'video', id);
    try {
      await mkdir(path.dirname(source), { recursive: true });
      await mkdir(projectsRoot);
      await writeFile(path.join(root, 'video', otherId), otherBytes);
      await writeFile(source, bytes);
      await writeFile(
        path.join(root, 'catalog.json'),
        JSON.stringify({
          assets: [
            {
              id,
              kind: 'video',
              sha256,
              bytes: bytes.length,
              displayName: 'stock.mp4',
              descriptor: { mimeType: 'video/mp4' },
            },
            {
              id: otherId,
              kind: 'video',
              sha256: otherHash,
              bytes: otherBytes.length,
              displayName: 'stock.mp4',
              descriptor: { mimeType: 'video/mp4' },
            },
          ],
        }),
      );
      const empty = createEmptyEditorProject({
        projectId,
        title: 'Stock',
        now: '2026-12-01T00:00:00Z',
        width: 320,
        height: 180,
        fps: 30,
      });
      const created = await createFolderProject({
        catalogPath,
        projectsRoot,
        title: 'Stock',
        commit: {
          projectId,
          requestKey: 'create',
          expectedRevision: null,
          policyDigest: 'policy',
          operationDigest: 'operation',
          bundle: {
            timeline: empty.timeline,
            visual: empty.visual,
            lookInstances: emptyLookInstancesDocument(projectId),
          },
        },
      });
      if (!created.ok) throw new Error(created.message);
      const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
      const folder = catalog.list()[0]!.root;
      catalog.close();
      const original = path.join(folder, 'assets', sha256 + '.bin');
      const witnesses = createAssetLibraryCatalogWitnesses(() => [root]);
      const binding = witnesses.resolve(
        await witnesses.finishRead(await witnesses.beginRead(root)),
      )!;
      const service = createDroppedMediaImportService({
        fileRegistry: createFileRegistry(),
        originals: makeHarness().originals,
        assets: {
          get: () => undefined,
          register: () => {
            throw new Error('Unexpected shared registration');
          },
          remove: () => {
            throw new Error('Unexpected delete');
          },
        },
      });
      const scratch = path.join(base, 'scratch');
      await mkdir(scratch);
      const runtime = createProjectFolderWorkerRuntime({
        catalogPath,
        projectsRoot,
        previewScratchRoot: scratch,
      });
      let sequence = 0;
      const request = async (payload: FolderRecoveryRequest) => {
        const reply = await runtime.dispatch({
          version: 1,
          projectId,
          operation: 'media.recovery',
          requestId: 'stock-' + ++sequence,
          payload,
        });
        if (!reply?.ok) throw new Error('Native request failed');
        const result = reply.value as { kind: string; value?: unknown };
        return result.value ?? result;
      };
      const target = { projectId, request, expectedRevision: created.value.revision };
      try {
        const discard = async () => {
          const ticket = await service.prepareLibraryFolderSource(binding, id, projectId);
          service.revokeTickets([ticket.id]);
          expect(await service.importTicket(ticket.id, {}, target)).toMatchObject({ ok: false });
          expect(await readFile(source)).toEqual(bytes);
        };
        await discard();
        const hashes = new Map<string, string>();
        const reserve = async (libraryId = id) => {
          const stock = await service.prepareLibraryFolderSource(
            binding,
            libraryId,
            projectId,
            true,
          );
          hashes.set(stock.folderAssetId!, libraryId.slice(7));
          expect(stock.expiresAt).toBeGreaterThan(Date.now());
          expect(await service.importTicket(stock.id, {}, target)).toMatchObject({ ok: true });
          return stock.folderAssetId!;
        };
        const assetId = await reserve();
        const save = async (ids: string[], expectedRevision = created.value.revision) =>
          runtime.dispatch({
            version: 1,
            projectId,
            operation: 'head.commit',
            requestId: 'save-' + ++sequence,
            payload: {
              projectId,
              requestKey: 'save-' + sequence,
              expectedRevision,
              policyDigest: 'policy',
              operationDigest: 'stock',
              bundle: {
                timeline: empty.timeline,
                lookInstances: emptyLookInstancesDocument(projectId),
                visual: {
                  ...empty.visual,
                  assets: Object.fromEntries(
                    ids.map((key) => [
                      key,
                      {
                        id: key,
                        projectId,
                        sha256: hashes.get(key)!,
                        bytes: bytes.length,
                        kind: 'video',
                        displayName: 'stock.mp4',
                        descriptor: { mimeType: 'video/mp4' },
                        createdAt: 0,
                        cloudBacked: false,
                      },
                    ]),
                  ),
                },
              },
            },
          });
        await expect(readFile(original)).rejects.toMatchObject({ code: 'ENOENT' });
        await save([assetId], 'stale');
        await expect(readFile(original)).rejects.toMatchObject({ code: 'ENOENT' });
        const second = await reserve();
        const cancel = async (key: string) =>
          runtime.dispatch({
            version: 1,
            projectId,
            operation: 'media.recovery',
            requestId: 'cancel-' + ++sequence,
            payload: { action: 'discard-stock', assetId: key },
          });
        await cancel(second);
        expect(await save([assetId, second])).toMatchObject({ ok: false });
        await expect(readFile(original)).rejects.toMatchObject({ code: 'ENOENT' });
        await cancel(assetId);
        await expect(readFile(original)).rejects.toMatchObject({ code: 'ENOENT' });
        const close = () =>
          runtime.dispatch({
            version: 1,
            projectId,
            operation: 'close',
            requestId: 'close-' + ++sequence,
            payload: {},
          });
        const held = await reserve();
        const dirs = await readdir(scratch);
        expect(dirs).toHaveLength(1);
        const dir = path.join(scratch, dirs[0]!);
        const staged = path.join(dir, 'original.bin');
        const foreign = path.join(dir, 'unrelated.bin');
        await writeFile(foreign, 'unowned');
        const withScratchLock = async (staged: string, whileLocked: () => Promise<void>) => {
          const lock = spawn(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `
            $ErrorActionPreference='Stop'
            $file=[IO.File]::Open($env:JOY_QA_STOCK_LOCK,'Open','Read','Read')
            try{[Console]::WriteLine('held');[Console]::ReadLine()|Out-Null}finally{$file.Dispose()}
          `,
            ],
            { env: { ...process.env, JOY_QA_STOCK_LOCK: staged }, windowsHide: true },
          );
          const exited = once(lock, 'exit');
          try {
            const ready = await Promise.race([
              once(lock.stdout, 'data').then(([data]) => String(data).trim()),
              exited.then(() => 'exited'),
            ]);
            expect(ready).toBe('held');
            await whileLocked();
          } finally {
            lock.stdin.end('\n');
            await exited;
          }
        };
        if (process.platform === 'win32') {
          await withScratchLock(staged, async () => {
            expect(await cancel(held)).toMatchObject({
              ok: true,
              value: { kind: 'unavailable', cleanupWarning: true },
            });
            expect(await save([held])).toMatchObject({ ok: false });
            expect(await close()).toMatchObject({ ok: false });
            expect(await readFile(staged)).toEqual(bytes);
          });
        }
        // Removing the owned file still leaves an unrelated directory entry.
        // Do not delete it or lose the retry handle for the now-empty upload.
        expect(await cancel(held)).toMatchObject({
          ok: true,
          value: { kind: 'unavailable', cleanupWarning: true },
        });
        expect(await readFile(foreign, 'utf8')).toBe('unowned');
        await expect(readFile(staged)).rejects.toMatchObject({ code: 'ENOENT' });
        await unlink(foreign);
        expect(await close()).toMatchObject({ ok: true });
        expect(await readdir(scratch)).toEqual([]);
        expect(await cancel(held)).toMatchObject({ ok: true, value: { kind: 'discarded' } });
        await expect(readFile(original)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readFile(source)).toEqual(bytes);
        const first = await reserve();
        const conflict = await reserve(otherId);
        const existing = path.join(folder, 'assets', otherHash + '.bin');
        await writeFile(existing, bytes);
        expect(await save([first, conflict])).toMatchObject({ ok: false });
        await expect(readFile(original)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readFile(existing)).toEqual(bytes);
        await cancel(conflict);
        const beforeLast = await readdir(scratch);
        const last = await reserve();
        const lastDir = (await readdir(scratch)).find((entry) => !beforeLast.includes(entry))!;
        const lastFile = path.join(scratch, lastDir, 'original.bin');
        const commit = async () => {
          const saved = await save([first, last]);
          expect(saved).toMatchObject({
            ok: true,
            value: { kind: 'bound', value: { projectId, resultingRevision: expect.any(String) } },
          });
          expect(await readFile(original)).toEqual(bytes);
        };
        if (process.platform === 'win32') {
          await withScratchLock(lastFile, async () => {
            await commit();
            expect(await cancel(last)).toMatchObject({
              ok: true,
              value: { kind: 'unavailable', cleanupWarning: true },
            });
            expect(await readFile(lastFile)).toEqual(bytes);
            expect(await readFile(original)).toEqual(bytes);
          });
        } else await commit();
        expect(await cancel(last)).toMatchObject({ ok: true, value: { kind: 'discarded' } });
        expect(await readdir(scratch)).toEqual([]);
        await cancel(first);
        expect(await readFile(original)).toEqual(bytes);
        expect(await readFile(source)).toEqual(bytes);
        await discard();
        expect(await readFile(original)).toEqual(bytes);
      } finally {
        await runtime.dispatch({
          version: 1,
          projectId: 'worker-control',
          operation: 'shutdown',
          requestId: 'shutdown',
          payload: {},
        });
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }, 20000);

  it('streams a witnessed large catalog original only into its bound project folder', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'joy-library-stream-'));
    const root = path.join(base, 'library');
    try {
      await mkdir(path.join(root, 'video'), { recursive: true });
      const bytes = Buffer.alloc(33 * 1024 * 1024 + 1, 7);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const id = `joylib-${sha256}`;
      await writeFile(
        path.join(root, 'catalog.json'),
        JSON.stringify({
          assets: [
            {
              id,
              kind: 'video',
              sha256,
              bytes: bytes.length,
              displayName: 'large.mp4',
              descriptor: { mimeType: 'video/mp4' },
            },
          ],
        }),
      );
      const source = path.join(root, 'video', id);
      await writeFile(source, bytes);

      const witnesses = createAssetLibraryCatalogWitnesses(() => [root]);
      const token = await witnesses.finishRead(await witnesses.beginRead(root));
      const binding = witnesses.resolve(token)!;
      const harness = makeHarness();
      harness.files.set(source, { kind: 'file', bytes });
      const ticket = await harness.service.prepareLibraryFolderSource(binding, id, 'native');

      expect(JSON.stringify(ticket)).not.toContain(root);
      expect(ticket.folderAssetId).toMatch(/^folder-import-[a-f0-9]{32}$/u);
      expect(() => harness.ticketRegistry.resolvePath(ticket)).toThrow();
      expect(await harness.service.importTicket(ticket.id)).toMatchObject({ ok: false });
      expect(
        await harness.service.importTicket(
          ticket.id,
          {},
          { ...folderTarget(), projectId: 'other' },
        ),
      ).toMatchObject({ ok: false });

      const target = folderTarget();
      expect(
        await harness.service.importTicket(ticket.id, { durationUs: 1_000 }, target),
      ).toMatchObject({
        ok: true,
        data: {
          id: ticket.folderAssetId,
          kind: 'video',
          sha256,
          bytes: bytes.length,
          folderRevision: 'r1',
        },
      });
      expect(target.request.mock.calls.at(-1)?.[0].action).toBe('finish');
      expect(harness.originals.beginOriginalUpload).not.toHaveBeenCalled();
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('streams a nested relativePath SVG pack asset from the asset library into a folder project', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'joy-library-svg-stream-'));
    const root = path.join(base, 'library');
    try {
      const relativePath =
        '2d/icons/game-icons-svg/svg-white-transparent/icons/ffffff/transparent/1x1/delapouite/abacus.svg';
      const source = path.join(root, ...relativePath.split('/'));
      await mkdir(path.dirname(source), { recursive: true });
      const bytes = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><circle cx="256" cy="256" r="120"/></svg>',
      );
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const id = `joylib-${sha256}`;
      const displayName = 'Abacus — Game-Icons Vector Icon SVG (by Delapouite)';
      await writeFile(source, bytes);
      await writeFile(
        path.join(root, 'catalog.json'),
        JSON.stringify({
          version: 1,
          assets: [
            {
              id,
              kind: 'image',
              sha256,
              bytes: bytes.length,
              displayName,
              relativePath,
              descriptor: { mimeType: 'image/svg+xml', width: 512, height: 512 },
            },
          ],
        }),
      );

      const witnesses = createAssetLibraryCatalogWitnesses(() => [root]);
      const token = await witnesses.finishRead(await witnesses.beginRead(root));
      const binding = witnesses.resolve(token)!;
      const harness = makeHarness();
      harness.files.set(source, { kind: 'file', bytes });

      const ticket = await harness.service.prepareLibraryFolderSource(binding, id, 'native');
      expect(ticket).toMatchObject({
        kind: 'local-file',
        mediaKind: 'image',
        mimeType: 'image/svg+xml',
        displayName,
      });

      const target = folderTarget();
      expect(
        await harness.service.importTicket(ticket.id, { width: 512, height: 512 }, target),
      ).toMatchObject({
        ok: true,
        data: {
          id: ticket.folderAssetId,
          kind: 'image',
          displayName,
          sha256,
          bytes: bytes.length,
          descriptor: { mimeType: 'image/svg+xml', width: 512, height: 512 },
          folderRevision: 'r1',
        },
      });
      expect(target.request.mock.calls.at(-1)?.[0].action).toBe('finish');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('folder-ticket imports direct files and immediate directory children without shared storage', async () => {
    const harness = makeHarness();
    const direct = dropPath('clip.wav'),
      directory = dropPath('folder'),
      child = dropPath('folder', 'child.wav');
    harness.files.set(direct, { kind: 'file', bytes: new Uint8Array([1, 2, 3, 4]) });
    harness.files.set(directory, { kind: 'directory' });
    harness.files.set(child, { kind: 'file', bytes: new Uint8Array([5, 6, 7, 8]) });
    const batch = await harness.service.prepareDroppedPaths([
      { path: direct, name: 'clip.wav' },
      { path: directory, name: 'folder' },
    ]);
    expect(batch.tickets.map((t) => t.displayName)).toEqual(['clip.wav', 'child.wav']);
    const receipts = [];
    for (const ticket of batch.tickets) {
      const target = folderTarget();
      const result = await harness.service.importTicket(
        ticket.id,
        { mimeType: 'audio/mpeg', durationUs: 1000, privatePath: 'ignored' },
        target,
      );
      expect(result).toMatchObject({
        ok: true,
        data: {
          id: expect.stringMatching(/^folder-import-[a-f0-9]{32}$/u),
          kind: 'audio',
          displayName: ticket.displayName,
          bytes: 4,
          descriptor: { mimeType: 'audio/wav', durationUs: 1000 },
          deduplicated: false,
          cleanupWarning: true,
          folderRevision: 'r1',
        },
      });
      expect(JSON.stringify(result)).not.toContain('privatePath');
      expect(target.request.mock.calls.map(([req]) => req.action)).toEqual([
        'begin-import',
        'append',
        'append',
        'finish',
      ]);
      if (result.ok) receipts.push(result.data);
    }
    expect(new Set(receipts.map((a) => a.id)).size).toBe(2);
    expect(harness.openedPaths).toEqual([direct, child]);
    expect(harness.readHandles[0]).toBe(harness.readHandles[1]);
    expect(harness.readHandles[2]).toBe(harness.readHandles[3]);
    expect(harness.originals.beginOriginalUpload).not.toHaveBeenCalled();
    expect(harness.assets.size).toBe(0);
    expect(harness.libraryAddedAssetIds).toEqual([]);
    expect(
      await harness.service.importTicket(batch.tickets[0]!.id, {}, folderTarget()),
    ).toMatchObject({ ok: false });
  });

  it('folder-ticket cancellation during staging aborts only private upload', async () => {
    const harness = makeHarness({
      onProgress: (id, stage) => {
        if (stage === 'store') void service?.cancel(id);
      },
    });
    const service = harness.service;
    harness.files.set(dropPath('clip.wav'), { kind: 'file', bytes: new Uint8Array([1, 2, 3, 4]) });
    const batch = await service.prepareDroppedPaths([
      { path: dropPath('clip.wav'), name: 'clip.wav' },
    ]);
    const target = folderTarget();
    const result = await service.importTicket(batch.tickets[0]!.id, {}, target);
    expect(result).toEqual({ ok: false, error: 'Import cancelled before publication' });
    expect(target.request.mock.calls.map(([req]) => req.action)).toEqual([
      'begin-import',
      'append',
      'abort',
    ]);
    expect(harness.originals.beginOriginalUpload).not.toHaveBeenCalled();
    expect(harness.assets.size).toBe(0);
  });

  it('folder-ticket late cancellation preserves confirmed publication and cleanup warning', async () => {
    const harness = makeHarness();
    harness.files.set(dropPath('clip.wav'), { kind: 'file', bytes: new Uint8Array([1, 2, 3, 4]) });
    const batch = await harness.service.prepareDroppedPaths([
      { path: dropPath('clip.wav'), name: 'clip.wav' },
    ]);
    const target = folderTarget('r1', () => harness.service.cancelFolderImports());
    const result = await harness.service.importTicket(batch.tickets[0]!.id, {}, target);
    expect(result).toMatchObject({
      ok: true,
      data: { cleanupWarning: true, folderRevision: 'r1' },
    });
    expect(target.request.mock.calls.map(([req]) => req.action)).toEqual([
      'begin-import',
      'append',
      'append',
      'finish',
    ]);
    expect(harness.originals.beginOriginalUpload).not.toHaveBeenCalled();
    expect(harness.assets.size).toBe(0);
  });

  it('folder-ticket project close cancels hashing before worker admission only for the selected project', async () => {
    const harness = makeHarness({
      onProgress: (_id, stage) => {
        if (stage === 'hash') {
          service?.cancelFolderImports('other');
          service?.cancelFolderImports('native');
        }
      },
    });
    const service = harness.service;
    const input = dropPath('clip.wav');
    harness.files.set(input, { kind: 'file', bytes: new Uint8Array([1, 2, 3, 4]) });
    const batch = await service.prepareDroppedPaths([{ path: input, name: 'clip.wav' }]);
    const target = folderTarget();
    const result = await service.importTicket(batch.tickets[0]!.id, {}, target);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('cancel') });
    expect(target.request).not.toHaveBeenCalled();
    expect(harness.originals.beginOriginalUpload).not.toHaveBeenCalled();
  });

  it('folder-ticket reports uncertain admission identity without a cleanup or rollback claim', async () => {
    const harness = makeHarness(),
      input = dropPath('clip.wav');
    harness.files.set(input, { kind: 'file', bytes: new Uint8Array([1, 2, 3, 4]) });
    const batch = await harness.service.prepareDroppedPaths([{ path: input, name: 'clip.wav' }]);
    const target = folderTarget();
    target.request.mockRejectedValueOnce(new Error('admission reply lost'));
    const result = await harness.service.importTicket(batch.tickets[0]!.id, {}, target);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringMatching(/staging cleanup unconfirmed for folder-import-[a-f0-9]{32}/u),
    });
    expect(target.request).toHaveBeenCalledOnce();
    expect(harness.originals.beginOriginalUpload).not.toHaveBeenCalled();
  });

  it('folder-ticket preserves the resolved admission cleanup warning and exact identity', async () => {
    const harness = makeHarness(),
      input = dropPath('clip.wav');
    harness.files.set(input, { kind: 'file', bytes: new Uint8Array([1, 2, 3, 4]) });
    const batch = await harness.service.prepareDroppedPaths([{ path: input, name: 'clip.wav' }]);
    const target = folderTarget();
    target.request.mockResolvedValueOnce({ kind: 'unavailable', cleanupWarning: true });
    const result = await harness.service.importTicket(batch.tickets[0]!.id, {}, target);
    const req = target.request.mock.calls[0]?.[0];
    expect(req?.action).toBe('begin-import');
    if (req?.action !== 'begin-import') throw new Error('Expected admission');
    expect(result).toEqual({
      ok: false,
      error:
        'Folder import admission and staging cleanup unconfirmed for ' +
        req.assetId +
        '; reconcile before retrying',
    });
    expect(target.request).toHaveBeenCalledOnce();
    expect(harness.originals.beginOriginalUpload).not.toHaveBeenCalled();
    expect(harness.assets.size).toBe(0);
    expect(harness.libraryAddedAssetIds).toEqual([]);
  });

  it('folder-ticket reports an explicit stale admission and never starts the shared route', async () => {
    const harness = makeHarness();
    harness.files.set(dropPath('clip.wav'), { kind: 'file', bytes: new Uint8Array([1, 2, 3, 4]) });
    const batch = await harness.service.prepareDroppedPaths([
      { path: dropPath('clip.wav'), name: 'clip.wav' },
    ]);
    const target = folderTarget();
    target.request.mockResolvedValueOnce({ kind: 'stale' });
    expect(await harness.service.importTicket(batch.tickets[0]!.id, {}, target)).toMatchObject({
      ok: false,
      error: 'The saved project changed during import. Retry the import from the current project.',
    });
    expect(target.request).toHaveBeenCalledOnce();
    expect(harness.originals.beginOriginalUpload).not.toHaveBeenCalled();
    expect(harness.assets.size).toBe(0);
  });

  it.each([
    {
      outcome: 'stale',
      receipt: { kind: 'stale' },
      error: 'The saved project changed during import. Retry the import from the current project.',
    },
    {
      outcome: 'stale with uncertain cleanup',
      receipt: { kind: 'stale', cleanupWarning: true },
      error:
        /The saved project changed during import\. Folder staging cleanup is unconfirmed for folder-import-[a-f0-9]{32}\. Reconcile before retrying\./u,
    },
    {
      outcome: 'unavailable',
      receipt: { kind: 'unavailable' },
      error: /Folder import could not be confirmed for folder-import-[a-f0-9]{32}/u,
    },
    {
      outcome: 'an unverified success',
      receipt: { kind: 'added', revision: 'r2' },
      error: /Folder import could not be confirmed for folder-import-[a-f0-9]{32}/u,
    },
    {
      outcome: 'a lost reply with stale wording',
      receipt: new Error('stale expectedRevision'),
      error: /Folder publication unconfirmed for folder-import-[a-f0-9]{32}/u,
    },
  ])(
    'folder-ticket reports publication outcome $outcome without guessing',
    async ({ receipt, error }) => {
      const harness = makeHarness();
      const input = dropPath('clip.wav');
      harness.files.set(input, { kind: 'file', bytes: new Uint8Array([1, 2, 3, 4]) });
      const batch = await harness.service.prepareDroppedPaths([{ path: input, name: 'clip.wav' }]);
      const target = folderTarget();
      const stage = target.request.getMockImplementation()!;
      target.request.mockImplementation(async (request) => {
        if (request.action !== 'finish') return stage(request);
        if (receipt instanceof Error) throw receipt;
        return receipt;
      });
      const result = await harness.service.importTicket(batch.tickets[0]!.id, {}, target);
      if (result.ok) throw new Error('Expected publication refusal');
      if (typeof error === 'string') expect(result.error).toBe(error);
      else expect(result.error).toMatch(error);
      expect(target.request.mock.calls.map(([request]) => request.action)).toEqual([
        'begin-import',
        'append',
        'append',
        'finish',
      ]);
      expect(harness.originals.beginOriginalUpload).not.toHaveBeenCalled();
      expect(harness.assets.size).toBe(0);
      expect(harness.libraryAddedAssetIds).toEqual([]);
    },
  );

  it('mints opaque tickets and reports unsupported files in one plain skip message', async () => {
    const harness = makeHarness();
    harness.files.set(dropPath('clip.mp4'), { kind: 'file', bytes: new Uint8Array([1]) });
    harness.files.set(dropPath('notes.docx'), { kind: 'file', bytes: new Uint8Array([2]) });
    harness.files.set(dropPath('data.zip'), { kind: 'file', bytes: new Uint8Array([3]) });

    const result = await harness.service.prepareDroppedPaths([
      { path: dropPath('clip.mp4'), name: 'clip.mp4' },
      { path: dropPath('notes.docx'), name: 'notes.docx' },
      { path: dropPath('data.zip'), name: 'data.zip' },
    ]);

    expect(result.tickets).toHaveLength(1);
    expect(result.tickets[0]).toMatchObject({ displayName: 'clip.mp4', mediaKind: 'video' });
    expect(result.skippedMessage).toBe('2 files were skipped: notes.docx, data.zip');
    expect(JSON.stringify(result)).not.toContain(dropPath());
  });

  it('classifies selected paths rather than display names and skips prototype-named extensions', async () => {
    const harness = makeHarness();
    for (const name of ['یادداشت.txt', 'invalid.constructor', 'عکس.PNG']) {
      harness.files.set(dropPath(name), { kind: 'file', bytes: new Uint8Array([1]) });
    }
    const batch = await harness.service.prepareDroppedPaths([
      { path: dropPath('یادداشت.txt'), name: 'pretend.mp4' },
      { path: dropPath('invalid.constructor'), name: 'invalid.constructor' },
      { path: dropPath('عکس.PNG'), name: 'alias.mp3' },
    ]);

    expect(batch.tickets).toHaveLength(1);
    expect(batch.tickets[0]).toMatchObject({
      displayName: 'alias.mp3',
      mimeType: 'image/png',
      mediaKind: 'image',
      sourceIndex: 2,
    });
    expect(batch.skippedMessage).toContain('pretend.mp4');
    expect(batch.skippedMessage).toContain('invalid.constructor');
  });

  it('does not import a ticket id that the main process did not mint', async () => {
    const harness = makeHarness();

    const result = await harness.service.importTicket('renderer-forged-ticket');

    expect(result).toEqual({ ok: false, error: 'Dropped media ticket is invalid' });
    expect(harness.originals.appendOriginalChunk).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'win32')(
    'rejects Win32 UNC, device, and reserved-name paths before stat or read',
    async () => {
      const harness = makeHarness();
      const batch = await harness.service.prepareDroppedPaths([
        { path: '\\\\server\\share\\clip.mp4', name: 'clip.mp4' },
        { path: '\\\\.\\C:\\clip.mp4', name: 'clip.mp4' },
        { path: 'C:\\drop\\NUL.mp4', name: 'NUL.mp4' },
      ]);

      expect(batch.tickets).toEqual([]);
      expect(harness.readPaths).toEqual([]);
    },
  );

  it('expires unused tickets after two minutes', async () => {
    const harness = makeHarness();
    harness.files.set(dropPath('clip.mp4'), { kind: 'file', bytes: new Uint8Array([1, 2]) });
    vi.useFakeTimers();
    try {
      const batch = await harness.service.prepareDroppedPaths([
        { path: dropPath('clip.mp4'), name: 'clip.mp4' },
      ]);
      await vi.advanceTimersByTimeAsync(120_000);
      await expect(harness.service.importTicket(batch.tickets[0]!.id)).resolves.toEqual({
        ok: false,
        error: 'Dropped media ticket is invalid',
      });
      expect(harness.readPaths).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('revokes every ticket when a prepared batch is abandoned', async () => {
    const harness = makeHarness();
    harness.files.set(dropPath('first.mp4'), { kind: 'file', bytes: new Uint8Array([1]) });
    harness.files.set(dropPath('second.mp4'), { kind: 'file', bytes: new Uint8Array([2]) });
    const batch = await harness.service.prepareDroppedPaths([
      { path: dropPath('first.mp4'), name: 'first.mp4' },
      { path: dropPath('second.mp4'), name: 'second.mp4' },
    ]);
    const revokeTickets = (
      harness.service as unknown as { revokeTickets?: (ticketIds: readonly string[]) => void }
    ).revokeTickets;

    expect(typeof revokeTickets).toBe('function');
    revokeTickets?.call(
      harness.service,
      batch.tickets.map((ticket) => ticket.id),
    );

    for (const ticket of batch.tickets) {
      await expect(harness.service.importTicket(ticket.id)).resolves.toEqual({
        ok: false,
        error: 'Dropped media ticket is invalid',
      });
    }
    expect(harness.readPaths).toEqual([]);
  });

  it('walks a dropped folder one level and ignores nested folders', async () => {
    const harness = makeHarness();
    harness.files.set(dropPath('folder'), { kind: 'directory' });
    harness.files.set(dropPath('folder', 'clip.mp4'), { kind: 'file', bytes: new Uint8Array([1]) });
    harness.files.set(dropPath('folder', 'nested'), { kind: 'directory' });
    harness.files.set(dropPath('folder', 'nested', 'hidden.mp4'), {
      kind: 'file',
      bytes: new Uint8Array([2]),
    });

    const result = await harness.service.prepareDroppedPaths([
      { path: dropPath('folder'), name: 'folder' },
    ]);

    expect(result.tickets.map((ticket) => ticket.displayName)).toEqual(['clip.mp4']);
    expect(result.folderDepth).toBe(1);
    expect(result.skippedMessage).toBeUndefined();
  });

  it('caps folder enumeration and reports a lower bound without draining the directory', async () => {
    const harness = makeHarness();
    harness.files.set(dropPath('folder'), { kind: 'directory' });
    for (let index = 0; index < 3_000; index += 1) {
      const name = `clip-${index}.mp4`;
      harness.files.set(dropPath('folder', name), {
        kind: 'file',
        bytes: new Uint8Array([index & 0xff]),
      });
    }

    const result = await harness.service.prepareDroppedPaths([
      { path: dropPath('folder'), name: 'folder' },
    ]);

    expect(result.tickets).toHaveLength(2_000);
    expect(harness.directoryYieldCounts.get(dropPath('folder'))).toBeLessThanOrEqual(2_001);
    expect(result.skippedMessage).toBe(
      'At least 1 more entry was skipped because the dropped folder exceeded the 2000-entry limit.',
    );
  });

  it('stops all expanded folders at the 5,000-entry drop cap', async () => {
    const harness = makeHarness();
    for (let folder = 0; folder < 3; folder += 1) {
      const folderPath = dropPath(`folder-${folder}`);
      harness.files.set(folderPath, { kind: 'directory' });
      for (let index = 0; index < 2_000; index += 1) {
        const name = `clip-${index}.mp4`;
        harness.files.set(path.join(folderPath, name), {
          kind: 'file',
          bytes: new Uint8Array([index & 0xff]),
        });
      }
    }

    const result = await harness.service.prepareDroppedPaths([
      { path: dropPath('folder-0'), name: 'folder-0' },
      { path: dropPath('folder-1'), name: 'folder-1' },
      { path: dropPath('folder-2'), name: 'folder-2' },
    ]);

    expect(result.tickets).toHaveLength(4_997);
    expect(
      [...harness.directoryYieldCounts.values()].reduce((total, count) => total + count, 0),
    ).toBeLessThanOrEqual(5_001);
    expect(result.skippedMessage).toBe(
      'At least 1 more entry was skipped because the 5000-entry drop limit was reached.',
    );
  });

  it('uses the existing asset when a second import has the same hash', async () => {
    const harness = makeHarness();
    const bytes = new TextEncoder().encode('same media bytes');
    harness.files.set(dropPath('first.mp4'), { kind: 'file', bytes });
    harness.files.set(dropPath('copy.mp4'), { kind: 'file', bytes });
    const first = await harness.service.prepareDroppedPaths([
      { path: dropPath('first.mp4'), name: 'first.mp4' },
    ]);
    const second = await harness.service.prepareDroppedPaths([
      { path: dropPath('copy.mp4'), name: 'copy.mp4' },
    ]);

    const imported = await harness.service.importTicket(first.tickets[0]!.id);
    const duplicate = await harness.service.importTicket(second.tickets[0]!.id);

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    expect(imported).toMatchObject({ ok: true, data: { id: `joylib-${sha256}` } });
    expect(duplicate).toMatchObject({
      ok: true,
      data: { id: `joylib-${sha256}`, deduplicated: true },
    });
    expect(JSON.stringify(imported)).not.toContain(dropPath());
    expect(JSON.stringify(imported)).not.toContain('path');
    expect(harness.storedAssetIds).toEqual([`joylib-${sha256}`]);
  });

  it('stores exactly the bytes hashed from one source stream', async () => {
    const path = dropPath('clip.mp4');
    const bytes = new TextEncoder().encode('first stream bytes');
    const secondReadBytes = new TextEncoder().encode('different second read');
    const harness = makeHarness({
      sourceBytesForStream: (_file, streamNumber) => (streamNumber === 1 ? bytes : secondReadBytes),
    });
    harness.files.set(path, { kind: 'file', bytes });
    const batch = await harness.service.prepareDroppedPaths([{ path, name: 'clip.mp4' }]);

    const result = await harness.service.importTicket(batch.tickets[0]!.id);

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    expect(result).toMatchObject({ ok: true, data: { id: `joylib-${sha256}`, sha256 } });
    expect(harness.readPaths).toEqual([path]);
    expect(harness.storedAssetBytes.get(`joylib-${sha256}`)).toEqual(bytes);
  });

  it('imports a zero-inode file using one hashed staging stream', async () => {
    const path = dropPath('clip.mp4');
    const bytes = new TextEncoder().encode('zero inode media');
    const harness = makeHarness({ zeroInode: true });
    harness.files.set(path, { kind: 'file', bytes });
    const batch = await harness.service.prepareDroppedPaths([{ path, name: 'clip.mp4' }]);

    const result = await harness.service.importTicket(batch.tickets[0]!.id);

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    expect(result).toMatchObject({ ok: true, data: { id: `joylib-${sha256}`, sha256 } });
    expect(harness.readPaths).toEqual([path]);
    expect(harness.storedAssetBytes.get(`joylib-${sha256}`)).toEqual(bytes);
  });

  it('detects a zero-inode source change during streaming and removes the staged bytes', async () => {
    const path = dropPath('clip.mp4');
    const harness = makeHarness({
      zeroInode: true,
      duringStream: (file, streamNumber) => {
        if (streamNumber === 1) {
          file.bytes?.set([1, 2, 99, 4]);
          file.ctimeNs = 2n;
        }
      },
    });
    harness.files.set(path, { kind: 'file', bytes: new Uint8Array([1, 2, 3, 4]) });
    const batch = await harness.service.prepareDroppedPaths([{ path, name: 'clip.mp4' }]);

    const result = await harness.service.importTicket(batch.tickets[0]!.id);

    expect(result).toEqual({ ok: false, error: 'The selected media file changed during import' });
    expect(harness.readPaths).toEqual([path]);
    expect(harness.originals.appendOriginalChunk).toHaveBeenCalled();
    expect(harness.partial.size).toBe(0);
    expect(harness.abortedAssetIds).toHaveLength(1);
    expect(harness.storedAssetIds).toEqual([]);
  });

  it('serializes concurrent imports with the same hash into one stored asset', async () => {
    const harness = makeHarness();
    const bytes = new TextEncoder().encode('same concurrent media bytes');
    harness.files.set(dropPath('first.mp4'), { kind: 'file', bytes });
    harness.files.set(dropPath('copy.mp4'), { kind: 'file', bytes });
    const first = await harness.service.prepareDroppedPaths([
      { path: dropPath('first.mp4'), name: 'first.mp4' },
    ]);
    const second = await harness.service.prepareDroppedPaths([
      { path: dropPath('copy.mp4'), name: 'copy.mp4' },
    ]);

    const results = await Promise.all([
      harness.service.importTicket(first.tickets[0]!.id),
      harness.service.importTicket(second.tickets[0]!.id),
    ]);

    expect(results.filter((result) => result.ok)).toHaveLength(2);
    expect(results.filter((result) => result.ok && result.data.deduplicated)).toHaveLength(1);
    expect(harness.storedAssetIds).toHaveLength(1);
  });

  it('does not return filesystem paths from an asset-library failure', async () => {
    const harness = makeHarness({ libraryError: 'EACCES: C:\\private\\media-root\\catalog.json' });
    harness.files.set(dropPath('clip.mp4'), { kind: 'file', bytes: new Uint8Array([1, 2]) });
    const batch = await harness.service.prepareDroppedPaths([
      { path: dropPath('clip.mp4'), name: 'clip.mp4' },
    ]);

    const result = await harness.service.importTicket(batch.tickets[0]!.id);

    expect(result).toEqual({
      ok: false,
      error:
        'The asset library update could not be confirmed; an asset registration or library entry may remain',
    });
    expect(JSON.stringify(result)).not.toContain('C:\\private');
  });

  it('refuses a same-size target replacement after opening the file handle', async () => {
    const path = dropPath('clip.mp4');
    const harness = makeHarness({
      afterOpen: (openedPath, files) => {
        expect(openedPath).toBe(path);
        files.set(path, { kind: 'file', bytes: new Uint8Array([4, 5, 6]) });
      },
    });
    harness.files.set(path, { kind: 'file', bytes: new Uint8Array([1, 2, 3]) });
    const batch = await harness.service.prepareDroppedPaths([{ path, name: 'clip.mp4' }]);

    const result = await harness.service.importTicket(batch.tickets[0]!.id);

    expect(result).toEqual({ ok: false, error: 'The selected media file changed during import' });
    expect(harness.readHandles).toHaveLength(1);
    expect(harness.originals.beginOriginalUpload).toHaveBeenCalledTimes(1);
    // This spy records temporary staged bytes before the post-stream identity check aborts the upload.
    expect(harness.originals.appendOriginalChunk).toHaveBeenCalled();
    expect(harness.originals.abortOriginalUpload).toHaveBeenCalledTimes(1);
    expect(harness.originals.finishOriginalUpload).not.toHaveBeenCalled();
    expect(harness.originals.commitOriginalUpload).not.toHaveBeenCalled();
    expect(harness.libraryAddedAssetIds).toEqual([]);
    expect(harness.storedAssetIds).toEqual([]);
    expect(harness.assets.size).toBe(0);
    expect(harness.partial.size).toBe(0);
  });

  it('refuses a same-size target replacement between validation and opening before staging', async () => {
    const path = dropPath('clip.mp4');
    const harness = makeHarness({
      beforeOpen: (openedPath, files) => {
        expect(openedPath).toBe(path);
        files.set(path, { kind: 'file', bytes: new Uint8Array([4, 5, 6]) });
      },
    });
    harness.files.set(path, { kind: 'file', bytes: new Uint8Array([1, 2, 3]) });
    const batch = await harness.service.prepareDroppedPaths([{ path, name: 'clip.mp4' }]);

    const result = await harness.service.importTicket(batch.tickets[0]!.id);

    expect(result).toEqual({ ok: false, error: 'The selected media file changed during import' });
    expect(harness.readHandles).toHaveLength(0);
    // These spies record creation and writes for the temporary staged original; neither may start.
    expect(harness.originals.beginOriginalUpload).not.toHaveBeenCalled();
    expect(harness.originals.appendOriginalChunk).not.toHaveBeenCalled();
    expect(harness.originals.finishOriginalUpload).not.toHaveBeenCalled();
    expect(harness.originals.commitOriginalUpload).not.toHaveBeenCalled();
    expect(harness.libraryAddedAssetIds).toEqual([]);
    expect(harness.storedAssetIds).toEqual([]);
    expect(harness.assets.size).toBe(0);
    expect(harness.partial.size).toBe(0);
  });

  it('aborts the staged copy when the opened file changes during streaming', async () => {
    const harness = makeHarness({
      duringStream: (file, streamIndex) => {
        if (streamIndex === 1) file.mtimeNs = 2n;
      },
    });
    harness.files.set(dropPath('clip.mp4'), {
      kind: 'file',
      bytes: new Uint8Array([1, 2, 3, 4]),
    });
    const batch = await harness.service.prepareDroppedPaths([
      { path: dropPath('clip.mp4'), name: 'clip.mp4' },
    ]);

    const result = await harness.service.importTicket(batch.tickets[0]!.id);

    expect(result).toEqual({ ok: false, error: 'The selected media file changed during import' });
    expect(harness.readPaths).toHaveLength(1);
    expect(harness.originals.appendOriginalChunk).toHaveBeenCalled();
    expect(harness.abortedAssetIds).toHaveLength(1);
    expect(harness.storedAssetIds).toEqual([]);
    expect(harness.assets.size).toBe(0);
  });

  it.skipIf(process.platform !== 'win32')(
    'accepts a Windows short-name alias only when native canonicalization resolves to the same real path',
    async () => {
      const shortPath = 'C:\\MEDIA~1\\clip.mp4';
      const realPath = 'C:\\Media Folder\\clip.mp4';
      const otherPath = 'C:\\Other Folder\\clip.mp4';
      const canonicalize = async (filePath: string) =>
        filePath === shortPath ? realPath : filePath;
      await expect(sameCanonicalRealPath(shortPath, realPath, canonicalize)).resolves.toBe(true);
      await expect(sameCanonicalRealPath(shortPath, otherPath, canonicalize)).resolves.toBe(false);
    },
  );

  it('cancels an in-progress stream and removes its partial original', async () => {
    const serviceRef: { current?: DroppedMediaImportService } = {};
    const harness = makeHarness({
      onProgress: (ticketId, stage) => {
        if (stage === 'store' && serviceRef.current !== undefined)
          void serviceRef.current.cancel(ticketId);
      },
    });
    const service = harness.service;
    serviceRef.current = service;
    harness.files.set(dropPath('clip.mp4'), {
      kind: 'file',
      bytes: new Uint8Array([1, 2, 3, 4]),
    });
    const batch = await service.prepareDroppedPaths([
      { path: dropPath('clip.mp4'), name: 'clip.mp4' },
    ]);

    const result = await service.importTicket(batch.tickets[0]!.id);

    expect(result).toEqual({ ok: false, error: 'Import cancelled' });
    expect(harness.readPaths).toHaveLength(1);
    expect(harness.partial.size).toBe(0);
    expect(harness.abortedAssetIds).toHaveLength(1);
    expect(harness.storedAssetIds).toHaveLength(0);
    expect(harness.assets.size).toBe(0);
  });

  it('cancels after finishing the original but before writing the library catalogue', async () => {
    const serviceRef: { current?: DroppedMediaImportService } = {};
    const remove = vi.fn(async () => ({ removed: true }));
    let reusedRegistration: LocalAssetRegistration | undefined;
    const assetsRef: { current?: { get(id: string): LocalAssetRegistration | undefined } } = {};
    const harness = makeHarness({
      onFinished: (assetId) => {
        // An independent writer may already have reused this registration.
        reusedRegistration = assetsRef.current?.get(assetId);
        void serviceRef.current?.cancel('ticket-1');
      },
      onLibraryRemove: remove,
    });
    assetsRef.current = harness.assets;
    serviceRef.current = harness.service;
    harness.files.set(dropPath('clip.mp4'), { kind: 'file', bytes: new Uint8Array([4, 5, 6]) });
    const batch = await harness.service.prepareDroppedPaths([
      { path: dropPath('clip.mp4'), name: 'clip.mp4' },
    ]);

    const result = await harness.service.importTicket(batch.tickets[0]!.id);

    expect(result).toEqual({
      ok: false,
      error: 'Import cancelled; an asset registration may remain',
    });
    expect(harness.libraryAddedAssetIds).toEqual([]);
    expect(remove).not.toHaveBeenCalled();
    expect(harness.abortedAssetIds).toHaveLength(1);
    expect(reusedRegistration).toBeDefined();
    expect(harness.assets.get(harness.storedAssetIds[0]!)).toBe(reusedRegistration);
  });

  it('retains and reports an incomplete registration when original storage fails', async () => {
    const harness = makeHarness();
    vi.mocked(harness.originals.finishOriginalUpload).mockResolvedValueOnce({
      ok: false,
      error: 'synthetic storage failure',
    });
    const file = dropPath('clip.mp4');
    harness.files.set(file, { kind: 'file', bytes: new Uint8Array([4, 5, 6]) });
    const batch = await harness.service.prepareDroppedPaths([{ path: file, name: 'clip.mp4' }]);

    expect(await harness.service.importTicket(batch.tickets[0]!.id)).toEqual({
      ok: false,
      error: 'The original could not be stored; an asset registration may remain',
    });
    expect([...harness.assets.values()]).toEqual([
      expect.objectContaining({ displayName: 'clip.mp4' }),
    ]);
    expect([...harness.assets.values()][0]?.storedPath).toBeUndefined();
  });

  it.each([
    ['cancel', false],
    ['cancel', true],
    ['failure', false],
    ['failure', true],
    ['exception', false],
  ] as const)(
    'retains a reused row after %s when the configured root changed: %s',
    async (mode, rootChanged) => {
      const originalRoot = { directory: 'first', dev: 1n, ino: 2n, birthtimeNs: 3n };
      let configuredRoot = 'first';
      const catalog = new Map<string, { readonly name: string }>();
      let reusedRow: { readonly name: string } | undefined;
      let reusedRegistration: LocalAssetRegistration | undefined;
      const assetsRef: { current?: { get(id: string): LocalAssetRegistration | undefined } } = {};

      const remove = vi.fn(async (id: string, root?: string | AssetLibraryRootBinding) => ({
        removed:
          typeof root === 'object' && root.directory === configuredRoot && catalog.delete(id),
      }));
      const harness = makeHarness({
        onLibraryAdd: async (id, onNewEntry) => {
          catalog.set(id, { name: 'clip.mp4' });
          expect(onNewEntry).toBeDefined();
          onNewEntry?.(originalRoot);
          // A second writer may reuse an identical row without modifying it.
          reusedRow = catalog.get(id);
          reusedRegistration = assetsRef.current?.get(id);
          if (rootChanged) configuredRoot = 'second';
          if (mode === 'cancel') void service.cancel('ticket-1');
          if (mode === 'exception') throw new Error('publication uncertain');
          return mode === 'failure' ? { ok: false, error: 'partial failure' } : { ok: true };
        },
        onLibraryRemove: remove,
      });
      assetsRef.current = harness.assets;
      const service = harness.service;
      const file = dropPath('clip.mp4');
      harness.files.set(file, { kind: 'file', bytes: new Uint8Array([4, 5, 6]) });
      const batch = await service.prepareDroppedPaths([{ path: file, name: 'clip.mp4' }]);
      const result = await service.importTicket(batch.tickets[0]!.id);

      expect(result).toEqual({
        ok: false,
        error:
          mode === 'cancel'
            ? 'Import cancelled; an asset registration or library entry may remain'
            : mode === 'failure'
              ? 'The asset library update could not be confirmed; an asset registration or library entry may remain'
              : 'The selected media file could not be imported; an asset registration or library entry may remain',
      });
      const id = harness.libraryAddedAssetIds[0]!;
      expect(reusedRow).toBeDefined();
      expect(catalog.get(id)).toBe(reusedRow);
      expect(reusedRegistration).toBeDefined();
      expect(harness.assets.get(id)).toBe(reusedRegistration);
      expect(remove).not.toHaveBeenCalled();
    },
  );

  it('retains a row reused unchanged by another library writer after the add lock is released', async () => {
    // This creates only synthetic fixture data in a uniquely named local directory.
    const fixture = await mkdtemp(path.join(qualifiedTestRoot(), 'joy-port04-synthetic-'));
    const directory = path.join(fixture, 'library');
    const original = path.join(fixture, 'original.mp4');
    const bytes = Buffer.from([4, 5, 6]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const id = `joylib-${sha256}`;
    await writeFile(original, bytes);
    const asset = {
      id,
      kind: 'video' as const,
      displayName: 'clip.mp4',
      sha256,
      bytes: bytes.length,
      descriptor: { mimeType: 'video/mp4' },
      storedPath: original,
    };
    const options = {
      directory: () => directory,
      registrations: { get: (key: string) => (key === id ? asset : undefined) },
    };
    const firstWriter = createAssetLibrary(options);
    const secondWriter = createAssetLibrary(options);
    let firstResult: Awaited<ReturnType<typeof firstWriter.addAsset>> | undefined;
    let secondResult: Awaited<ReturnType<typeof secondWriter.addAsset>> | undefined;
    let beforeReuse: string | undefined;
    let afterReuse: string | undefined;
    let callbackSupplied = false;
    const harness = makeHarness({
      onLibraryAdd: async (assetId, onNewEntry) => {
        callbackSupplied = onNewEntry !== undefined;
        firstResult = await firstWriter.addAsset(assetId, onNewEntry);
        if (firstResult.ok) {
          beforeReuse = await readFile(path.join(directory, 'catalog.json'), 'utf8');
          secondResult = await secondWriter.addAsset(assetId);
          afterReuse = await readFile(path.join(directory, 'catalog.json'), 'utf8');
          void service.cancel('ticket-1');
        }
        return firstResult;
      },
      onLibraryRemove: (assetId, root) => firstWriter.removeEntry(assetId, root),
    });
    const service = harness.service;
    const file = dropPath('clip.mp4');
    harness.files.set(file, { kind: 'file', bytes });
    const batch = await service.prepareDroppedPaths([{ path: file, name: 'clip.mp4' }]);
    const result = await service.importTicket(batch.tickets[0]!.id);

    expect(callbackSupplied).toBe(true);
    expect(firstResult).toEqual({ ok: true });
    expect(secondResult).toEqual({ ok: true });
    expect(afterReuse).toBe(beforeReuse);
    expect(result).toEqual({
      ok: false,
      error: 'Import cancelled; an asset registration or library entry may remain',
    });
    const catalog = JSON.parse(await readFile(path.join(directory, 'catalog.json'), 'utf8')) as {
      assets: { id: string }[];
    };
    expect(catalog.assets.map((entry) => entry.id)).toEqual([id]);
    expect(harness.assets.has(id)).toBe(true);
  });

  it('reports an uncertain library entry when add fails before providing a publication receipt', async () => {
    const remove = vi.fn(async () => ({ removed: true }));
    const harness = makeHarness({
      onLibraryAdd: async () => ({ ok: false, error: 'publication identity unconfirmed' }),
      onLibraryRemove: remove,
    });
    const file = dropPath('clip.mp4');
    harness.files.set(file, { kind: 'file', bytes: new Uint8Array([4, 5, 6]) });
    const batch = await harness.service.prepareDroppedPaths([{ path: file, name: 'clip.mp4' }]);

    expect(await harness.service.importTicket(batch.tickets[0]!.id)).toEqual({
      ok: false,
      error:
        'The asset library update could not be confirmed; an asset registration or library entry may remain',
    });
    expect(remove).not.toHaveBeenCalled();
  });

  it('does not remove a pre-existing library row when cancellation follows an add', async () => {
    const remove = vi.fn(async () => ({ removed: true }));
    const harness = makeHarness({
      onLibraryAdd: async () => {
        void service.cancel('ticket-1');
        return { ok: true };
      },
      onLibraryRemove: remove,
    });
    const service = harness.service;
    const file = dropPath('clip.mp4');
    harness.files.set(file, { kind: 'file', bytes: new Uint8Array([4, 5, 6]) });
    const batch = await service.prepareDroppedPaths([{ path: file, name: 'clip.mp4' }]);
    expect(await service.importTicket(batch.tickets[0]!.id)).toEqual({
      ok: false,
      error: 'Import cancelled; an asset registration or library entry may remain',
    });
    expect(remove).not.toHaveBeenCalled();
  });

  it('retains the library row on cancellation on the deduplicated-original path', async () => {
    const root = { directory: 'first', dev: 1n, ino: 2n, birthtimeNs: 3n };

    let calls = 0;
    const remove = vi.fn(async () => ({ removed: true }));
    const harness = makeHarness({
      onLibraryAdd: async (_id, onNewEntry) => {
        if (++calls === 2) {
          onNewEntry?.(root);
          void service.cancel('ticket-2');
        }
        return { ok: true };
      },
      onLibraryRemove: remove,
    });
    const service = harness.service;
    const file = dropPath('clip.mp4');
    harness.files.set(file, { kind: 'file', bytes: new Uint8Array([4, 5, 6]) });
    const first = await service.prepareDroppedPaths([{ path: file, name: 'clip.mp4' }]);
    expect((await service.importTicket(first.tickets[0]!.id)).ok).toBe(true);
    const second = await service.prepareDroppedPaths([{ path: file, name: 'clip.mp4' }]);
    expect(await service.importTicket(second.tickets[0]!.id)).toEqual({
      ok: false,
      error: 'Import cancelled; an asset registration or library entry may remain',
    });
    expect(remove).not.toHaveBeenCalled();
    expect(harness.assets.size).toBe(1);
  });

  it.skipIf(process.platform !== 'win32')(
    'preserves Persian names and absolute paths longer than MAX_PATH on Windows',
    async () => {
      const harness = makeHarness();
      const directory = new Array(15).fill('long-directory-segment').join('\\');
      const path = `C:\\${directory}\\موسیقی.mp3`;
      expect(path.length).toBeGreaterThan(260);
      harness.files.set(path, { kind: 'file', bytes: new Uint8Array([8, 9]) });
      const batch = await harness.service.prepareDroppedPaths([{ path, name: 'موسیقی.mp3' }]);

      const result = await harness.service.importTicket(batch.tickets[0]!.id);

      expect(batch.tickets[0]).toMatchObject({ displayName: 'موسیقی.mp3', mediaKind: 'audio' });
      expect(result.ok).toBe(true);
      expect(harness.readPaths).toContain(path);
      expect(harness.openedPaths).toEqual([path]);
      expect(harness.readHandles).toHaveLength(1);
    },
  );

  it('normalizes NFD Persian ZWNJ display names to NFC, separates duplicate filenames by content digest, and leaves external sources untouched', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'joy-ai02-t1-real-'));
    try {
      const dirA = path.join(base, 'a');
      const dirB = path.join(base, 'b');
      const storeDir = path.join(base, 'originals');
      await mkdir(dirA, { recursive: true });
      await mkdir(dirB, { recursive: true });
      await mkdir(storeDir, { recursive: true });

      const clipABytes = Buffer.from('clip-A-unique-payload');
      const clipBBytes = Buffer.from('clip-B-different-payload');
      const zwnjBytes = Buffer.from('persian-zwnj-video-bytes');
      const emptyBytes = Buffer.alloc(0);
      const malwareBytes = Buffer.from('MZ-not-media');

      const clipA = path.join(dirA, 'clip.mp4');
      const clipB = path.join(dirB, 'clip.mp4');
      const zwnjNfcName = 'تیزر\u200Cاصلی با فاصله.mp4';
      const zwnjFile = path.join(dirA, zwnjNfcName);
      const emptyFile = path.join(dirA, 'empty.mp4');
      const malwareFile = path.join(dirA, 'malware.exe');

      await writeFile(clipA, clipABytes);
      await writeFile(clipB, clipBBytes);
      await writeFile(zwnjFile, zwnjBytes);
      await writeFile(emptyFile, emptyBytes);
      await writeFile(malwareFile, malwareBytes);

      const assets = new Map<string, LocalAssetRegistration & { storedPath?: string }>();
      const ticketRegistry = createFileRegistry();
      let uploadSeq = 0;
      const stagedBuffers = new Map<string, Buffer>();
      const originals: LocalOriginalWriter = {
        storeOriginal: vi.fn(async () => ({ ok: false as const, error: 'unused' })),
        beginOriginalUpload: vi.fn(async (id) => {
          stagedBuffers.set(id, Buffer.alloc(0));
          return { ok: true as const };
        }),
        appendOriginalChunk: vi.fn(async (id, offset, chunk) => {
          const prev = offset === 0 ? Buffer.alloc(0) : (stagedBuffers.get(id) ?? Buffer.alloc(0));
          stagedBuffers.set(id, Buffer.concat([prev, chunk]));
          return { ok: true as const };
        }),
        finishOriginalUpload: vi.fn(async (uploadId, assetId = uploadId) => {
          const buf = stagedBuffers.get(uploadId);
          stagedBuffers.delete(uploadId);
          const reg = assets.get(assetId);
          if (!buf || !reg) return { ok: false as const, error: 'missing' };
          const actualSha = createHash('sha256').update(buf).digest('hex');
          if (actualSha !== reg.sha256 || buf.byteLength !== reg.bytes) {
            return { ok: false as const, error: 'digest mismatch' };
          }
          const storedPath = path.join(storeDir, `${actualSha}.bin`);
          await writeFile(storedPath, buf);
          assets.set(assetId, { ...reg, storedPath });
          uploadSeq += 1;
          return { ok: true as const };
        }),
        commitOriginalUpload: vi.fn(),
        abortOriginalUpload: vi.fn(async (id) => {
          stagedBuffers.delete(id);
        }),
        abortAllOriginalUploads: vi.fn(async () => {
          stagedBuffers.clear();
        }),
      };

      const service = createDroppedMediaImportService({
        fileRegistry: ticketRegistry,
        assets: {
          get: (id) => assets.get(id),
          remove: (id) => {
            assets.delete(id);
          },
          register: (reg) => {
            assets.set(reg.id, reg);
            return { kind: 'registered' };
          },
        },
        originals,
      });

      const nfdVariant = 'گ\u0650\u200C'.normalize('NFD') + zwnjNfcName;
      const batch = await service.prepareDroppedPaths([
        { path: clipA, name: 'clip.mp4' },
        { path: clipB, name: 'clip.mp4' },
        { path: zwnjFile, name: nfdVariant },
        { path: emptyFile, name: 'empty.mp4' },
        { path: malwareFile, name: 'malware.exe' },
      ]);

      expect(batch.tickets).toHaveLength(3);
      expect(batch.tickets[2]?.displayName).toBe(nfdVariant.normalize('NFC'));
      expect(batch.tickets[2]?.displayName).toContain('\u200C');
      expect(batch.rejectedItems).toEqual([
        expect.objectContaining({ displayName: 'empty.mp4', reason: 'empty-file' }),
        expect.objectContaining({ displayName: 'malware.exe', reason: 'unsupported-type' }),
      ]);
      expect(batch.skippedMessage).toContain('empty.mp4');
      expect(batch.skippedMessage).toContain('malware.exe');

      const resA = await service.importTicket(batch.tickets[0]!.id);
      const resB = await service.importTicket(batch.tickets[1]!.id);
      const resZwnj = await service.importTicket(batch.tickets[2]!.id);

      expect(resA.ok).toBe(true);
      expect(resB.ok).toBe(true);
      expect(resZwnj.ok).toBe(true);
      if (!resA.ok || !resB.ok || !resZwnj.ok) throw new Error('expected ok');

      expect(resA.data.id).not.toBe(resB.data.id);
      expect(resA.data.sha256).toBe(createHash('sha256').update(clipABytes).digest('hex'));
      expect(resB.data.sha256).toBe(createHash('sha256').update(clipBBytes).digest('hex'));
      expect(resZwnj.data.sha256).toBe(createHash('sha256').update(zwnjBytes).digest('hex'));
      expect(uploadSeq).toBe(3);

      // Re-importing identical bytes with a duplicate filename verifies and deduplicates without overwriting.
      const dupBatch = await service.prepareDroppedPaths([{ path: clipA, name: 'clip.mp4' }]);
      const resDup = await service.importTicket(dupBatch.tickets[0]!.id);
      expect(resDup).toMatchObject({
        ok: true,
        data: { id: resA.data.id, sha256: resA.data.sha256, deduplicated: true },
      });
      expect(uploadSeq).toBe(3);

      // External source files remain untouched.
      expect(await readFile(clipA)).toEqual(clipABytes);
      expect(await readFile(clipB)).toEqual(clipBBytes);
      expect(await readFile(zwnjFile)).toEqual(zwnjBytes);
      expect(await readFile(malwareFile)).toEqual(malwareBytes);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('rejects a target swapped to a symlink via lstat before opening in importTicket', async () => {
    const file = dropPath('clip.mp4');
    let isSymlinkOnSecondLstat = false;
    let lstatCalls = 0;
    const files = new Map<string, FakeFileInfo>([
      [file, { kind: 'file', bytes: new Uint8Array([1, 2, 3]) }],
    ]);
    const harness = makeHarness({
      fileSystem: {
        open: vi.fn(async () => {
          throw new Error('open must not be called after symlink swap');
        }),
        opendir: vi.fn(),
        stat: async (p) =>
          ({
            dev: 1n,
            ino: 1n,
            size: BigInt(files.get(p)?.bytes?.byteLength ?? 0),
            mtimeNs: 1n,
            ctimeNs: 1n,
            isFile: () => files.get(p)?.kind === 'file',
          }) as unknown as BigIntStats,
        lstat: async () => {
          lstatCalls += 1;
          const symlinkFlag = isSymlinkOnSecondLstat;
          return {
            dev: 1n,
            ino: 1n,
            size: 3n,
            mtimeNs: 1n,
            ctimeNs: 1n,
            isFile: () => !symlinkFlag,
            isSymbolicLink: () => symlinkFlag,
          } as unknown as BigIntStats;
        },
        realpathNative: async (p) => p,
      },
    });
    harness.files.set(file, { kind: 'file', bytes: new Uint8Array([1, 2, 3]) });
    const batch = await harness.service.prepareDroppedPaths([{ path: file, name: 'clip.mp4' }]);
    expect(lstatCalls).toBe(1);
    isSymlinkOnSecondLstat = true;

    const result = await harness.service.importTicket(batch.tickets[0]!.id);
    expect(result).toEqual({ ok: false, error: 'Dropped media ticket is invalid' });
    expect(harness.originals.beginOriginalUpload).not.toHaveBeenCalled();
  });
});
