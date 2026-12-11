import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_CURATED_PROJECT_EXAMPLES,
  exportPersonalLibraryDirectory,
  exportPersonalLibraryPack,
  exportPersonalLibraryPackData,
  hashCuratedExampleBundle,
  importPersonalLibraryPack,
  importPersonalLibraryPackData,
  materializePersonalLibraryPack,
  PERSONAL_LIBRARY_CATEGORIES,
  PersonalLibraryCatalog,
  remixCuratedProjectExample,
  sha256Hex,
  TeamTemplateCatalog,
  validateTeamTemplate,
} from './index.js';
import type { TeamTemplateV1 } from './index.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

const template: TeamTemplateV1 = {
  formatVersion: 1,
  id: 'joy.team.product-promo',
  name: 'Product promo',
  version: '1.0.0',
  scope: 'team-private',
  joyApi: '>=1.0.0 <2.0.0',
  variables: {
    title: { type: 'string', default: 'New product' },
    accent: { type: 'color', default: '#e9b949' },
  },
  slots: [
    {
      id: 'hero',
      label: 'Hero media',
      accepts: ['image', 'video'],
      required: true,
      fitPolicy: 'cover',
    },
  ],
  dependencies: { plugins: [], fonts: [], providers: [] },
  protectedRegions: [{ id: 'intro', startUs: 0, endUs: 500_000 }],
  durationRule: 'reflow',
  targetProfiles: [{ width: 1080, height: 1920, durationUs: 5_000_000 }],
  license: { commercialUse: true },
  fallback: 'editable',
};

describe('team/private template catalog', () => {
  it('publishes only complete private templates and preserves their declared contract', () => {
    const catalog = new TeamTemplateCatalog();
    expect(catalog.publish(template)).toEqual([]);
    expect(catalog.list('team-private')).toEqual([template]);
    expect(catalog.resolve(template.id)?.slots[0]).toMatchObject({
      id: 'hero',
      fitPolicy: 'cover',
    });
  });
  it('rejects public scope and incomplete quality contracts', () => {
    expect(validateTeamTemplate({ ...template, scope: 'public' })).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'template/scope' })]),
    );
    expect(validateTeamTemplate({ ...template, targetProfiles: [] })).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'template/profiles' })]),
    );
  });
});

describe('local personal library packs', () => {
  it('round-trips synthetic binary assets with per-file and pack provenance hashes', () => {
    const assets = [
      { path: 'luts/cinema/look.cube', bytes: new Uint8Array([0, 255, 13, 10]) },
      { path: 'templates/social/reel.json', bytes: new TextEncoder().encode('{"id":"reel"}') },
      { path: 'presets/captions/compact.json', bytes: new TextEncoder().encode('{"size":42}') },
      { path: 'sfx/ui/confirm.wav', bytes: new Uint8Array([82, 73, 70, 70, 0, 1, 2, 3]) },
    ];

    const serialized = exportPersonalLibraryPack(assets);
    const pack = JSON.parse(serialized) as {
      formatVersion: number;
      provenance: { producer: string; sha256: string };
      entries: { path: string; sha256: string }[];
    };
    const imported = importPersonalLibraryPack(serialized);

    expect(pack.formatVersion).toBe(1);
    expect(pack.provenance.producer).toBe('joy-media-local-personal-library');
    expect(pack.provenance.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(pack.entries.every((entry) => /^[0-9a-f]{64}$/.test(entry.sha256))).toBe(true);
    expect(imported.provenanceSha256).toBe(pack.provenance.sha256);
    expect(imported.assets.map(({ path }) => path)).toEqual([
      'luts/cinema/look.cube',
      'presets/captions/compact.json',
      'sfx/ui/confirm.wav',
      'templates/social/reel.json',
    ]);
    for (const original of assets) {
      const roundTripped = imported.assets.find(({ path }) => path === original.path);
      expect(roundTripped?.bytes).toEqual(original.bytes);
    }
    expect(exportPersonalLibraryPack([...assets].reverse())).toBe(serialized);
  });

  it('rejects traversal, non-library roots, duplicate paths, and altered content', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(() =>
      exportPersonalLibraryPack([{ path: 'templates/../../secret.txt', bytes }]),
    ).toThrow(/invalid personal library path/);
    expect(() => exportPersonalLibraryPack([{ path: 'plugins/demo.js', bytes }])).toThrow(
      /invalid personal library path/,
    );
    expect(() =>
      exportPersonalLibraryPack([{ path: 'presets/preview.png:secret', bytes }]),
    ).toThrow(/invalid personal library path/);
    expect(() => exportPersonalLibraryPack([{ path: 'sfx/CON.wav', bytes }])).toThrow(
      /invalid personal library path/,
    );
    expect(() =>
      exportPersonalLibraryPack([
        { path: 'presets/a.json', bytes },
        { path: 'presets/a.json', bytes },
      ]),
    ).toThrow(/duplicate personal library path/);

    const pack = JSON.parse(exportPersonalLibraryPack([{ path: 'presets/a.json', bytes }])) as {
      entries: { contentBase64: string }[];
    };
    pack.entries[0]!.contentBase64 = Buffer.from([9, 9, 9]).toString('base64');
    expect(() => importPersonalLibraryPack(JSON.stringify(pack))).toThrow(/SHA-256 check/);
  });

  it('rejects a changed pack provenance hash even when entry bytes remain intact', () => {
    const pack = JSON.parse(
      exportPersonalLibraryPack([
        { path: 'templates/one.json', bytes: new TextEncoder().encode('{"one":1}') },
      ]),
    ) as { provenance: { sha256: string } };
    pack.provenance.sha256 = '0'.repeat(64);
    expect(() => importPersonalLibraryPack(JSON.stringify(pack))).toThrow(
      /provenance hash does not match/,
    );
  });

  it('rejects Windows path collisions and invalid Unicode on export and import', () => {
    const bytes = new Uint8Array([1]);
    const pack = JSON.parse(exportPersonalLibraryPack([{ path: 'sfx/a', bytes }])) as {
      entries: { path: string; sha256: string; contentBase64: string }[];
    };
    for (const names of [
      ['sfx/Look.wav', 'sfx/look.WAV'],
      ['sfx/Folder', 'sfx/folder/item'],
      ['sfx/folder/item', 'sfx/Folder'],
    ]) {
      expect(() => exportPersonalLibraryPack(names.map((path) => ({ path, bytes })))).toThrow(
        /duplicate|file\/directory conflict/,
      );
      const entry = pack.entries[0]!;
      expect(() =>
        importPersonalLibraryPack(
          JSON.stringify({
            ...pack,
            entries: names.map((path) => ({ ...entry, path })),
          }),
        ),
      ).toThrow(/duplicate|file\/directory conflict/);
    }
    for (const path of ['sfx/\ud800.wav', 'sfx/\udc00.wav', 'sfx/COM¹.txt']) {
      expect(() => exportPersonalLibraryPack([{ path, bytes }])).toThrow(
        /invalid personal library path/,
      );
      expect(() =>
        importPersonalLibraryPack(
          JSON.stringify({
            ...pack,
            entries: [{ ...pack.entries[0]!, path }],
          }),
        ),
      ).toThrow(/invalid personal library path/);
    }
    expect(
      importPersonalLibraryPack(exportPersonalLibraryPack([{ path: 'sfx/🎵.wav', bytes }]))
        .assets[0]?.path,
    ).toBe('sfx/🎵.wav');
  });

  it('bounds entries, paths, encoded input and decoded asset bytes before allocation', () => {
    const bytes = new Uint8Array(0);
    expect(() =>
      exportPersonalLibraryPack(
        Array.from({ length: 1001 }, (_, i) => ({
          path: `sfx/${i}`,
          bytes,
        })),
      ),
    ).toThrow(/entry limit/);
    expect(() => exportPersonalLibraryPack([{ path: `sfx/${'a'.repeat(256)}`, bytes }])).toThrow(
      /invalid personal library path/,
    );
    expect(() =>
      exportPersonalLibraryPack([{ path: 'sfx/a', bytes: new Uint8Array(16 * 1024 * 1024 + 1) }]),
    ).toThrow(/byte limit/);
    const fullAsset = new Uint8Array(16 * 1024 * 1024);
    expect(() =>
      exportPersonalLibraryPack(
        Array.from({ length: 5 }, (_, i) => ({
          path: `sfx/${i}`,
          bytes: fullAsset,
        })),
      ),
    ).toThrow(/byte limit/);
    const pack = JSON.parse(exportPersonalLibraryPack([{ path: 'sfx/a', bytes }])) as {
      entries: { contentBase64: string }[];
    };
    expect(() =>
      importPersonalLibraryPack(
        JSON.stringify({
          ...pack,
          entries: Array.from({ length: 1001 }, () => pack.entries[0]),
        }),
      ),
    ).toThrow(/entry limit/);
    pack.entries[0]!.contentBase64 = 'A'.repeat(4 * Math.ceil((16 * 1024 * 1024 + 1) / 3));
    expect(() => importPersonalLibraryPack(JSON.stringify(pack))).toThrow(/byte limit/);
    expect(() => importPersonalLibraryPack(' '.repeat(96 * 1024 * 1024 + 1))).toThrow(
      /pack size limit/,
    );
  });

  it('matches node:crypto SHA-256 bit-for-bit in browser-safe mode and enforces 8-category FS confinement', () => {
    for (const sample of [
      new Uint8Array(0),
      new TextEncoder().encode('تیزر\u200Cمعرفی محصول ۱۲۳'),
      new Uint8Array([0, 1, 127, 128, 254, 255]),
    ]) {
      expect(sha256Hex(sample)).toBe(createHash('sha256').update(sample).digest('hex'));
    }

    const assets = PERSONAL_LIBRARY_CATEGORIES.map((category) => ({
      path: `${category}/sample/item.json`,
      bytes: new TextEncoder().encode(JSON.stringify({ category })),
    }));
    const nodePack = exportPersonalLibraryPack(assets);
    const browserPack = exportPersonalLibraryPackData(assets);
    expect(browserPack).toBe(nodePack);
    expect(importPersonalLibraryPackData(nodePack).assets).toHaveLength(8);

    // Reject zip-slip encoded traversal and bidi overrides.
    expect(() =>
      exportPersonalLibraryPack([
        { path: 'effects/%2e%2e/secret.json', bytes: new Uint8Array([1]) },
      ]),
    ).toThrow(/invalid personal library path/);
    expect(() =>
      exportPersonalLibraryPack([{ path: 'effects/bad\u202E.json', bytes: new Uint8Array([1]) }]),
    ).toThrow(/invalid personal library path/);

    // Materialize to disk and refuse symlink/junction directory exports.
    const root = mkdtempSync(join(tmpdir(), 'joy-personal-lib-'));
    tempDirs.push(root);
    const libDir = join(root, 'library');
    const outsideDir = join(root, 'outside');
    mkdirSync(libDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'leak.cube'), 'SECRET', 'utf8');

    const materialized = materializePersonalLibraryPack(nodePack, libDir);
    expect(materialized.writtenPaths).toHaveLength(8);
    expect(JSON.parse(readFileSync(join(libDir, 'effects/sample/item.json'), 'utf8'))).toEqual({
      category: 'effects',
    });

    const exportedFromDisk = exportPersonalLibraryDirectory(libDir);
    expect(importPersonalLibraryPack(exportedFromDisk).provenanceSha256).toBe(
      materialized.provenanceSha256,
    );

    symlinkSync(outsideDir, join(libDir, 'luts', 'escape-link'), 'junction');
    expect(() => exportPersonalLibraryDirectory(libDir)).toThrow(/symlink/);

    // Dangling junction / symlink inside extraction destination must be refused with zero external writes.
    const extractDir = join(root, 'extract-dest');
    const extractOutside = join(root, 'extract-outside-missing');
    mkdirSync(join(extractDir, 'effects'), { recursive: true });
    symlinkSync(extractOutside, join(extractDir, 'effects', 'sample'), 'junction');
    expect(() => materializePersonalLibraryPack(nodePack, extractDir)).toThrow(/symlink|escape/i);
    expect(existsSync(extractOutside)).toBe(false);

    const extractLeafOutside = join(outsideDir, 'dangling-pack-leaf.json');
    const extractLeafLink = join(extractDir, 'presets', 'dangling.json');
    mkdirSync(join(extractDir, 'presets'), { recursive: true });
    let createdPackLeafLink = false;
    try {
      symlinkSync(extractLeafOutside, extractLeafLink, 'file');
      createdPackLeafLink = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EPERM') throw error;
    }
    if (createdPackLeafLink) {
      const singlePack = exportPersonalLibraryPack([
        { path: 'presets/dangling.json', bytes: new TextEncoder().encode('{"pwn":true}') },
      ]);
      expect(() => materializePersonalLibraryPack(singlePack, extractDir)).toThrow(/symlink/i);
      expect(existsSync(extractLeafOutside)).toBe(false);
    }
  });

  it('imports multiple Persian-named items in the same category without ID slug collisions', () => {
    const catalog = new PersonalLibraryCatalog();
    const pack = exportPersonalLibraryPack([
      {
        path: 'templates/تیزر۱.json',
        bytes: new TextEncoder().encode('{"id":"fa-1"}'),
        metadata: {
          title: 'تیزر\u200Cاول',
          attribution: { author: 'Author One', license: 'CC-BY-4.0' },
        },
      },
      {
        path: 'templates/پوستر۲.json',
        bytes: new TextEncoder().encode('{"id":"fa-2"}'),
        metadata: {
          title: 'پوستر\u200Cدوم',
          attribution: { author: 'Author Two', license: 'MIT' },
        },
      },
    ]);
    const res = catalog.importPack(pack);
    expect(res.imported).toHaveLength(2);
    expect(res.imported[0]!.id).not.toBe(res.imported[1]!.id);
    const importedPaths = catalog
      .list({ category: 'templates', installedOnly: true })
      .map((item) => item.path)
      .sort();
    expect(importedPaths).toEqual(['templates/تیزر۱.json', 'templates/پوستر۲.json']);
  });

  it('searches all 8 categories by English and Persian ZWNJ terms, previews, installs/uninstalls, and preserves attribution (OF-118)', () => {
    const catalog = new PersonalLibraryCatalog();
    expect(PERSONAL_LIBRARY_CATEGORIES).toEqual([
      'presets',
      'templates',
      'luts',
      'sfx',
      'effects',
      'transitions',
      'music',
      'stickers',
    ]);

    // Every category has curated offline preview + attribution.
    for (const category of PERSONAL_LIBRARY_CATEGORIES) {
      const matches = catalog.list({ category });
      expect(matches.length).toBeGreaterThanOrEqual(1);
      const item = matches[0]!;
      const preview = catalog.preview(item.id);
      expect(preview?.attribution.author.length).toBeGreaterThan(0);
      expect(preview?.attribution.license.length).toBeGreaterThan(0);

      const installed = catalog.install(item.id);
      expect(installed.installed).toBe(true);
      expect(installed.attribution).toEqual(item.attribution);
    }

    // Bilingual EN + FA search (ZWNJ, space-folded, Arabic Yeh/Kaf, Persian digits).
    expect(catalog.list({ query: 'تیزر\u200Cمعرفی' }).map((i) => i.id)).toContain(
      'local.template.persian-teaser',
    );
    expect(catalog.list({ query: 'تیزر معرفی' }).map((i) => i.id)).toContain(
      'local.template.persian-teaser',
    );
    expect(catalog.list({ query: 'تييزر' })).toEqual([]);
    expect(catalog.list({ query: 'تيزر' }).map((i) => i.id)).toContain(
      'local.template.persian-teaser',
    ); // Arabic Yeh normalized to Persian Yeh!
    expect(catalog.list({ query: 'جلوه‌دانه' }).map((i) => i.id)).toContain(
      'local.effect.film-grain',
    );
    expect(catalog.list({ query: 'Calm Documentary' }).map((i) => i.id)).toContain(
      'local.music.ambient-loop',
    );

    // Export installed items with attribution, tamper detection, and uninstall preserving catalog attribution.
    const packJson = catalog.exportPack();
    const parsedPack = JSON.parse(packJson) as {
      provenance: { sha256: string };
      entries: { metadata?: { attribution?: { author: string; license: string } } }[];
    };
    expect(parsedPack.entries).toHaveLength(8);
    expect(parsedPack.entries.every((e) => e.metadata?.attribution?.author !== undefined)).toBe(
      true,
    );

    // Tampering with attribution breaks provenance SHA-256 verification.
    parsedPack.entries[0]!.metadata!.attribution!.author = 'Spoofed Author';
    expect(() => importPersonalLibraryPack(JSON.stringify(parsedPack))).toThrow(
      /provenance hash does not match/,
    );

    for (const category of PERSONAL_LIBRARY_CATEGORIES) {
      const item = catalog.list({ category })[0]!;
      expect(catalog.uninstall(item.id)).toBe(true);
      const after = catalog.get(item.id)!;
      expect(after.installed).toBe(false);
      expect(after.attribution).toEqual(item.attribution);
    }
    expect(catalog.list({ installedOnly: true })).toHaveLength(0);
  });

  it('installs/remixes a curated example twice into distinct projects with preserved credits and intact original (OF-117)', () => {
    const example = DEFAULT_CURATED_PROJECT_EXAMPLES[0]!;
    const originalDigestBefore = hashCuratedExampleBundle(example.bundle);
    expect(originalDigestBefore).toBe(example.sourceSha256);

    const remix1 = remixCuratedProjectExample(example, { newTitle: 'تیزر\u200Cرمیکس اول' });
    const remix2 = remixCuratedProjectExample(example, { newTitle: 'Second Remix' });

    expect(remix1.projectId).not.toBe(example.bundle.projectId);
    expect(remix2.projectId).not.toBe(example.bundle.projectId);
    expect(remix1.projectId).not.toBe(remix2.projectId);
    expect(remix1.credits).toEqual(example.attribution);
    expect(remix2.credits).toEqual(example.attribution);
    expect(remix1.sourceSha256Verified).toBe(true);
    expect(remix1.bundle.timeline.id).toBe(remix1.projectId);
    expect(remix1.bundle.visual.id).toBe(remix1.projectId);
    expect(remix1.bundle.lookInstances.id).toBe(remix1.projectId);
    expect(remix2.bundle.timeline.id).toBe(remix2.projectId);

    // Mutate remix1 without touching original example or remix2.
    (remix1.bundle.visual as { title: string }).title = 'Edited Remix One';
    const tracks = (remix1.bundle.timeline as { tracks: { clips: unknown[] }[] }).tracks;
    tracks[0]!.clips.push({
      id: 'extra-clip',
      assetId: 'asset-hero',
      startUs: 3000000,
      durationUs: 1000000,
    });

    expect(hashCuratedExampleBundle(example.bundle)).toBe(originalDigestBefore);
    expect((example.bundle.visual as { title: string }).title).toBe(example.title);
    expect(
      (example.bundle.timeline as { tracks: { clips: unknown[] }[] }).tracks[0]!.clips,
    ).toHaveLength(1);
    expect((remix2.bundle.visual as { title: string }).title).toBe('Second Remix');
    expect(
      (remix2.bundle.timeline as { tracks: { clips: unknown[] }[] }).tracks[0]!.clips,
    ).toHaveLength(1);
  });
});
