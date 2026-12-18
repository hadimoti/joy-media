/**
 * Schema v3 — the v2 creative document plus durable Living Look instances.
 *
 * v3 is additive in the same way v2 was. Every v2 field keeps its meaning, and
 * the one new container (`lookInstances`) is optional. A v2 document is a valid
 * v3 document with no Looks applied, which is what lets L1 land the schema
 * without touching an editing surface: nothing reads `lookInstances` until the
 * L2 Look compiler and panel do.
 *
 * Instances are stored, never the definitions — those are code in
 * `@joy-media/motion-core`. Each instance pins the exact `definitionVersion` it
 * compiled against, so upgrading a pack is always an explicit action.
 */

import type { ProjectDiagnostic } from './model.js';
import type { AgentHtmlSceneRecordV1, JoyProjectV1 } from './v1.js';
import type { JoyProjectV2 } from './v2.js';
import { validateJoyProjectV2 } from './v2.js';
import { validateLookInstances, type LookInstancesV3 } from './living-look.js';

export const LATEST_PROJECT_SCHEMA_VERSION = 3;

export interface JoyProjectV3 extends Omit<JoyProjectV2, 'schemaVersion'> {
  readonly schemaVersion: 3;
  /**
   * Applied Look instances, keyed by instance id. Absent means the project has
   * never applied a Look — distinct from an empty map, which a project that
   * applied and then detached every Look would have.
   */
  readonly lookInstances?: LookInstancesV3;
  /**
   * Agent-authored freeform HTML scenes (`openfilm-0.1`), keyed by scene id.
   * Optional and additive on schema v3 for seamless backward compatibility.
   */
  readonly agentHtmlScenes?: Readonly<Record<string, AgentHtmlSceneRecordV1>> | undefined;
}

export type AnyJoyProjectV3 = JoyProjectV1 | JoyProjectV2 | JoyProjectV3;

export function isJoyProjectV3(project: {
  readonly schemaVersion: number;
}): project is JoyProjectV3 {
  return project.schemaVersion === 3;
}

export function validateJoyProjectV3(value: unknown): ProjectDiagnostic[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return [
      { code: 'PROJECT_SCHEMA_V3_NOT_OBJECT', message: 'project must be an object', path: '' },
    ];
  }
  const candidate = value as Record<string, unknown>;
  const diagnostics: ProjectDiagnostic[] = [];

  if (candidate.schemaVersion !== 3) {
    diagnostics.push({
      code: 'PROJECT_SCHEMA_V3_VERSION',
      message: 'schemaVersion must be 3',
      path: 'schemaVersion',
    });
  }

  // The v2 body (which itself delegates the v1 body) is validated by the v2
  // validator rather than a reimplementation, so the layers can never disagree
  // about what a composition, artifact, or workflow is. Its version check is
  // the one rule that does not apply here.
  diagnostics.push(
    ...validateJoyProjectV2({ ...candidate, schemaVersion: 2 }).filter(
      (entry) => entry.code !== 'PROJECT_SCHEMA_V2_VERSION',
    ),
  );

  diagnostics.push(...validateLookInstances(candidate.lookInstances));
  diagnostics.push(...validateAgentHtmlScenes(candidate.agentHtmlScenes));

  return diagnostics;
}

function isSafeRelativeScenePath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    return false;
  }
  if (value.startsWith('/')) return false;
  return value
    .split('/')
    .every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

export function validateAgentHtmlScenes(value: unknown): ProjectDiagnostic[] {
  if (value === undefined) return [];
  const code = 'PROJECT_SCHEMA_V3_AGENT_HTML_SCENE';
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return [
      {
        code,
        message: 'agentHtmlScenes must be an object keyed by scene id',
        path: 'agentHtmlScenes',
      },
    ];
  }
  const diagnostics: ProjectDiagnostic[] = [];
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const path = `agentHtmlScenes.${key}`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      diagnostics.push({ code, message: 'agent HTML scene record must be an object', path });
      continue;
    }
    const scene = raw as Record<string, unknown>;
    if (typeof scene.id !== 'string' || scene.id.length === 0 || scene.id !== key) {
      diagnostics.push({
        code,
        message: 'agent HTML scene id must be a non-empty string matching its key',
        path: `${path}.id`,
      });
    }
    if (typeof scene.title !== 'string' || scene.title.length === 0) {
      diagnostics.push({
        code,
        message: 'agent HTML scene title must be a non-empty string',
        path: `${path}.title`,
      });
    }
    if (scene.runtime !== 'openfilm-0.1') {
      diagnostics.push({
        code,
        message: 'agent HTML scene runtime must be "openfilm-0.1"',
        path: `${path}.runtime`,
      });
    }
    if (!isSafeRelativeScenePath(scene.entryPath)) {
      diagnostics.push({
        code,
        message: 'agent HTML scene entryPath must be a safe relative path',
        path: `${path}.entryPath`,
      });
    }
    if (scene.inlineFiles !== undefined) {
      if (
        scene.inlineFiles === null ||
        typeof scene.inlineFiles !== 'object' ||
        Array.isArray(scene.inlineFiles)
      ) {
        diagnostics.push({
          code,
          message: 'inlineFiles must be an object mapping relative paths to strings',
          path: `${path}.inlineFiles`,
        });
      } else {
        for (const [filePath, fileContents] of Object.entries(
          scene.inlineFiles as Record<string, unknown>,
        )) {
          if (!isSafeRelativeScenePath(filePath) || typeof fileContents !== 'string') {
            diagnostics.push({
              code,
              message: 'inlineFiles entries must have safe relative path keys and string values',
              path: `${path}.inlineFiles.${filePath}`,
            });
          }
        }
      }
    }
    if (typeof scene.width !== 'number' || !Number.isSafeInteger(scene.width) || scene.width <= 0) {
      diagnostics.push({
        code,
        message: 'agent HTML scene width must be a positive integer',
        path: `${path}.width`,
      });
    }
    if (
      typeof scene.height !== 'number' ||
      !Number.isSafeInteger(scene.height) ||
      scene.height <= 0
    ) {
      diagnostics.push({
        code,
        message: 'agent HTML scene height must be a positive integer',
        path: `${path}.height`,
      });
    }
    if (typeof scene.fps !== 'number' || !Number.isFinite(scene.fps) || scene.fps <= 0) {
      diagnostics.push({
        code,
        message: 'agent HTML scene fps must be a finite positive number',
        path: `${path}.fps`,
      });
    }
    if (
      typeof scene.durationUs !== 'number' ||
      !Number.isSafeInteger(scene.durationUs) ||
      scene.durationUs <= 0
    ) {
      diagnostics.push({
        code,
        message: 'agent HTML scene durationUs must be a positive integer',
        path: `${path}.durationUs`,
      });
    }
    if (typeof scene.transparentBackground !== 'boolean') {
      diagnostics.push({
        code,
        message: 'agent HTML scene transparentBackground must be a boolean',
        path: `${path}.transparentBackground`,
      });
    }
    if (
      typeof scene.contentRevision !== 'number' ||
      !Number.isSafeInteger(scene.contentRevision) ||
      scene.contentRevision < 0
    ) {
      diagnostics.push({
        code,
        message: 'agent HTML scene contentRevision must be a non-negative integer',
        path: `${path}.contentRevision`,
      });
    }
    if (typeof scene.updatedAtIso !== 'string' || scene.updatedAtIso.length === 0) {
      diagnostics.push({
        code,
        message: 'agent HTML scene updatedAtIso must be a non-empty string',
        path: `${path}.updatedAtIso`,
      });
    }
  }
  return diagnostics;
}
