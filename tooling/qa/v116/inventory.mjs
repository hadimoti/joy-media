import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '../../..');
const sourcePaths = [
  'apps/editor-web/src',
  'apps/desktop/src',
  'packages/commands/src',
  'packages/motion-core/src/looks/packs/index.ts',
  'packages/project-persistence/src/profile-settings-contract.ts',
  'packages/project-schema/src/text-template-catalog.ts',
  'packages/transition-shaders/src/categories.ts',
];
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
const namedCatalogs = new Set([
  'APP_MENU_GROUPS',
  'IPC_CHANNELS',
  'TOOLS',
  'SETTINGS_PAGE_IDS',
  'TEXT_TEMPLATES',
  'TRANSITION_CATEGORIES',
  'BUILT_IN_LOOK_PACKS',
  'WORKSPACE_PROFILE_PRESETS',
]);
const catalogFamily =
  /(?:ROUTES|REGISTR|FEATURE|COMMANDS|SHORTCUT|KEYBIND|PANEL_IDS|PANEL_COMPONENTS)/u;
const dispatch =
  /(?:^registerEditorPointerDndRoot|\.addPanel|\.register|\.registerHandler|\.bindKey|\.registerShortcut|\.setScope|\.handle|\.navigate|\.route)$/u;
const hash = (value) => createHash('sha256').update(value).digest('hex');

function excerpt(node, file) {
  return node.getText(file).replace(/\s+/gu, ' ').slice(0, 180);
}

function nameEvidence(node, file) {
  if (!node) return [];
  if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node)) {
    return nameEvidence(node.expression, file);
  }
  if (ts.isStringLiteralLike(node)) return [{ kind: 'exact', text: node.text }];
  if (ts.isConditionalExpression(node)) {
    return [node.whenTrue, node.whenFalse].flatMap((branch) => nameEvidence(branch, file));
  }
  if (ts.isTemplateExpression(node)) {
    return [
      {
        kind: 'template',
        parts: [node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)],
        substitutions: node.templateSpans.map(({ expression }) => excerpt(expression, file)),
      },
    ];
  }
  if (ts.isIdentifier(node) && node.text === 'undefined') return [];
  return [{ kind: 'expression', source: excerpt(node, file) }];
}

function actionContext(node, file) {
  const iterators = [];
  let scope;
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (ts.isCallExpression(ancestor) && ts.isPropertyAccessExpression(ancestor.expression)) {
      const { name, expression } = ancestor.expression;
      if (['map', 'flatMap', 'filter', 'forEach'].includes(name.text)) {
        iterators.push(`${excerpt(expression, file)}.${name.text}`);
      }
    }
    if (scope === undefined) {
      if (ts.isFunctionDeclaration(ancestor) && ancestor.name) scope = ancestor.name.text;
      if (ts.isVariableDeclaration(ancestor) && ts.isIdentifier(ancestor.name)) {
        scope = ancestor.name.text;
      }
    }
  }
  return { scope, iterators };
}

export function inspectSource(path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const sourceSha256 = hash(source);
  const rows = [];
  function row(node, kind, attributes) {
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
    rows.push({
      id: `${path}:${line + 1}:${character + 1}`,
      path,
      kind,
      sourceSha256,
      referenceSha256: hash(node.getText(file)),
      ...attributes,
    });
  }
  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(file);
      const props = {};
      const names = {};
      const spreads = [];
      for (const attr of node.attributes.properties) {
        if (ts.isJsxSpreadAttribute(attr)) {
          spreads.push(excerpt(attr.expression, file));
          continue;
        }
        const name = attr.name.getText(file);
        if (
          event.test(name) ||
          /^(?:role|type|title|className|disabled|readOnly|tabIndex|contentEditable|id|aria-.*|data-.*|label|name|href|value|open|selected)$/u.test(
            name,
          )
        ) {
          props[name] = attr.initializer ? excerpt(attr.initializer, file) : 'true';
        }
        if (['aria-label', 'title', 'label', 'data-action-id', 'data-menu-action'].includes(name)) {
          names[name] = nameEvidence(attr.initializer, file);
        }
      }
      const handlers = Object.keys(props).filter((key) => event.test(key));
      if (
        inputs.has(tag) ||
        components.test(tag) ||
        ['role', 'tabIndex', 'contentEditable', 'data-panel-id', 'data-clip-id'].some(
          (name) => name in props,
        ) ||
        handlers.length
      ) {
        const children = ts.isJsxElement(node.parent) ? node.parent.children : [];
        const firstChild = children[0];
        const text =
          firstChild && ts.isJsxText(firstChild) ? firstChild.getText(file).trim() : undefined;
        const content = children
          .flatMap((child) =>
            ts.isJsxText(child)
              ? [{ kind: 'exact', text: child.getText(file).trim() }]
              : ts.isJsxExpression(child)
                ? nameEvidence(child, file)
                : [],
          )
          .filter((name) => name.kind !== 'exact' || name.text !== '');
        if (content.length > 0) names.content = content;
        row(node, 'jsx', {
          tag,
          text: text || undefined,
          props,
          handlers,
          names,
          spreads,
          ...actionContext(node, file),
        });
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      (namedCatalogs.has(node.name.text) || catalogFamily.test(node.name.text)) &&
      node.initializer
    ) {
      const values = [];
      function readValues(child) {
        if (ts.isStringLiteral(child)) values.push(child.text);
        ts.forEachChild(child, readValues);
      }
      readValues(node.initializer);
      let initializer = node.initializer;
      while (
        ts.isAsExpression(initializer) ||
        ts.isSatisfiesExpression(initializer) ||
        ts.isParenthesizedExpression(initializer)
      )
        initializer = initializer.expression;
      const memberKeys = ts.isObjectLiteralExpression(initializer)
        ? initializer.properties.flatMap((property) => {
            const name = property.name;
            return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? [name.text] : [];
          })
        : undefined;
      row(node, 'catalog', { target: node.name.text, values: [...new Set(values)], memberKeys });
    }
    if (ts.isCallExpression(node)) {
      const target = node.expression.getText(file);
      const inputListener =
        target.endsWith('.addEventListener') &&
        /^['"](?:keydown|keyup|pointerdown|wheel|drop|contextmenu|focusin|focusout)['"]$/u.test(
          node.arguments[0]?.getText(file) ?? '',
        );
      if (dispatch.test(target) || inputListener)
        row(node, 'call', { target, arguments: node.arguments.map((arg) => excerpt(arg, file)) });
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return rows;
}

export function inventory({ sourceRoot = root } = {}) {
  const git = (...args) => execFileSync('git', args, { cwd: sourceRoot, encoding: 'utf8' }).trim();
  const files = [
    ...new Set(
      git('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...sourcePaths)
        .split('\0')
        .filter(
          (name) =>
            /\.(?:ts|tsx)$/u.test(name) &&
            !/\.(?:test|integration|synthetic)\./u.test(name) &&
            existsSync(resolve(sourceRoot, name)),
        ),
    ),
  ].sort();
  const sourceFiles = [];
  const rows = files.flatMap((name) => {
    const source = readFileSync(resolve(sourceRoot, name), 'utf8');
    sourceFiles.push({ path: name, sha256: hash(source) });
    return inspectSource(name, source);
  });
  if (!rows.length || new Set(rows.map(({ id }) => id)).size !== rows.length) {
    throw new Error('Empty or duplicate static inventory');
  }
  return { sha: git('rev-parse', 'HEAD'), files: files.length, sourceFiles, rows };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const path = process.argv[2];
  if (!path) throw new Error('Usage: node inventory.mjs <output.json>');
  const evidence = inventory();
  writeFileSync(path, JSON.stringify(evidence, null, 2) + '\n');
  console.log(`${evidence.rows.length} static references in ${evidence.files} source files`);
}
