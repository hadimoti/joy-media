const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Return only font families whose declarations bind a bounded project-owned asset. */
export function declaredProjectFontFamilies(project: unknown): ReadonlySet<string> {
  const families = new Set<string>();
  if (!record(project) || !record(project.assets) || !record(project.projectFonts)) return families;
  for (const [fontId, value] of Object.entries(project.projectFonts)) {
    if (
      !fontId.trim() ||
      !record(value) ||
      (Object.hasOwn(value, 'url') && value.url !== undefined) ||
      typeof value.assetId !== 'string' ||
      !value.assetId ||
      value.assetId.startsWith('unresolved-import-') ||
      typeof value.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(value.sha256) ||
      !Object.hasOwn(project.assets, value.assetId)
    )
      continue;
    const asset = project.assets[value.assetId];
    if (
      !record(asset) ||
      asset.id !== value.assetId ||
      asset.kind !== 'other' ||
      asset.sha256 !== value.sha256 ||
      asset.originalIdentity !== undefined ||
      !Number.isSafeInteger(asset.bytes) ||
      Number(asset.bytes) < 12 ||
      Number(asset.bytes) > 20 * 1024 * 1024 ||
      !record(asset.descriptor) ||
      !['font/ttf', 'font/otf', 'font/woff', 'font/woff2'].includes(
        String(asset.descriptor.mimeType),
      )
    )
      continue;
    families.add(`joy-project-${value.sha256}`);
  }
  return families;
}
