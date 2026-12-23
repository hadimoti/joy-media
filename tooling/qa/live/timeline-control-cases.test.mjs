import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { timelineControlCases } from './timeline-control-cases.mjs';

const read = (rel) => readFileSync(new URL(`../../../${rel}`, import.meta.url), 'utf8');
const PANEL = 'apps/editor-web/src/TimelinePanel.tsx';
const GAP_SLOT = 'apps/editor-web/src/TimelineGapSlot.tsx';
const VISIBILITY = 'apps/editor-web/src/TimelineTrackVisibilityButton.tsx';
const COLOR_MENU = 'apps/editor-web/src/TimelineTrackColorMenu.tsx';
const COMMANDS = 'apps/editor-web/src/commands/timeline-commands.tsx';

const FIELDS = ['id', 'label', 'scope', 'prerequisite', 'expected', 'evidence'];
const SCOPE_PREFIXES = ['toolbar.', 'track-list.', 'track-row.'];

/**
 * Every `aria-label=` attribute in each inventoried file, one claim per attribute.
 * `labels` lists the case labels it renders (control claims). `static` claims are
 * non-interactive (groups, notes, status spans) and are not inventoried as controls.
 * `fragment` must occur verbatim in the source, so a renamed attribute fails here.
 */
const SOURCE_CLAIMS = {
  [PANEL]: [
    {
      fragment: 'aria-label={`${label}, ${durationLabel}',
      labels: ['<clip label>, <duration>, <start>–<end>'],
    },
    {
      fragment: "aria-label={`${rateStretch ? 'Stretch' : 'Trim'} start of ${label}`}",
      labels: ['Trim start of <clip label>', 'Stretch start of <clip label>'],
    },
    {
      fragment: "aria-label={`${rateStretch ? 'Stretch' : 'Trim'} end of ${label}`}",
      labels: ['Trim end of <clip label>', 'Stretch end of <clip label>'],
    },
    {
      fragment: 'aria-label={`Relink ${missingName}`}',
      labels: ['Relink <missing media>'],
    },
    {
      fragment: "aria-label={`${family === 'audio' ? 'Audio' : 'Visual'} runway.",
      labels: [
        'Visual runway. Open media library to add a layer.',
        'Audio runway. Open media library to add a layer.',
      ],
    },
    { fragment: 'aria-label="Back to parent timeline"', labels: ['Back to parent timeline'] },
    { fragment: 'aria-label="Add track"', labels: ['Add track'] },
    { fragment: 'aria-label="Add empty track"', labels: ['Add empty track'] },
    {
      fragment: "aria-label={splitToolActive ? 'Split tool' : 'Select tool'}",
      labels: ['Select tool', 'Split tool'],
    },
    { fragment: 'aria-label="Cursor mode"', labels: ['Cursor mode'] },
    { fragment: 'aria-label="Add marker at playhead"', labels: ['Add marker at playhead'] },
    { fragment: 'aria-label="Ripple edit tool"', labels: ['Ripple edit tool'] },
    { fragment: 'aria-label="Slip edit tool"', labels: ['Slip edit tool'] },
    { fragment: 'aria-label="Rate Stretch tool"', labels: ['Rate Stretch tool'] },
    { fragment: 'aria-label="Paste clip"', labels: ['Paste clip'] },
    {
      fragment: "aria-label={selectedMarkerId !== undefined ? 'Remove marker' : 'Ripple delete'}",
      labels: ['Remove marker', 'Ripple delete'],
    },
    { fragment: 'aria-label="Split at playhead"', labels: ['Split at playhead'] },
    { fragment: 'aria-label="Subject masking"', labels: ['Subject masking'] },
    { fragment: 'aria-label="Crop"', labels: ['Crop'] },
    { fragment: 'aria-label="Undo"', labels: ['Undo'] },
    { fragment: 'aria-label="Redo"', labels: ['Redo'] },
    { fragment: 'aria-label="Timeline track height"', labels: ['Timeline track height'] },
    {
      fragment: 'aria-label="Timeline track height options"',
      labels: ['Timeline track height options'],
    },
    {
      fragment: "aria-label={snapping ? 'Snapping enabled' : 'Snapping disabled'}",
      labels: ['Snapping enabled', 'Snapping disabled'],
    },
    { fragment: 'aria-label="Zoom out"', labels: ['Zoom out'] },
    { fragment: 'aria-label="Timeline zoom"', labels: ['Timeline zoom'] },
    { fragment: 'aria-label="Zoom in"', labels: ['Zoom in'] },
    { fragment: 'aria-label="Fit timeline to width"', labels: ['Fit timeline to width'] },
    { fragment: 'aria-label="Follow mode"', static: 'zoom mode status span' },
    { fragment: 'aria-label="Curves"', labels: ['Curves'] },
    { fragment: 'aria-label="Captions"', labels: ['Captions'] },
    {
      fragment: 'aria-label={`${trackLabel} track`}',
      static: 'role=group track container',
    },
    {
      fragment: 'aria-label={`${trackCode} has active DSP`}',
      static: 'active DSP status dot span',
    },
    {
      fragment: 'aria-label={`${trackCode} track controls`}',
      static: 'group wrapper for track buttons',
    },
    {
      fragment: 'aria-label={`Change label color for ${trackName}`}',
      labels: ['Change label color for <track name>'],
    },
    {
      fragment: "aria-label={`${track.locked ? 'Unlock' : 'Lock'} ${trackCode}`}",
      labels: ['Lock <track code>', 'Unlock <track code>'],
    },
    {
      fragment: "aria-label={`${track.muted ? 'Unmute' : 'Mute'} ${trackCode}`}",
      labels: ['Mute <track code>', 'Unmute <track code>'],
    },
    {
      fragment: "aria-label={`${track.solo ? 'Unsolo' : 'Solo'} ${trackCode}`}",
      labels: ['Solo <track code>', 'Unsolo <track code>'],
    },
    {
      fragment: 'aria-label={`Insert media on ${trackCode} track`}',
      labels: ['Insert media on <track code> track'],
    },
    {
      fragment: 'aria-label={`${marker.label}. Delete to remove.`}',
      labels: ['<marker label>. Delete to remove.'],
    },
    { fragment: 'aria-label={`Remove ${marker.label}`}', labels: ['Remove <marker label>'] },
  ],
  [GAP_SLOT]: [
    {
      fragment: 'aria-label={`Empty span in ${trackLabel}, ${durationLabel}',
      labels: ['Empty span in <track label>, <duration>, <start>–<end>'],
    },
    { fragment: 'aria-label="Gap actions"', labels: ['Gap actions'] },
  ],
  [VISIBILITY]: [
    {
      fragment: 'aria-label={visible ? `Hide ${trackLabel}` : `Show ${trackLabel}`}',
      labels: ['Hide <track code>', 'Show <track code>'],
    },
  ],
  [COLOR_MENU]: [
    { fragment: 'aria-label="Track color"', labels: ['Track color'] },
    // Choice names come from COLOR_LABELS, checked separately below.
    { fragment: 'aria-label={name}', labels: ['Default'], colorLabels: true },
  ],
};

/** Buttons / menuitems named by visible text (no aria-label attribute), anchored on a unique fragment. */
const TEXT_NAMED_CONTROLS = [
  { file: PANEL, fragment: 'aria-expanded={dataLanesOpen}', label: 'Data Lanes' },
  {
    file: PANEL,
    fragment: '<span className="timeline-toolbar-drawer-label">Add video track</span>',
    label: 'Add video track',
  },
  {
    file: PANEL,
    fragment: '<span className="timeline-toolbar-drawer-label">Add audio track</span>',
    label: 'Add audio track',
  },
  {
    file: PANEL,
    fragment: '<span className="timeline-toolbar-drawer-label">Select</span>',
    label: 'Select',
  },
  {
    file: PANEL,
    fragment: '<span className="timeline-toolbar-drawer-label">Split</span>',
    label: 'Split',
  },
  { file: PANEL, fragment: '<span>Large</span>', label: 'Large' },
  { file: PANEL, fragment: '<span>Small</span>', label: 'Small' },
  {
    file: GAP_SLOT,
    fragment: 'className="timeline-gap-context-action"',
    label: 'Ripple Delete Gap',
  },
];

const CONTEXT_MENU_LABELS = {
  [COMMANDS]: ["label: 'Remove Track'", "label: currentVisible ? 'Hide Track' : 'Show Track'"],
};

const caseLabels = timelineControlCases.map((c) => c.label);

function claimedLabels() {
  return Object.values(SOURCE_CLAIMS)
    .flat()
    .flatMap((claim) => claim.labels ?? []);
}

function ariaLabelAttributeCount(src) {
  return src
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//') && /aria-label=/.test(line)).length;
}

test('case ids are unique and non-empty strings', () => {
  const ids = timelineControlCases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, 'duplicate case id');
  for (const id of ids) assert.equal(typeof id, 'string');
  for (const c of timelineControlCases) assert.notEqual(c.id.trim(), '');
});

test('rows and the case list are frozen with exactly the six string fields', () => {
  assert.ok(Object.isFrozen(timelineControlCases), 'case list must be frozen');
  for (const c of timelineControlCases) {
    assert.ok(Object.isFrozen(c), `row ${c.id} must be frozen`);
    assert.deepEqual(Object.keys(c).sort(), [...FIELDS].sort(), `row ${c.id} fields`);
    for (const field of FIELDS) {
      assert.equal(typeof c[field], 'string', `${c.id}.${field} must be a string`);
      assert.notEqual(c[field].trim(), '', `${c.id}.${field} must not be empty`);
    }
  }
});

test('every scope names the toolbar, the track list or a track row', () => {
  for (const c of timelineControlCases) {
    assert.ok(
      SCOPE_PREFIXES.some((prefix) => c.scope.startsWith(prefix)),
      `${c.id} scope "${c.scope}" is not toolbar, track-list or track-row`,
    );
  }
});

test('repeated labels have distinct scopes', () => {
  const byLabel = new Map();
  for (const c of timelineControlCases) {
    byLabel.set(c.label, [...(byLabel.get(c.label) ?? []), c]);
  }
  const repeated = [...byLabel.entries()].filter(([, rows]) => rows.length > 1);
  for (const [label, rows] of repeated) {
    const scopes = rows.map((r) => r.scope);
    assert.equal(new Set(scopes).size, scopes.length, `"${label}" repeats in one scope: ${scopes}`);
  }
});

test('dual-state toolbar controls, marker vs clip removal, and TimelineGapSlot controls have separate rows', () => {
  const labels = new Set(caseLabels);
  for (const label of [
    'Select tool',
    'Split tool',
    'Rate Stretch tool',
    'Snapping enabled',
    'Snapping disabled',
    'Ripple delete',
    'Remove marker',
    'Empty span in <track label>, <duration>, <start>–<end>',
    'Gap actions',
    'Ripple Delete Gap',
  ]) {
    assert.ok(labels.has(label), `missing row for "${label}"`);
  }
  const ripple = timelineControlCases.find((c) => c.label === 'Ripple delete');
  const removeMarker = timelineControlCases.find((c) => c.label === 'Remove marker');
  assert.match(ripple.expected, /clip removal/);
  assert.match(removeMarker.expected, /marker removal/);
});

test('track eye, color, lock, mute, solo and insertion each have a row per state or action', () => {
  const labels = new Set(caseLabels);
  for (const label of [
    'Change label color for <track name>',
    'Lock <track code>',
    'Unlock <track code>',
    'Hide <track code>',
    'Show <track code>',
    'Mute <track code>',
    'Unmute <track code>',
    'Solo <track code>',
    'Unsolo <track code>',
    'Insert media on <track code> track',
  ]) {
    assert.ok(labels.has(label), `missing track-row control "${label}"`);
  }
});

test('toolbar Add track drawer and its visual/audio track entries are inventoried', () => {
  for (const label of ['Add track', 'Add empty track', 'Add video track', 'Add audio track']) {
    assert.ok(caseLabels.includes(label), `missing "${label}"`);
  }
});

test('the color menu lists every COLOR_LABELS choice plus Default', () => {
  const src = read(COLOR_MENU);
  const block = src.slice(
    src.indexOf('const COLOR_LABELS'),
    src.indexOf('};', src.indexOf('const COLOR_LABELS')),
  );
  const names = [...block.matchAll(/:\s*'([A-Za-z]+)'/g)].map((m) => m[1]).sort();
  assert.ok(names.length >= 8, 'COLOR_LABELS block parsed');
  const colorRows = timelineControlCases
    .filter((c) => c.scope === 'track-row.color-menu' && c.label !== 'Track color')
    .map((c) => c.label)
    .sort();
  assert.deepEqual(colorRows, ['Default', ...names].sort());
});

test('Split at playhead is present in TimelinePanel and its row is no longer pending', () => {
  const row = timelineControlCases.find((c) => c.label === 'Split at playhead');
  assert.ok(row, 'missing Split at playhead row');
  assert.doesNotMatch(row.expected, /ABSENT|pending implementation/);
  assert.ok(
    read(PANEL).includes('aria-label="Split at playhead"'),
    'TimelinePanel lost the Split at playhead control',
  );
});

test('every aria-label attribute in the inventoried files is claimed, and each claim exists in source', () => {
  for (const [file, claims] of Object.entries(SOURCE_CLAIMS)) {
    const src = read(file);
    assert.equal(
      ariaLabelAttributeCount(src),
      claims.length,
      `${file}: aria-label count changed; inventory the new control or mark it static`,
    );
    for (const claim of claims) {
      assert.ok(
        src.includes(claim.fragment),
        `${file}: claimed fragment not found: ${claim.fragment}`,
      );
    }
  }
});

test('every control claim names only inventoried labels', () => {
  for (const claim of Object.values(SOURCE_CLAIMS).flat()) {
    for (const label of claim.labels ?? []) {
      if (claim.colorLabels) continue;
      assert.ok(caseLabels.includes(label), `claimed label "${label}" has no case row`);
    }
  }
});

test('every inventoried case label is claimed by source or by a menu', () => {
  const claimed = new Set(claimedLabels());
  for (const label of [
    'Default',
    'Violet',
    'Iris',
    'Caribbean',
    'Lavender',
    'Cerulean',
    'Forest',
    'Rose',
    'Mango',
  ]) {
    claimed.add(label);
  }
  claimed.add('Remove Track');
  claimed.add('Hide Track');
  claimed.add('Show Track');
  for (const { file, fragment, label } of TEXT_NAMED_CONTROLS) {
    assert.ok(
      read(file).includes(fragment),
      `${file}: text-named control anchor not found: ${fragment}`,
    );
    claimed.add(label);
  }
  for (const label of caseLabels) {
    assert.ok(claimed.has(label), `case "${label}" is not claimed by any source attribute or menu`);
  }
});

test('track header context menu labels exist in the command source', () => {
  const src = read(COMMANDS);
  for (const fragment of CONTEXT_MENU_LABELS[COMMANDS]) {
    assert.ok(src.includes(fragment), `missing context menu fragment: ${fragment}`);
  }
});
