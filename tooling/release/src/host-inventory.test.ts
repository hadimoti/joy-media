import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  inventoryFiles,
  validateLinuxElf,
  reserveFreshOutput,
  copyIntoReservedOutput,
  linuxCliLauncher,
  hostInventory,
  assertStagedFiles,
  validateCliSbom,
} from '../../../apps/desktop/scripts/host-inventory.mjs';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function temporaryRoot() {
  const root = mkdtempSync(join(tmpdir(), 'joy host فارسی '));
  roots.push(root);
  return root;
}

describe('host packaging inventory', () => {
  it('copies entries into a fresh reserved directory and refuses a collision', async () => {
    const root = temporaryRoot();
    const source = join(root, 'electron');
    const output = join(root, 'output');
    mkdirSync(join(source, 'resources'), { recursive: true });
    writeFileSync(join(source, 'electron'), 'executable');
    writeFileSync(join(source, 'resources', 'notice'), 'notice');
    await reserveFreshOutput(output);
    await copyIntoReservedOutput(source, output);
    expect(readFileSync(join(output, 'electron'), 'utf8')).toBe('executable');
    expect(readFileSync(join(output, 'resources', 'notice'), 'utf8')).toBe('notice');
    writeFileSync(join(source, 'electron'), 'changed');
    await expect(copyIntoReservedOutput(source, output)).rejects.toThrow();
    expect(readFileSync(join(output, 'electron'), 'utf8')).toBe('executable');
    expect(readFileSync(join(output, 'resources', 'notice'), 'utf8')).toBe('notice');
  });
  it('records relative file names and detects changed bytes', async () => {
    const root = temporaryRoot();
    mkdirSync(join(root, 'bin'));
    const file = join(root, 'bin', 'joy');
    writeFileSync(file, 'first');
    const first = await inventoryFiles(root);
    writeFileSync(file, 'second');
    const second = await inventoryFiles(root);
    expect(first).toHaveLength(1);
    expect(first[0].path).toBe('bin/joy');
    expect(first[0].sha256).not.toBe(second[0].sha256);
    expect(JSON.stringify(first)).not.toContain(root);
  });
  it('reports dependency declarations and leaves incomplete license review explicit', async () => {
    const root = temporaryRoot();
    const dir = join(root, 'resources', 'app', 'node_modules', 'example');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'example', version: '2.3.4' }));
    const result = await hostInventory(root, {
      platform: 'linux-x64',
      productVersion: '1.1.4',
      nodeVersion: 'v24.22.3',
      electronVersion: 'unknown',
      provenance: { verification: 'unverified' },
    });
    expect(result.sbom.complete).toBe(false);
    expect(result.sbom.packages).toEqual([
      {
        name: 'example',
        version: '2.3.4',
        license: 'unknown',
        manifest: 'resources/app/node_modules/example/package.json',
      },
    ]);
    expect(
      result.requirements.find((item: { name: string }) => item.name === 'ffmpeg').availability,
    ).toBe('unchecked');
  });
  it('associates staged native runtime binaries with their shipped notices', async () => {
    const root = temporaryRoot();
    mkdirSync(join(root, 'bin'));
    mkdirSync(join(root, 'resources', 'app', 'worker'), { recursive: true });
    writeFileSync(join(root, 'bin', 'NODE-LICENSE.txt'), 'node license');
    writeFileSync(join(root, 'ELECTRON-NOTICES.txt'), 'electron notices');
    writeFileSync(join(root, 'bin', 'joy-cli-node.exe'), 'node');
    writeFileSync(join(root, 'joy-media.exe'), 'electron');
    writeFileSync(join(root, 'resources', 'app', 'worker', 'joy-worker.exe'), 'worker');
    const result = await hostInventory(root, {
      platform: 'windows-x64',
      productVersion: '1.1.4',
      nodeVersion: 'v24.22.3',
      electronVersion: 'unknown',
      provenance: {},
    });
    expect(result.sbom.shippedNotices).toContain('bin/NODE-LICENSE.txt');
    expect(result.sbom.shippedNotices).toContain('ELECTRON-NOTICES.txt');
    expect(result.runtimes.worker.entry).toBe('resources/app/worker/joy-worker.exe');
    expect(result.runtimes.worker.sha256).toHaveLength(64);
  });
  it('refuses an existing output directory without changing it', async () => {
    const root = temporaryRoot();
    writeFileSync(join(root, 'keep'), 'keep');
    await expect(reserveFreshOutput(root)).rejects.toThrow();
    expect((await inventoryFiles(root))[0].path).toBe('keep');
  });
  it('quotes its resolved location and forwards arguments in shell launchers', () => {
    const launcher = linuxCliLauncher();
    expect(launcher).toContain('"$basedir/joy-cli-node"');
    expect(launcher).toContain('"$@"');
  });
  it('binds CLI dependency evidence to bundle and shipped license bytes', () => {
    const bundle = 'a'.repeat(64);
    const license = 'b'.repeat(64);
    const evidence = {
      bundleSha256: bundle,
      dependencies: [
        {
          name: 'example',
          version: '1.0.0',
          license: 'MIT',
          licenseFile: 'licenses/example.txt',
          licenseSha256: license,
        },
      ],
      unresolvedInputs: [],
    };
    const files = [{ path: 'licenses/example.txt', sha256: license }];
    expect(() => validateCliSbom(evidence, bundle, files)).not.toThrow();
    expect(() => validateCliSbom(evidence, 'c'.repeat(64), files)).toThrow(/bundle/i);
    expect(() =>
      validateCliSbom(evidence, bundle, [{ ...files[0], sha256: 'd'.repeat(64) }]),
    ).toThrow(/license/i);
    expect(() =>
      validateCliSbom(
        { ...evidence, dependencies: [{ ...evidence.dependencies[0], licenseFile: '../secret' }] },
        bundle,
        files,
      ),
    ).toThrow();
  });
  it('rejects staged bytes or modes that differ from the reviewed inputs', () => {
    const reviewed = [{ path: 'bin/node', sha256: 'a', bytes: 4, mode: 0o755 }];
    expect(() => assertStagedFiles(reviewed, reviewed)).not.toThrow();
    expect(() => assertStagedFiles(reviewed, [{ ...reviewed[0], sha256: 'b' }])).toThrow(
      /bin\/node/,
    );
    expect(() => assertStagedFiles(reviewed, [{ ...reviewed[0], mode: 0o644 }])).toThrow(
      /bin\/node/,
    );
    expect(() => assertStagedFiles(reviewed, [])).toThrow(/bin\/node/);
  });
  it('rejects non-Linux and wrong-architecture executables', () => {
    const elf = Buffer.alloc(64);
    elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
    elf.writeUInt16LE(62, 18);
    expect(() => validateLinuxElf(elf)).not.toThrow();
    expect(() => validateLinuxElf(Buffer.from('MZ'))).toThrow(/ELF/i);
    elf.writeUInt16LE(183, 18);
    expect(() => validateLinuxElf(elf)).toThrow(/x64/i);
  });
});
