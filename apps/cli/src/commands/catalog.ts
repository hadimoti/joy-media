import { JOY_CAPTION_TEMPLATES } from '@joy-media/captions-core';
import { BUILT_IN_LOOK_PACKS, JOY_MOTION_PRESETS } from '@joy-media/motion-core';
import { CONTENT_FONT_CATALOG, TEXT_TEMPLATES } from '@joy-media/project-schema';
import type { CliFlags } from '../cli.js';
import { CommandFailure, emitJson, reportFailure, usageFailure } from '../utils/project-loader.js';

const catalog = {
  fonts: CONTENT_FONT_CATALOG.map((font) => ({
    id: font.family,
    name: font.label,
    scripts: font.scripts,
    weights: font.weights,
    license: font.license,
    source: font.source,
    bundled: font.bundled,
    entryPoint: 'Desktop text and caption font picker',
  })),
  titles: TEXT_TEMPLATES.map((template) => ({
    id: template.id,
    name: template.label,
    description: template.description,
    category: template.category,
    style: template.style,
    entryPoint: 'Desktop Text panel and CLI text.insertTemplate',
  })),
  captions: JOY_CAPTION_TEMPLATES.map((template) => ({
    id: template.id,
    name: template.name,
    version: template.version,
    style: template,
    entryPoint: 'Desktop Captions panel',
  })),
  motion: JOY_MOTION_PRESETS.map((preset) => ({
    id: preset.id,
    name: preset.name,
    description: preset.description,
    channels: preset.channels,
    entryPoint: 'Desktop Motion panel',
  })),
  looks: BUILT_IN_LOOK_PACKS.map((look) => ({
    id: look.id,
    name: look.title,
    version: look.version,
    description: look.description,
    requiredFonts: look.requiredFonts,
    requiredOperationKinds: look.requiredOperationKinds,
    entryPoint: 'Desktop Looks panel',
  })),
};

type Family = keyof typeof catalog;

function catalogFamily(value: string | undefined): value is Family {
  return value !== undefined && Object.hasOwn(catalog, value);
}

/** Reports metadata from the same fixed local registries used by the editor. */
export function handleCatalogCommand(args: string[], flags: CliFlags): number {
  try {
    const [action = 'list', family, id] = args;
    if (action === 'list' && args.length <= 2) {
      if (family === undefined) {
        const families = (Object.keys(catalog) as Family[]).map((kind) => ({
          id: kind,
          count: catalog[kind].length,
        }));
        if (flags.json) emitJson({ schemaVersion: 1, kind: 'catalog-families', families });
        else for (const entry of families) console.log(`${entry.id} (${entry.count})`);
        return 0;
      }
      if (!catalogFamily(family)) throw unknownCatalog();
      const entries = catalog[family].map(({ id, name, entryPoint }) => ({ id, name, entryPoint }));
      if (flags.json) emitJson({ schemaVersion: 1, kind: 'catalog-list', family, entries });
      else for (const entry of entries) console.log(`${entry.id} · ${entry.name}`);
      return 0;
    }
    if (action !== 'show' || args.length !== 3 || !id?.trim())
      throw usageFailure('Use catalog list [family] or catalog show <family> <id>.');
    if (!catalogFamily(family)) throw unknownCatalog();
    const entry = catalog[family].find((candidate) => candidate.id === id);
    if (entry === undefined) throw unknownCatalog();
    if (flags.json) emitJson({ schemaVersion: 1, kind: 'catalog-entry', family, entry });
    else console.log(JSON.stringify(entry, null, 2));
    return 0;
  } catch (error) {
    return reportFailure(error, flags.json, 'catalog');
  }
}

function unknownCatalog(): CommandFailure {
  return new CommandFailure('CATALOG_ENTRY_NOT_FOUND', 'The catalog family or entry is unknown.');
}
