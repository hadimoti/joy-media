import assert from 'node:assert/strict';
import test from 'node:test';
import { monitorControls } from './control-catalog.mjs';
import { inventory } from './inventory.mjs';

const current = inventory();

test('preserves the Monitor actions and binds each one to its current source handler', () => {
  const expected = [
    ['scale', 'monitor/MonitorTransport.tsx', 'onClick'],
    ['close-scale', 'monitor/MonitorTransport.tsx', 'onClick'],
    ['zoom-fit', 'monitor/MonitorTransport.tsx', 'onClick'],
    ['zoom-preset', 'monitor/MonitorTransport.tsx', 'onClick'],
    ['zoom-percent', 'monitor/MonitorTransport.tsx', 'onKeyDown'],
    ['fullscreen', 'monitor/MonitorTransport.tsx', 'onClick'],
    ['proxy', 'CanvasFormatMenu.tsx', 'onChange'],
    ['quality', 'monitor/MonitorTransport.tsx', 'onChange'],
    ['format', 'App.tsx', 'onClick'],
  ];
  const actions = monitorControls(current.rows);
  assert.deepEqual(
    actions.map(({ id }) => id),
    expected.map(([id]) => `monitor-control/${id}`),
  );
  assert.equal(new Set(actions.map(({ sourceRef }) => sourceRef)).size, expected.length);
  for (const [index, [target, file, handler]] of expected.entries()) {
    const action = actions[index];
    const row = current.rows.find(({ id }) => id === action.sourceRef);
    assert.equal(action.target, target);
    assert.equal(action.handler, handler);
    assert.equal(row.kind, 'jsx');
    assert.equal(row.path, `apps/editor-web/src/${file}`);
    assert(row.handlers.includes(handler));
  }
});

test('reports missing and ambiguous anchors without dropping their action', () => {
  const proxy = monitorControls(current.rows).find(({ target }) => target === 'proxy');
  const anchor = current.rows.find(({ id }) => id === proxy.sourceRef);
  assert.throws(
    () => monitorControls(current.rows.filter(({ id }) => id !== anchor.id)),
    /Monitor action source: proxy .*CanvasFormatMenu\.tsx.*found 0/u,
  );
  assert.throws(
    () => monitorControls([...current.rows, { ...anchor, id: `${anchor.id}:duplicate` }]),
    /Monitor action source: proxy .*CanvasFormatMenu\.tsx.*found 2/u,
  );
});

test('binds Format to the shell trigger, Proxy to its dialog checkbox and Scale to the zoom drawer', () => {
  const rows = new Map(current.rows.map((row) => [row.id, row]));
  const actions = new Map(monitorControls(current.rows).map((action) => [action.target, action]));
  const source = (action) => rows.get(actions.get(action).sourceRef);

  assert.equal(source('format').props['aria-controls'], '{CANVAS_FORMAT_POPOVER_ID}');
  assert.deepEqual(source('format').names['aria-label'][0].parts, ['Format: ', '', '']);
  assert.equal(source('proxy').props.type, '"checkbox"');
  assert.equal(source('scale').props['aria-controls'], '"monitor-zoom-drawer"');
  assert.equal(source('quality').tag, 'select');
});
