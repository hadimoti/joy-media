#!/usr/bin/env node
/** Developer CLI wrapper; package creation & local agent-kit bundle I/O stay here, SDK logic stays pure. */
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
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPluginScaffold } from '../dist/index.js';

const BUNDLE_VERSION = '1.1.4';
const BUNDLE_SKILLS = /** @type {const} */ ({
  'joy-media-desktop': [
    'NOTICE.md',
    'SKILL.md',
    'TOOLS.md',
    'references/openfilm-html-scenes-and-beat-sync.md',
    'resources/html-scene-payload.schema.json',
    'scripts/validate-scene.mjs',
  ],
  'joy-media-cli': ['SKILL.md', 'RECIPES.md'],
  'joy-film-craft': ['SKILL.md', 'NOTICE.md'],
  'joy-media-assets': ['SKILL.md', 'TAXONOMY.md'],
});
const SUPPORTED_CLIENTS = /** @type {const} */ (['codex', 'claude', 'cursor']);
const URL_SCHEME_RE = /(?:https?|wss?|ftp|file):\/\/|^(?:data|javascript):/iu;

class BundleCliError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {1 | 2} exitCode
   */
  constructor(code, message, exitCode = 2) {
    super(message);
    this.name = 'BundleCliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** @param {string} target */
function normalizeForCompare(target) {
  const normalized = resolve(target);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * @param {string} rawPath
 * @param {string} label
 */
function assertSafePathSyntax(rawPath, label) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.length > 4096) {
    throw new BundleCliError('INVALID_TARGET_DIR', `${label} must be a non-empty path.`, 2);
  }
  if (rawPath.includes('\0') || /[\r\n]/u.test(rawPath)) {
    throw new BundleCliError(
      'INVALID_TARGET_DIR',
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
    throw new BundleCliError(
      'INVALID_TARGET_DIR',
      `UNC and device paths are not permitted for ${label}.`,
      2,
    );
  }
  if (/^[A-Za-z]:(?![\\/])/u.test(rawPath)) {
    throw new BundleCliError(
      'INVALID_TARGET_DIR',
      `Drive-relative paths are not permitted for ${label}.`,
      2,
    );
  }
  if (
    URL_SCHEME_RE.test(rawPath) ||
    (/^[A-Za-z][A-Za-z0-9+.-]{1,}:/u.test(rawPath) && !/^[A-Za-z]:[\\/]/u.test(rawPath))
  ) {
    throw new BundleCliError(
      'LOCAL_ONLY_REQUIRED',
      'Remote or URI paths are rejected; local paths only.',
      2,
    );
  }
  if (rawPath.split(/[\\/]+/u).some((segment) => segment === '..')) {
    throw new BundleCliError(
      'PATH_TRAVERSAL_REJECTED',
      `Path traversal ("..") is not permitted in ${label}.`,
      2,
    );
  }
}

/** @param {string} targetPath */
function assertNoSymlinksAlongPath(targetPath) {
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
        throw new BundleCliError(
          'SYMLINK_NOT_ALLOWED',
          `Symlink or junction refused in path: "${cursor}".`,
          1,
        );
      }
      deepestExisting = cursor;
    } catch (error) {
      if (error instanceof BundleCliError) throw error;
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code === 'ENOENT') break;
      throw new BundleCliError(
        'DESTINATION_IO_ERROR',
        `Cannot inspect path "${cursor}": ${code ?? 'IO'}.`,
        1,
      );
    }
  }

  if (deepestExisting !== undefined) {
    const real = realpathSync.native(deepestExisting);
    if (normalizeForCompare(real) !== normalizeForCompare(deepestExisting)) {
      throw new BundleCliError(
        'SYMLINK_NOT_ALLOWED',
        `Path resolves through a symlink or junction: "${deepestExisting}".`,
        1,
      );
    }
  }
}

/** @param {string} dirPath */
function ensureConfinedDirectory(dirPath) {
  assertNoSymlinksAlongPath(dirPath);
  if (existsSync(dirPath)) {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new BundleCliError(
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
    throw new BundleCliError(
      'SYMLINK_NOT_ALLOWED',
      `Created directory is not a regular directory: "${dirPath}".`,
      1,
    );
  }
  const real = realpathSync.native(dirPath);
  if (normalizeForCompare(real) !== normalizeForCompare(dirPath)) {
    throw new BundleCliError(
      'SYMLINK_NOT_ALLOWED',
      `Directory resolved outside confinement root: "${dirPath}".`,
      1,
    );
  }
}

/** @param {string} filePath */
function readRegularFileChecked(filePath) {
  assertNoSymlinksAlongPath(filePath);
  if (!existsSync(filePath)) {
    throw new BundleCliError('BUNDLE_SOURCE_MISSING', `Missing regular file "${filePath}".`, 1);
  }
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new BundleCliError(
      'SYMLINK_NOT_ALLOWED',
      `Expected regular non-symlink file at "${filePath}".`,
      1,
    );
  }
  return readFileSync(filePath);
}

/**
 * @param {string} destPath
 * @param {Buffer} bytes
 */
function writeAtomicConfinedFile(destPath, bytes) {
  const dir = dirname(destPath);
  ensureConfinedDirectory(dir);
  if (existsSync(destPath)) {
    const st = lstatSync(destPath);
    if (st.isSymbolicLink() || st.isDirectory() || !st.isFile()) {
      throw new BundleCliError(
        'SYMLINK_NOT_ALLOWED',
        `Refusing to overwrite non-regular entry "${destPath}".`,
        1,
      );
    }
  }

  const tempPath = join(dir, `.joy-plugin-${randomBytes(8).toString('hex')}.tmp`);
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  /** @type {number | undefined} */
  let fd;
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
    if (error instanceof BundleCliError) throw error;
    throw new BundleCliError(
      'BUNDLE_WRITE_FAILED',
      `Failed writing "${destPath}": ${error instanceof Error ? error.message : String(error)}`,
      1,
    );
  }
}

/**
 * @param {readonly string[]} argv
 * @param {string} usageText
 */
function parseBundleArgs(argv, usageText) {
  /** @type {string | undefined} */
  let targetDir;
  /** @type {string} */
  let clientArg = 'all';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') continue;
    if (arg === '--dir') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new BundleCliError('USAGE_ERROR', usageText, 2);
      if (targetDir !== undefined) throw new BundleCliError('USAGE_ERROR', usageText, 2);
      targetDir = value;
      i += 1;
      continue;
    }
    if (arg === '--client') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new BundleCliError('USAGE_ERROR', usageText, 2);
      clientArg = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--')) {
      throw new BundleCliError('USAGE_ERROR', usageText, 2);
    }
    if (targetDir !== undefined) {
      throw new BundleCliError('USAGE_ERROR', usageText, 2);
    }
    targetDir = arg;
  }

  if (!targetDir) {
    throw new BundleCliError('USAGE_ERROR', usageText, 2);
  }

  const clients =
    clientArg === 'all'
      ? [...SUPPORTED_CLIENTS]
      : clientArg
          .split(',')
          .map((item) => item.trim().toLowerCase())
          .filter(Boolean);
  if (
    clients.length === 0 ||
    clients.some((c) => !SUPPORTED_CLIENTS.includes(/** @type {'codex'|'claude'|'cursor'} */ (c)))
  ) {
    throw new BundleCliError(
      'USAGE_ERROR',
      `Unsupported --client "${clientArg}". Allowed: all, ${SUPPORTED_CLIENTS.join(', ')}.`,
      2,
    );
  }

  assertSafePathSyntax(targetDir, '<targetDir>');
  const resolvedTarget = isAbsolute(targetDir)
    ? resolve(targetDir)
    : resolve(process.cwd(), targetDir);
  return { targetDir: resolvedTarget, clients: [...new Set(clients)] };
}

function resolveBundleSource() {
  const repoRoot = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
  assertNoSymlinksAlongPath(repoRoot);
  const pluginJsonPath = join(repoRoot, '.codex-plugin', 'plugin.json');
  const rootMcpPath = join(repoRoot, '.mcp.json');
  const cliEntryPath = join(repoRoot, 'apps', 'cli', 'bin', 'joy-media.mjs');
  readRegularFileChecked(pluginJsonPath);
  readRegularFileChecked(rootMcpPath);
  readRegularFileChecked(cliEntryPath);
  const pinnedServerPath = realpathSync.native(cliEntryPath);
  const pluginManifest = JSON.parse(readFileSync(pluginJsonPath, 'utf8'));
  return { repoRoot, pluginManifest, pinnedServerPath };
}

/**
 * @param {string} mcpPath
 * @param {{ command: string; args: readonly string[] }} serverSpec
 */
function buildMergedMcpPayload(mcpPath, serverSpec) {
  /** @type {Record<string, unknown>} */
  let doc = {};
  if (existsSync(mcpPath)) {
    const existingBytes = readRegularFileChecked(mcpPath);
    const parsed = JSON.parse(existingBytes.toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new BundleCliError(
        'INVALID_MCP_CONFIG',
        `Existing "${mcpPath}" is not a JSON object.`,
        1,
      );
    }
    doc = { ...parsed };
  }
  const existingServers =
    doc.mcpServers !== null && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers)
      ? { .../** @type {Record<string, unknown>} */ (doc.mcpServers) }
      : {};
  existingServers['joy-media-local'] = serverSpec;
  return Buffer.from(
    `${JSON.stringify({ ...doc, mcpServers: existingServers }, null, 2)}\n`,
    'utf8',
  );
}

/**
 * @param {string} mcpPath
 * @param {string} relPath
 * @param {string[]} removedFiles
 * @param {string[]} updatedFiles
 */
function uninstallMcpEntry(mcpPath, relPath, removedFiles, updatedFiles) {
  if (!existsSync(mcpPath)) return;
  const existingBytes = readRegularFileChecked(mcpPath);
  const parsed = JSON.parse(existingBytes.toString('utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BundleCliError(
      'INVALID_MCP_CONFIG',
      `Existing "${mcpPath}" is not a JSON object.`,
      1,
    );
  }
  const servers =
    parsed.mcpServers !== null &&
    typeof parsed.mcpServers === 'object' &&
    !Array.isArray(parsed.mcpServers)
      ? { .../** @type {Record<string, unknown>} */ (parsed.mcpServers) }
      : {};
  if (!Object.prototype.hasOwnProperty.call(servers, 'joy-media-local')) return;
  delete servers['joy-media-local'];
  if (Object.keys(servers).length === 0 && Object.keys(parsed).every((k) => k === 'mcpServers')) {
    unlinkSync(mcpPath);
    removedFiles.push(relPath);
    return;
  }
  const nextDoc =
    Object.keys(servers).length === 0
      ? Object.fromEntries(Object.entries(parsed).filter(([k]) => k !== 'mcpServers'))
      : { ...parsed, mcpServers: servers };
  writeAtomicConfinedFile(mcpPath, Buffer.from(`${JSON.stringify(nextDoc, null, 2)}\n`, 'utf8'));
  updatedFiles.push(relPath);
}

/**
 * @param {string} targetRoot
 * @param {readonly string[]} relDirs
 * @param {string[]} removedDirs
 */
function removeEmptyDirs(targetRoot, relDirs, removedDirs) {
  for (const relDir of relDirs) {
    const absDir = join(targetRoot, relDir);
    if (!existsSync(absDir)) continue;
    assertNoSymlinksAlongPath(absDir);
    const st = lstatSync(absDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new BundleCliError(
        'SYMLINK_NOT_ALLOWED',
        `Refusing non-regular directory "${absDir}".`,
        1,
      );
    }
    if (readdirSync(absDir).length === 0) {
      rmdirSync(absDir);
      removedDirs.push(relDir.replace(/\\/g, '/'));
    }
  }
}

/** @param {readonly string[]} argv */
function runBundleInstall(argv) {
  const usage =
    'usage: joy-plugin bundle-install <targetDir> [--client all|codex|claude|cursor] [--json]';
  const { targetDir, clients } = parseBundleArgs(argv, usage);
  const { repoRoot, pluginManifest, pinnedServerPath } = resolveBundleSource();
  ensureConfinedDirectory(targetDir);

  /** @type {Array<{ relativePath: string; bytes: number; sha256: string }>} */
  const files = [];
  /** @param {string} relPath @param {Buffer} bytes */
  const writeTracked = (relPath, bytes) => {
    const dest = join(targetDir, relPath);
    writeAtomicConfinedFile(dest, bytes);
    const written = readFileSync(dest);
    files.push({
      relativePath: relPath.replace(/\\/g, '/'),
      bytes: written.byteLength,
      sha256: createHash('sha256').update(written).digest('hex'),
    });
  };

  for (const [skillName, docNames] of Object.entries(BUNDLE_SKILLS)) {
    for (const docName of docNames) {
      const segments = docName.split('/');
      const src = join(repoRoot, 'skills', skillName, ...segments);
      const bytes = readRegularFileChecked(src);
      writeTracked(join('skills', skillName, ...segments), bytes);
    }
  }

  const serverSpec = {
    command: 'node',
    args: [pinnedServerPath, 'mcp'],
  };
  const baseManifestPayload = Buffer.from(
    `${JSON.stringify(
      {
        name: 'joy-media-local',
        version: BUNDLE_VERSION,
        description:
          typeof pluginManifest.description === 'string'
            ? pluginManifest.description
            : 'JOY Media v1.1.4 local agent kit.',
        skills: './skills/',
        mcpServers: './.mcp.json',
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  writeTracked('.mcp.json', buildMergedMcpPayload(join(targetDir, '.mcp.json'), serverSpec));
  /** @type {Record<string, string>} */
  const manifests = { mcp: '.mcp.json' };

  if (clients.includes('codex')) {
    writeTracked(join('.codex-plugin', 'plugin.json'), baseManifestPayload);
    manifests.codex = '.codex-plugin/plugin.json';
  }
  if (clients.includes('claude')) {
    writeTracked(join('.claude-plugin', 'plugin.json'), baseManifestPayload);
    manifests.claude = '.claude-plugin/plugin.json';
  }
  if (clients.includes('cursor')) {
    writeTracked(
      join('.cursor', 'mcp.json'),
      buildMergedMcpPayload(join(targetDir, '.cursor', 'mcp.json'), serverSpec),
    );
    manifests.cursor = '.cursor/mcp.json';
  }

  console.log(
    JSON.stringify({
      ok: true,
      action: 'bundle-install',
      version: BUNDLE_VERSION,
      targetDir,
      clients,
      skills: Object.keys(BUNDLE_SKILLS),
      skillDocs: BUNDLE_SKILLS,
      mcpServer: {
        name: 'joy-media-local',
        command: serverSpec.command,
        args: serverSpec.args,
      },
      manifests,
      files,
    }),
  );
}

/** @param {readonly string[]} argv */
function runBundleUninstall(argv) {
  const usage =
    'usage: joy-plugin bundle-uninstall <targetDir> [--client all|codex|claude|cursor] [--json]';
  const { targetDir, clients } = parseBundleArgs(argv, usage);
  assertNoSymlinksAlongPath(targetDir);

  /** @type {string[]} */
  const removedFiles = [];
  /** @type {string[]} */
  const updatedFiles = [];
  /** @type {string[]} */
  const removedDirs = [];

  if (existsSync(targetDir)) {
    const rootStat = lstatSync(targetDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new BundleCliError(
        'SYMLINK_NOT_ALLOWED',
        `Refusing non-regular target directory "${targetDir}".`,
        1,
      );
    }

    for (const [skillName, docNames] of Object.entries(BUNDLE_SKILLS)) {
      for (const docName of docNames) {
        const relPath = join('skills', skillName, ...docName.split('/'));
        const absPath = join(targetDir, relPath);
        if (!existsSync(absPath)) continue;
        readRegularFileChecked(absPath);
        unlinkSync(absPath);
        removedFiles.push(relPath.replace(/\\/g, '/'));
      }
    }

    if (clients.includes('codex')) {
      const codexManifest = join(targetDir, '.codex-plugin', 'plugin.json');
      if (existsSync(codexManifest)) {
        readRegularFileChecked(codexManifest);
        unlinkSync(codexManifest);
        removedFiles.push('.codex-plugin/plugin.json');
      }
    }
    if (clients.includes('claude')) {
      const claudeManifest = join(targetDir, '.claude-plugin', 'plugin.json');
      if (existsSync(claudeManifest)) {
        readRegularFileChecked(claudeManifest);
        unlinkSync(claudeManifest);
        removedFiles.push('.claude-plugin/plugin.json');
      }
    }
    if (clients.includes('cursor')) {
      uninstallMcpEntry(
        join(targetDir, '.cursor', 'mcp.json'),
        '.cursor/mcp.json',
        removedFiles,
        updatedFiles,
      );
    }
    uninstallMcpEntry(join(targetDir, '.mcp.json'), '.mcp.json', removedFiles, updatedFiles);

    removeEmptyDirs(
      targetDir,
      [
        join('skills', 'joy-media-desktop', 'references'),
        join('skills', 'joy-media-desktop', 'resources'),
        join('skills', 'joy-media-desktop', 'scripts'),
        join('skills', 'joy-media-desktop'),
        join('skills', 'joy-media-cli'),
        join('skills', 'joy-film-craft'),
        join('skills', 'joy-media-assets'),
        'skills',
        '.codex-plugin',
        '.claude-plugin',
        '.cursor',
      ],
      removedDirs,
    );
  }

  console.log(
    JSON.stringify({
      ok: true,
      action: 'bundle-uninstall',
      version: BUNDLE_VERSION,
      targetDir,
      clients,
      removedSkills: Object.keys(BUNDLE_SKILLS),
      removedFiles,
      updatedFiles,
      removedDirs,
      preservedUnrelatedFiles: true,
    }),
  );
}

const args = process.argv.slice(2);
const command = args[0];

try {
  if (command === 'bundle-install') {
    runBundleInstall(args.slice(1));
  } else if (command === 'bundle-uninstall') {
    runBundleUninstall(args.slice(1));
  } else if (command === 'init') {
    const [, target, id, name, publisher] = args;
    if (!target || !id || !name || !publisher) {
      throw new BundleCliError(
        'USAGE_ERROR',
        'usage: joy-plugin init <directory> <reverse-dns-id> <name> <publisher>',
        2,
      );
    }
    const scaffold = createPluginScaffold({ id, name, publisher, kind: 'panel' });
    const directory = resolve(target);
    mkdirSync(directory, { recursive: true });
    for (const [path, contents] of Object.entries(scaffold.files)) {
      const output = resolve(directory, path);
      mkdirSync(resolve(output, '..'), { recursive: true });
      writeFileSync(output, contents, 'utf8');
    }
    console.log(`created ${scaffold.manifest.id} in ${directory}`);
  } else {
    throw new BundleCliError(
      'USAGE_ERROR',
      'usage: joy-plugin <init|bundle-install|bundle-uninstall> ...',
      2,
    );
  }
} catch (error) {
  if (error instanceof BundleCliError) {
    console.error(JSON.stringify({ ok: false, code: error.code, error: error.message }));
    process.exitCode = error.exitCode;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ ok: false, code: 'PLUGIN_CLI_FAILED', error: message }));
    process.exitCode = 1;
  }
}
