import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig, type Plugin } from 'vitest/config';
import baseConfig from './vitest.config.ts';

const REPO_ROOT = path.dirname(fileURLToPath(import.meta.url));

const TARGETED_EXCLUDES = [
  ...configDefaults.exclude,
  'release/**',
  'apps/*/release/**',
  '**/releases/**',
  '**/web-releases/**',
  'apps/desktop/renderer/**',
  'apps/editor-web/public/**',
  '**/.agent/**',
  '**/.claude/**',
  '**/.codegraph/**',
  '**/.superpowers/**',
  '**/.wrangler/**',
  '**/playwright-report/**',
  '**/test-results*/**',
  '**/test-output/**',
  '**/dist-types/**',
];

function parseScopedIncludes(raw: string | undefined): string[] | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[')) {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const items = parsed
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.replaceAll('\\', '/'));
      return items.length > 0 ? items : undefined;
    }
  }
  const split = trimmed
    .split('|')
    .map((item) => item.trim().replaceAll('\\', '/'))
    .filter(Boolean);
  return split.length > 0 ? split : undefined;
}

function parseMaxWorkers(raw: string | undefined, scopedIncludes: string[] | undefined): number {
  const parsed = raw !== undefined ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isInteger(parsed) && parsed >= 1) {
    return Math.min(parsed, 4);
  }
  if (
    scopedIncludes !== undefined &&
    scopedIncludes.length <= 2 &&
    scopedIncludes.every((pattern) => !pattern.includes('*'))
  ) {
    return 1;
  }
  return 2;
}

function worktreeToolchainPlugin(toolchainRoot: string): Plugin {
  const normalizedRepo = REPO_ROOT.replaceAll('\\', '/');
  const rootRequire = createRequire(path.join(toolchainRoot, 'package.json'));
  const packageRequires = new Map<string, NodeRequire>();

  function getRequireForImporter(importer: string | undefined): NodeRequire {
    if (!importer) return rootRequire;
    const cleanImporter = importer.split('?')[0]?.replaceAll('\\', '/') ?? '';
    if (cleanImporter.startsWith(`${normalizedRepo}/`)) {
      const rel = cleanImporter.slice(normalizedRepo.length + 1);
      const parts = rel.split('/');
      if (
        parts.length >= 2 &&
        (parts[0] === 'apps' || parts[0] === 'packages' || parts[0] === 'tooling')
      ) {
        const pkgRel = `${parts[0]}/${parts[1]}`;
        const cached = packageRequires.get(pkgRel);
        if (cached) return cached;
        const candidatePkgJson = path.join(toolchainRoot, pkgRel, 'package.json');
        if (fs.existsSync(candidatePkgJson)) {
          const req = createRequire(candidatePkgJson);
          packageRequires.set(pkgRel, req);
          return req;
        }
      }
    }
    return rootRequire;
  }

  return {
    name: 'joy-worktree-toolchain-fallback',
    enforce: 'post',
    resolveId(id: string, importer: string | undefined) {
      if (
        id.startsWith('.') ||
        id.startsWith('/') ||
        id.startsWith('\0') ||
        id.startsWith('node:') ||
        id.startsWith('virtual:') ||
        id.startsWith('@joy-media/') ||
        path.isAbsolute(id)
      ) {
        return undefined;
      }
      const scopedReq = getRequireForImporter(importer);
      try {
        return scopedReq.resolve(id);
      } catch {
        try {
          return rootRequire.resolve(id);
        } catch {
          return undefined;
        }
      }
    },
  };
}

const staticBase = typeof baseConfig === 'function' || 'then' in baseConfig ? {} : baseConfig;
const scopedIncludes = parseScopedIncludes(process.env.JOY_VITEST_INCLUDE);
const maxWorkers = parseMaxWorkers(process.env.JOY_VITEST_MAX_WORKERS, scopedIncludes);
const hasLocalNodeModules = fs.existsSync(path.join(REPO_ROOT, 'node_modules'));
const toolchainRoot = process.env.JOY_VITEST_TOOLCHAIN_ROOT?.trim();
const useExternalToolchain =
  !hasLocalNodeModules &&
  Boolean(toolchainRoot) &&
  path.resolve(toolchainRoot!) !== path.resolve(REPO_ROOT);

const worktreeCacheDir = !hasLocalNodeModules
  ? path.join(
      os.tmpdir(),
      'joy-vitest-targeted-cache',
      createHash('sha1').update(REPO_ROOT).digest('hex').slice(0, 12),
    )
  : undefined;

const extraPlugins = useExternalToolchain ? [worktreeToolchainPlugin(toolchainRoot!)] : [];

export default defineConfig({
  ...staticBase,
  ...(worktreeCacheDir !== undefined ? { cacheDir: worktreeCacheDir } : {}),
  ...(extraPlugins.length > 0 ? { plugins: [...(staticBase.plugins ?? []), ...extraPlugins] } : {}),
  ...(staticBase.resolve !== undefined ? { resolve: staticBase.resolve } : {}),
  test: {
    ...staticBase.test,
    maxWorkers,
    include: scopedIncludes ??
      staticBase.test?.include ?? ['{apps,packages,tooling}/**/src/**/*.test.{ts,tsx}'],
    exclude: TARGETED_EXCLUDES,
  },
});
