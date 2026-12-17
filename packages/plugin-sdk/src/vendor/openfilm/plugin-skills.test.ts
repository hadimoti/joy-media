/*
 * MIT License
 *
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * Unit tests for vendored OpenFilm skill-file/catalogue modules and JOY Media
 * skill-bundled plugin manifest/catalog/Safe-Mode contracts (WP-3.1).
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CATALOGUE_HEAD,
  DESCRIPTION_KEPT,
  DESCRIPTION_MAX,
  FIRST_PARTY_SKILL_PLUGIN_CATALOG,
  REVIEWED_SKILL_PLUGIN_CATALOG,
  buildEnabledPluginSkillCatalogue,
  catalogueLines,
  parseSkillFile,
  requiredSkills,
  skillCatalogue,
  skillFileProblems,
  validatePluginManifest,
  validateReviewedSkillPluginEntry,
} from '../../browser.js';
import type { PluginSkillCatalogueInput } from '../../browser.js';
import {
  FIRST_PARTY_SKILL_PLUGIN_CATALOG as CATALOG_FROM_REVIEWED,
  buildEnabledPluginSkillCatalogue as BUILD_FROM_REVIEWED,
} from '../../reviewed-catalog.js';

describe('vendored OpenFilm parseSkillFile & skillFileProblems', () => {
  it('parses plain, quoted, folded, and literal YAML frontmatter blocks', () => {
    const quotedDoc = [
      '---',
      'name: kinetic-typography-rtl',
      'description: "Build Persian RTL titles: deterministic and offline."',
      '---',
      '',
      '# Body Heading',
      'Keep keyframes deterministic.',
    ].join('\n');

    const parsed = parseSkillFile(quotedDoc);
    expect(parsed.fields.name).toBe('kinetic-typography-rtl');
    expect(parsed.fields.description).toBe(
      'Build Persian RTL titles: deterministic and offline.',
    );
    expect(parsed.body).toBe('# Body Heading\nKeep keyframes deterministic.');

    const foldedDoc = [
      '---',
      'name: folded-skill',
      'description: >',
      '  First line of description',
      '  and second line joined.',
      '---',
      'Body text',
    ].join('\n');
    expect(parseSkillFile(foldedDoc).fields.description).toBe(
      'First line of description and second line joined.',
    );

    const literalDoc = [
      '---',
      'name: literal-skill',
      'description: |',
      '  Line one.',
      '  Line two.',
      '---',
      'Body',
    ].join('\n');
    expect(parseSkillFile(literalDoc).fields.description).toBe('Line one.\nLine two.');
  });

  it('warns on unquoted YAML colon (`: `) in name or description', () => {
    const unquotedColon = [
      '---',
      'name: bad-yaml',
      'description: Builds charts: bar and line charts for timelines.',
      '---',
      'Use inline SVG.',
    ].join('\n');

    const problems = skillFileProblems(unquotedColon);
    expect(problems.warnings).toHaveLength(1);
    expect(problems.warnings[0]).toContain('double quotes');

    const quotedColon = [
      '---',
      'name: good-yaml',
      'description: "Builds charts: bar and line charts for timelines."',
      '---',
      'Use inline SVG.',
    ].join('\n');
    expect(skillFileProblems(quotedColon).warnings).toEqual([]);
  });

  it('reports hard warning when description exceeds DESCRIPTION_MAX (1024) and advice when exceeding DESCRIPTION_KEPT (500)', () => {
    expect(DESCRIPTION_MAX).toBe(1024);
    expect(DESCRIPTION_KEPT).toBe(500);

    const over500 = 'a'.repeat(540);
    const docOver500 = `---\nname: long-advice\ndescription: "${over500}"\n---\nBody text.\n`;
    const res500 = skillFileProblems(docOver500);
    expect(res500.warnings).toEqual([]);
    expect(res500.advice).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          rule: 'description-long',
          quote: expect.stringContaining('540 characters'),
        }),
      ]),
    );

    const over1024 = 'b'.repeat(1050);
    const docOver1024 = `---\nname: too-long\ndescription: "${over1024}"\n---\nBody text.\n`;
    const res1024 = skillFileProblems(docOver1024);
    expect(res1024.warnings.some((w) => w.includes('1050 characters') && w.includes('1024'))).toBe(
      true,
    );
    expect(res1024.advice.some((a) => a.rule === 'description-long')).toBe(true);
  });

  it('warns on markup tags inside description using JOY Media branding (never OpenFilm)', () => {
    const tagged = [
      '---',
      'name: tagged',
      'description: "Renders <title> cards offline."',
      '---',
      'Body text.',
    ].join('\n');
    const res = skillFileProblems(tagged);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain('JOY Media');
    expect(res.warnings[0]).not.toContain('OpenFilm');
  });
});

describe('PluginManifestV1 agentSkills and agentAbout validation', () => {
  const baseManifest = {
    manifestVersion: 1,
    id: 'joy.skill.sample',
    name: 'Sample Skill Pack',
    version: '1.0.0',
    publisher: 'joy-media',
    joyApi: '>=1.0.0 <2.0.0',
    permissions: ['project.read.metadata'],
  };

  it('accepts valid agentSkills and agentAbout contributions', () => {
    const result = validatePluginManifest({
      ...baseManifest,
      contributes: {
        agentSkills: [
          { path: 'skills/kinetic-titles', requires: ['joy-media/base-motion'] },
        ],
        agentAbout: 'Adds deterministic kinetic title recipes for offline scenes.',
      },
    });
    expect(result.issues).toEqual([]);
    expect(result.manifest?.contributes.agentSkills).toEqual([
      { path: 'skills/kinetic-titles', requires: ['joy-media/base-motion'] },
    ]);
    expect(result.manifest?.contributes.agentAbout).toBe(
      'Adds deterministic kinetic title recipes for offline scenes.',
    );
  });

  it('rejects traversal paths, duplicate paths, invalid requires, and multiline/tagged agentAbout', () => {
    const badPath = validatePluginManifest({
      ...baseManifest,
      contributes: {
        agentSkills: [{ path: '../escape' }],
      },
    });
    expect(badPath.manifest).toBeUndefined();
    expect(badPath.issues.some((i) => i.path === 'contributes.agentSkills.0.path')).toBe(true);

    const dupPath = validatePluginManifest({
      ...baseManifest,
      contributes: {
        agentSkills: [{ path: 'skills/one' }, { path: 'skills/one' }],
      },
    });
    expect(dupPath.issues.some((i) => i.code === 'plugin/contribution-duplicate')).toBe(true);

    const badRequires = validatePluginManifest({
      ...baseManifest,
      contributes: {
        agentSkills: [{ path: 'skills/one', requires: ['../bad skill'] }],
      },
    });
    expect(badRequires.issues.some((i) => i.path === 'contributes.agentSkills.0.requires')).toBe(
      true,
    );

    const badAbout = validatePluginManifest({
      ...baseManifest,
      contributes: {
        agentAbout: 'Line one\n<script>alert(1)</script>',
      },
    });
    expect(badAbout.issues.some((i) => i.path === 'contributes.agentAbout')).toBe(true);
  });
});

describe('reviewed first-party skill-bundled plugin catalog', () => {
  it('ships kinetic-typography-rtl, data-charts-html, and product-3d-reveal with valid manifests and <= 500 char SKILL.md descriptions', () => {
    expect(FIRST_PARTY_SKILL_PLUGIN_CATALOG).toBe(REVIEWED_SKILL_PLUGIN_CATALOG);
    expect(CATALOG_FROM_REVIEWED).toBe(FIRST_PARTY_SKILL_PLUGIN_CATALOG);
    expect(BUILD_FROM_REVIEWED).toBe(buildEnabledPluginSkillCatalogue);
    expect(FIRST_PARTY_SKILL_PLUGIN_CATALOG.map((entry) => entry.slug)).toEqual([
      'kinetic-typography-rtl',
      'data-charts-html',
      'product-3d-reveal',
    ]);

    for (const entry of FIRST_PARTY_SKILL_PLUGIN_CATALOG) {
      const check = validateReviewedSkillPluginEntry(entry);
      expect(check.errors, entry.slug).toEqual([]);
      expect(check.valid, entry.slug).toBe(true);
      expect(check.manifestIssues, entry.slug).toEqual([]);

      for (const doc of entry.bundledSkills) {
        const parsed = parseSkillFile(doc.skillMd);
        expect(parsed.fields.name, entry.slug).toBe(entry.slug);
        expect((parsed.fields.description ?? '').length, entry.slug).toBeLessThanOrEqual(
          DESCRIPTION_KEPT,
        );
        const problems = skillFileProblems(doc.skillMd);
        expect(problems.warnings, entry.slug).toEqual([]);
        expect(problems.advice, entry.slug).toEqual([]);
      }
    }
  });
});

describe('buildEnabledPluginSkillCatalogue — enabled vs. disabled vs. Safe Mode gating', () => {
  const makePlugins = (enabledSlugs: readonly string[]): PluginSkillCatalogueInput[] =>
    FIRST_PARTY_SKILL_PLUGIN_CATALOG.map((entry) => ({
      id: entry.manifest.id,
      publisher: entry.manifest.publisher,
      enabled: enabledSlugs.includes(entry.slug),
      source: 'official',
      contributes: entry.manifest.contributes,
      bundledSkills: entry.bundledSkills,
    }));

  it('emits ONLY enabled plugin skills and agentAbout lines, completely hiding disabled plugins', () => {
    const catalogue = buildEnabledPluginSkillCatalogue(makePlugins(['kinetic-typography-rtl']), {
      safeMode: false,
    });

    expect(catalogue.safeMode).toBe(false);
    expect(catalogue.skills.map((s) => s.uid)).toEqual(['joy-media/kinetic-typography-rtl']);
    expect(catalogue.catalogueLines).toHaveLength(1);
    expect(catalogue.catalogueLines[0]).toContain('`joy-media/kinetic-typography-rtl`');
    expect(catalogue.agentAboutLines).toHaveLength(1);
    expect(catalogue.agentAboutLines[0]).toContain('joy.skill.kinetic-typography-rtl');
    expect(catalogue.promptSection).toContain(CATALOGUE_HEAD);
    expect(catalogue.promptSection).not.toContain('data-charts-html');
    expect(catalogue.promptSection).not.toContain('product-3d-reveal');
  });

  it('emits ZERO skills and ZERO agentAbout lines when all plugins are disabled', () => {
    const catalogue = buildEnabledPluginSkillCatalogue(makePlugins([]), { safeMode: false });
    expect(catalogue.skills).toEqual([]);
    expect(catalogue.catalogue).toEqual([]);
    expect(catalogue.catalogueLines).toEqual([]);
    expect(catalogue.agentAboutLines).toEqual([]);
    expect(catalogue.promptSection).toBe('');
  });

  it('emits ZERO skills and ZERO agentAbout lines in Safe Mode even when all plugins are enabled', () => {
    const catalogue = buildEnabledPluginSkillCatalogue(
      makePlugins(['kinetic-typography-rtl', 'data-charts-html', 'product-3d-reveal']),
      { safeMode: true },
    );
    expect(catalogue.safeMode).toBe(true);
    expect(catalogue.skills).toEqual([]);
    expect(catalogue.catalogue).toEqual([]);
    expect(catalogue.catalogueLines).toEqual([]);
    expect(catalogue.agentAboutLines).toEqual([]);
    expect(catalogue.promptSection).toBe('');
  });

  it('resolves topological skill dependencies, missing requirements, and cycles', () => {
    const pool = new Map([
      ['base', { name: 'base' }],
      ['advanced', { name: 'advanced', requires: ['base'] }],
      ['cycle-a', { name: 'cycle-a', requires: ['cycle-b'] }],
      ['cycle-b', { name: 'cycle-b', requires: ['cycle-a'] }],
      ['needs-missing', { name: 'needs-missing', requires: ['absent'] }],
    ]);

    const res = requiredSkills(
      [
        ['p1', 'advanced'],
        ['p2', 'cycle-a'],
        ['p3', 'needs-missing'],
      ],
      pool,
    );
    expect(res.skills.map((s) => s.name)).toEqual(['base', 'advanced', 'needs-missing']);
    expect(res.missing.get('absent')).toEqual(['needs-missing']);
    expect(res.cycles.length).toBe(1);

    const formatted = catalogueLines(
      skillCatalogue([
        { uid: 'joy-media/base', name: 'base', description: 'Base skill.' },
        {
          uid: 'joy-media/advanced',
          name: 'advanced',
          requires: ['base'],
          description: 'Advanced skill.',
        },
      ]),
    );
    expect(formatted).toEqual([
      '- `joy-media/base`: Base skill.',
      '- `joy-media/advanced` (after `joy-media/base`): Advanced skill.',
    ]);
  });
});

describe('browser entrypoint safety', () => {
  it('keeps packages/plugin-sdk/src/browser.ts and its transitive local modules free of node:* imports', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const srcRoot = resolve(here, '..', '..');
    const visited = new Set<string>();
    const queue = [resolve(srcRoot, 'browser.ts')];
    const nodeImportRe = /\bfrom\s+['"]node:|\bimport\s*\(\s*['"]node:/;
    const localImportRe = /\bfrom\s+['"](\.[^'"]+)['"]/g;

    while (queue.length > 0) {
      const file = queue.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const source = readFileSync(file, 'utf8');
      expect(nodeImportRe.test(source), `found node:* import in ${file}`).toBe(false);

      for (const match of source.matchAll(localImportRe)) {
        const spec = match[1];
        if (!spec) continue;
        const tsTarget = resolve(dirname(file), spec.replace(/\.js$/, '.ts'));
        queue.push(tsTarget);
      }
    }

    expect(visited.size).toBeGreaterThanOrEqual(5);
  });
});
