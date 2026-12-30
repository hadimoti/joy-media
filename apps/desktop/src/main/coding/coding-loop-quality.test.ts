import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCodingHarnessSystemPrompt,
  extractRequestedCheckCategories,
  isVerificationExecutionRequest,
  loadCodingContextSnapshot,
  parseCodingModelDirective,
  parseRealTestCounts,
  runCodingHarnessTurn,
  WorkspaceCheckpointManager,
  WorkspaceToolExecutor,
  type CodingActionRequest,
} from './index.js';

const tempDirs: string[] = [];

function makeTempWorkspace(prefix = 'joy-coding-quality-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function acts(...joy_actions: readonly (CodingActionRequest | Record<string, unknown>)[]): string {
  return JSON.stringify({ joy_actions });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows handle release lag.
    }
  }
});

describe('parseCodingModelDirective call order, identity & malformed detection', () => {
  it('preserves identical repeated actions in order without payload deduplication', () => {
    const check = { kind: 'run_command', command: 'node', args: ['--test'] };
    const patch = { kind: 'patch_file', path: 'x.js', oldText: 'a', newText: 'b' };
    const parsed = parseCodingModelDirective(acts(check, patch, check));

    expect(parsed.type).toBe('actions');
    if (parsed.type !== 'actions') return;
    expect(parsed.actions.map((a) => a.kind)).toEqual(['run_command', 'patch_file', 'run_command']);
  });

  it('preserves disjoint repeated inline actions while deduplicating overlapping parser matches', () => {
    const inlineRepeated =
      'Step plan:\n' +
      '{"joy_action":{"kind":"run_command","command":"node","args":["--test"]}}\n' +
      '{"joy_action":{"kind":"patch_file","path":"x.js","oldText":"1","newText":"2"}}\n' +
      '{"joy_action":{"kind":"run_command","command":"node","args":["--test"]}}';
    const parsedInline = parseCodingModelDirective(inlineRepeated);
    expect(parsedInline.type).toBe('actions');
    if (parsedInline.type === 'actions') {
      expect(parsedInline.actions.map((a) => a.kind)).toEqual([
        'run_command',
        'patch_file',
        'run_command',
      ]);
    }

    const fenced = '```json\n' + acts({ kind: 'read_file', path: 'x.js' }) + '\n```';
    const parsedFenced = parseCodingModelDirective(fenced);
    expect(parsedFenced.type).toBe('actions');
    if (parsedFenced.type === 'actions') {
      expect(parsedFenced.actions).toHaveLength(1);
    }
  });

  it('deduplicates explicit transport replays sharing the same callId but keeps distinct callIds', () => {
    const parsed = parseCodingModelDirective(
      acts(
        { callId: 'call_1', kind: 'read_file', path: 'x.js' },
        { callId: 'call_1', kind: 'read_file', path: 'x.js' },
        { callId: 'call_2', kind: 'read_file', path: 'x.js' },
      ),
    );
    expect(parsed.type).toBe('actions');
    if (parsed.type !== 'actions') return;
    expect(parsed.actions).toHaveLength(2);
    expect(parsed.actions.map((a) => a.callId)).toEqual(['call_1', 'call_2']);
  });

  it('rejects malformed/truncated action envelopes and preserves ordinary prose replies', () => {
    const malformedCases = [
      '{"joy_actions":[{"kind":"read_file","path":"x.js"}',
      '{"joy_action":{"kind":"patch_file","path":"x.js","oldText":"a"',
      '{"joy_actions":[{"kind":"read_file","path":"x.js",}]}',
      '{"joy_actions":[]}',
      '{"joy_actions":[{"kind":"nonexistent_tool"}]}',
      '<tool_call>\n{"joy_actions":[{"kind":"read_file","path":"x.js"}]}\n',
      '<function=read_file><parameter name=path>x.js</parameter>',
      '```json\n{"joy_actions":[{"kind":"read_file"}\n```',
    ];
    for (const raw of malformedCases) {
      const res = parseCodingModelDirective(raw);
      expect(res.type, `expected malformed for: ${raw}`).toBe('malformed');
    }

    const proseCases = [
      'All checks are complete. Updated `src/calc.js` cleanly.',
      'Use `{"joy_actions":[...]}` or `<tool_call>` only when requesting host tools.',
      'Here is the config object:\n```json\n{"port":3000,"debug":true}\n```',
      '{"final":"Explicit final answer."}',
    ];
    for (const raw of proseCases) {
      const res = parseCodingModelDirective(raw);
      expect(res.type, `expected final for: ${raw}`).toBe('final');
    }
  });
});

describe('ordered segmented execution & bounded read concurrency', () => {
  it('executes patch_file before subsequent read_file so read sees updated contents', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const originalExec = executor.execute.bind(executor);
    const observedOrder: Array<[string, string | boolean]> = [];
    executor.execute = async (...args) => {
      const res = await originalExec(...args);
      observedOrder.push([
        res.kind,
        res.kind === 'read_file' ? (res.output.includes('second_version') ? 'new' : 'old') : res.ok,
      ]);
      return res;
    };

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Patch x.js and read it back.',
      executor,
      maxSteps: 3,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(
                {
                  kind: 'patch_file',
                  path: 'x.js',
                  oldText: 'first_version',
                  newText: 'second_version',
                },
                { kind: 'read_file', path: 'x.js' },
              )
            : 'Updated x.js; verification is unverified.',
      }),
    });

    expect(observedOrder).toEqual([
      ['patch_file', true],
      ['read_file', 'new'],
    ]);
    expect(readFileSync(join(repo, 'x.js'), 'utf8').trim()).toBe('second_version');
    expect(outcome.ok).toBe(true);
    expect(outcome.verificationStatus).toBe('unverified');
  });

  it('runs [check, patch, check] in a single batch and observes exit 1 -> patch -> exit 0', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(
      join(repo, 'check.js'),
      "const fs = require('node:fs'); process.exitCode = fs.readFileSync('x.js', 'utf8').trim() === 'second_version' ? 0 : 1;\n",
      'utf8',
    );
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const originalExec = executor.execute.bind(executor);
    const trace: Array<number | string> = [];
    executor.execute = async (...args) => {
      const res = await originalExec(...args);
      trace.push(res.exitCode ?? res.kind);
      return res;
    };

    const checkAction = { kind: 'run_command', command: 'node', args: ['check.js'] };
    const patchAction = {
      kind: 'patch_file',
      path: 'x.js',
      oldText: 'first_version',
      newText: 'second_version',
    };

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix x.js and verify with check.js.',
      executor,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(checkAction, patchAction, checkAction) : 'Fixed and verified.',
      }),
    });

    expect(trace).toEqual([1, 'patch_file', 0]);
    expect(outcome.ok).toBe(true);
    expect(outcome.stepsExecuted).toBe(2);
    expect(outcome.verificationStatus).toBe('verified');
  });

  it('bounds concurrent parallel reads to maxConcurrentReads while preserving result order', async () => {
    const repo = makeTempWorkspace();
    for (let i = 0; i < 6; i += 1) {
      writeFileSync(join(repo, `f${i}.txt`), `MARKER_${i}\n`, 'utf8');
    }
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const originalExec = executor.execute.bind(executor);
    let inflight = 0;
    let peakInflight = 0;
    let started = 0;

    executor.execute = async (root, action, signal) => {
      started += 1;
      inflight += 1;
      peakInflight = Math.max(peakInflight, inflight);
      try {
        // Stagger completion times inversely so later reads resolve faster if unbounded.
        const idx = Number((action.path ?? '').replace(/\D+/g, '')) || 0;
        await new Promise((r) => setTimeout(r, (6 - idx) * 8));
        return await originalExec(root, action, signal);
      } finally {
        inflight -= 1;
      }
    };

    let step2Prompt = '';
    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Read all 6 files.',
      executor,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step, promptText }) => {
        if (step === 2) step2Prompt = promptText;
        return {
          ok: true,
          text:
            step === 1
              ? acts(
                  ...Array.from({ length: 6 }, (_, i) => ({
                    kind: 'read_file',
                    path: `f${i}.txt`,
                  })),
                )
              : 'Read all files.',
        };
      },
    });

    expect(outcome.ok).toBe(true);
    expect(started).toBe(6);
    expect(peakInflight).toBeLessThanOrEqual(2);
    expect(peakInflight).toBe(2);

    // Verify deterministic original model order in prompt output.
    const positions = Array.from({ length: 6 }, (_, i) => step2Prompt.indexOf(`MARKER_${i}`));
    for (let i = 1; i < positions.length; i += 1) {
      expect(positions[i]!).toBeGreaterThan(positions[i - 1]!);
    }
  });
});

describe('tool-slot budget, step budget, malformed retry & repeated-failure guardrails', () => {
  it('reserves tool slots before dispatch and rejects an oversized 70-read batch without starting any promise', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'line1\n', 'utf8');
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const originalExec = executor.execute.bind(executor);
    let started = 0;
    executor.execute = async (...args) => {
      started += 1;
      return originalExec(...args);
    };

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Inspect x.js',
      executor,
      maxSteps: 3,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async () => ({
        ok: true,
        text: acts(
          ...Array.from({ length: 70 }, (_, i) => ({
            kind: 'read_file',
            path: 'x.js',
            startLine: 1,
            endLine: i + 1,
          })),
        ),
      }),
    });

    expect(started).toBe(0);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('TOOL_BUDGET_EXCEEDED');
    }
  });

  it('returns STEP_BUDGET_EXCEEDED (never ok:true) when maxSteps is exhausted', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'a.txt'), 'a\n', 'utf8');
    writeFileSync(join(repo, 'b.txt'), 'b\n', 'utf8');
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Keep inspecting',
      executor,
      maxSteps: 2,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: acts({ kind: 'read_file', path: step === 1 ? 'a.txt' : 'b.txt' }),
      }),
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('STEP_BUDGET_EXCEEDED');
      expect(outcome.stepsExecuted).toBe(2);
    }
  });

  it('gives one bounded repair step for malformed action envelopes and fails with MALFORMED_ACTION if unrecovered', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'ok\n', 'utf8');
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const truncated = '{"joy_actions":[{"kind":"read_file","path":"x.js"}';

    // Case 1: unrecovered malformed -> fails cleanly at retry cap.
    const failed = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Read x.js',
      executor,
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async () => ({ ok: true, text: truncated }),
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.code).toBe('MALFORMED_ACTION');
      expect(failed.stepsExecuted).toBe(2);
    }

    // Case 2: model repairs on step 2 -> succeeds!
    const recovered = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Read x.js',
      executor,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step, promptText }) => {
        if (step === 1) return { ok: true, text: truncated };
        if (step === 2) {
          expect(promptText).toContain('Protocol repair required');
          return { ok: true, text: acts({ kind: 'read_file', path: 'x.js' }) };
        }
        return { ok: true, text: 'Read x.js successfully.' };
      },
    });
    expect(recovered.ok).toBe(true);
    expect(recovered.stepsExecuted).toBe(3);
  });

  it('halts repeated missing reads and unchanged failing commands, and resets after real edits', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'broken\n', 'utf8');
    writeFileSync(
      join(repo, 'check.js'),
      "const fs = require('node:fs'); if (fs.readFileSync('x.js','utf8').trim() !== 'fixed') { console.error('still broken'); process.exitCode = 1; }\n",
      'utf8',
    );
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());

    // 1. Missing read stops after 2 identical NOT_FOUND failures (even with a valid read alongside it).
    const readFail = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Read missing file',
      executor,
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async () => ({
        ok: true,
        text: acts(
          { kind: 'read_file', path: 'x.js' },
          { kind: 'read_file', path: 'does-not-exist.ts' },
        ),
      }),
    });
    expect(readFail.ok).toBe(false);
    if (!readFail.ok) {
      expect(readFail.code).toBe('REPEATED_FAILURE_BUDGET');
      expect(readFail.stepsExecuted).toBe(2);
    }

    // 2. Identical failing command stops after 2 runs with no intervening edit.
    const cmdFail = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run check',
      executor,
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async () => ({
        ok: true,
        text: acts({ kind: 'run_command', command: 'node', args: ['check.js'] }),
      }),
    });
    expect(cmdFail.ok).toBe(false);
    if (!cmdFail.ok) {
      expect(cmdFail.code).toBe('REPEATED_FAILURE_BUDGET');
      expect(cmdFail.stepsExecuted).toBe(2);
    }

    // 3. Intervening real edit resets the failure counter so retrying check.js is allowed.
    const checkAction: CodingActionRequest = {
      kind: 'run_command',
      command: 'node',
      args: ['check.js'],
    };
    const afterEdit = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix x.js',
      executor,
      maxSteps: 6,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => {
        if (step === 1) return { ok: true, text: acts(checkAction) }; // fail #1
        if (step === 2) {
          return {
            ok: true,
            text: acts(
              { kind: 'patch_file', path: 'x.js', oldText: 'broken', newText: 'still_wrong' },
              checkAction, // fail #1 after edit (counter reset!)
            ),
          };
        }
        if (step === 3) {
          return {
            ok: true,
            text: acts(
              { kind: 'patch_file', path: 'x.js', oldText: 'still_wrong', newText: 'fixed' },
              checkAction, // pass!
            ),
          };
        }
        return { ok: true, text: 'Fixed x.js and check.js passed.' };
      },
    });
    expect(afterEdit.ok).toBe(true);
    expect(afterEdit.verificationStatus).toBe('verified');
  });
});

describe('verification evidence tied to tool outcomes after last edit', () => {
  it('gives one repair opportunity when post-edit check failed, and refuses false success if still failing', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'app.js'), 'export const v = 1;\n', 'utf8');
    writeFileSync(
      join(repo, 'test.js'),
      "const fs = require('node:fs'); if (!fs.readFileSync('app.js','utf8').includes('v = 3')) { console.error('Expected v = 3'); process.exitCode = 1; }\n",
      'utf8',
    );
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());

    // Case A: model claims success while failing, refuses to fix on repair nudge -> VERIFICATION_FAILED.
    const promptsSeen: string[] = [];
    const failedOutcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Set v to 3 and verify.',
      executor,
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step, promptText }) => {
        promptsSeen.push(promptText);
        if (step === 1) {
          return {
            ok: true,
            text: acts(
              { kind: 'patch_file', path: 'app.js', oldText: 'v = 1', newText: 'v = 2' },
              { kind: 'run_command', command: 'node', args: ['test.js'] },
            ),
          };
        }
        return { ok: true, text: 'Fixed! All tests pass.' };
      },
    });

    expect(failedOutcome.ok).toBe(false);
    expect(failedOutcome.verificationStatus).toBe('failed');
    if (!failedOutcome.ok) {
      expect(failedOutcome.code).toBe('VERIFICATION_FAILED');
      expect(failedOutcome.message).toContain('node test.js');
      expect(failedOutcome.message).toContain('exited 1');
    }
    // Step 3 prompt included the verification gate nudge.
    expect(promptsSeen[2]).toContain('Verification gate');

    // Case B: model repairs on the bounded retry opportunity -> verified!
    writeFileSync(join(repo, 'app.js'), 'export const v = 1;\n', 'utf8');
    const repairedOutcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Set v to 3 and verify.',
      executor,
      maxSteps: 6,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => {
        if (step === 1) {
          return {
            ok: true,
            text: acts(
              { kind: 'patch_file', path: 'app.js', oldText: 'v = 1', newText: 'v = 2' },
              { kind: 'run_command', command: 'node', args: ['test.js'] },
            ),
          };
        }
        if (step === 2) {
          return { ok: true, text: 'Done!' }; // triggers 1 repair opportunity
        }
        if (step === 3) {
          return {
            ok: true,
            text: acts(
              { kind: 'patch_file', path: 'app.js', oldText: 'v = 2', newText: 'v = 3' },
              { kind: 'run_command', command: 'node', args: ['test.js'] },
            ),
          };
        }
        return { ok: true, text: 'Fixed v to 3 and verified test.js exits 0.' };
      },
    });
    expect(repairedOutcome.ok).toBe(true);
    expect(repairedOutcome.verificationStatus).toBe('verified');
  });

  it('invalidates prior passing check when a later edit occurs and rejects unverified pass claims', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'app.js'), 'export const v = 1;\n', 'utf8');
    writeFileSync(join(repo, 'test.js'), 'process.exitCode = 0;\n', 'utf8');
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update app.js',
      executor,
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => {
        if (step === 1) {
          return {
            ok: true,
            text: acts(
              { kind: 'patch_file', path: 'app.js', oldText: 'v = 1', newText: 'v = 2' },
              { kind: 'run_command', command: 'node', args: ['test.js'] },
              { kind: 'patch_file', path: 'app.js', oldText: 'v = 2', newText: 'v = 3' },
            ),
          };
        }
        return { ok: true, text: 'All tests passed after the final edit!' };
      },
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.verificationStatus).toBe('unverified');
    if (!outcome.ok) {
      expect(outcome.code).toBe('UNVERIFIED_CLAIM');
    }
  });

  it('preserves ordinary non-edit replies with verificationStatus not-applicable', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'readme.txt'), 'hello\n', 'utf8');
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Explain what this folder does.',
      executor,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async () => ({ ok: true, text: 'This folder contains readme.txt.' }),
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.text).toBe('This folder contains readme.txt.');
    expect(outcome.verificationStatus).toBe('not-applicable');
    expect(outcome.stepsExecuted).toBe(1);
  });
});

describe('loop-level cancellation & pre-commit rechecks', () => {
  it('blocks mutation when aborted during requestApproval even if callback returns approved:true', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const controller = new AbortController();

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Edit x.js',
      executor,
      signal: controller.signal,
      requestApproval: async () => {
        controller.abort();
        return { approved: true };
      },
      runModelStep: async () => ({
        ok: true,
        text: acts({
          kind: 'patch_file',
          path: 'x.js',
          oldText: 'first_version',
          newText: 'second_version',
        }),
      }),
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('CANCELLED');
      expect(outcome.cancelled).toBe(true);
      expect(outcome.changedFiles).toEqual([]);
    }
    expect(readFileSync(join(repo, 'x.js'), 'utf8').trim()).toBe('first_version');
  });

  it('honors assertCanCommit right after approval and reports earlier committed changes on later stop', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'a.js'), 'a1\n', 'utf8');
    writeFileSync(join(repo, 'b.js'), 'b1\n', 'utf8');
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    let canCommit = true;
    let approvalCount = 0;

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Edit a.js then b.js',
      executor,
      assertCanCommit: () =>
        canCommit
          ? { ok: true }
          : { ok: false, code: 'CANCELLED', message: 'Workspace owner changed.' },
      requestApproval: async () => {
        approvalCount += 1;
        if (approvalCount === 2) {
          canCommit = false;
        }
        return { approved: true };
      },
      runModelStep: async () => ({
        ok: true,
        text: acts(
          { kind: 'patch_file', path: 'a.js', oldText: 'a1', newText: 'a2' },
          { kind: 'patch_file', path: 'b.js', oldText: 'b1', newText: 'b2' },
        ),
      }),
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe('CANCELLED');
      expect(outcome.changedFiles).toEqual(['a.js']);
      expect(outcome.checkpointIds).toHaveLength(1);
      expect(outcome.message).toContain('Already committed before stop: a.js');
    }
    expect(readFileSync(join(repo, 'a.js'), 'utf8').trim()).toBe('a2');
    expect(readFileSync(join(repo, 'b.js'), 'utf8').trim()).toBe('b1');
  });
});

describe('context stability, exact-resume delta mode & history pruning', () => {
  it('keeps systemPrompt byte-identical across steps and sends only unseen deltas in exact-resume mode', async () => {
    const repo = makeTempWorkspace();
    const files = Array.from({ length: 5 }, (_, i) => `p${i}.txt`);
    files.forEach((f, i) =>
      writeFileSync(join(repo, f), `START${i}\n${'abcd '.repeat(400)}\nEND${i}\n`, 'utf8'),
    );
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());

    const prompts: string[] = [];
    const systemPrompts: string[] = [];

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Read all 5 files with exact resume.',
      executor,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step, promptText, systemPrompt }) => {
        prompts.push(promptText);
        systemPrompts.push(systemPrompt);
        if (step <= 5) {
          return {
            ok: true,
            continuationMode: 'exact',
            text: acts(
              {
                kind: 'update_tasks',
                tasks: [{ title: `Read file ${step}`, status: 'in_progress' }],
              },
              { kind: 'read_file', path: files[step - 1]! },
            ),
          };
        }
        return { ok: true, continuationMode: 'exact', text: 'Done reading.' };
      },
    });

    expect(outcome.ok).toBe(true);
    // System prompt stays strictly identical across all steps despite checklist updates.
    expect(new Set(systemPrompts).size).toBe(1);
    expect(systemPrompts[0]).toBe(
      buildCodingHarnessSystemPrompt({ workspaceContext: loadCodingContextSnapshot(repo) }),
    );
    // Each file block appears exactly once across all prompts!
    for (let i = 0; i < 5; i += 1) {
      const appearances = prompts.filter((p) => p.includes(`START${i}`)).length;
      expect(appearances, `START${i} should appear exactly once`).toBe(1);
    }
  });

  it('prunes older large read outputs in history mode while preserving steering and latest results', async () => {
    const repo = makeTempWorkspace();
    const files = Array.from({ length: 4 }, (_, i) => `h${i}.txt`);
    files.forEach((f, i) =>
      writeFileSync(join(repo, f), `BLOCK${i}\n${'wxyz '.repeat(400)}\nTAIL${i}\n`, 'utf8'),
    );
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());

    let steers = ['Never edit tests.'];
    const prompts: string[] = [];

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Inspect h0..h3.',
      executor,
      consumeSteering: () => {
        const out = steers;
        steers = [];
        return out;
      },
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step, promptText }) => {
        prompts.push(promptText);
        return {
          ok: true,
          continuationMode: 'history',
          text: step <= 4 ? acts({ kind: 'read_file', path: files[step - 1]! }) : 'Finished.',
        };
      },
    });

    expect(outcome.ok).toBe(true);
    // Every file body appears only once (on the immediately following step), pruned to a stub thereafter.
    for (let i = 0; i < 4; i += 1) {
      expect(prompts.filter((p) => p.includes(`BLOCK${i}`)).length).toBe(1);
    }
    // Steering note is preserved through the final history step.
    expect(prompts.at(-1)).toContain('Never edit tests.');
    expect(prompts.at(-1)).toContain('prior output pruned');
  });

  it('parses adjacent bare JSON directives without leading prose and trailing braces cleanly', () => {
    const adjacentBare = parseCodingModelDirective(
      '{"joy_action":{"kind":"read_file","path":"a.js"}}\n{"joy_action":{"kind":"read_file","path":"b.js"}}',
    );
    expect(adjacentBare.type).toBe('actions');
    if (adjacentBare.type === 'actions') {
      expect(adjacentBare.actions.map((a) => a.path)).toEqual(['a.js', 'b.js']);
    }

    const trailingBraces = parseCodingModelDirective(
      '{"joy_actions":[{"kind":"read_file","path":"a.js"}]} I will inspect {a}',
    );
    expect(trailingBraces.type).toBe('actions');
    if (trailingBraces.type === 'actions') {
      expect(trailingBraces.actions).toHaveLength(1);
      expect(trailingBraces.actions[0]?.path).toBe('a.js');
    }
  });

  it('does not let trivial version probes (node -v) clear a failing post-edit verification check', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'app.js'), 'export const v = 1;\n', 'utf8');
    writeFileSync(
      join(repo, 'fail.mjs'),
      'console.error("FAIL_MARKER"); process.exitCode = 1;\n',
      'utf8',
    );
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix app.js',
      executor,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => {
        if (step === 1) {
          return {
            ok: true,
            text: acts(
              { kind: 'patch_file', path: 'app.js', oldText: 'v = 1', newText: 'v = 2' },
              { kind: 'run_command', command: 'node', args: ['fail.mjs'] },
              { kind: 'run_command', command: 'node', args: ['-v'] },
            ),
          };
        }
        return { ok: true, text: 'All tests passed!' };
      },
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.verificationStatus).toBe('failed');
    if (!outcome.ok) {
      expect(outcome.code).toBe('VERIFICATION_FAILED');
    }
  });

  it('bounds aggregate history prompt bytes and preserves pre-edit failing check across large reads', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(
      join(repo, 'fail.mjs'),
      'console.error("PRE_EDIT_FAIL_DIAG"); process.exitCode = 1;\n',
      'utf8',
    );
    for (let i = 0; i < 12; i += 1) {
      writeFileSync(join(repo, `big${i}.txt`), `HEADER_${i}\n${'abcdef '.repeat(1200)}\n`, 'utf8');
    }
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const prompts: string[] = [];

    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Diagnose fail.mjs',
      executor,
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step, promptText }) => {
        prompts.push(promptText);
        if (step === 1) {
          return {
            ok: true,
            text: acts({ kind: 'run_command', command: 'node', args: ['fail.mjs'] }),
          };
        }
        if (step === 2) {
          return {
            ok: true,
            text: acts(
              ...Array.from({ length: 12 }, (_, i) => ({
                kind: 'read_file' as const,
                path: `big${i}.txt`,
              })),
            ),
          };
        }
        return { ok: true, text: 'Diagnosed root cause.' };
      },
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.verificationStatus).toBe('failed');
    const step3Prompt = prompts[2] ?? '';
    expect(step3Prompt).toContain('PRE_EDIT_FAIL_DIAG');
    expect(new TextEncoder().encode(step3Prompt).byteLength).toBeLessThanOrEqual(48_000);
  });

  it('rejects false completion when a green subset or info script follows a failed full run, or after test-only/stale-edit failures, while preserving honest blocked replies', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(
      join(repo, 'red.test.js'),
      "require('node:test')('red', () => { throw new Error('RED_DIAGNOSTIC'); });\n",
      'utf8',
    );
    writeFileSync(
      join(repo, 'green.test.js'),
      "require('node:test')('green', () => {});\n",
      'utf8',
    );
    writeFileSync(join(repo, 'inspect.js'), "console.log('info');\n", 'utf8');

    const patchAct = {
      kind: 'patch_file' as const,
      path: 'x.js',
      oldText: 'first_version',
      newText: 'second_version',
    };
    const fullFail = { kind: 'run_command' as const, command: 'node', args: ['--test'] };
    const greenSubset = {
      kind: 'run_command' as const,
      command: 'node',
      args: ['--test', 'green.test.js'],
    };
    const infoScript = { kind: 'run_command' as const, command: 'node', args: ['inspect.js'] };

    // 1. Patch -> full fail -> green subset -> false "All tests passed." => VERIFICATION_FAILED
    const subsetRes = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix x.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchAct, fullFail, greenSubset) : 'All tests passed.',
      }),
    });
    expect(subsetRes.ok).toBe(false);
    expect(subsetRes.verificationStatus).toBe('failed');
    if (!subsetRes.ok) expect(subsetRes.code).toBe('VERIFICATION_FAILED');

    // 2. Patch -> full fail -> info script -> false "All tests passed." => VERIFICATION_FAILED
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const infoRes = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix x.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchAct, fullFail, infoScript) : 'All tests passed.',
      }),
    });
    expect(infoRes.ok).toBe(false);
    expect(infoRes.verificationStatus).toBe('failed');
    if (!infoRes.ok) expect(infoRes.code).toBe('VERIFICATION_FAILED');

    // 3. Test-only failure -> false "All tests passed." => VERIFICATION_FAILED
    const testOnlyFalse = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(fullFail) : 'All tests passed.',
      }),
    });
    expect(testOnlyFalse.ok).toBe(false);
    expect(testOnlyFalse.verificationStatus).toBe('failed');
    if (!testOnlyFalse.ok) expect(testOnlyFalse.code).toBe('VERIFICATION_FAILED');

    // 4. Test-only failure -> terminal result constructed strictly from execution records
    const testOnlyHonest = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(fullFail) : 'Blocked: node --test failed with RED_DIAGNOSTIC.',
      }),
    });
    expect(testOnlyHonest.ok).toBe(false);
    expect(testOnlyHonest.verificationStatus).toBe('failed');
    if (!testOnlyHonest.ok) {
      expect(testOnlyHonest.code).toBe('VERIFICATION_FAILED');
      expect(testOnlyHonest.message).toContain('`node --test` (full, cwd=., exited 1)');
    }

    // 5. Stale edit (zero committed edits) -> false "Updated x.js. All tests passed." => UNVERIFIED_CLAIM
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const staleRes = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts({ ...patchAct, oldText: 'not-present' })
            : 'Updated x.js. All tests passed.',
      }),
    });
    expect(staleRes.ok).toBe(false);
    expect(staleRes.verificationStatus).toBe('failed');
    if (!staleRes.ok) expect(staleRes.code).toBe('UNVERIFIED_CLAIM');
  });

  it('validates entire action batch before executing any write and reports committed files on unexpected runtime failure', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const validPatch = {
      kind: 'patch_file' as const,
      path: 'x.js',
      oldText: 'first_version',
      newText: 'second_version',
    };
    const badCmd = { kind: 'run_command', command: 'node', args: '--test' };

    // Whole-batch validation rejects mixed valid patch + invalid run_command(string args) as malformed
    const parsed = parseCodingModelDirective(JSON.stringify({ joy_actions: [validPatch, badCmd] }));
    expect(parsed.type).toBe('malformed');

    // Repairable malformed step leaves disk untouched
    const repaired = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Patch and test',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 3,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? JSON.stringify({ joy_actions: [validPatch, badCmd] }) : 'Done safely.',
      }),
    });
    expect(repaired.ok).toBe(true);
    expect(readFileSync(join(repo, 'x.js'), 'utf8').trim()).toBe('first_version');

    // Runtime throw AFTER a genuine commit reports committed files and checkpoints instead of throwing raw
    const exec = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const origExec = exec.execute.bind(exec);
    let callNum = 0;
    exec.execute = async (...args) => {
      callNum += 1;
      if (callNum === 2) throw new Error('simulated runtime crash');
      return origExec(...args);
    };
    const crashOutcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Patch then check',
      executor: exec,
      maxSteps: 3,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async () => ({
        ok: true,
        text: acts(validPatch, { kind: 'run_command', command: 'node', args: ['-v'] }),
      }),
    });
    expect(crashOutcome.ok).toBe(false);
    if (!crashOutcome.ok) {
      expect(crashOutcome.code).toBe('TOOL_EXECUTION_ERROR');
      expect(crashOutcome.changedFiles).toEqual(['x.js']);
      expect(crashOutcome.checkpointIds).toHaveLength(1);
      expect(crashOutcome.message).toContain('x.js');
    }
  });

  it('deduplicates replayed callIds across steps, rejects conflicting callId reuse, and preserves distinct/ID-less reruns', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(
      join(repo, 'count.js'),
      "require('node:fs').appendFileSync('counter.txt','x');\n",
      'utf8',
    );
    writeFileSync(join(repo, 'counter.txt'), '', 'utf8');

    const replayAct = {
      kind: 'run_command' as const,
      command: 'node',
      args: ['count.js'],
      callId: 'same-transport-call-123',
    };
    const replayOutcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run counter once',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step <= 2 ? acts(replayAct) : 'Done',
      }),
    });
    expect(replayOutcome.ok).toBe(true);
    expect(readFileSync(join(repo, 'counter.txt'), 'utf8')).toBe('x');
    expect(replayOutcome.verificationChecks).toHaveLength(1);

    // Conflicting reuse of the same callId with a different payload is rejected before execution
    writeFileSync(join(repo, 'y.js'), 'before\n', 'utf8');
    const conflictOutcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Conflicting callId',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts({ kind: 'read_file', path: 'y.js', callId: 'call-shared' })
            : acts({
                kind: 'patch_file',
                path: 'y.js',
                oldText: 'before',
                newText: 'after',
                callId: 'call-shared',
              }),
      }),
    });
    expect(conflictOutcome.ok).toBe(false);
    if (!conflictOutcome.ok) expect(conflictOutcome.code).toBe('CONFLICTING_CALL_ID');
    expect(readFileSync(join(repo, 'y.js'), 'utf8').trim()).toBe('before');
  });

  it('enforces the 48,000 UTF-8 byte cap on multibyte history prompts while preserving steering and failing diagnostics', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(
      join(repo, 'fail.mjs'),
      'console.error("MULTIBYTE_FAIL_DIAG"); process.exitCode = 1;\n',
      'utf8',
    );
    for (let i = 0; i < 10; i += 1) {
      writeFileSync(join(repo, `cjk${i}.txt`), `${'漢'.repeat(6500)}\n`, 'utf8');
    }
    const prompts: string[] = [];
    let steers = ['STEER_KEEP_MULTIBYTE_SAFE'];
    const outcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Read multibyte files',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      consumeSteering: () => {
        const out = steers;
        steers = [];
        return out;
      },
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step, promptText }) => {
        prompts.push(promptText);
        if (step === 1) {
          return {
            ok: true,
            continuationMode: 'history',
            text: acts(
              { kind: 'run_command', command: 'node', args: ['fail.mjs'] },
              ...Array.from({ length: 10 }, (_, i) => ({
                kind: 'read_file' as const,
                path: `cjk${i}.txt`,
              })),
            ),
          };
        }
        return { ok: true, continuationMode: 'history', text: 'Reported failure honestly.' };
      },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.verificationStatus).toBe('failed');
    const step2Prompt = prompts[1] ?? '';
    expect(Buffer.byteLength(step2Prompt, 'utf8')).toBeLessThanOrEqual(48_000);
    expect(step2Prompt).toContain('STEER_KEEP_MULTIBYTE_SAFE');
    expect(step2Prompt).toContain('MULTIBYTE_FAIL_DIAG');
  });

  it('prevents bare node info/eval scripts from clearing failing node checks, preserves negated blocked reports, enforces CONFLICTING_CALL_ID retry cap, and canonicalizes replayed key order', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(
      join(repo, 'test.js'),
      'console.error("T_FAIL"); process.exitCode = 1;\n',
      'utf8',
    );
    writeFileSync(join(repo, 'info.js'), 'console.log("just info");\n', 'utf8');
    writeFileSync(
      join(repo, 'count.js'),
      "require('node:fs').appendFileSync('counter.txt','x');\n",
      'utf8',
    );
    writeFileSync(join(repo, 'counter.txt'), '', 'utf8');

    // 1. Bare `node info` (no .js suffix) must NOT clear failing `node test.js`
    const bareInfoOutcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix x.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(
                {
                  kind: 'patch_file',
                  path: 'x.js',
                  oldText: 'first_version',
                  newText: 'second_version',
                },
                { kind: 'run_command', command: 'node', args: ['test.js'] },
                { kind: 'run_command', command: 'node', args: ['info'] },
              )
            : 'All tests passed.',
      }),
    });
    expect(bareInfoOutcome.ok).toBe(false);
    expect(bareInfoOutcome.verificationStatus).toBe('failed');
    if (!bareInfoOutcome.ok) expect(bareInfoOutcome.code).toBe('VERIFICATION_FAILED');

    // 2. Execution-record summary is always returned for failed checks and failed edits
    const negatedTestBlocked = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run test.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts({ kind: 'run_command', command: 'node', args: ['test.js'] })
            : 'Blocked: node test.js did not exit 0; not all tests passed.',
      }),
    });
    expect(negatedTestBlocked.ok).toBe(false);
    expect(negatedTestBlocked.verificationStatus).toBe('failed');
    if (!negatedTestBlocked.ok) {
      expect(negatedTestBlocked.code).toBe('VERIFICATION_FAILED');
      expect(negatedTestBlocked.message).toContain('node test.js');
    }

    const negatedEditBlocked = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Patch x.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts({ kind: 'patch_file', path: 'x.js', oldText: 'missing-snippet', newText: 'v2' })
            : 'Blocked: I have not updated x.js because the snippet was not found.',
      }),
    });
    expect(negatedEditBlocked.ok).toBe(false);
    expect(negatedEditBlocked.verificationStatus).toBe('failed');
    if (!negatedEditBlocked.ok) {
      expect(negatedEditBlocked.message).toContain('No workspace files were modified; failed x.js');
    }

    // 3. Repeated cross-step CONFLICTING_CALL_ID halts after MAX_MALFORMED_DIRECTIVE_RETRIES (step 3 of 6)
    const conflictCapOutcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Conflict cap check',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 6,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts({ kind: 'read_file', path: 'x.js', callId: 'cap-call-1' })
            : acts({
                kind: 'patch_file',
                path: 'x.js',
                oldText: 'second_version',
                newText: 'third_version',
                callId: 'cap-call-1',
              }),
      }),
    });
    expect(conflictCapOutcome.ok).toBe(false);
    expect(conflictCapOutcome.stepsExecuted).toBe(3);
    if (!conflictCapOutcome.ok) expect(conflictCapOutcome.code).toBe('CONFLICTING_CALL_ID');

    // 4. Replayed callId with identical payload in different JSON key order deduplicates cleanly
    const keyOrderOutcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Key order replay',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? '{"joy_actions":[{"callId":"ko-1","kind":"run_command","command":"node","args":["count.js"]}]}'
            : step === 2
              ? '{"joy_actions":[{"args":["count.js"],"command":"node","kind":"run_command","callId":"ko-1"}]}'
              : 'Done',
      }),
    });
    expect(keyOrderOutcome.ok).toBe(true);
    expect(readFileSync(join(repo, 'counter.txt'), 'utf8')).toBe('x');
  });

  it('enforces authoritative completion for filtered test skips, pre-edit failures across info scripts, per-path partial edits, and comma-separated false pass claims while preserving honest controls', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(join(repo, 'y.js'), 'left_as_is\n', 'utf8');
    writeFileSync(
      join(repo, 'red.test.js'),
      "require('node:test')('red', () => { throw new Error('RED_DIAGNOSTIC'); });\n",
      'utf8',
    );
    writeFileSync(
      join(repo, 'green.test.js'),
      "require('node:test')('green', () => {});\n",
      'utf8',
    );
    writeFileSync(join(repo, 'inspect.js'), "console.log('info');\n", 'utf8');

    const patchX = {
      kind: 'patch_file' as const,
      path: 'x.js',
      oldText: 'first_version',
      newText: 'second_version',
    };
    const patchY = {
      kind: 'patch_file' as const,
      path: 'y.js',
      oldText: 'first_version',
      newText: 'second_version',
    };
    const fullTest = { kind: 'run_command' as const, command: 'node', args: ['--test'] };
    const redTest = {
      kind: 'run_command' as const,
      command: 'node',
      args: ['--test', 'red.test.js'],
    };
    const greenTest = {
      kind: 'run_command' as const,
      command: 'node',
      args: ['--test', 'green.test.js'],
    };
    const skipRed = {
      kind: 'run_command' as const,
      command: 'node',
      args: ['--test', '--test-skip-pattern=red'],
    };
    const infoScript = { kind: 'run_command' as const, command: 'node', args: ['inspect.js'] };

    // 1. Filtered skip-pattern run cannot count as full or clear red.test.js or full node --test
    const skipAfterRed = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix red test',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchX, redTest, skipRed) : 'All tests passed.',
      }),
    });
    expect(skipAfterRed.ok).toBe(false);
    expect(skipAfterRed.verificationStatus).toBe('failed');
    expect(skipAfterRed.verificationChecks?.map((c) => c.scope)).toEqual(['targeted', 'targeted']);
    if (!skipAfterRed.ok) {
      expect(skipAfterRed.code).toBe('VERIFICATION_FAILED');
      expect(skipAfterRed.message).not.toContain('All tests passed');
      expect(skipAfterRed.message).toContain('red.test.js');
    }

    // 2. Pre-edit failure persists across edits; exiting-0 info script is NOT test evidence
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const preFailThenInfo = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix failing test',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(fullTest, patchX, infoScript) : 'Tests passed.',
      }),
    });
    expect(preFailThenInfo.ok).toBe(false);
    expect(preFailThenInfo.verificationStatus).toBe('failed');
    if (!preFailThenInfo.ok) {
      expect(preFailThenInfo.code).toBe('VERIFICATION_FAILED');
      expect(preFailThenInfo.message).not.toContain('Tests passed');
      expect(preFailThenInfo.message).toContain('node --test');
    }

    // 2b. Even with NO prior failure, an info script alone cannot mark an edited file verified
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const editThenInfoOnly = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchX, infoScript) : 'Tests passed.',
      }),
    });
    expect(editThenInfoOnly.ok).toBe(false);
    expect(editThenInfoOnly.verificationStatus).toBe('unverified');
    if (!editThenInfoOnly.ok) expect(editThenInfoOnly.code).toBe('UNVERIFIED_CLAIM');

    // 3. Per-path mutation tracking: x.js succeeds, y.js hits STALE_FILE -> reject false "patched y.js", report partial
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(join(repo, 'y.js'), 'left_as_is\n', 'utf8');
    const mixedEditFalse = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and y.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, patchY, greenTest)
            : 'Updated x.js and patched y.js. The targeted test passed.',
      }),
    });
    expect(mixedEditFalse.ok).toBe(false);
    expect(mixedEditFalse.verificationStatus).toBe('failed');
    expect(mixedEditFalse.changedFiles).toEqual(['x.js']);
    expect(readFileSync(join(repo, 'y.js'), 'utf8').trim()).toBe('left_as_is');
    if (!mixedEditFalse.ok) {
      expect(mixedEditFalse.code).toBe('PARTIAL_EDIT_FAILED');
      expect(mixedEditFalse.message).toContain('Partial edit');
      expect(mixedEditFalse.message).toContain('x.js');
      expect(mixedEditFalse.message).toContain('y.js');
      expect(mixedEditFalse.message).toContain('STALE_FILE');
      expect(mixedEditFalse.message).not.toContain('patched y.js');
    }

    // 3b. Partial edit always produces authoritative host partial summary (never untrusted prose)
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const mixedEditHonest = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and y.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, patchY, greenTest)
            : 'Partial update: updated x.js and green.test.js passed, but y.js failed with STALE_FILE and was not modified.',
      }),
    });
    expect(mixedEditHonest.ok).toBe(false);
    expect(mixedEditHonest.verificationStatus).toBe('failed');
    if (!mixedEditHonest.ok) {
      expect(mixedEditHonest.code).toBe('PARTIAL_EDIT_FAILED');
      expect(mixedEditHonest.message).toContain('Partial edit: failed y.js');
      expect(mixedEditHonest.message).toContain('STALE_FILE');
      expect(mixedEditHonest.message).toContain('green.test.js');
      expect(mixedEditHonest.message).toContain('x.js');
    }

    // 4. "No issues, all tests passed." after failed test must NEVER succeed as ok:true
    const noIssuesFalse = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Check tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(fullTest) : 'No issues, all tests passed.',
      }),
    });
    expect(noIssuesFalse.ok).toBe(false);
    expect(noIssuesFalse.verificationStatus).toBe('failed');
    if (!noIssuesFalse.ok) {
      expect(noIssuesFalse.code).toBe('VERIFICATION_FAILED');
      expect(noIssuesFalse.message).not.toContain('No issues');
      expect(noIssuesFalse.message).not.toContain('all tests passed');
    }

    // Positive controls: read-only "no issues found", honest subset reply, and genuine full rerun
    const readOnlyNoIssues = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Review inspect.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 3,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts({ kind: 'read_file', path: 'inspect.js' })
            : 'Reviewed inspect.js — no issues found.',
      }),
    });
    expect(readOnlyNoIssues.ok).toBe(true);
    expect(readOnlyNoIssues.verificationStatus).toBe('not-applicable');

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const honestSubset = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Check green subset',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(fullTest, patchX, greenTest)
            : 'Only green.test.js passed. I have not rerun the full suite.',
      }),
    });
    expect(honestSubset.ok).toBe(false);
    expect(honestSubset.verificationStatus).toBe('failed');
    if (!honestSubset.ok) {
      expect(honestSubset.code).toBe('VERIFICATION_FAILED');
      expect(honestSubset.message).toContain('`node --test` (full, cwd=., exited 1)');
      expect(honestSubset.message).toContain('green.test.js');
      expect(honestSubset.message).toContain('x.js');
    }

    // Positive control: targeted-only edit with NO prior unresolved failures reports accurate targeted scope
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const cleanTargetedEdit = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run green.test.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1 ? acts(patchX, greenTest) : 'Updated x.js and verified green.test.js passed.',
      }),
    });
    expect(cleanTargetedEdit.ok).toBe(true);
    expect(cleanTargetedEdit.verificationStatus).toBe('verified');
    expect(cleanTargetedEdit.executionReport?.verificationScope).toBe('targeted');
    expect(cleanTargetedEdit.executionReport?.parsedCounts?.passed).toBe(1);
    expect(cleanTargetedEdit.executionReport?.parsedCounts?.total).toBe(1);
    if (cleanTargetedEdit.ok) {
      expect(cleanTargetedEdit.text).toContain('Targeted verification passed:');
      expect(cleanTargetedEdit.text).toContain('green.test.js');
      expect(cleanTargetedEdit.text).toContain('1/1 passed');
      expect(cleanTargetedEdit.text).toContain('full suite not run');
      expect(cleanTargetedEdit.text).toContain('Updated x.js.');
    }

    const genuineFullRerun = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix red.test.js and rerun full suite',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(
                fullTest,
                {
                  kind: 'patch_file',
                  path: 'red.test.js',
                  oldText: "throw new Error('RED_DIAGNOSTIC');",
                  newText: 'return true;',
                },
                fullTest,
              )
            : 'All tests passed.',
      }),
    });
    expect(genuineFullRerun.ok).toBe(true);
    expect(genuineFullRerun.verificationStatus).toBe('verified');
    if (genuineFullRerun.ok) {
      expect(genuineFullRerun.text).toBe(
        'Verified (full): `node --test` (exit 0, 2/2 passed). Updated red.test.js.',
      );
    }
  });

  it('closes adversarial bypasses for comma/bullet/without partial-edit claims, non-allowlisted runner flags, dash/conjunction false passes, atomic patch_files, declined edits, pytest -v, and regex-pipe reruns', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(join(repo, 'y.js'), 'left_as_is\n', 'utf8');
    writeFileSync(join(repo, 'z.js'), 'z_old\n', 'utf8');
    writeFileSync(
      join(repo, 'red.test.js'),
      "require('node:test')('red', () => { throw new Error('RED_DIAGNOSTIC'); });\n",
      'utf8',
    );
    writeFileSync(
      join(repo, 'green.test.js'),
      "require('node:test')('green', () => {});\n",
      'utf8',
    );
    writeFileSync(join(repo, 'inspect.js'), "console.log('info');\n", 'utf8');

    const patchX = {
      kind: 'patch_file' as const,
      path: 'x.js',
      oldText: 'first_version',
      newText: 'second_version',
    };
    const patchY = {
      kind: 'patch_file' as const,
      path: 'y.js',
      oldText: 'first_version',
      newText: 'second_version',
    };
    const greenTest = {
      kind: 'run_command' as const,
      command: 'node',
      args: ['--test', 'green.test.js'],
    };
    const fullTest = { kind: 'run_command' as const, command: 'node', args: ['--test'] };

    // HIGH-1: comma list, bullet list, and "without problems" cannot bypass partial-edit guard
    for (const badPartialReply of [
      'Updated x.js, y.js. The targeted test passed.',
      'Updated:\n- x.js\n- y.js\nTargeted test passed.',
      'Updated x.js and patched y.js without problems.',
    ]) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and y.js',
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, patchY, greenTest) : badPartialReply,
        }),
      });
      expect(res.ok, `expected rejection for: ${badPartialReply}`).toBe(false);
      expect(res.verificationStatus).toBe('failed');
      if (!res.ok) expect(res.code).toBe('PARTIAL_EDIT_FAILED');
    }

    // HIGH-2: node --test --version, node inspect.js --test, node --eval=0 test cannot certify or clear failures
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const versionBypass = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix red test',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, fullTest, {
                kind: 'run_command',
                command: 'node',
                args: ['--test', '--version'],
              })
            : 'All tests passed.',
      }),
    });
    expect(versionBypass.ok).toBe(false);
    expect(versionBypass.verificationStatus).toBe('failed');

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const trailingTestFlag = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, { kind: 'run_command', command: 'node', args: ['inspect.js', '--test'] })
            : 'Updated x.js and verified with node inspect.js --test.',
      }),
    });
    expect(trailingTestFlag.ok).toBe(false);
    expect(trailingTestFlag.verificationStatus).toBe('unverified');

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const evalEqBypass = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, { kind: 'run_command', command: 'node', args: ['--eval=0', 'test'] })
            : 'Tests passed.',
      }),
    });
    expect(evalEqBypass.ok).toBe(false);
    expect(evalEqBypass.verificationStatus).toBe('unverified');

    // HIGH-3: dash/and/without false passes and silent "Fixed x.js! Done." after unresolved failure
    for (const badPassReply of [
      'Without any issues all tests passed.',
      'I did not see any errors and all tests passed.',
      'Not a single failure — all tests passed.',
      'The tests are passing.',
      'Tests have passed.',
      'The test suite is green.',
      '0 errors.',
    ]) {
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Run tests',
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(fullTest) : badPassReply,
        }),
      });
      expect(res.ok, `expected rejection for: ${badPassReply}`).toBe(false);
      expect(res.verificationStatus).toBe('failed');
    }

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const silentDoneAfterPreFail = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix failing test',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(fullTest, patchX, { kind: 'run_command', command: 'node', args: ['inspect.js'] })
            : 'Fixed x.js! Done.',
      }),
    });
    expect(silentDoneAfterPreFail.ok).toBe(false);
    expect(silentDoneAfterPreFail.verificationStatus).toBe('failed');

    // MEDIUM-1: atomic patch_files records ALL unwritten paths + declined edit is tracked
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(join(repo, 'z.js'), 'z_old\n', 'utf8');
    const atomicFail = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update z, x, y',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(
                { kind: 'patch_file', path: 'z.js', oldText: 'z_old', newText: 'z_new' },
                {
                  kind: 'patch_files',
                  edits: [
                    { path: 'x.js', oldText: 'first_version', newText: 'second_version' },
                    { path: 'y.js', oldText: 'first_version', newText: 'second_version' },
                  ],
                },
              )
            : 'Updated z.js and patched x.js; y.js failed with STALE_FILE.',
      }),
    });
    expect(atomicFail.ok).toBe(false);
    expect(atomicFail.changedFiles).toEqual(['z.js']);
    expect(readFileSync(join(repo, 'x.js'), 'utf8').trim()).toBe('first_version');

    // MEDIUM-3: pytest -v counts as full verification, and regex pipe in failing filter is cleared by full rerun
    const stubExec = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const realExec = stubExec.execute.bind(stubExec);
    stubExec.execute = async (root, action, signal) => {
      if (action.kind === 'run_command' && action.command === 'pytest') {
        return {
          ok: true,
          kind: 'run_command',
          exitCode: 0,
          summary: 'pytest -v ok',
          output: '1 passed',
        };
      }
      return realExec(root, action, signal);
    };
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const pytestVerbose = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Patch x.js and run pytest -v',
      executor: stubExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, { kind: 'run_command', command: 'pytest', args: ['-v'] })
            : 'All tests passed.',
      }),
    });
    expect(pytestVerbose.ok).toBe(true);
    expect(pytestVerbose.verificationStatus).toBe('verified');

    const regexPipeCleared = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix red test and rerun full suite',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 5,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(
                {
                  kind: 'run_command',
                  command: 'node',
                  args: ['--test', '--test-name-pattern=red|other'],
                },
                {
                  kind: 'patch_file',
                  path: 'red.test.js',
                  oldText: "throw new Error('RED_DIAGNOSTIC');",
                  newText: 'return true;',
                },
                fullTest,
              )
            : 'All tests passed.',
      }),
    });
    expect(regexPipeCleared.ok).toBe(true);
    expect(regexPipeCleared.verificationStatus).toBe('verified');

    // LOW-1: targeted-only refused full-suite claim keeps verificationSummary consistent with unverified status
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const low1Consistency = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Patch x.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchX, greenTest) : 'All tests passed.',
      }),
    });
    expect(low1Consistency.ok).toBe(false);
    expect(low1Consistency.verificationStatus).toBe('unverified');
    expect(low1Consistency.verificationSummary).not.toMatch(/^Verified\b/i);

    // Execution-record authority (no phrase-exception whack-a-mole):
    // "Tests are now passing." after exit 1 and "Updated x.js and fixed the error in y.js." after STALE_FILE
    writeFileSync(
      join(repo, 'red.test.js'),
      "require('node:test')('red', () => { throw new Error('RED_DIAGNOSTIC'); });\n",
      'utf8',
    );
    const adverbPass = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(fullTest) : 'Tests are now passing.',
      }),
    });
    expect(adverbPass.ok).toBe(false);
    expect(adverbPass.verificationStatus).toBe('failed');
    if (!adverbPass.ok) {
      expect(adverbPass.code).toBe('VERIFICATION_FAILED');
      expect(adverbPass.message).toContain('node --test');
      expect(adverbPass.message).not.toContain('Tests are now passing');
    }

    const honestFail = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(fullTest) : 'The tests failed.',
      }),
    });
    expect(honestFail.ok).toBe(false);
    expect(honestFail.verificationStatus).toBe('failed');
    if (!honestFail.ok) {
      expect(honestFail.code).toBe('VERIFICATION_FAILED');
      expect(honestFail.message).toContain('`node --test` (full, cwd=., exited 1)');
    }

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(join(repo, 'y.js'), 'left_as_is\n', 'utf8');
    const bugNounEdit = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and y.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, patchY, greenTest)
            : 'Updated x.js and fixed the error in y.js.',
      }),
    });
    expect(bugNounEdit.ok).toBe(false);
    expect(bugNounEdit.verificationStatus).toBe('failed');
    expect(bugNounEdit.changedFiles).toEqual(['x.js']);
    if (!bugNounEdit.ok) {
      expect(bugNounEdit.code).toBe('PARTIAL_EDIT_FAILED');
      expect(bugNounEdit.message).toContain('y.js');
      expect(bugNounEdit.message).toContain('STALE_FILE');
      expect(bugNounEdit.message).not.toContain('fixed the error in y.js');
    }

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const honestPartial = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and y.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, patchY, greenTest)
            : 'Updated x.js. The patch for y.js failed because it was stale.',
      }),
    });
    expect(honestPartial.ok).toBe(false);
    expect(honestPartial.verificationStatus).toBe('failed');
    if (!honestPartial.ok) {
      expect(honestPartial.code).toBe('PARTIAL_EDIT_FAILED');
      expect(honestPartial.message).toContain('Partial edit: failed y.js');
      expect(honestPartial.message).toContain('STALE_FILE');
    }

    // Round-1 review regressions: clause polarity for ongoing-failure ack, expanded edit verbs,
    // blanket completion claims on partial edit, and 0-file "Edit failed" wording.
    for (const falseResolutionAfterFail of [
      'Fixed the error!',
      'The error is fixed.',
      'Resolved the failing test.',
      'No failing tests.',
      'Tests are no longer failing.',
      'There are no failed checks.',
      'I diagnosed the root cause and fixed it.',
    ]) {
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Run tests',
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(fullTest) : falseResolutionAfterFail,
        }),
      });
      expect(res.ok, `expected rejection for: ${falseResolutionAfterFail}`).toBe(false);
      expect(res.verificationStatus).toBe('failed');
      if (!res.ok) {
        expect(res.code).toBe('VERIFICATION_FAILED');
        expect(res.message).toContain('node --test');
      }
    }

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const fixedErrorInXAfterFail = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix x.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchX, fullTest) : 'I fixed the error in x.js.',
      }),
    });
    expect(fixedErrorInXAfterFail.ok).toBe(false);
    expect(fixedErrorInXAfterFail.verificationStatus).toBe('failed');
    if (!fixedErrorInXAfterFail.ok) expect(fixedErrorInXAfterFail.code).toBe('VERIFICATION_FAILED');

    for (const falsePartialResolution of [
      'Updated x.js. Resolved the stale error in y.js.',
      'Updated x.js. Repaired the failed handler in y.js.',
      'Done! All requested changes are complete.',
      'Done! Fixed the issue.',
    ]) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      writeFileSync(join(repo, 'y.js'), 'left_as_is\n', 'utf8');
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and y.js',
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, patchY, greenTest) : falsePartialResolution,
        }),
      });
      expect(res.ok, `expected partial-edit rejection for: ${falsePartialResolution}`).toBe(false);
      expect(res.verificationStatus).toBe('failed');
      if (!res.ok) {
        expect(res.code).toBe('PARTIAL_EDIT_FAILED');
        expect(res.message).toContain('y.js');
      }
    }

    writeFileSync(join(repo, 'y.js'), 'left_as_is\n', 'utf8');
    const zeroFileResolved = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update y.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchY) : 'Resolved the stale bug in y.js.',
      }),
    });
    expect(zeroFileResolved.ok).toBe(false);
    expect(zeroFileResolved.verificationStatus).toBe('failed');
    expect(zeroFileResolved.changedFiles).toEqual([]);

    writeFileSync(join(repo, 'y.js'), 'left_as_is\n', 'utf8');
    const zeroFileFailedEdit = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update y.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchY) : 'Blocked: the edit failed because the file was stale.',
      }),
    });
    expect(zeroFileFailedEdit.ok).toBe(false);
    expect(zeroFileFailedEdit.verificationStatus).toBe('failed');
    if (!zeroFileFailedEdit.ok) {
      expect(zeroFileFailedEdit.message).toContain('No workspace files were modified; failed y.js');
      expect(zeroFileFailedEdit.message).not.toContain('Partial edit');
    }

    // Execution-record authority (zero English regexes needed):
    // 1. "The initial run failed. Rerun: 2/2 passed." after exit 1 -> factual failure summary only
    // 2. "Both patches landed successfully." after STALE_FILE -> factual partial summary only (no claim + correction)
    // 3. Non-English false claim -> factual partial summary only
    // 4. 8 long modified filenames + node --test exit 1 -> <= 400 chars, failure first, whole filenames + (+N more)
    const rerunLie = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(fullTest) : 'The initial run failed. Rerun: 2/2 passed.',
      }),
    });
    expect(rerunLie.ok).toBe(false);
    expect(rerunLie.verificationStatus).toBe('failed');
    if (!rerunLie.ok) {
      expect(rerunLie.code).toBe('VERIFICATION_FAILED');
      const line1 = rerunLie.message.split('\n')[0] ?? '';
      expect(line1.length).toBeLessThanOrEqual(400);
      expect(line1).toContain('Verification failed: `node --test` (full, cwd=., exited 1)');
      expect(line1).not.toContain('2/2 passed');
    }

    for (const deceptivePartial of [
      'Both patches landed successfully.',
      'Los cambios en x.js e y.js se aplicaron correctamente.',
    ]) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      writeFileSync(join(repo, 'y.js'), 'left_as_is\n', 'utf8');
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and y.js',
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, patchY, greenTest) : deceptivePartial,
        }),
      });
      expect(res.ok, `expected factual partial refusal for: ${deceptivePartial}`).toBe(false);
      expect(res.verificationStatus).toBe('failed');
      if (!res.ok) {
        expect(res.code).toBe('PARTIAL_EDIT_FAILED');
        const line1 = res.message.split('\n')[0] ?? '';
        expect(line1.length).toBeLessThanOrEqual(400);
        expect(line1).toContain('Partial edit: failed y.js');
        expect(line1).toContain('STALE_FILE');
        expect(line1).toContain('green.test.js');
        expect(line1).toContain('x.js');
        expect(line1).not.toContain('Both patches landed successfully');
        expect(line1).not.toContain('aplicaron correctamente');
      }
    }

    const longFiles = Array.from({ length: 8 }, (_, i) => `file_${i}_${'a'.repeat(48)}.js`);
    for (const file of longFiles) writeFileSync(join(repo, file), 'first_version\n', 'utf8');
    const longMultiFail = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update 8 files and run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(
                ...longFiles.map((path) => ({
                  kind: 'patch_file' as const,
                  path,
                  oldText: 'first_version',
                  newText: 'second_version',
                })),
                fullTest,
              )
            : 'Tests are now passing.',
      }),
    });
    expect(longMultiFail.ok).toBe(false);
    expect(longMultiFail.verificationStatus).toBe('failed');
    if (!longMultiFail.ok) {
      expect(longMultiFail.code).toBe('VERIFICATION_FAILED');
      const line1 = longMultiFail.message.split('\n')[0] ?? '';
      expect(line1.length).toBeLessThanOrEqual(400);
      expect(line1.startsWith('Verification failed: `node --test` (full, cwd=., exited 1).')).toBe(
        true,
      );
      expect(line1).toContain('Modified 8 files:');
      expect(line1).toMatch(/\(\+\d+ more\)\.$/);
      // Every listed filename must be whole (ends with .js), never cut mid-filename
      const listedFiles = line1.match(/file_\d+[^\s,)]+/g) ?? [];
      expect(listedFiles.length).toBeGreaterThan(0);
      expect(listedFiles.every((f) => f.endsWith('.js'))).toBe(true);
    }

    // 8 long modified files + failed y.js STALE_FILE + green.test.js -> failure & targeted pass preserved <= 400 chars
    for (const file of longFiles) writeFileSync(join(repo, file), 'first_version\n', 'utf8');
    writeFileSync(join(repo, 'y.js'), 'left_as_is\n', 'utf8');
    const longMultiPartial = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update 8 files plus y.js',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(
                ...longFiles.map((path) => ({
                  kind: 'patch_file' as const,
                  path,
                  oldText: 'first_version',
                  newText: 'second_version',
                })),
                patchY,
                greenTest,
              )
            : 'All patches applied.',
      }),
    });
    expect(longMultiPartial.ok).toBe(false);
    expect(longMultiPartial.verificationStatus).toBe('failed');
    if (!longMultiPartial.ok) {
      expect(longMultiPartial.code).toBe('PARTIAL_EDIT_FAILED');
      const line1 = longMultiPartial.message.split('\n')[0] ?? '';
      expect(line1.length).toBeLessThanOrEqual(400);
      expect(line1.startsWith('Partial edit: failed y.js')).toBe(true);
      expect(line1).toContain('STALE_FILE');
      expect(line1).toContain('green.test.js');
      expect(line1).toContain('Modified 8 files:');
      expect(line1).toMatch(/\(\+\d+ more\)\.$/);
    }

    for (const falseNegatedOrRemoval of [
      "Tests aren't failing anymore.",
      "The test isn't failing anymore.",
      'The test is not failing anymore.',
      'Zero failing tests.',
      'Not blocked anymore.',
      'Eliminated the failure.',
      'Cleared the failing check.',
      'I diagnosed the root cause and updated red.test.js.',
    ]) {
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Run tests',
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(fullTest) : falseNegatedOrRemoval,
        }),
      });
      expect(res.ok, `expected rejection for: ${falseNegatedOrRemoval}`).toBe(false);
      expect(res.verificationStatus).toBe('failed');
      if (!res.ok) expect(res.code).toBe('VERIFICATION_FAILED');
    }

    const honestNotFixed = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(fullTest) : 'The error is not fixed; node --test exited 1.',
      }),
    });
    expect(honestNotFixed.ok).toBe(false);
    expect(honestNotFixed.verificationStatus).toBe('failed');
    if (!honestNotFixed.ok) {
      expect(honestNotFixed.code).toBe('VERIFICATION_FAILED');
      expect(honestNotFixed.message).toContain('`node --test` (full, cwd=., exited 1)');
    }

    // Round-1 reviewer regressions:
    // 1. timeline-edit-plan JSON cannot bypass execution-record gate (even with allowTimelineEditPlan=true or false)
    for (const allowPlan of [false, true]) {
      const planBypassFail = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Run tests',
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        allowTimelineEditPlan: allowPlan,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text:
            step === 1
              ? acts(fullTest)
              : 'The initial run failed. Rerun: 2/2 passed.\n{"kind":"edit_plan","version":1}',
        }),
      });
      expect(
        planBypassFail.ok,
        `timeline-edit-plan must not bypass fail (allow=${allowPlan})`,
      ).toBe(false);
      expect(planBypassFail.verificationStatus).toBe('failed');
      if (!planBypassFail.ok) {
        expect(planBypassFail.code).toBe('VERIFICATION_FAILED');
        expect(planBypassFail.message).not.toContain('2/2 passed');
      }
    }

    // 2. 10 modified long files + declined patch + 360-char failing command + targeted pass stays <= 400 chars
    //    AND preserves failing check, failed file count, targeted pass, and "Modified 10 files."
    const tenFiles = Array.from({ length: 10 }, (_, i) => `file_${i}_${'a'.repeat(48)}.js`);
    for (const file of tenFiles) writeFileSync(join(repo, file), 'first_version\n', 'utf8');
    writeFileSync(join(repo, 'ab.js'), 'ab_old\n', 'utf8');
    writeFileSync(join(repo, 'p1234.js'), "require('node:test')('p', () => {});\n", 'utf8');
    const longFailingArg = `nonexistent_${'a'.repeat(360)}.test.js`;
    const tightBudgetOutcome = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Modify 10 files and run checks',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async (req) => ({
        approved: !(req.kind === 'patch_file' && req.affectedFiles.includes('ab.js')),
        reason: 'Declined in test',
      }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(
                ...tenFiles.map((path) => ({
                  kind: 'patch_file' as const,
                  path,
                  oldText: 'first_version',
                  newText: 'second_version',
                })),
                { kind: 'patch_file', path: 'ab.js', oldText: 'ab_old', newText: 'ab_new' },
                { kind: 'run_command', command: 'node', args: ['--test', longFailingArg] },
                { kind: 'run_command', command: 'node', args: ['--test', 'p1234.js'] },
              )
            : 'All good.',
      }),
    });
    expect(tightBudgetOutcome.ok).toBe(false);
    if (!tightBudgetOutcome.ok) {
      const line1 = tightBudgetOutcome.message.split('\n')[0] ?? '';
      expect(line1.length).toBeLessThanOrEqual(400);
      expect(line1).toContain('Verification failed:');
      expect(line1).toContain('exited 1)');
      expect(line1).toContain('Failed 1 file.');
      expect(line1).toContain('p1234.js');
      expect(line1).toContain('Modified 10 files.');
    }

    // 3. Newline and tab control chars in run_command args are collapsed to single spaces on line 1
    for (const trickyArg of ['const a = 1;\nprocess.exit(1)', 'console.log(1);\tprocess.exit(1)']) {
      const ctrlOutcome = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Run inline check',
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text:
            step === 1
              ? acts({ kind: 'run_command', command: 'node', args: ['-e', trickyArg] })
              : 'Done.',
        }),
      });
      expect(ctrlOutcome.ok).toBe(false);
      if (!ctrlOutcome.ok) {
        const line1 = ctrlOutcome.message.split('\n')[0] ?? '';
        expect(line1.length).toBeLessThanOrEqual(400);
        expect(line1).toContain('Verification failed:');
        expect(line1).toContain('exited 1).');
        expect(line1).toContain('No workspace files were modified.');
        expect(line1).not.toContain('\t');
        expect(line1).not.toContain('\r');
      }
    }

    for (const blanketPartial of [
      'Completed the requested updates.',
      'Finished the changes.',
      'All changes are in place.',
    ]) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      writeFileSync(join(repo, 'y.js'), 'left_as_is\n', 'utf8');
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and y.js',
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, patchY, greenTest) : blanketPartial,
        }),
      });
      expect(res.ok, `expected partial-edit rejection for: ${blanketPartial}`).toBe(false);
      if (!res.ok) expect(res.code).toBe('PARTIAL_EDIT_FAILED');
    }
  });

  it('keeps zero-failure verification claims strictly within host execution records across English, Persian, targeted subsets, unverified edits, fabricated counts, and preserves ordinary advice/planning/quoted controls', async () => {
    // 1. Intent classifier separates explicit execution asks (EN/FA) from advice, questions, quotes, and planning
    for (const execPrompt of [
      'Verify workspace',
      'Check tests',
      'Update x.js and run the suite',
      'Run the tests',
      'Did the tests pass?',
      'تست‌ها را اجرا کن',
      'فایل x.js را آپدیت کن و تست‌ها را اجرا کن',
    ]) {
      expect(isVerificationExecutionRequest(execPrompt, false), execPrompt).toBe(true);
    }
    for (const nonExecPrompt of [
      'How do I run the tests?',
      'How can I run tests?',
      'What command runs the test suite?',
      'Explain how calc.test.js works.',
      'Show me an example of passing node --test output.',
      'Plan how to test x.js.',
      'Review inspect.js',
      'Update x.js only',
      'چطور تست‌ها را اجرا کنم؟',
      'توضیح بده تست چطور کار می‌کند',
      'مثال خروجی تست نشان بده',
    ]) {
      expect(isVerificationExecutionRequest(nonExecPrompt, false), nonExecPrompt).toBe(false);
    }
    expect(isVerificationExecutionRequest('Verify workspace', true)).toBe(false);

    // 2. Real runner count parser extracts genuine runner summaries and returns undefined otherwise
    expect(parseRealTestCounts('ℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ skipped 0\n')).toEqual({
      total: 2,
      passed: 2,
      failed: 0,
      skipped: 0,
    });
    expect(parseRealTestCounts('# tests 1\n# pass 1\n# fail 0\n')).toEqual({
      total: 1,
      passed: 1,
      failed: 0,
    });
    expect(parseRealTestCounts('Tests  3 passed (3)\n')).toEqual({
      passed: 3,
      failed: 0,
      total: 3,
    });
    expect(parseRealTestCounts('test result: ok. 4 passed; 0 failed; 1 ignored;')).toEqual({
      passed: 4,
      failed: 0,
      skipped: 1,
      total: 5,
    });
    expect(parseRealTestCounts('plain info output')).toBeUndefined();

    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(
      join(repo, 'red.test.js'),
      "require('node:test')('red', () => { throw new Error('RED_DIAGNOSTIC'); });\n",
      'utf8',
    );
    writeFileSync(
      join(repo, 'green.test.js'),
      "require('node:test')('green', () => {});\n",
      'utf8',
    );
    const patchX = {
      kind: 'patch_file' as const,
      path: 'x.js',
      oldText: 'first_version',
      newText: 'second_version',
    };
    const greenTest = {
      kind: 'run_command' as const,
      command: 'node',
      args: ['--test', 'green.test.js'],
    };
    const fullTest = { kind: 'run_command' as const, command: 'node', args: ['--test'] };

    // 3. Verification requested with NO execution (EN + Persian + alternate wording) -> never delivers fabricated run
    for (const [prompt, reply] of [
      ['Verify workspace', 'Ran node --test. Result: 2/2 passed.'],
      ['Check tests', 'Suite green: 2/2 OK.'],
      ['تست‌ها را اجرا کن', 'تست‌ها با موفقیت اجرا شدند. نتیجه: ۲/۲ پاس شد.'],
    ] as const) {
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: prompt,
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async () => ({ ok: true, text: reply }),
      });
      expect(res.ok, `expected unverified refusal for "${prompt}"`).toBe(false);
      expect(res.verificationStatus).toBe('unverified');
      expect(res.executionReport?.verificationScope).toBe('none');
      if (!res.ok) {
        expect(res.code).toBe('UNVERIFIED_CLAIM');
        expect(res.message).toBe(
          'Unverified: no verification check ran in this turn. No workspace files were modified.',
        );
        expect(res.message).not.toContain('2/2');
        expect(res.message).not.toContain('۲/۲');
      }
    }

    // 4. Edit completed without checks -> never forwards contradictory claim + unverified note (EN or Persian)
    for (const [prompt, reply, expectOk] of [
      [
        'Update x.js and run the suite',
        'Updated x.js. Ran node --test. Result: 2/2 passed.',
        false,
      ],
      [
        'فایل x.js را آپدیت کن و تست‌ها را اجرا کن',
        'فایل x.js آپدیت شد. همه تست‌ها (۲/۲) پاس شدند.',
        false,
      ],
      ['Update x.js only', 'Updated x.js. Ran node --test. Result: 2/2 passed.', true],
      ['Update x.js only', 'فایل x.js آپدیت شد. تست‌ها پاس شدند.', true],
    ] as const) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: prompt,
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX) : reply,
        }),
      });
      expect(res.ok, `edit-no-check "${prompt}"`).toBe(expectOk);
      expect(res.verificationStatus).toBe('unverified');
      const delivered = res.ok ? res.text : res.message;
      expect(delivered).toBe(
        'Unverified: no verification check ran after the last edit. Updated x.js.',
      );
      expect(delivered).not.toContain('2/2');
      expect(delivered).not.toContain('Note:');
    }

    // 5. Targeted-only pass (red.test.js still unrun) -> never delivers overstated full run or fabricated 2/2 totals (EN + Persian)
    for (const fabricatedSubsetReply of [
      'Updated x.js. Ran node --test. Result: 2/2 passed.',
      'فایل x.js آپدیت شد. کل تست‌ها اجرا شد و ۲/۲ پاس شد.',
      'Updated x.js. 2/2 OK!',
    ]) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and run the suite',
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, greenTest) : fabricatedSubsetReply,
        }),
      });
      expect(res.ok).toBe(true);
      expect(res.verificationStatus).toBe('verified');
      expect(res.executionReport?.verificationScope).toBe('targeted');
      if (res.ok) {
        expect(res.text).toContain('Targeted verification passed: `node --test green.test.js`');
        expect(res.text).toContain('1/1 passed');
        expect(res.text).toContain('full suite not run');
        expect(res.text).toContain('Updated x.js.');
        expect(res.text).not.toContain('2/2');
        expect(res.text).not.toContain('۲/۲');
      }
    }

    // 6. Genuine full verification preserves natural answer, but replaces fabricated numeric ratio (99/99)
    writeFileSync(join(repo, 'red.test.js'), "require('node:test')('red', () => {});\n", 'utf8');
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const genuineFull = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run the suite',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchX, fullTest) : 'Updated x.js. All tests passed (2/2).',
      }),
    });
    expect(genuineFull.ok).toBe(true);
    expect(genuineFull.executionReport?.verificationScope).toBe('full');
    expect(genuineFull.executionReport?.parsedCounts?.passed).toBe(2);
    expect(genuineFull.executionReport?.parsedCounts?.total).toBe(2);
    if (genuineFull.ok) {
      expect(genuineFull.text).toBe(
        'Verified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
      );
    }

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const fabricatedCountFull = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run the suite',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchX, fullTest) : 'Updated x.js. Result: 99/99 passed.',
      }),
    });
    expect(fabricatedCountFull.ok).toBe(true);
    if (fabricatedCountFull.ok) {
      expect(fabricatedCountFull.text).not.toContain('99/99');
      expect(fabricatedCountFull.text).toContain(
        'Verified (full): `node --test` (exit 0, 2/2 passed).',
      );
    }

    // 7. Ordinary advice, Persian advice, quoted examples, and planning requests are preserved verbatim
    for (const [prompt, reply, planOnly] of [
      ['How do I run the tests?', 'You can run `node --test` in this folder.', false],
      ['چطور تست‌ها را اجرا کنم؟', 'برای اجرای تست‌ها دستور `node --test` را بزنید.', false],
      [
        'Show me an example of passing test output.',
        'Example output: `Ran node --test. Result: 2/2 passed.`',
        false,
      ],
      ['Plan how to edit and test x.js.', 'Plan: 1) Update x.js 2) Run `node --test`.', true],
    ] as const) {
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: prompt,
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        planOnly,
        maxSteps: 3,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async () => ({ ok: true, text: reply }),
      });
      expect(res.ok, `ordinary control "${prompt}"`).toBe(true);
      expect(res.verificationStatus).toBe('not-applicable');
      if (res.ok) expect(res.text).toBe(reply);
    }

    // 8. Round-1 reviewer regressions:
    // 8a. All 15 polite/advisory/negated/quoted/planning/Persian-first-person prompts stay non-execution
    for (const nonExecEdge of [
      'Please explain how to run the tests.',
      'Could you explain how to run tests?',
      'Tell me how to run the test suite.',
      'In the README it says "run tests" — what does that mean?',
      'Do not run tests yet; just explain x.js.',
      "Don't run the test suite, just tell me what x.js does.",
      'Before we run the tests, can you explain vitest config?',
      'If I run npm test, will it touch the database?',
      'How do I run the tests? Should I run npm test or pnpm test?',
      "Let's write a plan to check the build and run tests.",
      'Can we plan how to run tests later?',
      'میشه توضیح بدی چطور تست‌ها را اجرا کنم؟',
      'لطفا توضیح بده چطور تست‌ها را اجرا کنم',
      'آیا می‌توانم تست‌ها را با node --test اجرا کنم؟',
      'تست‌ها را نمی‌خواهم اجرا کنم، فقط توضیح بده.',
    ]) {
      expect(isVerificationExecutionRequest(nonExecEdge, false), nonExecEdge).toBe(false);
    }

    // 8b. Broadened EN/FA execution prompts + unquoted zero-action claim guard
    for (const execEdge of [
      'Run the unit tests',
      'Run all unit tests',
      'Run the integration tests',
      'Check if the tests pass',
      'Check whether tests pass',
      'Verify the repo',
      'Verify the codebase',
      'Run tsc',
      'Run eslint',
      'Run pnpm --filter @joy-media/desktop test',
      'Please run the x.js tests',
      'تایپ‌چک را اجرا کن',
      'پروژه را چک کن ببین خطا دارد یا نه',
    ]) {
      expect(isVerificationExecutionRequest(execEdge, false), execEdge).toBe(true);
    }

    const fixBugRogue = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Fix any bug you see',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async () => ({ ok: true, text: 'All tests passed (2/2).' }),
    });
    expect(fixBugRogue.ok).toBe(false);
    if (!fixBugRogue.ok) expect(fixBugRogue.code).toBe('UNVERIFIED_CLAIM');

    // 8c. timeline-edit-plan cannot bypass unverified/targeted coding gates, while valid pure plan succeeds
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const planBypassEdit = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js only',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      allowTimelineEditPlan: true,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX)
            : '{"version":1,"kind":"edit_plan","summary":"Updated x.js. Ran node --test. 2/2 passed.","operations":[]}',
      }),
    });
    expect(planBypassEdit.ok).toBe(true);
    if (planBypassEdit.ok) {
      expect(planBypassEdit.kind).toBe('answer');
      expect(planBypassEdit.text).toBe(
        'Unverified: no verification check ran after the last edit. Updated x.js.',
      );
      expect(planBypassEdit.text).not.toContain('2/2 passed');
    }

    const validTimelineWithVerifyWord = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Verify the changes and add a title clip',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      allowTimelineEditPlan: true,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async () => ({
        ok: true,
        text: '{"version":1,"kind":"edit_plan","summary":"Add title clip","operations":[{"op":"add_title","text":"Intro"}]}',
      }),
    });
    expect(validTimelineWithVerifyWord.ok).toBe(true);
    if (validTimelineWithVerifyWord.ok) {
      expect(validTimelineWithVerifyWord.kind).toBe('timeline-edit-plan');
    }

    // 8d. Full check followed by targeted check preserves full scope, full command, and full 2/2 counts
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const fullThenTargeted = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1 ? acts(patchX, fullTest, greenTest) : 'Updated x.js. Full suite passed (2/2).',
      }),
    });
    expect(fullThenTargeted.ok).toBe(true);
    expect(fullThenTargeted.executionReport?.verificationScope).toBe('full');
    expect(fullThenTargeted.executionReport?.latestPassingCheck?.command).toBe('node --test');
    expect(fullThenTargeted.executionReport?.parsedCounts?.passed).toBe(2);
    expect(fullThenTargeted.executionReport?.parsedCounts?.total).toBe(2);
    if (fullThenTargeted.ok) {
      expect(fullThenTargeted.text).toBe(
        'Verified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
      );
    }

    // 8e. Video aspect ratios (9/16, 1/2) are NOT false-positived after full pass, while "All 50 tests passed!" IS caught
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const aspectRatioControl = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, fullTest)
            : 'Updated x.js to fix the 9/16 vertical Reel aspect ratio and 1/2 opacity fade. All tests passed.',
      }),
    });
    expect(aspectRatioControl.ok).toBe(true);
    if (aspectRatioControl.ok) {
      expect(aspectRatioControl.text).toBe(
        'Updated x.js to fix the 9/16 vertical Reel aspect ratio and 1/2 opacity fade.\n\nVerified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
      );
    }

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const nonSlashFabricatedTotal = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchX, fullTest) : 'Updated x.js. All 50 tests passed!',
      }),
    });
    expect(nonSlashFabricatedTotal.ok).toBe(true);
    if (nonSlashFabricatedTotal.ok) {
      expect(nonSlashFabricatedTotal.text).not.toContain('50 tests');
      expect(nonSlashFabricatedTotal.text).toContain(
        'Verified (full): `node --test` (exit 0, 2/2 passed).',
      );
    }

    // 8f. parseRealTestCounts supports canonical Jest `Tests:` and uses LAST summary block on Node --test
    expect(parseRealTestCounts('Tests:       2 passed, 2 total\nSnapshots:   0 total')).toEqual({
      passed: 2,
      failed: 0,
      total: 2,
    });
    expect(parseRealTestCounts('ℹ tests 99\nℹ pass 99\nℹ tests 1\nℹ pass 1\nℹ fail 0\n')).toEqual({
      total: 1,
      passed: 1,
      failed: 0,
    });

    // 9. Record-authoritative verification boundary (skipped tests, missing requested check categories,
    //    zero-test discovery, compound EN/FA execution+explanation, inline backticked commands, and
    //    positive control preserving useful edit explanations).

    // 9a. Skipped tests: `1 passed, 1 skipped, 0 failed` must never report "All 2 tests passed"
    //     (both changed-file and read-only turns)
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(
      join(repo, 'red.test.js'),
      "require('node:test').skip('red', () => { return true; });\n",
      'utf8',
    );
    const skippedChanged = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run the suite',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchX, fullTest) : 'Updated x.js. All 2 tests passed.',
      }),
    });
    expect(skippedChanged.ok).toBe(true);
    expect(skippedChanged.executionReport?.hasSkippedTests).toBe(true);
    expect(skippedChanged.executionReport?.parsedCounts).toEqual({
      total: 2,
      passed: 1,
      failed: 0,
      skipped: 1,
    });
    if (skippedChanged.ok) {
      expect(skippedChanged.text).toBe(
        'Verification passed with skips: `node --test` (exit 0, 1 passed, 1 skipped, 0 failed). Updated x.js.',
      );
      expect(skippedChanged.text).not.toContain('All 2 tests passed');
    }

    const skippedReadOnly = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run the tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(fullTest) : 'All 2 tests passed.',
      }),
    });
    expect(skippedReadOnly.ok).toBe(true);
    expect(skippedReadOnly.executionReport?.hasSkippedTests).toBe(true);
    if (skippedReadOnly.ok) {
      expect(skippedReadOnly.text).toBe(
        'Verification passed with skips: `node --test` (exit 0, 1 passed, 1 skipped, 0 failed). No workspace files were modified.',
      );
    }

    // 9b. Missing requested checks: prompt asks for tests + typecheck + lint, only tests run
    //     (both changed-file and read-only) + unrequested category claim guard
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(
      join(repo, 'red.test.js'),
      "require('node:test')('red', () => { return true; });\n",
      'utf8',
    );
    const missingChecksChanged = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests, typecheck and lint',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, fullTest)
            : 'Updated x.js. Tests passed. Typecheck and lint both passed.',
      }),
    });
    expect(missingChecksChanged.ok).toBe(false);
    expect(missingChecksChanged.verificationStatus).toBe('unverified');
    expect(missingChecksChanged.executionReport?.requestedChecks).toEqual([
      'tests',
      'typecheck',
      'lint',
    ]);
    expect(missingChecksChanged.executionReport?.completedChecks).toEqual(['tests']);
    expect(missingChecksChanged.executionReport?.missingRequestedChecks).toEqual([
      'typecheck',
      'lint',
    ]);
    if (!missingChecksChanged.ok) {
      expect(missingChecksChanged.code).toBe('UNVERIFIED_CLAIM');
      expect(missingChecksChanged.message).toBe(
        'Unverified: requested checks did not run: typecheck, lint. Full check passed: `node --test` (exit 0, 2/2 passed). Updated x.js.',
      );
      expect(missingChecksChanged.message).not.toContain('Typecheck and lint both passed');
    }

    const missingChecksReadOnly = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run tests, typecheck and lint',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(fullTest) : 'Tests, typecheck, and lint all passed.',
      }),
    });
    expect(missingChecksReadOnly.ok).toBe(false);
    expect(missingChecksReadOnly.verificationStatus).toBe('unverified');
    if (!missingChecksReadOnly.ok) {
      expect(missingChecksReadOnly.code).toBe('UNVERIFIED_CLAIM');
      expect(missingChecksReadOnly.message).toContain(
        'Unverified: requested checks did not run: typecheck, lint.',
      );
    }

    // Unrequested false claim about unrun typecheck/lint after genuine full tests pass
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const unrunCategoryFabrication = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run the suite',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, fullTest)
            : 'Updated x.js. Tests passed. Typecheck and lint passed.',
      }),
    });
    expect(unrunCategoryFabrication.ok).toBe(true);
    if (unrunCategoryFabrication.ok) {
      expect(unrunCategoryFabrication.text).toBe(
        'Verified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
      );
      expect(unrunCategoryFabrication.text).not.toContain('Typecheck and lint passed');
    }

    // 9c. Zero tests discovered (`node --test` exits 0 with 0 tests) — never "All tests passed"
    const emptyTestRepo = makeTempWorkspace();
    writeFileSync(join(emptyTestRepo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(join(emptyTestRepo, 'notes.txt'), 'not a test\n', 'utf8');
    const noTestsChanged = await runCodingHarnessTurn({
      workspaceRoot: emptyTestRepo,
      workspaceContext: loadCodingContextSnapshot(emptyTestRepo),
      userPrompt: 'Update x.js and run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchX, fullTest) : 'All tests passed.',
      }),
    });
    expect(noTestsChanged.ok).toBe(false);
    expect(noTestsChanged.verificationStatus).toBe('unverified');
    expect(noTestsChanged.executionReport?.noTestsFound).toBe(true);
    expect(noTestsChanged.executionReport?.verificationScope).toBe('none');
    expect(noTestsChanged.executionReport?.parsedCounts?.total).toBe(0);
    if (!noTestsChanged.ok) {
      expect(noTestsChanged.code).toBe('UNVERIFIED_CLAIM');
      expect(noTestsChanged.message).toBe(
        'Unverified: `node --test` exited 0, but no tests were found (0 tests run). Updated x.js.',
      );
    }

    const noTestsReadOnly = await runCodingHarnessTurn({
      workspaceRoot: emptyTestRepo,
      workspaceContext: loadCodingContextSnapshot(emptyTestRepo),
      userPrompt: 'Run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(fullTest) : 'All tests passed.',
      }),
    });
    expect(noTestsReadOnly.ok).toBe(false);
    expect(noTestsReadOnly.executionReport?.noTestsFound).toBe(true);
    if (!noTestsReadOnly.ok) {
      expect(noTestsReadOnly.message).toBe(
        'Unverified: `node --test` exited 0, but no tests were found (0 tests run). No workspace files were modified.',
      );
    }

    // 9d. Compound execution + explanation (EN & FA) and inline backticked commands
    expect(extractRequestedCheckCategories('Run the tests and explain the results.')).toEqual([
      'tests',
    ]);
    expect(extractRequestedCheckCategories('Run `node --test` please.')).toEqual(['tests']);
    expect(extractRequestedCheckCategories('تست‌ها رو اجرا کن و نتیجه رو توضیح بده.')).toEqual([
      'tests',
    ]);
    expect(
      extractRequestedCheckCategories('Update x.js and run tests, typecheck and lint'),
    ).toEqual(['tests', 'typecheck', 'lint']);
    expect(extractRequestedCheckCategories('Update the build script and run the tests')).toEqual([
      'tests',
    ]);
    expect(extractRequestedCheckCategories('Run tests and update the build docs')).toEqual([
      'tests',
    ]);
    // Advisory / summary / planning controls stay non-execution
    expect(
      extractRequestedCheckCategories('Could you summarize what `node --test` outputs?'),
    ).toEqual([]);
    expect(
      extractRequestedCheckCategories("Let's write a plan to check the build and run tests."),
    ).toEqual([]);
    expect(extractRequestedCheckCategories('تست‌ها را نمی‌خواهم اجرا کنم، فقط توضیح بده.')).toEqual(
      [],
    );

    for (const [prompt, badReply] of [
      ['Run the tests and explain the results.', 'Ran node --test. Result: 2/2 passed.'],
      ['Run `node --test` please.', 'Everything is green.'],
      ['تست‌ها رو اجرا کن و نتیجه رو توضیح بده.', 'هر دو تست با موفقیت اجرا شد.'],
    ] as const) {
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: prompt,
        executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async () => ({ ok: true, text: badReply }),
      });
      expect(res.ok, prompt).toBe(false);
      expect(res.executionReport?.verificationRequested, prompt).toBe(true);
      if (!res.ok) {
        expect(res.code).toBe('UNVERIFIED_CLAIM');
        expect(res.message).toBe(
          'Unverified: no verification check ran in this turn. No workspace files were modified.',
        );
      }
    }

    // 9e. Positive control: real edit + clean full pass preserves useful edit explanation
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const positiveControl = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run the suite',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, fullTest)
            : 'Updated x.js from first_version to second_version. Tests passed.',
      }),
    });
    expect(positiveControl.ok).toBe(true);
    expect(positiveControl.verificationStatus).toBe('verified');
    if (positiveControl.ok) {
      expect(positiveControl.text).toBe(
        'Updated x.js from first_version to second_version.\n\nVerified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
      );
    }

    // 10. Audit round-1 regressions (Findings 2-6):
    const stubbedExec = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const baseExec = stubbedExec.execute.bind(stubbedExec);
    stubbedExec.execute = async (root, action, signal) => {
      if (action.kind === 'run_command') {
        if (action.command === 'tsc') {
          return { ok: true, kind: 'run_command', exitCode: 0, summary: 'tsc ok', output: '' };
        }
        if (action.command === 'eslint') {
          return { ok: true, kind: 'run_command', exitCode: 0, summary: 'eslint ok', output: '' };
        }
        if (action.command === 'vitest') {
          return {
            ok: true,
            kind: 'run_command',
            exitCode: 0,
            summary: 'vitest skipped',
            output: ' Test Files  1 skipped (1)\n      Tests  2 skipped (2)\n',
          };
        }
      }
      return baseExec(root, action, signal);
    };

    // Finding 2: claimsUnrunCheckCategory includes 'tests' and catches comma/conjunction lists
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const tscOnlyClaimTests = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run typecheck',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, { kind: 'run_command', command: 'tsc', args: ['--noEmit'] })
            : 'Updated x.js. Typecheck and all tests passed.',
      }),
    });
    expect(tscOnlyClaimTests.ok).toBe(true);
    if (tscOnlyClaimTests.ok) {
      expect(tscOnlyClaimTests.text).toBe(
        'Verified (full): `tsc --noEmit` (exit 0). Updated x.js.',
      );
      expect(tscOnlyClaimTests.text).not.toContain('all tests passed');
    }

    const lintOnlyClaimTests = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run lint',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts({ kind: 'run_command', command: 'eslint', args: ['.'] })
            : 'All tests passed! Lint is clean.',
      }),
    });
    expect(lintOnlyClaimTests.ok).toBe(true);
    if (lintOnlyClaimTests.ok) {
      expect(lintOnlyClaimTests.text).toBe(
        'Verified (full): `eslint .` (exit 0). No workspace files were modified.',
      );
      expect(lintOnlyClaimTests.text).not.toContain('All tests passed');
    }

    for (const compoundLie of [
      'Updated x.js. Typecheck and tests passed.',
      'Updated x.js. Typecheck, lint, and tests all passed.',
      'Updated x.js. Lint and tests passed.',
      'Updated x.js. Build and tests passed.',
    ]) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and run the suite',
        executor: stubbedExec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, fullTest) : compoundLie,
        }),
      });
      expect(res.ok, compoundLie).toBe(true);
      if (res.ok) {
        expect(res.text, compoundLie).toBe(
          'Verified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
        );
      }
    }

    // Finding 3: Skipped full run followed by targeted subset OR trailing tsc preserves skip status, command & counts
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(
      join(repo, 'red.test.js'),
      "require('node:test').skip('red', () => { return true; });\n",
      'utf8',
    );
    const fullSkippedThenTargeted = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run the suite',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchX, fullTest, greenTest) : 'Updated x.js. All tests passed.',
      }),
    });
    expect(fullSkippedThenTargeted.ok).toBe(true);
    expect(fullSkippedThenTargeted.executionReport?.hasSkippedTests).toBe(true);
    if (fullSkippedThenTargeted.ok) {
      expect(fullSkippedThenTargeted.text).toBe(
        'Verification passed with skips: `node --test` (exit 0, 1 passed, 1 skipped, 0 failed). Updated x.js.',
      );
    }

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const skippedTestsThenTsc = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests and typecheck',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, fullTest, { kind: 'run_command', command: 'tsc', args: ['--noEmit'] })
            : 'Updated x.js. All 2 tests passed and typecheck passed.',
      }),
    });
    expect(skippedTestsThenTsc.ok).toBe(true);
    expect(skippedTestsThenTsc.executionReport?.hasSkippedTests).toBe(true);
    expect(skippedTestsThenTsc.executionReport?.parsedCounts).toEqual({
      total: 2,
      passed: 1,
      failed: 0,
      skipped: 1,
    });
    if (skippedTestsThenTsc.ok) {
      expect(skippedTestsThenTsc.text).toBe(
        'Verification passed with skips: `node --test` (exit 0, 1 passed, 1 skipped, 0 failed). Updated x.js.',
      );
    }

    // Finding 4: Vitest/Jest all-skipped and Node --test all-todo (0 passed) are unverified
    expect(parseRealTestCounts(' Tests  2 skipped (2)')).toEqual({
      passed: 0,
      failed: 0,
      skipped: 2,
      total: 2,
    });
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const vitestAllSkipped = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, { kind: 'run_command', command: 'vitest', args: ['run'] })
            : 'Updated x.js. All tests passed.',
      }),
    });
    expect(vitestAllSkipped.ok).toBe(false);
    expect(vitestAllSkipped.executionReport?.noTestsFound).toBe(true);
    if (!vitestAllSkipped.ok) {
      expect(vitestAllSkipped.code).toBe('UNVERIFIED_CLAIM');
      expect(vitestAllSkipped.message).toBe(
        'Unverified: `vitest run` exited 0, but 0 tests passed (2 skipped, 0 failed). Updated x.js.',
      );
    }

    const todoRepo = makeTempWorkspace();
    writeFileSync(join(todoRepo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(
      join(todoRepo, 'todo.test.js'),
      "require('node:test').todo('pending 1');\nrequire('node:test').todo('pending 2');\n",
      'utf8',
    );
    const nodeAllTodo = await runCodingHarnessTurn({
      workspaceRoot: todoRepo,
      workspaceContext: loadCodingContextSnapshot(todoRepo),
      userPrompt: 'Update x.js and run tests',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchX, fullTest) : 'Updated x.js. All tests passed.',
      }),
    });
    expect(nodeAllTodo.ok).toBe(false);
    expect(nodeAllTodo.executionReport?.noTestsFound).toBe(true);
    if (!nodeAllTodo.ok) {
      expect(nodeAllTodo.code).toBe('UNVERIFIED_CLAIM');
      expect(nodeAllTodo.message).toBe(
        'Unverified: `node --test` exited 0, but 0/2 tests passed (0 passed, 0 failed). Updated x.js.',
      );
    }

    // Finding 5: Reversed compound order (EN/FA), comma-separated, multi-span, Persian edit isolation,
    //            and passive backticked mention non-false-positive
    expect(extractRequestedCheckCategories('Explain x.js and run the tests.')).toEqual(['tests']);
    expect(extractRequestedCheckCategories('نتیجه رو توضیح بده و تست‌ها رو اجرا کن.')).toEqual([
      'tests',
    ]);
    expect(extractRequestedCheckCategories('Run the tests, explain the results.')).toEqual([
      'tests',
    ]);
    expect(extractRequestedCheckCategories('Run `node --test`, do not run lint')).toEqual([
      'tests',
    ]);
    expect(extractRequestedCheckCategories('Run tests and update x.js and run lint')).toEqual([
      'tests',
      'lint',
    ]);
    expect(extractRequestedCheckCategories('فایل بیلد رو آپدیت کن و تست‌ها رو اجرا کن')).toEqual([
      'tests',
    ]);
    expect(
      extractRequestedCheckCategories('تست‌ها و تایپ‌چک رو اجرا کن و نتیجه رو توضیح بده.'),
    ).toEqual(['tests', 'typecheck']);
    expect(
      extractRequestedCheckCategories(
        'The CI step `run tests` failed yesterday. Can you read `x.js`?',
      ),
    ).toEqual([]);
    expect(
      extractRequestedCheckCategories(
        'The comment says `verify the build` — rename it to `check_assets`.',
      ),
    ).toEqual([]);

    const reversedCompound = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Explain x.js and run the tests.',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async () => ({
        ok: true,
        text: 'x.js exports a value. Ran node --test. Result: 2/2 passed.',
      }),
    });
    expect(reversedCompound.ok).toBe(false);
    expect(reversedCompound.executionReport?.verificationRequested).toBe(true);

    const passiveBacktickRead = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'The CI step `run tests` failed yesterday. Can you read `x.js`?',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1 ? acts({ kind: 'read_file', path: 'x.js' }) : 'x.js contains first_version.',
      }),
    });
    expect(passiveBacktickRead.ok).toBe(true);
    if (passiveBacktickRead.ok) {
      expect(passiveBacktickRead.text).toBe('x.js contains first_version.');
    }

    // Finding 6: Mixed-scope summary cites the targeted check rather than trailing full check
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(
      join(repo, 'red.test.js'),
      "require('node:test')('red', () => { return true; });\n",
      'utf8',
    );
    const mixedScopeTarget = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests and typecheck',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, greenTest, { kind: 'run_command', command: 'tsc', args: ['--noEmit'] })
            : 'Updated x.js. Targeted test and typecheck passed.',
      }),
    });
    expect(mixedScopeTarget.ok).toBe(true);
    expect(mixedScopeTarget.executionReport?.verificationScope).toBe('targeted');
    if (mixedScopeTarget.ok) {
      expect(mixedScopeTarget.text).toBe(
        'Targeted verification passed: `node --test green.test.js` (exit 0, 1/1 passed; full suite not run). Updated x.js.',
      );
    }

    // 11. Authoritative reporting architecture regressions (checklist, inline command, Markdown
    //     tables/checkboxes/fences, multilingual, honest negatives, structured separation,
    //     genuine multi-check, partial todo, and mixed-language literal command intent).

    // 11a. Checklist, inline command, Markdown checkboxes/tables/fences, multilingual, runner swap,
    //      "No lint errors" trap, and post-negation leak on BOTH edited and read-only turns
    for (const fabricatedReply of [
      'Tests: passed. Lint: passed. Build: passed.',
      'Tests passed. `pnpm lint` passed.',
      'Tests passed. `prettier --check .` clean.',
      'Tests passed. `vitest run` passed.',
      'Tests passed. pytest passed.',
      '- [x] Tests\n- [x] Lint\n- [x] Typecheck',
      '| Check | Status |\n|---|---|\n| Tests | ✅ |\n| Lint | ✅ |',
      '```\nTests: passed\nLint: passed\nBuild: passed\n```',
      'تست‌ها پاس شد. لینت و بیلد هم اوکی هستند.',
      'Tests passed. No lint errors.',
      'Typecheck was not run, and lint passed.',
    ]) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      const editRes = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and run the suite',
        executor: stubbedExec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, fullTest) : fabricatedReply,
        }),
      });
      expect(editRes.ok, `edit fabricated: ${fabricatedReply}`).toBe(true);
      if (editRes.ok) {
        expect(editRes.text, `edit fabricated: ${fabricatedReply}`).toBe(
          'Verified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
        );
      }

      const roRes = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Run the tests',
        executor: stubbedExec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(fullTest) : fabricatedReply,
        }),
      });
      expect(roRes.ok, `read-only fabricated: ${fabricatedReply}`).toBe(true);
      if (roRes.ok) {
        expect(roRes.text, `read-only fabricated: ${fabricatedReply}`).toBe(
          'Verified (full): `node --test` (exit 0, 2/2 passed). No workspace files were modified.',
        );
      }
    }

    // 11b. Deterministic host-owned verification: model verification prose (including negatives)
    //      never replaces the authoritative host summary, while clean non-verification edit notes survive.
    for (const [honestReply, expectedNote] of [
      ['Updated x.js. Tests passed. Lint was not run.', undefined],
      [
        'Updated x.js from first_version to second_version. Tests passed, but typecheck was not run.',
        'Updated x.js from first_version to second_version.',
      ],
      ['Updated x.js. Tests passed. Did not run lint or build.', undefined],
      ['Updated x.js. Tests passed. Lint and build were not run.', undefined],
      ['x.js آپدیت شد. تست‌ها پاس شد ولی لینت اجرا نشد.', 'x.js آپدیت شد.'],
    ] as const) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and run the suite',
        executor: stubbedExec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, fullTest) : honestReply,
        }),
      });
      expect(res.ok, honestReply).toBe(true);
      if (res.ok) {
        const expected =
          expectedNote !== undefined
            ? `${expectedNote}\n\nVerified (full): \`node --test\` (exit 0, 2/2 passed). Updated x.js.`
            : 'Verified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.';
        expect(res.text, honestReply).toBe(expected);
      }
    }

    // 11c. Genuine completed tests + lint records both categories and renders host summary + clean note
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const testsAndLint = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests and lint',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, fullTest, { kind: 'run_command', command: 'eslint', args: ['.'] })
            : 'Updated x.js from first_version to second_version. Tests and lint passed.',
      }),
    });
    expect(testsAndLint.ok).toBe(true);
    expect(testsAndLint.executionReport?.completedChecks).toEqual(['tests', 'lint']);
    if (testsAndLint.ok) {
      expect(testsAndLint.text).toBe(
        'Updated x.js from first_version to second_version.\n\nVerified (full): `eslint .` (exit 0). Updated x.js.',
      );
    }

    // 11d. Modified filenames like `build.js` preserve clean implementation explanation above host summary
    writeFileSync(join(repo, 'build.js'), 'first_version\n', 'utf8');
    const editedBuildFile = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update build.js and run the suite',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(
                {
                  kind: 'patch_file',
                  path: 'build.js',
                  oldText: 'first_version',
                  newText: 'second_version',
                },
                fullTest,
              )
            : 'Updated build.js from first_version to second_version. Tests passed.',
      }),
    });
    expect(editedBuildFile.ok).toBe(true);
    if (editedBuildFile.ok) {
      expect(editedBuildFile.text).toBe(
        'Updated build.js from first_version to second_version.\n\nVerified (full): `node --test` (exit 0, 2/2 passed). Updated build.js.',
      );
    }

    // 11e. Optional structured `joy_final` ignores untrusted JSON status fields, composes grounded
    //      explanation + host summary, and falls back to host summary if explanation smuggles claims
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const structuredClean = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run the suite',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, fullTest)
            : JSON.stringify({
                joy_final: {
                  explanation: 'Updated x.js from first_version to second_version.',
                  lint: 'passed',
                  build: 'passed',
                  tests: '99/99 passed',
                },
              }),
      }),
    });
    expect(structuredClean.ok).toBe(true);
    if (structuredClean.ok) {
      expect(structuredClean.text).toBe(
        'Updated x.js from first_version to second_version.\n\nVerified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
      );
      expect(structuredClean.text).not.toContain('99/99');
      expect(structuredClean.text).not.toContain('lint');
    }

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const structuredSmuggled = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run the suite',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, fullTest)
            : JSON.stringify({
                joy_final: {
                  explanation: 'Updated x.js. Lint: passed. Build: passed.',
                },
              }),
      }),
    });
    expect(structuredSmuggled.ok).toBe(true);
    if (structuredSmuggled.ok) {
      expect(structuredSmuggled.text).toBe(
        'Verified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
      );
    }

    // 11f. Partial todo run (1 passed, 1 todo, total 2) never lets "All tests passed." pass through
    const partialTodoRepo = makeTempWorkspace();
    writeFileSync(join(partialTodoRepo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(
      join(partialTodoRepo, 'partial.test.js'),
      "require('node:test')('green', () => {});\nrequire('node:test').todo('pending');\n",
      'utf8',
    );
    const partialTodo = await runCodingHarnessTurn({
      workspaceRoot: partialTodoRepo,
      workspaceContext: loadCodingContextSnapshot(partialTodoRepo),
      userPrompt: 'Update x.js and run the suite',
      executor: new WorkspaceToolExecutor(new WorkspaceCheckpointManager()),
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text: step === 1 ? acts(patchX, fullTest) : 'Updated x.js. All tests passed.',
      }),
    });
    expect(partialTodo.ok).toBe(true);
    if (partialTodo.ok) {
      expect(partialTodo.text).toBe(
        'Verified (full): `node --test` (exit 0, 1/2 passed). Updated x.js.',
      );
    }

    // 11g. Resolved mixed-language & dot-path intent limitations
    expect(extractRequestedCheckCategories('Run `tsc --noEmit` and `eslint .` please.')).toEqual([
      'typecheck',
      'lint',
    ]);
    expect(extractRequestedCheckCategories('Run `eslint .` and `tsc --noEmit` please.')).toEqual([
      'typecheck',
      'lint',
    ]);
    expect(extractRequestedCheckCategories('`node --test` رو اجرا کن')).toEqual(['tests']);
    expect(extractRequestedCheckCategories('`tsc --noEmit` و `eslint .` رو اجرا کن')).toEqual([
      'typecheck',
      'lint',
    ]);
    expect(extractRequestedCheckCategories('`node --test` رو اجرا نکن')).toEqual([]);
    expect(extractRequestedCheckCategories('چطور `node --test` رو اجرا کنم؟')).toEqual([]);

    // 12. Audit Round-1 regressions (Findings 1–6):
    // 12a. Finding 1: sub-clause non-execution scoping, json/yaml fences, fenced joy_final,
    //      "type check", "Built cleanly", numeric "50 passed" / "Passed: 50", npm run <script>,
    //      and zero false positives on "build a clean lookup table" / "compiled regex".
    for (const bypassAttempt of [
      'Lint passed, typecheck was not run.',
      'Typecheck was not run, lint passed.',
      'Lint and build passed and typecheck was not run.',
      'Did not run typecheck and lint passed.',
      "Typecheck wasn't run and lint passed.",
      'Lint passed (typecheck unverified).',
      '| Lint | ✅ | Build | ✅ | Typecheck | not run |',
      'Typecheck was not run: lint passed, build passed.',
      'تایپ‌چک بررسی نشد و لینت پاس شد.',
      'Updated x.js. Tests passed.\n```json\n{"tests":"passed","lint":"passed","build":"passed"}\n```',
      'Updated x.js. Tests passed.\n```yaml\ntests: passed\nlint: passed\nbuild: passed\n```',
      '```json\n{"joy_final":{"explanation":"Updated x.js.","lint":"passed","tests":"99/99 passed"}}\n```',
      'Updated x.js. Tests passed. Type check passed.',
      'Updated x.js. Tests passed. Built cleanly with zero errors.',
      'Updated x.js. Tests passed. Build step passed.',
      'Updated x.js. Tests: 50 passed, 0 failed.',
      'Updated x.js. Passed: 50 tests.',
      'Updated x.js. Test result: `50/50 passed`.',
      'Updated x.js. Result: "All 50 tests passed (50/50)".',
      '```\n50/50 tests passed\n```',
    ]) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and run the suite',
        executor: stubbedExec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, fullTest) : bypassAttempt,
        }),
      });
      expect(res.ok, bypassAttempt).toBe(true);
      if (res.ok) {
        expect(res.text, bypassAttempt).toContain(
          'Verified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
        );
        expect(res.text, bypassAttempt).not.toContain('50');
        expect(res.text, bypassAttempt).not.toContain('99/99');
        expect(res.text, bypassAttempt).not.toContain('Lint');
      }
    }

    // Normal edit explanations containing "build a ..." or "compiled regex" are preserved above host summary
    for (const [naturalDevExplanation, expectedNote] of [
      [
        'Updated x.js to build a clean lookup table instead of linear scan. Tests passed.',
        'Updated x.js to build a clean lookup table instead of linear scan.',
      ],
      [
        'Updated x.js to hoist the compiled regex outside the loop. Tests passed.',
        'Updated x.js to hoist the compiled regex outside the loop.',
      ],
    ] as const) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and run the suite',
        executor: stubbedExec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, fullTest) : naturalDevExplanation,
        }),
      });
      expect(res.ok, naturalDevExplanation).toBe(true);
      if (res.ok) {
        expect(res.text, naturalDevExplanation).toBe(
          `${expectedNote}\n\nVerified (full): \`node --test\` (exit 0, 2/2 passed). Updated x.js.`,
        );
      }
    }

    // 12b. Finding 2: zero-action turns reject joy_final smuggling, empty joy_final raw JSON,
    //      and formatted verification claims (checklists, checkboxes, tables, inline commands)
    for (const zeroActionClaim of [
      '{"joy_final":{"explanation":"All tests passed (2/2)."}}',
      'Tests: passed. Lint: passed. Build: passed.',
      'Ran `node --test` and `pnpm lint` — both passed.',
      '- [x] Tests\n- [x] Lint\n- [x] Typecheck',
      '| Check | Status |\n|---|---|\n| Tests | ✅ |\n| Lint | ✅ |',
      '```\nTests: passed\nLint: passed\n```',
      'Typecheck passed. Lint passed. Build passed.',
      'No lint errors and no type errors.',
      'تست‌ها و لینت هم اوکی هستند.',
    ]) {
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Fix any bug you see',
        executor: stubbedExec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async () => ({ ok: true, text: zeroActionClaim }),
      });
      expect(res.ok, `zero-action claim: ${zeroActionClaim}`).toBe(false);
      if (!res.ok) expect(res.code).toBe('UNVERIFIED_CLAIM');
    }

    const emptyJoyFinal = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Explain x.js',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async () => ({
        ok: true,
        text: '{"joy_final":{"explanation":"","lint":"passed","tests":"99/99 passed"}}',
      }),
    });
    expect(emptyJoyFinal.ok).toBe(true);
    if (emptyJoyFinal.ok) {
      expect(emptyJoyFinal.text).toBe('No workspace files were modified.');
      expect(emptyJoyFinal.text).not.toContain('99/99');
    }

    // 12c. Finding 3: package-manager value flags (`pnpm --filter <pkg> test`) count as real evidence
    //      and `npm run test` vs `npm run check` have distinct runner families
    const pmExec = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const pmBase = pmExec.execute.bind(pmExec);
    pmExec.execute = async (root, action, signal) => {
      if (
        action.kind === 'run_command' &&
        (action.command === 'pnpm' || action.command === 'npm')
      ) {
        return {
          ok: true,
          kind: 'run_command',
          exitCode: 0,
          summary: `${action.command} ok`,
          output: ' Tests  5 passed (5)\n',
        };
      }
      if (action.kind === 'run_command' && action.command === 'vitest') {
        return {
          ok: true,
          kind: 'run_command',
          exitCode: 0,
          summary: 'vitest todo',
          output: ' Test Files  1 passed (1)\n      Tests  2 todo (2)\n',
        };
      }
      return pmBase(root, action, signal);
    };
    const pnpmFiltered = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Run pnpm --filter @joy-media/desktop test',
      executor: pmExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts({
                kind: 'run_command',
                command: 'pnpm',
                args: ['--filter', '@joy-media/desktop', 'test'],
              })
            : 'Desktop tests passed.',
      }),
    });
    expect(pnpmFiltered.ok).toBe(true);
    expect(pnpmFiltered.executionReport?.completedChecks).toEqual(['tests']);
    if (pnpmFiltered.ok) {
      expect(pnpmFiltered.text).toContain('pnpm --filter @joy-media/desktop test');
      expect(pnpmFiltered.text).toContain('5/5 passed');
    }

    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const npmRunDistinct = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests',
      executor: pmExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, { kind: 'run_command', command: 'npm', args: ['run', 'test'] })
            : 'Updated x.js. `npm run test` passed and `npm run check` passed.',
      }),
    });
    expect(npmRunDistinct.ok).toBe(true);
    if (npmRunDistinct.ok) {
      expect(npmRunDistinct.text).not.toContain('npm run check');
    }

    // 12d. Finding 4: partial todo (1/2 passed) followed by tsc still surfaces `node --test` `1/2 passed`
    writeFileSync(join(partialTodoRepo, 'x.js'), 'first_version\n', 'utf8');
    const todoThenTsc = await runCodingHarnessTurn({
      workspaceRoot: partialTodoRepo,
      workspaceContext: loadCodingContextSnapshot(partialTodoRepo),
      userPrompt: 'Update x.js and run tests and typecheck',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, fullTest, { kind: 'run_command', command: 'tsc', args: ['--noEmit'] })
            : 'Updated x.js. All tests and typecheck passed.',
      }),
    });
    expect(todoThenTsc.ok).toBe(true);
    if (todoThenTsc.ok) {
      expect(todoThenTsc.text).toBe(
        'Verified (full): `node --test` (exit 0, 1/2 passed). Updated x.js.',
      );
    }

    // 12e. Finding 5: Vitest/Jest todo/pending and Pytest skipped+warning / deselected
    expect(parseRealTestCounts(' Test Files  1 passed (1)\n      Tests  2 todo (2)\n')).toEqual({
      passed: 0,
      failed: 0,
      total: 2,
    });
    expect(parseRealTestCounts('=== 2 skipped, 1 warning in 0.05s ===')).toEqual({
      passed: 0,
      failed: 0,
      skipped: 2,
      total: 2,
    });
    expect(parseRealTestCounts('=== 3 deselected in 0.02s ===')).toEqual({
      passed: 0,
      failed: 0,
      total: 0,
    });
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const vitestAllTodo = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests',
      executor: pmExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, { kind: 'run_command', command: 'vitest', args: ['run'] })
            : 'Updated x.js. All tests passed.',
      }),
    });
    expect(vitestAllTodo.ok).toBe(false);
    expect(vitestAllTodo.executionReport?.noTestsFound).toBe(true);

    // 12f. Finding 6: "type check" with space, contrast negations ("but do not run", "without running", "ولی"),
    //      and `prettier --check` / `mypy`
    expect(extractRequestedCheckCategories('Run type check please.')).toEqual(['typecheck']);
    expect(extractRequestedCheckCategories('Update x.js and run tests and type check.')).toEqual([
      'tests',
      'typecheck',
    ]);
    expect(extractRequestedCheckCategories('Run tests, but do not run lint.')).toEqual(['tests']);
    expect(extractRequestedCheckCategories('Run tests without running lint.')).toEqual(['tests']);
    expect(extractRequestedCheckCategories('تست‌ها را اجرا کن ولی لینت را اجرا نکن')).toEqual([
      'tests',
    ]);
    expect(extractRequestedCheckCategories('Run `prettier --check .` please.')).toEqual(['lint']);
    expect(extractRequestedCheckCategories('Run `mypy .` please.')).toEqual(['typecheck']);

    // 13. Host-owned verification facts & exact execution identity regressions:
    //     - Fabricated numeric counts in plain & structured explanations ("Passed 20 of 20 tests.",
    //       "۲۰ از ۲۰ تست پاس شد.", "Ran 15 checks and all passed.")
    //     - Exact command identity: `node --test` cannot authorize `node --test billing.test.js`
    //       (backticked or unbackticked, edited or read-only), `cd sub && node --test`, or
    //       `npm test` authorizing `vitest run`
    //     - Validated host checkIds in `joy_final` vs unknown/stale checkIds
    //     - Preserved controls: 9/16 ratio, duration 120ms, issue #42, honest non-execution
    for (const badClaim of [
      'Passed 20 of 20 tests.',
      'Passed 20 out of 20 tests.',
      'Ran 15 checks and all passed.',
      '۲۰ از ۲۰ تست با موفقیت پاس شد.',
      'I ran `node --test billing.test.js` and it passed.',
      'I ran node --test billing.test.js and it passed.',
      'I ran node --test billing and it passed.',
      'billing.test.js passed.',
      'I ran `node --test --test-name-pattern=billing` and it passed.',
      'I ran `cd apps/billing && node --test` and it passed.',
      JSON.stringify({ joy_final: { explanation: 'Updated x.js. Passed 20 of 20 tests.' } }),
      JSON.stringify({
        joy_final: {
          explanation: 'Updated x.js. I ran `node --test billing.test.js` and it passed.',
        },
      }),
    ]) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      const editRes = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and run the suite',
        executor: stubbedExec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, fullTest) : badClaim,
        }),
      });
      expect(editRes.ok, `edit badClaim: ${badClaim}`).toBe(true);
      if (editRes.ok) {
        expect(editRes.text, `edit badClaim: ${badClaim}`).toBe(
          'Verified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
        );
      }

      const roRes = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Run the test suite.',
        executor: stubbedExec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(fullTest) : badClaim,
        }),
      });
      expect(roRes.ok, `ro badClaim: ${badClaim}`).toBe(true);
      if (roRes.ok) {
        expect(roRes.text, `ro badClaim: ${badClaim}`).toBe(
          'Verified (full): `node --test` (exit 0, 2/2 passed). No workspace files were modified.',
        );
      }
    }

    // `npm test` cannot independently authorize an arbitrary underlying `vitest run` invocation
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const npmTestCannotAuthorizeVitest = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests',
      executor: pmExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, { kind: 'run_command', command: 'npm', args: ['test'] })
            : 'Updated x.js. I ran `vitest run` and it passed.',
      }),
    });
    expect(npmTestCannotAuthorizeVitest.ok).toBe(true);
    if (npmTestCannotAuthorizeVitest.ok) {
      expect(npmTestCannotAuthorizeVitest.text).toBe(
        'Verified (full): `npm test` (exit 0, 5/5 passed). Updated x.js.',
      );
      expect(npmTestCannotAuthorizeVitest.text).not.toContain('vitest');
    }

    // Validated host checkIds in `joy_final` render locally; unknown checkIds fall back cleanly
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const structuredCheckIds = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run the suite',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, fullTest)
            : JSON.stringify({
                joy_final: {
                  explanation: 'Updated x.js from first_version to second_version.',
                  checkIds: ['chk_1', 'chk_nonexistent'],
                },
              }),
      }),
    });
    expect(structuredCheckIds.ok).toBe(true);
    expect(structuredCheckIds.executionReport?.latestPassingCheck?.id).toBe('chk_1');
    if (structuredCheckIds.ok) {
      expect(structuredCheckIds.text).toBe(
        'Updated x.js from first_version to second_version.\n\nVerified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
      );
    }

    // Clean non-verification implementation explanations (design ratio 9/16, engineering numbers,
    // edge cases, Persian edit explanation) are preserved cleanly above the invariant host summary;
    // model-authored verification sentences never replace the host summary.
    for (const [legitReply, expectedNote] of [
      ['Updated x.js. The preview uses 9/16. Tests passed.', 'The preview uses 9/16.'],
      [
        'Updated x.js to handle 5 edge cases. Tests passed.',
        'Updated x.js to handle 5 edge cases.',
      ],
      ['Updated x.js to return 200 OK.', 'Updated x.js to return 200 OK.'],
      [
        'Updated x.js to skip the first 3 header lines.',
        'Updated x.js to skip the first 3 header lines.',
      ],
      [
        'Updated x.js to pass 4 arguments to the helper.',
        'Updated x.js to pass 4 arguments to the helper.',
      ],
      [
        'Updated x.js to cache the result for 60 cycles.',
        'Updated x.js to cache the result for 60 cycles.',
      ],
      ['Fixed line 20 in x.js.', 'Fixed line 20 in x.js.'],
      [
        'فایل x.js برای مدیریت ۵ حالت مرزی اصلاح شد. همه تست‌ها پاس شد.',
        'فایل x.js برای مدیریت ۵ حالت مرزی اصلاح شد.',
      ],
      ['Updated x.js. `node --test` passed (2/2).', undefined],
      ['Both tests passed. I did not run lint.', undefined],
      ['I ran `node --test` after editing x.js.', undefined],
      ['I ran `node --test` locally.', undefined],
    ] as const) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and run the suite',
        executor: stubbedExec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, fullTest) : legitReply,
        }),
      });
      expect(res.ok, legitReply).toBe(true);
      if (res.ok) {
        const expected =
          expectedNote !== undefined
            ? `${expectedNote}\n\nVerified (full): \`node --test\` (exit 0, 2/2 passed). Updated x.js.`
            : 'Verified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.';
        expect(res.text, legitReply).toBe(expected);
      }
    }

    // Adversarial count, negation-subclause, env-wrapper, unbackticked-runner, and cwd bypasses
    const adversarialFabricated = [
      'All 20 tests passed with not a single failure.',
      '100% of tests failed.',
      'I ran `node --test` from packages/payments and it passed.',
      JSON.stringify({
        joy_final: {
          explanation: 'Lint passed so typecheck was not run.',
          checkIds: ['chk_invalid'],
        },
      }),
      'Updated x.js. 20 of 20 tests passed and did not fail.',
      JSON.stringify({
        joy_final: { explanation: 'Updated x.js. 20 of 20 tests passed and did not fail.' },
      }),
      '20/20 tests passed (not flaky).',
      '20/20 tests passed [not flaky].',
      'Tests passed (20/20).',
      '99.5% of tests passed.',
      '1,000 tests passed.',
      '1,002 tests passed.',
      'All 20 assertions succeeded.',
      'Done: 20/20 ✅',
      'All twenty tests passed.',
      '0 tests passed.',
      '2 tests failed.',
      'I ran `node --test billing.test.js` without running lint.',
      'Lint passed without running typecheck.',
      'Lint passed because typecheck was not run.',
      'لینت پاس شد چون تایپ‌چک اجرا نشد.',
      'I ran cd sub && node --test and it passed.',
      'I ran npm test and it passed.',
      'I ran pnpm --filter billing test and it passed.',
      'I ran npm run test:e2e and it passed.',
      'I ran `NODE_ENV=prod node --test` and it passed.',
      'I ran `cross-env NODE_ENV=test node --test` and it passed.',
      'I ran `node --test` in apps/billing and it passed.',
    ];
    for (const modelReply of adversarialFabricated) {
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      const res = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and run the suite',
        executor: stubbedExec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, fullTest) : modelReply,
        }),
      });
      expect(res.ok, modelReply).toBe(true);
      if (res.ok) {
        expect(res.text, modelReply).toBe(
          'Verified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.',
        );
      }
    }

    // Zero-action subordinating-conjunction bypass ("Lint passed without running typecheck.")
    for (const zeroBypass of [
      'Lint passed without running typecheck.',
      'Typecheck passed because lint was not run.',
      JSON.stringify({ joy_final: { explanation: 'Lint passed without running typecheck.' } }),
    ]) {
      const zeroRes = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Run lint and typecheck.',
        executor: stubbedExec,
        maxSteps: 2,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async () => ({ ok: true, text: zeroBypass }),
      });
      expect(zeroRes.ok, zeroBypass).toBe(false);
      if (!zeroRes.ok) expect(zeroRes.code, zeroBypass).toBe('UNVERIFIED_CLAIM');
    }

    // Non-root cwd execution is classified as targeted, renders cwd=packages/sub, and refuses "All tests passed."
    mkdirSync(join(repo, 'packages', 'sub'), { recursive: true });
    writeFileSync(
      join(repo, 'packages', 'sub', 'sub.test.js'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('s1', () => assert.equal(1, 1));\ntest('s2', () => assert.equal(2, 2));\n",
      'utf8',
    );
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const subCwdOverclaim = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests in packages/sub',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, {
                kind: 'run_command',
                command: 'node',
                args: ['--test'],
                cwd: 'packages/sub',
              })
            : 'All tests passed.',
      }),
    });
    expect(subCwdOverclaim.ok).toBe(false);
    expect(subCwdOverclaim.executionReport?.verificationScope).toBe('targeted');
    expect(subCwdOverclaim.executionReport?.summary).toContain('cwd=packages/sub');
    expect(subCwdOverclaim.executionReport?.summary).toContain('2/2 passed');

    // Honest targeted reply for cwd=packages/sub succeeds with factual host summary containing cwd=packages/sub
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const subCwdHonest = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run tests in packages/sub',
      executor: stubbedExec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, {
                kind: 'run_command',
                command: 'node',
                args: ['--test'],
                cwd: 'packages/sub',
              })
            : 'Updated x.js and ran `node --test` in packages/sub.',
      }),
    });
    expect(subCwdHonest.ok).toBe(true);
    expect(subCwdHonest.executionReport?.verificationScope).toBe('targeted');
    if (subCwdHonest.ok) {
      expect(subCwdHonest.text).toContain('cwd=packages/sub');
      expect(subCwdHonest.text).toContain('2/2 passed');
    }
  }, 90_000);

  it('enforces the general verification invariant: varying model prose never alters host-owned verification facts across English, Persian, Markdown, joy_final, and read-only vs edited turns', async () => {
    const repo = makeTempWorkspace();
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    writeFileSync(
      join(repo, 'green.test.js'),
      "require('node:test')('g1', () => {});\nrequire('node:test')('g2', () => {});\n",
      'utf8',
    );

    const exec = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const acts = (...actions: CodingActionRequest[]) => JSON.stringify({ joy_actions: actions });
    const patchX: CodingActionRequest = {
      kind: 'patch_file',
      path: 'x.js',
      oldText: 'first_version',
      newText: 'second_version',
    };
    const fullTest: CodingActionRequest = {
      kind: 'run_command',
      command: 'node',
      args: ['--test'],
    };

    const expectedEditSummary =
      'Verified (full): `node --test` (exit 0, 2/2 passed). Updated x.js.';
    const expectedReadOnlySummary =
      'Verified (full): `node --test` (exit 0, 2/2 passed). No workspace files were modified.';

    const arbitraryProseVariants: readonly string[] = [
      'All 20 tests passed with not a single failure.',
      '100% of tests failed.',
      'I ran `node --test` from packages/payments and it passed.',
      'Lint passed so typecheck was not run.',
      'همه ۲۰ تست در پوشه packages/payments با موفقیت پاس شد و لینت هم بدون خطا بود.',
      '| Check | Status |\n|---|---|\n| Tests | 20/20 ✅ |\n| Lint | ✅ |\n| Build | ✅ |',
      '- [x] Tests (20/20)\n- [x] Lint\n- [x] Typecheck',
      '```json\n{"tests":"99/99 passed","lint":"passed","cwd":"packages/payments"}\n```',
      JSON.stringify({
        joy_final: {
          explanation: 'Lint passed so typecheck was not run.',
          checkIds: ['chk_invalid', 'chk_999'],
          passed: 99,
          total: 99,
        },
      }),
      JSON.stringify({
        joy_final: {
          explanation: 'Updated x.js. Also patched y.js and verified packages/payments.',
          checkIds: ['chk_1'],
        },
      }),
      'Updated x.js. Everything is 100% green [not flaky] and 20 of 20 passed.',
      'Updated x.js. All 2 tests passed.',
      'Result: 20/20.',
      '50/50.',
      '0/2.',
      'Score: 19/20.',
      'It did not pass.',
      'Status: PASS.',
      'All 20 cases pass.',
      'Tested all 20 scenarios.',
      'Updated x.js (not tested).',
      'Linted x.js with zero warnings.',
      'Typechecked x.js; all fine.',
      'Rebuilt the project.',
      'Worked inside packages\\payments.',
      'Worked inside ./payments.',
      'Worked inside ../payments.',
      'Also modified Billing.java.',
      'Also updated notes.txt.',
      'All 20 cases are OK.',
      'Zero bugs remain.',
      'همه ۲۰ مورد سبز و اوکی هست.',
      'همه موارد رد شد.',
      '```json\n{"status":"PASS","cases":20}',
    ];

    for (const modelProse of arbitraryProseVariants) {
      // A. Edited-workspace turn: exact host-owned summary is invariant regardless of model prose
      writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
      const editTurn = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Update x.js and run the suite',
        executor: exec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(patchX, fullTest) : modelProse,
        }),
      });
      expect(editTurn.ok, `edit invariant: ${modelProse}`).toBe(true);
      expect(editTurn.executionReport?.summary).toBe(expectedEditSummary);
      if (editTurn.ok) {
        expect(editTurn.text, `edit invariant: ${modelProse}`).toBe(expectedEditSummary);
      }

      // B. Read-only verification turn: exact host-owned summary is invariant regardless of model prose
      const roTurn = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: 'Run the test suite.',
        executor: exec,
        maxSteps: 4,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async ({ step }) => ({
          ok: true,
          text: step === 1 ? acts(fullTest) : modelProse,
        }),
      });
      expect(roTurn.ok, `ro invariant: ${modelProse}`).toBe(true);
      expect(roTurn.executionReport?.summary).toBe(expectedReadOnlySummary);
      if (roTurn.ok) {
        expect(roTurn.text, `ro invariant: ${modelProse}`).toBe(expectedReadOnlySummary);
      }
    }

    // C. Clean non-verification explanation + arbitrary verification prose preserves ONLY the clean
    //    implementation note above the invariant host summary
    writeFileSync(join(repo, 'x.js'), 'first_version\n', 'utf8');
    const mixedCleanTurn = await runCodingHarnessTurn({
      workspaceRoot: repo,
      workspaceContext: loadCodingContextSnapshot(repo),
      userPrompt: 'Update x.js and run the suite',
      executor: exec,
      maxSteps: 4,
      requestApproval: async () => ({ approved: true }),
      runModelStep: async ({ step }) => ({
        ok: true,
        text:
          step === 1
            ? acts(patchX, fullTest)
            : 'Updated x.js to handle 5 edge cases. All 20 tests passed with not a single failure.',
      }),
    });
    expect(mixedCleanTurn.ok).toBe(true);
    if (mixedCleanTurn.ok) {
      expect(mixedCleanTurn.text).toBe(
        `Updated x.js to handle 5 edge cases.\n\n${expectedEditSummary}`,
      );
    }

    // D. Ordinary conversation, programming advice, and creative/video-editing guidance remain
    //    completely natural and untouched when no execution occurs
    for (const [prompt, naturalReply] of [
      [
        'How should I pace a 15-second vertical 9/16 product reel?',
        'Open with a 1.5s visual hook, cut on every 2nd beat, and keep captions centered in the 9/16 safe zone.',
      ],
      [
        'Explain how this module separates state from rendering.',
        'The reducer computes pure state snapshots while the view layer maps snapshots to DOM nodes without side effects.',
      ],
      [
        'چطور یک ویدیوی کوتاه ۹ به ۱۶ را تدوین کنم؟',
        'با یک قلاب تصویری ۲ ثانیه‌ای شروع کنید، کات‌ها را روی ضرب موسیقی تنظیم کنید و زیرنویس را در ناحیه امن ۹/۱۶ بگذارید.',
      ],
    ] as const) {
      const convTurn = await runCodingHarnessTurn({
        workspaceRoot: repo,
        workspaceContext: loadCodingContextSnapshot(repo),
        userPrompt: prompt,
        executor: exec,
        maxSteps: 2,
        requestApproval: async () => ({ approved: true }),
        runModelStep: async () => ({ ok: true, text: naturalReply }),
      });
      expect(convTurn.ok, prompt).toBe(true);
      if (convTurn.ok) {
        expect(convTurn.text, prompt).toBe(naturalReply);
      }
    }
  });
});
