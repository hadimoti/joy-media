import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import base from '../../../vitest.config.ts';

const root = resolve(import.meta.dirname, '../../..');
const observation = resolve(import.meta.dirname, 'contract-observation.mjs').replaceAll('\\', '/');
const targets = {
  'apps/desktop/src/main/ipc-handlers.ts': {
    function: 'createIpcHandlers',
    expression: (text) => text === 'handlers',
    handlerMap: true,
  },
  'apps/desktop/src/main/media-channel.ts': {
    function: 'createMediaChannelHandlers',
    expression: (text) => text.startsWith('Object.assign(handlers,'),
    handlerMap: true,
  },
  'packages/commands/src/commands.ts': {
    function: 'applyCommand',
    prefix: "'document-command', command.type",
    suffix: 'project',
    expression: (text) => text === 'result',
    errorCategory: 'document-command',
  },
  'packages/commands/src/graph-commands.ts': {
    function: 'applyGraphCommand',
    prefix: "'graph-command', command.type",
    suffix: 'graph',
    expression: (text) => text === 'result',
    errorCategory: 'graph-command',
  },
  'packages/commands/src/artifact-commands.ts': {
    function: 'applyArtifactCommand',
    prefix: "'artifact-command', command.type",
    suffix: 'store',
    expression: (text) => text === 'result',
    errorCategory: 'artifact-command',
  },
  'packages/motion-core/src/looks/compile.ts': {
    function: 'compileLook',
    prefix: "'look-pack', input.definition.id",
    suffix: 'input.format',
    expression: () => true,
  },
};

const witness = {
  name: 'joy-v116-contract-witness',
  enforce: 'pre',
  transform(source, id) {
    const path = relative(root, id.split('?')[0]).replaceAll('\\', '/');
    const target = targets[path];
    if (!target) return;
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const fn = file.statements.find(
      (statement) =>
        ts.isFunctionDeclaration(statement) && statement.name?.text === target.function,
    );
    if (!fn?.body) throw new Error(`Missing contract function ${path}:${target.function}`);
    const edits = [];
    const visit = (node) => {
      if (ts.isFunctionLike(node)) return;
      if (
        ts.isReturnStatement(node) &&
        node.expression &&
        target.expression(node.expression.getText(file))
      ) {
        edits.push(node.expression);
      }
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
    if (edits.length === 0)
      throw new Error(`Missing witnessed return in ${path}:${target.function}`);
    const output = process.env.JOY_V116_CONTRACT_OUTPUT;
    if (!output) throw new Error('Set JOY_V116_CONTRACT_OUTPUT to a fresh evidence directory');
    appendFileSync(
      resolve(output, 'sources.ndjson'),
      JSON.stringify({
        path,
        function: target.function,
        sha256: createHash('sha256').update(source).digest('hex'),
        returns: edits.map(
          (node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
        ),
      }) + '\n',
    );
    let code = source;
    for (const expression of edits.reverse()) {
      const start = expression.getStart(file);
      const end = expression.end;
      const extra = target.suffix ? `, ${target.suffix}` : '';
      const original = code.slice(start, end);
      const wrapped = target.handlerMap
        ? original.replace('handlers', '__joyObserveMediaHandlers(handlers)')
        : `__joyRecordContract(${target.prefix}, (${original})${extra})`;
      code = code.slice(0, start) + wrapped + code.slice(end);
    }
    if (target.errorCategory) {
      const start = fn.body.getStart(file) + 1;
      const end = code.lastIndexOf('}', fn.body.end - 1 + code.length - source.length);
      code =
        code.slice(0, start) +
        '\ntry {' +
        code.slice(start, end) +
        `} catch (error) { __joyRecordContract(${JSON.stringify(target.errorCategory)}, command?.type, { code: error?.code }); throw error; }\n` +
        code.slice(end);
    }
    return {
      code:
        `import { recordContract as __joyRecordContract, observeMediaHandlers as __joyObserveMediaHandlers } from ${JSON.stringify(observation)};\n` +
        code,
      map: null,
    };
  },
};

export default { ...base, plugins: [witness, ...(base.plugins ?? [])] };
