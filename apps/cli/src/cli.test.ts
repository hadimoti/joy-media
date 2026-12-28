import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './cli.js';
import {
  SqliteProjectHeadStore,
  readSavedProjectHead,
} from '@joy-media/project-persistence/desktop';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import { CliJoyAgentToolBridge } from './agent/bridge.js';
import { resolveByokConfig } from './agent/provider.js';
import { loadAiProviders } from './utils/config.js';
import { DPAPI_UNAVAILABLE_REASON } from './utils/test-dpapi-availability.js';
import {
  createDefaultProject,
  listProjects,
  loadProject,
  saveProject,
} from './utils/project-loader.js';

const dpapiTest = DPAPI_UNAVAILABLE_REASON === undefined ? it : it.skip;
const dpapiSkipNote = DPAPI_UNAVAILABLE_REASON ? ` (skipped: ${DPAPI_UNAVAILABLE_REASON})` : '';

describe('JOY Media CLI (@joy-media/cli)', () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'joy-cli-test-home-'));
    vi.stubEnv('USERPROFILE', homeDir);
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('APPDATA', join(homeDir, 'AppData', 'Roaming'));
    vi.stubEnv('JOY_MEDIA_HOME', join(homeDir, '.joy-media'));
    vi.stubEnv('JOY_MODELS_DIR', join(homeDir, 'models'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(homeDir, { recursive: true, force: true });
  });
  it('prints help guide on help command and exits 0', async () => {
    const code = await runCli(['help']);
    expect(code).toBe(0);
  });

  it('includes bundled title templates in catalog help', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await runCli(['catalog', '--help'])).toBe(0);
      expect(output.mock.calls.flat().join('\n')).toContain('title and caption templates');
    } finally {
      output.mockRestore();
    }
  });

  it('names the Unsplash Access Key in stock auth help and missing-key guidance', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runCli(['stock', 'auth', 'set', 'unsplash', '--help'])).toBe(0);
      expect(output.mock.calls.flat().join('\n')).toContain(
        'Unsplash, use the Access Key (Client-ID)',
      );

      expect(await runCli(['stock', 'auth', 'set', 'unsplash'])).not.toBe(0);
      expect(errors.mock.calls.flat().join('\n')).toContain(
        'Missing Unsplash Access Key (Client-ID).',
      );

      errors.mockClear();
      expect(await runCli(['stock', 'auth', 'set', 'pexels'])).not.toBe(0);
      expect(errors.mock.calls.flat().join('\n')).toContain('Missing API key.');
      expect(errors.mock.calls.flat().join('\n')).not.toContain('Client-ID');
    } finally {
      output.mockRestore();
      errors.mockRestore();
    }
  });

  it('exposes the versioned read-only operation descriptor as one JSON document', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const code = await runCli(['operations', '--json']);
      expect(code).toBe(0);
      expect(output).toHaveBeenCalledTimes(1);
      const descriptor = JSON.parse(String(output.mock.calls[0]?.[0])) as {
        id: string;
        schemaVersion: number;
        operations: { id: string; availability: { joyCodeCli: string } }[];
        readOnlyCli: { id: string; example: string }[];
      };
      expect(descriptor.id).toBe('joy-media.editor-operation-descriptor');
      expect(descriptor.schemaVersion).toBe(1);
      expect(
        descriptor.operations.find((operation) => operation.id === 'text.setContent')?.availability,
      ).toEqual({
        editor: 'approval-preview',
        joyCodeCli: 'not-supported',
        deterministicCli: 'prepared-native',
      });
      expect(descriptor.readOnlyCli.map(({ id }) => id)).toEqual([
        'look.catalog',
        'project.show',
        'project.open',
        'track.list',
        'timeline.query',
        'graph.inspect',
        'caption.cues',
        'motion.keyframes.opacity',
        'motion.keyframes.transform',
        'appearance.keyframes',
        'transition.keyframes',
        'transition.list',
        'assets.list.audio',
      ]);
    } finally {
      output.mockRestore();
    }
  });

  it('keeps the legacy JSON project-show and audio-asset list envelopes unchanged', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const dbPath = join(homeDir, 'legacy-contract.sqlite3');
    const project = createDefaultProject('Legacy title');
    saveProject(project, { source: 'sqlite', path: dbPath, revision: 0 });
    const library = join(homeDir, 'assets');
    mkdirSync(library, { recursive: true });
    writeFileSync(
      join(library, 'catalog.json'),
      JSON.stringify({
        assets: [
          {
            id: 'audio-legacy',
            kind: 'audio',
            bytes: 1234,
            displayName: 'Music bed',
            relativePath: 'music.wav',
          },
        ],
      }),
    );
    try {
      expect(await runCli(['project', 'show', project.id, '--sqlite-path', dbPath, '--json'])).toBe(
        0,
      );
      const projectShape = JSON.parse(String(stdout.mock.calls.at(-1)?.[0])) as Record<
        string,
        unknown
      >;
      expect(Object.keys(projectShape)).toEqual([
        'id',
        'title',
        'revision',
        'source',
        'path',
        'width',
        'height',
        'frameRate',
        'durationUs',
        'assetCount',
        'tracks',
      ]);
      expect(
        await runCli(['assets', 'list', '--kind', 'audio', '--library', library, '--json']),
      ).toBe(0);
      const assets = JSON.parse(String(output.mock.calls.at(-1)?.[0])) as Record<string, unknown>[];
      expect(assets).toHaveLength(1);
      expect(Object.keys(assets[0]!)).toEqual([
        'id',
        'kind',
        'bytes',
        'displayName',
        'relativePath',
        'absolutePath',
        'fileExists',
      ]);
    } finally {
      output.mockRestore();
      stdout.mockRestore();
    }
  });

  it('preserves typed transition parameter refusals in the versioned machine envelope', async () => {
    const evidence = mkdtempSync(join(tmpdir(), 'joy-transition-machine-evidence-'));
    const database = join(evidence, 'project.sqlite3');
    const projectId = 'transition-machine-error';
    const pair = createEmptyEditorProject({
      projectId,
      title: 'Typed transition refusal',
      now: '2026-11-28T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
      durationUs: 4_000_000,
    });
    const store = new SqliteProjectHeadStore(database);
    try {
      store.commit({
        projectId,
        requestKey: 'seed-transition-error',
        expectedRevision: null,
        policyDigest: 'fixture',
        operationDigest: 'seed-transition-error',
        bundle: {
          timeline: pair.timeline,
          visual: pair.visual,
          lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
        },
      });
    } finally {
      store.close();
    }
    const beforeHead = readSavedProjectHead(database, projectId);
    const beforeBytes = readFileSync(database);
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const args = [
      'edit',
      'prepare',
      'transition.setParam',
      'saved-transition',
      '--param',
      'strength',
      '--param-value',
      'nope',
      '--project',
      projectId,
      '--sqlite-path',
      database,
    ];
    const invoke = async (suffix: string[]) => {
      stdout.mockClear();
      output.mockClear();
      const code = await runCli([...args, ...suffix]);
      const chunks = [
        ...stdout.mock.calls.map((call) => String(call[0])),
        ...output.mock.calls.map((call) => call.map(String).join(' ')),
      ];
      expect(chunks).toHaveLength(1);
      return { code, value: JSON.parse(chunks[0]!) as Record<string, unknown> };
    };
    try {
      const legacy = await invoke(['--json']);
      expect(legacy.code).toBe(2);
      expect(legacy.value).toEqual({
        type: 'error',
        code: 'EDIT_TRANSITION_PARAMETER_INVALID',
        message: 'Supply one finite JSON number.',
      });
      const machine = await invoke([
        '--format',
        'json',
        '--non-interactive',
        '--request-id',
        'transition-invalid-value',
      ]);
      const afterHead = readSavedProjectHead(database, projectId);
      writeFileSync(
        join(evidence, 'actual-responses.json'),
        JSON.stringify({ legacy, machine, beforeHead, afterHead }, null, 2),
        'utf8',
      );
      expect(afterHead).toEqual(beforeHead);
      expect(readFileSync(database)).toEqual(beforeBytes);
      expect(machine.code).toBe(2);
      expect(machine.value.result).toBeUndefined();
      expect(machine.value, 'Retained native evidence: ' + evidence).toMatchObject({
        schemaVersion: 1,
        command: 'edit prepare',
        requestId: 'transition-invalid-value',
        projectId,
        ok: false,
        exitCode: 2,
        error: { code: 'EDIT_TRANSITION_PARAMETER_INVALID', retryable: false },
      });
    } finally {
      stderr.mockRestore();
      output.mockRestore();
      stdout.mockRestore();
    }
  });

  it('runs doctor command successfully', async () => {
    vi.stubEnv('JOY_MEDIA_EDGE_URL', 'off');
    const code = await runCli(['doctor']);
    expect(code).toBe(0);
  });

  it('normalizes BYOK provider configuration', () => {
    const config = resolveByokConfig({
      provider: 'openrouter',
      model: 'anthropic/claude-3.7-sonnet',
      apiKey: 'test-key',
    });
    expect(config.provider).toBe('openrouter');
    expect(config.modelId).toBe('anthropic/claude-3.7-sonnet');
    expect(config.apiKey).toBe('test-key');
  });

  describe('Project Management & Persistence', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'joy-cli-test-'));
    const testDbPath = join(tempDir, 'test-joy.sqlite3');

    it('creates, saves, lists, and loads projects in SQLite', () => {
      const project = createDefaultProject('Automated Test Project');
      expect(project.title).toBe('Automated Test Project');
      expect(project.schemaVersion).toBe(1);

      const rev1 = saveProject(project, {
        source: 'sqlite',
        path: testDbPath,
        revision: 0,
      });
      expect(rev1.revision).toBe(1);

      const list = listProjects(testDbPath);
      expect(list.length).toBe(1);
      expect(list[0]?.id).toBe(project.id);
      expect(list[0]?.title).toBe('Automated Test Project');

      const loaded = loadProject(project.id, testDbPath);
      expect(loaded.project.id).toBe(project.id);
      expect(loaded.revision).toBe(1);
    });

    it('executes project CLI subcommands (list, show, export, import)', async () => {
      const exportFile = join(tempDir, 'exported-project.json');

      const listCode = await runCli(['project', 'list', '--sqlite-path', testDbPath]);
      expect(listCode).toBe(0);

      const projects = listProjects(testDbPath);
      const targetId = projects[0]!.id;

      const showCode = await runCli(['project', 'show', targetId, '--sqlite-path', testDbPath]);
      expect(showCode).toBe(0);

      const exportCode = await runCli([
        'project',
        'export',
        targetId,
        '--output',
        exportFile,
        '--sqlite-path',
        testDbPath,
      ]);
      expect(exportCode).toBe(0);
      expect(existsSync(exportFile)).toBe(true);

      const importCode = await runCli([
        'project',
        'import',
        exportFile,
        '--sqlite-path',
        testDbPath,
      ]);
      expect(importCode).toBe(0);
    });

    it('cleans up temporary database', () => {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Safe on Windows transient locks
      }
    });
  });

  describe('Timeline Direct Manipulation Commands', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'joy-cli-timeline-'));
    const testDbPath = join(tempDir, 'timeline-test.sqlite3');
    const project = createDefaultProject('Timeline Ops Project');
    saveProject(project, { source: 'sqlite', path: testDbPath, revision: 0 });

    it('adds, splits, trims, and removes clips via CLI', async () => {
      // 1. Add clip
      const addCode = await runCli([
        'timeline',
        'add-clip',
        '--project',
        project.id,
        '--track',
        'track-v1',
        '--start',
        '1',
        '--duration',
        '4',
        '--sqlite-path',
        testDbPath,
      ]);
      expect(addCode).toBe(0);

      const loadedAfterAdd = loadProject(project.id, testDbPath);
      const rootTrack = loadedAfterAdd.project.compositions['root']?.tracks[0];
      expect(rootTrack?.clips.length).toBe(1);
      const clipId = rootTrack!.clips[0]!.id;

      // 2. Split clip at 3 seconds
      const splitCode = await runCli([
        'timeline',
        'split',
        '--project',
        project.id,
        '--clip',
        clipId,
        '--at',
        '3',
        '--sqlite-path',
        testDbPath,
      ]);
      expect(splitCode).toBe(0);

      const loadedAfterSplit = loadProject(project.id, testDbPath);
      const trackAfterSplit = loadedAfterSplit.project.compositions['root']?.tracks[0];
      expect(trackAfterSplit?.clips.length).toBe(2);

      // 3. Trim second part
      const splitClip2 = trackAfterSplit!.clips[1]!.id;
      const trimCode = await runCli([
        'timeline',
        'trim',
        '--project',
        project.id,
        '--clip',
        splitClip2,
        '--start',
        '3.5',
        '--duration',
        '1',
        '--sqlite-path',
        testDbPath,
      ]);
      expect(trimCode).toBe(0);

      // 4. Remove first part
      const removeCode = await runCli([
        'timeline',
        'remove-clip',
        '--project',
        project.id,
        '--clip',
        clipId,
        '--sqlite-path',
        testDbPath,
      ]);
      expect(removeCode).toBe(0);

      const loadedFinal = loadProject(project.id, testDbPath);
      const finalClips = loadedFinal.project.compositions['root']?.tracks[0]?.clips;
      expect(finalClips?.length).toBe(1);
    });

    it('cleans up timeline test database', () => {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Safe on Windows transient locks
      }
    });
  });

  describe('Full-Power Joy Agent Tool Bridge', () => {
    it('provides project summary and timeline window inspection', async () => {
      const project = createDefaultProject('Agent Bridge Test Project');
      const bridge = new CliJoyAgentToolBridge(project, 1);

      const summary = (await bridge.readProjectSummary()) as {
        projectId: string;
        clipCount: number;
        tracks: Array<{ id: string }>;
      };
      expect(summary.projectId).toBe(project.id);
      expect(summary.tracks.length).toBe(3);

      const window = (await bridge.readTimelineWindow({ startUs: 0, endUs: 5_000_000 })) as {
        clips: unknown[];
      };
      expect(Array.isArray(window.clips)).toBe(true);
    });

    it('stages and applies proposed timeline operations with rollback safety', async () => {
      const project = {
        ...createDefaultProject('Staged Mutation Test'),
        assets: {
          'asset-video-1': {
            id: 'asset-video-1',
            kind: 'video' as const,
            displayName: 'Fixture video',
          },
        },
      };
      const bridge = new CliJoyAgentToolBridge(project, 1);

      // Propose insert operation
      await bridge.proposeTimelineOperations({
        operations: [
          {
            kind: 'insert',
            id: 'agent-clip-1',
            assetId: 'asset-video-1',
            trackId: 'track-v1',
            startUs: 0,
            durationUs: 3_000_000,
            dependsOn: [],
          },
        ],
      });

      const staged = bridge.getStagedOperations();
      expect(staged.timelineOps.length).toBe(1);

      // Apply staged
      const applyResult = bridge.applyStaged();
      expect(applyResult.appliedCount).toBe(1);
      expect(applyResult.errors.length).toBe(0);

      const v1Clips = applyResult.updatedProject.compositions['root']?.tracks[0]?.clips;
      expect(v1Clips?.length).toBe(1);
      expect(v1Clips?.[0]?.id).toBe('agent-clip-1');
    });
  });

  describe('Multi-API Provider & Model Configuration Commands', () => {
    beforeEach(() => {
      // Adding a provider reads its model list. The test answers that list here, so no DNS lookup is made.
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () =>
          new Response(JSON.stringify({ data: [{ id: 'gateway/model-a' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    dpapiTest(
      `supports adding, listing, selecting, and removing providers via CLI${dpapiSkipNote}`,
      async () => {
        // 1. Add provider
        const addCode = await runCli([
          'agent',
          'provider',
          'add',
          'gateway-test',
          '--url',
          'http://127.0.0.1:1234/v1',
          '--api-key',
          'gateway-test-key-999',
          '--model',
          'gateway/model-a',
        ]);
        expect(addCode).toBe(0);
        expect(fetch).toHaveBeenCalledTimes(1);

        // 2. List providers
        const listCode = await runCli(['agent', 'provider', 'list']);
        expect(listCode).toBe(0);

        // 3. Use provider
        const useCode = await runCli(['agent', 'provider', 'use', 'gateway-test']);
        expect(useCode).toBe(0);

        // 4. Set default model
        const modelSetCode = await runCli(['agent', 'model', 'set', 'gateway/model-b']);
        expect(modelSetCode).toBe(0);

        // 5. Verify resolution with active provider
        const resolved = resolveByokConfig();
        expect(resolved.provider).toBe('custom');
        expect(resolved.baseUrl).toBe('http://127.0.0.1:1234/v1');
        expect(resolved.apiKey).toBe('gateway-test-key-999');
        expect(resolved.modelId).toBe('gateway/model-b');

        // 6. Remove provider
        const removeCode = await runCli(['agent', 'provider', 'remove', 'gateway-test']);
        expect(removeCode).toBe(0);
      },
      15000,
    );

    it('refuses a public custom endpoint until S8 is confirmed, and saves nothing', async () => {
      const code = await runCli([
        'agent',
        'provider',
        'add',
        'public-test',
        '--url',
        'https://gateway.example.test/v1',
        '--api-key',
        'public-test-key-999',
      ]);
      expect(code).toBe(1);
      expect(loadAiProviders()['public-test']).toBeUndefined();
    });

    dpapiTest(
      `saves a public custom endpoint only with the owner consent (S8)${dpapiSkipNote}`,
      async () => {
        const args = [
          'agent',
          'provider',
          'add',
          'consented-test',
          '--url',
          'https://consent.example.test/v1',
          '--api-key',
          'consented-test-key-999',
          '--model',
          'consented/model',
        ];
        expect(await runCli(args)).toBe(1);
        expect(await runCli([...args, '--accept-public-endpoint'])).toBe(0);
        expect(
          resolveByokConfig({ provider: 'consented-test', model: 'consented/model' }),
        ).toMatchObject({
          provider: 'custom',
          baseUrl: 'https://consent.example.test/v1',
          modelId: 'consented/model',
        });
        expect(await runCli(['agent', 'provider', 'remove', 'consented-test'])).toBe(0);
      },
    );

    it('refuses the retired Kilo profile instead of routing requests to it', () => {
      expect(() => resolveByokConfig({ provider: 'kilo' })).toThrow('retired from JOY Media');
    });
  });

  describe('KIT-02-T3 Offline Skills Installer (joy-media skills)', () => {
    const createdRoots: string[] = [];

    afterEach(() => {
      while (createdRoots.length > 0) {
        rmSync(createdRoots.pop()!, { recursive: true, force: true });
      }
    });

    it('lists shipped skills offline with --json', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        expect(await runCli(['skills', 'list', '--json'])).toBe(0);
        const payload = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
          ok: boolean;
          localOnly: boolean;
          skills: Array<{ name: string; files: string[] }>;
        };
        expect(payload.ok).toBe(true);
        expect(payload.localOnly).toBe(true);
        expect(payload.skills.map((entry) => entry.name)).toEqual([
          'joy-media-desktop',
          'joy-media-cli',
          'joy-film-craft',
          'joy-media-assets',
        ]);
        expect(payload.skills[0]?.files).toEqual([
          'NOTICE.md',
          'SKILL.md',
          'TOOLS.md',
          'references/openfilm-html-scenes-and-beat-sync.md',
          'resources/html-scene-payload.schema.json',
          'scripts/validate-scene.mjs',
        ]);
        expect(payload.skills[1]?.files).toEqual(['RECIPES.md', 'SKILL.md']);
        expect(payload.skills[2]?.files).toEqual(['NOTICE.md', 'SKILL.md']);
        expect(payload.skills[3]?.files).toEqual(['SKILL.md', 'TAXONOMY.md']);
      } finally {
        log.mockRestore();
      }
    });

    it('installs both skills offline into <workspace>/.agents/skills with SHA-256 receipts and supports idempotent re-install', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'joy-cli-skills-install-'));
      createdRoots.push(workspace);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        expect(await runCli(['skills', 'install', '--local', '--dir', workspace, '--json'])).toBe(
          0,
        );
        const first = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
          ok: boolean;
          local: boolean;
          workspaceDir: string;
          installed: Array<{
            skill: string;
            destinationDir: string;
            files: Array<{ name: string; path: string; bytes: number; sha256: string }>;
          }>;
        };
        expect(first.ok).toBe(true);
        expect(first.local).toBe(true);
        expect(first.installed.map((item) => item.skill)).toEqual([
          'joy-media-desktop',
          'joy-media-cli',
          'joy-film-craft',
          'joy-media-assets',
        ]);

        const desktopSkillPath = join(
          workspace,
          '.agents',
          'skills',
          'joy-media-desktop',
          'SKILL.md',
        );
        const desktopToolsPath = join(
          workspace,
          '.agents',
          'skills',
          'joy-media-desktop',
          'TOOLS.md',
        );
        const cliSkillPath = join(workspace, '.agents', 'skills', 'joy-media-cli', 'SKILL.md');
        const cliRecipesPath = join(workspace, '.agents', 'skills', 'joy-media-cli', 'RECIPES.md');
        const filmCraftSkillPath = join(
          workspace,
          '.agents',
          'skills',
          'joy-film-craft',
          'SKILL.md',
        );
        const filmCraftNoticePath = join(
          workspace,
          '.agents',
          'skills',
          'joy-film-craft',
          'NOTICE.md',
        );
        const assetsSkillPath = join(
          workspace,
          '.agents',
          'skills',
          'joy-media-assets',
          'SKILL.md',
        );
        const assetsTaxonomyPath = join(
          workspace,
          '.agents',
          'skills',
          'joy-media-assets',
          'TAXONOMY.md',
        );
        expect(existsSync(desktopSkillPath)).toBe(true);
        expect(existsSync(desktopToolsPath)).toBe(true);
        expect(existsSync(cliSkillPath)).toBe(true);
        expect(existsSync(cliRecipesPath)).toBe(true);
        expect(existsSync(filmCraftSkillPath)).toBe(true);
        expect(existsSync(filmCraftNoticePath)).toBe(true);
        expect(existsSync(assetsSkillPath)).toBe(true);
        expect(existsSync(assetsTaxonomyPath)).toBe(true);
        expect(readFileSync(desktopSkillPath, 'utf8')).toContain('joy_edit');
        expect(readFileSync(desktopToolsPath, 'utf8')).toContain('joy_render');

        // Idempotent overwrite keeps exact SHA-256 hashes
        expect(
          await runCli([
            'skills',
            'install',
            '--local',
            '--dir',
            workspace,
            '--skill',
            'joy-media-desktop',
            '--json',
          ]),
        ).toBe(0);
        const second = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as typeof first;
        expect(second.installed).toHaveLength(1);
        expect(second.installed[0]?.files).toEqual(first.installed[0]?.files);
      } finally {
        log.mockRestore();
      }
    });

    it('fails closed when --local is omitted, when remote URLs or invalid --skill slugs are passed, or when symlink escape exists', async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'joy-cli-skills-guard-'));
      createdRoots.push(workspace);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        expect(await runCli(['skills', 'install', '--dir', workspace, '--json'])).toBe(2);
        expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
          ok: false,
          code: 'LOCAL_ONLY_REQUIRED',
        });

        expect(
          await runCli([
            'skills',
            'install',
            '--local',
            '--dir',
            workspace,
            '--skill',
            '../escape',
            '--json',
          ]),
        ).toBe(2);
        expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
          ok: false,
          code: 'INVALID_SKILL_NAME',
        });

        expect(
          await runCli([
            'skills',
            'install',
            '--local',
            'https://example.invalid/skill.zip',
            '--dir',
            workspace,
            '--json',
          ]),
        ).toBe(2);
        expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
          ok: false,
          code: 'LOCAL_ONLY_REQUIRED',
        });

        expect(
          await runCli(['skills', 'install', '--local', '--dir', `${workspace}/../up`, '--json']),
        ).toBe(2);
        expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
          ok: false,
          code: 'PATH_TRAVERSAL_REJECTED',
        });

        const { symlinkSync } = await import('node:fs');
        const outsideTarget = mkdtempSync(join(tmpdir(), 'joy-cli-skills-outside-'));
        createdRoots.push(outsideTarget);
        mkdirSync(join(workspace, '.agents'), { recursive: true });
        let symlinkCreated = false;
        try {
          symlinkSync(
            outsideTarget,
            join(workspace, '.agents', 'skills'),
            process.platform === 'win32' ? 'junction' : 'dir',
          );
          symlinkCreated = true;
        } catch {
          symlinkCreated = false;
        }
        if (symlinkCreated) {
          expect(await runCli(['skills', 'install', '--local', '--dir', workspace, '--json'])).toBe(
            1,
          );
          expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
            ok: false,
            code: 'SYMLINK_NOT_ALLOWED',
          });
        }
      } finally {
        err.mockRestore();
        log.mockRestore();
      }
    });
  });

  describe('v1.2.3 CLI surfaces (compact inspect, top-level speech, scene validate, fresh bundle dispatch)', () => {
    it('supports project inspect --compact [--budget 4k|standard] preserving Persian ZWNJ and enforcing byte ceilings', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'joy-cli-compact-'));
      const dbPath = join(workDir, 'compact.sqlite3');
      const projectId = 'proj-compact-fa';
      const pair = createEmptyEditorProject({
        projectId,
        title: 'Compact Grounding',
        now: '2026-12-27T00:00:00Z',
        width: 1080,
        height: 1920,
        fps: 30,
        durationUs: 6_000_000,
      });
      const zwnjText = 'استودیو جوی می‌سازد و می‌درخشد';
      const visualWithText = {
        ...pair.visual,
        visualObjects: {
          ...pair.visual.visualObjects,
          'obj-fa-1': {
            id: 'obj-fa-1',
            kind: 'text' as const,
            text: zwnjText,
            transform: {
              x: 0,
              y: 0,
              scaleX: 1,
              scaleY: 1,
              rotationDeg: 0,
              opacity: 1,
              crop: { left: 0, top: 0, right: 0, bottom: 0 },
            },
          },
        },
        pluginData: {
          ...pair.visual.pluginData,
          'joy.clipObjects': { 'clip-fa-1': 'obj-fa-1' },
          'joy.timelineElementKinds': { 'clip-fa-1': 'text' },
        },
      };
      const tlRoot = pair.timeline.compositions[pair.timeline.rootCompositionId]!;
      const timelineWithClip = {
        ...pair.timeline,
        compositions: {
          ...pair.timeline.compositions,
          [pair.timeline.rootCompositionId]: {
            ...tlRoot,
            tracks: [
              {
                id: 'track-v1',
                kind: 'video' as const,
                name: 'V1',
                family: 'visual' as const,
                order: 0,
                enabled: true,
                locked: false,
                clips: [
                  {
                    id: 'clip-fa-1',
                    kind: 'video' as const,
                    assetId: 'text-placeholder',
                    startUs: 0,
                    durationUs: 3_000_000,
                    sourceInUs: 0,
                  },
                ],
              },
            ],
          },
        },
      };

      const store = new SqliteProjectHeadStore(dbPath);
      try {
        store.commit({
          projectId,
          expectedRevision: null,
          requestKey: 'seed-compact',
          policyDigest: 'fixture',
          operationDigest: 'seed-compact',
          bundle: {
            timeline: timelineWithClip,
            visual: visualWithText,
            lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
          },
        });
      } finally {
        store.close();
      }

      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        // 1. JSON mode with --compact --budget 4k
        expect(
          await runCli([
            'project',
            'inspect',
            projectId,
            '--compact',
            '--budget',
            '4k',
            '--sqlite-path',
            dbPath,
            '--json',
          ]),
        ).toBe(0);
        const jsonPayload = JSON.parse(String(stdout.mock.calls.at(-1)?.[0])) as {
          compactGrounding: string;
        };
        expect(typeof jsonPayload.compactGrounding).toBe('string');
        expect(Buffer.byteLength(jsonPayload.compactGrounding, 'utf8')).toBeLessThanOrEqual(560);
        expect(jsonPayload.compactGrounding).toContain('clip-fa-1@0.00..3.00s');
        expect(jsonPayload.compactGrounding).toContain('\u200c');

        // 2. Human mode prints compactGrounding directly
        log.mockClear();
        expect(
          await runCli([
            'project',
            'inspect',
            projectId,
            '--compact',
            '--budget',
            'standard',
            '--sqlite-path',
            dbPath,
          ]),
        ).toBe(0);
        const humanCompact = String(log.mock.calls.at(-1)?.[0]);
        expect(humanCompact).toContain('COMP: 1080x1920@30fps');
        expect(Buffer.byteLength(humanCompact, 'utf8')).toBeLessThanOrEqual(1100);

        // 3. Invalid --budget or --budget without --compact fails with exit 2
        expect(
          await runCli([
            'project',
            'inspect',
            projectId,
            '--compact',
            '--budget',
            'huge',
            '--sqlite-path',
            dbPath,
          ]),
        ).toBe(2);
        expect(
          await runCli([
            'project',
            'inspect',
            projectId,
            '--budget',
            '4k',
            '--sqlite-path',
            dbPath,
          ]),
        ).toBe(2);
      } finally {
        err.mockRestore();
        log.mockRestore();
        stdout.mockRestore();
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    it('routes top-level joy-media speech status (legacy --json and machine --format json) and speech --help', async () => {
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        expect(await runCli(['speech', '--help'])).toBe(0);
        expect(log.mock.calls.flat().join('\n')).toContain('joy-media speech <status|presets|');

        log.mockClear();
        expect(await runCli(['speech', 'status', '--json'])).toBe(0);
        const legacyStatus = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
          schemaVersion: number;
          kind: string;
        };
        expect(legacyStatus.schemaVersion).toBe(1);
        expect(legacyStatus.kind).toBe('speech-capability-status');

        stdout.mockClear();
        expect(await runCli(['speech', 'status', '--format', 'json'])).toBe(0);
        const machineStatus = JSON.parse(String(stdout.mock.calls.at(-1)?.[0])) as {
          ok: boolean;
          command: string;
          result: { kind: string };
        };
        expect(machineStatus.ok).toBe(true);
        expect(machineStatus.command).toBe('speech status');
        expect(machineStatus.result.kind).toBe('speech-capability-status');
      } finally {
        log.mockRestore();
        stdout.mockRestore();
      }
    });

    it('dispatches fresh dist/joy-media-bundle.mjs from bin/joy-media.mjs and falls back when stale or JOY_MEDIA_CLI_UNBUNDLED=1', async () => {
      const { spawnSync } = await import('node:child_process');
      const { copyFileSync, utimesSync } = await import('node:fs');
      const { fileURLToPath } = await import('node:url');
      const realLauncher = fileURLToPath(new URL('../bin/joy-media.mjs', import.meta.url));
      const sandbox = mkdtempSync(join(tmpdir(), 'joy-bin-dispatch-'));
      try {
        mkdirSync(join(sandbox, 'bin'), { recursive: true });
        mkdirSync(join(sandbox, 'dist'), { recursive: true });
        const launcher = join(sandbox, 'bin', 'joy-media.mjs');
        copyFileSync(realLauncher, launcher);
        const bundlePath = join(sandbox, 'dist', 'joy-media-bundle.mjs');
        const binPath = join(sandbox, 'dist', 'bin.js');
        const tsbuildPath = join(sandbox, 'tsconfig.tsbuildinfo');

        writeFileSync(bundlePath, 'console.log("USED_BUNDLE");\n', 'utf8');
        writeFileSync(binPath, 'console.log("USED_UNBUNDLED");\n', 'utf8');
        writeFileSync(tsbuildPath, '{}', 'utf8');

        const older = new Date(Date.now() - 10_000);
        const newer = new Date(Date.now());

        // 1. Fresh bundle wins
        utimesSync(binPath, older, older);
        utimesSync(tsbuildPath, older, older);
        utimesSync(bundlePath, newer, newer);
        const freshRes = spawnSync(process.execPath, [launcher], {
          encoding: 'utf8',
          env: { ...process.env, JOY_MEDIA_CLI_UNBUNDLED: undefined },
        });
        expect(freshRes.status, freshRes.stderr).toBe(0);
        expect(freshRes.stdout.trim()).toBe('USED_BUNDLE');

        // 2. Escape hatch JOY_MEDIA_CLI_UNBUNDLED=1 forces dist/bin.js
        const unbundledRes = spawnSync(process.execPath, [launcher], {
          encoding: 'utf8',
          env: { ...process.env, JOY_MEDIA_CLI_UNBUNDLED: '1' },
        });
        expect(unbundledRes.status, unbundledRes.stderr).toBe(0);
        expect(unbundledRes.stdout.trim()).toBe('USED_UNBUNDLED');

        // 3. Stale bundle (older than tsconfig.tsbuildinfo) falls back to dist/bin.js
        utimesSync(bundlePath, older, older);
        utimesSync(tsbuildPath, newer, newer);
        const staleRes = spawnSync(process.execPath, [launcher], {
          encoding: 'utf8',
          env: { ...process.env, JOY_MEDIA_CLI_UNBUNDLED: undefined },
        });
        expect(staleRes.status, staleRes.stderr).toBe(0);
        expect(staleRes.stdout.trim()).toBe('USED_UNBUNDLED');
      } finally {
        rmSync(sandbox, { recursive: true, force: true });
      }
    });
  });
});
