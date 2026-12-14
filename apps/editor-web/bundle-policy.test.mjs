import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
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

test('destination routing shares the platform chunk without a shell cycle or eager DOM work', async () => {
  const entryId = 'virtual:destination-chunks';
  const source = [
    "import { captureDestinationRequest, resolveDestination, destinationInputOwnsFocus } from '/src/destination-routing.ts';",
    "const context = { active: true, projectId: 'p', generationId: 'g', revisionId: 'r', compositionId: 'c', occurrencePath: [], selectedIds: ['clip'] };",
    "const request = captureDestinationRequest('color', context);",
    'export const opened = resolveDestination(request, context);',
    "export const stale = resolveDestination(request, { ...context, revisionId: 'new' });",
    'export const inputOwned = destinationInputOwnsFocus(null);',
  ].join('\n');
  const result = await build({
    configFile: false,
    root: fileURLToPath(new URL('.', import.meta.url)),
    resolve: config.resolve,
    logLevel: 'silent',
    plugins: [
      {
        name: 'destination-chunk-fixture',
        resolveId(id) {
          if (id === entryId) return id;
        },
        load(id) {
          if (id === entryId) return source;
        },
      },
      policy,
    ],
    build: {
      write: false,
      emptyOutDir: false,
      minify: false,
      rollupOptions: {
        input: entryId,
        preserveEntrySignatures: 'strict',
        output: { manualChunks: config.build.rollupOptions.output.manualChunks },
      },
    },
  });
  const chunks = result.output.filter((item) => item.type === 'chunk');
  const platform = chunks.find((chunk) => chunk.name === 'joy-platform');
  const entry = chunks.find((chunk) => chunk.isEntry);
  assert.ok(
    platform && entry,
    'the real destination helper must share the existing platform chunk',
  );
  assert.equal(chunks.length, 2, 'do not introduce a separate navigation microchunk');
  assert.deepEqual(platform.imports, [], 'navigation leaves must not import shell or panel chunks');
  assert.deepEqual(platform.dynamicImports, []);
  for (const leaf of ['destination-routing.ts', 'feature-architecture.ts', 'workspace.ts'])
    assert.ok(
      platform.moduleIds.some((id) => id.replaceAll('\\', '/').endsWith('/src/' + leaf)),
      leaf + ' must initialize with the platform leaves',
    );
  assert.ok(platform.moduleIds.every((id) => !/(?:App|[A-Za-z]+Panel)\.tsx$/.test(id)));
  assert.deepEqual(entry.imports, [platform.fileName]);

  // Execute the emitted ES modules in Node without window/document. This
  // catches eager DOM access and export-initialization failures in the split.
  const platformUrl =
    'data:text/javascript;base64,' + Buffer.from(platform.code).toString('base64');
  const specifier = './' + platform.fileName.split('/').at(-1);
  const linkedEntry = entry.code
    .replaceAll(JSON.stringify(specifier), JSON.stringify(platformUrl))
    .replaceAll("'" + specifier + "'", JSON.stringify(platformUrl));
  assert.notEqual(linkedEntry, entry.code, 'fixture must link the actual emitted import');
  const loaded = await import(
    'data:text/javascript;base64,' + Buffer.from(linkedEntry).toString('base64')
  );
  assert.equal(loaded.opened.status, 'ready');
  assert.equal(loaded.opened.destination.dockPanelId, 'effects');
  assert.equal(loaded.opened.destination.toolId, 'color');
  assert.equal(loaded.stale.reason, 'stale-context');
  assert.equal(loaded.inputOwned, false);
});

test('a Timeline consumer cannot pull shared navigation data out of the platform chunk', async () => {
  const entryId = 'virtual:shared-destination-entry';
  const timelineId = fileURLToPath(
    new URL('./src/TimelinePanel.chunk-fixture.ts', import.meta.url),
  ).replaceAll('\\', '/');
  const source = [
    'import { panelCount } from ' + JSON.stringify(timelineId) + ';',
    "import { captureDestinationRequest, resolveDestination } from '/src/destination-routing.ts';",
    "const context = { active: true, projectId: 'p', generationId: 'g', revisionId: 'r', compositionId: 'c', occurrencePath: [], selectedIds: [] };",
    "export const routed = [panelCount, resolveDestination(captureDestinationRequest('jobs', context), context)];",
  ].join('\n');
  const result = await build({
    configFile: false,
    root: fileURLToPath(new URL('.', import.meta.url)),
    resolve: config.resolve,
    logLevel: 'silent',
    plugins: [
      {
        name: 'shared-destination-fixture',
        resolveId(id) {
          if (id === entryId || id === timelineId) return id;
        },
        load(id) {
          if (id === entryId) return source;
          if (id === timelineId)
            return "import { PANEL_IDS } from '/src/workspace.ts'; export const panelCount = PANEL_IDS.length;";
        },
      },
    ],
    build: {
      write: false,
      emptyOutDir: false,
      minify: false,
      rollupOptions: {
        input: { timeline: timelineId, editor: entryId },
        preserveEntrySignatures: 'strict',
        output: { manualChunks: config.build.rollupOptions.output.manualChunks },
      },
    },
  });
  const chunks = result.output.filter((item) => item.type === 'chunk');
  const platform = chunks.find((chunk) => chunk.name === 'joy-platform');
  // Rollup can retain the input name for an entry assigned to a manual chunk.
  // Bind the assertion to its actual module, not that emitted display name.
  const timeline = chunks.find((chunk) => chunk.moduleIds.includes(timelineId));
  assert.ok(platform && timeline, 'fixture must exercise both shared consumers');
  assert.notEqual(platform, timeline, 'the Timeline consumer must stay independently chunked');
  assert.deepEqual(
    platform.imports,
    [],
    'platform data must not depend back on a Timeline consumer',
  );
  assert.ok(timeline.imports.includes(platform.fileName));
  for (const leaf of ['destination-routing.ts', 'feature-architecture.ts', 'workspace.ts'])
    assert.ok(
      platform.moduleIds.some((id) => id.replaceAll('\\', '/').endsWith('/src/' + leaf)),
      leaf + ' must not be assigned to its first panel consumer',
    );
});
