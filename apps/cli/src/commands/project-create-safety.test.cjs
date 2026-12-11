/* global require, __dirname, console, AbortController, URL */
/* eslint-disable @typescript-eslint/no-require-imports */
// Run with node --test. Source modules execute in a sandbox with all product
// dependencies mocked; touching an I/O or path dependency trips a sentinel.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

test('project create requires an explicit folder root with an explicit database', async () => {
  let boundary = [];
  let failure;
  class CommandFailure extends Error {
    constructor(code, message, exitCode = 1) {
      super(message);
      Object.assign(this, { code, exitCode });
    }
  }
  class MockError extends Error {}
  const stop =
    (name) =>
    (...args) => {
      boundary.push({ name, args });
      throw new Error('mock boundary');
    };
  const loader = {
    CommandFailure,
    usageFailure: (message) => new CommandFailure('USAGE', message, 2),
    reportFailure: (error) => {
      failure = error;
      return error.exitCode ?? 1;
    },
    getDefaultSqlitePath: stop('default database'),
  };
  const logger = {
    setMachineOutput() {},
    logError() {},
    c: (s) => s,
    printJson() {},
    printBanner() {},
  };
  const missing = new Proxy(
    {},
    {
      get: (_, name) => {
        if (name === '__esModule') return false;
        if (typeof name === 'string' && (name.endsWith('Error') || name.endsWith('Failure')))
          return MockError;
        return stop(String(name));
      },
    },
  );
  const cache = {};
  function load(file) {
    if (cache[file]) return cache[file];
    const source = fs.readFileSync(
      new URL(file, `file:///${__dirname.replaceAll('\\', '/')}/`),
      'utf8',
    );
    const js = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const module = { exports: {} };
    cache[file] = module.exports;
    const localRequire = (id) => {
      if (id === 'node:util') return require('node:util');
      if (id === 'node:crypto') return require('node:crypto');
      if (id === './utils/flags.js' || id === '../utils/flags.js') return load('../utils/flags.ts');
      if (id === './commands/project-cmd.js') return load('./project-cmd.ts');
      if (id === '../utils/project-loader.js') return loader;
      if (id === './utils/logger.js' || id === '../utils/logger.js') return logger;
      if (id === './machine-command.js') return { usesMachineContract: () => false };
      if (id === './version.js') return { CLI_VERSION: 'test' };
      return missing;
    };
    vm.runInNewContext(`(function(require, module, exports) {${js}\n})`, {
      Error,
      Date,
      console,
      process: { env: {}, platform: 'mock' },
      AbortController,
    })(localRequire, module, module.exports);
    cache[file] = module.exports;
    return module.exports;
  }
  const { runCli } = load('../cli.ts');
  async function run(args) {
    boundary = [];
    failure = undefined;
    const code = await runCli(args);
    return { code, failure, boundary };
  }

  for (const db of [
    ['--sqlite-path', 'mock.sqlite'],
    ['--sqlite-path=mock.sqlite'],
    ['--sqlite-path='],
  ]) {
    const result = await run(['project', 'create', 'Example', ...db, '--json']);
    assert.equal(result.code, 2, JSON.stringify(result.boundary));
    assert.match(result.failure.message, /--projects-root/);
    assert.deepEqual(result.boundary, []);
  }
  const emptyRoot = await run([
    'project',
    'create',
    'Example',
    '--sqlite-path',
    'mock.sqlite',
    '--projects-root=',
    '--json',
  ]);
  assert.equal(emptyRoot.code, 2);
  assert.match(emptyRoot.failure.message, /--projects-root/);
  assert.deepEqual(emptyRoot.boundary, []);

  boundary = [];
  failure = undefined;
  const direct = await load('./project-cmd.ts').handleProjectCommand(['create', 'Example'], {
    sqlitePath: 'mock.sqlite',
  });
  assert.equal(direct, 2);
  assert.match(failure.message, /--projects-root/);
  assert.deepEqual(boundary, []);

  for (const args of [['--sqlite-path', 'mock.sqlite', '--projects-root', 'mock-root'], []]) {
    const result = await run(['project', 'create', 'Example', ...args, '--json']);
    assert.equal(result.boundary[0]?.name, args.length ? 'resolve' : 'default database');
  }
  const native = await run([
    'project',
    'create',
    'Example',
    '--native',
    '--sqlite-path',
    'mock.sqlite',
    '--json',
  ]);
  assert.equal(native.boundary[0]?.name, 'createEmptyEditorProject');
  const nativeRoot = await run([
    'project',
    'create',
    'Example',
    '--native',
    '--sqlite-path',
    'mock.sqlite',
    '--projects-root',
    'mock-root',
  ]);
  assert.equal(nativeRoot.code, 2);
  assert.deepEqual(nativeRoot.boundary, []);
});
