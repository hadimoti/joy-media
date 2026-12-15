import assert from 'node:assert/strict';
import {
  CLIP_DOCUMENT_ROUTES,
  CLIP_JOURNAL_VARIANT,
  DIRECT_CLIP_JOURNAL_VARIANT,
  clipCommandTarget,
  isSourceAction,
} from './control-source-evidence.mjs';

const rootTrack = ({ timeline }) =>
  timeline.compositions.root.tracks.find(({ id }) => id === 'track-0');

function assertClipEffect(type, commands, before, after, targetClip) {
  const prior = rootTrack(before).clips;
  const current = rootTrack(after).clips;
  const clip = prior.find(({ id }) => id === targetClip);
  const updated = current.find(({ id }) => id === targetClip);
  const scope = { compositionId: 'root', trackId: 'track-0' };
  const target = { ...scope, clipId: targetClip };
  assert(clip && clip.kind === 'video', 'Missing initial reference clip');
  const relevant = commands.filter((command) => command.type === type);
  const one = () => {
    assert.equal(relevant.length, 1, 'Expected one journal command for the clip');
    return relevant[0].payload;
  };
  switch (type) {
    case 'timeline.removeClip':
      assert.deepEqual(one(), target);
      assert.equal(updated, undefined);
      return;
    case 'timeline.moveClip': {
      const product = prior.find(({ id }) => id === 'product');
      const newStartUs = product.startUs - clip.durationUs;
      const moved = relevant.filter(({ payload }) => payload.clipId === product.id);
      assert.equal(moved.length, 1, 'Expected one exact move for the following clip');
      assert.deepEqual(moved[0].payload, { ...scope, clipId: product.id, newStartUs });
      assert.deepEqual(
        current.find(({ id }) => id === product.id),
        { ...product, startUs: newStartUs },
      );
      return;
    }
    case 'timeline.splitClip': {
      const atUs = 2_000_000;
      const newClipId = 'intro-split-2000000';
      assert.deepEqual(one(), { ...target, atUs, newClipId });
      assert.deepEqual(updated, { ...clip, durationUs: atUs - clip.startUs });
      assert.deepEqual(
        current.find(({ id }) => id === newClipId),
        {
          ...clip,
          id: newClipId,
          startUs: atUs,
          durationUs: clip.startUs + clip.durationUs - atUs,
          sourceInUs: clip.sourceInUs + atUs - clip.startUs,
        },
      );
      return;
    }
    case 'timeline.duplicateClip': {
      const { newClipId, newStartUs } = one();
      assert.match(newClipId, /^intro-copy-\d+$/u);
      assert(!prior.some(({ id }) => id === newClipId), 'Expected a fresh duplicate ID');
      assert.deepEqual(relevant[0].payload, { ...target, newClipId, newStartUs });
      assert.equal(
        newStartUs,
        Math.max(...prior.map(({ startUs, durationUs }) => startUs + durationUs)),
      );
      assert.deepEqual(updated, clip);
      assert.deepEqual(
        current.find(({ id }) => id === newClipId),
        {
          ...clip,
          id: newClipId,
          startUs: newStartUs,
        },
      );
      return;
    }
    case 'timeline.toggleClipReverse':
      assert.deepEqual(one(), target);
      assert.notEqual(clip.reversed, true);
      assert.deepEqual(updated, {
        ...clip,
        sourceInUs: clip.sourceInUs + Math.round((clip.durationUs - 1) * (clip.playbackRate ?? 1)),
        reversed: true,
      });
      return;
    case 'timeline.setClipRate':
      assert.deepEqual(one(), { ...target, playbackRate: 0.5, preserveSourceRange: false });
      assert.equal(clip.playbackRate ?? 1, 1);
      assert.deepEqual(updated, { ...clip, playbackRate: 0.5, durationUs: clip.durationUs * 2 });
      return;
    case 'timeline.trimClipEnd':
      assert.deepEqual(one(), { ...target, newEndUs: clip.startUs + clip.durationUs * 2 });
      assert.equal(updated.durationUs, clip.durationUs * 2);
      assert.equal(updated.startUs, clip.startUs);
      assert.equal(updated.sourceInUs, clip.sourceInUs);
      return;
    case 'timeline.insertClip': {
      const held = {
        kind: 'video',
        id: 'intro-freeze-2000000',
        assetId: clip.assetId,
        startUs: 2_000_000,
        durationUs: 1_000_000,
        sourceInUs: clip.sourceInUs + 2_000_000,
        playbackRate: 0,
      };
      assert(!prior.some(({ id }) => id === held.id), 'Expected a fresh held frame');
      assert.deepEqual(one(), { ...scope, clip: held, requireUnlocked: true });
      assert.deepEqual(
        current.find(({ id }) => id === held.id),
        held,
      );
      return;
    }
  }
}

function assertJournalHistory(journal) {
  const { before, after, undo, redo, final, transactions } = journal;
  const revisions = [
    before?.revision,
    after?.revision,
    undo?.revision,
    redo?.revision,
    final?.revision,
  ];
  assert(
    revisions.every(
      (revision, index) => Number.isSafeInteger(revision) && revision === revisions[0] + index,
    ) && revisions[0] >= 0,
    'Expected command, Undo, Redo and final Undo as consecutive revisions',
  );
  assert.equal(transactions?.length, 1, 'Expected one persisted edit transaction');
  const [{ revision, payload, checksum }] = transactions;
  assert.equal(revision, after.revision);
  assert.match(checksum, /^[a-f0-9]{8}$/u, 'Missing journal checksum');
  assert(Array.isArray(payload?.commands), 'Missing typed command array');
  assert.notDeepEqual(after.timeline, before.timeline, 'The edit must change the recovered graph');
  assert.deepEqual(undo.timeline, before.timeline);
  assert.deepEqual(redo.timeline, after.timeline);
  assert.deepEqual(final.timeline, before.timeline);
  return { before, after, commands: payload.commands };
}

/** Establish a specific persisted command within an actual context-menu edit. */
export function assertClipJournal(registration, journal, witnesses, sourceRows) {
  const { target } = registration;
  assert(
    registration.category === 'document-command' &&
      Object.hasOwn(CLIP_DOCUMENT_ROUTES, target) &&
      journal?.projectId === 'golden-social-edit',
    'Missing reference clip journal',
  );
  const { before, after, commands } = assertJournalHistory(journal);
  const targetClip = clipCommandTarget(CLIP_DOCUMENT_ROUTES[target]);
  assertClipEffect(target, commands, before, after, targetClip);
  const opened = witnesses.findIndex((entry) => {
    const row = sourceRows.get(entry.source);
    return (
      entry.trusted === true &&
      entry.handler === 'onContextMenu' &&
      entry.domSource === entry.source &&
      entry.timelineClipId === targetClip &&
      entry.timelineTrackId === 'track-0' &&
      row?.path === 'apps/editor-web/src/TimelinePanel.tsx' &&
      row.props?.['data-clip-id'] === '{clip.id}' &&
      row.handlers?.includes(entry.handler)
    );
  });
  assert(
    opened !== -1 &&
      witnesses
        .slice(opened + 1)
        .some(
          (entry) =>
            entry.match === 'semantic-action' &&
            isSourceAction(registration, sourceRows.get(entry.source), entry, CLIP_JOURNAL_VARIANT),
        ),
    'Missing trusted context opener followed by the command leaf',
  );
}

export function assertDirectClipJournal(registration, journal, witnesses, sourceRows) {
  assert.equal(registration.category, 'document-command');
  const { before, after, commands } = assertJournalHistory(journal);
  const expected = structuredClone(before.timeline);
  const compositionId = expected.rootCompositionId;
  const track = expected.compositions[compositionId].tracks.find(({ clips }) => clips.length > 0);
  const clip = track?.clips[0];
  assert.equal(clip?.kind, 'video');
  const target = { compositionId, trackId: track.id, clipId: clip.id };
  const handlers = witnesses.filter(
    (witness) =>
      witness.match === 'semantic-action' &&
      isSourceAction(
        registration,
        sourceRows.get(witness.source),
        witness,
        DIRECT_CLIP_JOURNAL_VARIANT,
      ),
  );
  assert.equal(handlers.length, 1, 'Expected one trusted direct clip handler');
  const [handler] = handlers;
  switch (registration.target) {
    case 'timeline.trimClipStart': {
      assert.equal(journal.projectId, 'golden-social-edit');
      assert.deepEqual(target, { compositionId: 'root', trackId: 'track-0', clipId: 'intro' });
      assert.equal(clip.playbackRate ?? 1, 1);
      const delta = 100_000;
      clip.startUs += delta;
      clip.sourceInUs += delta;
      clip.durationUs -= delta;
      assert.deepEqual(commands, [
        { type: registration.target, payload: { ...target, newStartUs: clip.startUs } },
      ]);
      break;
    }
    case 'timeline.setClipAsset': {
      assert.equal(journal.projectId, 'qa-offline-replacement');
      const originalId = clip.assetId;
      assert.equal(handler.missingAssetId, originalId);
      assert.equal(before.visual.assets[originalId].displayName, 'QA offline video');
      const [{ payload }] = commands;
      assert.notEqual(payload.assetId, originalId);
      const replacement = after.visual.assets[payload.assetId];
      assert(replacement, 'Missing replacement asset record');
      assert.equal(replacement.id, payload.assetId);
      assert.equal(replacement.kind, 'video');
      assert.equal(replacement.displayName, 'QA offline video (replacement)');
      assert.equal(handler.pickedFile, 'asset-outro.mp4');
      assert.equal(
        replacement.sha256,
        '6f2f49088596919d2b406d994e54b896b416a89ed3ffd21d573feedc7bcf20d8',
      );
      assert.equal(replacement.bytes, 439_333);
      assert.equal(handler.pickedFileBytes, replacement.bytes);
      assert.deepEqual(after.visual, {
        ...before.visual,
        assets: { ...before.visual.assets, [replacement.id]: replacement },
      });
      assert.deepEqual(journal.undo.visual, before.visual);
      assert.deepEqual(journal.redo.visual, after.visual);
      assert.deepEqual(journal.final.visual, before.visual);
      clip.assetId = replacement.id;
      assert.deepEqual(commands, [
        { type: registration.target, payload: { ...target, assetId: replacement.id } },
      ]);
      break;
    }
    default:
      assert.fail('Unsupported direct clip command');
  }
  assert.deepEqual(after.timeline, expected);
}
