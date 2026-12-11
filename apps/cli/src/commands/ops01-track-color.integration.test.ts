import { mkdtempSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import {
  createPreparedEditPlan,
  PREPARED_EDIT_POLICY,
  SqliteProjectHeadStore,
  preparedTrackColorCommand,
  validatePreparedTrackColorPlan,
} from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';
import { locateFolderProject } from '../utils/project-folder-route.js';

it('uses the typed history for catalog-bound track color with replay and undo', async () => {
  const root = mkdtempSync(
    join(process.platform === 'win32' ? 'C:\\jgp' : tmpdir(), 'joy-ops01-cli-'),
  );
  const db = join(root, 'profile.sqlite');
  const planFile = join(root, 'plan.json');
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.stubEnv('JOY_MEDIA_HOME', join(root, 'home'));
  vi.stubEnv('APPDATA', join(root, 'appdata'));
  vi.stubEnv('LOCALAPPDATA', join(root, 'localappdata'));
  const run = async (args: string[]) => {
    stdout.mockClear();
    const code = await runCli([...args, '--sqlite-path', db, '--json']);
    const text = stdout.mock.calls.map((call) => String(call[0])).join('');
    return { code, value: JSON.parse(text) };
  };
  try {
    const created = await run([
      'project',
      'create',
      'Synthetic',
      '--projects-root',
      root,
      '--idempotency-key',
      'create',
    ]);
    expect(created.code).toBe(0);
    const id = created.value.projectId as string;
    const prepared = await run([
      'edit',
      'prepare',
      'timeline.setTrackLabelColor',
      'track-0',
      'forest',
      '--project',
      id,
    ]);
    expect(prepared.code).toBe(0);
    const plan = prepared.value;
    const sharedPlan = validatePreparedTrackColorPlan(plan, id);
    expect(sharedPlan).toEqual(plan);
    expect(preparedTrackColorCommand(sharedPlan!)).toMatchObject({
      requestId: plan.requestKey,
      actor: { type: 'agent', id: 'joy-cli' },
      expectedRevision: plan.baseRevision,
    });
    writeFileSync(planFile, JSON.stringify(plan));
    const preview = await run(['edit', 'apply', planFile, '--project', id, '--dry-run']);
    expect(preview.code).toBe(0);
    expect(preview.value).toMatchObject({
      command: 'edit apply',
      ok: true,
      result: {
        kind: 'edit-validation',
        projectId: id,
        baseRevision: plan.baseRevision,
        operationDigest: plan.operationDigest,
        approval: 'required',
      },
    });
    const missing = await run([
      'edit',
      'prepare',
      'timeline.setTrackLabelColor',
      'missing-track',
      'forest',
      '--project',
      id,
    ]);
    expect(missing).toEqual({
      code: 2,
      value: {
        type: 'error',
        code: 'EDIT_TRACK_DECK_MISMATCH',
        message: 'The saved root track is unavailable or ambiguous.',
      },
    });
    const applied = await run(['edit', 'apply', planFile, '--project', id, '--apply']);
    expect(applied.code).toBe(0);
    expect(await run(['edit', 'apply', planFile, '--project', id, '--apply'])).toEqual(applied);
    const changed = createPreparedEditPlan(
      id,
      plan.baseRevision,
      plan.requestKey,
      { ...plan.operation, color: 'rose' },
      PREPARED_EDIT_POLICY,
    );
    writeFileSync(planFile, JSON.stringify(changed));
    expect((await run(['edit', 'apply', planFile, '--project', id, '--apply'])).code).not.toBe(0);
    const changedRevision = createPreparedEditPlan(
      id,
      'other-revision',
      plan.requestKey,
      plan.operation,
      PREPARED_EDIT_POLICY,
    );
    writeFileSync(planFile, JSON.stringify(changedRevision));
    expect((await run(['edit', 'apply', planFile, '--project', id, '--apply'])).code).not.toBe(0);
    const stale = createPreparedEditPlan(
      id,
      plan.baseRevision,
      randomUUID(),
      plan.operation,
      PREPARED_EDIT_POLICY,
    );
    writeFileSync(planFile, JSON.stringify(stale));
    expect((await run(['edit', 'apply', planFile, '--project', id, '--apply'])).code).not.toBe(0);
    writeFileSync(planFile, JSON.stringify(plan));
    const undone = await run(['edit', 'undo', planFile, '--project', id, '--apply']);
    expect(undone.code).toBe(0);
    expect(await run(['edit', 'undo', planFile, '--project', id, '--apply'])).toEqual(undone);
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    vi.unstubAllEnvs();
  }
});

it.each([true, false])(
  'undoes the original plan after disjoint Desktop snapshots (explicit revision: %s)',
  async (explicit) => {
    const root = mkdtempSync(
      join(process.platform === 'win32' ? 'C:\\jgp' : tmpdir(), 'joy-ops01-cli-history-'),
    );
    const db = join(root, 'profile.sqlite');
    const planFile = join(root, 'plan.json');
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.stubEnv('JOY_MEDIA_HOME', join(root, 'home'));
    vi.stubEnv('APPDATA', join(root, 'appdata'));
    vi.stubEnv('LOCALAPPDATA', join(root, 'localappdata'));
    const run = async (args: string[]) => {
      stdout.mockClear();
      const code = await runCli([...args, '--sqlite-path', db, '--json']);
      return { code, value: JSON.parse(stdout.mock.calls.map((call) => String(call[0])).join('')) };
    };
    try {
      const created = await run([
        'project',
        'create',
        'Synthetic',
        '--projects-root',
        root,
        '--idempotency-key',
        'create',
      ]);
      expect(created.code).toBe(0);
      const id = created.value.projectId as string;
      const prepared = await run([
        'edit',
        'prepare',
        'timeline.setTrackLabelColor',
        'track-0',
        'forest',
        '--project',
        id,
      ]);
      expect(prepared.code).toBe(0);
      writeFileSync(planFile, JSON.stringify(prepared.value));
      const applied = await run(['edit', 'apply', planFile, '--project', id, '--apply']);
      expect(applied.code).toBe(0);
      const folder = locateFolderProject(db, id);
      expect(folder).toBeDefined();
      const file = join(folder!, 'project.sqlite');
      let store = new SqliteProjectHeadStore(file);
      const current = store.readHead(id)!;
      const rootComposition = current.bundle.timeline.compositions.root!;
      const saved = store.commit({
        projectId: id,
        expectedRevision: current.revision,
        requestKey: 'desktop-save',
        policyDigest: 'desktop-editor-authority-v1',
        operationDigest: 'desktop-editor-snapshot-v1',
        bundle: {
          ...current.bundle,
          timeline: {
            ...current.bundle.timeline,
            compositions: {
              ...current.bundle.timeline.compositions,
              root: {
                ...rootComposition,
                tracks: rootComposition.tracks.map((track) =>
                  track.id === 'track-1' ? { ...track, labelColor: 'rose' as const } : track,
                ),
              },
            },
          },
        },
      });
      const afterFirstSave = store.readHead(id)!;
      const secondSave = store.commit({
        projectId: id,
        expectedRevision: saved.resultingRevision,
        requestKey: 'desktop-save-again',
        policyDigest: 'desktop-editor-authority-v1',
        operationDigest: 'desktop-editor-snapshot-v1',
        bundle: {
          ...afterFirstSave.bundle,
          visual: { ...afterFirstSave.bundle.visual, title: 'Second human save' },
        },
      });
      store.close();
      const stale = await run([
        'edit',
        'undo',
        planFile,
        '--project',
        id,
        '--apply',
        '--expected-revision',
        current.revision,
      ]);
      expect(stale.code).not.toBe(0);
      const undoArgs = [
        'edit',
        'undo',
        planFile,
        '--project',
        id,
        '--apply',
        ...(explicit ? ['--expected-revision', secondSave.resultingRevision] : []),
      ];
      const undone = await run(undoArgs);
      expect(undone.code).toBe(0);
      store = new SqliteProjectHeadStore(file);
      const afterUndo = store.readHead(id)!;
      const undoReceipt = undone.value.result?.receipt ?? undone.value.receipt;
      expect(undoReceipt).toEqual({
        projectId: id,
        baseRevision: secondSave.resultingRevision,
        resultingRevision: afterUndo.revision,
      });
      expect(
        afterUndo.bundle.timeline.compositions.root!.tracks.map((track) => track.labelColor),
      ).toEqual([undefined, 'rose']);
      const later = store.commit({
        projectId: id,
        expectedRevision: afterUndo.revision,
        requestKey: 'desktop-later',
        policyDigest: 'desktop-editor-authority-v1',
        operationDigest: 'desktop-editor-snapshot-v1',
        bundle: {
          ...afterUndo.bundle,
          visual: { ...afterUndo.bundle.visual, title: 'Later human save' },
        },
      });
      store.close();
      const replay = await run([
        'edit',
        'undo',
        planFile,
        '--project',
        id,
        '--apply',
        '--expected-revision',
        secondSave.resultingRevision,
      ]);
      expect(replay.code).toBe(0);
      expect(replay.value.result?.receipt ?? replay.value.receipt).toEqual(undoReceipt);
      store = new SqliteProjectHeadStore(file);
      try {
        expect(store.readHead(id)!.revision).toBe(later.resultingRevision);
        expect(store.readHead(id)!.bundle.visual.title).toBe('Later human save');
      } finally {
        store.close();
      }
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      vi.unstubAllEnvs();
    }
  },
);

it('refuses an older plan even when a later command has identical track-color bytes', async () => {
  const root = mkdtempSync(
    join(process.platform === 'win32' ? 'C:\\jgp' : tmpdir(), 'joy-ops01-cli-identical-'),
  );
  const db = join(root, 'profile.sqlite');
  const firstFile = join(root, 'first.json');
  const secondFile = join(root, 'second.json');
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.stubEnv('JOY_MEDIA_HOME', join(root, 'home'));
  vi.stubEnv('APPDATA', join(root, 'appdata'));
  vi.stubEnv('LOCALAPPDATA', join(root, 'localappdata'));
  const run = async (args: string[]) => {
    stdout.mockClear();
    const code = await runCli([...args, '--sqlite-path', db, '--json']);
    return { code, value: JSON.parse(stdout.mock.calls.map((call) => String(call[0])).join('')) };
  };
  try {
    const created = await run([
      'project',
      'create',
      'Synthetic',
      '--projects-root',
      root,
      '--idempotency-key',
      'create',
    ]);
    const id = created.value.projectId as string;
    const prepare = () =>
      run(['edit', 'prepare', 'timeline.setTrackLabelColor', 'track-0', 'forest', '--project', id]);
    const first = await prepare();
    writeFileSync(firstFile, JSON.stringify(first.value));
    expect((await run(['edit', 'apply', firstFile, '--project', id, '--apply'])).code).toBe(0);
    const second = await prepare();
    expect(second.value.operation).toEqual(first.value.operation);
    expect(second.value.requestKey).not.toBe(first.value.requestKey);
    writeFileSync(secondFile, JSON.stringify(second.value));
    expect((await run(['edit', 'apply', secondFile, '--project', id, '--apply'])).code).toBe(0);
    const folder = locateFolderProject(db, id);
    expect(folder).toBeDefined();
    const file = join(folder!, 'project.sqlite');
    let store = new SqliteProjectHeadStore(file);
    const head = store.readHead(id)!;
    const saved = store.commit({
      projectId: id,
      expectedRevision: head.revision,
      requestKey: 'desktop-disjoint',
      policyDigest: 'desktop-editor-authority-v1',
      operationDigest: 'desktop-editor-snapshot-v1',
      bundle: { ...head.bundle, visual: { ...head.bundle.visual, title: 'Human title' } },
    });
    store.close();
    const older = await run([
      'edit',
      'undo',
      firstFile,
      '--project',
      id,
      '--apply',
      '--expected-revision',
      saved.resultingRevision,
    ]);
    expect(older.code).not.toBe(0);
    store = new SqliteProjectHeadStore(file);
    expect(store.readHead(id)!.revision).toBe(saved.resultingRevision);
    store.close();
    const latest = await run([
      'edit',
      'undo',
      secondFile,
      '--project',
      id,
      '--apply',
      '--expected-revision',
      saved.resultingRevision,
    ]);
    expect(latest.code).toBe(0);
    store = new SqliteProjectHeadStore(file);
    try {
      expect(store.readHead(id)!.bundle.timeline.compositions.root!.tracks[0]!.labelColor).toBe(
        'forest',
      );
      expect(store.readHead(id)!.bundle.visual.title).toBe('Human title');
    } finally {
      store.close();
    }
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    vi.unstubAllEnvs();
  }
});
