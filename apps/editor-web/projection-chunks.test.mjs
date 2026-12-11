import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'vite';
import config from './vite.config.ts';

test('saved command projection does not make the editor and platform chunks circular', async () => {
  const entry = 'virtual:projection-chunks';
  const source = `
    import { projectCommandBundle, BrowserProjectStore } from '@joy-media/project-persistence';
    import { applyCommand } from '@joy-media/commands';
    console.log(projectCommandBundle, BrowserProjectStore, applyCommand);
  `;
  const result = await build({
    configFile: false,
    root: fileURLToPath(new URL('.', import.meta.url)),
    resolve: config.resolve,
    logLevel: 'silent',
    plugins: [
      {
        name: 'projection-chunk-fixture',
        resolveId(id) {
          if (id === entry) return id;
        },
        load(id) {
          if (id === entry) return source;
        },
      },
    ],
    build: {
      write: false,
      emptyOutDir: false,
      minify: false,
      rollupOptions: {
        input: entry,
        output: { manualChunks: config.build.rollupOptions.output.manualChunks },
      },
    },
  });
  const chunks = result.output.filter((item) => item.type === 'chunk');
  const platform = chunks.find((chunk) => chunk.name === 'joy-platform');
  const editing = chunks.find((chunk) => chunk.name === 'joy-editing');
  assert.ok(platform && editing, 'fixture must exercise both production chunks');
  assert.ok(
    !(platform.imports.includes(editing.fileName) && editing.imports.includes(platform.fileName)),
    'platform and editing must not import one another',
  );
});
