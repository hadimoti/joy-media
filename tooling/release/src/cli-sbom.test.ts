import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectCliEvidence } from '../../../apps/cli/scripts/cli-sbom.mjs';
import { inventoryFiles, validateCliSbom } from '../../../apps/desktop/scripts/host-inventory.mjs';

describe('CLI bundle evidence', () => {
  it('ships exact verified fallback notices and keeps version or digest mismatch unresolved', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy fallback '));
    try {
      const notices = join(root, 'apps/cli/licenses');
      mkdirSync(notices, { recursive: true });
      const source = resolve(import.meta.dirname, '../../../apps/cli/licenses');
      for (const name of [
        'provider-utils-5.0.36-APACHE-2.0.txt',
        'pixi-colord-2.9.6-MIT.txt',
        'provider-utils-5.0.36-zod3-ISC.txt',
      ])
        copyFileSync(join(source, name), join(notices, name));
      const inputs: Record<string, { bytesInOutput: number }> = {};
      for (const [name, version] of [
        ['@ai-sdk/provider-utils', '5.0.36'],
        ['@pixi/colord', '2.9.6'],
      ]) {
        const pkg = join(root, 'node_modules', ...name.split('/'));
        mkdirSync(pkg, { recursive: true });
        writeFileSync(
          join(pkg, 'package.json'),
          JSON.stringify({
            name,
            version,
            license: name === '@pixi/colord' ? 'MIT' : 'Apache-2.0',
          }),
        );
        writeFileSync(join(pkg, 'index.js'), 'source');
        inputs[`node_modules/${name}/index.js`] = { bytesInOutput: 3 };
      }
      const meta = { inputs, outputs: { bundle: { inputs, imports: [] } } };
      const base = { metafile: meta, outputKey: 'bundle', bundle: Buffer.from('bundle'), root };
      const evidence = await collectCliEvidence({ ...base, destination: join(root, 'good') });
      expect(evidence.dependencies.map((entry: { name: string }) => entry.name).sort()).toEqual(
        ['@ai-sdk/provider-utils', '@pixi/colord', 'zod3-to-json-schema'].sort(),
      );
      expect(() => validateCliSbom(evidence, evidence.bundleSha256, [])).toThrow();
      const files = await inventoryFiles(join(root, 'good'));
      expect(() => validateCliSbom(evidence, evidence.bundleSha256, files)).not.toThrow();
      writeFileSync(join(notices, 'pixi-colord-2.9.6-MIT.txt'), 'tampered');
      const mismatch = await collectCliEvidence({ ...base, destination: join(root, 'bad-hash') });
      expect(
        mismatch.dependencies.some((entry: { name: string }) => entry.name === '@pixi/colord'),
      ).toBe(false);
      expect(mismatch.unresolvedInputs.some((entry: string) => /missing license/.test(entry))).toBe(
        true,
      );
      copyFileSync(
        join(source, 'pixi-colord-2.9.6-MIT.txt'),
        join(notices, 'pixi-colord-2.9.6-MIT.txt'),
      );
      writeFileSync(
        join(root, 'node_modules/@pixi/colord/package.json'),
        JSON.stringify({ name: '@pixi/colord', version: '2.9.7', license: 'MIT' }),
      );
      const unknown = await collectCliEvidence({ ...base, destination: join(root, 'bad-version') });
      expect(
        unknown.dependencies.some((entry: { name: string }) => entry.name === '@pixi/colord'),
      ).toBe(false);
      expect(unknown.unresolvedInputs.some((entry: string) => /missing license/.test(entry))).toBe(
        true,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('resolves outside contributors only from an explicit dependency root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy roots '));
    try {
      const workspace = join(root, 'workspace');
      const cache = join(root, 'cache');
      const pkg = join(cache, 'node_modules', 'sample');
      mkdirSync(workspace);
      mkdirSync(pkg, { recursive: true });
      writeFileSync(
        join(pkg, 'package.json'),
        JSON.stringify({ name: 'sample', version: '1.0.0', license: 'MIT' }),
      );
      writeFileSync(join(pkg, 'LICENSE'), 'license');
      const nested = join(pkg, 'esm');
      mkdirSync(nested);
      writeFileSync(join(nested, 'package.json'), JSON.stringify({ type: 'module' }));
      const input = join(nested, 'index.js');
      writeFileSync(input, 'source');
      const meta = {
        inputs: { [input]: {} },
        outputs: { bundle: { inputs: { [input]: { bytesInOutput: 3 } }, imports: [] } },
      };
      const base = {
        metafile: meta,
        outputKey: 'bundle',
        bundle: Buffer.from('x'),
        root: workspace,
      };
      const denied = await collectCliEvidence({ ...base, destination: join(root, 'denied') });
      expect(denied.dependencies).toHaveLength(0);
      expect(denied.unresolvedInputs).toContain('unclassified contributing input');
      expect(() => validateCliSbom(denied, denied.bundleSha256, [])).not.toThrow();
      expect(() =>
        validateCliSbom({ ...denied, unresolvedInputs: [] }, denied.bundleSha256, []),
      ).toThrow();
      const bad = {
        ...denied,
        contributions: denied.contributions.map((item: object) => ({
          ...item,
          component: 'sample',
          disposition: 'third-party',
        })),
      };
      expect(() => validateCliSbom(bad, bad.bundleSha256, [])).toThrow();
      const allowed = await collectCliEvidence({
        ...base,
        dependencyRoots: [cache],
        destination: join(root, 'allowed'),
      });
      expect(allowed.dependencies.map((entry: { name: string }) => entry.name)).toEqual(['sample']);
      expect(JSON.stringify(allowed)).not.toContain(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('records only emitted contributions and binds actual license and bundle bytes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy sbom '));
    try {
      const pkg = join(root, 'node_modules', 'sample');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(
        join(pkg, 'package.json'),
        JSON.stringify({ name: 'sample', version: '1.0.0', license: 'MIT' }),
      );
      writeFileSync(join(pkg, 'LICENSE'), 'license');
      writeFileSync(join(pkg, 'index.js'), 'source');
      writeFileSync(join(pkg, 'unused.js'), 'unused');
      const out = join(root, 'evidence');
      const meta = {
        inputs: { 'node_modules/sample/index.js': {}, 'node_modules/sample/unused.js': {} },
        outputs: {
          'dist/bundle.mjs': {
            inputs: {
              'node_modules/sample/index.js': { bytesInOutput: 4 },
              'node_modules/sample/unused.js': { bytesInOutput: 0 },
            },
            imports: [],
          },
        },
      };
      await collectCliEvidence({
        metafile: meta,
        outputKey: 'dist/bundle.mjs',
        bundle: Buffer.from('bundle'),
        root,
        destination: out,
      });
      const evidence = JSON.parse(readFileSync(join(out, 'cli-sbom.json'), 'utf8'));
      expect(evidence.dependencies).toHaveLength(1);
      expect(evidence.contributions).toHaveLength(1);
      expect(evidence.contributions[0].bytesInOutput).toBe(4);
      expect(evidence.parsedOnlyCount).toBe(1);
      expect(evidence.bundleSha256).toHaveLength(64);
      expect(() => validateCliSbom(evidence, evidence.bundleSha256, [])).toThrow(/license/i);
      const files = await inventoryFiles(out);
      expect(() => validateCliSbom(evidence, evidence.bundleSha256, files)).not.toThrow();
      await expect(
        collectCliEvidence({
          metafile: meta,
          outputKey: 'dist/bundle.mjs',
          bundle: Buffer.from('changed'),
          root,
          destination: out,
        }),
      ).rejects.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
