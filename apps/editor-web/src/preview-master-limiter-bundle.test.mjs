import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'vite';

test('Vite emits a self-contained worklet and a URL to its emitted asset', async () => {
  const entry = 'virtual:sound01';
  const source =
    "import url from '/packages/audio-core/src/master-limiter-worklet.ts?worker&url'; console.log(url);";
  const result = await build({
    configFile: false,
    root: process.cwd(),
    logLevel: 'silent',
    plugins: [
      {
        name: 'sound01-fixture',
        resolveId(id) {
          if (id === entry) return id;
        },
        load(id) {
          if (id === entry) return source;
        },
      },
    ],
    build: { write: false, emptyOutDir: false, rollupOptions: { input: entry } },
  });
  const asset = result.output.find(
    (item) => item.type === 'asset' && String(item.source).includes('joy-master-limiter'),
  );
  assert.ok(asset, 'bundled worklet must be emitted');
  assert.doesNotMatch(String(asset.source), /\bimport\s/);
  const entryChunk = result.output.find((item) => item.type === 'chunk' && item.isEntry);
  assert.ok(entryChunk.code.includes(asset.fileName), 'URL must reference the emitted worklet');
});
