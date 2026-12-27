import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';

const desktopRoot = resolve(import.meta.dirname, '..');
const standaloneExe = resolve(desktopRoot, 'dist', 'joy-media-win32-x64', 'joy-media.exe');

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

if (!existsSync(standaloneExe)) {
  fail(
    `${standaloneExe} does not exist. Run 'pnpm --filter @joy-media/desktop package:installer' before test:smoke-standalone.`,
  );
} else {
  const tempUserData = mkdtempSync(join(tmpdir(), 'joy-media-smoke-'));
  console.log(
    `[smoke-standalone] Launching standalone executable: ${standaloneExe} --smoke --user-data-dir=${tempUserData}`,
  );
  const result = spawnSync(standaloneExe, ['--smoke', `--user-data-dir=${tempUserData}`], {
    cwd: resolve(desktopRoot, 'dist', 'joy-media-win32-x64'),
    env: { ...process.env, NODE_ENV: 'production' },
    encoding: 'utf8',
    timeout: 30000,
  });

  try {
    rmSync(tempUserData, { recursive: true, force: true });
  } catch {
    // Non-fatal cleanup
  }

  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  process.stdout.write(stdout);

  const passed =
    result.status === 0 &&
    stdout.includes('[joy-desktop] packaged renderer smoke passed') &&
    !stderr.includes('[joy-desktop] packaged renderer smoke failed');

  if (passed) {
    const standaloneCli = resolve(
      desktopRoot,
      'dist',
      'joy-media-win32-x64',
      'bin',
      'joy-media.cmd',
    );
    const skillsResult = spawnSync(
      'cmd.exe',
      ['/d', '/s', '/c', `""${standaloneCli}" skills list --json"`],
      {
        cwd: resolve(desktopRoot, 'dist', 'joy-media-win32-x64'),
        env: { ...process.env, NODE_ENV: 'production' },
        encoding: 'utf8',
        timeout: 15000,
        windowsVerbatimArguments: true,
      },
    );
    let skillsPayload = null;
    try {
      skillsPayload = JSON.parse((skillsResult.stdout ?? '').trim());
    } catch {
      skillsPayload = null;
    }
    const expectedSkills = [
      'joy-media-desktop',
      'joy-media-cli',
      'joy-film-craft',
      'joy-media-assets',
    ];
    const actualSkillNames = Array.isArray(skillsPayload?.skills)
      ? skillsPayload.skills.map((entry) => entry?.name)
      : [];
    const skillsMatch =
      actualSkillNames.length === expectedSkills.length &&
      expectedSkills.every((name) => actualSkillNames.includes(name));
    if (skillsResult.status !== 0 || !skillsPayload?.ok || !skillsMatch) {
      process.stderr.write(skillsResult.stderr ?? '');
      fail(
        `[smoke-standalone] Packaged CLI 'joy-media skills list --json' check FAILED (status: ${skillsResult.status}, skills: ${JSON.stringify(actualSkillNames)}).`,
      );
    } else {
      console.log(
        '[smoke-standalone] Native joy-media.exe + packaged CLI skills smoke test PASSED with exit code 0!',
      );
      process.exitCode = 0;
    }
  } else {
    process.stderr.write(stderr);
    fail(`[smoke-standalone] Standalone smoke test FAILED (status: ${result.status}).`);
  }
}
