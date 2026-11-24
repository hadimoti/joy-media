import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface WindowsRenderRuntime {
  readonly executable: string;
  readonly args: readonly string[];
}

/** A packaged CLI uses its sibling GUI application for the hidden Chromium renderer. */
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
  if (process.platform !== 'win32') return undefined;
  const root = dirname(dirname(application));
  const companion = join(root, 'bin', 'joy-cli-node.exe');
  const gui = join(root, 'joy-media.exe');
  if (!existsSync(companion) || !existsSync(gui)) return undefined;
  try {
    return realpathSync.native(companion) === realpathSync.native(process.execPath)
      ? { executable: gui, args: [] }
      : undefined;
  } catch {
    return undefined;
  }
}
