import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Publish only to a newly created pathname, never replacing an existing bundle. */
export async function writeFreshBundle(path, contents) {
  await mkdir(dirname(path), { recursive: true });
  const file = await open(path, 'wx');
  try {
    await file.writeFile(contents);
  } finally {
    await file.close();
  }
}
