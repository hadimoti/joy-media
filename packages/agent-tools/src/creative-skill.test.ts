import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import {
  resolveCreativeSkillAvailability,
  validateCreativeSkillManifest,
} from './creative-skill.js';
import { CREATIVE_SKILLS, getCreativeSkill } from './creative-skills.js';
import { JOY_EDITOR_OPERATION_DEFINITIONS } from './editor-operation-registry.js';

describe('creative skill manifests', () => {
  const fullRuntime = {
    capabilities: [
      'project-context',
      'canonical-prepare',
      'preview',
      'approval',
      'source-observation',
      'evidence-coverage',
      'bounded-source-moment',
      'transcript-evidence',
      'audio-analysis',
      'audio-mix',
      'rtl-text',
      'composition-capture',
      'encoded-output-verification',
    ] as const,
    operationDefinitions: JOY_EDITOR_OPERATION_DEFINITIONS,
  };

  it('ships a bounded recipe for every R1 creative procedure', () => {
    expect(CREATIVE_SKILLS.map((skill) => skill.id)).toEqual([
      'creative-brief',
      'watch-and-map',
      'find-moment',
      'build-rough-cut',
      'title-and-caption-polish',
      'motion-and-transition-polish',
      'audio-balance',
      'verify-deliverable',
      'film-craft',
    ]);
    for (const skill of CREATIVE_SKILLS) {
      expect(validateCreativeSkillManifest(skill)).toEqual({ valid: true, errors: [] });
      expect(skill.procedure.length).toBeGreaterThan(0);
      expect(skill.postconditions.length).toBeGreaterThan(0);
      expect(skill.fixtureIds.length).toBeGreaterThan(0);
    }
  });

  it('only advertises a recipe after its source-backed operations and runtime capabilities exist', () => {
    const title = getCreativeSkill('title-and-caption-polish');
    expect(title).toBeDefined();
    const available = resolveCreativeSkillAvailability(fullRuntime);
    expect(available.find((item) => item.skill.id === 'title-and-caption-polish')).toMatchObject({
      available: true,
      missingOperations: [],
      missingCapabilities: [],
    });

    const withoutCaptionOperation = resolveCreativeSkillAvailability({
      ...fullRuntime,
      operationDefinitions: JOY_EDITOR_OPERATION_DEFINITIONS.map((definition) =>
        definition.kind === 'caption.setSegmentText'
          ? { ...definition, evidence: { ...definition.evidence, status: 'unsupported' as const } }
          : definition,
      ),
    });
    expect(
      withoutCaptionOperation.find((item) => item.skill.id === 'title-and-caption-polish'),
    ).toMatchObject({
      available: false,
      missingOperations: ['caption.setSegmentText'],
    });
  });

  it('keeps Find Moment unavailable without a bounded cited moment capability', () => {
    const unavailable = resolveCreativeSkillAvailability({
      ...fullRuntime,
      capabilities: fullRuntime.capabilities.filter(
        (capability) => capability !== 'bounded-source-moment',
      ),
    });
    expect(unavailable.find((item) => item.skill.id === 'find-moment')).toMatchObject({
      available: false,
      missingCapabilities: ['bounded-source-moment'],
    });
    const available = resolveCreativeSkillAvailability({
      ...fullRuntime,
      capabilities: [...fullRuntime.capabilities, 'bounded-source-moment'],
    });
    expect(available.find((item) => item.skill.id === 'find-moment')).toMatchObject({
      available: true,
      missingCapabilities: [],
    });
  });

  it('keeps audio balance unavailable until a real audio-mix adapter is present', () => {
    const unavailable = resolveCreativeSkillAvailability({
      ...fullRuntime,
      capabilities: fullRuntime.capabilities.filter((capability) => capability !== 'audio-mix'),
    });
    expect(unavailable.find((item) => item.skill.id === 'audio-balance')).toMatchObject({
      available: false,
      missingCapabilities: ['audio-mix'],
    });
  });

  it('rejects a manifest that tries to hide an unsupported operation or unsafe remote capability', () => {
    const base = getCreativeSkill('build-rough-cut');
    if (base === undefined) throw new Error('missing fixture skill');
    expect(
      validateCreativeSkillManifest({
        ...base,
        requiredOperationKinds: ['audio.fakeMix' as never],
      }),
    ).toMatchObject({ valid: false });
    expect(
      validateCreativeSkillManifest({
        ...base,
        title: 'Upload raw video to https://example.invalid',
      }),
    ).toMatchObject({ valid: false });
  });
});

import {
  JOY_MCP_SUPPORTED_PROTOCOL_VERSIONS,
  JOY_MCP_TOOL_NAMES,
  createJoyMcpServer,
  type JoyMcpHostAdapter,
} from './mcp-server.js';

describe('JOY Media Desktop skill documentation', () => {
  it('documents every live MCP tool, workspace states, CAS revision safety, window binding, and honest verification', async () => {
    const skill = await readFile(
      new URL('../../../skills/joy-media-desktop/SKILL.md', import.meta.url),
      'utf8',
    );
    const toolsDoc = await readFile(
      new URL('../../../skills/joy-media-desktop/TOOLS.md', import.meta.url),
      'utf8',
    );
    const combined = `${skill}\n${toolsDoc}`;

    expect(skill).toMatch(/^---\s*\r?\nname:\s*joy-media-desktop\b/u);
    expect(skill).toContain('./TOOLS.md');

    const stubAdapter = {
      hostVersion: '1.1.4',
      available: true,
      allowedProjectRoots: [],
      allowedOutputRoots: [],
    } as unknown as JoyMcpHostAdapter;
    const serverTools = createJoyMcpServer(stubAdapter)
      .listTools()
      .map((tool) => tool.name);

    expect(serverTools).toEqual(JOY_MCP_TOOL_NAMES);
    expect(JOY_MCP_TOOL_NAMES).toEqual([
      'joy_capabilities',
      'joy_project_open',
      'joy_project_inspect',
      'joy_targets_discover',
      'joy_edit',
      'joy_undo',
      'joy_render',
      'joy_job_cancel',
      'joy_list_operations',
    ]);

    for (const toolName of JOY_MCP_TOOL_NAMES) {
      expect(skill).toContain(`\`${toolName}\``);
      expect(toolsDoc).toContain(`\`${toolName}\``);
    }

    for (const protocolVersion of JOY_MCP_SUPPORTED_PROTOCOL_VERSIONS) {
      expect(skill).toContain(protocolVersion);
      expect(toolsDoc).toContain(protocolVersion);
    }

    for (const state of ['Unavailable', 'Observed', 'Writable', 'Conflict']) {
      expect(skill).toContain(state);
    }

    expect(combined).toContain('windowId');
    expect(combined).toContain('expectedRevision');
    expect(combined).toContain('idempotencyKey');
    expect(combined).toContain('REVISION_CONFLICT');
    expect(combined).toContain('actualRevision');
    expect(combined).toContain('IDEMPOTENCY_CONFLICT');
    expect(combined).toContain('--projects-root');
    expect(combined).toContain('--output-root');
    expect(combined).toContain('--sqlite-path');
    expect(combined).toContain('mcpExecution: not-supported');
    expect(skill).toContain('#000000');
    expect(skill).toContain('#262626');
    expect(skill).toContain('#191919');
    expect(skill).toContain('dir="auto"');
    expect(skill).toContain('U+200C');
    expect(skill).toContain('Never overwrite, rename, or delete imported source media');
    expect(skill).toContain('ffprobe');
    expect(skill).toContain('joy-media verify export');
    expect(skill).toContain('%APPDATA%\\@joy-media');
  });

  it('ships joy-film-craft under Apache-2.0 attribution with zero starter scene templates', async () => {
    const filmCraftSkill = await readFile(
      new URL('../../../skills/joy-film-craft/SKILL.md', import.meta.url),
      'utf8',
    );
    const filmCraftNotice = await readFile(
      new URL('../../../skills/joy-film-craft/NOTICE.md', import.meta.url),
      'utf8',
    );
    const notices = await readFile(
      new URL('../../../THIRD_PARTY_NOTICES.md', import.meta.url),
      'utf8',
    );

    const lines = filmCraftSkill.replace(/\r?\n$/u, '').split(/\r?\n/u);
    expect(lines.length).toBeLessThanOrEqual(60);
    expect(filmCraftSkill).toMatch(/^---\s*\r?\nname:\s*joy-film-craft\b/u);
    expect(filmCraftSkill).toContain('license: Apache-2.0');
    expect(filmCraftSkill).toContain('U+200C');
    expect(filmCraftNotice).toContain('Apache-2.0');
    expect(filmCraftNotice).toContain('make-the-film');
    expect(notices).toContain('make-the-film');
    expect(notices).toContain('Apache-2.0');

    const forbiddenPattern = /\b(?:lamp|light\s+switch|flips?\s+switch|starter\s+scene)\b/iu;
    expect(filmCraftSkill).not.toMatch(forbiddenPattern);
    for (const skill of CREATIVE_SKILLS) {
      expect(JSON.stringify(skill)).not.toMatch(forbiddenPattern);
    }
    const filmCraftManifest = getCreativeSkill('film-craft');
    expect(filmCraftManifest?.budget.maxRepairProposals).toBe(1);
    expect(filmCraftManifest?.requiredOperationKinds).toEqual(
      expect.arrayContaining([
        'scene.importAndPlace',
        'scene.placePreset',
        'caption.setSegmentText',
      ]),
    );
  });
});
