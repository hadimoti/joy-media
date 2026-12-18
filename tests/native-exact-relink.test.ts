import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import type { AssetRecordV1, JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { applyTransaction, type CommandTransaction } from '@joy-media/commands';
import {
  emptySpikeProject,
  makeVideoClip,
  createLegacyAnimationFixture,
  SECOND_US,
  withClips,
} from '@joy-media/test-fixtures';
import { LocalDatabase } from '../apps/desktop/src/store/local-database.js';
import { createNativeExactRestore } from '../apps/desktop/src/main/native-exact-restore.js';
import { restoreDesktopOriginal } from '../apps/editor-web/src/desktop-exact-relink.js';
import {
  createMissingMediaHost,
  type MissingMediaSession,
} from '../apps/editor-web/src/missing-media-host.js';
import type { RelinkCache } from '../apps/editor-web/src/media-relink.js';
import type { OriginalAssetDescriptor } from '../apps/editor-web/src/opfs-original-asset-cache.js';

vi.mock('../apps/editor-web/src/media-import.js', () => ({
  describeMedia: vi.fn(async (_file: Blob, _kind: string, mimeType: string) => ({
    mimeType,
    durationUs: 120_000_000,
  })),
}));

const encode = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(new TextEncoder().encode(text));

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await new Blob([bytes]).arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function recordFor(id: string, bytes: Uint8Array<ArrayBuffer>): Promise<AssetRecordV1> {
  return {
    id,
    kind: 'video',
    displayName: `${id}.mp4`,
    sha256: await sha256(bytes),
    bytes: bytes.byteLength,
    descriptor: { mimeType: 'video/mp4' },
  };
}

/**
 * A cache holding the given ids. A file put into it is returned as written; a pre-filled id holds
 * its bytes from `contents`, or `cached`.
 */
function memoryCache(
  cached: readonly string[],
  contents: Readonly<Record<string, Uint8Array<ArrayBuffer>>> = {},
): RelinkCache & {
  readonly stored: Set<string>;
  readonly removed: string[];
  remove(assetId: string): Promise<void>;
} {
  const stored = new Set(cached);
  const written = new Map<string, Blob>();
  const removed: string[] = [];
  return {
    stored,
    removed,
    async get(assetId) {
      if (!stored.has(assetId)) return undefined;
      return written.get(assetId) ?? new Blob([contents[assetId] ?? 'cached']);
    },
    async put(descriptor: OriginalAssetDescriptor, file: Blob) {
      stored.add(descriptor.assetId);
      written.set(descriptor.assetId, file);
    },
    async remove(assetId) {
      removed.push(assetId);
      stored.delete(assetId);
      written.delete(assetId);
    },
  };
}

/**
 * A session that really applies timeline transactions, keeps the visual asset map, and keeps a
 * linear history like the editor's: a dispatch adds an entry and drops every redo entry; undo and
 * redo move the cursor and swap the document and timeline between the two states of an entry.
 */
function fakeSession(
  timeline: SpikeProject,
  assets: Record<string, AssetRecordV1>,
): MissingMediaSession & {
  readonly state: { timeline: SpikeProject; visual: JoyProjectV1; dispatches: string[] };
  undo(): void;
  redo(): void;
  /** An unrelated edit: a new history entry, which discards every redo entry. */
  unrelatedEdit(): void;
  failNextDispatch(): void;
} {
  const state = {
    timeline,
    visual: { assets } as unknown as JoyProjectV1,
    dispatches: [] as string[],
  };
  const entries: {
    sequence: number;
    before: { timeline: SpikeProject; visual: JoyProjectV1 };
    after: { timeline: SpikeProject; visual: JoyProjectV1 };
  }[] = [];
  let cursor = 0; // entries[0..cursor) are applied; the rest are redoable
  let sequence = 0;
  let failing = false;
  const push = (next: { timeline: SpikeProject; visual: JoyProjectV1 }): void => {
    entries.length = cursor;
    entries.push({
      sequence: ++sequence,
      before: { timeline: state.timeline, visual: state.visual },
      after: next,
    });
    cursor = entries.length;
    state.timeline = next.timeline;
    state.visual = next.visual;
  };
  return {
    state,
    get timelineProject() {
      return state.timeline;
    },
    get visualProject() {
      return state.visual;
    },
    get historyEntries() {
      return entries.map((entry) => ({ sequence: entry.sequence }));
    },
    get historyCursorSequence() {
      return cursor === 0 ? 0 : entries[cursor - 1]!.sequence;
    },
    dispatchCompound(label, parts) {
      if (failing) {
        failing = false;
        throw new Error('persistence failed');
      }
      state.dispatches.push(label);
      push({
        visual: parts.document ?? state.visual,
        timeline:
          parts.timeline === undefined
            ? state.timeline
            : applyTransaction(state.timeline, parts.timeline as CommandTransaction).project,
      });
    },
    undo() {
      const entry = entries[--cursor]!;
      state.timeline = entry.before.timeline;
      state.visual = entry.before.visual;
    },
    redo() {
      const entry = entries[cursor++]!;
      state.timeline = entry.after.timeline;
      state.visual = entry.after.visual;
    },
    unrelatedEdit() {
      push({ timeline: state.timeline, visual: { ...state.visual } });
    },
    failNextDispatch() {
      failing = true;
    },
  };
}

describe('native local-only relink', () => {
  it.each(['sized', 'sha-only', 'sha-only-empty'] as const)(
    'relinks a saved %s local-only replacement using the exact verified file',
    async (variant) => {
      const directory = mkdtempSync(join(tmpdir(), 'joy-local-relink-'));
      const databasePath = join(directory, 'profile.sqlite');
      const db = new LocalDatabase({ filePath: databasePath, now: () => 'T0' });
      try {
        const original = await recordFor('old', encode('old bytes'));
        const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
          makeVideoClip('clip', 0, SECOND_US, { assetId: 'old' }),
        ]);
        const cache = memoryCache([]);
        const guarded = {
          ...cache,
          supportsGuardedWrite: () => true,
          putIfAbsent: async (descriptor: OriginalAssetDescriptor, file: Blob) => {
            await cache.put(descriptor, file);
            return true;
          },
        };
        const session = fakeSession(timeline, { old: original });
        session.state.visual = {
          ...createLegacyAnimationFixture(),
          id: 'visual-local',
          assets: { old: original },
        };
        const initial = createMissingMediaHost(session, async () => guarded);
        const [old] = await initial.list();
        const bytes = variant === 'sha-only-empty' ? encode('') : encode('new replacement bytes');
        const replacement = await initial.useDifferentFile(
          old!,
          new File([encode('new replacement bytes')], 'replacement.mp4', { type: 'video/mp4' }),
        );
        expect(replacement.ok).toBe(true);
        if (!replacement.ok) throw new Error('replacement failed');
        if (variant !== 'sized') {
          const { bytes: _bytes, ...shaOnly } =
            session.state.visual.assets[replacement.replacementId]!;
          session.state.visual = {
            ...session.state.visual,
            assets: {
              ...session.state.visual.assets,
              [replacement.replacementId]: { ...shaOnly, sha256: await sha256(bytes) },
            },
          };
        }
        await cache.remove(replacement.replacementId);
        const saved = db.projectHeads.commit({
          projectId: 'local-project',
          requestKey: 'seed',
          expectedRevision: null,
          policyDigest: 'test',
          operationDigest: 'seed',
          bundle: {
            timeline: session.timelineProject,
            visual: session.visualProject,
            lookInstances: { id: 'looks', schemaVersion: 1, instances: {} },
          },
        });
        const service = createNativeExactRestore(databasePath, (id) =>
          db.projectHeads.readHead(id),
        );
        const channels: string[] = [];
        const bridge = {
          invoke: async (channel: string, payload: unknown) => {
            channels.push(channel);
            const result = channel.endsWith('.begin')
              ? service.begin(payload)
              : channel.endsWith('.chunk')
                ? service.chunk(payload)
                : channel.endsWith('.finish')
                  ? await service.finish(payload)
                  : channel.endsWith('.abort')
                    ? service.abort(payload)
                    : { ok: false, error: 'unexpected channel' };
            if (!result.ok) throw new Error(result.error);
            return result.data;
          },
        };
        const host = createMissingMediaHost(session, async () => guarded, undefined, {
          restoreNative: (entry, file, stillWanted) =>
            restoreDesktopOriginal(
              bridge,
              {
                projectId: 'local-project',
                expectedRevision: saved.resultingRevision,
                assetId: entry.assetId,
                bytes: file.size,
              },
              file,
              stillWanted,
              () => {},
            ),
        });
        const [missing] = await host.list();
        expect(missing?.assetId).toBe(replacement.replacementId);
        expect(await host.relink(missing!, new Blob([bytes]))).toEqual({ ok: true });
        expect(channels).toEqual(['desktop.media.project.original.restore.begin']);
        expect(await cache.get(replacement.replacementId)).toBeDefined();
        expect(db.localAssets.get(replacement.replacementId)).toBeUndefined();
        expect(db.projectHeads.readHead('local-project')?.revision).toBe(saved.resultingRevision);
        if (variant !== 'sized') {
          const asset = session.visualProject.assets[replacement.replacementId]!;
          if (variant === 'sha-only-empty') {
            const current = db.projectHeads.readHead('local-project')!;
            const malformed = createNativeExactRestore(databasePath, () => ({
              ...current,
              bundle: {
                ...current.bundle,
                visual: {
                  ...current.bundle.visual,
                  assets: { ...current.bundle.visual.assets, [asset.id]: { ...asset, bytes: 0 } },
                },
              },
            }));
            expect(
              malformed.begin({
                projectId: 'local-project',
                expectedRevision: saved.resultingRevision,
                assetId: asset.id,
                bytes: 0,
              }),
            ).toMatchObject({ ok: false });
          }
          expect(
            service.begin({
              projectId: 'local-project',
              expectedRevision: saved.resultingRevision,
              assetId: asset.id,
              bytes: 5 * 1024 ** 3 + 1,
            }),
          ).toMatchObject({ ok: true, data: { kind: 'local-only' } });
          if (bytes.length > 0) {
            expect(
              db.localAssets.register({
                id: asset.id,
                kind: asset.kind,
                displayName: asset.displayName,
                sha256: asset.sha256!,
                bytes: bytes.length,
              }),
            ).toEqual({ kind: 'registered' });
            expect(
              db.localAssets.markStored(
                asset.id,
                join(directory, 'media', 'originals', `${asset.sha256}.bin`),
              ),
            ).toBe(true);
            expect(
              service.begin({
                projectId: 'local-project',
                expectedRevision: saved.resultingRevision,
                assetId: asset.id,
                bytes: bytes.length,
              }),
            ).toMatchObject({ ok: false });
          }
          return;
        }
        await cache.remove(replacement.replacementId);
        const wrong = await host.relink(missing!, new Blob([encode('bad replacement data')]));
        expect(wrong.ok).toBe(false);
        expect(channels).toHaveLength(1);
        const storedRecord = session.visualProject.assets[replacement.replacementId]!;
        expect(
          db.localAssets.register({
            id: storedRecord.id,
            kind: storedRecord.kind,
            displayName: storedRecord.displayName,
            sha256: storedRecord.sha256!,
            bytes: storedRecord.bytes!,
          }),
        ).toEqual({ kind: 'registered' });
        expect(await host.relink(missing!, new Blob([bytes]))).toEqual({
          ok: false,
          reason: 'write-failed',
        });
        expect(await cache.get(replacement.replacementId)).toBeUndefined();
        const nativePath = join(directory, 'media', 'originals', `${storedRecord.sha256}.bin`);
        expect(db.localAssets.markStored(replacement.replacementId, nativePath)).toBe(true);
        expect(await host.relink(missing!, new Blob([bytes]))).toEqual({ ok: true });
        expect(channels.slice(-3)).toEqual([
          'desktop.media.project.original.restore.begin',
          'desktop.media.project.original.restore.chunk',
          'desktop.media.project.original.restore.finish',
        ]);
        expect(readFileSync(nativePath)).toEqual(Buffer.from(bytes));
        await cache.remove(replacement.replacementId);
        const newer = db.projectHeads.commit({
          projectId: 'local-project',
          requestKey: 'next',
          expectedRevision: saved.resultingRevision,
          policyDigest: 'test',
          operationDigest: 'next',
          bundle: {
            timeline: session.timelineProject,
            visual: { ...session.visualProject, title: 'changed' },
            lookInstances: { id: 'looks', schemaVersion: 1, instances: {} },
          },
        });
        expect(await host.relink(missing!, new Blob([bytes]))).toEqual({
          ok: false,
          reason: 'write-failed',
        });
        expect(db.projectHeads.readHead('local-project')?.revision).toBe(newer.resultingRevision);
        expect(await cache.get(replacement.replacementId)).toBeUndefined();
        const latestHead = db.projectHeads.readHead('local-project');
        const rawDb = new DatabaseSync(databasePath);
        rawDb.exec('DROP TABLE local_assets');
        rawDb.close();
        const missingRegistry = createNativeExactRestore(databasePath, () => latestHead);
        expect(
          missingRegistry.begin({
            projectId: 'local-project',
            expectedRevision: newer.resultingRevision,
            assetId: replacement.replacementId,
            bytes: bytes.length,
          }),
        ).toMatchObject({ ok: false });
      } finally {
        db.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
