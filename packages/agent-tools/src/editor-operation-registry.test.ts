import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  JOY_CODE_OPERATION_KINDS,
  JOY_CODE_PLAN_LIMITS,
  JOY_MCP_ONLY_OPERATION_KINDS,
} from './joy-code-plan.js';
import {
  JOY_EDITOR_OPERATION_DEFINITIONS,
  JOY_MCP_OPERATION_DEFINITIONS,
  createModelVisibleJoyCodeProposalParameters,
  getJoyEditorOperationDefinition,
  listModelVisibleJoyCodeOperationKinds,
  listModelVisibleJoyEditorOperationDefinitions,
} from './editor-operation-registry.js';
import type { JoyEditorOperationDefinition } from './editor-operation-definition.js';
import type { JsonSchema } from './types.js';
import {
  createJoyEditorOperationDescriptor,
  listJoyOperationSurfaces,
  listJoyPreparedCliOperations,
} from './editor-operation-descriptor.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readRepo = (path: string): string => readFileSync(join(repoRoot, path), 'utf8');

describe('JOY editor operation registry', () => {
  it('OPS-02-T1 derives one parity row per registered id for every surface', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    const surfaces = listJoyOperationSurfaces();
    const ids = surfaces.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      ...descriptor.operations.map(({ id }) => id),
      ...descriptor.nativeOnlyCli.map(({ id }) => id),
    ]);
    for (const operation of descriptor.operations) {
      expect(surfaces.find(({ id }) => id === operation.id)).toMatchObject({
        editor: operation.availability.editor,
        deterministicCli: operation.availability.deterministicCli,
        terminalStudio: operation.preparedCli?.terminalStudio === 'listed',
      });
    }
    // Terminal Studio can only list routes the deterministic CLI prepares.
    const studio = listJoyPreparedCliOperations().map(({ id }) => id);
    expect(surfaces.filter(({ terminalStudio }) => terminalStudio).map(({ id }) => id)).toEqual(
      studio,
    );
    for (const id of studio)
      expect(surfaces.find((row) => row.id === id)?.deterministicCli).toBe('prepared-native');
  });

  it('OPS-02-T1 binds Desktop menus to the same prepared CLI routes', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    const desktop = listJoyOperationSurfaces().filter((row) => row.desktop !== undefined);
    expect(desktop.map(({ id, desktop: menu }) => [id, menu])).toEqual([
      ['text.insertTemplate', 'file.savedProjectTitle'],
      ['timeline.setTrackLabelColor', 'file.applyCliEditPlan'],
    ]);
    expect(
      descriptor.operations.find(({ id }) => id === 'text.insertTemplate')?.preparedCli,
    ).toMatchObject({
      prepare: expect.stringContaining('edit prepare text.insertTemplate'),
      desktop: { ipc: 'paired-title-action', verbs: ['prepare', 'apply', 'undo'] },
    });
    expect(
      descriptor.nativeOnlyCli.find(({ id }) => id === 'timeline.setTrackLabelColor')?.preparedCli,
    ).toMatchObject({
      terminalStudio: 'not-listed',
      desktop: { ipc: 'prepared-plan-import', verbs: ['apply'] },
    });
    for (const { desktop: menu } of desktop) {
      expect(menu).toBeDefined();
      expect(readRepo('apps/editor-web/src/app-menu.ts')).toContain(`id: '${menu}'`);
    }
    // The Desktop main-process handlers named by the descriptor really own those kinds.
    expect(readRepo('apps/desktop/src/main/prepared-plan-import.ts')).toContain(
      'validatePreparedTrackColorPlan',
    );
    expect(readRepo('apps/desktop/src/main/paired-title-action.ts')).toContain(
      "'text.insertTemplate'",
    );
  });

  it('OPS-02-T1 keeps every prepared-native id handled by the CLI edit sources', () => {
    const commandDir = join(repoRoot, 'apps', 'cli', 'src', 'commands');
    const cliSource = readdirSync(commandDir)
      .filter((name) => name.endsWith('.ts') && !name.includes('.test.'))
      .map((name) => readFileSync(join(commandDir, name), 'utf8'))
      .join('\n');
    const missing = listJoyOperationSurfaces()
      .filter(({ deterministicCli }) => deterministicCli === 'prepared-native')
      .map(({ id }) => id)
      .filter((id) => !cliSource.includes(`'${id}'`));
    expect(missing).toEqual([]);
  });

  it('projects Studio prepared operations from the same routes exposed by the descriptor', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    const routes = [...descriptor.operations, ...descriptor.nativeOnlyCli].filter(
      (entry) => entry.preparedCli?.terminalStudio === 'listed',
    );
    const studio = listJoyPreparedCliOperations();
    expect(new Set(studio.map(({ id }) => id)).size).toBe(studio.length);
    expect(studio.map(({ id }) => id)).toEqual(routes.map(({ id }) => id));
    for (const { id, usage } of studio) {
      const route = routes.find((entry) => entry.id === id)?.preparedCli;
      expect(route?.prepare).toBe(
        `joy-media edit prepare ${id} ${usage} --project <catalog-id> --json`,
      );
      expect(route).toMatchObject({
        planVersion: 1,
        scope: 'saved-native-project',
        terminalStudio: 'listed',
      });
      expect(route?.apply).toContain('edit apply <plan.json>');
      expect(route?.undo).toContain('edit undo <plan.json>');
    }
    expect(
      descriptor.operations.find(({ id }) => id === 'timeline.splitClip')?.availability.joyCodeCli,
    ).toBe('not-supported');
    expect(
      descriptor.nativeOnlyCli.find(({ id }) => id === 'timeline.setTrackLabelColor')?.preparedCli,
    ).toMatchObject({ terminalStudio: 'not-listed' });
    expect(studio.some(({ id }) => id === 'timeline.setTrackLabelColor')).toBe(false);
    expect(
      descriptor.operations.find(({ id }) => id === 'caption.setTemplate')?.preparedCli,
    ).toBeUndefined();
    expect(studio.some(({ id }) => id === 'caption.setTemplate')).toBe(false);
  });
  it('covers every operation accepted by the plan validator while isolating MCP-only operations', () => {
    expect(new Set(JOY_EDITOR_OPERATION_DEFINITIONS.map((definition) => definition.kind))).toEqual(
      new Set(JOY_CODE_OPERATION_KINDS),
    );
    expect(JOY_CODE_OPERATION_KINDS as readonly string[]).not.toContain('stock.importAndPlace');
    expect(
      JOY_EDITOR_OPERATION_DEFINITIONS.some((d) => (d.kind as string) === 'stock.importAndPlace'),
    ).toBe(false);
    expect(JOY_MCP_ONLY_OPERATION_KINDS).toEqual([
      'stock.importAndPlace',
      'text.setStyle',
      'timeline.addTrack',
      'visualObject.remove',
    ]);
    expect(JOY_MCP_OPERATION_DEFINITIONS.some((d) => d.kind === 'stock.importAndPlace')).toBe(true);
    expect(JOY_MCP_OPERATION_DEFINITIONS.some((d) => d.kind === 'text.setStyle')).toBe(true);
    expect(JOY_MCP_OPERATION_DEFINITIONS.some((d) => d.kind === 'timeline.addTrack')).toBe(true);
  });

  it('describes keyframe operations as source-backed reversible editor work', () => {
    expect(getJoyEditorOperationDefinition('motion.setKeyframe')).toMatchObject({
      access: 'reversible-edit',
      evidence: {
        status: 'verified',
        source: 'apps/editor-web/src/joy-code-compound-compiler.ts',
      },
      requiredFields: expect.arrayContaining(['binding', 'key']),
    });
    expect(getJoyEditorOperationDefinition('motion.removeKeyframe')).toMatchObject({
      access: 'reversible-edit',
      evidence: {
        status: 'verified',
        source: 'apps/editor-web/src/joy-code-compound-compiler.ts',
      },
      requiredFields: expect.arrayContaining(['binding', 'timeUs']),
    });
  });

  it('derives model-visible operation schemas and proposal parameters from verified definitions', () => {
    const visibleDefinitions = listModelVisibleJoyEditorOperationDefinitions();
    const visibleKinds = listModelVisibleJoyCodeOperationKinds();
    expect(visibleDefinitions).toEqual(JOY_EDITOR_OPERATION_DEFINITIONS);
    expect(visibleKinds).toEqual(JOY_CODE_OPERATION_KINDS);
    expect(visibleDefinitions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          modelInputSchema: expect.objectContaining({
            type: 'object',
            additionalProperties: false,
          }),
        }),
      ]),
    );

    const parameters = createModelVisibleJoyCodeProposalParameters();
    if (parameters === undefined)
      throw new Error('verified catalog unexpectedly has no proposal schema');
    expect(parameters).toMatchObject({
      type: 'object',
      required: ['summary', 'operations'],
      additionalProperties: false,
    });
    const operations = (parameters.properties as Record<string, unknown>).operations as {
      readonly maxItems?: unknown;
      readonly items?: { readonly oneOf?: readonly JsonSchema[] };
    };
    expect(operations.maxItems).toBe(JOY_CODE_PLAN_LIMITS.operations);
    expect(
      operations.items?.oneOf?.map(
        (schema) =>
          ((schema.properties as Record<string, unknown>).kind as { readonly const?: unknown })
            .const,
      ),
    ).toEqual(JOY_CODE_OPERATION_KINDS);

    const hiddenDefinition: JoyEditorOperationDefinition = {
      ...JOY_EDITOR_OPERATION_DEFINITIONS[0]!,
      evidence: {
        ...JOY_EDITOR_OPERATION_DEFINITIONS[0]!.evidence,
        status: 'unsupported',
        tests: [],
      },
    };
    expect(listModelVisibleJoyEditorOperationDefinitions([hiddenDefinition])).toEqual([]);
    expect(listModelVisibleJoyCodeOperationKinds([hiddenDefinition])).toEqual([]);
    expect(createModelVisibleJoyCodeProposalParameters([hiddenDefinition])).toBeUndefined();
  });
});
