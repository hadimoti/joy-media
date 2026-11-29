/* global process */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getJoyMediaHome } from '@joy-media/project-persistence/joy-media-home';
import { resolveByokConfig } from '../agent/provider.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import {
  c,
  logError as humanError,
  logLine as humanLine,
  logSuccess as humanSuccess,
  logWarn as humanWarn,
  printBanner,
  printJson,
} from '../utils/logger.js';
import type { CliFlags } from '../cli.js';
import { isLocalPath, parseDriveTypes } from '../utils/local-path.js';
import { powershellOptions } from '../utils/windows-powershell.js';

const UNCHECKED = 'not checked (network, linked or unknown location)';

/** The type of each drive, from .NET's DriveInfo. Only the type is read, never the contents of a volume. */
export function readDriveTypes(): Map<string, number> {
  try {
    const options = powershellOptions();
    const res = spawnSync(
      options.file,
      [
        '-NoProfile',
        '-Command',
        "[System.IO.DriveInfo]::GetDrives() | ForEach-Object { '{0}={1}' -f $_.Name.TrimEnd('\\'), [int]$_.DriveType }",
      ],
      { encoding: 'utf8', env: options.env, timeout: 5000, maxBuffer: 65536 },
    );
    return !res.error && res.status === 0 ? parseDriveTypes(res.stdout) : new Map();
  } catch {
    return new Map();
  }
}

/**
 * The explicit local check. It reads the desktop project store, the model folder, the Python environments
 * and the provider settings, which the default `doctor` never touches. A path is read only when it is
 * classified as local. A UNC or device path, a network or unknown drive, and any path through a link are
 * reported as not checked, and nothing is read from them. Off Windows nothing is read at all.
 */
export async function handleDoctorLocalCommand(flags?: Pick<CliFlags, 'json'>): Promise<number> {
  const logError = flags?.json ? () => undefined : humanError;
  const logLine = flags?.json ? () => undefined : humanLine;
  const logSuccess = flags?.json ? () => undefined : humanSuccess;
  const logWarn = flags?.json ? () => undefined : humanWarn;
  if (!flags?.json) printBanner();
  logLine(`  ${c('JOY Media Local Check (explicit)', 'bold')}\n`);

  if (process.platform !== 'win32') {
    logError('The local check inspects Windows drives. Nothing was read on this platform.');
    if (flags?.json) printJson({ status: 'unknown', checks: [] });
    return 2;
  }

  const checks: Array<{ id: string; status: string; count?: number }> = [];

  const driveTypes = readDriveTypes();
  const joyMediaDir = getJoyMediaHome();
  // The database and provider checks read configuration, so they run only when every file they read is local.
  const configLocal = [
    joyMediaDir,
    join(joyMediaDir, 'cli-config.json'),
    join(joyMediaDir, 'ai-providers.json'),
  ].every((path) => isLocalPath(path, driveTypes));

  // 1. Desktop Project Store
  if (!configLocal) {
    checks.push({ id: 'database', status: 'unknown' });
    logWarn(`Desktop Project Store: ${UNCHECKED}`);
  } else {
    const dbPath = getDefaultSqlitePath({ provision: false });
    if (!isLocalPath(dbPath, driveTypes)) {
      checks.push({ id: 'database', status: 'unknown' });
      logWarn(`Desktop Project Store: ${UNCHECKED}`);
    } else if (existsSync(dbPath)) {
      checks.push({ id: 'database', status: 'present' });
      logSuccess(`Desktop Project Store: Found at ${c(dbPath, 'cyan')}`);
    } else {
      checks.push({ id: 'database', status: 'missing' });
      logWarn(`Desktop Project Store: Not created yet (${dbPath})`);
    }
  }

  // 2. Local Model Inventory
  const modelsDir = process.env.JOY_MODELS_DIR ?? join(homedir(), 'JOY', 'models');
  if (!isLocalPath(modelsDir, driveTypes)) {
    checks.push({ id: 'model-files', status: 'unknown' });
    logWarn(`Local Model Weights: ${UNCHECKED}`);
  } else if (existsSync(modelsDir)) {
    try {
      const files = readdirSync(modelsDir);
      checks.push({ id: 'model-files', status: 'inventory', count: Math.min(files.length, 9999) });
      logSuccess(`Local Model Weights: ${files.length} file(s) found in ${modelsDir}`);
    } catch {
      checks.push({ id: 'model-files', status: 'unknown' });
      logWarn('Local Model Weights: could not list directory');
    }
  } else {
    checks.push({ id: 'model-files', status: 'missing' });
    logWarn(`Local Model Weights: Directory not found (${modelsDir})`);
  }

  // 3. Python Environments
  const venvs = ['venv-realesrgan', 'venv-birefnet', 'venv-deepfilternet', 'venv-tts'];
  const pythons = venvs.map((v) => join(joyMediaDir, v, 'Scripts', 'python.exe'));
  if (!pythons.every((python) => isLocalPath(python, driveTypes))) {
    checks.push({ id: 'legacy-environments', status: 'unknown' });
    logWarn(`Local AI Venvs: ${UNCHECKED}`);
  } else {
    const venvsReady = pythons.filter((python) => existsSync(python)).length;
    checks.push({ id: 'legacy-environments', status: 'inventory', count: venvsReady });
    if (venvsReady === venvs.length) {
      logSuccess(
        `Local AI Venvs: All ${venvsReady}/${venvs.length} environments ready in ${joyMediaDir}`,
      );
    } else {
      logWarn(`Local AI Venvs: ${venvsReady}/${venvs.length} ready in ${joyMediaDir}`);
    }
  }

  // 4. Joy Agent Provider Settings
  if (!configLocal) {
    checks.push({ id: 'provider-settings', status: 'unknown' });
    logWarn(`Joy Agent Provider: ${UNCHECKED}`);
  } else {
    try {
      const byok = resolveByokConfig();
      if (byok.apiKey && byok.apiKey !== 'not-provided') {
        checks.push({ id: 'provider-settings', status: 'configured' });
        logSuccess(
          `Joy Agent Provider: ${c(byok.provider, 'bold')} (${c(byok.modelId, 'cyan')}) [API Key Configured]`,
        );
      } else {
        checks.push({ id: 'provider-settings', status: 'missing-credential' });
        logWarn(
          `Joy Agent Provider: ${byok.provider} (${byok.modelId}) [No API Key configured - set OPENROUTER_API_KEY]`,
        );
      }
    } catch (error) {
      checks.push({ id: 'provider-settings', status: 'unavailable' });
      // A retired or unusable provider is reported, so the check itself never throws.
      logWarn(`Joy Agent Provider: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  logLine();
  logWarn(
    'Not detected by this check: a cloud placeholder that downloads on first read, and a link created between the check and the read.',
  );
  if (flags?.json) printJson({ status: 'checked', checks });
  return 0;
}
