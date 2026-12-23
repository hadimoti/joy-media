/** Plugin package manifest and granular permission model (§24.2–§24.5). */

import {
  checkEngineCompatibility,
  checkPluginCompatibility,
  isValidSemverRange,
} from './compatibility.js';
import type { CompatibilityResult, EngineCompatibilityResult } from './compatibility.js';
import {
  DESCRIPTION_KEPT,
  parseSkillFile,
  skillFileProblems,
} from './vendor/openfilm/skill-file.js';
import type { SkillFileProblems } from './vendor/openfilm/skill-file.js';
import type { BundledPluginSkillDocument } from './vendor/openfilm/plugin-skills.js';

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

export interface PluginSkillContributionV1 {
  /** Relative folder under plugin root containing SKILL.md (e.g. 'skills/kinetic-typography-rtl'). */
  readonly path: string;
  /** Dependent skill UIDs loaded before this skill (OpenFilm `requires` parity). */
  readonly requires?: readonly string[] | undefined;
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
  /** Agent Skills (SKILL.md) taught to Joy Code & ACP harnesses ONLY while this plugin is enabled. */
  readonly agentSkills?: readonly PluginSkillContributionV1[] | undefined;
  /** One-line capability note injected into active agent system catalogue when enabled. */
  readonly agentAbout?: string | undefined;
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

const ALL_CONTRIBUTION_KEYS: readonly string[] = [
  ...CONTRIBUTION_KEYS,
  'agentSkills',
  'agentAbout',
];

const SKILL_REQUIREMENT_ID = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/;
const AGENT_ABOUT_MAX = 200;
const HTML_TAG_RE = /<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/;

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
      ? checkEngineCompatibility({ pluginId: value.id, joyEngineRange }, options.hostEngineVersion)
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
    -readonly [K in (typeof CONTRIBUTION_KEYS)[number]]?: readonly string[];
  } & {
    agentSkills?: readonly PluginSkillContributionV1[];
    agentAbout?: string;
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
    } else if (key === 'scripts' && contribution.some((item) => !isPackagePath(item))) {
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
  const agentSkills = validateAgentSkills(value.agentSkills, issues);
  if (agentSkills !== undefined) {
    result.agentSkills = agentSkills;
  }
  const agentAbout = validateAgentAbout(value.agentAbout, issues);
  if (agentAbout !== undefined) {
    result.agentAbout = agentAbout;
  }
  for (const key of Object.keys(value)) {
    if (!ALL_CONTRIBUTION_KEYS.includes(key)) {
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

function isPackageRelativeDirPath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 200 ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    /^[a-z]:/i.test(value) ||
    value.includes('\\') ||
    /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value) ||
    /[\uD800-\uDFFF]/u.test(value)
  ) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return !value.split('/').some((part) => part === '' || part === '.' || part === '..');
}

function validateAgentSkills(
  value: unknown,
  issues: PluginManifestIssue[],
): readonly PluginSkillContributionV1[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    issues.push(
      issue(
        'plugin/contribution-invalid',
        'agentSkills must be an array of skill contribution objects',
        'contributes.agentSkills',
      ),
    );
    return undefined;
  }
  const seenPaths = new Set<string>();
  const skills: PluginSkillContributionV1[] = [];
  for (const [index, raw] of value.entries()) {
    if (!isRecord(raw)) {
      issues.push(
        issue(
          'plugin/contribution-invalid',
          'agentSkills entry must be an object with a package-relative path',
          `contributes.agentSkills.${index}`,
        ),
      );
      continue;
    }
    const skillPath = raw.path;
    if (!isPackageRelativeDirPath(skillPath)) {
      issues.push(
        issue(
          'plugin/contribution-invalid',
          'agentSkills path must be a safe package-relative folder path',
          `contributes.agentSkills.${index}.path`,
        ),
      );
      continue;
    }
    if (seenPaths.has(skillPath)) {
      issues.push(
        issue(
          'plugin/contribution-duplicate',
          `duplicate agentSkills path "${skillPath}"`,
          `contributes.agentSkills.${index}.path`,
        ),
      );
      continue;
    }
    let validatedRequires: readonly string[] | undefined;
    if (raw.requires !== undefined) {
      if (
        !Array.isArray(raw.requires) ||
        raw.requires.some(
          (req) =>
            typeof req !== 'string' ||
            req.length === 0 ||
            req.length > 128 ||
            !SKILL_REQUIREMENT_ID.test(req),
        )
      ) {
        issues.push(
          issue(
            'plugin/contribution-invalid',
            'agentSkills requires must be an array of valid skill identifiers or UIDs',
            `contributes.agentSkills.${index}.requires`,
          ),
        );
        continue;
      }
      validatedRequires = [...new Set(raw.requires as string[])];
    }
    seenPaths.add(skillPath);
    skills.push({
      path: skillPath,
      ...(validatedRequires === undefined ? {} : { requires: validatedRequires }),
    });
  }
  return skills;
}

function validateAgentAbout(value: unknown, issues: PluginManifestIssue[]): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    issues.push(
      issue(
        'plugin/contribution-invalid',
        'agentAbout must be a non-empty single-line string',
        'contributes.agentAbout',
      ),
    );
    return undefined;
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > AGENT_ABOUT_MAX ||
    /[\r\n]/.test(trimmed) ||
    HTML_TAG_RE.test(trimmed)
  ) {
    issues.push(
      issue(
        'plugin/contribution-invalid',
        `agentAbout must be a single-line plain-text note of 1..${AGENT_ABOUT_MAX} characters without markup tags`,
        'contributes.agentAbout',
      ),
    );
    return undefined;
  }
  return trimmed;
}

function issue(code: string, message: string, path: string): PluginManifestIssue {
  return { code, message, path };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Reviewed first-party skill-bundled plugin catalog entry (browser-safe). */
export interface ReviewedSkillPluginCatalogEntry {
  readonly slug: string;
  readonly category: 'picture' | 'material' | 'edit' | 'sound' | 'recipe' | 'tool';
  readonly summary: string;
  readonly verifiedFirstParty: true;
  readonly manifest: PluginManifestV1;
  readonly bundledSkills: readonly BundledPluginSkillDocument[];
}

export interface ReviewedSkillPluginValidationResult {
  readonly valid: boolean;
  readonly manifestIssues: readonly PluginManifestIssue[];
  readonly skillProblems: Readonly<Record<string, SkillFileProblems>>;
  readonly errors: readonly string[];
}

/**
 * Validates a reviewed skill-bundled plugin catalog entry against both `validatePluginManifest`
 * and the vendored Agent Skills standard (`parseSkillFile` + `skillFileProblems` + `<= 500` char budget).
 */
export function validateReviewedSkillPluginEntry(
  entry: ReviewedSkillPluginCatalogEntry,
): ReviewedSkillPluginValidationResult {
  const manifestResult = validatePluginManifest(entry.manifest);
  const skillProblems: Record<string, SkillFileProblems> = {};
  const errors: string[] = manifestResult.issues.map((i) => `${i.path}: ${i.message}`);

  const declaredPaths = new Set((entry.manifest.contributes.agentSkills ?? []).map((s) => s.path));
  for (const declaredPath of declaredPaths) {
    if (!entry.bundledSkills.some((doc) => doc.path === declaredPath)) {
      errors.push(`missing bundled SKILL.md for declared path "${declaredPath}"`);
    }
  }

  for (const doc of entry.bundledSkills) {
    const parsed = parseSkillFile(doc.skillMd);
    const problems = skillFileProblems(doc.skillMd);
    skillProblems[doc.path] = problems;
    if (!parsed.fields.name || parsed.fields.name.trim().length === 0) {
      errors.push(`${doc.path}: SKILL.md frontmatter is missing name`);
    }
    const description = (parsed.fields.description ?? '').replace(/\s+/g, ' ').trim();
    if (description.length === 0) {
      errors.push(`${doc.path}: SKILL.md frontmatter is missing description`);
    } else if (description.length > DESCRIPTION_KEPT) {
      errors.push(
        `${doc.path}: SKILL.md description (${description.length} chars) exceeds reviewed budget of ${DESCRIPTION_KEPT} chars`,
      );
    }
    for (const warning of problems.warnings) {
      errors.push(`${doc.path}: ${warning}`);
    }
  }

  return {
    valid: errors.length === 0,
    manifestIssues: manifestResult.issues,
    skillProblems,
    errors,
  };
}

/**
 * Three reviewed first-party skill-bundled plugin catalog entries shipped with JOY Media.
 * Each bundles a validated Agent Skills `SKILL.md` (description <= 500 chars, zero YAML warnings)
 * and `agentAbout` capability note that stay strictly hidden while disabled or in Safe Mode.
 */
export const FIRST_PARTY_SKILL_PLUGIN_CATALOG: readonly ReviewedSkillPluginCatalogEntry[] =
  Object.freeze([
    {
      slug: 'kinetic-typography-rtl',
      category: 'picture',
      summary:
        'Bilingual Persian RTL and Latin kinetic typography templates powered by bundled Vazirmatn and Inter fonts.',
      verifiedFirstParty: true,
      manifest: {
        manifestVersion: 1,
        id: 'joy.skill.kinetic-typography-rtl',
        name: 'Kinetic Typography RTL',
        version: '1.0.0',
        publisher: 'joy-media',
        joyApi: '>=1.0.0 <2.0.0',
        contributes: {
          agentSkills: [{ path: 'skills/kinetic-typography-rtl' }],
          agentAbout:
            'Kinetic Persian RTL and bilingual Latin typography recipes for deterministic HTML scenes using bundled Vazirmatn and Inter fonts.',
        },
        permissions: ['project.read.metadata', 'project.command.timeline'],
      },
      bundledSkills: [
        {
          path: 'skills/kinetic-typography-rtl',
          uid: 'joy-media/kinetic-typography-rtl',
          skillMd: [
            '---',
            'name: kinetic-typography-rtl',
            'description: "Build deterministic Persian RTL and bilingual Latin kinetic typography HTML scenes in JOY Media using bundled Vazirmatn and Inter fonts. Use when authoring animated titles, lyric reels, lower thirds, or word-by-word reveals with strict offline font loading and U+200C ZWNJ shaping preservation."',
            '---',
            '',
            '# Kinetic Typography RTL',
            '',
            'Use this skill when building animated Persian (`dir="rtl"`) or bilingual motion typography scenes.',
            '',
            '## Rules',
            '',
            '1. Load typography exclusively from `/__joy/fonts/vazirmatn` and `/__joy/fonts/inter` with zero external CDN requests.',
            '2. Preserve `U+200C` (zero-width non-joiner) characters inside Persian compounds when splitting lines or spans.',
            '3. Drive every keyframe strictly from `window.film.frame(t)` so scrubbing and export produce byte-identical frames.',
            '4. Keep text inside 5 percent title-safe margins and verify legibility over alpha backgrounds.',
            '5. On JOY Media v1.2.0 a Reel is 9:16. Frame 1 is the claim in the requested delivery language (default to English for new projects; use Persian or bilingual Persian and Latin only when requested or matching existing project content), kept in the middle band. Then burn the body captions in that language. Stay inside this scene. Do not use Gbrain, Agent Desktop, Remotion, or a development plan.',
          ].join('\n'),
        },
      ],
    },
    {
      slug: 'data-charts-html',
      category: 'picture',
      summary:
        'Offline animated SVG and Canvas charts, KPI counters, and timeline-synced data storytelling overlays.',
      verifiedFirstParty: true,
      manifest: {
        manifestVersion: 1,
        id: 'joy.skill.data-charts-html',
        name: 'Data Charts HTML',
        version: '1.0.0',
        publisher: 'joy-media',
        joyApi: '>=1.0.0 <2.0.0',
        contributes: {
          agentSkills: [{ path: 'skills/data-charts-html' }],
          agentAbout:
            'Offline SVG and Canvas animated data visualizations (bar, line, radial, KPI callouts) driven deterministically by timeline seconds.',
        },
        permissions: ['project.read.metadata', 'project.command.timeline'],
      },
      bundledSkills: [
        {
          path: 'skills/data-charts-html',
          uid: 'joy-media/data-charts-html',
          skillMd: [
            '---',
            'name: data-charts-html',
            'description: "Create deterministic offline animated SVG and Canvas 2D charts, KPI counters, and callout graphics synced to timeline time in JOY Media. Use when visualizing metrics, rankings, financial curves, or comparisons without external charting CDNs."',
            '---',
            '',
            '# Data Charts HTML',
            '',
            'Use this skill to author crisp, self-contained animated charts that scrub smoothly and export cleanly.',
            '',
            '## Rules',
            '',
            '1. Render geometry with inline SVG or Canvas 2D; never fetch remote scripts, fonts, or datasets.',
            '2. Compute interpolation progress directly from `t` inside `window.film.frame(t)` using monotonic easing curves.',
            '3. Format numeric counters with tabular numerals (`font-variant-numeric: tabular-nums`) to prevent horizontal jitter.',
            '4. Expose semantic CSS selectors on titles, series bars, and callouts so non-destructive DOM overrides stay stable.',
            '5. On JOY Media v1.2.0 show one number the owner supplied. Frame 1 is that number. Never invent a metric. Stay inside this scene.',
          ].join('\n'),
        },
      ],
    },
    {
      slug: 'product-3d-reveal',
      category: 'material',
      summary:
        'Offline Three.js 3D product turntables, studio lighting sweeps, and transparent alpha reveal scenes.',
      verifiedFirstParty: true,
      manifest: {
        manifestVersion: 1,
        id: 'joy.skill.product-3d-reveal',
        name: 'Product 3D Reveal',
        version: '1.0.0',
        publisher: 'joy-media',
        joyApi: '>=1.0.0 <2.0.0',
        contributes: {
          agentSkills: [{ path: 'skills/product-3d-reveal' }],
          agentAbout:
            'Offline Three.js 3D product turntable, studio lighting, and callout reveal choreography with straight-alpha export support.',
        },
        permissions: ['project.read.metadata', 'project.command.timeline'],
      },
      bundledSkills: [
        {
          path: 'skills/product-3d-reveal',
          uid: 'joy-media/product-3d-reveal',
          skillMd: [
            '---',
            'name: product-3d-reveal',
            'description: "Choreograph offline Three.js 3D product turntables, studio rim-light sweeps, and transparent alpha reveals in JOY Media. Use when showcasing hardware, packaging, or 3D logos driven deterministically by timeline seconds."',
            '---',
            '',
            '# Product 3D Reveal',
            '',
            'Use this skill when creating deterministic 3D product shots and transparent overlay reveals.',
            '',
            '## Rules',
            '',
            '1. Import Three.js strictly from the bundled local `/__joy/libs/three` mount with zero network requests.',
            '2. Initialize `WebGLRenderer({ alpha: true, antialias: true, preserveDrawingBuffer: true })` for clean alpha compositing.',
            '3. Set camera orbit angles, light intensity, and object transforms purely as a function of `t` inside `window.film.frame(t)`.',
            '4. Dispose temporary geometries and render targets cleanly to stay within WebGL context limits.',
            '5. On JOY Media v1.2.0 the subject is in frame 1, the camera moves by about 1.5 seconds, and one light changes per beat. Keep the subject in the middle band of a 9:16 frame. Stay inside this scene. Do not use Remotion, Gbrain, or Agent Desktop.',
          ].join('\n'),
        },
      ],
    },
  ]);

/** Alias for the reviewed first-party skill-bundled plugin catalog. */
export const REVIEWED_SKILL_PLUGIN_CATALOG = FIRST_PARTY_SKILL_PLUGIN_CATALOG;
