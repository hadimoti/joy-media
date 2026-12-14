import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '../../..');
const roots = ['apps/editor-web/src', 'apps/desktop/src', 'packages/commands/src'];
const inputs = new Set([
  'button',
  'input',
  'textarea',
  'select',
  'option',
  'summary',
  'a',
  'label',
]);
const components =
  /(?:Button|Checkbox|Combobox|Dropdown|Field|Input|Link|MenuItem|Popover|Radio|Select|Slider|Spinbutton|Switch|Tab|Toggle|ToolbarAction|Trigger)$/u;
const event =
  /^on(?:Click|Change|Input|Pointer|Mouse|Key|Wheel|ContextMenu|Drop|Drag|Submit|Select|Checked|Toggle|ValueChange|OpenChange)/u;
const catalogs =
  /(?:^APP_MENU_GROUPS$|^IPC_CHANNELS$|ROUTES|REGISTR|FEATURE|COMMANDS|SHORTCUT|KEYBIND|PANEL_IDS|PANEL_COMPONENTS|^TOOLS$)/u;
const dispatch =
  /(?:\.addPanel|\.register|\.registerHandler|\.bindKey|\.registerShortcut|\.handle|\.navigate|\.route)$/u;

function excerpt(node, file) {
  return node.getText(file).replace(/\s+/gu, ' ').slice(0, 180);
}

export function inspectSource(path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const rows = [];
  function row(node, kind, attributes) {
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
    rows.push({ id: `${path}:${line + 1}:${character + 1}`, path, kind, ...attributes });
  }
  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(file);
      const props = {};
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr)) continue;
        const name = attr.name.getText(file);
        if (
          event.test(name) ||
          /^(?:role|type|title|disabled|readOnly|tabIndex|id|aria-.*|data-.*|label|name|href|value|open|selected)$/u.test(
            name,
          )
        ) {
          props[name] = attr.initializer ? excerpt(attr.initializer, file) : 'true';
        }
      }
      const handlers = Object.keys(props).filter((key) => event.test(key));
      if (inputs.has(tag) || components.test(tag) || 'role' in props || handlers.length) {
        const firstChild = ts.isJsxElement(node.parent) ? node.parent.children[0] : undefined;
        const text =
          firstChild && ts.isJsxText(firstChild) ? firstChild.getText(file).trim() : undefined;
        row(node, 'jsx', { tag, text: text || undefined, props, handlers });
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      catalogs.test(node.name.text) &&
      node.initializer
    ) {
      const values = [];
      function readValues(child) {
        if (ts.isStringLiteral(child)) values.push(child.text);
        ts.forEachChild(child, readValues);
      }
      readValues(node.initializer);
      row(node, 'catalog', { target: node.name.text, values: [...new Set(values)] });
    }
    if (ts.isCallExpression(node)) {
      const target = node.expression.getText(file);
      const addKey =
        target.endsWith('.addEventListener') &&
        /^['"](?:keydown|keyup|pointerdown|wheel|drop|contextmenu)['"]$/u.test(
          node.arguments[0]?.getText(file) ?? '',
        );
      if (dispatch.test(target) || addKey)
        row(node, 'call', { target, arguments: node.arguments.map((arg) => excerpt(arg, file)) });
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return rows;
}

export function inventory() {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const files = git('ls-files', '-z', '--', ...roots)
    .split('\0')
    .filter(
      (name) => /\.(?:ts|tsx)$/u.test(name) && !/\.(?:test|integration|synthetic)\./u.test(name),
    );
  const rows = files.flatMap((name) =>
    inspectSource(name, readFileSync(resolve(root, name), 'utf8')),
  );
  if (!rows.length || new Set(rows.map(({ id }) => id)).size !== rows.length) {
    throw new Error('Empty or duplicate static inventory');
  }
  return { sha: git('rev-parse', 'HEAD'), files: files.length, rows };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const path = process.argv[2];
  if (!path) throw new Error('Usage: node inventory.mjs <output.json>');
  const evidence = inventory();
  writeFileSync(path, JSON.stringify(evidence, null, 2) + '\n');
  console.log(`${evidence.rows.length} static references in ${evidence.files} source files`);
}
