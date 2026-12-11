/** Browser-safe versioned plugin dependency graph and safe-disable resolver (OF-113). */

import { JOY_ENGINE_VERSION, PLUGIN_API_VERSION } from './api.js';
import {
  checkEngineCompatibility,
  checkPluginCompatibility,
  checkSemverRange,
} from './compatibility.js';
import type { PluginManifestV1 } from './manifest.js';

export interface PluginDependencyIssue {
  readonly code:
    | 'plugin/api-incompatible'
    | 'plugin/engine-incompatible'
    | 'plugin/dependency-missing'
    | 'plugin/dependency-incompatible'
    | 'plugin/dependency-disabled'
    | 'plugin/dependency-cycle';
  readonly message: string;
  readonly dependencyId?: string;
}

export interface PluginDependencyHealth {
  readonly pluginId: string;
  readonly version: string;
  readonly eligible: boolean;
  readonly safeDisabled: boolean;
  readonly issues: readonly PluginDependencyIssue[];
  readonly warnings: readonly string[];
  readonly safeDisableReason?: string;
}

export interface PluginDependencyGraphResolution {
  readonly allHealthy: boolean;
  readonly activationOrder: readonly string[];
  readonly statuses: Readonly<Record<string, PluginDependencyHealth>>;
}

export interface ResolvePluginDependenciesOptions {
  readonly hostApiVersion?: string;
  readonly hostEngineVersion?: string;
  readonly disabledIds?: ReadonlySet<string>;
}

/**
 * Resolves engine compatibility, typed semver dependencies, cycles, and transitive
 * safe-disable explanations across a set of plugin manifests.
 */
export function resolvePluginDependencyGraph(
  manifests: readonly PluginManifestV1[],
  options: ResolvePluginDependenciesOptions = {},
): PluginDependencyGraphResolution {
  const hostApiVersion = options.hostApiVersion ?? PLUGIN_API_VERSION;
  const hostEngineVersion = options.hostEngineVersion ?? JOY_ENGINE_VERSION;
  const disabledIds = options.disabledIds ?? new Set<string>();

  const byId = new Map<string, PluginManifestV1>();
  for (const manifest of manifests) {
    byId.set(manifest.id, manifest);
  }

  const issueMap = new Map<string, PluginDependencyIssue[]>();
  const warningMap = new Map<string, string[]>();
  const visitState = new Map<string, 'visiting' | 'visited'>();
  const activationOrder: string[] = [];

  for (const manifest of manifests) {
    issueMap.set(manifest.id, []);
    warningMap.set(manifest.id, []);

    const apiCheck = checkPluginCompatibility(
      { pluginId: manifest.id, joyApi: manifest.joyApi },
      hostApiVersion,
    );
    if (!apiCheck.compatible) {
      issueMap.get(manifest.id)!.push({
        code: 'plugin/api-incompatible',
        message: apiCheck.reason ?? `JOY API ${hostApiVersion} does not satisfy ${manifest.joyApi}`,
      });
    }

    if (manifest.joyEngineRange !== undefined) {
      const engineCheck = checkEngineCompatibility(
        { pluginId: manifest.id, joyEngineRange: manifest.joyEngineRange },
        hostEngineVersion,
      );
      if (!engineCheck.compatible) {
        issueMap.get(manifest.id)!.push({
          code: 'plugin/engine-incompatible',
          message:
            engineCheck.reason ??
            `JOY engine ${hostEngineVersion} does not satisfy ${manifest.joyEngineRange}`,
        });
      }
    }
  }

  const visit = (pluginId: string, stack: string[]): void => {
    const state = visitState.get(pluginId);
    if (state === 'visited') return;
    if (state === 'visiting') {
      const cycleStart = stack.indexOf(pluginId);
      const cyclePath = [...stack.slice(cycleStart >= 0 ? cycleStart : 0), pluginId];
      for (const memberId of cyclePath) {
        const list = issueMap.get(memberId);
        if (list !== undefined && !list.some((item) => item.code === 'plugin/dependency-cycle')) {
          list.push({
            code: 'plugin/dependency-cycle',
            message: `Dependency cycle detected: ${cyclePath.join(' -> ')}`,
            dependencyId: pluginId,
          });
        }
      }
      return;
    }

    visitState.set(pluginId, 'visiting');
    const manifest = byId.get(pluginId);
    if (manifest !== undefined) {
      for (const dep of manifest.dependencies ?? []) {
        const target = byId.get(dep.id);
        if (target === undefined) {
          if (dep.optional === true) {
            warningMap
              .get(pluginId)!
              .push(`Optional dependency "${dep.id}" (${dep.versionRange}) is not installed.`);
          } else {
            issueMap.get(pluginId)!.push({
              code: 'plugin/dependency-missing',
              message: `Required dependency "${dep.id}" (${dep.versionRange}) is missing.`,
              dependencyId: dep.id,
            });
          }
          continue;
        }

        const versionCheck = checkSemverRange(
          target.version,
          dep.versionRange,
          `dependency "${dep.id}"`,
        );
        if (!versionCheck.compatible) {
          if (dep.optional === true) {
            warningMap
              .get(pluginId)!
              .push(
                `Optional dependency "${dep.id}" v${target.version} does not match ${dep.versionRange}.`,
              );
          } else {
            issueMap.get(pluginId)!.push({
              code: 'plugin/dependency-incompatible',
              message:
                versionCheck.reason ??
                `Dependency "${dep.id}" v${target.version} does not satisfy ${dep.versionRange}.`,
              dependencyId: dep.id,
            });
          }
          continue;
        }

        if (disabledIds.has(dep.id)) {
          if (dep.optional === true) {
            warningMap
              .get(pluginId)!
              .push(`Optional dependency "${dep.id}" is currently disabled.`);
          } else {
            issueMap.get(pluginId)!.push({
              code: 'plugin/dependency-disabled',
              message: `Required dependency "${dep.id}" is disabled or in safe mode.`,
              dependencyId: dep.id,
            });
          }
          continue;
        }

        visit(dep.id, [...stack, pluginId]);

        const depIssues = issueMap.get(dep.id) ?? [];
        if (depIssues.length > 0 && dep.optional !== true) {
          issueMap.get(pluginId)!.push({
            code: 'plugin/dependency-disabled',
            message: `Required dependency "${dep.id}" was safely disabled (${depIssues[0]!.message}).`,
            dependencyId: dep.id,
          });
        }
      }
    }

    visitState.set(pluginId, 'visited');
    if ((issueMap.get(pluginId) ?? []).length === 0 && !disabledIds.has(pluginId)) {
      activationOrder.push(pluginId);
    }
  };

  for (const manifest of manifests) {
    visit(manifest.id, []);
  }

  const statuses: Record<string, PluginDependencyHealth> = {};
  let allHealthy = true;
  for (const manifest of manifests) {
    const issues = issueMap.get(manifest.id) ?? [];
    const warnings = warningMap.get(manifest.id) ?? [];
    const safeDisabled = issues.length > 0;
    if (safeDisabled) allHealthy = false;
    statuses[manifest.id] = {
      pluginId: manifest.id,
      version: manifest.version,
      eligible: !safeDisabled && !disabledIds.has(manifest.id),
      safeDisabled,
      issues,
      warnings,
      ...(safeDisabled
        ? {
            safeDisableReason: `Plugin "${manifest.name}" (${manifest.id}@${manifest.version}) safely disabled without interrupting JOY Media: ${issues.map((entry) => entry.message).join(' ')}`,
          }
        : {}),
    };
  }

  return { allHealthy, activationOrder, statuses };
}
