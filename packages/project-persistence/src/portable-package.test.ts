import { describe, expect, it } from 'vitest';
import * as persistence from './index.js';

const editablePackage = {
  format: 'joy-media-project',
  schemaVersion: 1,
  app: 'JOY Studio',
  exportedAt: '2026-11-24T00:00:00Z',
  source: { id: 'project-one', title: 'Untitled' },
  documents: { timeline: { id: 'timeline-one' }, visual: { id: 'visual-one' } },
  media: [{ asset: { id: 'offline' }, status: 'missing', missingReason: 'unavailable' }],
};

describe('shared editable project package reader', () => {
  it('accepts a legacy package before Looks were added', () => {
    expect(persistence).toHaveProperty('parseProjectPackage');
    const parsed = persistence.parseProjectPackage(editablePackage);
    expect(parsed.documents).toEqual(editablePackage.documents);
    expect(parsed.media).toEqual(editablePackage.media);
  });

  it('keeps project and document IDs distinct and preserves optional documents', () => {
    const pkg = {
      ...editablePackage,
      app: 'JOY Media',
      documents: {
        ...editablePackage.documents,
        graph: { nodes: [] },
        artifacts: { entries: [] },
        lookInstances: { instances: {} },
      },
    };
    const parsed = persistence.parseProjectPackage(pkg);
    expect(parsed.source.id).toBe('project-one');
    expect(parsed.documents).toEqual(pkg.documents);
  });

  it('rejects a snapshot or an embedded media entry without bytes', () => {
    expect(() =>
      persistence.parseProjectPackage({
        ...editablePackage,
        documents: undefined,
        app: 'JOY Media CLI',
      }),
    ).toThrow('metadata is invalid');
    expect(() =>
      persistence.parseProjectPackage({
        ...editablePackage,
        media: [{ asset: { id: 'missing-bytes' }, status: 'embedded' }],
      }),
    ).toThrow('embedded asset without bytes');
  });

  it('remaps only schema asset references and preserves text and opaque keys that match IDs', () => {
    const projectId = 'portable-source';
    const embeddedId = 'asset-embedded';
    const missingId = 'asset-missing';
    const raw = {
      ...editablePackage,
      source: {
        id: projectId,
        title: 'Source',
        createdAt: '2026-11-24T00:00:00Z',
        updatedAt: '2026-11-24T00:00:00Z',
      },
      documents: {
        timeline: {
          schemaVersion: 0,
          id: projectId,
          rootCompositionId: 'root',
          compositions: {
            root: {
              id: 'root',
              name: 'Root',
              width: 10,
              height: 10,
              frameRate: { num: 30, den: 1 },
              durationUs: 1,
              tracks: [
                {
                  id: 'track',
                  kind: 'video',
                  order: 0,
                  enabled: true,
                  clips: [
                    {
                      id: 'embedded-clip',
                      kind: 'video',
                      assetId: embeddedId,
                      startUs: 0,
                      durationUs: 1,
                      sourceInUs: 0,
                    },
                    {
                      id: 'missing-clip',
                      kind: 'video',
                      assetId: missingId,
                      startUs: 0,
                      durationUs: 1,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
        },
        visual: {
          schemaVersion: 1,
          id: projectId,
          title: 'Source',
          createdAt: '2026-11-24T00:00:00Z',
          updatedAt: '2026-11-24T00:00:00Z',
          rootCompositionId: 'root',
          settings: { defaultLocale: 'en' },
          compositions: {
            root: {
              id: 'root',
              name: 'Root',
              width: 10,
              height: 10,
              pixelAspectRatio: { num: 1, den: 1 },
              frameRate: { num: 30, den: 1 },
              durationUs: 1,
              background: '#000000',
              tracks: [
                {
                  id: 'visual-track',
                  kind: 'video',
                  name: 'Visual',
                  order: 0,
                  enabled: true,
                  locked: false,
                  clips: [
                    {
                      id: 'visual-embedded-clip',
                      kind: 'video',
                      assetId: embeddedId,
                      startUs: 0,
                      durationUs: 1,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
          assets: {
            [embeddedId]: { id: embeddedId, kind: 'image', displayName: embeddedId },
            [missingId]: { id: missingId, kind: 'video', displayName: missingId },
          },
          colorGrade: {
            version: 2,
            enabled: true,
            lut: { assetId: embeddedId, sha256: 'a'.repeat(64), intensity: 1 },
          },
          clipColorGrades: {
            [projectId]: {
              version: 2,
              enabled: true,
              lut: { assetId: missingId, sha256: 'b'.repeat(64), intensity: 1 },
            },
          },
          visualObjects: {
            [projectId]: { id: projectId, kind: 'text', text: projectId, assetId: embeddedId },
          },
          audio: {
            clips: {
              [projectId]: { sourceAssetId: embeddedId, gain: 1, pan: 0, mute: false, solo: false },
            },
            buses: [],
            effects: [],
          },
          universalTimeline: {
            schemaVersion: 1,
            items: [
              {
                id: 'timeline-item',
                compositionId: 'root',
                trackId: 'track',
                elementKind: 'image',
                startUs: 0,
                durationUs: 1,
                withinTrackOrder: 0,
                source: { kind: 'asset', id: embeddedId },
              },
            ],
          },
          variables: { [projectId]: projectId, [embeddedId]: embeddedId },
          markers: [{ id: 'marker', timeUs: 0, label: projectId }],
          captionDocuments: {},
          pluginData: { [projectId]: { [embeddedId]: projectId } },
        },
        graph: { schemaVersion: 1, nodes: [], edges: [] },
        artifacts: {
          artifacts: {
            [projectId]: {
              id: projectId,
              kind: 'image',
              schemaVersion: 1,
              revision: 1,
              label: projectId,
              contentRef: { type: 'asset', assetId: embeddedId },
              binding: { type: 'none' },
              provenance: {
                sourceArtifactIds: [],
                inputHashes: [],
                createdBy: { type: 'human', id: projectId },
              },
              createdAt: '2026-11-24T00:00:00Z',
              updatedAt: '2026-11-24T00:00:00Z',
            },
          },
          versions: {},
        },
        lookInstances: {
          id: projectId,
          schemaVersion: 1,
          instances: {
            [projectId]: {
              id: projectId,
              definitionId: projectId,
              definitionVersion: 1,
              compositionId: 'root',
              entityBindings: { [projectId]: projectId },
              controlValues: {},
              overriddenBindingIds: [projectId],
              createdEntityIds: [projectId],
            },
          },
        },
      },
      media: [],
    } as unknown as persistence.PortableProjectPackageV1;
    const embeddedTarget = 'asset-embedded-copy';
    const missingTarget = 'asset-missing-copy';

    const result = persistence.remapPortableProjectDocuments(raw, {
      projectId: 'portable-copy',
      title: 'Copy title',
      timestamp: '2026-11-24T00:00:00Z',
      assetIdMap: { [embeddedId]: embeddedTarget, [missingId]: missingTarget },
    });

    expect(result.timeline.id).toBe('portable-copy');
    expect(result.visual.id).toBe('portable-copy');
    expect(result.visual.assets).toHaveProperty(
      embeddedTarget,
      expect.objectContaining({ id: embeddedTarget }),
    );
    expect(result.visual.assets).toHaveProperty(
      missingTarget,
      expect.objectContaining({ id: missingTarget }),
    );
    expect(result.visual.colorGrade).toMatchObject({
      lut: { assetId: embeddedTarget },
    });
    expect(result.visual.clipColorGrades?.[projectId]).toMatchObject({
      lut: { assetId: missingTarget },
    });
    expect(
      result.timeline.compositions.root!.tracks[0]!.clips.map((clip) =>
        clip.kind === 'video' ? clip.assetId : '',
      ),
    ).toEqual([embeddedTarget, missingTarget]);
    expect(result.visual.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
      assetId: embeddedTarget,
    });
    expect(result.visual.visualObjects[projectId]).toMatchObject({
      id: projectId,
      text: projectId,
      assetId: embeddedTarget,
    });
    expect(result.visual.variables).toEqual({ [projectId]: projectId, [embeddedId]: embeddedId });
    expect(result.visual.pluginData).toEqual({ [projectId]: { [embeddedId]: projectId } });
    expect(result.visual.markers[0]?.label).toBe(projectId);
    expect(result.visual.audio?.clips[projectId]?.sourceAssetId).toBe(embeddedTarget);
    expect(result.visual.universalTimeline?.items[0]?.source).toEqual({
      kind: 'asset',
      id: embeddedTarget,
    });
    expect(result.artifacts?.artifacts[projectId]).toMatchObject({
      id: projectId,
      label: projectId,
      contentRef: { type: 'asset', assetId: embeddedTarget },
    });
    expect(result.lookInstances).toMatchObject({
      id: 'portable-copy',
      instances: {
        [projectId]: {
          id: projectId,
          definitionId: projectId,
          entityBindings: { [projectId]: projectId },
        },
      },
    });
  });
});
