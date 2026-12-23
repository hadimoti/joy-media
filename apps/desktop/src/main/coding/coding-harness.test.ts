import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthorizedWorkspaceRegistry,
  classifyCodingAction,
  loadCodingContextSnapshot,
  parseCodingModelDirective,
  resolvePathInsideWorkspace,
  runCodingHarnessTurn,
  validateAuthorizedWorkspaceRoot,
  WorkspaceCheckpointManager,
  WorkspaceToolExecutor,
} from './index.js';

const tempDirs: string[] = [];

function makeTempWorkspace(prefix = 'joy-coding-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows handle lag.
    }
  }
});

describe('coding workspace boundary & context', () => {
  it('refuses JOY install dir, .joyproj bundles, traversal, symlink escape, and sensitive credential files', () => {
    const installDir = makeTempWorkspace('joy-install-');
    const joyProjDir = makeTempWorkspace('joy-bundle-');
    const internalJoyProj = join(joyProjDir, 'Demo.joyproj');
    mkdirSync(internalJoyProj, { recursive: true });
    const repo = makeTempWorkspace('joy-repo-');
    const outside = makeTempWorkspace('joy-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'TOP_SECRET', 'utf8');
    writeFileSync(join(repo, '.env'), 'API_KEY=sk-live-secret', 'utf8');
    writeFileSync(join(repo, 'app.js'), 'export const x = 1;\n', 'utf8');

    expect(validateAuthorizedWorkspaceRoot(installDir, { forbiddenRoots: [installDir] }).ok).toBe(
      false,
    );
    expect(validateAuthorizedWorkspaceRoot(internalJoyProj).ok).toBe(false);
    expect(validateAuthorizedWorkspaceRoot('relative/path').ok).toBe(false);

    const valid = validateAuthorizedWorkspaceRoot(repo, { forbiddenRoots: [installDir] });
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;

    // Traversal & sensitive file refusals
    expect(resolvePathInsideWorkspace(valid.canonicalRoot, '../secret.txt').ok).toBe(false);
    expect(resolvePathInsideWorkspace(valid.canonicalRoot, '.env').ok).toBe(false);
    expect(resolvePathInsideWorkspace(valid.canonicalRoot, 'id_rsa').ok).toBe(false);
    expect(resolvePathInsideWorkspace(valid.canonicalRoot, 'app.js').ok).toBe(true);

    // Symlink escape refusal (skip gracefully only if OS denies symlink creation without admin)
    const linkPath = join(repo, 'escape-link.txt');
    let symlinkCreated = false;
    try {
      symlinkSync(join(outside, 'secret.txt'), linkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      expect(resolvePathInsideWorkspace(valid.canonicalRoot, 'escape-link.txt').ok).toBe(false);
    }

    // Registry persists per project scope and refuses forbidden roots
    const regStore = join(makeTempWorkspace('joy-reg-'), 'workspaces.json');
    const reg = new AuthorizedWorkspaceRegistry({
      storeFilePath: regStore,
      forbiddenRoots: [installDir],
    });
    expect(
      reg.setWorkspace({
        profileId: 'p1',
        catalogProjectId: 'c1',
        timelineProjectId: 't1',
        rootPath: installDir,
      }).ok,
    ).toBe(false);
    const saved = reg.setWorkspace({
      profileId: 'p1',
      catalogProjectId: 'c1',
      timelineProjectId: 't1',
      rootPath: repo,
    });
    expect(saved.ok).toBe(true);
    const reloaded = new AuthorizedWorkspaceRegistry({
      storeFilePath: regStore,
      forbiddenRoots: [installDir],
    });
    expect(reloaded.getWorkspace('p1', 'c1', 't1')?.rootPath).toBe(valid.canonicalRoot);
    expect(reloaded.getWorkspace('p1', 'c2', 't2')).toBeUndefined();
  });

  it('classifies coding actions safely so shell metacharacters & destructive commands are gated', () => {
    expect(classifyCodingAction({ kind: 'read_file', path: 'a.ts' }).risk).toBe('read-only');
    expect(
      classifyCodingAction({ kind: 'patch_file', path: 'a.ts', oldText: 'a', newText: 'b' }).risk,
    ).toBe('workspace-write');
    expect(
      classifyCodingAction({ kind: 'run_command', command: 'node', args: ['--test'] }).risk,
    ).toBe('safe-command');
    expect(classifyCodingAction({ kind: 'run_command', command: 'rm -rf /' }).destructive).toBe(
      true,
    );
    expect(
      classifyCodingAction({ kind: 'run_command', command: 'node --test && rm -rf .' }).destructive,
    ).toBe(true);
    expect(
      classifyCodingAction({ kind: 'run_command', command: 'git', args: ['reset', '--hard'] })
        .destructive,
    ).toBe(true);
  });
});

describe('coding harness end-to-end loop, checkpoints & selective restore', () => {
  it('reproduces a real failing node --test, patches the bug with stale-hash protection, reruns green, supports steering & conflict-checked restore', async () => {
    const repo = makeTempWorkspace('joy-tiny-repo-');
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(join(repo, 'test'), { recursive: true });
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify(
        { name: 'tiny-calc', type: 'module', scripts: { test: 'node --test' } },
        null,
        2,
      ),
      'utf8',
    );
    writeFileSync(join(repo, 'AGENTS.md'), 'Always run `node --test` after editing.\n', 'utf8');
    writeFileSync(
      join(repo, 'src', 'calc.js'),
      'export function addDiscount(price, pct) {\n  return price + (price * pct) / 100;\n}\n',
      'utf8',
    );
    writeFileSync(
      join(repo, 'test', 'calc.test.js'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { addDiscount } from '../src/calc.js';",
        '',
        "test('addDiscount subtracts percentage discount', () => {",
        '  assert.equal(addDiscount(100, 20), 80);',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const checkpoints = new WorkspaceCheckpointManager();
    const executor = new WorkspaceToolExecutor(checkpoints);
    const context = loadCodingContextSnapshot(repo);
    expect(context.agentsGuidance).toContain('node --test');
    expect(context.scripts['test']).toBe('node --test');

    // Verify stale hash refusal directly before running the full loop
    const readRes = await executor.execute(repo, { kind: 'read_file', path: 'src/calc.js' });
    expect(readRes.ok).toBe(true);
    const stalePatch = await executor.execute(repo, {
      kind: 'patch_file',
      path: 'src/calc.js',
      oldText: 'price + (price * pct)',
      newText: 'price - (price * pct)',
      expectedHash: '000000000000',
    });
    expect(stalePatch.ok).toBe(false);
    expect(stalePatch.code).toBe('STALE_FILE');

    // Drive the full Hermes-style loop: reproduce fail -> patch -> rerun pass -> final summary
    const observedApprovals: string[] = [];
    const seenSteerPrompts: string[] = [];
    let pendingSteers = ['Keep the fix minimal to one line.'];

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: context,
      userPrompt: 'Fix the failing discount bug in this repository and verify tests pass.',
      executor,
      consumeSteering: () => {
        const out = pendingSteers;
        pendingSteers = [];
        return out;
      },
      requestApproval: async (req) => {
        observedApprovals.push(`${req.kind}:${req.summary}`);
        return { approved: true };
      },
      runModelStep: async ({ step, promptText }) => {
        if (promptText.includes('Keep the fix minimal')) {
          seenSteerPrompts.push(`step-${step}`);
        }
        if (step === 1) {
          return {
            ok: true,
            text: JSON.stringify({
              joy_actions: [
                {
                  kind: 'update_tasks',
                  tasks: [
                    { title: 'Reproduce failing test', status: 'in_progress' },
                    { title: 'Patch discount calculation', status: 'pending' },
                    { title: 'Verify tests pass', status: 'pending' },
                  ],
                },
                { kind: 'list_files', path: '.' },
                { kind: 'read_file', path: 'src/calc.js' },
                { kind: 'run_command', command: 'node', args: ['--test'] },
              ],
            }),
          };
        }
        if (step === 2) {
          expect(promptText).toContain('Exit 1');
          return {
            ok: true,
            text: JSON.stringify({
              joy_actions: [
                {
                  kind: 'update_tasks',
                  tasks: [
                    { title: 'Reproduce failing test', status: 'done' },
                    { title: 'Patch discount calculation', status: 'in_progress' },
                    { title: 'Verify tests pass', status: 'pending' },
                  ],
                },
                {
                  kind: 'patch_file',
                  path: 'src/calc.js',
                  oldText: 'return price + (price * pct) / 100;',
                  newText: 'return price - (price * pct) / 100;',
                  expectedHash: readRes.fileHash,
                  summary: 'Subtract discount instead of adding it',
                },
                { kind: 'run_command', command: 'node', args: ['--test'] },
              ],
            }),
          };
        }
        expect(promptText).toContain('Exit 0');
        return {
          ok: true,
          text: 'Fixed `addDiscount` in `src/calc.js` (changed `+` to `-`) and verified `node --test` exits 0.',
        };
      },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.changedFiles).toEqual(['src/calc.js']);
    expect(outcome.checkpointIds).toHaveLength(1);
    expect(outcome.lastDiff).toContain('-  return price + (price * pct) / 100;');
    expect(outcome.lastDiff).toContain('+  return price - (price * pct) / 100;');
    expect(observedApprovals.length).toBe(3); // fail test, patch, pass test
    expect(seenSteerPrompts.length).toBeGreaterThan(0);

    // Verify selective checkpoint preview & restore!
    const chkId = outcome.checkpointIds[0]!;
    const preview = checkpoints.previewRestore(chkId);
    expect(preview?.hasConflicts).toBe(false);
    expect(preview?.files[0]?.relativePath).toBe('src/calc.js');

    // Simulate external user edit -> restore MUST refuse with CONFLICT!
    writeFileSync(
      join(repo, 'src', 'calc.js'),
      'export function addDiscount(price, pct) {\n  // manual edit\n  return price - (price * pct) / 100;\n}\n',
      'utf8',
    );
    const conflictRestore = checkpoints.restoreCheckpoint(chkId);
    expect(conflictRestore.ok).toBe(false);
    if (!conflictRestore.ok) {
      expect(conflictRestore.code).toBe('CONFLICT');
    }

    // Restore exact post-patch bytes -> clean selective restore succeeds!
    writeFileSync(
      join(repo, 'src', 'calc.js'),
      'export function addDiscount(price, pct) {\n  return price - (price * pct) / 100;\n}\n',
      'utf8',
    );
    const cleanRestore = checkpoints.restoreCheckpoint(chkId);
    expect(cleanRestore.ok).toBe(true);
    expect(readFileSync(join(repo, 'src', 'calc.js'), 'utf8')).toContain('price + (price * pct)');
  });

  it('bounds repeated identical failures and honors plan-only mode without mutating disk', async () => {
    const repo = makeTempWorkspace('joy-plan-test-');
    writeFileSync(join(repo, 'a.txt'), 'hello\n', 'utf8');
    const checkpoints = new WorkspaceCheckpointManager();
    const executor = new WorkspaceToolExecutor(checkpoints);
    const context = loadCodingContextSnapshot(repo);

    // Plan-only mode refuses patch_file without touching disk
    const planOutcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: context,
      userPrompt: 'Plan how to edit a.txt',
      executor,
      planOnly: true,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => {
        if (step === 1) {
          return {
            ok: true,
            text: JSON.stringify({
              joy_action: {
                kind: 'patch_file',
                path: 'a.txt',
                oldText: 'hello',
                newText: 'world',
              },
            }),
          };
        }
        return { ok: true, text: 'Plan only: would replace hello with world in a.txt.' };
      },
    });
    expect(planOutcome.ok).toBe(true);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('hello\n');

    // Repeated identical failure breaker stops loop cleanly
    const failOutcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: context,
      userPrompt: 'Patch missing text',
      executor,
      maxIdenticalFailures: 2,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async () => ({
        ok: true,
        text: JSON.stringify({
          joy_action: {
            kind: 'patch_file',
            path: 'a.txt',
            oldText: 'NON_EXISTENT_SNIPPET',
            newText: 'replaced',
          },
        }),
      }),
    });
    expect(failOutcome.ok).toBe(false);
    if (!failOutcome.ok) {
      expect(failOutcome.code).toBe('REPEATED_FAILURE_BUDGET');
    }
  });

  it('parses prose-prefixed bare JSON directives and multiple inline joy_action objects cleanly', () => {
    const proseWrapped =
      'I will start by setting up a task checklist and reproducing the failing test.\n\n' +
      '{"joy_action": {"kind": "update_tasks", "tasks": [{"title": "Reproduce test", "status": "in_progress"}]}}\n' +
      '{"joy_action": {"kind": "patch_file", "path": "src/a.js", "oldText": "function x() { return 1; }", "newText": "function x() { return 2; }"}}';
    const parsed = parseCodingModelDirective(proseWrapped);
    expect(parsed.type).toBe('actions');
    if (parsed.type === 'actions') {
      expect(parsed.actions).toHaveLength(2);
      expect(parsed.actions[0]?.kind).toBe('update_tasks');
      expect(parsed.actions[1]?.kind).toBe('patch_file');
    }

    const qwenNested =
      'Starting.\n<tool_call>\n{"joy_action": {"kind": "joy_actions", "actions": [{"kind": "update_tasks", "tasks": [{"title": "Run tests", "status": "in_progress"}]}, {"kind": "run_command", "command": "node", "args": ["--test"]}]}}\n</tool_call>';
    const parsedNested = parseCodingModelDirective(qwenNested);
    expect(parsedNested.type).toBe('actions');
    if (parsedNested.type === 'actions') {
      expect(parsedNested.actions).toHaveLength(2);
      expect(parsedNested.actions[0]?.kind).toBe('update_tasks');
      expect(parsedNested.actions[1]?.kind).toBe('run_command');
    }

    const qwenXml =
      'Starting.\n<tool_call>\n<function=update_tasks>\n<parameter name=tasks>\n[{"title":"Run tests","status":"in_progress"}]\n</parameter>\n</function>\n</tool_call>\n<tool_call>\n<function=run_command>\n<parameter name=command>node</parameter>\n<parameter name=args>["--test"]</parameter>\n</function>\n</tool_call>';
    const parsedXml = parseCodingModelDirective(qwenXml);
    expect(parsedXml.type).toBe('actions');
    if (parsedXml.type === 'actions') {
      expect(parsedXml.actions).toHaveLength(2);
      expect(parsedXml.actions[0]?.kind).toBe('update_tasks');
      expect(parsedXml.actions[1]?.kind).toBe('run_command');
    }

    const plainAnswer = parseCodingModelDirective(
      'All tests pass (`node --test` exited 0). Changed `+` to `-` in `src/pricing.js`.',
    );
    expect(plainAnswer.type).toBe('final');
  });

  it('preserves final failing diagnostic from 100KB+ command output all the way into model promptText', async () => {
    const repo = makeTempWorkspace('joy-big-diag-');
    writeFileSync(join(repo, 'app.js'), 'export const ok = false;\n', 'utf8');
    writeFileSync(
      join(repo, 'noisy-test.mjs'),
      [
        "import { ok } from './app.js';",
        "console.log('OPENING_BANNER_MARKER');",
        'for (let i = 0; i < 2000; i += 1) console.log(`noise line ${i} ${"x".repeat(45)}`);',
        'if (!ok) {',
        "  console.error('FINAL_FAILURE_DIAGNOSTIC_MARKER: expected ok=true');",
        '  process.exitCode = 1;',
        '} else {',
        "  console.log('FINAL_PASS_MARKER');",
        '}',
      ].join('\n'),
      'utf8',
    );

    const checkpoints = new WorkspaceCheckpointManager();
    const executor = new WorkspaceToolExecutor(checkpoints);
    const context = loadCodingContextSnapshot(repo);
    const seenPrompts: string[] = [];

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: context,
      userPrompt: 'Fix app.js using noisy-test.mjs.',
      executor,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step, promptText }) => {
        seenPrompts.push(promptText);
        if (step === 1) {
          return {
            ok: true,
            text: JSON.stringify({
              joy_actions: [{ kind: 'run_command', command: 'node', args: ['noisy-test.mjs'] }],
            }),
          };
        }
        if (step === 2) {
          expect(promptText).toContain('OPENING_BANNER_MARKER');
          expect(promptText).toContain('FINAL_FAILURE_DIAGNOSTIC_MARKER: expected ok=true');
          return {
            ok: true,
            text: JSON.stringify({
              joy_actions: [
                {
                  kind: 'patch_file',
                  path: 'app.js',
                  oldText: 'export const ok = false;',
                  newText: 'export const ok = true;',
                },
                { kind: 'run_command', command: 'node', args: ['noisy-test.mjs'] },
              ],
            }),
          };
        }
        expect(promptText).toContain('FINAL_PASS_MARKER');
        return { ok: true, text: 'Fixed app.js and verified noisy-test.mjs exited 0.' };
      },
    });

    expect(outcome.ok).toBe(true);
    expect(seenPrompts).toHaveLength(3);
  });
});
