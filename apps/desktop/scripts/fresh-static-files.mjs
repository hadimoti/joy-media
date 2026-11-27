import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

async function inspect(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Refuse existing files and symlinked output directories; never remove outputs. */
export async function writeFreshStaticFiles(root, files) {
  const base = resolve(root);
  const targets = files.map(({ relativePath, content }) => {
    const path = resolve(base, relativePath);
    if (
      isAbsolute(relativePath) ||
      relativePath.split(/[\\/]/u).length > 2 ||
      !path.startsWith(base + sep)
    )
      throw new Error('Invalid static build output path.');
    return { path, content };
  });
  if (new Set(targets.map(({ path }) => path)).size !== targets.length)
    throw new Error('Duplicate static build output.');
  const parents = [...new Set([base, ...targets.map(({ path }) => dirname(path))])];
  for (const path of parents) {
    const info = await inspect(path);
    if (info && (!info.isDirectory() || info.isSymbolicLink()))
      throw new Error(`Unsafe static build output directory: ${path}`);
  }
  for (const { path } of targets) {
    if (await inspect(path))
      throw new Error(
        `Static build output already exists; preserve mode refuses to replace it: ${path}`,
      );
  }
  for (const path of parents) await mkdir(path, { recursive: true });
  for (const { path, content } of targets) await writeFile(path, content, { flag: 'wx' });
}
