import { declaredProjectFontFamilies, type JoyProjectV1 } from '@joy-media/project-schema';
import { registerProjectFont, type ProjectFontPlatform } from './project-font-registration.js';

/** Register only the current project's declared and verified original font bytes, for one render. */
export async function registerHeadlessProjectFonts(
  project: JoyProjectV1,
  load: (id: string, signal: AbortSignal) => Promise<Blob | undefined>,
  signal: AbortSignal,
  platform?: ProjectFontPlatform,
): Promise<() => void> {
  const allowed = declaredProjectFontFamilies(project);
  const used = new Set(
    Object.values(project.visualObjects)
      .flatMap((object) =>
        object.kind !== 'text'
          ? []
          : [
              object.textStyle?.fontFamily ?? '',
              ...(object.textDocument?.blocks ?? []).flatMap((block) =>
                block.runs.map((run) => run.style?.fontFamily ?? ''),
              ),
            ],
      )
      .filter((family) => family.startsWith('joy-project-')),
  );
  const faces: Array<{ dispose(): void }> = [];
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const face of faces) face.dispose();
  };
  try {
    for (const family of used) {
      signal.throwIfAborted();
      if (!allowed.has(family)) throw new Error('A project font is missing or not declared.');
      const sha256 = family.slice('joy-project-'.length);
      const declaration = Object.values(project.projectFonts ?? {}).find(
        (font) => font.sha256 === sha256,
      );
      const asset = declaration && project.assets[declaration.assetId];
      if (!declaration || !asset || !Number.isSafeInteger(asset.bytes))
        throw new Error('A project font could not be loaded.');
      const blob = await load(declaration.assetId, signal);
      signal.throwIfAborted();
      if (!blob || blob.size !== asset.bytes)
        throw new Error('A project font could not be loaded.');
      const data = new Uint8Array(await blob.arrayBuffer());
      signal.throwIfAborted();
      const face = await registerProjectFont(data, sha256, platform);
      faces.push(face);
      signal.throwIfAborted();
    }
    return release;
  } catch (error) {
    release();
    if (signal.aborted) signal.throwIfAborted();
    throw new Error('A project font could not be loaded or verified.', { cause: error });
  }
}
