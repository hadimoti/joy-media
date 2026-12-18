import { relative, resolve } from 'node:path';
import ts from 'typescript';
import editorConfig from '../../../apps/editor-web/vite.config.ts';

const root = resolve(import.meta.dirname, '../../..');
const handlers =
  /^on(?:Click|Change|Input|Pointer|Mouse|Key|Wheel|ContextMenu|Drop|Drag|Submit|Select|Checked|Toggle|ValueChange|OpenChange)/u;

const witness = {
  name: 'joy-v116-jsx-witness',
  enforce: 'pre',
  apply: 'serve',
  transform(source, id) {
    const path = relative(root, id.split('?')[0]).replaceAll('\\', '/');
    if (!path.startsWith('apps/editor-web/src/') || !path.endsWith('.tsx')) return;
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const edits = new Map();
    const insert = (index, text) => edits.set(index, (edits.get(index) ?? '') + text);
    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(file);
        if (!/^[a-z][a-z0-9]*$/u.test(tag)) {
          ts.forEachChild(node, visit);
          return;
        }
        const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
        const sourceId = JSON.stringify(`${path}:${line + 1}:${character + 1}`);
        for (const attr of node.attributes.properties) {
          if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name)) continue;
          if (
            !handlers.test(attr.name.text) ||
            !attr.initializer ||
            !ts.isJsxExpression(attr.initializer)
          )
            continue;
          const expression = attr.initializer.expression;
          if (!expression) continue;
          insert(
            expression.getStart(file),
            `globalThis.__joyWrapControl(${sourceId}, ${JSON.stringify(attr.name.text)}, (`,
          );
          insert(expression.end, '))');
        }
        // A rendered marker also locates passive JSX, such as a shortcut-reference row.
        const end = node.end - (ts.isJsxSelfClosingElement(node) ? 2 : 1);
        insert(end, ` data-joy-qa-source={${sourceId}} `);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    if (edits.size === 0) return;
    let tail = source.length;
    const parts = [];
    for (const [index, edit] of [...edits].sort(([a], [b]) => b - a)) {
      parts.unshift(edit, source.slice(index, tail));
      tail = index;
    }
    // The catalog loads editor modules as well as the app and has no event sink.
    return {
      code:
        'globalThis.__joyWrapControl ??= (_source, _handler, callback) => callback;\n' +
        source.slice(0, tail) +
        parts.join(''),
      map: null,
    };
  },
};

export default { ...editorConfig, plugins: [witness, ...editorConfig.plugins] };
