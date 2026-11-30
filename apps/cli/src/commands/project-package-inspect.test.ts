import { createHash } from 'node:crypto';
import {
  inspectProjectPackageFile as inspectNativePackage,
  readVerifiedProjectPackageFile as readNativePackage,
  ProjectPackageInspectionError as NativeInspectionError,
} from '@joy-media/project-persistence/desktop';
import {
  closeSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  serializeProjectPackage,
  type PortableProjectPackageV1,
} from '@joy-media/project-persistence';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_PROJECT_PACKAGE_FILE_BYTES,
  ProjectPackageInspectionError,
  inspectProjectPackageFile,
} from './project-package-inspect.js';

const projectId = 'package-inspect-fixture';
let profile = '';
afterEach(() => {
  if (profile) rmSync(profile, { recursive: true, force: true });
  profile = '';
});

function packageFixture(): PortableProjectPackageV1 {
  const { visual, timeline } = createEmptyEditorProject({
    projectId,
    title: 'Package inspection fixture',
    now: '2026-11-25T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
  });
  return {
    format: 'joy-media-project',
    schemaVersion: 1,
    app: 'JOY Media',
    exportedAt: '2026-11-25T00:00:00.000Z',
    source: {
      id: projectId,
      title: visual.title,
      createdAt: visual.createdAt,
      updatedAt: visual.updatedAt,
    },
    documents: {
      visual,
      timeline,
      lookInstances: emptyLookInstancesDocument(projectId),
    },
    media: [],
  };
}

function writePackage(value: unknown, filename = 'fixture.joyproject.json'): string {
  const path = join(profile, filename);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

describe('read-only portable package inspection', () => {
  it('shares the native-only verified reader with the CLI compatibility facade', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-package-native-reader-'));
    const path = writePackage(packageFixture());
    const before = readFileSync(path);
    const verified = readNativePackage(path);

    expect(inspectNativePackage).toBe(inspectProjectPackageFile);
    expect(NativeInspectionError).toBe(ProjectPackageInspectionError);
    expect(verified.contentDigest).toBe(createHash('sha256').update(before).digest('hex'));
    expect(verified.inspection).toEqual(inspectProjectPackageFile(path));
    expect(verified.media).toEqual([]);
    expect(readFileSync(path)).toEqual(before);
    expect(() => readNativePackage(join(profile, 'absent.joyproject.json'))).toThrow(
      NativeInspectionError,
    );
  });

  it('validates a current package and reports bounded counts without writing', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-package-inspect-'));
    const path = writePackage(packageFixture());
    const before = readFileSync(path);

    const result = inspectProjectPackageFile(path);

    expect(result).toMatchObject({
      kind: 'project-package-inspected',
      readOnly: true,
      app: 'JOY Media',
      schemaVersion: 1,
      legacyLookInstances: false,
      documents: { compositions: 1, assets: 0, graph: false, artifacts: false },
      media: { embedded: 0, missing: 0, verifiedBytes: 0 },
    });
    expect(readFileSync(path)).toEqual(before);
  });

  it('accepts the supported JOY Studio package shape without Look Instances', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-package-inspect-legacy-'));
    const pkg = packageFixture();
    const { lookInstances: _lookInstances, ...legacyDocuments } = pkg.documents;
    const path = writePackage({
      ...pkg,
      app: 'JOY Studio',
      documents: legacyDocuments,
    });

    expect(inspectProjectPackageFile(path)).toMatchObject({
      app: 'JOY Studio',
      legacyLookInstances: true,
      media: { embedded: 0, missing: 0, verifiedBytes: 0 },
    });
  });

  it('verifies embedded media bytes, size, base64 and SHA without exposing asset IDs', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-package-inspect-media-'));
    const pkg = packageFixture();
    const bytes = Buffer.from('portable media bytes');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const asset = {
      id: 'embedded-audio',
      kind: 'audio' as const,
      displayName: 'voice.wav',
      bytes: bytes.length,
      sha256,
    };
    const withAsset: PortableProjectPackageV1 = {
      ...pkg,
      documents: {
        ...pkg.documents,
        visual: { ...pkg.documents.visual, assets: { [asset.id]: asset } },
      },
      media: [{ asset, status: 'embedded', dataBase64: bytes.toString('base64') }],
    };
    const path = writePackage(withAsset);

    const result = inspectProjectPackageFile(path);

    expect(result).toMatchObject({
      documents: { assets: 1 },
      media: { embedded: 1, missing: 0, verifiedBytes: bytes.length },
    });
    expect(JSON.stringify(result)).not.toContain(asset.id);
  });

  it('accepts a 4 MiB WAV and the Desktop legacy manifest MIME enrichment', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-package-inspect-large-wav-'));
    const pkg = packageFixture();
    const bytes = Buffer.alloc(4 * 1024 * 1024);
    bytes.write('RIFF', 0, 'ascii');
    bytes.writeUInt32LE(bytes.byteLength - 8, 4);
    bytes.write('WAVE', 8, 'ascii');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const documentAsset = {
      id: 'legacy-wav',
      kind: 'audio' as const,
      displayName: 'legacy.wav',
    };
    const mediaAsset = {
      ...documentAsset,
      bytes: bytes.byteLength,
      sha256,
      descriptor: { mimeType: 'audio/wav; profile=legacy' },
    };
    const roundTripped: PortableProjectPackageV1 = {
      ...pkg,
      documents: {
        ...pkg.documents,
        visual: { ...pkg.documents.visual, assets: { [documentAsset.id]: documentAsset } },
      },
      media: [{ asset: mediaAsset, status: 'embedded', dataBase64: bytes.toString('base64') }],
    };
    const path = writePackage(roundTripped);

    expect(inspectProjectPackageFile(path)).toMatchObject({
      documents: { assets: 1 },
      media: { embedded: 1, missing: 0, verifiedBytes: bytes.byteLength },
    });
  });

  it('rejects untrusted MIME enrichment and non-string source titles', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-package-inspect-metadata-'));
    const pkg = packageFixture();
    const bytes = Buffer.from('wav');
    const asset = { id: 'legacy-wav', kind: 'audio' as const, displayName: 'legacy.wav' };
    const packageWithAsset = {
      ...pkg,
      documents: {
        ...pkg.documents,
        visual: { ...pkg.documents.visual, assets: { [asset.id]: asset } },
      },
      media: [
        {
          asset: {
            ...asset,
            bytes: bytes.byteLength,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            descriptor: { mimeType: 'audio/wav', durationUs: 42 },
          },
          status: 'embedded' as const,
          dataBase64: bytes.toString('base64'),
        },
      ],
    };
    expect(() => inspectProjectPackageFile(writePackage(packageWithAsset))).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_INVALID' }),
    );

    const imageBytes = Buffer.from('png');
    const imageAsset = { id: 'legacy-image', kind: 'image' as const, displayName: 'poster.png' };
    const emittedMime = new Blob([imageBytes], {
      type: 'image/png; name="poster; alternate.png"',
    }).type;
    const quotedMimePackage = {
      ...pkg,
      documents: {
        ...pkg.documents,
        visual: { ...pkg.documents.visual, assets: { [imageAsset.id]: imageAsset } },
      },
      media: [
        {
          asset: {
            ...imageAsset,
            bytes: imageBytes.byteLength,
            sha256: createHash('sha256').update(imageBytes).digest('hex'),
            descriptor: { mimeType: emittedMime },
          },
          status: 'embedded' as const,
          dataBase64: imageBytes.toString('base64'),
        },
      ],
    };
    expect(inspectProjectPackageFile(writePackage(quotedMimePackage)).media.embedded).toBe(1);
    const malformedMimePackage = {
      ...quotedMimePackage,
      media: [
        {
          ...quotedMimePackage.media[0]!,
          asset: {
            ...quotedMimePackage.media[0]!.asset,
            descriptor: { mimeType: 'image/png; missing-value' },
          },
        },
      ],
    };
    expect(() =>
      inspectProjectPackageFile(writePackage(malformedMimePackage, 'malformed-mime.json')),
    ).toThrow(expect.objectContaining({ code: 'PROJECT_PACKAGE_INVALID' }));

    const missingWithEnrichment = {
      ...pkg,
      documents: {
        ...pkg.documents,
        visual: { ...pkg.documents.visual, assets: { [asset.id]: asset } },
      },
      media: [
        {
          asset: { ...asset, descriptor: { mimeType: 'audio/wav' } },
          status: 'missing' as const,
          missingReason: 'unavailable' as const,
        },
      ],
    };
    expect(() =>
      inspectProjectPackageFile(writePackage(missingWithEnrichment, 'missing-enrichment.json')),
    ).toThrow(expect.objectContaining({ code: 'PROJECT_PACKAGE_INVALID' }));

    expect(() =>
      inspectProjectPackageFile(
        writePackage({ ...pkg, source: { ...pkg.source, title: 42 } }, 'numeric-title.json'),
      ),
    ).toThrow(expect.objectContaining({ code: 'PROJECT_PACKAGE_INVALID' }));
  });

  it('accepts distinct catalog and visual titles while refusing empty titles without echoing them', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-package-inspect-title-'));
    const pkg = packageFixture();
    const privateCatalogTitle = 'Private catalog title';
    const distinctTitles = writePackage({
      ...pkg,
      source: { ...pkg.source, title: privateCatalogTitle },
    });
    const valid = inspectProjectPackageFile(distinctTitles);
    expect(valid.kind).toBe('project-package-inspected');
    expect(JSON.stringify(valid)).not.toContain(privateCatalogTitle);

    const whitespaceCatalogTitle = writePackage(
      { ...pkg, source: { ...pkg.source, title: '   ' } },
      'whitespace-catalog-title.json',
    );
    expect(() => inspectProjectPackageFile(whitespaceCatalogTitle)).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_INVALID' }),
    );

    const whitespaceVisualTitle = writePackage(
      {
        ...pkg,
        documents: { ...pkg.documents, visual: { ...pkg.documents.visual, title: '   ' } },
      },
      'whitespace-visual-title.json',
    );
    expect(inspectProjectPackageFile(whitespaceVisualTitle).kind).toBe('project-package-inspected');
  });

  it('rejects mismatched embedded integrity and media beyond the Desktop cap', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-package-inspect-invalid-media-'));
    const pkg = packageFixture();
    const bytes = Buffer.from('bad');
    const asset = {
      id: 'invalid-audio',
      kind: 'audio' as const,
      displayName: 'invalid.wav',
      bytes: bytes.length,
      sha256: '0'.repeat(64),
    };
    const invalidIntegrity: PortableProjectPackageV1 = {
      ...pkg,
      documents: {
        ...pkg.documents,
        visual: { ...pkg.documents.visual, assets: { [asset.id]: asset } },
      },
      media: [{ asset, status: 'embedded', dataBase64: bytes.toString('base64') }],
    };
    expect(() => inspectProjectPackageFile(writePackage(invalidIntegrity))).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_INTEGRITY' }),
    );

    const tooLarge = {
      ...pkg,
      documents: {
        ...pkg.documents,
        visual: {
          ...pkg.documents.visual,
          assets: {
            [asset.id]: {
              id: asset.id,
              kind: asset.kind,
              displayName: asset.displayName,
              bytes: 128 * 1024 * 1024 + 1,
              sha256: asset.sha256,
            },
          },
        },
      },
      media: [
        {
          asset: { ...asset, bytes: 128 * 1024 * 1024 + 1 },
          status: 'embedded' as const,
          dataBase64: 'YQ==',
        },
      ],
    };
    expect(() => inspectProjectPackageFile(writePackage(tooLarge))).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_MEDIA_LIMIT' }),
    );
  });

  it('rejects malformed documents and archives above its file-size limit before parsing', () => {
    profile = mkdtempSync(join(tmpdir(), 'joy-package-inspect-bounds-'));
    const malformed = packageFixture();
    const path = writePackage({
      ...malformed,
      documents: {
        ...malformed.documents,
        timeline: { ...malformed.documents.timeline, schemaVersion: 42 },
      },
    });
    expect(() => inspectProjectPackageFile(path)).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_INVALID' }),
    );

    const invalidMetadata = packageFixture();
    const metadataPath = writePackage({
      ...invalidMetadata,
      source: { ...invalidMetadata.source, updatedAt: 'not-a-date' },
    });
    expect(() => inspectProjectPackageFile(metadataPath)).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_INVALID' }),
    );

    const largePath = join(profile, 'large.joyproject.json');
    const fd = openSync(largePath, 'w');
    try {
      ftruncateSync(fd, MAX_PROJECT_PACKAGE_FILE_BYTES + 1);
    } finally {
      closeSync(fd);
    }
    expect(() => inspectProjectPackageFile(largePath)).toThrow(
      expect.objectContaining({ code: 'PROJECT_PACKAGE_FILE_LIMIT' }),
    );
  });
});
