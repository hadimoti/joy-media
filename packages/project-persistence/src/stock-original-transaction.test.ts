import type * as fsTypes from 'node:fs';
import { createHash } from 'node:crypto';
import {
  fstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { createProjectFolder, withProjectFolderOperation } from './project-folder-store.js';
import { SqliteProjectHeadStore } from './project-head-store.js';
import {
  commitWithStockOriginals,
  type PendingStockOriginal,
} from './stock-original-transaction.js';

const hook = vi.hoisted(() => ({
  afterRead: undefined as ((fd: number, bytes: number) => void) | undefined,
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof fsTypes>();
  return {
    ...fs,
    readSync(...args: Parameters<typeof fs.readSync>) {
      const bytes = fs.readSync(...args);
      hook.afterRead?.(args[0], bytes);
      return bytes;
    },
  };
});

it.each(['during read', 'after last index insert'])(
  'rolls back the real head and index when an admitted stock original is replaced %s',
  async (phase) => {
    const base = mkdtempSync(join(tmpdir(), 'stock-witness-'));
    const projectId = 'stock-witness';
    const created = await createProjectFolder(base, 'Stock', projectId);
    if (!created.ok) throw new Error(created.message);
    const folder = created.value;
    try {
      const result = await withProjectFolderOperation(folder, projectId, true, (database) => {
        const heads = new SqliteProjectHeadStore({ database });
        try {
          const initial = {
            ...createEmptyEditorProject({
              projectId,
              title: 'Stock',
              now: '2026-01-01T00:00:00Z',
              width: 320,
              height: 180,
              fps: 30,
              durationUs: 2000000,
            }),
            lookInstances: emptyLookInstancesDocument(projectId),
          };
          const seed = heads.commit({
            projectId,
            expectedRevision: null,
            requestKey: 'seed',
            policyDigest: 'seed',
            operationDigest: 'seed',
            bundle: initial,
          });
          const expectedRevision = seed.resultingRevision;
          const pending = new Map<string, PendingStockOriginal>();
          const assets = ['a', 'b'].map((letter) => {
            const bytes = Buffer.alloc(2 * 1024 * 1024, letter);
            const sha256 = createHash('sha256').update(bytes).digest('hex');
            const path = join(base, letter);
            writeFileSync(path, bytes);
            const id = 'folder-import-570caa11' + letter.repeat(24);
            const meta = { sha256, bytes: bytes.length, displayName: letter + '.mp4' };
            pending.set(id, {
              root: folder.root,
              path,
              request: {
                assetId: id,
                expectedRevision,
                ...meta,
                mediaKind: 'video',
                mimeType: 'video/mp4',
              },
            });
            return {
              id,
              ...meta,
              kind: 'video' as const,
              descriptor: { mimeType: 'video/mp4', width: 320, height: 180, durationUs: 1000000 },
            };
          });
          const bundle = {
            ...initial,
            visual: { ...initial.visual, assets: Object.fromEntries(assets.map((a) => [a.id, a])) },
          };
          const target = join(folder.root, 'assets', assets[0]!.sha256 + '.bin');
          const parked = join(base, 'parked');
          const replacement = join(base, 'replacement');
          const wrong = Buffer.alloc(assets[0]!.bytes, 90);
          writeFileSync(replacement, wrong);
          let swapped = false;
          const swap = () => {
            renameSync(target, parked);
            renameSync(replacement, target);
            swapped = true;
          };
          if (phase === 'during read') {
            // Reuse a complete orphan left after a crash. Replace just its name
            // after the first real block read, while the descriptor remains open.
            writeFileSync(target, readFileSync(join(base, 'a')));
            const ino = statSync(target, { bigint: true }).ino;
            hook.afterRead = (fd, count) => {
              if (!swapped && count === 1024 * 1024 && fstatSync(fd, { bigint: true }).ino === ino)
                swap();
            };
          } else {
            database.function('swap_leaf', () => {
              swap();
              return 1;
            });
            database.exec(
              "CREATE TEMP TRIGGER swap_after_second AFTER INSERT ON joy_folder_assets WHEN NEW.display_name='b.mp4' BEGIN SELECT swap_leaf(); END",
            );
          }
          const commit = () =>
            commitWithStockOriginals(
              folder,
              heads,
              {
                projectId,
                expectedRevision,
                requestKey: 'edit',
                operationDigest: 'edit',
                policyDigest: 'edit',
                bundle,
              },
              phase === 'after last index insert',
              pending,
              join(base, 'catalog.sqlite'),
            );
          let failure: unknown;
          try {
            commit();
          } catch (error) {
            failure = error;
          }
          hook.afterRead = undefined;
          expect(swapped).toBe(true);
          expect(failure).toBeInstanceOf(Error);
          expect(heads.readHead(projectId)?.revision).toBe(expectedRevision);
          expect(database.prepare('SELECT * FROM joy_folder_assets').all()).toHaveLength(0);
          expect(database.prepare('SELECT * FROM project_head_receipts').all()).toHaveLength(1);
          expect(readFileSync(target).equals(wrong)).toBe(true);
          expect(readFileSync(parked).equals(readFileSync(join(base, 'a')))).toBe(true);
          renameSync(target, replacement);
          renameSync(parked, target);
          database.exec('DROP TRIGGER IF EXISTS swap_after_second');
          expect(commit().resultingRevision).not.toBe(expectedRevision);
          expect(database.prepare('SELECT * FROM joy_folder_assets').all()).toHaveLength(2);
        } finally {
          heads.close();
        }
      });
      if (!result.ok) throw new Error(result.message);
    } finally {
      hook.afterRead = undefined;
      await folder.close();
      rmSync(base, { recursive: true, force: true });
    }
  },
);
