import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SHIPPED_SKILLS = [
  'joy-media-desktop',
  'joy-media-cli',
  'joy-film-craft',
  'joy-media-assets',
] as const;
export type ShippedSkillName = (typeof SHIPPED_SKILLS)[number];

export interface CliBundledSkillDocument {
  readonly path: string;
  readonly uid?: string | undefined;
  readonly skillMd: string;
  readonly requires?: readonly string[] | undefined;
}

export interface CliSkillPluginInput {
  readonly id: string;
  readonly enabled: boolean;
  readonly publisher?: string | undefined;
  readonly source?: 'project' | 'mine' | 'official' | undefined;
  readonly contributes?:
    | {
        readonly agentSkills?:
          | readonly {
              readonly path: string;
              readonly requires?: readonly string[] | undefined;
            }[]
          | undefined;
        readonly agentAbout?: string | undefined;
      }
    | undefined;
  readonly bundledSkills?:
    readonly CliBundledSkillDocument[] | Readonly<Record<string, string>> | undefined;
}

export interface CliEnabledPluginSkillEntry {
  readonly uid: string;
  readonly as: string;
  readonly pluginId: string;
  readonly name: string;
  readonly path: string;
  readonly description: string;
  readonly after: readonly string[];
  readonly body: string;
  readonly source: 'project' | 'mine' | 'official';
}

export interface CliEnabledPluginSkillCatalogue {
  readonly safeMode: boolean;
  readonly skills: readonly CliEnabledPluginSkillEntry[];
  readonly catalogueLines: readonly string[];
  readonly agentAboutLines: readonly string[];
  readonly promptSection: string;
}

export interface SkillsCommandOptions {
  readonly local?: boolean | undefined;
  readonly dir?: string | undefined;
  readonly skill?: string | undefined;
  readonly json?: boolean | undefined;
  /** Enabled plugin IDs or reviewed catalog slugs (defaults to JOY_ENABLED_PLUGINS env). */
  readonly enabledPluginIds?: readonly string[] | undefined;
  /** Safe Mode flag (defaults to JOY_PLUGIN_SAFE_MODE env); emits ZERO plugin skills and ZERO agentAbout lines when true. */
  readonly safeMode?: boolean | undefined;
  /** Optional explicit plugin records to evaluate instead of the default reviewed first-party catalog. */
  readonly plugins?: readonly CliSkillPluginInput[] | undefined;
}

export interface InstalledSkillFileReceipt {
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface InstalledSkillReceipt {
  readonly skill: ShippedSkillName;
  readonly destinationDir: string;
  readonly files: readonly InstalledSkillFileReceipt[];
}

export class SkillInstallerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode: 1 | 2 = 2,
  ) {
    super(message);
    this.name = 'SkillInstallerError';
  }
}

const SAFE_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const URL_SCHEME_RE = /(?:https?|wss?|ftp|file):\/\/|^(?:data|javascript):/iu;

function normalizeForCompare(target: string): string {
  const normalized = resolve(target);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function assertSafePathSyntax(rawPath: string, label: string): void {
  if (rawPath.trim().length === 0 || rawPath.length > 4096) {
    throw new SkillInstallerError('INVALID_WORKSPACE_DIR', `${label} must be a non-empty path.`, 2);
  }
  if (rawPath.includes('\0') || /[\r\n]/u.test(rawPath)) {
    throw new SkillInstallerError(
      'INVALID_WORKSPACE_DIR',
      `${label} contains forbidden control characters.`,
      2,
    );
  }
  if (
    rawPath.startsWith('\\\\') ||
    rawPath.startsWith('//') ||
    /^\\\\[?.][\\/]/u.test(rawPath) ||
    /^\/\/[?.]\//u.test(rawPath)
  ) {
    throw new SkillInstallerError(
      'INVALID_WORKSPACE_DIR',
      `UNC and device paths are not permitted for ${label}.`,
      2,
    );
  }
  if (/^[A-Za-z]:(?![\\/])/u.test(rawPath)) {
    throw new SkillInstallerError(
      'INVALID_WORKSPACE_DIR',
      `Drive-relative paths are not permitted for ${label}.`,
      2,
    );
  }
  if (
    URL_SCHEME_RE.test(rawPath) ||
    (/^[A-Za-z][A-Za-z0-9+.-]{1,}:/u.test(rawPath) && !/^[A-Za-z]:[\\/]/u.test(rawPath))
  ) {
    throw new SkillInstallerError(
      'LOCAL_ONLY_REQUIRED',
      `Remote or URI paths are rejected; offline local paths only.`,
      2,
    );
  }
  if (rawPath.split(/[\\/]+/u).some((segment) => segment === '..')) {
    throw new SkillInstallerError(
      'PATH_TRAVERSAL_REJECTED',
      `Path traversal ("..") is not permitted in ${label}.`,
      2,
    );
  }
}

function assertNoSymlinksAlongPath(targetPath: string): void {
  const resolved = resolve(targetPath);
  const parsed = parse(resolved);
  const tail = resolved.slice(parsed.root.length);
  const segments = tail.split(/[\\/]+/u).filter(Boolean);
  let cursor = parsed.root;
  let deepestExisting = existsSync(cursor) ? cursor : undefined;

  for (const segment of segments) {
    cursor = join(cursor, segment);
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new SkillInstallerError(
          'SYMLINK_NOT_ALLOWED',
          `Symlink or junction refused in destination path: "${cursor}".`,
          1,
        );
      }
      deepestExisting = cursor;
    } catch (error) {
      if (error instanceof SkillInstallerError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') break;
      throw new SkillInstallerError(
        'DESTINATION_IO_ERROR',
        `Cannot inspect destination path "${cursor}": ${code ?? 'IO'}.`,
        1,
      );
    }
  }

  if (deepestExisting !== undefined) {
    const real = realpathSync.native(deepestExisting);
    if (normalizeForCompare(real) !== normalizeForCompare(deepestExisting)) {
      throw new SkillInstallerError(
        'SYMLINK_NOT_ALLOWED',
        `Destination path resolves through a symlink or junction: "${deepestExisting}".`,
        1,
      );
    }
  }
}

function ensureConfinedDirectory(dirPath: string): void {
  assertNoSymlinksAlongPath(dirPath);
  if (existsSync(dirPath)) {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new SkillInstallerError(
        'SYMLINK_NOT_ALLOWED',
        `Expected real directory without symlinks at "${dirPath}".`,
        1,
      );
    }
    return;
  }
  const parent = dirname(dirPath);
  if (parent !== dirPath) ensureConfinedDirectory(parent);
  mkdirSync(dirPath);
  const created = lstatSync(dirPath);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new SkillInstallerError(
      'SYMLINK_NOT_ALLOWED',
      `Created destination directory is not a regular directory: "${dirPath}".`,
      1,
    );
  }
  const real = realpathSync.native(dirPath);
  if (normalizeForCompare(real) !== normalizeForCompare(dirPath)) {
    throw new SkillInstallerError(
      'SYMLINK_NOT_ALLOWED',
      `Destination directory resolved outside confinement root: "${dirPath}".`,
      1,
    );
  }
}

function writeAtomicConfinedFile(destPath: string, bytes: Buffer): void {
  const dir = dirname(destPath);
  ensureConfinedDirectory(dir);
  if (existsSync(destPath)) {
    const st = lstatSync(destPath);
    if (st.isSymbolicLink() || st.isDirectory() || !st.isFile()) {
      throw new SkillInstallerError(
        'SYMLINK_NOT_ALLOWED',
        `Refusing to overwrite non-regular destination entry "${destPath}".`,
        1,
      );
    }
  }

  const tempPath = join(dir, `.joy-skill-${randomBytes(8).toString('hex')}.tmp`);
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  let fd: number | undefined;
  try {
    fd = openSync(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o644,
    );
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset, bytes.length - offset);
    }
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, destPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    if (error instanceof SkillInstallerError) throw error;
    throw new SkillInstallerError(
      'SKILL_WRITE_FAILED',
      `Failed writing skill file "${destPath}": ${error instanceof Error ? error.message : String(error)}`,
      1,
    );
  }
}

export function resolveSkillsSourceDir(): string {
  const override = process.env.JOY_SKILLS_SOURCE_DIR;
  if (override !== undefined && override.trim().length > 0) {
    assertSafePathSyntax(override, 'JOY_SKILLS_SOURCE_DIR');
    const resolved = resolve(override);
    assertNoSymlinksAlongPath(resolved);
    if (!existsSync(join(resolved, 'joy-media-desktop', 'SKILL.md'))) {
      throw new SkillInstallerError(
        'SKILLS_SOURCE_NOT_FOUND',
        `Shipped skills directory "${resolved}" is missing joy-media-desktop/SKILL.md.`,
        1,
      );
    }
    return resolved;
  }

  let cursor = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    for (const rel of [
      'skills',
      join('resources', 'skills'),
      join('resources', 'joy-code-skills'),
    ]) {
      const candidate = resolve(cursor, rel);
      if (existsSync(join(candidate, 'joy-media-desktop', 'SKILL.md'))) {
        assertNoSymlinksAlongPath(candidate);
        return candidate;
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  throw new SkillInstallerError(
    'SKILLS_SOURCE_NOT_FOUND',
    'Unable to locate shipped JOY Media skills directory.',
    1,
  );
}

function resolveSelectedSkills(rawSkill: string | undefined): readonly ShippedSkillName[] {
  if (rawSkill === undefined) return SHIPPED_SKILLS;
  if (
    rawSkill.includes('\0') ||
    rawSkill.includes('/') ||
    rawSkill.includes('\\') ||
    rawSkill.includes('..') ||
    !SAFE_SKILL_SLUG_RE.test(rawSkill) ||
    !(SHIPPED_SKILLS as readonly string[]).includes(rawSkill)
  ) {
    throw new SkillInstallerError(
      'INVALID_SKILL_NAME',
      `Unknown or unsafe skill "${rawSkill}". Allowed skills: ${SHIPPED_SKILLS.join(', ')}.`,
      2,
    );
  }
  return [rawSkill as ShippedSkillName];
}

const SKILL_COMPANION_SUBDIRS = [
  ['references', '.md'],
  ['resources', '.json'],
  ['scripts', '.mjs'],
] as const;

function collectSkillMarkdownFiles(sourceRoot: string, skill: ShippedSkillName): readonly string[] {
  const skillDir = join(sourceRoot, skill);
  if (!existsSync(skillDir)) {
    throw new SkillInstallerError(
      'SKILLS_SOURCE_NOT_FOUND',
      `Missing shipped skill directory "${skill}".`,
      1,
    );
  }
  const dirStat = lstatSync(skillDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new SkillInstallerError(
      'SYMLINK_NOT_ALLOWED',
      `Shipped skill source "${skillDir}" is not a regular directory.`,
      1,
    );
  }
  const realSkillDir = realpathSync.native(skillDir);
  const collected: string[] = [];

  for (const entry of readdirSync(skillDir, { withFileTypes: true })) {
    if (!entry.name.endsWith('.md') || /\.test\./iu.test(entry.name)) continue;
    const filePath = join(skillDir, entry.name);
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new SkillInstallerError(
        'SYMLINK_NOT_ALLOWED',
        `Shipped skill file "${filePath}" must be a regular file.`,
        1,
      );
    }
    collected.push(entry.name);
  }

  for (const [subDirName, ext] of SKILL_COMPANION_SUBDIRS) {
    const subDirPath = join(skillDir, subDirName);
    if (!existsSync(subDirPath)) continue;
    const subStat = lstatSync(subDirPath);
    if (subStat.isSymbolicLink() || !subStat.isDirectory()) {
      throw new SkillInstallerError(
        'SYMLINK_NOT_ALLOWED',
        `Shipped skill subdirectory "${subDirPath}" must be a regular directory.`,
        1,
      );
    }
    const realSubDir = realpathSync.native(subDirPath);
    if (normalizeForCompare(realSubDir) !== normalizeForCompare(join(realSkillDir, subDirName))) {
      throw new SkillInstallerError(
        'SYMLINK_NOT_ALLOWED',
        `Shipped skill subdirectory "${subDirPath}" resolved outside skill root.`,
        1,
      );
    }
    for (const entry of readdirSync(subDirPath, { withFileTypes: true })) {
      const entryPath = join(subDirPath, entry.name);
      const st = lstatSync(entryPath);
      if (st.isSymbolicLink()) {
        throw new SkillInstallerError(
          'SYMLINK_NOT_ALLOWED',
          `Symlink refused inside shipped skill subdirectory "${entryPath}".`,
          1,
        );
      }
      if (!entry.name.endsWith(ext) || /\.test\./iu.test(entry.name)) continue;
      if (!st.isFile()) {
        throw new SkillInstallerError(
          'SYMLINK_NOT_ALLOWED',
          `Shipped skill file "${entryPath}" must be a regular file.`,
          1,
        );
      }
      collected.push(`${subDirName}/${entry.name}`);
    }
  }

  collected.sort();
  if (!collected.includes('SKILL.md')) {
    throw new SkillInstallerError(
      'SKILLS_SOURCE_NOT_FOUND',
      `Shipped skill "${skill}" is missing SKILL.md.`,
      1,
    );
  }
  return collected;
}

interface LoadedPluginSdkSkillHelpers {
  readonly FIRST_PARTY_SKILL_PLUGIN_CATALOG?: readonly {
    readonly slug: string;
    readonly manifest: {
      readonly id: string;
      readonly publisher: string;
      readonly contributes: {
        readonly agentSkills?: readonly {
          readonly path: string;
          readonly requires?: readonly string[];
        }[];
        readonly agentAbout?: string;
      };
    };
    readonly bundledSkills: readonly CliBundledSkillDocument[];
  }[];
  readonly buildEnabledPluginSkillCatalogue?: (
    plugins: readonly CliSkillPluginInput[],
    options?: { readonly safeMode?: boolean | undefined },
  ) => CliEnabledPluginSkillCatalogue;
}

let cachedSdkHelpersPromise: Promise<LoadedPluginSdkSkillHelpers | null> | undefined;

async function loadPluginSdkSkillHelpers(): Promise<LoadedPluginSdkSkillHelpers | null> {
  if (cachedSdkHelpersPromise !== undefined) return cachedSdkHelpersPromise;
  cachedSdkHelpersPromise = (async () => {
    let cursor = dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 7; depth += 1) {
      const candidate = resolve(cursor, 'packages', 'plugin-sdk', 'dist', 'browser.js');
      if (existsSync(candidate)) {
        try {
          const url = pathToFileURL(candidate).href;
          const mod = (await import(url)) as LoadedPluginSdkSkillHelpers;
          if (typeof mod.buildEnabledPluginSkillCatalogue === 'function') {
            return mod;
          }
        } catch {
          // Fall through to self-contained fallback when running from standalone bundle.
        }
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    return null;
  })();
  return cachedSdkHelpersPromise;
}

function fallbackParseFrontmatter(text: string): { fields: Record<string, string>; body: string } {
  const m = /^\uFEFF?---\r?\n((?:[\s\S]*?\r?\n)?)---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { fields: {}, body: text.trim() };
  const fields: Record<string, string> = {};
  for (const line of (m[1] ?? '').split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):(.*)$/.exec(line);
    if (!kv || kv[1] === undefined || kv[2] === undefined) continue;
    let value = kv[2].trim();
    if (/^"(?:[^"\\]|\\.)*"$/.test(value)) {
      try {
        const parsed: unknown = JSON.parse(value);
        value = typeof parsed === 'string' ? parsed : value.slice(1, -1);
      } catch {
        value = value.slice(1, -1);
      }
    } else if (/^'.*'$/.test(value)) {
      value = value.slice(1, -1).replace(/''/g, "'");
    }
    fields[kv[1]] = value;
  }
  return { fields, body: text.slice(m[0].length).trim() };
}

function fallbackBuildEnabledPluginSkillCatalogue(
  plugins: readonly CliSkillPluginInput[],
  options: { readonly safeMode?: boolean | undefined } = {},
): CliEnabledPluginSkillCatalogue {
  if (options.safeMode === true) {
    return {
      safeMode: true,
      skills: [],
      catalogueLines: [],
      agentAboutLines: [],
      promptSection: '',
    };
  }
  const enabledPlugins = plugins.filter((p) => p.enabled === true);
  const skills: CliEnabledPluginSkillEntry[] = [];
  const catalogueLines: string[] = [];
  const agentAboutLines: string[] = [];
  for (const plugin of enabledPlugins) {
    const about = plugin.contributes?.agentAbout?.trim();
    if (about) agentAboutLines.push(`- \`${plugin.id}\`: ${about}`);
    const owner = (plugin.publisher ?? plugin.id.split('.')[0] ?? 'local')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-');
    const docs: readonly CliBundledSkillDocument[] = Array.isArray(plugin.bundledSkills)
      ? plugin.bundledSkills
      : plugin.bundledSkills !== undefined
        ? Object.entries(plugin.bundledSkills).map(([path, skillMd]) => ({ path, skillMd }))
        : [];
    const declared = plugin.contributes?.agentSkills;
    const activeDocs: CliBundledSkillDocument[] = [];
    if (declared !== undefined) {
      for (const entry of declared) {
        const doc = docs.find((d) => d.path === entry.path);
        if (doc === undefined) continue;
        const mergedRequires = entry.requires ?? doc.requires;
        activeDocs.push({
          ...doc,
          ...(mergedRequires === undefined ? {} : { requires: mergedRequires }),
        });
      }
    } else {
      activeDocs.push(...docs);
    }
    for (const doc of activeDocs) {
      const parsed = fallbackParseFrontmatter(doc.skillMd);
      const name = (parsed.fields.name ?? doc.path.split('/').at(-1) ?? 'skill')
        .trim()
        .toLowerCase();
      const uid = doc.uid ?? `${owner}/${name}`;
      const description = (parsed.fields.description ?? '').replace(/\s+/g, ' ').trim();
      const after = doc.requires ?? [];
      const afterClause =
        after.length > 0 ? ` (after ${after.map((n) => `\`${n}\``).join(', ')})` : '';
      catalogueLines.push(`- \`${uid}\`${afterClause}${description ? `: ${description}` : ''}`);
      skills.push({
        uid,
        as: uid.replace('/', '-').slice(0, 64),
        pluginId: plugin.id,
        name,
        path: doc.path,
        description,
        after,
        body: parsed.body,
        source: plugin.source ?? 'official',
      });
    }
  }
  const promptParts: string[] = [];
  if (catalogueLines.length > 0) {
    promptParts.push('Skills (`joy-media skills list` prints enabled skills):', ...catalogueLines);
  }
  if (agentAboutLines.length > 0) {
    promptParts.push('Enabled plugin notes:', ...agentAboutLines);
  }
  return {
    safeMode: false,
    skills,
    catalogueLines,
    agentAboutLines,
    promptSection: promptParts.length > 0 ? `${promptParts.join('\n')}\n` : '',
  };
}

function parseEnabledPluginIds(options: SkillsCommandOptions): ReadonlySet<string> {
  if (options.enabledPluginIds !== undefined) {
    return new Set(options.enabledPluginIds.map((id) => id.trim()).filter(Boolean));
  }
  const raw = process.env.JOY_ENABLED_PLUGINS;
  if (!raw || raw.trim().length === 0) return new Set();
  return new Set(
    raw
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

function resolveSafeMode(options: SkillsCommandOptions): boolean {
  if (options.safeMode !== undefined) return options.safeMode;
  const raw = process.env.JOY_PLUGIN_SAFE_MODE?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

/**
 * Resolves the active plugin skill catalogue for CLI commands using `@joy-media/plugin-sdk`'s
 * `buildEnabledPluginSkillCatalogue` (strictly hiding disabled plugins and emitting zero skills
 * or `agentAbout` lines in Safe Mode).
 */
export async function resolveEnabledPluginSkillCatalogue(
  options: SkillsCommandOptions = {},
): Promise<CliEnabledPluginSkillCatalogue> {
  const safeMode = resolveSafeMode(options);
  const helpers = await loadPluginSdkSkillHelpers();
  const buildCatalogue =
    helpers?.buildEnabledPluginSkillCatalogue ?? fallbackBuildEnabledPluginSkillCatalogue;

  if (options.plugins !== undefined) {
    return buildCatalogue(options.plugins, { safeMode });
  }

  const enabledIds = parseEnabledPluginIds(options);
  const firstPartyCatalog = helpers?.FIRST_PARTY_SKILL_PLUGIN_CATALOG ?? [];
  const defaultPlugins: CliSkillPluginInput[] = firstPartyCatalog.map((entry) => ({
    id: entry.manifest.id,
    publisher: entry.manifest.publisher,
    enabled: enabledIds.has(entry.manifest.id) || enabledIds.has(entry.slug),
    source: 'official',
    contributes: entry.manifest.contributes,
    bundledSkills: entry.bundledSkills,
  }));

  return buildCatalogue(defaultPlugins, { safeMode });
}

function emitOutput(
  json: boolean,
  payload: Record<string, unknown>,
  humanLines: readonly string[],
  isError = false,
): void {
  if (json) {
    console.log(JSON.stringify(payload));
    return;
  }
  for (const line of humanLines) {
    if (isError) console.error(line);
    else console.log(line);
  }
}

export async function handleSkillsCommand(
  args: readonly string[],
  optionsOrLocal: boolean | SkillsCommandOptions = {},
): Promise<number> {
  const options: SkillsCommandOptions =
    typeof optionsOrLocal === 'boolean' ? { local: optionsOrLocal } : optionsOrLocal;
  const json = options.json === true;
  const subcommand = args[0];

  try {
    for (const arg of args) {
      if (URL_SCHEME_RE.test(arg)) {
        throw new SkillInstallerError(
          'LOCAL_ONLY_REQUIRED',
          'Remote skill URLs are rejected; offline local skill installation only.',
          2,
        );
      }
    }

    if (subcommand === 'list') {
      if (args.length !== 1 || options.local === true || options.dir !== undefined) {
        throw new SkillInstallerError(
          'USAGE_ERROR',
          'Usage: joy-media skills list [--skill joy-media-desktop|joy-media-cli|joy-film-craft|joy-media-assets] [--json]',
          2,
        );
      }
      const sourceRoot = resolveSkillsSourceDir();
      const pluginCatalogue = await resolveEnabledPluginSkillCatalogue(options);

      let skills: Array<{ readonly name: ShippedSkillName; readonly files: readonly string[] }> =
        [];
      let matchedPluginSkills = pluginCatalogue.skills;
      let matchedCatalogueLines = pluginCatalogue.catalogueLines;
      let matchedAboutLines = pluginCatalogue.agentAboutLines;

      if (options.skill !== undefined) {
        const requested = options.skill.trim();
        if ((SHIPPED_SKILLS as readonly string[]).includes(requested)) {
          const selected = resolveSelectedSkills(requested);
          skills = selected.map((skill) => ({
            name: skill,
            files: collectSkillMarkdownFiles(sourceRoot, skill),
          }));
          matchedPluginSkills = [];
          matchedCatalogueLines = [];
          matchedAboutLines = [];
        } else {
          const enabledMatch = pluginCatalogue.skills.filter(
            (item) => item.name === requested || item.uid === requested,
          );
          if (enabledMatch.length === 0) {
            // Reject unknown or disabled / Safe-Mode plugin skills without disclosing hidden entries.
            resolveSelectedSkills(options.skill);
          }
          matchedPluginSkills = enabledMatch;
          matchedCatalogueLines = pluginCatalogue.catalogueLines.filter((line) =>
            enabledMatch.some((item) => line.includes(`\`${item.uid}\``)),
          );
          matchedAboutLines = pluginCatalogue.agentAboutLines.filter((line) =>
            enabledMatch.some((item) => line.includes(`\`${item.pluginId}\``)),
          );
        }
      } else {
        const selected = resolveSelectedSkills(undefined);
        skills = selected.map((skill) => ({
          name: skill,
          files: collectSkillMarkdownFiles(sourceRoot, skill),
        }));
      }

      const humanLines: string[] = [
        ...skills.map((item) => `${item.name}: ${item.files.join(', ')}`),
        ...matchedCatalogueLines,
        ...matchedAboutLines,
      ];

      emitOutput(
        json,
        {
          ok: true,
          localOnly: true,
          sourceDir: sourceRoot,
          safeMode: pluginCatalogue.safeMode,
          skills,
          pluginSkills: matchedPluginSkills.map((item) => ({
            uid: item.uid,
            name: item.name,
            pluginId: item.pluginId,
            path: item.path,
            description: item.description,
            after: item.after,
          })),
          agentAbout: matchedAboutLines,
          catalogueLines: matchedCatalogueLines,
        },
        humanLines,
      );
      return 0;
    }

    if (subcommand === 'install') {
      if (args.length !== 1) {
        throw new SkillInstallerError(
          'USAGE_ERROR',
          'Usage: joy-media skills install --local [--dir <workspace>] [--skill joy-media-desktop|joy-media-cli|joy-film-craft|joy-media-assets] [--json]',
          2,
        );
      }
      if (options.local !== true) {
        throw new SkillInstallerError(
          'LOCAL_ONLY_REQUIRED',
          'Offline --local flag is required: joy-media skills install --local',
          2,
        );
      }

      const rawWorkspace = options.dir ?? process.cwd();
      assertSafePathSyntax(rawWorkspace, '--dir');
      const workspaceDir = isAbsolute(rawWorkspace)
        ? resolve(rawWorkspace)
        : resolve(process.cwd(), rawWorkspace);
      ensureConfinedDirectory(workspaceDir);

      const destinationRoot = join(workspaceDir, '.agents', 'skills');
      ensureConfinedDirectory(destinationRoot);

      const sourceRoot = resolveSkillsSourceDir();
      const selected = resolveSelectedSkills(options.skill);
      const installed: InstalledSkillReceipt[] = [];

      for (const skill of selected) {
        const fileNames = collectSkillMarkdownFiles(sourceRoot, skill);
        const destinationDir = join(destinationRoot, skill);
        ensureConfinedDirectory(destinationDir);
        const files: InstalledSkillFileReceipt[] = [];
        for (const fileName of fileNames) {
          const segments = fileName.split('/');
          const srcPath = join(sourceRoot, skill, ...segments);
          const bytes = readFileSync(srcPath);
          const destPath = join(destinationDir, ...segments);
          writeAtomicConfinedFile(destPath, bytes);
          const written = readFileSync(destPath);
          const sha256 = createHash('sha256').update(written).digest('hex');
          files.push({
            name: fileName,
            path: destPath,
            bytes: written.byteLength,
            sha256,
          });
        }
        installed.push({ skill, destinationDir, files });
      }

      emitOutput(
        json,
        {
          ok: true,
          local: true,
          workspaceDir,
          destinationRoot,
          installed,
        },
        installed.map(
          (entry) =>
            `Installed ${entry.skill} -> ${entry.destinationDir} (${entry.files.map((f) => f.name).join(', ')})`,
        ),
      );
      return 0;
    }

    throw new SkillInstallerError(
      'USAGE_ERROR',
      'Usage: joy-media skills install --local [--dir <workspace>] [--skill joy-media-desktop|joy-media-cli|joy-film-craft|joy-media-assets] [--json] | joy-media skills list [--json]',
      2,
    );
  } catch (error) {
    if (error instanceof SkillInstallerError) {
      emitOutput(
        json,
        { ok: false, code: error.code, error: error.message },
        [error.message],
        true,
      );
      return error.exitCode;
    }
    const message = error instanceof Error ? error.message : String(error);
    emitOutput(json, { ok: false, code: 'SKILLS_FAILED', error: message }, [message], true);
    return 1;
  }
}
