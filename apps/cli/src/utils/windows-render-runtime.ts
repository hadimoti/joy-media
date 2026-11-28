import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface WindowsRenderRuntime {
  readonly executable: string;
  readonly args: readonly string[];
}

/** A packaged CLI uses its sibling application for the hidden Chromium renderer. */
export function resolveWindowsRenderRuntime(moduleUrl: string): WindowsRenderRuntime | undefined {
  const testApplication = process.env.JOY_MEDIA_TEST_RENDER_APP;
  const testExecutable = process.env.JOY_MEDIA_TEST_RENDER_ELECTRON;
  if (
    testApplication &&
    testExecutable &&
    isAbsolute(testApplication) &&
    isAbsolute(testExecutable) &&
    existsSync(join(testApplication, 'renderer', 'headless-render.html')) &&
    existsSync(testExecutable)
  )
    return { executable: testExecutable, args: [testApplication] };

  const application = dirname(dirname(fileURLToPath(moduleUrl)));
  if (!existsSync(join(application, 'renderer', 'headless-render.html'))) return undefined;

  // Retain the direct bundled Electron entry point used by older portable tools.
  if (process.versions.electron) return { executable: process.execPath, args: [] };
  const windows = process.platform === 'win32';
  const linux = process.platform === 'linux' && process.arch === 'x64';
  if (!windows && !linux) return undefined;
  const root = dirname(dirname(application));
  const companion = join(root, 'bin', windows ? 'joy-cli-node.exe' : 'joy-cli-node');
  const renderer = join(root, windows ? 'joy-media.exe' : 'joy-render-host');
  if (!existsSync(companion) || !existsSync(renderer)) return undefined;
  try {
    if (linux) {
      if (
        !statSync(companion).isFile() ||
        !statSync(renderer).isFile() ||
        !statSync(join(application, 'renderer', 'headless-render.html')).isFile()
      )
        return undefined;
      accessSync(renderer, constants.X_OK);
    }
    return realpathSync.native(companion) === realpathSync.native(process.execPath)
      ? { executable: renderer, args: [] }
      : undefined;
  } catch {
    return undefined;
  }
}
