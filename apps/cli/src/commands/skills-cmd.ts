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
import { fileURLToPath } from 'node:url';

export const SHIPPED_SKILLS = ['joy-media-desktop', 'joy-media-cli', 'joy-film-craft'] as const;
export type ShippedSkillName = (typeof SHIPPED_SKILLS)[number];

export interface SkillsCommandOptions {
  readonly local?: boolean | undefined;
  readonly dir?: string | undefined;
  readonly skill?: string | undefined;
  readonly json?: boolean | undefined;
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

function resolveSkillsSourceDir(): string {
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
  const entries = readdirSync(skillDir, { withFileTypes: true })
    .filter((entry) => entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort();
  if (!entries.includes('SKILL.md')) {
    throw new SkillInstallerError(
      'SKILLS_SOURCE_NOT_FOUND',
      `Shipped skill "${skill}" is missing SKILL.md.`,
      1,
    );
  }
  for (const fileName of entries) {
    const filePath = join(skillDir, fileName);
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new SkillInstallerError(
        'SYMLINK_NOT_ALLOWED',
        `Shipped skill file "${filePath}" must be a regular file.`,
        1,
      );
    }
  }
  return entries;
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
          'Usage: joy-media skills list [--skill joy-media-desktop|joy-media-cli|joy-film-craft] [--json]',
          2,
        );
      }
      const sourceRoot = resolveSkillsSourceDir();
      const selected = resolveSelectedSkills(options.skill);
      const skills = selected.map((skill) => ({
        name: skill,
        files: collectSkillMarkdownFiles(sourceRoot, skill),
      }));
      emitOutput(
        json,
        { ok: true, localOnly: true, sourceDir: sourceRoot, skills },
        skills.map((item) => `${item.name}: ${item.files.join(', ')}`),
      );
      return 0;
    }

    if (subcommand === 'install') {
      if (args.length !== 1) {
        throw new SkillInstallerError(
          'USAGE_ERROR',
          'Usage: joy-media skills install --local [--dir <workspace>] [--skill joy-media-desktop|joy-media-cli|joy-film-craft] [--json]',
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
          const srcPath = join(sourceRoot, skill, fileName);
          const bytes = readFileSync(srcPath);
          const destPath = join(destinationDir, fileName);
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
      'Usage: joy-media skills install --local [--dir <workspace>] [--skill joy-media-desktop|joy-media-cli|joy-film-craft] [--json] | joy-media skills list [--json]',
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
