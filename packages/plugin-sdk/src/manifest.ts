/** Plugin package manifest and granular permission model (§24.2–§24.5). */

import {
  checkEngineCompatibility,
  checkPluginCompatibility,
  isValidSemverRange,
} from './compatibility.js';
import type { CompatibilityResult, EngineCompatibilityResult } from './compatibility.js';

export const PLUGIN_ENTRYPOINTS = ['ui', 'render', 'worker', 'server'] as const;
export type PluginEntrypoint = (typeof PLUGIN_ENTRYPOINTS)[number];

export const PLUGIN_EXECUTION_TIERS = [
  'data-only',
  'ui-sandbox',
  'render-sandbox',
  'worker-sandbox',
  'server-plugin',
] as const;
export type PluginExecutionTier = (typeof PLUGIN_EXECUTION_TIERS)[number];

export type PluginPermission =
  | 'project.read.metadata'
  | 'project.read.selection'
  | 'project.read.transcript'
  | 'project.command.timeline'
  | 'project.command.caption'
  | 'project.command.effect'
  | 'asset.read.thumbnail'
  | 'asset.read.proxy'
  | 'asset.read.original'
  | 'asset.write.generated'
  | 'worker.compute'
  | 'ui.panel'
  | 'ui.workbench'
  | 'ui.element'
  | 'cli.command'
  | 'fs.project-read'
  | 'fs.library-read'
  | 'network.allowlist'
  | 'developer.full-access'
  | `network.connect:${string}`
  | `provider.invoke:${string}`
  | `worker.files:${string}`
  | `secrets.use:${string}`;

export interface PluginEntrypointMap {
  readonly ui?: string;
  readonly render?: string;
  readonly worker?: string;
  readonly server?: string;
}

export interface PluginContributionsV1 {
  readonly panels?: readonly string[];
  readonly workbenches?: readonly string[];
  readonly customElements?: readonly string[];
  readonly scripts?: readonly string[];
  readonly captionPacks?: readonly string[];
  readonly providerAdapters?: readonly string[];
  readonly commands?: readonly string[];
  readonly workflowNodes?: readonly string[];
}

export interface PluginDependencySpec {
  readonly id: string;
  readonly versionRange: string;
  readonly optional?: boolean;
}

export interface PluginManifestV1 {
  readonly manifestVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly publisher: string;
  readonly joyApi: string;
  readonly joyEngineRange?: string;
  readonly dependencies?: readonly PluginDependencySpec[];
  readonly allowedOrigins?: readonly string[];
  readonly entrypoints?: PluginEntrypointMap;
  readonly contributes: PluginContributionsV1;
  readonly permissions: readonly PluginPermission[];
}

export interface PluginManifestIssue {
  readonly code: string;
  readonly message: string;
  readonly path: string;
}

export interface ValidatedPluginManifest {
  readonly manifest?: PluginManifestV1;
  readonly issues: readonly PluginManifestIssue[];
  readonly compatibility?: CompatibilityResult;
  readonly engineCompatibility?: EngineCompatibilityResult;
}

export interface ValidatePluginManifestOptions {
  readonly hostApiVersion?: string;
  readonly hostEngineVersion?: string;
}

const PLUGIN_ID = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){1,}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const CONTRIBUTION_KEYS = [
  'panels',
  'workbenches',
  'customElements',
  'scripts',
  'captionPacks',
  'providerAdapters',
  'commands',
  'workflowNodes',
] as const;

const STATIC_PERMISSIONS: readonly string[] = [
  'project.read.metadata',
  'project.read.selection',
  'project.read.transcript',
  'project.command.timeline',
  'project.command.caption',
  'project.command.effect',
  'asset.read.thumbnail',
  'asset.read.proxy',
  'asset.read.original',
  'asset.write.generated',
  'worker.compute',
  'ui.panel',
  'ui.workbench',
  'ui.element',
  'cli.command',
  'fs.project-read',
  'fs.library-read',
  'network.allowlist',
  'developer.full-access',
];

/** Validates untrusted plugin.json without throwing. */
export function validatePluginManifest(
  value: unknown,
  options: ValidatePluginManifestOptions = {},
): ValidatedPluginManifest {
  const issues: PluginManifestIssue[] = [];
  if (!isRecord(value)) {
    return { issues: [issue('plugin/manifest-not-object', 'manifest must be an object', '$')] };
  }
  if (value.manifestVersion !== 1)
    issues.push(issue('plugin/manifest-version', 'manifestVersion must be 1', 'manifestVersion'));
  validateString(value.id, 'id', PLUGIN_ID, 'a reverse-DNS identifier', issues);
  validateString(value.name, 'name', undefined, 'a non-empty string', issues);
  validateString(value.version, 'version', SEMVER, 'a semver version', issues);
  validateString(value.publisher, 'publisher', undefined, 'a non-empty string', issues);
  validateString(value.joyApi, 'joyApi', undefined, 'a supported API range', issues);
  const joyEngineRange = validateEngineRange(value.joyEngineRange, issues);
  const dependencies = validateDependencies(
    value.dependencies,
    typeof value.id === 'string' ? value.id : undefined,
    issues,
  );
  const allowedOrigins = validateAllowedOrigins(value.allowedOrigins, issues);
  const entrypoints = validateEntrypoints(value.entrypoints, issues);
  const contributes = validateContributions(value.contributes, issues);
  const permissions = validatePermissions(value.permissions, issues);
  const compatibility =
    typeof value.id === 'string' && typeof value.joyApi === 'string'
      ? checkPluginCompatibility(
          { pluginId: value.id, joyApi: value.joyApi },
          options.hostApiVersion,
        )
      : undefined;
  if (compatibility !== undefined && !compatibility.compatible) {
    issues.push(
      issue(
        'plugin/api-incompatible',
        compatibility.reason ?? 'plugin API is incompatible',
        'joyApi',
      ),
    );
  }
  const engineCompatibility =
    typeof value.id === 'string' && joyEngineRange !== undefined
      ? checkEngineCompatibility(
          { pluginId: value.id, joyEngineRange },
          options.hostEngineVersion,
        )
      : undefined;
  if (engineCompatibility !== undefined && !engineCompatibility.compatible) {
    issues.push(
      issue(
        'plugin/engine-incompatible',
        engineCompatibility.reason ?? 'plugin JOY engine range is incompatible',
        'joyEngineRange',
      ),
    );
  }
  if (entrypoints !== undefined && entrypoints !== null)
    validateTierPermissions(entrypoints, permissions, issues);
  if (
    issues.length > 0 ||
    entrypoints === null ||
    contributes === null ||
    permissions === null ||
    dependencies === null ||
    allowedOrigins === null
  ) {
    return {
      issues,
      ...(compatibility === undefined ? {} : { compatibility }),
      ...(engineCompatibility === undefined ? {} : { engineCompatibility }),
    };
  }
  return {
    manifest: {
      manifestVersion: 1,
      id: value.id as string,
      name: value.name as string,
      version: value.version as string,
      publisher: value.publisher as string,
      joyApi: value.joyApi as string,
      ...(joyEngineRange === undefined ? {} : { joyEngineRange }),
      ...(dependencies === undefined ? {} : { dependencies }),
      ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
      ...(entrypoints === undefined ? {} : { entrypoints }),
      contributes,
      permissions,
    },
    issues,
    ...(compatibility === undefined ? {} : { compatibility }),
    ...(engineCompatibility === undefined ? {} : { engineCompatibility }),
  };
}

/** Determines the strongest isolation tier required by declared entrypoints. */
export function executionTierFor(
  manifest: Pick<PluginManifestV1, 'entrypoints'>,
): PluginExecutionTier {
  const entries = manifest.entrypoints;
  if (entries?.server !== undefined) return 'server-plugin';
  if (entries?.worker !== undefined) return 'worker-sandbox';
  if (entries?.render !== undefined) return 'render-sandbox';
  if (entries?.ui !== undefined) return 'ui-sandbox';
  return 'data-only';
}

export function isPluginPermission(value: unknown): value is PluginPermission {
  if (typeof value !== 'string') return false;
  return (
    STATIC_PERMISSIONS.includes(value) ||
    /^network\.connect:https:\/\/[^/]+$/.test(value) ||
    /^(provider\.invoke|worker\.files|secrets\.use):[^\s:][^\s]*$/.test(value)
  );
}

function validateEngineRange(value: unknown, issues: PluginManifestIssue[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0 || !isValidSemverRange(value)) {
    issues.push(
      issue(
        'plugin/engine-range-invalid',
        'joyEngineRange must be a valid semver comparator range',
        'joyEngineRange',
      ),
    );
    return undefined;
  }
  return value.trim();
}

function validateDependencies(
  value: unknown,
  pluginId: string | undefined,
  issues: PluginManifestIssue[],
): readonly PluginDependencySpec[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    issues.push(
      issue('plugin/dependencies-invalid', 'dependencies must be an array', 'dependencies'),
    );
    return null;
  }
  const seen = new Set<string>();
  const specs: PluginDependencySpec[] = [];
  for (const [index, raw] of value.entries()) {
    if (!isRecord(raw)) {
      issues.push(
        issue(
          'plugin/dependency-invalid',
          'dependency entry must be an object',
          `dependencies.${index}`,
        ),
      );
      continue;
    }
    const id = raw.id;
    const versionRange = raw.versionRange;
    const optional = raw.optional;
    if (typeof id !== 'string' || !PLUGIN_ID.test(id)) {
      issues.push(
        issue(
          'plugin/dependency-invalid',
          'dependency id must be a reverse-DNS identifier',
          `dependencies.${index}.id`,
        ),
      );
      continue;
    }
    if (pluginId !== undefined && id === pluginId) {
      issues.push(
        issue(
          'plugin/dependency-self',
          `plugin "${pluginId}" cannot depend on itself`,
          `dependencies.${index}.id`,
        ),
      );
      continue;
    }
    if (seen.has(id)) {
      issues.push(
        issue(
          'plugin/dependency-duplicate',
          `duplicate dependency "${id}"`,
          `dependencies.${index}.id`,
        ),
      );
      continue;
    }
    if (
      typeof versionRange !== 'string' ||
      versionRange.trim().length === 0 ||
      !isValidSemverRange(versionRange)
    ) {
      issues.push(
        issue(
          'plugin/dependency-invalid',
          `dependency "${id}" requires a valid semver versionRange`,
          `dependencies.${index}.versionRange`,
        ),
      );
      continue;
    }
    if (optional !== undefined && typeof optional !== 'boolean') {
      issues.push(
        issue(
          'plugin/dependency-invalid',
          'dependency optional flag must be boolean',
          `dependencies.${index}.optional`,
        ),
      );
      continue;
    }
    seen.add(id);
    specs.push({
      id,
      versionRange: versionRange.trim(),
      ...(optional === undefined ? {} : { optional }),
    });
  }
  return specs;
}

function validateAllowedOrigins(
  value: unknown,
  issues: PluginManifestIssue[],
): readonly string[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    issues.push(
      issue('plugin/allowed-origins-invalid', 'allowedOrigins must be an array', 'allowedOrigins'),
    );
    return null;
  }
  const origins: string[] = [];
  for (const [index, raw] of value.entries()) {
    if (typeof raw !== 'string' || raw.includes('*')) {
      issues.push(
        issue(
          'plugin/allowed-origin-invalid',
          'allowed origin must be an explicit origin without wildcards',
          `allowedOrigins.${index}`,
        ),
      );
      continue;
    }
    try {
      const parsed = new URL(raw);
      const isHttps = parsed.protocol === 'https:';
      const isLoopbackHttp =
        parsed.protocol === 'http:' &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
      if (
        (!isHttps && !isLoopbackHttp) ||
        parsed.username !== '' ||
        parsed.password !== '' ||
        parsed.origin !== raw
      ) {
        issues.push(
          issue(
            'plugin/allowed-origin-invalid',
            `origin "${raw}" must be a canonical https or loopback origin`,
            `allowedOrigins.${index}`,
          ),
        );
        continue;
      }
      origins.push(parsed.origin);
    } catch {
      issues.push(
        issue(
          'plugin/allowed-origin-invalid',
          `origin "${raw}" is malformed`,
          `allowedOrigins.${index}`,
        ),
      );
    }
  }
  return origins;
}

function validateEntrypoints(
  value: unknown,
  issues: PluginManifestIssue[],
): PluginEntrypointMap | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    issues.push(
      issue('plugin/entrypoints-invalid', 'entrypoints must be an object', 'entrypoints'),
    );
    return null;
  }
  const result: { -readonly [K in keyof PluginEntrypointMap]?: string } = {};
  for (const key of PLUGIN_ENTRYPOINTS) {
    const entry = value[key];
    if (entry === undefined) continue;
    if (!isPackagePath(entry)) {
      issues.push(
        issue(
          'plugin/entrypoint-path',
          `${key} must be a package-relative .js path`,
          `entrypoints.${key}`,
        ),
      );
    } else result[key] = entry;
  }
  for (const key of Object.keys(value)) {
    if (!(PLUGIN_ENTRYPOINTS as readonly string[]).includes(key)) {
      issues.push(
        issue('plugin/entrypoint-unknown', `unknown entrypoint "${key}"`, `entrypoints.${key}`),
      );
    }
  }
  return result as PluginEntrypointMap;
}

function validateContributions(
  value: unknown,
  issues: PluginManifestIssue[],
): PluginContributionsV1 | null {
  if (!isRecord(value)) {
    issues.push(
      issue('plugin/contributes-invalid', 'contributes must be an object', 'contributes'),
    );
    return null;
  }
  const result: {
    -readonly [K in keyof PluginContributionsV1]?: readonly string[];
  } = {};
  for (const key of CONTRIBUTION_KEYS) {
    const contribution = value[key];
    if (contribution === undefined) continue;
    if (
      !Array.isArray(contribution) ||
      contribution.some((item) => typeof item !== 'string' || item.length === 0)
    ) {
      issues.push(
        issue(
          'plugin/contribution-invalid',
          `${key} must be an array of non-empty strings`,
          `contributes.${key}`,
        ),
      );
    } else if (
      key === 'scripts' &&
      contribution.some((item) => !isPackagePath(item))
    ) {
      issues.push(
        issue(
          'plugin/contribution-invalid',
          'scripts entries must be package-relative .js paths',
          'contributes.scripts',
        ),
      );
    } else if (
      key === 'customElements' &&
      contribution.some((item) => !/^[a-z][a-z0-9._-]*-[a-z0-9._-]+$/.test(item))
    ) {
      issues.push(
        issue(
          'plugin/contribution-invalid',
          'customElements entries must be safe kebab-case custom element names',
          'contributes.customElements',
        ),
      );
    } else {
      result[key] = contribution;
    }
  }
  for (const key of Object.keys(value)) {
    if (!(CONTRIBUTION_KEYS as readonly string[]).includes(key)) {
      issues.push(
        issue('plugin/contribution-unknown', `unknown contribution "${key}"`, `contributes.${key}`),
      );
    }
  }
  return result as PluginContributionsV1;
}

function validatePermissions(
  value: unknown,
  issues: PluginManifestIssue[],
): readonly PluginPermission[] | null {
  if (!Array.isArray(value)) {
    issues.push(issue('plugin/permissions-invalid', 'permissions must be an array', 'permissions'));
    return null;
  }
  const unique = new Set<PluginPermission>();
  for (const [index, permission] of value.entries()) {
    if (!isPluginPermission(permission)) {
      issues.push(
        issue(
          'plugin/permission-invalid',
          'permission is unknown or malformed',
          `permissions.${index}`,
        ),
      );
    } else if (unique.has(permission)) {
      issues.push(
        issue(
          'plugin/permission-duplicate',
          `duplicate permission "${permission}"`,
          `permissions.${index}`,
        ),
      );
    } else unique.add(permission);
  }
  return [...unique];
}

function validateTierPermissions(
  entrypoints: PluginEntrypointMap,
  permissions: readonly PluginPermission[] | null,
  issues: PluginManifestIssue[],
): void {
  if (permissions === null) return;
  if (
    entrypoints.ui !== undefined &&
    !permissions.includes('ui.panel') &&
    !permissions.includes('ui.workbench') &&
    !permissions.includes('ui.element')
  ) {
    issues.push(
      issue(
        'plugin/tier-permission-missing',
        'ui entrypoint requires ui.panel, ui.workbench, or ui.element',
        'permissions',
      ),
    );
  }
  const required: Partial<Record<PluginEntrypoint, PluginPermission>> = {
    worker: 'worker.compute',
    server: 'developer.full-access',
  };
  for (const [entrypoint, permission] of Object.entries(required) as [
    PluginEntrypoint,
    PluginPermission,
  ][]) {
    if (entrypoints[entrypoint] !== undefined && !permissions.includes(permission)) {
      issues.push(
        issue(
          'plugin/tier-permission-missing',
          `${entrypoint} entrypoint requires ${permission}`,
          'permissions',
        ),
      );
    }
  }
}

function validateString(
  value: unknown,
  path: string,
  pattern: RegExp | undefined,
  expected: string,
  issues: PluginManifestIssue[],
): void {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    (pattern !== undefined && !pattern.test(value))
  ) {
    issues.push(issue('plugin/manifest-field', `${path} must be ${expected}`, path));
  }
}

function isPackagePath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !value.endsWith('.js') ||
    value.startsWith('/') ||
    /^[a-z]:/i.test(value) ||
    value.includes('\\') ||
    /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value) ||
    /[\uD800-\uDFFF]/u.test(value)
  ) {
    return false;
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return !value.split('/').some((part) => part === '' || part === '.' || part === '..');
}

function issue(code: string, message: string, path: string): PluginManifestIssue {
  return { code, message, path };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
