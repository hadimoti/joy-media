import { JOY_ENGINE_VERSION, PLUGIN_API_VERSION } from './api.js';

export interface PluginCompatibilityTarget {
  readonly pluginId: string;
  /** Supported v1 range, e.g. `>=1.0.0 <2.0.0`. */
  readonly joyApi: string;
}

export interface PluginEngineCompatibilityTarget {
  readonly pluginId: string;
  /** Supported JOY Media host engine range, e.g. `>=1.1.4 <2.0.0`. */
  readonly joyEngineRange: string;
}

export interface CompatibilityResult {
  readonly compatible: boolean;
  readonly hostVersion: string;
  readonly pluginRange: string;
  readonly reason?: string;
}

export interface EngineCompatibilityResult {
  readonly compatible: boolean;
  readonly hostEngineVersion: string;
  readonly pluginRange: string;
  readonly reason?: string;
}

interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/**
 * Evaluates the deliberately small, documented range grammar used by v1
 * manifests: exact versions and space-separated >= / > / <= / < / = comparators.
 */
export function checkSemverRange(
  version: string,
  range: string,
  subjectLabel = 'host API',
): { readonly compatible: boolean; readonly reason?: string } {
  const actual = parseVersion(version);
  if (actual === undefined) {
    return { compatible: false, reason: `${subjectLabel} version is invalid` };
  }
  const comparators = range.trim().split(/\s+/).filter(Boolean);
  if (comparators.length === 0) {
    return { compatible: false, reason: `${subjectLabel} range is empty` };
  }
  for (const comparator of comparators) {
    const parsed = parseComparator(comparator);
    if (parsed === undefined) {
      return {
        compatible: false,
        reason: `unsupported ${subjectLabel} comparator "${comparator}"`,
      };
    }
    if (!satisfies(actual, parsed)) {
      return {
        compatible: false,
        reason: `${subjectLabel} ${version} does not satisfy ${comparator}`,
      };
    }
  }
  return { compatible: true };
}

/**
 * Evaluates the deliberately small, documented range grammar used by v1
 * manifests: exact versions and space-separated >= / > / <= / < comparators.
 */
export function checkPluginCompatibility(
  target: PluginCompatibilityTarget,
  hostVersion: string = PLUGIN_API_VERSION,
): CompatibilityResult {
  const checked = checkSemverRange(hostVersion, target.joyApi, 'JOY API');
  if (!checked.compatible) {
    return incompatible(hostVersion, target.joyApi, checked.reason ?? 'host API is incompatible');
  }
  return { compatible: true, hostVersion, pluginRange: target.joyApi };
}

/** Checks a plugin's declared `joyEngineRange` against the running JOY Media engine version. */
export function checkEngineCompatibility(
  target: PluginEngineCompatibilityTarget,
  hostEngineVersion: string = JOY_ENGINE_VERSION,
): EngineCompatibilityResult {
  const checked = checkSemverRange(hostEngineVersion, target.joyEngineRange, 'JOY engine');
  if (!checked.compatible) {
    return {
      compatible: false,
      hostEngineVersion,
      pluginRange: target.joyEngineRange,
      reason: checked.reason ?? 'JOY engine version is incompatible',
    };
  }
  return { compatible: true, hostEngineVersion, pluginRange: target.joyEngineRange };
}

export function isValidSemverRange(range: string): boolean {
  const comparators = range.trim().split(/\s+/).filter(Boolean);
  return comparators.length > 0 && comparators.every((item) => parseComparator(item) !== undefined);
}

function incompatible(
  hostVersion: string,
  pluginRange: string,
  reason: string,
): CompatibilityResult {
  return { compatible: false, hostVersion, pluginRange, reason };
}

function parseVersion(value: string): Semver | undefined {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value);
  if (match === null) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function parseComparator(
  value: string,
): { readonly operator: string; readonly version: Semver } | undefined {
  const match = /^(>=|>|<=|<|=)?(.+)$/.exec(value);
  if (match === null) return undefined;
  const version = parseVersion(match[2]!);
  if (version === undefined) return undefined;
  return { operator: match[1] ?? '=', version };
}

function satisfies(
  actual: Semver,
  comparator: { readonly operator: string; readonly version: Semver },
): boolean {
  const compared = compare(actual, comparator.version);
  switch (comparator.operator) {
    case '>':
      return compared > 0;
    case '>=':
      return compared >= 0;
    case '<':
      return compared < 0;
    case '<=':
      return compared <= 0;
    case '=':
      return compared === 0;
    default:
      return false;
  }
}

function compare(left: Semver, right: Semver): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}
