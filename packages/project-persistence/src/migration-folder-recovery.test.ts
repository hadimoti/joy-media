import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';
import {
  captureProjectFolderBinding,
  createProjectFolder,
  projectFolderName,
  resumeProjectFolder,
  resumeUnboundMigrationFolder,
  withProjectFolderOperation,
  type ProjectFolderBinding,
} from './project-folder-store.js';

async function waitForGuardRelease(root: string, timeoutMs = 5000): Promise<void> {
  if (process.platform !== 'linux') {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return;
  }
  const anchor = join(root, 'assets', '.anchor.sqlite');
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const probe = spawnSync('flock', ['-n', '-x', anchor, 'true'], {
      stdio: 'ignore',
      timeout: 2000,
    });
    if (probe.status === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for killed child flock guard to exit on ${anchor} (status=${String(probe.status)}, error=${probe.error?.message ?? 'none'})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function killAfterReady(script: string, args: string[]): Promise<void> {
  const child = spawn(process.execPath, ['-e', script, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exited = once(child, 'exit');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ready = await Promise.race([
      lines.next(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Folder child timed out')), 15_000);
      }),
    ]);
    expect(ready.value).toBe('ready');
    expect(child.kill('SIGKILL')).toBe(true);
    await exited;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

it('can resume the exact published migration skeleton after its binding is saved', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'joy-migration-skeleton-'));
  const creation = { token: 'owner', operationDigest: 'operation', stagedMarker: true };
  let binding: ProjectFolderBinding | undefined;
  try {
    const result = await createProjectFolder(
      parent,
      'Interrupted',
      'project',
      creation,
      (value) => {
        binding = value;
        throw new Error('simulated termination after binding');
      },
    );
    expect(result).toMatchObject({ ok: false, code: 'recovery' });
    if (result.ok || binding === undefined || result.recovery === undefined)
      throw new Error('Missing reservation');
    const resumed = await resumeProjectFolder(result.recovery.path, 'project', creation, binding);
    expect(resumed.ok, resumed.ok ? '' : resumed.message).toBe(true);
    if (resumed.ok) await resumed.value.close();
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

it('cannot use migration recovery to adopt an ordinary creation marker', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'joy-migration-marker-kind-'));
  const creation = { token: 'owner', operationDigest: 'operation' };
  try {
    const created = await createProjectFolder(parent, 'Ordinary', 'project', creation);
    if (!created.ok) throw new Error(created.message);
    const binding = captureProjectFolderBinding(created.value);
    const root = created.value.root;
    await created.value.close();
    if (!binding.ok) throw new Error(binding.message);
    const adopted = await resumeProjectFolder(
      root,
      'project',
      { ...creation, stagedMarker: true },
      binding.value,
    );
    if (adopted.ok) await adopted.value.close();
    expect(adopted.ok).toBe(false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

it('resumes an owner-marked folder after the creator exits without closing SQLite', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'joy-migration-crash-'));
  const runtime = join(parent, 'runtime');
  const bindingPath = join(parent, 'binding.json');
  const creation = { token: 'owner', operationDigest: 'operation', stagedMarker: true };
  try {
    mkdirSync(runtime);
    writeFileSync(join(runtime, 'package.json'), '{"type":"commonjs"}');
    for (const name of ['project-folder-store', 'project-folder-contract']) {
      const source = readFileSync(fileURLToPath(new URL(`./${name}.ts`, import.meta.url)), 'utf8');
      writeFileSync(
        join(runtime, `${name}.js`),
        ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
          fileName: `${name}.ts`,
        }).outputText,
      );
    }
    const script = `
      const { writeFileSync } = require('node:fs');
      const { createProjectFolder } = require(process.argv[2]);
      (async () => {
        await createProjectFolder(process.argv[1], 'Crash', 'project', JSON.parse(process.argv[4]), binding => {
          writeFileSync(process.argv[3], JSON.stringify(binding));
          process.stdout.write('ready\\n');
          setInterval(() => {}, 1000);
          return new Promise(() => {});
        });
        process.exit(74);
      })();
    `;
    await killAfterReady(script, [
      parent,
      join(runtime, 'project-folder-store.js'),
      bindingPath,
      JSON.stringify(creation),
    ]);
    const binding = JSON.parse(readFileSync(bindingPath, 'utf8')) as ProjectFolderBinding;
    const root = join(parent, projectFolderName('Crash', 'project'));
    await waitForGuardRelease(root);
    const resumed = await resumeProjectFolder(root, 'project', creation, binding);
    expect(resumed.ok, resumed.ok ? '' : resumed.message).toBe(true);
    if (resumed.ok) await resumed.value.close();
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}, 30_000);

it('recovers a committed folder write after a hard exit without replacing its binding', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'joy-migration-crash-write-'));
  const runtime = join(parent, 'runtime');
  const bindingPath = join(parent, 'binding.json');
  const creation = { token: 'owner', operationDigest: 'operation', stagedMarker: true };
  try {
    mkdirSync(runtime);
    writeFileSync(join(runtime, 'package.json'), '{"type":"commonjs"}');
    for (const name of ['project-folder-store', 'project-folder-contract']) {
      const source = readFileSync(fileURLToPath(new URL(`./${name}.ts`, import.meta.url)), 'utf8');
      writeFileSync(
        join(runtime, `${name}.js`),
        ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
          fileName: `${name}.ts`,
        }).outputText,
      );
    }
    const script = `
      const { writeFileSync } = require('node:fs');
      const { createProjectFolder, withProjectFolderOperation } = require(process.argv[2]);
      (async () => {
        let binding;
        const result = await createProjectFolder(process.argv[1], 'Crash', 'project', JSON.parse(process.argv[4]), value => { binding = value; });
        if (!result.ok) process.exit(74);
        writeFileSync(process.argv[3], JSON.stringify(binding));
        const saved = await withProjectFolderOperation(result.value, 'project', true, db => {
          db.exec("CREATE TABLE committed_edit (value TEXT NOT NULL); INSERT INTO committed_edit VALUES ('retained')");
        });
        if (!saved.ok) process.exit(75);
        process.stdout.write('ready\\n');
        setInterval(() => {}, 1000);
      })();
    `;
    await killAfterReady(script, [
      parent,
      join(runtime, 'project-folder-store.js'),
      bindingPath,
      JSON.stringify(creation),
    ]);
    const binding = JSON.parse(readFileSync(bindingPath, 'utf8')) as ProjectFolderBinding;
    const root = join(parent, projectFolderName('Crash', 'project'));
    expect(existsSync(join(root, 'project.sqlite-wal'))).toBe(true);
    expect(statSync(join(root, 'project.sqlite-wal')).size).toBeGreaterThan(0);
    await waitForGuardRelease(root);
    const wrong = await resumeProjectFolder(
      root,
      'project',
      { ...creation, token: 'other' },
      binding,
    );
    expect(wrong.ok).toBe(false);
    const resumed = await resumeProjectFolder(root, 'project', creation, binding);
    expect(resumed.ok, resumed.ok ? '' : resumed.message).toBe(true);
    if (!resumed.ok) return;
    try {
      const row = await withProjectFolderOperation(resumed.value, 'project', false, (db) =>
        db.prepare('SELECT value FROM committed_edit').get(),
      );
      expect(row).toMatchObject({ ok: true, value: { value: 'retained' } });
    } finally {
      await resumed.value.close();
    }
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}, 30_000);

it('binds an unrecorded published skeleton only when its staged owner matches', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'joy-migration-unbound-'));
  const creation = { token: 'owner', operationDigest: 'operation', stagedMarker: true };
  try {
    const interrupted = await createProjectFolder(
      parent,
      'Interrupted',
      'project',
      creation,
      () => {
        throw new Error('simulated termination before binding');
      },
    );
    if (interrupted.ok || interrupted.recovery === undefined)
      throw new Error('Missing recovery path');
    let binding: ProjectFolderBinding | undefined;
    const wrong = await resumeUnboundMigrationFolder(
      interrupted.recovery.path,
      'project',
      { ...creation, token: 'different-owner' },
      (value) => {
        binding = value;
      },
    );
    expect(wrong.ok).toBe(false);
    expect(binding).toBeUndefined();
    const recovered = await resumeUnboundMigrationFolder(
      interrupted.recovery.path,
      'project',
      creation,
      (value) => {
        binding = value;
      },
    );
    expect(recovered.ok, recovered.ok ? '' : recovered.message).toBe(true);
    expect(binding).toBeDefined();
    if (recovered.ok) await recovered.value.close();
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
