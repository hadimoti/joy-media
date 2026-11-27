import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Preserve mode requires a fresh destination and never recursively removes it. */
export async function prepareBuildOutputDirectory(path, preserve, io = { mkdir, rm }) {
  if (!preserve) {
    await io.rm(path, { recursive: true, force: true });
    return;
  }
  await io.mkdir(dirname(path), { recursive: true });
  try {
    await io.mkdir(path);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new Error(`Build output already exists; preserve mode refuses to replace it: ${path}`);
    }
    throw error;
  }
}

/** Refuse to replace an existing release plan in preserve mode. */
export async function writeBuildPlan(path, content, preserve) {
  await writeFile(path, content, { encoding: 'utf8', flag: preserve ? 'wx' : 'w' });
}
