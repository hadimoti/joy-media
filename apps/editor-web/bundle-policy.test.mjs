import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import config from './vite.config.ts';

// Use the same Rollup installation as Vite, with virtual input and no disk output.
const require = createRequire(import.meta.url);
const { rollup } = createRequire(require.resolve('vite'))('rollup');
const policy = config.plugins.find((plugin) => plugin?.name === 'joy-bundle-policy');
assert.ok(policy);

async function generateFinalChunk(initialValue, finalCode) {
  const build = await rollup({
    input: 'virtual:entry',
    plugins: [
      {
        name: 'virtual-entry',
        resolveId(id) {
          if (id === 'virtual:entry') return id;
        },
        load(id) {
          if (id === 'virtual:entry') {
            return `export const value = ${JSON.stringify(initialValue)};`;
          }
        },
      },
      policy,
      {
        name: 'later-chunk-rewrite',
        generateBundle(_options, bundle) {
          for (const output of Object.values(bundle)) {
            if (output.type === 'chunk') output.code = finalCode;
          }
        },
      },
    ],
  });
  try {
    return await build.generate({ format: 'es', entryFileNames: 'assets/editor.js' });
  } finally {
    await build.close();
  }
}

// This comment is exactly 655,360 UTF-8 bytes; the extra character is two bytes.
const atBudget = `/*${'é'.repeat(327_678)}*/`;

test('checks the final chunk when an oversized intermediate shrinks to the limit', async () => {
  await assert.doesNotReject(generateFinalChunk('x'.repeat(655_360), atBudget));
});

test('rejects a final chunk that grows beyond the limit after the policy plugin', async () => {
  await assert.rejects(
    generateFinalChunk('small', `${atBudget}é`),
    /Editor chunks exceed the 640 KiB budget:[\s\S]*assets\/editor\.js \(655362 bytes,/,
  );
});
