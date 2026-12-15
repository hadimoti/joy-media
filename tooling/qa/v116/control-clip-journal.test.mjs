import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assertClipJournal } from './control-clip-journal.mjs';
import { inspectSource } from './inventory.mjs';

function sourceRows(path) {
  return inspectSource(path, readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8'));
}

test('credits the exact move within a ripple edit only after the ordered UI events and typed ledger agree', () => {
  const panel = sourceRows('apps/editor-web/src/TimelinePanel.tsx');
  const menu = sourceRows('apps/editor-web/src/TimelineContextMenu.tsx');
  const opener = panel.find(
    (row) => row.props?.['data-clip-id'] === '{clip.id}' && row.handlers.includes('onContextMenu'),
  );
  const leaf = menu.find(
    (row) => row.props?.role === '"menuitem"' && row.iterators.includes('menu.items.map'),
  );
  const rows = new Map([
    [opener.id, opener],
    [leaf.id, leaf],
  ]);
  const intro = { kind: 'video', id: 'intro', startUs: 0, durationUs: 10_000_000 };
  const product = { kind: 'video', id: 'product', startUs: 10_000_000, durationUs: 10_000_000 };
  const snapshot = (revision, clips) => ({
    revision,
    timeline: { compositions: { root: { tracks: [{ id: 'track-0', clips }] } } },
  });
  const scope = { compositionId: 'root', trackId: 'track-0' };
  const ledger = {
    projectId: 'golden-social-edit',
    before: snapshot(0, [intro, product]),
    after: snapshot(1, [{ ...product, startUs: 0 }]),
    undo: snapshot(2, [intro, product]),
    redo: snapshot(3, [{ ...product, startUs: 0 }]),
    final: snapshot(4, [intro, product]),
    transactions: [
      {
        revision: 1,
        checksum: 'a2b81da5',
        payload: {
          commands: [
            { type: 'timeline.removeClip', payload: { ...scope, clipId: 'intro' } },
            { type: 'timeline.moveClip', payload: { ...scope, clipId: 'product', newStartUs: 0 } },
          ],
        },
      },
    ],
  };
  const events = [
    {
      source: opener.id,
      domSource: opener.id,
      trusted: true,
      handler: 'onContextMenu',
      timelineClipId: 'intro',
      timelineTrackId: 'track-0',
    },
    {
      source: leaf.id,
      domSource: leaf.id,
      trusted: true,
      handler: 'onClick',
      role: 'menuitem',
      timelineContextLabel: 'Ripple delete',
      match: 'semantic-action',
    },
  ];
  const registration = { category: 'document-command', target: 'timeline.moveClip' };
  assert.doesNotThrow(() => assertClipJournal(registration, ledger, events, rows));
  for (const change of [
    (journal) => {
      journal.transactions[0].payload.commands.pop();
    },
    (journal) => {
      journal.transactions[0].payload.commands[1].payload.clipId = 'outro';
    },
    (journal) => {
      journal.transactions[0].payload.commands[1].payload.newStartUs = 10_000_000;
    },
    (journal) => {
      journal.transactions[0].revision = 0;
    },
    (journal) => {
      journal.final.timeline = journal.after.timeline;
    },
  ]) {
    const changed = structuredClone(ledger);
    change(changed);
    assert.throws(() => assertClipJournal(registration, changed, events, rows));
  }
  assert.throws(() => assertClipJournal(registration, ledger, [...events].reverse(), rows));
  assert.throws(() =>
    assertClipJournal(
      registration,
      ledger,
      [{ ...events[0], timelineTrackId: 'track-1' }, events[1]],
      rows,
    ),
  );
  assert.throws(() =>
    assertClipJournal({ ...registration, target: 'timeline.freezeFrame' }, ledger, events, rows),
  );
});
