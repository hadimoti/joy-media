import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256Text, WorkspaceCheckpointManager } from './checkpoints.js';
import {
  buildStepPromptForMode,
  CodingContextLedger,
  createStepToolEntry,
  DEFAULT_CODING_HISTORY_MAX_BYTES,
} from './context-window.js';
import { loadCodingContextSnapshot, loadCodingContextSnapshotAsync } from './workspace-boundary.js';
import { BoundedRollingOutputBuffer, WorkspaceToolExecutor } from './workspace-tools.js';

const tempDirs: string[] = [];

function makeTempWorkspace(prefix = 'joy-io-ctx-test-'): string {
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

describe('workspace search & file listing beyond 600 files with pagination', () => {
  it('finds BOTH first and last markers across 606 files and paginates deterministically without silent truncation', async () => {
    const repo = makeTempWorkspace('joy-606-');
    mkdirSync(join(repo, 'src'), { recursive: true });
    for (let i = 1; i <= 606; i += 1) {
      const padded = String(i).padStart(4, '0');
      const marker =
        i === 1
          ? 'FIRST_MARKER_0001'
          : i === 606
            ? 'LAST_MARKER_0606'
            : i % 30 === 0
              ? `PAGED_TOKEN_${padded}`
              : `filler_${padded}`;
      writeFileSync(
        join(repo, 'src', `file_${padded}.ts`),
        `export const v${padded} = "${marker}";\n`,
        'utf8',
      );
    }
    // Add a binary file and a sensitive .env file to verify clean skipping + reporting.
    writeFileSync(
      join(repo, 'src', 'image.bin'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
    );
    writeFileSync(join(repo, '.env'), 'SECRET_TOKEN=LAST_MARKER_0606\n', 'utf8');

    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());

    // Measure event-loop responsiveness while scanning 606 files asynchronously.
    let timerFiredDuringScan = false;
    const timer = setTimeout(() => {
      timerFiredDuringScan = true;
    }, 0);

    const [firstSearch, lastSearch] = await Promise.all([
      executor.execute(repo, { kind: 'search_text', query: 'FIRST_MARKER_0001', path: '.' }),
      executor.execute(repo, { kind: 'search_text', query: 'LAST_MARKER_0606', path: '.' }),
    ]);
    clearTimeout(timer);

    expect(timerFiredDuringScan).toBe(true);
    expect(firstSearch.ok).toBe(true);
    expect(firstSearch.output).toContain('src/file_0001.ts:1:');
    expect(firstSearch.output).toContain('FIRST_MARKER_0001');
    expect(firstSearch.scannedFiles).toBe(606);
    expect(firstSearch.skippedFiles).toBe(1); // image.bin
    expect(firstSearch.summary).toContain('skipped 1');
    expect(firstSearch.output).toContain('1 binary');

    expect(lastSearch.ok).toBe(true);
    expect(lastSearch.output).toContain('src/file_0606.ts:1:');
    expect(lastSearch.output).toContain('LAST_MARKER_0606');
    expect(lastSearch.output).not.toContain('.env');
    expect(lastSearch.truncated).toBe(false);
    expect(lastSearch.hasMore).toBe(false);

    // Paginated search_text: 20 files match PAGED_TOKEN_ (30, 60, ..., 600).
    const page1 = await executor.execute(repo, {
      kind: 'search_text',
      query: 'PAGED_TOKEN_',
      maxResults: 7,
      offset: 0,
    });
    expect(page1.ok).toBe(true);
    expect(page1.truncated).toBe(true);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBe(7);
    expect(page1.summary).toContain('offset=7');
    expect(page1.output).toContain('offset=7');

    const page2 = await executor.execute(repo, {
      kind: 'search_text',
      query: 'PAGED_TOKEN_',
      maxResults: 7,
      offset: page1.nextOffset,
    });
    expect(page2.ok).toBe(true);
    expect(page2.hasMore).toBe(true);
    expect(page2.nextOffset).toBe(14);

    const page3 = await executor.execute(repo, {
      kind: 'search_text',
      query: 'PAGED_TOKEN_',
      maxResults: 7,
      offset: page2.nextOffset,
    });
    expect(page3.ok).toBe(true);
    expect(page3.hasMore).toBe(false);
    expect(page3.truncated).toBe(false);
    expect(page3.nextOffset).toBeUndefined();

    const extractMatches = (out: string): string[] =>
      out.split('\n').filter((line) => line.startsWith('src/file_'));
    const combinedMatches = [
      ...extractMatches(page1.output),
      ...extractMatches(page2.output),
      ...extractMatches(page3.output),
    ];
    expect(combinedMatches).toHaveLength(20);
    expect(new Set(combinedMatches).size).toBe(20);

    // Paginated list_files across all 607 non-sensitive files (606 .ts + 1 image.bin).
    const list1 = await executor.execute(repo, {
      kind: 'list_files',
      path: 'src',
      maxResults: 250,
      offset: 0,
    });
    expect(list1.ok).toBe(true);
    expect(list1.hasMore).toBe(true);
    expect(list1.truncated).toBe(true);
    expect(list1.nextOffset).toBe(250);
    expect(list1.output).toContain('offset=250');

    const list2 = await executor.execute(repo, {
      kind: 'list_files',
      path: 'src',
      maxResults: 250,
      offset: list1.nextOffset,
    });
    expect(list2.ok).toBe(true);
    expect(list2.hasMore).toBe(true);
    expect(list2.nextOffset).toBe(500);

    const list3 = await executor.execute(repo, {
      kind: 'list_files',
      path: 'src',
      maxResults: 250,
      offset: list2.nextOffset,
    });
    expect(list3.ok).toBe(true);
    expect(list3.hasMore).toBe(false);
    expect(list3.output).toContain('src/file_0606.ts');
  });

  it('supports searching large (> 300KB) text files and respects AbortSignal during search', async () => {
    const repo = makeTempWorkspace('joy-large-search-');
    const bigLines: string[] = [];
    for (let i = 1; i <= 4_500; i += 1) {
      bigLines.push(`const row_${i} = "${'x'.repeat(70)}";`);
    }
    bigLines.push('export const DEEP_NEEDLE = "FOUND_IN_350KB_FILE";');
    const raw = bigLines.join('\n') + '\n';
    expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(300 * 1024);
    writeFileSync(join(repo, 'AgentPanel.tsx'), raw, 'utf8');

    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const found = await executor.execute(repo, {
      kind: 'search_text',
      query: 'FOUND_IN_350KB_FILE',
    });
    expect(found.ok).toBe(true);
    expect(found.output).toContain('AgentPanel.tsx:4501:');

    const aborted = new AbortController();
    aborted.abort();
    const cancelRes = await executor.execute(
      repo,
      { kind: 'search_text', query: 'FOUND_IN_350KB_FILE' },
      aborted.signal,
    );
    expect(cancelRes.ok).toBe(false);
    expect(cancelRes.code).toBe('CANCELLED');
    expect(cancelRes.cancelled).toBe(true);
  });
});

describe('large text file range reads with exact whole-file SHA-256 and binary rejection', () => {
  it('range-reads lines 1-3 of a > 350KB text file, returns exact whole-file SHA-256, patches with expectedHash, and rejects binary files', async () => {
    const repo = makeTempWorkspace('joy-large-read-');
    const headerLines = [
      '// Header line 1: AgentPanel',
      'export const PANEL_VERSION = 1;',
      '// Header line 3',
    ];
    const bodyLines = Array.from(
      { length: 4_500 },
      (_, idx) => `export const line_${idx + 4} = "${'a'.repeat(72)}";`,
    );
    const fullContent = [...headerLines, ...bodyLines].join('\n') + '\n';
    expect(Buffer.byteLength(fullContent, 'utf8')).toBeGreaterThan(350 * 1024);
    const filePath = join(repo, 'AgentPanel.tsx');
    writeFileSync(filePath, fullContent, 'utf8');
    writeFileSync(join(repo, 'asset.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x1a]));

    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const expectedWholeHash = sha256Text(fullContent);

    const readRes = await executor.execute(repo, {
      kind: 'read_file',
      path: 'AgentPanel.tsx',
      startLine: 1,
      endLine: 3,
    });
    expect(readRes.ok).toBe(true);
    expect(readRes.fileHash).toBe(expectedWholeHash);
    expect(readRes.hasMore).toBe(true);
    expect(readRes.nextOffset).toBe(4);
    expect(readRes.output).toContain('1: // Header line 1: AgentPanel');
    expect(readRes.output).toContain('2: export const PANEL_VERSION = 1;');
    expect(readRes.output).toContain('3: // Header line 3');
    expect(readRes.output).not.toContain('4: export const line_4');

    // Patch using exact whole-file hash from the range read succeeds!
    const patchRes = await executor.execute(repo, {
      kind: 'patch_file',
      path: 'AgentPanel.tsx',
      oldText: 'export const PANEL_VERSION = 1;',
      newText: 'export const PANEL_VERSION = 2;',
      expectedHash: readRes.fileHash,
    });
    expect(patchRes.ok).toBe(true);
    expect(readFileSync(filePath, 'utf8')).toContain('export const PANEL_VERSION = 2;');

    // Re-using the old hash now fails with STALE_FILE.
    const staleRes = await executor.execute(repo, {
      kind: 'patch_file',
      path: 'AgentPanel.tsx',
      oldText: 'export const PANEL_VERSION = 2;',
      newText: 'export const PANEL_VERSION = 3;',
      expectedHash: readRes.fileHash,
    });
    expect(staleRes.ok).toBe(false);
    expect(staleRes.code).toBe('STALE_FILE');

    // Binary file rejected cleanly with BINARY_FILE.
    const binRes = await executor.execute(repo, {
      kind: 'read_file',
      path: 'asset.png',
    });
    expect(binRes.ok).toBe(false);
    expect(binRes.code).toBe('BINARY_FILE');
  });
});

describe('command output opening excerpt + true rolling tail across 100KB+ runs', () => {
  it('retains opening excerpt AND final diagnostic & exit code in BOTH run_command output AND job_tail on a 100,233+ char run', async () => {
    const repo = makeTempWorkspace('joy-rolling-tail-');
    writeFileSync(
      join(repo, 'noisy-fail.mjs'),
      [
        "console.log('OPENING_BANNER_START: suite initialized');",
        'const chunk = "NOISE_LINE_" + "x".repeat(88) + "\\n";',
        'for (let i = 0; i < 1050; i += 1) { process.stdout.write(chunk); }',
        "console.error('FINAL_DIAGNOSTIC_ERROR: AssertionError expected 80 to equal 120');",
        'process.exitCode = 1;',
      ].join('\n'),
      'utf8',
    );

    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const runRes = await executor.execute(repo, {
      kind: 'run_command',
      command: 'node',
      args: ['noisy-fail.mjs'],
    });

    expect(runRes.ok).toBe(false);
    expect(runRes.exitCode).toBe(1);
    expect(runRes.truncated).toBe(true);
    expect(runRes.jobId).toBeTruthy();
    expect(runRes.output).toContain('OPENING_BANNER_START: suite initialized');
    expect(runRes.output).toMatch(/\[\.\.\. \d+ chars omitted \.\.\.\]/);
    expect(runRes.output).toContain(
      'FINAL_DIAGNOSTIC_ERROR: AssertionError expected 80 to equal 120',
    );

    const tailRes = await executor.execute(repo, {
      kind: 'job_tail',
      jobId: runRes.jobId,
      lines: 20,
    });
    expect(tailRes.ok).toBe(true);
    expect(tailRes.exitCode).toBe(1);
    expect(tailRes.truncated).toBe(true);
    expect(tailRes.summary).toContain('exit=1');
    expect(tailRes.output).toContain(
      'FINAL_DIAGNOSTIC_ERROR: AssertionError expected 80 to equal 120',
    );
  });

  it('BoundedRollingOutputBuffer preserves exact head + tail without truncation under capacity and marks omitted chars over capacity', () => {
    const buf = new BoundedRollingOutputBuffer(20, 30);
    buf.append('HEAD_0123456789_ABCD'); // 20 chars
    buf.append('MIDDLE_0123456789_0123456789_0123456789'); // 39 chars
    buf.append('TAIL_END_DIAGNOSTIC_1234567890'); // 30 chars
    expect(buf.truncated).toBe(true);
    expect(buf.omittedChars).toBe(39);
    const formatted = buf.format();
    expect(formatted).toContain('HEAD_0123456789_ABCD');
    expect(formatted).toContain('[... 39 chars omitted ...]');
    expect(formatted).toContain('TAIL_END_DIAGNOSTIC_1234567890');
    expect(buf.getTail(30)).toBe('TAIL_END_DIAGNOSTIC_1234567890');
  });
});

describe('shared per-canonical-root write lock and abort propagation', () => {
  it('serializes concurrent mutations across two WorkspaceToolExecutor instances targeting the same root while distinct folders run concurrently', async () => {
    const repoA = makeTempWorkspace('joy-lock-a-');
    const repoB = makeTempWorkspace('joy-lock-b-');

    const exec1 = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const exec2 = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());

    const events: string[] = [];
    const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

    // Same root across two distinct executor instances -> MUST NOT overlap!
    const p1 = exec1.runSerializedMutation(repoA, async () => {
      events.push('A1-start');
      await sleep(60);
      events.push('A1-end');
      return 'one';
    });
    const p2 = exec2.runSerializedMutation(repoA, async () => {
      events.push('A2-start');
      await sleep(20);
      events.push('A2-end');
      return 'two';
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1, r2]).toEqual(['one', 'two']);
    expect(events).toEqual(['A1-start', 'A1-end', 'A2-start', 'A2-end']);

    // Distinct folders -> MUST run concurrently (overlap)!
    let activeCount = 0;
    let maxConcurrency = 0;
    const runOverlap = (exec: WorkspaceToolExecutor, root: string) =>
      exec.runSerializedMutation(root, async () => {
        activeCount += 1;
        maxConcurrency = Math.max(maxConcurrency, activeCount);
        await sleep(50);
        activeCount -= 1;
      });
    await Promise.all([runOverlap(exec1, repoA), runOverlap(exec2, repoB)]);
    expect(maxConcurrency).toBe(2);
  });

  it('skips disk mutation when aborted before queuing OR while queued on the shared lock, without breaking later waiters', async () => {
    const repo = makeTempWorkspace('joy-lock-abort-');
    writeFileSync(join(repo, 'target.txt'), 'original\n', 'utf8');

    const exec1 = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const exec2 = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());

    // 1. Pre-aborted signal skips mutation immediately.
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await exec1.execute(
      repo,
      { kind: 'write_file', path: 'target.txt', content: 'should-not-write\n' },
      preAborted.signal,
    );
    expect(preRes.ok).toBe(false);
    expect(preRes.code).toBe('CANCELLED');
    expect(preRes.cancelled).toBe(true);
    expect(readFileSync(join(repo, 'target.txt'), 'utf8')).toBe('original\n');

    // 2. Abort while queued behind an active holder wakes promptly without mutating disk,
    //    and a 3rd waiter still waits for the active holder to finish before running!
    let releaseHolder!: () => void;
    const holderStarted = new Promise<void>((resolveStarted) => {
      void exec1.runSerializedMutation(repo, async () => {
        resolveStarted();
        await new Promise<void>((resolveRelease) => {
          releaseHolder = resolveRelease;
        });
      });
    });
    await holderStarted;

    const queuedAbort = new AbortController();
    const abortedWritePromise = exec2.execute(
      repo,
      { kind: 'write_file', path: 'target.txt', content: 'aborted-in-queue\n' },
      queuedAbort.signal,
    );

    let thirdRan = false;
    const thirdPromise = exec2
      .execute(repo, {
        kind: 'write_file',
        path: 'target.txt',
        content: 'third-winner\n',
      })
      .then((res) => {
        thirdRan = true;
        return res;
      });

    queuedAbort.abort();
    const abortedRes = await abortedWritePromise;
    expect(abortedRes.ok).toBe(false);
    expect(abortedRes.code).toBe('CANCELLED');
    expect(abortedRes.cancelled).toBe(true);
    // Holder has NOT released yet, so third waiter must NOT have run yet!
    await new Promise((r) => setTimeout(r, 25));
    expect(thirdRan).toBe(false);
    expect(readFileSync(join(repo, 'target.txt'), 'utf8')).toBe('original\n');

    // Release holder -> third waiter completes cleanly.
    releaseHolder();
    const thirdRes = await thirdPromise;
    expect(thirdRes.ok).toBe(true);
    expect(readFileSync(join(repo, 'target.txt'), 'utf8')).toBe('third-winner\n');
  });
});

describe('async workspace context snapshot & async git status/diff', () => {
  it('loadCodingContextSnapshotAsync matches sync snapshot and supports AbortSignal', async () => {
    const repo = makeTempWorkspace('joy-snap-async-');
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'snap-demo', scripts: { test: 'node --test', build: 'tsc -b' } }),
      'utf8',
    );
    writeFileSync(join(repo, 'tsconfig.json'), '{}', 'utf8');
    writeFileSync(join(repo, 'AGENTS.md'), 'Always verify with `node --test`.\n', 'utf8');
    writeFileSync(join(repo, 'index.ts'), 'export const ok = true;\n', 'utf8');

    // Initialize a disposable git repo so async git status & diff are exercised too.
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore', windowsHide: true });

    const syncSnap = loadCodingContextSnapshot(repo);
    const asyncSnap = await loadCodingContextSnapshotAsync(repo);

    expect(asyncSnap).toEqual(syncSnap);
    expect(asyncSnap.isGitRepo).toBe(true);
    expect(asyncSnap.languageHint).toBe('TypeScript/Node.js');
    expect(asyncSnap.scripts['test']).toBe('node --test');
    expect(asyncSnap.agentsGuidance).toContain('node --test');

    // Async git_status and diff on WorkspaceToolExecutor work and respect abort.
    const executor = new WorkspaceToolExecutor(new WorkspaceCheckpointManager());
    const statusRes = await executor.execute(repo, { kind: 'git_status' });
    expect(statusRes.ok).toBe(true);
    expect(statusRes.output).toContain('index.ts');

    const diffRes = await executor.execute(repo, { kind: 'diff' });
    expect(diffRes.ok).toBe(true);

    const aborted = new AbortController();
    aborted.abort();
    await expect(loadCodingContextSnapshotAsync(repo, aborted.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});

describe('context-window efficiency: exact-resume delta, history pruning, and interruption recovery', () => {
  const makeNineFileOutputs = (): readonly {
    readonly path: string;
    readonly output: string;
    readonly hash: string;
  }[] =>
    Array.from({ length: 9 }, (_, i) => {
      const path = `p${i}.txt`;
      const raw = `START${i}\n${'abcd '.repeat(1120)}\nEND${i}\n`;
      const hash = sha256Text(raw);
      return {
        path,
        hash,
        output: `file: ${path}\nhash: ${hash}\nlines: 1-3/3\n---\n1: START${i}\n2: ${'abcd '.repeat(1120)}\n3: END${i}`,
      };
    });

  it('9-file 10-step exact-resume sends each file block ONCE (9 total appearances, 1 first-block appearance) and only unseen steering', () => {
    const files = makeNineFileOutputs();
    const ledger = new CodingContextLedger({
      workspaceDisplayName: 'trial-repo',
      userPrompt: 'Inspect p0..p8 and summarize.',
      constraints: ['Keep edits minimal.'],
    });

    const prompts: string[] = [];
    for (let step = 1; step <= 10; step += 1) {
      if (step === 4) {
        ledger.addSteering(step, ['Focus on END8 marker']);
      }
      const built = buildStepPromptForMode(ledger, step);
      prompts.push(built.promptText);
      if (step === 1) {
        expect(built.mode).toBe('initial');
      } else {
        expect(built.mode).toBe('exact-delta');
      }

      ledger.recordModelStepAck({
        step,
        bindingRefId: 'binding-exact-1',
        continuationMode: 'exact',
      });

      if (step <= 9) {
        const f = files[step - 1]!;
        ledger.recordStepResults(step, [
          createStepToolEntry(
            { kind: 'read_file', path: f.path },
            {
              ok: true,
              kind: 'read_file',
              fileHash: f.hash,
              summary: `Read ${f.path} (lines 1-3 of 3, hash ${f.hash.slice(0, 10)})`,
              output: f.output,
            },
          ),
        ]);
      }
    }

    const firstBlockAppearances = prompts.filter((p) => p.includes('START0')).length;
    const allBlockAppearances = prompts.reduce((n, p) => n + (p.match(/START\d/g)?.length ?? 0), 0);
    const totalPromptChars = prompts.reduce((n, p) => n + p.length, 0);

    expect(firstBlockAppearances).toBe(1);
    expect(allBlockAppearances).toBe(9);
    // Dramatically smaller than quadratic 261,800 chars!
    expect(totalPromptChars).toBeLessThan(70_000);
    // Mid-task steering appears ONLY once (step 4), not replayed in step 5.
    expect(prompts[3]).toContain('Focus on END8 marker');
    expect(prompts[4]).not.toContain('Focus on END8 marker');
  });

  it('9-file 10-step history-mode pruning reduces block appearances to 9 while preserving steering, constraints, changed files, and unresolved failures', () => {
    const files = makeNineFileOutputs();
    const ledger = new CodingContextLedger({
      workspaceDisplayName: 'trial-repo',
      userPrompt: 'Fix discount calculation and inspect p0..p8.',
      activeGoal: 'Keep discount math accurate',
      constraints: ['Do not change public API signatures.'],
    });

    const prompts: string[] = [];
    for (let step = 1; step <= 10; step += 1) {
      if (step === 3) {
        ledger.addSteering(step, ['Preserve existing error codes']);
      }
      const built = ledger.buildStepPrompt(step);
      prompts.push(built.promptText);
      expect(built.byteLength).toBeLessThanOrEqual(DEFAULT_CODING_HISTORY_MAX_BYTES);

      // Simulate history-only provider (continuationMode: undefined).
      ledger.recordModelStepAck({ step, continuationMode: undefined });

      if (step <= 9) {
        const f = files[step - 1]!;
        const stepEntries = [
          createStepToolEntry(
            { kind: 'read_file', path: f.path },
            {
              ok: true,
              kind: 'read_file',
              fileHash: f.hash,
              summary: `Read ${f.path} (lines 1-3 of 3, hash ${f.hash.slice(0, 10)})`,
              output: f.output,
            },
          ),
        ];
        if (step === 2) {
          stepEntries.push(
            createStepToolEntry(
              { kind: 'patch_file', path: 'src/calc.js', oldText: '+', newText: '-' },
              {
                ok: true,
                kind: 'patch_file',
                changedFiles: ['src/calc.js'],
                summary: 'Patched src/calc.js',
                output: '--- a/src/calc.js\n+++ b/src/calc.js',
              },
            ),
            createStepToolEntry(
              { kind: 'run_command', command: 'node', args: ['--test'] },
              {
                ok: false,
                kind: 'run_command',
                exitCode: 1,
                summary: 'Exit 1 (0.2s): node --test',
                output: 'AssertionError: expected 80 got 120',
              },
            ),
          );
        }
        ledger.recordStepResults(step, stepEntries);
      }
    }

    const firstBlockAppearances = prompts.filter((p) => p.includes('START0')).length;
    const allBlockAppearances = prompts.reduce((n, p) => n + (p.match(/START\d/g)?.length ?? 0), 0);

    expect(firstBlockAppearances).toBe(1);
    expect(allBlockAppearances).toBe(9);

    // Final prompt (step 10) keeps p8.txt verbatim, prunes p0..p7 to 1-line stubs,
    // and preserves goal, constraints, steering, changed files, and unresolved failure!
    const finalPrompt = prompts[9]!;
    expect(finalPrompt).toContain('START8');
    expect(finalPrompt).not.toContain('START0');
    expect(finalPrompt).toContain('[Earlier read_file p0.txt lines 1-3/3 hash ');
    expect(finalPrompt).toContain('Do not change public API signatures.');
    expect(finalPrompt).toContain('Preserve existing error codes');
    expect(finalPrompt).toContain('Changed files: src/calc.js');
    expect(finalPrompt).toContain('Unresolved failing checks:');
    expect(finalPrompt).toContain('node --test -> exit 1');
    expect(finalPrompt).toContain('AssertionError: expected 80 got 120');
  });

  it('recovers coherently into bounded history-recovery mode after an interrupted exact step and resumes exact mode once re-acknowledged', () => {
    const ledger = new CodingContextLedger({
      workspaceDisplayName: 'recovery-repo',
      userPrompt: 'Fix bug in calc.js and verify tests pass.',
      constraints: ['Minimal patch only.'],
    });

    // Step 1: initial -> exact ack -> read + failing test
    expect(ledger.buildStepPrompt(1).mode).toBe('initial');
    ledger.recordModelStepAck({ step: 1, bindingRefId: 'ref-a', continuationMode: 'exact' });
    ledger.recordStepResults(1, [
      createStepToolEntry(
        { kind: 'read_file', path: 'src/calc.js' },
        {
          ok: true,
          kind: 'read_file',
          fileHash: '1111222233334444',
          summary: 'Read src/calc.js (lines 1-5 of 5)',
          output: 'file: src/calc.js\nhash: 1111222233334444\nlines: 1-5/5\n---\n1: BODY_CALC_V1',
        },
      ),
      createStepToolEntry(
        { kind: 'run_command', command: 'node', args: ['--test'] },
        {
          ok: false,
          kind: 'run_command',
          exitCode: 1,
          summary: 'Exit 1: node --test',
          output: 'FAIL addDiscount expected 80',
        },
      ),
    ]);

    // Step 2: exact delta -> exact ack -> patch file
    const step2 = ledger.buildStepPrompt(2);
    expect(step2.mode).toBe('exact-delta');
    expect(step2.promptText).toContain('BODY_CALC_V1');
    ledger.recordModelStepAck({ step: 2, bindingRefId: 'ref-a', continuationMode: 'exact' });
    ledger.recordStepResults(2, [
      createStepToolEntry(
        { kind: 'patch_file', path: 'src/calc.js', oldText: '+', newText: '-' },
        {
          ok: true,
          kind: 'patch_file',
          changedFiles: ['src/calc.js'],
          summary: 'Patched src/calc.js',
          output: '--- a/src/calc.js\n+++ b/src/calc.js\n-return a+b\n+return a-b',
        },
      ),
    ]);

    // Step 3 model call starts, then gets interrupted (provider session expired)!
    ledger.addSteering(3, ['Also double-check edge cases']);
    expect(ledger.buildStepPrompt(3).mode).toBe('exact-delta');
    ledger.markContinuationInterrupted('provider-session-expired');

    // Retrying step 3 MUST switch to bounded history-recovery mode!
    const recovery = ledger.buildStepPrompt(3);
    expect(recovery.mode).toBe('history-recovery');
    expect(recovery.promptText).toContain('Context recovery: provider-session-expired');
    expect(recovery.promptText).toContain('Minimal patch only.');
    expect(recovery.promptText).toContain('Also double-check edge cases');
    expect(recovery.promptText).toContain('Changed files: src/calc.js');
    expect(recovery.promptText).toContain('node --test -> exit 1');
    // Step 1 read body pruned to stub, Step 2 patch kept verbatim!
    expect(recovery.promptText).not.toContain('BODY_CALC_V1');
    expect(recovery.promptText).toContain('[Earlier read_file src/calc.js');
    expect(recovery.promptText).toContain('+return a-b');

    // Once recovery step 3 succeeds with a fresh exact binding, step 4 resumes exact-delta!
    ledger.recordModelStepAck({ step: 3, bindingRefId: 'ref-b', continuationMode: 'exact' });
    ledger.recordStepResults(3, [
      createStepToolEntry(
        { kind: 'run_command', command: 'node', args: ['--test'] },
        {
          ok: true,
          kind: 'run_command',
          exitCode: 0,
          summary: 'Exit 0: node --test',
          output: 'PASS 1/1',
        },
      ),
    ]);
    expect(ledger.getUnresolvedFailures()).toHaveLength(0);
    expect(ledger.getLastVerifiedCheck()?.verifiedAfterLastEdit).toBe(true);

    const step4 = ledger.buildStepPrompt(4);
    expect(step4.mode).toBe('exact-delta');
    expect(step4.promptText).toContain('PASS 1/1');
    expect(step4.promptText).not.toContain('Also double-check edge cases');
  });
});
