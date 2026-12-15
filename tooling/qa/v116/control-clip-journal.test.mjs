import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assertClipJournal, assertDirectClipJournal } from './control-clip-journal.mjs';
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

const mediaHash = '6f2f49088596919d2b406d994e54b896b416a89ed3ffd21d573feedc7bcf20d8';
for (const replacement of [false, true]) {
  const target = replacement ? 'timeline.setClipAsset' : 'timeline.trimClipStart';
  test(`requires the specific trusted input, exact graph and reversible document journal for ${target}`, () => {
    const row = replacement
      ? sourceRows('apps/editor-web/src/MissingMediaSection.tsx').find(({ props }) =>
          props?.onChange?.includes('overrideWithFile(entry, file)'),
        )
      : sourceRows('apps/editor-web/src/TimelinePanel.tsx').find(
          ({ props }) => props?.['data-trim-edge'] === '"start"',
        );
    const rows = new Map([[row.id, row]]);
    const registration = { category: 'document-command', target };
    const prior = {
      kind: 'video',
      id: 'intro',
      startUs: 0,
      durationUs: 2_000_000,
      sourceInUs: 0,
      assetId: 'offline',
    };
    const updated = replacement
      ? { ...prior, assetId: 'replacement' }
      : { ...prior, startUs: 100_000, sourceInUs: 100_000, durationUs: 1_900_000 };
    const visualBefore = {
      assets: { offline: { id: 'offline', displayName: 'QA offline video' } },
    };
    const visualAfter = {
      assets: {
        ...visualBefore.assets,
        replacement: {
          id: 'replacement',
          kind: 'video',
          displayName: 'QA offline video (replacement)',
          bytes: 439333,
          sha256: mediaHash,
        },
      },
    };
    const snapshot = (revision, clip, visual) => ({
      revision,
      timeline: {
        rootCompositionId: 'root',
        compositions: { root: { tracks: [{ id: 'track-0', clips: [clip] }] } },
      },
      ...(replacement ? { visual } : {}),
    });
    const journal = {
      projectId: replacement ? 'qa-offline-replacement' : 'golden-social-edit',
      before: snapshot(1, prior, visualBefore),
      after: snapshot(2, updated, visualAfter),
      undo: snapshot(3, prior, visualBefore),
      redo: snapshot(4, updated, visualAfter),
      final: snapshot(5, prior, visualBefore),
      transactions: [
        {
          revision: 2,
          checksum: 'a2b81da5',
          payload: {
            commands: [
              {
                type: target,
                payload: {
                  compositionId: 'root',
                  trackId: 'track-0',
                  clipId: 'intro',
                  ...(replacement ? { assetId: 'replacement' } : { newStartUs: 100_000 }),
                },
              },
            ],
          },
        },
      ],
    };
    const event = {
      source: row.id,
      domSource: row.id,
      trusted: true,
      match: 'semantic-action',
      ...(replacement
        ? {
            handler: 'onChange',
            missingAssetId: 'offline',
            pickedFile: 'asset-outro.mp4',
            pickedFileBytes: 439333,
          }
        : {
            handler: 'onKeyDown',
            key: 'ArrowRight',
            timelineTrimEdge: 'start',
            timelineTrimClipId: 'intro',
            timelineTrackId: 'track-0',
          }),
    };
    assert.doesNotThrow(() => assertDirectClipJournal(registration, journal, [event], rows));
    for (const corrupted of [
      { ...event, trusted: false },
      { ...event, ...(replacement ? { missingAssetId: 'another-asset' } : { key: 'ArrowLeft' }) },
    ]) {
      assert.throws(() => assertDirectClipJournal(registration, journal, [corrupted], rows));
    }
    const altered = structuredClone(journal);
    if (replacement) altered.after.visual.assets.replacement.sha256 = 'f'.repeat(64);
    else altered.transactions[0].payload.commands[0].payload.newStartUs += 1;
    assert.throws(() => assertDirectClipJournal(registration, altered, [event], rows));
    const failedUndo = structuredClone(journal);
    if (replacement) failedUndo.undo.visual = failedUndo.after.visual;
    else failedUndo.undo.timeline = failedUndo.after.timeline;
    assert.throws(() => assertDirectClipJournal(registration, failedUndo, [event], rows));
  });
}
