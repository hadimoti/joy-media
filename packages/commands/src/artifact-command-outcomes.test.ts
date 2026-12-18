import { describe, expect, it } from 'vitest';
import type { CreativeArtifactV2 } from '@joy-media/project-schema';
import { applyArtifactCommand, EMPTY_ARTIFACT_STORE } from './artifact-commands.js';
import type { ArtifactCommand, ArtifactStore } from './artifact-commands.js';

// Source: artifact-commands.ts, applyUnchecked cases at lines 139, 153, 165,
// 179, 207, 224 and 255. These are command contract outcomes.
const first: CreativeArtifactV2 = {
  id: 'script-a',
  kind: 'script',
  schemaVersion: 1,
  revision: 0,
  label: 'Opening',
  contentRef: { type: 'inline', value: 'First draft' },
  binding: { type: 'none' },
  provenance: {
    sourceArtifactIds: [],
    inputHashes: [],
    createdBy: { type: 'human', id: 'editor' },
  },
  createdAt: '2026-07-27T00:00:00.000Z',
  updatedAt: '2026-07-27T00:00:00.000Z',
};
const second = { ...first, id: 'script-b', label: 'Closing' };
const updatedAt = '2026-07-27T01:00:00.000Z';
const base: ArtifactStore = { artifacts: { [first.id]: first, [second.id]: second }, versions: {} };
const draft = applyArtifactCommand(base, {
  type: 'artifact.update',
  payload: {
    artifactId: first.id,
    contentRef: { type: 'inline', value: 'Second draft' },
    updatedAt,
    versionId: 'v1',
  },
}).store;
// Pin explicitly to false so its inverse has the same representation.
const versioned = applyArtifactCommand(draft, {
  type: 'artifact.pinVersion',
  payload: { artifactId: first.id, versionId: 'v1', pinned: false },
}).store;

type Scenario = {
  command: ArtifactCommand;
  before: ArtifactStore;
  inspect: (after: ArtifactStore) => void;
};

const scenarios: Scenario[] = [
  {
    before: EMPTY_ARTIFACT_STORE,
    command: { type: 'artifact.create', payload: { artifact: first } },
    inspect: (after) => expect(after.artifacts[first.id]).toEqual(first),
  },
  {
    before: versioned,
    command: { type: 'artifact.delete', payload: { artifactId: first.id } },
    inspect: (after) => {
      expect(after.artifacts[first.id]).toBeUndefined();
      expect(after.versions[first.id]).toBeUndefined();
      expect(after.artifacts[second.id]).toEqual(second);
    },
  },
  {
    before: base,
    command: {
      type: 'artifact.update',
      payload: {
        artifactId: first.id,
        contentRef: { type: 'inline', value: 'Second draft' },
        updatedAt,
        versionId: 'v1',
      },
    },
    inspect: (after) => {
      expect(after.artifacts[first.id]).toMatchObject({
        revision: 1,
        contentRef: { type: 'inline', value: 'Second draft' },
      });
      expect(after.versions[first.id]?.[0]).toMatchObject({
        id: 'v1',
        revision: 0,
        contentRef: first.contentRef,
      });
    },
  },
  {
    before: base,
    command: {
      type: 'artifact.bindTime',
      payload: {
        artifactId: first.id,
        binding: { type: 'range', startUs: 1_000_000, durationUs: 2_000_000 },
      },
    },
    inspect: (after) =>
      expect(after.artifacts[first.id]?.binding).toEqual({
        type: 'range',
        startUs: 1_000_000,
        durationUs: 2_000_000,
      }),
  },
  {
    before: versioned,
    command: {
      type: 'artifact.pinVersion',
      payload: { artifactId: first.id, versionId: 'v1', pinned: true },
    },
    inspect: (after) =>
      expect(after.versions[first.id]?.[0]).toMatchObject({ id: 'v1', pinned: true }),
  },
  {
    before: versioned,
    command: {
      type: 'artifact.promoteVersion',
      payload: { artifactId: first.id, versionId: 'v1', updatedAt, versionIdForCurrent: 'v2' },
    },
    inspect: (after) => {
      expect(after.artifacts[first.id]).toMatchObject({
        revision: 2,
        contentRef: first.contentRef,
      });
      expect(after.versions[first.id]).toMatchObject([
        { id: 'v2', contentRef: { type: 'inline', value: 'Second draft' } },
      ]);
    },
  },
  {
    before: base,
    command: {
      type: 'artifact.restore',
      payload: {
        artifact: versioned.artifacts[first.id]!,
        versions: versioned.versions[first.id]!,
      },
    },
    inspect: (after) => {
      expect(after.artifacts[first.id]).toEqual(versioned.artifacts[first.id]);
      expect(after.versions[first.id]).toEqual(versioned.versions[first.id]);
    },
  },
];

describe('artifact command outcomes and exact inverses', () => {
  it.each(scenarios)(
    '$command.type changes the intended artifact and round trips',
    ({ command, before, inspect }) => {
      const original = structuredClone(before);
      const applied = applyArtifactCommand(before, command);
      inspect(applied.store);
      expect(before).toEqual(original);
      const undone = applyArtifactCommand(applied.store, applied.inverse);
      expect(undone.store).toEqual(original);
      expect(applyArtifactCommand(undone.store, undone.inverse).store).toEqual(applied.store);
    },
  );
});
