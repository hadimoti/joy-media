import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PROFILE_EDITOR_PREFERENCES,
  PROFILE_PLUGIN_KEY,
  PROFILE_UI_KEY,
} from '@joy-media/project-persistence';
import {
  initializeDesktopProfileSettings,
  readDesktopProfileSettings,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import { createEmptyEditorProject, createIdentityColorGrade } from '@joy-media/project-schema';
import { parseStudioEditArguments, runCli } from '../cli.js';
import { usesMachineContract } from '../machine-command.js';
import { handleStudioCommand, type StudioIo } from './studio.js';
afterEach(() => {
  vi.restoreAllMocks();
});
function fixture() {
  const profile = mkdtempSync(join(tmpdir(), 'joy-profile-cli-evidence-'));
  const file = join(profile, 'joy-media.sqlite3');
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)',
  );
  db.close();
  initializeDesktopProfileSettings(profile, {
    uiDefault: JSON.stringify(DEFAULT_PROFILE_EDITOR_PREFERENCES),
    values: {
      [PROFILE_UI_KEY]: JSON.stringify(DEFAULT_PROFILE_EDITOR_PREFERENCES),
      [PROFILE_PLUGIN_KEY]: JSON.stringify({
        safeMode: true,
        enabledIds: [],
        projectData: { hidden: 'private synthetic value' },
      }),
    },
  });
  return {
    profile,
    file,
    hash: () => createHash('sha256').update(readFileSync(file)).digest('hex'),
  };
}
async function machine(args: string[]) {
  let output = '',
    error = '';
  const out = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    error += String(chunk);
    return true;
  });
  let code: number;
  try {
    code = await runCli([...args, '--format', 'json']);
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
  expect(error).toBe('');
  const lines = output.trim().split('\n');
  expect(lines).toHaveLength(1);
  return { code, frame: JSON.parse(lines[0]!) };
}
describe('profile CLI and Studio dispatcher', () => {
  it('emits versioned profile scope, previews read-only, applies once and undoes without project state', async () => {
    const f = fixture();
    const baseline = readDesktopProfileSettings(f.profile);
    const bytes = f.hash();
    const preview = await machine([
      'settings',
      'set',
      'timelineSnapping',
      'false',
      '--desktop-profile',
      f.profile,
      '--idempotency-key',
      'cli-profile-change',
    ]);
    expect(preview.code).toBe(0);
    expect(preview.frame.schemaVersion).toBe(1);
    expect(preview.frame.projectId).toBeUndefined();
    expect(preview.frame.result.scope).toBe('desktop-profile');
    expect(f.hash()).toBe(bytes);
    const plan = preview.frame.result;
    const planFile = join(f.profile, 'retained-plan.json');
    writeFileSync(planFile, JSON.stringify(preview.frame), { flag: 'wx' });
    const refusal = await machine(['profile', 'apply', planFile, '--desktop-profile', f.profile]);
    expect(refusal.frame.error.code).toBe('PROFILE_APPROVAL_REQUIRED');
    expect(f.hash()).toBe(bytes);
    const applied = await machine([
      'profile',
      'apply',
      planFile,
      '--desktop-profile',
      f.profile,
      '--apply',
    ]);
    expect(applied.code).toBe(0);
    expect(applied.frame.result.receipt.after.settings.timelineSnapping).toBe(false);
    const afterBytes = f.hash();
    const replay = await machine([
      'settings',
      'set',
      'timelineSnapping',
      'false',
      '--desktop-profile',
      f.profile,
      '--expected-profile-revision',
      plan.baseRevision,
      '--idempotency-key',
      plan.requestKey,
      '--apply',
    ]);
    expect(replay.frame.result.receipt).toEqual(applied.frame.result.receipt);
    expect(f.hash()).toBe(afterBytes);
    const undone = await machine([
      'profile',
      'undo',
      plan.requestKey,
      '--desktop-profile',
      f.profile,
      '--expected-profile-revision',
      applied.frame.result.receipt.resultingRevision,
      '--apply',
    ]);
    expect(undone.code).toBe(0);
    expect(readDesktopProfileSettings(f.profile).values).toEqual(baseline.values);
    expect(JSON.stringify(preview.frame)).not.toContain('private synthetic value');
  });
  it('refuses project, implicit, SQLite and provider scope before any write', async () => {
    const f = fixture();
    const bytes = f.hash();
    for (const extra of [
      ['--project', 'some-project'],
      ['--sqlite-path', f.file],
      ['--profile', 'provider-slot'],
    ]) {
      const result = await machine(['settings', 'show', '--desktop-profile', f.profile, ...extra]);
      expect(result.code).toBe(2);
      expect(result.frame.error.code).toBe('PROFILE_SCOPE_REQUIRED');
    }
    const absent = await machine(['settings', 'show']);
    expect(absent.frame.error.code).toBe('PROFILE_SCOPE_REQUIRED');
    const wrongFamily = await machine(['project', 'create', '--desktop-profile', f.profile]);
    expect(wrongFamily.code).toBe(2);
    expect(f.hash()).toBe(bytes);
  });
  it('accepts actual guide extent, reports exact authored coordinates, and refuses omitted extent', async () => {
    const f = fixture();
    const bytes = f.hash();
    const missing = await machine(['guide', 'add', 'x', '23.5', '--desktop-profile', f.profile]);
    expect(missing.frame.error.code).toBe('PROFILE_USAGE');
    expect(f.hash()).toBe(bytes);
    const result = await machine([
      'guide',
      'add',
      'x',
      '23.5',
      '--frame-extent',
      '1920',
      '--desktop-profile',
      f.profile,
    ]);
    expect(result.frame.result.after.guides.items).toEqual([
      { index: 0, axis: 'x', position: 23.5 },
    ]);
    expect(result.frame.result.after.guides.coordinates).toBe('authored-frame-pixels');
  });
  it('rejects a non-terminal profile Studio session', async () => {
    const f = fixture();
    const flags = { ...parseStudioEditArguments([], []).flags, desktopProfile: f.profile };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(
      await handleStudioCommand([], flags, parseStudioEditArguments, {
        input: new PassThrough(),
        output: new PassThrough(),
      }),
    ).toBe(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('interactive terminal'));
  });
  it('exercises retained review, decline, apply, shared readback and exact Undo through the actual Studio handler with synthetic TTY streams', async () => {
    const f = fixture();
    const before = readDesktopProfileSettings(f.profile);
    const bytes = f.hash();
    const input = Object.assign(new PassThrough(), { isTTY: true });
    let transcript = '',
      step = 0;
    const output = Object.assign(
      new Writable({
        write(chunk, _encoding, callback) {
          transcript += String(chunk);
          callback();
          if (step === 0 && transcript.endsWith('studio> ')) {
            step++;
            input.write('settings set timelineSnapping false\n');
          } else if (
            step === 1 &&
            transcript.includes('Reviewed profile plan') &&
            transcript.endsWith('studio> ')
          ) {
            expect(f.hash()).toBe(bytes);
            step++;
            input.write('apply\n');
          } else if (step === 2 && transcript.endsWith('Type apply or discard: ')) {
            step++;
            input.write('discard\n');
          } else if (
            step === 3 &&
            transcript.includes('Retained profile plan was not applied.') &&
            transcript.endsWith('studio> ')
          ) {
            expect(f.hash()).toBe(bytes);
            step++;
            input.write('apply\n');
          } else if (step === 4 && transcript.endsWith('Type apply or discard: ')) {
            step++;
            input.write('apply\n');
          } else if (
            step === 5 &&
            transcript.includes('Saved profile revision:') &&
            transcript.endsWith('studio> ')
          ) {
            expect(
              JSON.parse(readDesktopProfileSettings(f.profile).values[PROFILE_UI_KEY]!)
                .timelineSnapping,
            ).toBe(false);
            step++;
            input.write('undo\n');
          } else if (step === 6 && transcript.endsWith('Type undo or keep: ')) {
            step++;
            input.write('undo\n');
          } else if (
            step === 7 &&
            transcript.includes('Undo saved at profile revision') &&
            transcript.endsWith('studio> ')
          ) {
            expect(readDesktopProfileSettings(f.profile).values).toEqual(before.values);
            step++;
            input.write('quit\n');
          }
        },
      }),
      { isTTY: true, columns: 80 },
    );
    const flags = { ...parseStudioEditArguments([], []).flags, desktopProfile: f.profile };
    const result = await handleStudioCommand([], flags, parseStudioEditArguments, {
      input,
      output,
    } satisfies StudioIo);
    expect(result).toBe(0);
    expect(step).toBe(8);
    expect(transcript).toContain('Studio closed.');
    expect(transcript).not.toContain('private synthetic value');
    input.end();
    output.end();
  });
});

describe('public profile enum input regressions', () => {
  it.each([
    ['monitorPreview.quality', '["half"]'],
    ['monitorView.background', '["black"]'],
    ['monitorView.previewAspect', '["1:1"]'],
  ])(
    'refuses JSON-array enum %s in both preview and approved apply without a receipt or write',
    async (key, value) => {
      const f = fixture();
      const before = readDesktopProfileSettings(f.profile);
      const bytes = f.hash();
      const args = ['settings', 'set', key!, value!, '--desktop-profile', f.profile];
      const preview = await machine(args);
      expect(preview.code).not.toBe(0);
      expect(preview.frame.error.code).toBe('PROFILE_INVALID');
      const applied = await machine([
        ...args,
        '--apply',
        '--expected-profile-revision',
        before.revision,
        '--idempotency-key',
        'reject-array-enum',
      ]);
      expect(applied.code).not.toBe(0);
      expect(applied.frame.error.code).toBe('PROFILE_INVALID');
      expect(readDesktopProfileSettings(f.profile)).toEqual(before);
      expect(f.hash()).toBe(bytes);
      const db = new DatabaseSync(f.file, { readOnly: true });
      try {
        expect(
          db
            .prepare("SELECT name FROM sqlite_master WHERE name='profile_settings_receipts_v1'")
            .get(),
        ).toBeUndefined();
      } finally {
        db.close();
      }
    },
  );
});

describe('integrated appearance and profile option boundaries', () => {
  async function invoke(args: string[], format: 'machine' | 'human') {
    if (format === 'machine') {
      const result = await machine(args);
      return { code: result.code, errorCode: result.frame.error?.code, output: result.frame };
    }
    expect(usesMachineContract(args)).toBe(false);
    const output: string[] = [],
      errors: string[] = [];
    const out = vi.spyOn(console, 'log').mockImplementation((value) => output.push(String(value)));
    const err = vi
      .spyOn(console, 'error')
      .mockImplementation((value) => errors.push(String(value)));
    try {
      const code = await runCli(args);
      return { code, errorCode: errors[0]?.split(':')[0], output: output.join('\n'), errors };
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  }
  it.each(['machine', 'human'] as const)(
    'integration refuses --scope output before an otherwise valid profile write in %s output',
    async (format) => {
      const f = fixture();
      const before = readDesktopProfileSettings(f.profile);
      const beforeHash = f.hash();
      const preview = await machine([
        'settings',
        'set',
        'timelineSnapping',
        'false',
        '--desktop-profile',
        f.profile,
        '--idempotency-key',
        'integration-scope-write',
      ]);
      expect(preview.code).toBe(0);
      const planPath = join(f.profile, 'integration-scope-plan.json');
      writeFileSync(planPath, JSON.stringify(preview.frame), { flag: 'wx' });
      const args = [
        ...(format === 'machine'
          ? [
              'settings',
              'set',
              'timelineSnapping',
              'false',
              '--expected-profile-revision',
              before.revision,
              '--idempotency-key',
              'integration-scope-write',
            ]
          : ['profile', 'apply', planPath]),
        '--desktop-profile',
        f.profile,
        '--scope',
        'output',
        '--apply',
      ];
      const result = await invoke(args, format);
      const after = readDesktopProfileSettings(f.profile);
      const afterHash = f.hash();
      const observation = {
        format,
        args,
        result,
        before,
        after,
        beforeHash,
        afterHash,
        databaseUnchanged: afterHash === beforeHash,
        snapshotUnchanged: JSON.stringify(after) === JSON.stringify(before),
      };
      writeFileSync(
        join(f.profile, 'integration-scope-observation.json'),
        JSON.stringify(observation, null, 2),
        { flag: 'wx' },
      );
      expect({
        code: result.code,
        errorCode: result.errorCode,
        databaseUnchanged: observation.databaseUnchanged,
        snapshotUnchanged: observation.snapshotUnchanged,
      }).toEqual({
        code: 2,
        errorCode: format === 'machine' ? 'USAGE' : 'PROFILE_SCOPE_REQUIRED',
        databaseUnchanged: true,
        snapshotUnchanged: true,
      });
    },
  );
  it.each(['machine', 'human'] as const)(
    'integration refuses newly merged appearance options across profile routes in %s output',
    async (format) => {
      const f = fixture();
      const before = readDesktopProfileSettings(f.profile);
      const beforeHash = f.hash();
      const preview = await machine([
        'settings',
        'set',
        'timelineSnapping',
        'false',
        '--desktop-profile',
        f.profile,
        '--idempotency-key',
        'retained-scope-plan',
      ]);
      expect(preview.code).toBe(0);
      const planPath = join(f.profile, 'retained-scope-plan.json');
      writeFileSync(planPath, JSON.stringify(preview.frame), { flag: 'wx' });
      const approval =
        format === 'machine'
          ? [
              '--apply',
              '--expected-profile-revision',
              before.revision,
              '--idempotency-key',
              'integration-option-refusal',
            ]
          : [];
      const addedOptions = [
        ['--params', '{"brightness":0.2}'],
        ['--param', 'brightness'],
        ['--param-value', '0.2'],
        ['--adjust', '{"exposure":0.2}'],
        ['--wheels', '{"gain":{"master":0.2}}'],
        ['--curves', '{"rgb":[]}'],
        ['--hsl', '[]'],
        ['--lut', '{"builtIn":"monochrome"}'],
        ['--scope', 'output'],
      ];
      const requests = addedOptions.flatMap((option) => [
        ['settings', 'show', ...option],
        format === 'machine'
          ? ['settings', 'set', 'timelineSnapping', 'false', ...approval, ...option]
          : ['profile', 'apply', planPath, '--apply', ...option],
      ]);
      requests.push(
        ['guide', 'show', '--scope', 'output'],
        ['guide', 'add', 'x', '23.5', '--frame-extent', '1920', ...approval, '--scope', 'output'],
        ['workspace', 'show', '--scope', 'output'],
        ['workspace', 'restore', 'enhance', ...approval, '--scope', 'output'],
        ['plugin', 'list', '--scope', 'output'],
        ['profile', 'apply', planPath, '--apply', '--scope', 'output'],
      );
      const observations = [];
      for (const request of requests) {
        const args = [...request, '--desktop-profile', f.profile];
        const result = await invoke(args, format);
        observations.push({
          args,
          result,
          databaseUnchanged: f.hash() === beforeHash,
          snapshotUnchanged:
            JSON.stringify(readDesktopProfileSettings(f.profile)) === JSON.stringify(before),
        });
      }
      writeFileSync(
        join(f.profile, 'integration-option-observations.json'),
        JSON.stringify({ format, before, beforeHash, observations }, null, 2),
        { flag: 'wx' },
      );
      expect(
        observations.map((item) => ({
          code: item.result.code,
          errorCode: item.result.errorCode,
          databaseUnchanged: item.databaseUnchanged,
          snapshotUnchanged: item.snapshotUnchanged,
        })),
      ).toEqual(
        requests.map(() => ({
          code: 2,
          errorCode: format === 'machine' ? 'USAGE' : 'PROFILE_SCOPE_REQUIRED',
          databaseUnchanged: true,
          snapshotUnchanged: true,
        })),
      );
    },
  );
  it.each(['machine', 'human'] as const)(
    'integration preserves valid --scope output appearance reads in %s output',
    async (format) => {
      const f = fixture();
      const projectId = 'appearance-scope-control';
      const database = join(f.profile, 'appearance-control.sqlite3');
      const store = new SqliteProjectHeadStore(database);
      try {
        const created = createEmptyEditorProject({
          projectId,
          title: 'Output scope control',
          now: '2026-11-28T00:00:00.000Z',
          width: 640,
          height: 360,
          fps: 30,
          durationUs: 5_000_000,
        });
        store.commit({
          projectId,
          expectedRevision: null,
          requestKey: 'appearance-scope-control',
          policyDigest: 'fixture',
          operationDigest: 'fixture',
          bundle: {
            timeline: created.timeline,
            visual: { ...created.visual, colorGrade: createIdentityColorGrade() },
            lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
          },
        });
        const before = store.readHead(projectId);
        const result = await invoke(
          [
            'edit',
            'appearance-keyframes',
            '--project',
            projectId,
            '--sqlite-path',
            database,
            '--scope',
            'output',
            '--property',
            'adjust.exposure',
          ],
          format,
        );
        expect(result.code).toBe(0);
        const value =
          typeof result.output === 'string' ? JSON.parse(result.output) : result.output.result;
        expect(value).toMatchObject({
          kind: 'appearance-keyframe-list',
          binding: { ownerKind: 'color-output', ownerId: 'output', timeDomain: 'output' },
          keyTimesUs: [],
        });
        expect(store.readHead(projectId)).toEqual(before);
      } finally {
        store.close();
      }
    },
  );
});
