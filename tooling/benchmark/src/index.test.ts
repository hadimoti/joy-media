import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildLocalReleaseCycloneDxSbom,
  CHATTERBOX_PERSIAN_MIT_SHA256,
  createDefaultV114RightsRegistry,
  generateLocalReleaseCandidateBundle,
  ReleaseRightsValidationError,
  renderThirdPartyNoticesV114,
  runTimelineViewportBenchmark,
  validateLocalReleaseRightsAndSbom,
  verifySha256SumsManifest,
} from './index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function createFixtureReleaseRepoRoot(sourceRoot: string): string {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'joy-rel01-repo-'));
  const copyOrStubFile = (relPath: string, stubContent: string): void => {
    const src = join(sourceRoot, relPath);
    const dest = join(fixtureRoot, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    if (existsSync(src)) {
      cpSync(src, dest);
    } else {
      writeFileSync(dest, stubContent, 'utf8');
    }
  };
  const copyDirRequired = (relDir: string): void => {
    const src = join(sourceRoot, relDir);
    const dest = join(fixtureRoot, relDir);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true });
  };

  copyOrStubFile('pnpm-lock.yaml', 'lockfileVersion: 9.0\npackages:\n');
  copyOrStubFile('apps/cli/bin/joy-media.mjs', '#!/usr/bin/env node\n');
  copyOrStubFile('.codex-plugin/plugin.json', '{"name":"joy-media"}\n');
  copyOrStubFile('.mcp.json', '{"mcpServers":{}}\n');
  copyOrStubFile('THIRD_PARTY_NOTICES.md', '# Third Party Notices\n');
  copyDirRequired('skills/joy-media-desktop');
  copyDirRequired('skills/joy-media-cli');
  copyDirRequired('skills/joy-film-craft');

  // `pnpm check` runs tests before `pnpm build`; seed built dist artifacts when absent.
  copyOrStubFile('apps/cli/dist/joy-media-bundle.mjs', '// fixture cli bundle\n');
  copyOrStubFile('apps/editor-web/dist/index.html', '<!doctype html><html></html>\n');
  copyOrStubFile('apps/editor-web/dist/assets/index.js', '// fixture editor-web chunk\n');
  copyOrStubFile('apps/worker/dist/index.js', '// fixture worker entry\n');

  return fixtureRoot;
}

describe('@joy-media/benchmark', () => {
  it('uses the versioned scaled-down fixture while viewport work stays track-scoped', () => {
    const result = runTimelineViewportBenchmark();
    expect(result).toMatchObject({
      fixtureVersion: 1,
      profile: 'scaled-down',
      totalTracks: 10,
      totalClips: 1_000,
    });
    expect(result.visibleTrackIds).toEqual([
      'track-1',
      'track-2',
      'track-3',
      'track-4',
      'track-5',
      'track-6',
      'track-7',
    ]);
  });

  it('OF-122 separates code, bundled libs/assets, trademarks, and MIT Chatterbox weights in SBOM & notices', () => {
    const rightsEntries = createDefaultV114RightsRegistry();
    const sbom = buildLocalReleaseCycloneDxSbom(REPO_ROOT, {
      rightsEntries,
      timestamp: '2026-12-10T20:30:00.000Z',
    });
    const notices = renderThirdPartyNoticesV114(rightsEntries);

    expect(() =>
      validateLocalReleaseRightsAndSbom({
        sbom,
        rightsEntries,
        noticesMarkdown: notices,
      }),
    ).not.toThrow();

    expect(sbom['joy:rightsSummary']).toEqual({
      totalEntries: rightsEntries.length,
      byCategory: {
        'code-license': 1,
        'bundled-library-or-asset': 6,
        'trademark-notice': 2,
        'ai-model-weights': 3,
      },
      chatterboxPersianMitSha256: CHATTERBOX_PERSIAN_MIT_SHA256,
    });
    expect(notices).toContain('## 1. Code License');
    expect(notices).toContain('## 2. Bundled Third-Party Libraries & Assets');
    expect(notices).toContain('## 3. Trademark Rights & Notices');
    expect(notices).toContain('## 4. AI Model Weight Redistribution Terms');
    expect(notices).toContain(CHATTERBOX_PERSIAN_MIT_SHA256);
  });

  it('OF-122 fails closed when MIT Chatterbox digest, trademark notice, or category verification is missing/tampered', () => {
    const rightsEntries = createDefaultV114RightsRegistry();
    const sbom = buildLocalReleaseCycloneDxSbom(REPO_ROOT, { rightsEntries });
    const notices = renderThirdPartyNoticesV114(rightsEntries);

    const tamperedChatterbox = rightsEntries.map((entry) =>
      entry.id === 'chatterbox-persian-mit-weights' ? { ...entry, sha256: '0'.repeat(64) } : entry,
    );
    expect(() =>
      validateLocalReleaseRightsAndSbom({
        sbom,
        rightsEntries: tamperedChatterbox,
        noticesMarkdown: notices,
      }),
    ).toThrowError(ReleaseRightsValidationError);

    try {
      validateLocalReleaseRightsAndSbom({
        sbom,
        rightsEntries: tamperedChatterbox,
        noticesMarkdown: notices,
      });
    } catch (error) {
      expect(error).toBeInstanceOf(ReleaseRightsValidationError);
      expect((error as ReleaseRightsValidationError).code).toBe('MODEL_WEIGHT_DIGEST_MISMATCH');
    }

    const noTrademark = rightsEntries.filter((entry) => entry.category !== 'trademark-notice');
    expect(() =>
      validateLocalReleaseRightsAndSbom({
        sbom,
        rightsEntries: noTrademark,
        noticesMarkdown: notices,
      }),
    ).toThrowError(/trademark-notice/u);

    const unverifiedFont = rightsEntries.map((entry) =>
      entry.id === 'fontsource-ofl11' ? { ...entry, verified: false } : entry,
    );
    expect(() =>
      validateLocalReleaseRightsAndSbom({
        sbom,
        rightsEntries: unverifiedFont,
        noticesMarkdown: notices,
      }),
    ).toThrowError(/unverified/iu);
  });

  it('generates and verifies local v1.1.4 RC release notes, notices, CycloneDX SBOM, and SHA256SUMS cleanly', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'joy-rel01-t3-'));
    const fixtureRepoRoot = createFixtureReleaseRepoRoot(REPO_ROOT);
    try {
      const bundle = generateLocalReleaseCandidateBundle({
        repoRoot: fixtureRepoRoot,
        outputDir: outDir,
        releaseGatePassed: true,
        timestamp: '2026-12-10T20:30:00.000Z',
      });

      const verified = verifySha256SumsManifest({
        sha256SumsPath: bundle.sha256SumsPath,
        repoRoot: fixtureRepoRoot,
        outputDir: outDir,
      });
      const logicalPaths = verified.map((v) => v.logicalPath);
      expect(logicalPaths).toContain('apps/cli/dist/joy-media-bundle.mjs');
      expect(logicalPaths).toContain('apps/editor-web/dist/index.html');
      expect(logicalPaths).toContain('apps/worker/dist/index.js');
      expect(logicalPaths).toContain('.codex-plugin/plugin.json');
      expect(logicalPaths).toContain('.mcp.json');
      expect(logicalPaths).toContain('skills/joy-media-desktop/SKILL.md');
      expect(logicalPaths).toContain('./RELEASE-NOTES-v1.1.4-LOCAL.md');
      expect(logicalPaths).toContain('./THIRD-PARTY-NOTICES-v1.1.4.md');
      expect(logicalPaths).toContain('./sbom-v1.1.4.cdx.json');

      const notes = readFileSync(bundle.releaseNotesPath, 'utf8');
      expect(notes).toContain('LOCAL-ONLY RC');
      expect(notes).toContain(CHATTERBOX_PERSIAN_MIT_SHA256);

      // Tampering an output file fails SHA256SUMS verification fail-closed
      writeFileSync(bundle.releaseNotesPath, `${notes}\n# tampered\n`, 'utf8');
      expect(() =>
        verifySha256SumsManifest({
          sha256SumsPath: bundle.sha256SumsPath,
          repoRoot: fixtureRepoRoot,
          outputDir: outDir,
        }),
      ).toThrowError(ReleaseRightsValidationError);

      // Path traversal and absolute escape attempts in SHA256SUMS.txt must fail closed
      for (const badPath of [
        '../outside.txt',
        './../../escape.txt',
        'C:\\Windows\\win.ini',
        '/etc/passwd',
      ]) {
        const maliciousSums = join(outDir, 'BAD-SHA256SUMS.txt');
        writeFileSync(maliciousSums, `${'a'.repeat(64)}  ${badPath}\n`, 'utf8');
        expect(() =>
          verifySha256SumsManifest({
            sha256SumsPath: maliciousSums,
            repoRoot: fixtureRepoRoot,
            outputDir: outDir,
          }),
        ).toThrowError(ReleaseRightsValidationError);
      }

      // Missing mandatory release build artifact must fail closed
      rmSync(join(fixtureRepoRoot, 'apps/editor-web/dist/index.html'));
      expect(() =>
        generateLocalReleaseCandidateBundle({
          repoRoot: fixtureRepoRoot,
          outputDir: outDir,
          releaseGatePassed: true,
          timestamp: '2026-12-10T20:30:00.000Z',
        }),
      ).toThrowError(ReleaseRightsValidationError);
    } finally {
      rmSync(fixtureRepoRoot, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
