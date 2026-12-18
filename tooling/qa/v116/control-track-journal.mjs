import assert from 'node:assert/strict';
import { TRACK_DOCUMENT_COMMANDS, isSourceAction } from './control-source-evidence.mjs';

export const TRACK_JOURNAL_VARIANT = 'track-journal-undo';

/** Verify the bounded source-browser document-command record independently of its pass label. */
export function assertTrackJournal(registration, journal, witnesses, sourceRows) {
  const spec = TRACK_DOCUMENT_COMMANDS[registration.target];
  assert(
    registration.category === 'document-command' &&
      spec &&
      journal?.projectId === 'golden-social-edit',
    'Missing reference track journal',
  );
  const { before, after, undo, transactions } = journal;
  assert(
    [before?.revision, after?.revision, undo?.revision].every(Number.isSafeInteger) &&
      before.revision >= 0 &&
      after.revision === before.revision + 1 &&
      undo.revision === after.revision + 1,
    'Expected one command revision followed by one Undo revision',
  );
  assert.equal(transactions?.length, 1, 'Expected exactly one new journal transaction');
  const [{ revision, payload, checksum }] = transactions;
  assert.equal(revision, after.revision);
  assert.match(checksum, /^[a-f0-9]{8}$/u, 'Missing journal checksum');
  assert.equal(payload.commands?.length, 1, 'Expected exactly one typed command');
  const [command] = payload.commands;
  assert.equal(command.type, registration.target, 'Wrong document command type');
  assert.equal(command.payload?.compositionId, 'root', 'Wrong composition');
  assert(Array.isArray(before.tracks), 'Missing initial tracks');
  if (spec.field) {
    const track = before.tracks.find(({ id }) => id === 'track-0');
    assert(track && track[spec.field] !== spec.value, 'Expected a mutation on reference track-0');
    assert.deepEqual(command.payload, {
      compositionId: 'root',
      trackId: track.id,
      [spec.field]: spec.value,
    });
    assert.deepEqual(
      after.tracks,
      before.tracks.map((entry) =>
        entry.id === track.id ? { ...entry, [spec.field]: spec.value } : entry,
      ),
    );
  } else {
    const track = command.payload?.track;
    assert(
      track?.family === 'visual' &&
        track.kind === 'video' &&
        track.enabled === true &&
        typeof track.id === 'string' &&
        track.id.length > 0 &&
        !before.tracks.some(({ id }) => id === track.id) &&
        Array.isArray(track.clips) &&
        track.clips.length === 0,
      'Expected one new empty visual track',
    );
    assert.deepEqual(after.tracks, [...before.tracks, track]);
  }
  assert.deepEqual(undo.tracks, before.tracks, 'Undo must restore the exact tracks');
  const leaf = witnesses.findIndex(
    (entry) =>
      entry.match === 'semantic-action' &&
      isSourceAction(registration, sourceRows.get(entry.source), entry, TRACK_JOURNAL_VARIANT),
  );
  assert(leaf !== -1, 'Missing trusted document control');
  if (registration.target === 'timeline.setTrackLabelColor')
    assert(
      witnesses
        .slice(0, leaf)
        .some(
          (entry) =>
            entry.trusted === true &&
            entry.handler === 'onClick' &&
            entry.source === entry.domSource &&
            entry.timelineTrackId === 'track-0' &&
            sourceRows.get(entry.source)?.path === 'apps/editor-web/src/TimelinePanel.tsx' &&
            sourceRows.get(entry.source)?.props?.title === '"Change track color"' &&
            entry.name?.startsWith('Change label color for '),
        ),
      'Missing trusted reference-track color picker opener',
    );
}
