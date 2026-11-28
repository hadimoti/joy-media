import { lstatSync, readFileSync } from 'node:fs';
import {
  PROFILE_SETTING_KEYS,
  ProfileSettingsError,
  WORKSPACE_PROFILE_PRESETS,
  profileSettingsView,
  type ProfileOperation,
} from '@joy-media/project-persistence';
import {
  applyDesktopProfileIntent,
  applyDesktopProfileOperation,
  prepareDesktopProfileOperation,
  readDesktopProfileSettings,
  undoDesktopProfileOperation,
  type ProfilePreparedPlan,
} from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { printJson } from '../utils/logger.js';

export const PROFILE_COMMAND_FAMILIES = [
  'settings',
  'guide',
  'workspace',
  'plugin',
  'profile',
] as const;
export function requireProfileScope(flags: CliFlags): string {
  if (
    flags.desktopProfile === undefined ||
    flags.project !== undefined ||
    flags.sqlitePath !== undefined ||
    flags.expectedRevision !== undefined ||
    flags.expectedGeneration !== undefined ||
    flags.profile !== undefined ||
    flags.provider !== undefined ||
    flags.apiKey !== undefined ||
    flags.model !== undefined ||
    flags.baseUrl !== undefined ||
    flags.oauth ||
    flags.slot !== undefined ||
    flags.params !== undefined ||
    flags.param !== undefined ||
    flags.paramValue !== undefined ||
    flags.adjust !== undefined ||
    flags.wheels !== undefined ||
    flags.curves !== undefined ||
    flags.hsl !== undefined ||
    flags.lut !== undefined ||
    flags.scope !== undefined
  )
    throw new ProfileSettingsError(
      'PROFILE_SCOPE_REQUIRED',
      'Use an explicit --desktop-profile directory; project, SQLite override, provider scope and appearance options are not accepted.',
    );
  return flags.desktopProfile;
}
function usage(): never {
  throw new ProfileSettingsError(
    'PROFILE_USAGE',
    'Use settings show/set, guide show/add/move/remove/clear, workspace list/show/restore, plugin list/inspect/enable/disable, or profile apply/undo.',
  );
}
function number(value: string | undefined): number {
  if (value === undefined || !/^-?(?:\d+\.?\d*|\.\d+)$/u.test(value)) return usage();
  const result = Number(value);
  if (!Number.isFinite(result)) return usage();
  return result;
}
function settingValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
export function parseProfileOperation(
  family: string,
  args: readonly string[],
  flags: CliFlags,
): ProfileOperation | undefined {
  const [action, target, value] = args;
  if (family === 'settings' && action === 'set' && args.length === 3)
    return { kind: 'settings.set', key: target!, value: settingValue(value!) };
  if (family === 'workspace' && action === 'restore' && args.length === 2)
    return { kind: 'workspace.restore', preset: target! };
  if (family === 'plugin' && (action === 'enable' || action === 'disable') && args.length === 2)
    return { kind: action === 'enable' ? 'plugin.enable' : 'plugin.disable', pluginId: target! };
  if (family === 'guide') {
    if (action === 'clear' && args.length === 1) return { kind: 'guide.clear' };
    if (action === 'remove' && args.length === 2)
      return { kind: 'guide.remove', index: number(target) };
    if (
      (action === 'add' || action === 'move') &&
      args.length === 3 &&
      flags.frameExtent !== undefined
    ) {
      if (action === 'add' && (target === 'x' || target === 'y'))
        return {
          kind: 'guide.add',
          axis: target,
          position: number(value),
          extent: flags.frameExtent,
        };
      if (action === 'move')
        return {
          kind: 'guide.move',
          index: number(target),
          position: number(value),
          extent: flags.frameExtent,
        };
    }
  }
  return undefined;
}
/** Shared by machine, human CLI and actual terminal Studio. No output or mutation on read/preview routes. */
export function executeProfileCommand(
  family: string,
  args: readonly string[],
  flags: CliFlags,
): unknown {
  const profile = requireProfileScope(flags);
  if (flags.apply && flags.dryRun) return usage();
  if (
    flags.frameExtent !== undefined &&
    (family !== 'guide' || (args[0] !== 'add' && args[0] !== 'move'))
  )
    return usage();
  if (family === 'profile') {
    if (flags.idempotencyKey !== undefined) return usage();
    if (args.length !== 2 || (args[0] !== 'apply' && args[0] !== 'undo') || flags.dryRun)
      return usage();
    if (!flags.apply)
      throw new ProfileSettingsError(
        'PROFILE_APPROVAL_REQUIRED',
        'Review the profile operation and pass --apply.',
      );
    if (args[0] === 'undo') {
      if (flags.expectedProfileRevision === undefined) return usage();
      return {
        receipt: undoDesktopProfileOperation(profile, args[1]!, flags.expectedProfileRevision),
      };
    }
    const path = args[1]!;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 256 * 1024)
      throw new ProfileSettingsError(
        'PROFILE_PLAN_INVALID',
        'The reviewed profile plan file is invalid.',
      );
    let plan = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (typeof plan === 'object' && plan !== null && 'result' in plan) plan = plan.result;
    if (
      flags.expectedProfileRevision !== undefined &&
      (plan as ProfilePreparedPlan)?.baseRevision !== flags.expectedProfileRevision
    )
      throw new ProfileSettingsError(
        'PROFILE_PLAN_INVALID',
        'The supplied profile revision differs from the reviewed plan.',
      );
    return { receipt: applyDesktopProfileOperation(profile, plan) };
  }
  const operation = parseProfileOperation(family, args, flags);
  if (operation) {
    if (flags.apply) {
      if (flags.expectedProfileRevision === undefined || flags.idempotencyKey === undefined)
        throw new ProfileSettingsError(
          'PROFILE_REVIEW_REQUIRED',
          'Apply requires --expected-profile-revision and --idempotency-key from the reviewed preview, or profile apply <plan.json>.',
        );
      return {
        receipt: applyDesktopProfileIntent(
          profile,
          operation,
          flags.expectedProfileRevision,
          flags.idempotencyKey,
        ),
      };
    }
    return prepareDesktopProfileOperation(profile, operation, {
      ...(flags.expectedProfileRevision === undefined
        ? {}
        : { expectedRevision: flags.expectedProfileRevision }),
      ...(flags.idempotencyKey === undefined ? {} : { requestKey: flags.idempotencyKey }),
    });
  }
  if (
    flags.apply ||
    flags.dryRun ||
    flags.idempotencyKey !== undefined ||
    flags.frameExtent !== undefined
  )
    return usage();
  const view = profileSettingsView(readDesktopProfileSettings(profile));
  if (
    flags.expectedProfileRevision !== undefined &&
    view.revision !== flags.expectedProfileRevision
  )
    throw new ProfileSettingsError(
      'PROFILE_STALE_REVISION',
      'The Desktop profile revision changed.',
      view.revision,
    );
  const base = { schemaVersion: 1, scope: view.scope, profileRevision: view.revision };
  const action = args[0] ?? (family === 'workspace' || family === 'plugin' ? 'list' : 'show');
  if (family === 'settings' && action === 'show' && args.length <= 2) {
    if (args[1] !== undefined) {
      if (!PROFILE_SETTING_KEYS.includes(args[1])) return usage();
      return { ...base, key: args[1], value: (view.settings as Record<string, unknown>)[args[1]] };
    }
    return { ...base, settings: view.settings };
  }
  if (family === 'guide' && action === 'show' && args.length <= 1)
    return { ...base, ...view.guides };
  if (family === 'workspace' && action === 'list' && args.length <= 1)
    return { ...base, selected: view.workspace, presets: WORKSPACE_PROFILE_PRESETS };
  if (family === 'workspace' && action === 'show' && args.length <= 2) {
    const preset = args[1] ?? view.workspace.preset;
    const spec = WORKSPACE_PROFILE_PRESETS.find((item) => item.id === preset);
    if (!spec) return usage();
    return {
      ...base,
      selected: view.workspace,
      preset: spec,
      layout:
        'Existing Desktop saved geometry is restored on reload; CLI does not serialize Dockview geometry.',
    };
  }
  if (family === 'plugin' && action === 'list' && args.length <= 1)
    return { ...base, plugins: view.plugins };
  if (family === 'plugin' && action === 'inspect' && args.length === 2) {
    const plugin = view.plugins.find((item) => item.id === args[1]);
    if (!plugin) return usage();
    return { ...base, plugin };
  }
  return usage();
}
export function handleProfileCommand(
  family: string,
  args: readonly string[],
  flags: CliFlags,
): number {
  try {
    const result = executeProfileCommand(family, args, flags);
    if (flags.json) printJson(result);
    else console.log(JSON.stringify(result, null, 2));
    return 0;
  } catch (error) {
    const detail =
      error instanceof ProfileSettingsError
        ? {
            code: error.code,
            message: error.message,
            ...(error.currentRevision === undefined
              ? {}
              : { currentRevision: error.currentRevision }),
          }
        : {
            code: 'PROFILE_FAILED',
            message:
              'The selected Desktop profile or reviewed plan could not be read. No fallback profile was selected.',
          };
    if (flags.json) printJson(detail);
    else console.error(detail.code + ': ' + detail.message);
    return detail.code === 'PROFILE_USAGE' || detail.code === 'PROFILE_SCOPE_REQUIRED' ? 2 : 1;
  }
}
