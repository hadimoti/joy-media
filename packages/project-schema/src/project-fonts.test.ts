import { describe, expect, it } from 'vitest';
import { createEmptyEditorProject } from './editor-project-factory.js';
import { DEFAULT_TEXT_STYLE_V1 } from './text-style.js';
import { validateJoyProjectV1 } from './v1.js';

const project = createEmptyEditorProject({
  projectId: 'synthetic',
  title: 'Synthetic',
  now: '2026-12-02T00:00:00.000Z',
  width: 640,
  height: 360,
  fps: 30,
}).visual;
const sha256 = 'a'.repeat(64);
const asset = {
  id: 'font-1',
  kind: 'other',
  displayName: 'Synthetic font',
  sha256,
  bytes: 12,
  descriptor: { mimeType: 'font/woff2' },
};
const declaration = { assetId: asset.id, sha256 };
const errors = (assets: unknown, projectFonts: unknown) =>
  validateJoyProjectV1({
    ...project,
    assets,
    projectFonts,
  }).filter((item) => item.code === 'PROJECT_SCHEMA_V1_PROJECT_FONT');

describe('project font identity declarations', () => {
  it('accepts a bounded identity linked to a project asset and survives JSON round trip', () => {
    const document = {
      ...project,
      assets: { [asset.id]: asset },
      projectFonts: {
        title: { ...declaration, fallbackFamily: 'Inter', futureClaim: { tier: 2 } },
      },
    };
    expect(errors(document.assets, document.projectFonts)).toEqual([]);
    expect(validateJoyProjectV1(JSON.parse(JSON.stringify(document)))).toEqual([]);
    expect(validateJoyProjectV1(project)).toEqual([]);
  });

  it('invalidates a declaration when its asset is removed, replaced or loses its identity', () => {
    for (const changed of [
      undefined,
      { ...asset, sha256: 'b'.repeat(64) },
      { ...asset, bytes: undefined },
      { ...asset, bytes: 20 * 1024 * 1024 + 1 },
      { ...asset, kind: 'image' },
      { ...asset, descriptor: { mimeType: 'image/png' } },
      { ...asset, originalIdentity: { state: 'unresolved-import' } },
    ]) {
      expect(errors(changed ? { [asset.id]: changed } : {}, { title: declaration })).not.toEqual(
        [],
      );
    }
    expect(errors({}, {})).toEqual([]);
  });

  it('rejects unresolved, malformed and non-owned-map references', () => {
    const unresolved = { ...asset, id: 'unresolved-import-1' };
    expect(
      errors(
        { [unresolved.id]: unresolved },
        { title: { ...declaration, assetId: unresolved.id } },
      ),
    ).not.toEqual([]);
    expect(
      errors({ [asset.id]: asset }, { title: { ...declaration, sha256: 'A'.repeat(64) } }),
    ).not.toEqual([]);
    expect(
      errors({ [asset.id]: asset }, { title: { ...declaration, url: 'https://example.invalid' } }),
    ).not.toEqual([]);
    expect(errors(Object.create({ [asset.id]: asset }), { title: declaration })).not.toEqual([]);
    expect(errors({}, [])).not.toEqual([]);
  });
});

it('accepts project font families only when the exact digest is declared by this project', () => {
  const family = `joy-project-${sha256}`;
  const document = {
    ...project,
    assets: { [asset.id]: asset },
    projectFonts: { title: declaration },
    visualObjects: {
      title: {
        id: 'title',
        kind: 'text',
        text: 'Synthetic',
        transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1 },
        textStyle: { ...DEFAULT_TEXT_STYLE_V1, fontFamily: family },
      },
    },
  };
  expect(validateJoyProjectV1(document)).toEqual([]);
  expect(validateJoyProjectV1({ ...document, projectFonts: {} })).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: 'PROJECT_SCHEMA_V1_TEXT' })]),
  );
  expect(
    validateJoyProjectV1({
      ...document,
      projectFonts: { title: { ...declaration, sha256: 'b'.repeat(64) } },
    }),
  ).not.toEqual([]);
});

it('refuses undeclared project font identities in rich text runs', () => {
  const family = `joy-project-${sha256}`;
  const document = {
    ...project,
    assets: { [asset.id]: asset },
    projectFonts: {},
    visualObjects: {
      title: {
        id: 'title',
        kind: 'text',
        text: 'Synthetic',
        transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1 },
        textStyle: DEFAULT_TEXT_STYLE_V1,
        textDocument: {
          version: 1,
          blocks: [{ id: 'b', runs: [{ text: 'Synthetic', style: { fontFamily: family } }] }],
        },
      },
    },
  };
  expect(validateJoyProjectV1(document)).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: 'PROJECT_SCHEMA_V1_TEXT' })]),
  );
  expect(validateJoyProjectV1({ ...document, projectFonts: { title: declaration } })).toEqual([]);
});

it('exposes only bounded declared font identities for this exact project', async () => {
  const { declaredProjectFontFamilies } = await import('./project-font-family.js');
  expect([
    ...declaredProjectFontFamilies({
      ...project,
      assets: { [asset.id]: asset },
      projectFonts: { title: declaration },
    }),
  ]).toEqual([`joy-project-${sha256}`]);
  expect([
    ...declaredProjectFontFamilies({
      ...project,
      assets: { [asset.id]: { ...asset, sha256: 'b'.repeat(64) } },
      projectFonts: { title: declaration },
    }),
  ]).toEqual([]);
  expect([
    ...declaredProjectFontFamilies({ ...project, assets: { [asset.id]: asset }, projectFonts: {} }),
  ]).toEqual([]);
});
