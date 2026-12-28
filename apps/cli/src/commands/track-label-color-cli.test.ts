import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createPreparedEditPlan,
  PREPARED_EDIT_POLICY,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import { printCommandHelp, type CliFlags } from '../cli.js';
import { handleEditCommand } from './edit-cmd.js';

it('refuses legacy track color validation and commit while preserving other dry runs', async () => {
  // Retain this synthetic fixture; do not recursively clean up a generated path.
  const root = mkdtempSync(join(tmpdir(), 'joy-track-label-cli-'));
  const database = join(root, 'synthetic.sqlite');
  const projectId = 'synthetic-track-label';
  const { timeline, visual } = createEmptyEditorProject({
    projectId,
    title: 'Synthetic',
    now: '2026-01-01T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
    exportPreset: 'custom',
  });
  const store = new SqliteProjectHeadStore(database);
  try {
    const baseRevision = store.commit({
      projectId,
      expectedRevision: null,
      requestKey: 'seed',
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(projectId) },
    }).resultingRevision;
    const trackId = timeline.compositions.root!.tracks[0]!.id;
    const plan = (operation: object) =>
      createPreparedEditPlan(
        projectId,
        baseRevision,
        '12345678-1234-4234-8234-123456789abc',
        operation,
        PREPARED_EDIT_POLICY,
      );
    const color = plan({
      kind: 'timeline.setTrackLabelColor',
      compositionId: 'root',
      trackId,
      color: 'forest',
    });
    const lock = plan({
      kind: 'track.setFlag',
      field: 'locked',
      compositionId: 'root',
      trackId,
      value: true,
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const invoke = async (action: 'apply' | 'undo', editPlan: unknown, dryRun: boolean) => {
        stdout.mockClear();
        const code = await handleEditCommand([action], {
          project: projectId,
          sqlitePath: database,
          json: true,
          apply: !dryRun,
          dryRun,
          machine: { editPlan, signal: new AbortController().signal },
        } as CliFlags);
        return { code, value: JSON.parse(String(stdout.mock.calls[0]?.[0])) };
      };
      for (const action of ['apply', 'undo'] as const) {
        for (const dryRun of [true, false]) {
          expect(await invoke(action, color, dryRun)).toMatchObject({
            code: 1,
            value: { code: 'PROJECT_FOLDER_REQUIRED' },
          });
        }
      }
      expect(await invoke('apply', lock, true)).toMatchObject({
        code: 0,
        value: { kind: 'edit-validation', projectId, baseRevision },
      });
      expect(store.readHead(projectId)?.revision).toBe(baseRevision);
    } finally {
      stdout.mockRestore();
    }
  } finally {
    store.close();
  }
});

it('describes catalog-bound saved history in edit help', () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    expect(printCommandHelp('edit')).toBe(true);
    const lines = output.mock.calls.flat().map(String);
    const idx = lines.findIndex((entry) => entry.includes('timeline.setTrackLabelColor'));
    expect(idx).toBeGreaterThanOrEqual(0);
    const entry = `${lines[idx] ?? ''} ${lines[idx + 1] ?? ''}`;
    expect(entry).toContain('catalog-bound');
    expect(entry).toContain('saved command history');
  } finally {
    output.mockRestore();
  }
});
