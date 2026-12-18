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
 * Direct transplant from OpenFilm (https://github.com/openfilm/openfilm, commit da6c2f0, v0.5.7)
 * skill & plugin catalogue helpers in packages/openfilm/src/skills.mjs and packages/openfilm/src/plugins.mjs,
 * adapted as browser-safe TypeScript for JOY Media (product strings scrubbed per TRADEMARK.md).
 */

import { parseSkillFile } from './skill-file.js';

/** What a plugin or a skill is for, as the catalog orders them. */
export const PLUGIN_SKILL_CATEGORIES = Object.freeze([
  'material',
  'edit',
  'picture',
  'sound',
  'recipe',
  'tool',
] as const);

export type PluginSkillCategory = (typeof PLUGIN_SKILL_CATEGORIES)[number];

/** What a catalogue's list is headed with: how its skills are read. */
export const CATALOGUE_HEAD = 'Skills (`joy-media skills list` prints enabled skills):';

export type SkillCatalogueSource = 'project' | 'mine' | 'official';

export interface SkillDependencyNode {
  readonly name: string;
  readonly requires?: readonly string[] | undefined;
}

export interface RequiredSkillsResult<S extends SkillDependencyNode> {
  readonly skills: S[];
  readonly missing: Map<string, string[]>;
  readonly cycles: string[][];
}

/**
 * Skills as a package manager resolves dependencies: those `roots` name (each `[by, name]`), then what each of these
 * requires (its `requires`), and so on, from `pool` by name; each once, a skill after those it builds on, in the order
 * they were first named. `missing`: a name required that the pool has not, with who required it; `cycles`: skills that
 * require each other, left out with what builds on them, so a skill is never given before what it builds on.
 */
export function requiredSkills<S extends SkillDependencyNode>(
  roots: Iterable<readonly [string, string]>,
  pool: ReadonlyMap<string, S>,
): RequiredSkillsResult<S> {
  const skills: S[] = [];
  const missing = new Map<string, string[]>();
  const cycles: string[][] = [];
  const done = new Set<string>();
  const bad = new Set<string>();

  const visit = (name: string, by: string, chain: readonly string[]): boolean => {
    if (done.has(name)) return true;
    if (bad.has(name)) return false;
    const at = chain.indexOf(name);
    if (at >= 0) {
      const cycle = [...chain.slice(at), name];
      cycles.push(cycle);
      for (const n of chain.slice(at)) bad.add(n);
      return false;
    }
    const skill = pool.get(name);
    if (!skill) {
      missing.set(name, [...new Set([...(missing.get(name) ?? []), by])]);
      return false;
    }
    for (const need of skill.requires ?? []) {
      visit(need, name, [...chain, name]);
    }
    /* left out when what it builds on (or it) is in a cycle; a name missing leaves it given */
    if (bad.has(name) || (skill.requires ?? []).some((need) => bad.has(need))) {
      bad.add(name);
      return false;
    }
    done.add(name);
    skills.push(skill);
    return true;
  };

  for (const [by, name] of roots) {
    visit(name, by, []);
  }
  return { skills, missing, cycles };
}

/**
 * A skill's uid as one word, `owner-name` (lowercase letters, digits, single dashes, 64 at most).
 */
export function agentName(skill: { readonly uid: string }): string {
  return skill.uid.replace('/', '-').replace(/-+/g, '-').slice(0, 64).replace(/-$/, '');
}

/**
 * Each skill's one-word key (`as`): always from its full name, never its name alone; one that would still meet another
 * (a long one cut at 64) is told apart by a number.
 */
export function agentNames<T extends { readonly uid: string; readonly name: string }>(
  skills: readonly T[],
): Array<T & { readonly as: string }> {
  const taken = new Set<string>();
  return skills.map((s) => {
    let as = agentName(s);
    for (let n = 2; taken.has(as); n += 1) {
      as = `${agentName(s).slice(0, 60)}-${n}`;
    }
    taken.add(as);
    return { ...s, as };
  });
}

/**
 * A list in the person's order: those they placed first, as placed, then the rest as they were.
 */
export function inPersonsOrder<T extends { readonly id: string }>(
  list: readonly T[],
  order: readonly string[],
): T[] {
  const at = new Map(order.map((id, i) => [id, i]));
  return list
    .map((item, i) => ({ item, i, o: at.get(item.id) ?? order.length + i }))
    .sort((a, b) => a.o - b.o || a.i - b.i)
    .map((x) => x.item);
}

/**
 * The skills given, in the order a catalogue lists them: core skills first (each after those it builds on), then the
 * project's own, the person's own, and those installed from the reviewed catalog: the nearer a skill is to this work,
 * the earlier.
 */
export function catalogueOrder<S extends { readonly source?: string | undefined }>(offered: {
  readonly core: readonly S[];
  readonly usable: readonly S[];
}): S[] {
  const rank = (s: S): number => {
    const i = ['project', 'mine', 'official'].indexOf(s.source ?? '');
    return i < 0 ? 3 : i;
  };
  return [
    ...offered.core,
    ...offered.usable
      .map((s, i) => ({ s, i }))
      .sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i)
      .map((x) => x.s),
  ];
}

export interface SkillCatalogueSourceItem {
  readonly uid: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly requires?: readonly string[] | undefined;
}

export interface SkillCatalogueEntry {
  readonly name: string;
  readonly after: readonly string[];
  readonly description: string;
}

/**
 * The skills given as a catalogue lists them, each by its full name (its uid, `owner/name`), what it builds on by
 * those names, and what it is for.
 */
export function skillCatalogue(given: readonly SkillCatalogueSourceItem[]): SkillCatalogueEntry[] {
  const uidOf = new Map<string, string>();
  for (const s of given) {
    uidOf.set(s.name, s.uid);
    uidOf.set(s.uid, s.uid);
  }
  return given.map((s) => ({
    name: s.uid,
    after: (s.requires ?? []).map((n) => uidOf.get(n) ?? n),
    description: (s.description ?? '').replace(/\s+/g, ' ').trim(),
  }));
}

/** One skill's line in the agent catalogue. */
export function catalogueLine(s: SkillCatalogueEntry): string {
  const afterClause =
    s.after.length > 0 ? ` (after ${s.after.map((n) => `\`${n}\``).join(', ')})` : '';
  const descClause = s.description ? `: ${s.description}` : '';
  return `- \`${s.name}\`${afterClause}${descClause}`;
}

/** The catalogue's skills, a line each, in the order given: what is on is listed whole; what is off is absent. */
export function catalogueLines(skills: readonly SkillCatalogueEntry[]): string[] {
  return skills.map((s) => catalogueLine(s));
}

export interface BundledPluginSkillDocument {
  /** Package-relative folder path containing SKILL.md (e.g. 'skills/kinetic-typography-rtl'). */
  readonly path: string;
  /** Optional explicit skill UID (`owner/name`). */
  readonly uid?: string | undefined;
  /** Raw SKILL.md markdown text. */
  readonly skillMd: string;
  /** Optional dependent skill UIDs/names. */
  readonly requires?: readonly string[] | undefined;
}

export interface PluginSkillCatalogueInput {
  readonly id: string;
  readonly enabled: boolean;
  readonly publisher?: string | undefined;
  readonly source?: SkillCatalogueSource | undefined;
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
  /** Bundled SKILL.md entries as a list or a path-to-content record. */
  readonly bundledSkills?:
    readonly BundledPluginSkillDocument[] | Readonly<Record<string, string>> | undefined;
}

export interface BuildEnabledPluginSkillCatalogueOptions {
  /** When true (Safe Mode), emit ZERO skills and ZERO agentAbout lines regardless of plugin enabled flags. */
  readonly safeMode?: boolean | undefined;
}

export interface EnabledPluginSkillEntry {
  readonly uid: string;
  readonly as: string;
  readonly pluginId: string;
  readonly name: string;
  readonly path: string;
  readonly description: string;
  readonly after: readonly string[];
  readonly body: string;
  readonly source: SkillCatalogueSource;
}

export interface EnabledPluginSkillCatalogue {
  readonly safeMode: boolean;
  readonly skills: readonly EnabledPluginSkillEntry[];
  readonly catalogue: readonly SkillCatalogueEntry[];
  readonly catalogueLines: readonly string[];
  readonly agentAboutLines: readonly string[];
  readonly missingDependencies: Readonly<Record<string, readonly string[]>>;
  readonly dependencyCycles: readonly (readonly string[])[];
  readonly promptSection: string;
}

function slugPart(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || 'skill';
}

function leafFolderName(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/\/+$/g, '');
  const parts = normalized.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? normalized;
}

function lookupBundledSkill(
  bundled: PluginSkillCatalogueInput['bundledSkills'],
  relPath: string,
): BundledPluginSkillDocument | undefined {
  if (bundled === undefined) return undefined;
  const normalized = relPath.replace(/\\/g, '/').replace(/\/+$/g, '');
  if (Array.isArray(bundled)) {
    return bundled.find((item) => {
      const candidate = item.path.replace(/\\/g, '/').replace(/\/+$/g, '');
      return candidate === normalized || candidate === `${normalized}/SKILL.md`;
    });
  }
  const record = bundled as Readonly<Record<string, string>>;
  const direct = record[normalized] ?? record[`${normalized}/SKILL.md`];
  if (typeof direct === 'string') {
    return { path: normalized, skillMd: direct };
  }
  return undefined;
}

interface InternalResolvedSkill {
  readonly uid: string;
  readonly pluginId: string;
  readonly name: string;
  readonly path: string;
  readonly description: string;
  readonly requires: readonly string[];
  readonly body: string;
  readonly source: SkillCatalogueSource;
}

/**
 * Browser-safe builder for the active agent skill catalogue across installed plugins.
 *
 * Strict visibility rule (OpenFilm parity):
 * - When `safeMode === true`, emits ZERO skills, ZERO `agentAboutLines`, and an empty `promptSection`.
 * - Any plugin with `enabled !== true` emits ZERO skills and ZERO `agentAboutLines`.
 */
export function buildEnabledPluginSkillCatalogue(
  plugins: readonly PluginSkillCatalogueInput[],
  options: BuildEnabledPluginSkillCatalogueOptions = {},
): EnabledPluginSkillCatalogue {
  const safeMode = options.safeMode === true;
  if (safeMode) {
    return {
      safeMode: true,
      skills: [],
      catalogue: [],
      catalogueLines: [],
      agentAboutLines: [],
      missingDependencies: {},
      dependencyCycles: [],
      promptSection: '',
    };
  }

  const enabledPlugins = plugins.filter((plugin) => plugin.enabled === true);
  if (enabledPlugins.length === 0) {
    return {
      safeMode: false,
      skills: [],
      catalogue: [],
      catalogueLines: [],
      agentAboutLines: [],
      missingDependencies: {},
      dependencyCycles: [],
      promptSection: '',
    };
  }

  const agentAboutLines: string[] = [];
  const rawSkills: InternalResolvedSkill[] = [];
  const seenUids = new Set<string>();

  for (const plugin of enabledPlugins) {
    const about = plugin.contributes?.agentAbout?.trim();
    if (about) {
      agentAboutLines.push(`- \`${plugin.id}\`: ${about}`);
    }

    const owner = slugPart(plugin.publisher ?? plugin.id.split('.')[0] ?? 'local');
    const source: SkillCatalogueSource = plugin.source ?? 'official';
    const declared = plugin.contributes?.agentSkills;

    const specs: readonly {
      readonly path: string;
      readonly requires?: readonly string[] | undefined;
      readonly doc?: BundledPluginSkillDocument | undefined;
    }[] =
      declared !== undefined
        ? declared.map((item) => ({
            path: item.path,
            requires: item.requires,
            doc: lookupBundledSkill(plugin.bundledSkills, item.path),
          }))
        : Array.isArray(plugin.bundledSkills)
          ? plugin.bundledSkills.map((doc) => ({
              path: doc.path,
              requires: doc.requires,
              doc,
            }))
          : [];

    for (const spec of specs) {
      if (!spec.doc) continue;
      const parsed = parseSkillFile(spec.doc.skillMd);
      const skillName = slugPart(parsed.fields.name || leafFolderName(spec.path));
      const uid = spec.doc.uid ?? `${owner}/${skillName}`;
      if (seenUids.has(uid)) continue;
      seenUids.add(uid);

      const mergedRequires = [...new Set([...(spec.requires ?? []), ...(spec.doc.requires ?? [])])];

      rawSkills.push({
        uid,
        pluginId: plugin.id,
        name: skillName,
        path: spec.path,
        description: (parsed.fields.description ?? '').replace(/\s+/g, ' ').trim(),
        requires: mergedRequires,
        body: parsed.body,
        source,
      });
    }
  }

  // Build dependency resolution pool indexed by both uid and short skill name.
  const orderedRaw = catalogueOrder({ core: [], usable: rawSkills });
  const byUid = new Map<string, InternalResolvedSkill>();
  const nameToUid = new Map<string, string>();
  for (const s of orderedRaw) {
    byUid.set(s.uid, s);
    if (!nameToUid.has(s.name)) nameToUid.set(s.name, s.uid);
  }

  type DepNode = {
    readonly name: string;
    readonly requires: readonly string[];
    readonly skill: InternalResolvedSkill;
  };
  const pool = new Map<string, DepNode>();
  const roots: Array<readonly [string, string]> = [];
  for (const s of orderedRaw) {
    const resolvedRequires = s.requires.map((req) =>
      byUid.has(req) ? req : (nameToUid.get(req) ?? req),
    );
    pool.set(s.uid, { name: s.uid, requires: resolvedRequires, skill: s });
    roots.push([s.pluginId, s.uid]);
  }

  const resolved = requiredSkills(roots, pool);
  const resolvedSkills = resolved.skills.map((node) => ({
    ...node.skill,
    requires: node.requires,
  }));

  const namedSkills = agentNames(resolvedSkills);
  const catalogue = skillCatalogue(namedSkills);
  const lines = catalogueLines(catalogue);

  const entries: EnabledPluginSkillEntry[] = namedSkills.map((s, idx) => ({
    uid: s.uid,
    as: s.as,
    pluginId: s.pluginId,
    name: s.name,
    path: s.path,
    description: s.description,
    after: catalogue[idx]?.after ?? [],
    body: s.body,
    source: s.source,
  }));

  const missingDependencies: Record<string, readonly string[]> = {};
  for (const [missingName, requestedBy] of resolved.missing.entries()) {
    missingDependencies[missingName] = requestedBy;
  }

  const promptParts: string[] = [];
  if (lines.length > 0) {
    promptParts.push(CATALOGUE_HEAD, ...lines);
  }
  if (agentAboutLines.length > 0) {
    promptParts.push('Enabled plugin notes:', ...agentAboutLines);
  }

  return {
    safeMode: false,
    skills: entries,
    catalogue,
    catalogueLines: lines,
    agentAboutLines,
    missingDependencies,
    dependencyCycles: resolved.cycles,
    promptSection: promptParts.length > 0 ? `${promptParts.join('\n')}\n` : '',
  };
}
