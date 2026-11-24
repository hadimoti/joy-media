import type { ElectronApplication } from '@playwright/test';
import { join, normalize } from 'node:path';

/** The default media library follows the OS home, independently of Electron userData. */
export function packagedUserHome(profile: string): NodeJS.ProcessEnv {
  const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  return { [homeVariable]: profile };
}

/** Fail closed before starting any workflow if a launch resolved a shared library. */
export async function verifyPackagedLibraryRoot(
  application: ElectronApplication,
  profile: string,
): Promise<ElectronApplication> {
  try {
    const page = await application.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    const settings = await page.evaluate(async () =>
      (
        window as unknown as {
          joyDesktop: { invoke(channel: string): Promise<{ directory?: string }> };
        }
      ).joyDesktop.invoke('desktop.asset-library.get-settings'),
    );
    const expected = join(profile, 'joy-media-assets');
    if (typeof settings.directory !== 'string' || normalize(settings.directory) !== expected)
      throw new Error('Packaged acceptance did not resolve the isolated asset library.');
    return application;
  } catch (error) {
    await application.close().catch(() => undefined);
    throw error;
  }
}
