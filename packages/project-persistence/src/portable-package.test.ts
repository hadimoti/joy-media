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
});
