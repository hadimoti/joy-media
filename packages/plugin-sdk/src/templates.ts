/** Private/team template catalog and Node personal library pack I/O (§25.2–§25.7, EXT-01-T2). */

import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  assertPersonalLibraryPath,
  exportPersonalLibraryPackData,
  importPersonalLibraryPackData,
  PERSONAL_LIBRARY_CATEGORIES,
  type ImportedPersonalLibraryPackV1,
  type PersonalLibraryAssetMetadata,
  type PersonalLibraryAssetV1,
} from './personal-library.js';
import { isWithinCanonicalRoot, resolveConfinedPluginPath } from './sandbox-node.js';

export * from './personal-library.js';

export type TemplateVariableValue = string | number | boolean;
export type TemplateSlotMedia = 'image' | 'video' | 'audio';
export type TemplateFitPolicy = 'cover' | 'contain' | 'stretch' | 'author-defined';
export type TemplateDurationRule =
  'fixed' | 'stretch-keyframes' | 'loop-region' | 'repeat-items' | 'reflow' | 'named-variant';
export type TemplateCatalogScope = 'first-party-private' | 'team-private';

export interface TeamTemplateVariable {
  readonly type: 'string' | 'number' | 'boolean' | 'color';
  readonly default: TemplateVariableValue;
  readonly required?: boolean;
}

export interface TeamTemplateSlot {
  readonly id: string;
  readonly label: string;
  readonly accepts: readonly TemplateSlotMedia[];
  readonly required: boolean;
  readonly fitPolicy: TemplateFitPolicy;
  readonly durationHintUs?: number;
}

export interface TeamTemplateV1 {
  readonly formatVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly scope: TemplateCatalogScope;
  readonly joyApi: string;
  readonly variables: Readonly<Record<string, TeamTemplateVariable>>;
  readonly slots: readonly TeamTemplateSlot[];
  readonly dependencies: {
    readonly plugins: readonly string[];
    readonly fonts: readonly string[];
    readonly providers: readonly string[];
  };
  readonly protectedRegions: readonly {
    readonly id: string;
    readonly startUs: number;
    readonly endUs: number;
  }[];
  readonly durationRule: TemplateDurationRule;
  readonly targetProfiles: readonly {
    readonly width: number;
    readonly height: number;
    readonly durationUs: number;
  }[];
  readonly license: { readonly commercialUse: boolean; readonly attribution?: string };
  readonly fallback: 'editable' | 'read-only';
}

export interface TemplateQualityIssue {
  readonly code: string;
  readonly message: string;
  readonly path: string;
}

function sha256NodeBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha256NodeUtf8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Export deterministic, offline JSON pack data; callers choose the local destination. */
export function exportPersonalLibraryPack(
  assets: readonly PersonalLibraryAssetV1[],
): string {
  return exportPersonalLibraryPackData(assets, sha256NodeBytes, sha256NodeUtf8);
}

/** Import and verify offline pack data before returning any assets to a caller. */
export function importPersonalLibraryPack(serialized: string): ImportedPersonalLibraryPackV1 {
  return importPersonalLibraryPackData(serialized, sha256NodeBytes, sha256NodeUtf8);
}

function lstatLibraryPath(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Materializes a verified offline personal library pack into `destRoot`,
 * validating provenance BEFORE any write and refusing symlink/traversal escapes.
 */
export function materializePersonalLibraryPack(
  serialized: string,
  destRoot: string,
): { readonly provenanceSha256: string; readonly writtenPaths: readonly string[] } {
  const imported = importPersonalLibraryPack(serialized);
  const canonicalRoot = realpathSync(destRoot);
  const writtenPaths: string[] = [];
  const noFollow = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
  for (const asset of imported.assets) {
    assertPersonalLibraryPath(asset.path);
    const { resolvedPath, segments } = resolveConfinedPluginPath(
      canonicalRoot,
      asset.path,
      'personal-library',
      { allowNonExistentLeaf: true },
    );
    let cur = canonicalRoot;
    for (let i = 0; i < segments.length - 1; i++) {
      cur = join(cur, segments[i]!);
      let lst = lstatLibraryPath(cur);
      if (lst === undefined) {
        try {
          mkdirSync(cur);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
        }
        lst = lstatLibraryPath(cur);
      }
      if (lst === undefined || lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new RangeError(`symlink or non-directory refused while extracting "${asset.path}"`);
      }
      if (!isWithinCanonicalRoot(canonicalRoot, realpathSync(cur))) {
        throw new RangeError(`directory escapes personal library root "${asset.path}"`);
      }
    }
    const leafStat = lstatLibraryPath(resolvedPath);
    if (leafStat !== undefined) {
      if (leafStat.isSymbolicLink()) {
        throw new RangeError(`symlink target refused while extracting "${asset.path}"`);
      }
      if (!leafStat.isFile()) {
        throw new RangeError(`non-file target refused while extracting "${asset.path}"`);
      }
    }
    const parentReal = realpathSync(dirname(resolvedPath));
    const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
    const normParent = process.platform === 'win32' ? parentReal.toLowerCase() : parentReal;
    if (normParent !== normRoot && !isWithinCanonicalRoot(canonicalRoot, parentReal)) {
      throw new RangeError(`parent directory escapes personal library root "${asset.path}"`);
    }
    const fd = openSync(
      resolvedPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | noFollow,
      0o644,
    );
    try {
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile()) {
        throw new RangeError(`non-file descriptor refused while extracting "${asset.path}"`);
      }
      writeFileSync(fd, asset.bytes);
    } finally {
      closeSync(fd);
    }
    writtenPaths.push(asset.path);
  }
  return { provenanceSha256: imported.provenanceSha256, writtenPaths };
}

/**
 * Exports local personal library files from `sourceRoot` (category subdirs),
 * refusing symlinks, junctions, and paths escaping `sourceRoot`.
 */
export function exportPersonalLibraryDirectory(
  sourceRoot: string,
  metadataByPath: Readonly<Record<string, PersonalLibraryAssetMetadata>> = {},
): string {
  const canonicalRoot = realpathSync(sourceRoot);
  const assets: PersonalLibraryAssetV1[] = [];

  const walk = (dirAbs: string, relPrefix: string): void => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const childAbs = join(dirAbs, entry.name);
      const childRel = `${relPrefix}/${entry.name}`;
      const lst = lstatSync(childAbs);
      if (lst.isSymbolicLink()) {
        throw new RangeError(`symlink "${childRel}" is forbidden in personal library pack`);
      }
      const realChild = realpathSync(childAbs);
      if (!isWithinCanonicalRoot(canonicalRoot, realChild)) {
        throw new RangeError(`path "${childRel}" escapes personal library root`);
      }
      if (lst.isDirectory()) {
        walk(childAbs, childRel);
      } else if (lst.isFile()) {
        assertPersonalLibraryPath(childRel);
        const metadata = metadataByPath[childRel];
        assets.push({
          path: childRel,
          bytes: new Uint8Array(readFileSync(realChild)),
          ...(metadata === undefined ? {} : { metadata }),
        });
      }
    }
  };

  for (const category of PERSONAL_LIBRARY_CATEGORIES) {
    const categoryDir = join(canonicalRoot, category);
    const lst = lstatLibraryPath(categoryDir);
    if (lst === undefined) continue;
    if (lst.isSymbolicLink()) {
      throw new RangeError(`symlink category "${category}" is forbidden in personal library pack`);
    }
    const realCat = realpathSync(categoryDir);
    if (!isWithinCanonicalRoot(canonicalRoot, realCat)) {
      throw new RangeError(`category "${category}" escapes personal library root`);
    }
    if (lst.isDirectory()) {
      walk(realCat, category);
    }
  }

  return exportPersonalLibraryPack(assets);
}

/** Catalog accepts only private first-party/team packages; no public marketplace mode in P08. */
export class TeamTemplateCatalog {
  readonly #templates = new Map<string, TeamTemplateV1>();

  publish(template: TeamTemplateV1): readonly TemplateQualityIssue[] {
    const issues = validateTeamTemplate(template);
    if (issues.length === 0) this.#templates.set(template.id, template);
    return issues;
  }

  list(scope?: TemplateCatalogScope): readonly TeamTemplateV1[] {
    return [...this.#templates.values()].filter(
      (template) => scope === undefined || template.scope === scope,
    );
  }

  resolve(id: string): TeamTemplateV1 | undefined {
    return this.#templates.get(id);
  }
}

/** Ensures a template is safe/complete before it appears in a private catalog. */
export function validateTeamTemplate(value: unknown): readonly TemplateQualityIssue[] {
  const issues: TemplateQualityIssue[] = [];
  if (!isRecord(value))
    return [{ code: 'template/not-object', message: 'template must be an object', path: '$' }];
  if (value.formatVersion !== 1)
    issues.push(issue('template/version', 'formatVersion must be 1', 'formatVersion'));
  for (const key of ['id', 'name', 'version', 'joyApi'] as const)
    if (typeof value[key] !== 'string' || value[key].length === 0)
      issues.push(issue('template/field', `${key} must be non-empty`, key));
  if (value.scope !== 'first-party-private' && value.scope !== 'team-private')
    issues.push(issue('template/scope', 'scope must remain private in P08', 'scope'));
  if (!isRecord(value.variables))
    issues.push(issue('template/variables', 'variables must be an object', 'variables'));
  else
    for (const [key, variable] of Object.entries(value.variables)) {
      if (
        !isRecord(variable) ||
        !['string', 'number', 'boolean', 'color'].includes(String(variable.type)) ||
        !('default' in variable)
      )
        issues.push(
          issue(
            'template/variable',
            'variable needs supported type and default',
            `variables.${key}`,
          ),
        );
    }
  if (!Array.isArray(value.slots))
    issues.push(issue('template/slots', 'slots must be an array', 'slots'));
  else {
    const ids = new Set<string>();
    for (const [index, slot] of value.slots.entries()) {
      if (
        !isRecord(slot) ||
        typeof slot.id !== 'string' ||
        ids.has(slot.id) ||
        !Array.isArray(slot.accepts) ||
        slot.accepts.length === 0 ||
        !['cover', 'contain', 'stretch', 'author-defined'].includes(String(slot.fitPolicy))
      )
        issues.push(
          issue(
            'template/slot',
            'slot must have unique id, media accepts, and fit policy',
            `slots.${index}`,
          ),
        );
      else ids.add(slot.id);
    }
  }
  if (!isRecord(value.dependencies))
    issues.push(issue('template/dependencies', 'dependencies must be declared', 'dependencies'));
  if (!Array.isArray(value.protectedRegions))
    issues.push(
      issue('template/protected-regions', 'protected regions must be an array', 'protectedRegions'),
    );
  if (
    ![
      'fixed',
      'stretch-keyframes',
      'loop-region',
      'repeat-items',
      'reflow',
      'named-variant',
    ].includes(String(value.durationRule))
  )
    issues.push(issue('template/duration-rule', 'duration rule is invalid', 'durationRule'));
  if (!Array.isArray(value.targetProfiles) || value.targetProfiles.length === 0)
    issues.push(
      issue('template/profiles', 'at least one target profile is required', 'targetProfiles'),
    );
  if (!isRecord(value.license) || typeof value.license.commercialUse !== 'boolean')
    issues.push(issue('template/license', 'license/commercialUse is required', 'license'));
  if (value.fallback !== 'editable' && value.fallback !== 'read-only')
    issues.push(issue('template/fallback', 'fallback must be declared', 'fallback'));
  return issues;
}

function issue(code: string, message: string, path: string): TemplateQualityIssue {
  return { code, message, path };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
