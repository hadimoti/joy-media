import { describe, expect, it } from 'vitest';
import {
  JOY_EDITOR_OPERATION_DEFINITIONS,
  JOY_MCP_OPERATION_DEFINITIONS,
} from './editor-operation-registry.js';
import { createJoyEditorOperationDescriptor } from './editor-operation-descriptor.js';
import type { EditorContext } from './context.js';
import { discoverReadOnlyClipTargets } from './read-only-target-discovery.js';
import {
  JOY_MCP_ERROR_CODES,
  JOY_MCP_HOST_VERSION,
  JOY_MCP_MAX_MESSAGE_BYTES,
  createJoyMcpServer,
  type JoyMcpHostAdapter,
} from './mcp-server.js';

describe('bounded read-only target discovery', () => {
  const clips = [
    {
      id: 'clip-1',
      compositionId: 'root',
      trackId: 'track-1',
      kind: 'video' as const,
      startUs: 0,
      durationUs: 10,
      source: 'C:\\private\\media.mp4',
      name: 'private',
    },
    {
      id: 'clip-2',
      compositionId: 'root',
      trackId: 'track-1',
      kind: 'caption' as const,
      startUs: 10,
      durationUs: 10,
    },
  ];
  const context = {
    query: { clips },
    dispatch: {
      dispatchTimeline: () => {
        throw new Error('write attempted');
      },
    },
  } as unknown as EditorContext;

  it('returns only bounded IDs and types, with pagination and no project paths or writes', () => {
    expect(discoverReadOnlyClipTargets(context, { limit: 1 })).toEqual({
      targets: [{ id: 'clip-1', compositionId: 'root', trackId: 'track-1', kind: 'video' }],
      nextOffset: 1,
    });
    expect(discoverReadOnlyClipTargets(context, { offset: 1 })).toEqual({
      targets: [{ id: 'clip-2', compositionId: 'root', trackId: 'track-1', kind: 'caption' }],
    });
    expect(clips[0]?.source).toBe('C:\\private\\media.mp4');
  });

  it('rejects unknown arguments, unbounded pagination, unavailable indexes and path-shaped IDs', () => {
    for (const input of [
      { path: '../outside' },
      { sql: 'select' },
      { limit: 101 },
      { offset: -1 },
      { limit: 0 },
      { offset: 0.5 },
      null,
    ]) {
      expect(() => discoverReadOnlyClipTargets(context, input)).toThrow();
    }
    expect(() => discoverReadOnlyClipTargets({} as EditorContext, {})).toThrow('unavailable');
    const unsafe = {
      query: { clips: [{ ...clips[0], id: '../outside' }] },
    } as unknown as EditorContext;
    expect(() => discoverReadOnlyClipTargets(unsafe, {})).toThrow('unsafe target');
  });
});

describe('JOY editor operation discovery descriptor', () => {
  it('projects registered schemas in stable order and distinguishes editor drafts from CLI execution', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    expect(descriptor.operations.map((operation) => operation.id)).toEqual([
      'caption.setBurnIn',
      'caption.setSegmentText',
      'caption.setSegmentTiming',
      'caption.setTemplate',
      'motion.removeKeyframe',
      'motion.setKeyframe',
      'scene.importAndPlace',
      'scene.placePreset',
      'scene.placeScene',
      'text.insertTemplate',
      'text.setContent',
      'text.setTemplate',
      'timeline.insertExistingAsset',
      'timeline.moveClip',
      'timeline.removeClip',
      'timeline.splitClip',
      'timeline.trimClip',
      'transition.addAtJunction',
      'transition.remove',
    ]);
    const sortedKinds = [...JOY_EDITOR_OPERATION_DEFINITIONS]
      .map((definition) => definition.kind)
      .sort((left, right) => left.localeCompare(right));

    expect(descriptor.schemaVersion).toBe(1);
    expect(descriptor.operations.map((operation) => operation.id)).toEqual(sortedKinds);
    const setContent = descriptor.operations.find(
      (operation) => operation.id === 'text.setContent',
    );
    expect(setContent?.argumentSchema).toEqual(
      JOY_EDITOR_OPERATION_DEFINITIONS.find((definition) => definition.kind === 'text.setContent')
        ?.modelInputSchema,
    );
    expect(setContent?.scope).toEqual({
      contextSelectors: ['project.timeline', 'project.assets', 'project.visual-document'],
      targetResolver: 'joy-code-operation-references',
    });
    expect(setContent?.availability).toEqual({
      editor: 'approval-preview',
      joyCodeCli: 'not-supported',
      deterministicCli: 'prepared-native',
    });
    expect(setContent?.preparedCli).toMatchObject({
      planVersion: 1,
      scope: 'saved-native-project',
      undo: 'joy-media edit undo <plan.json> --project <catalog-id> --apply --json',
    });
    expect(
      descriptor.operations
        .filter(({ preparedCli }) => preparedCli !== undefined)
        .map(({ id }) => id),
    ).toEqual([
      'caption.setBurnIn',
      'caption.setSegmentText',
      'caption.setSegmentTiming',
      'motion.removeKeyframe',
      'motion.setKeyframe',
      'text.insertTemplate',
      'text.setContent',
      'timeline.insertExistingAsset',
      'timeline.moveClip',
      'timeline.removeClip',
      'timeline.splitClip',
      'timeline.trimClip',
      'transition.addAtJunction',
      'transition.remove',
    ]);
    expect(descriptor.deliveryCli.find(({ id }) => id === 'render.encode-mp4')?.example).toContain(
      'render encode --project <catalog-id>',
    );
    expect(setContent?.resultSchema.oneOf).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          required: expect.arrayContaining(['ok', 'requiresManualApproval']),
        }),
        expect.objectContaining({ required: ['ok', 'error'] }),
      ]),
    );
  });

  it('discovers the prepared native static positioning route', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    expect(descriptor.nativeOnlyCli.find(({ id }) => id === 'transform.setProperty')).toMatchObject(
      {
        id: 'transform.setProperty',
        description: expect.stringContaining('static x/y, scale'),
        preparedCli: { prepare: expect.stringContaining('edit prepare transform.setProperty') },
      },
    );
  });

  it('discovers the prepared model-free monitor layer-order route', () => {
    const route = createJoyEditorOperationDescriptor().nativeOnlyCli.find(
      ({ id }) => id === 'monitor.moveVisualLayer',
    );
    expect(route).toMatchObject({
      id: 'monitor.moveVisualLayer',
      description: expect.stringContaining('one adjacent step'),
      preparedCli: {
        planVersion: 1,
        prepare: expect.stringContaining('edit prepare monitor.moveVisualLayer'),
        apply: expect.stringContaining('edit apply <plan.json>'),
        undo: expect.stringContaining('edit undo <plan.json>'),
      },
    });
  });

  it('reports timing units and source-backed title/timeline examples without inventing operations', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    const trim = descriptor.operations.find((operation) => operation.id === 'timeline.trimClip');
    expect(trim?.units).toEqual({ newStartUs: 'microseconds', newEndUs: 'microseconds' });
    expect(
      descriptor.operations.find((operation) => operation.id === 'motion.setKeyframe')?.units,
    ).toEqual({ 'key.timeUs': 'microseconds' });
    expect(descriptor.examples).toEqual([
      {
        operation: {
          id: 'set-title-copy',
          dependsOn: [],
          kind: 'text.setContent',
          objectId: 'title-1',
          content: 'Summer highlights',
        },
        note: 'The editor example is a preview. A saved project can prepare the same change in the deterministic CLI.',
      },
      {
        operation: {
          id: 'trim-intro',
          dependsOn: [],
          kind: 'timeline.trimClip',
          compositionId: 'root',
          trackId: 'video-1',
          clipId: 'clip-1',
          newStartUs: 0,
          newEndUs: 4_000_000,
        },
        note: 'Timeline positions use integer microseconds.',
      },
    ]);
  });

  it('separates read-only CLI project and audio-asset discovery from missing audio edits', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    expect(descriptor.domains.audio).toEqual({
      registeredEditorOperations: [],
      status: 'not-registered',
    });
    expect(descriptor.readOnlyCli).toEqual([
      {
        id: 'look.catalog',
        availability: 'available',
        example: 'joy-media edit looks --project <catalog-id> --format json',
      },
      {
        id: 'project.show',
        availability: 'available',
        example: 'joy-media project show <project-id> --json',
      },
      {
        id: 'project.open',
        availability: 'available',
        example: 'joy-media project open <catalog-id> --json',
      },
      {
        id: 'track.list',
        availability: 'available',
        example: 'joy-media track list --project <catalog-id> --format json',
      },
      {
        id: 'timeline.query',
        availability: 'available',
        example: 'joy-media timeline query --project <catalog-id> --limit 50 --format json',
      },
      {
        id: 'graph.inspect',
        availability: 'available',
        example: 'joy-media graph inspect --project <catalog-id> --limit 50 --format json',
      },
      {
        id: 'caption.cues',
        availability: 'available',
        example:
          'joy-media caption cues --project <catalog-id> --clip <caption-clip-id> --format json',
      },
      {
        id: 'motion.keyframes.opacity',
        availability: 'available',
        example:
          'joy-media edit keyframes --project <catalog-id> --object <root-object-id> --property opacity --format json',
      },
      {
        id: 'motion.keyframes.transform',
        availability: 'available',
        example:
          'joy-media edit keyframes --project <catalog-id> --object <root-object-id> --property <x|y|scaleX|scaleY|rotationDeg> --format json',
      },
      {
        id: 'appearance.keyframes',
        availability: 'available',
        example:
          'joy-media edit appearance-keyframes --project <catalog-id> --clip <id> --track <id> --property <color-channel> --format json',
      },
      {
        id: 'transition.keyframes',
        availability: 'available',
        example:
          'joy-media edit transition-keyframes <transition-id> --param <name> --project <catalog-id> --format json',
      },
      {
        id: 'transition.list',
        availability: 'available',
        example: 'joy-media edit transitions --project <catalog-id> --format json',
      },
      {
        id: 'assets.list.audio',
        availability: 'available',
        example: 'joy-media assets list --kind audio --json',
      },
    ]);
  });

  it('discovers the bounded native opacity and five-channel transform keyframe route', () => {
    const operation = createJoyEditorOperationDescriptor().operations.find(
      (entry) => entry.id === 'motion.setKeyframe',
    );
    expect(operation?.availability.deterministicCli).toBe('prepared-native');
    expect(operation?.preparedCli?.prepare).toContain(
      'edit prepare motion.setKeyframe --object <root-object-id> --property <opacity|x|y|scaleX|scaleY|rotationDeg> --at <seconds> --value <number>',
    );
    expect(operation?.preparedCli?.coverage).toContain('scaleX/scaleY 0.001..1000');
    expect(operation?.preparedCli?.coverage).toContain('time 0..86400 seconds');
    expect(operation?.preparedCli?.coverage).toContain(
      'expressions, active paths, nested targets, and ambiguous aliases are refused',
    );
    expect(operation?.preparedCli?.apply).toContain('edit apply <plan.json>');
    expect(operation?.preparedCli?.undo).toContain('edit undo <plan.json>');
  });

  it('discovers exact removal without hidden-authority reactivation', () => {
    const operation = createJoyEditorOperationDescriptor().operations.find(
      (entry) => entry.id === 'motion.removeKeyframe',
    );
    expect(operation?.availability.deterministicCli).toBe('prepared-native');
    expect(operation?.preparedCli?.prepare).toContain(
      'edit prepare motion.removeKeyframe --object <root-object-id> --property <opacity|x|y|scaleX|scaleY|rotationDeg> --at <seconds>',
    );
    expect(operation?.preparedCli?.undo).toContain('edit undo <plan.json>');
  });

  it('discovers the deterministic native audio clip mix route with bounded controls', () => {
    const route = createJoyEditorOperationDescriptor().nativeOnlyCli.find(
      (entry) => entry.id === 'audio.mixClip',
    );
    expect(route?.preparedCli.prepare).toContain(
      'edit prepare audio.mixClip --clip <clip-id> --track <track-id> [--gain <0..2>] [--pan <-1..1>] [--mute|--unmute]',
    );
    expect(route?.preparedCli.apply).toContain('edit apply <plan.json>');
    expect(route?.preparedCli.undo).toContain('edit undo <plan.json>');
  });

  it('discovers reviewed native caption split and join routes in Studio', () => {
    const routes = createJoyEditorOperationDescriptor().nativeOnlyCli;
    expect(routes.find((entry) => entry.id === 'caption.splitCue')?.preparedCli.prepare).toContain(
      '<caret-utf16>',
    );
    expect(routes.find((entry) => entry.id === 'caption.joinCue')?.preparedCli.prepare).toContain(
      '<previous-cue-id>',
    );
    expect(routes.find((entry) => entry.id === 'caption.splitCue')?.preparedCli.undo).toContain(
      'edit undo <plan.json>',
    );
  });

  it('discovers the saved-root dissolve route and its exact scope', () => {
    const transition = createJoyEditorOperationDescriptor().operations.find(
      (entry) => entry.id === 'transition.addAtJunction',
    );
    expect(transition?.availability.deterministicCli).toBe('prepared-native');
    expect(transition?.preparedCli).toMatchObject({
      scope: 'saved-native-project',
      coverage: expect.stringContaining('shared-catalog preset'),
      apply: 'joy-media edit apply <plan.json> --project <catalog-id> --apply --json',
      undo: 'joy-media edit undo <plan.json> --project <catalog-id> --apply --json',
    });
    expect(transition?.preparedCli?.prepare).toContain(
      'edit prepare transition.addAtJunction <outgoing-clip-id> <incoming-clip-id> --track <visual-track-id> --duration <seconds>',
    );
  });

  it('discovers exact saved transition removal for Studio and prepared CLI', () => {
    const transition = createJoyEditorOperationDescriptor().operations.find(
      (entry) => entry.id === 'transition.remove',
    );
    expect(transition?.availability.deterministicCli).toBe('prepared-native');
    expect(transition?.preparedCli).toMatchObject({
      scope: 'saved-native-project',
      coverage: expect.stringContaining('known catalog preset or legacy alias'),
      undo: 'joy-media edit undo <plan.json> --project <catalog-id> --apply --json',
    });
    expect(transition?.preparedCli?.prepare).toContain(
      'edit prepare transition.remove <transition-id>',
    );
  });

  it('discovers the shared transition preset and float/keyframe prepared routes', () => {
    const descriptor = createJoyEditorOperationDescriptor();
    const add = descriptor.operations.find(({ id }) => id === 'transition.addAtJunction');
    expect(add?.preparedCli?.prepare).toContain('--preset <catalog-id>');
    expect(add?.preparedCli?.coverage).toContain('shared-catalog preset');
    for (const id of [
      'transition.setPreset',
      'transition.setParam',
      'transition.setKeyframe',
      'transition.removeKeyframe',
    ]) {
      const route = descriptor.nativeOnlyCli.find((entry) => entry.id === id);
      expect(route?.preparedCli.prepare).toContain('edit prepare ' + id);
      expect(route?.preparedCli.undo).toContain('edit undo');
    }
    expect(
      descriptor.readOnlyCli.find(({ id }) => id === 'transition.keyframes')?.example,
    ).toContain('--param <name>');
  });
});

describe('KIT-01-T1 pure MCP server handshake & read-only project/target tools', () => {
  function makeReadOnlyAdapter(overrides: Partial<JoyMcpHostAdapter> = {}): JoyMcpHostAdapter {
    const allowedProjectRoot = '/confined/projects';
    const allowedOutputRoot = '/confined/outputs';
    return {
      hostVersion: JOY_MCP_HOST_VERSION,
      available: true,
      platform: 'win32',
      allowedProjectRoots: [allowedProjectRoot],
      allowedOutputRoots: [allowedOutputRoot],
      openProject: async ({ projectId, projectPath }) => ({
        projectId: projectId ?? 'proj-confined-1',
        title: 'طرح آزمایشی فارسی',
        revision: 'revision-r1',
        sourceKind: projectPath?.endsWith('.joyproj') ? 'joyproj-folder' : 'sqlite-native',
        summary: {
          width: 640,
          height: 360,
          fps: 30,
          durationUs: 10_000_000,
          tracksCount: 2,
          clipsCount: 2,
          captionsCount: 1,
          scenesCount: 1,
          assetsCount: 1,
          visualObjectsCount: 1,
        },
      }),
      inspectProject: async ({ projectId }) => ({
        projectId: projectId ?? 'proj-confined-1',
        title: 'طرح آزمایشی فارسی',
        revision: 'revision-r1',
        sourceKind: 'sqlite-native',
        summary: {
          width: 640,
          height: 360,
          fps: 30,
          durationUs: 10_000_000,
          tracksCount: 2,
          clipsCount: 2,
          captionsCount: 1,
          scenesCount: 1,
          assetsCount: 1,
          visualObjectsCount: 1,
        },
        composition: { id: 'root', width: 640, height: 360, fps: 30, durationUs: 10_000_000 },
        tracks: [
          {
            id: 'track-v1',
            name: 'Video 1',
            family: 'visual',
            enabled: true,
            locked: false,
            clipCount: 1,
          },
          {
            id: 'track-c1',
            name: 'Captions',
            family: 'visual',
            enabled: true,
            locked: false,
            clipCount: 1,
          },
        ],
        clips: [
          {
            id: 'clip-1',
            compositionId: 'root',
            trackId: 'track-v1',
            kind: 'video',
            startUs: 0,
            durationUs: 5_000_000,
          },
          {
            id: 'cap-clip-1',
            compositionId: 'root',
            trackId: 'track-c1',
            kind: 'caption',
            startUs: 0,
            durationUs: 4_000_000,
          },
        ],
        visualObjects: [{ id: 'title-1', kind: 'text', text: 'عنوان اولیه' }],
        captions: [{ documentId: 'doc-cap-1', clipId: 'cap-clip-1', segmentCount: 1 }],
        scenes: [{ sceneId: 'scene-1', nodeCount: 1 }],
        assets: [{ id: 'asset-1', kind: 'video', displayName: 'intro.mp4' }],
      }),
      discoverTargets: async ({ projectId, kind, offset, limit }) => ({
        projectId: projectId ?? 'proj-confined-1',
        revision: 'revision-r1',
        kind: kind === 'stock' ? 'all' : kind,
        offset,
        limit,
        tracks: [
          {
            id: 'track-v1',
            compositionId: 'root',
            name: 'Video 1',
            family: 'visual',
            enabled: true,
            locked: false,
          },
        ],
        clips: [
          {
            id: 'clip-1',
            compositionId: 'root',
            trackId: 'track-v1',
            kind: 'video',
            startUs: 0,
            durationUs: 5_000_000,
          },
        ],
        objects: [{ id: 'title-1', kind: 'text', text: 'عنوان اولیه' }],
        markers: [{ id: 'marker-1', label: 'Intro', timeUs: 1_000_000 }],
        captions: [
          {
            clipId: 'cap-clip-1',
            documentId: 'doc-cap-1',
            segments: [{ id: 'seg-1', startUs: 0, endUs: 2_000_000, text: 'زیرنویس' }],
          },
        ],
        scenes: [
          {
            sceneId: 'scene-1',
            nodes: [{ id: 'node-cube', name: 'LogoCube', kind: 'mesh' }],
          },
        ],
      }),
      applyEdit: async () => {
        throw new Error('read-only test');
      },
      undoEdit: async () => {
        throw new Error('read-only test');
      },
      renderProject: async () => {
        throw new Error('read-only test');
      },
      cancelJob: async () => {
        throw new Error('read-only test');
      },
      ...overrides,
    };
  }

  async function initServer(
    server: ReturnType<typeof createJoyMcpServer>,
    protocolVersion = '2025-03-26',
  ) {
    const res = await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'kit01-t1-client', version: '1.0.0' },
      },
    });
    expect(res?.result).toMatchObject({
      protocolVersion,
      serverInfo: { name: 'joy-media', version: JOY_MCP_HOST_VERSION },
    });
    const notify = await server.handleRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notify).toBeNull();
    expect(server.getState()).toBe('ready');
  }

  it('fails closed before initialization and rejects unsupported protocol or incompatible/unavailable host', async () => {
    const server = createJoyMcpServer(makeReadOnlyAdapter());
    expect(
      await server.handleRequest({ jsonrpc: '2.0', id: 10, method: 'tools/list' }),
    ).toMatchObject({
      error: { code: -32002, data: { code: JOY_MCP_ERROR_CODES.MCP_NOT_INITIALIZED } },
    });
    expect(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'joy_capabilities', arguments: {} },
      }),
    ).toMatchObject({
      error: { code: -32002, data: { code: JOY_MCP_ERROR_CODES.MCP_NOT_INITIALIZED } },
    });

    // Unsupported MCP protocolVersion stays uninitialized and fails closed
    expect(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 12,
        method: 'initialize',
        params: {
          protocolVersion: '1999-01-01',
          capabilities: {},
          clientInfo: { name: 'bad', version: '1.0' },
        },
      }),
    ).toMatchObject({
      error: { code: -32602, data: { code: JOY_MCP_ERROR_CODES.MCP_PROTOCOL_UNSUPPORTED } },
    });
    expect(server.getState()).toBe('new');

    // Incompatible JOY host version fails closed
    const badHost = createJoyMcpServer(makeReadOnlyAdapter({ hostVersion: '2.0.0' }));
    expect(
      await badHost.handleRequest({
        jsonrpc: '2.0',
        id: 13,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'c', version: '1.0' },
          joyHostVersion: '1.1.4',
        },
      }),
    ).toMatchObject({
      error: { code: -32602, data: { code: JOY_MCP_ERROR_CODES.JOY_HOST_INCOMPATIBLE } },
    });

    // Anchored semver + joyMinVersion patch >= check rejects 1.1.2 / 1.1.3 and trailing garbage
    for (const oldHostVersion of ['1.1.2', '1.1.3', '1.1.4 trailing']) {
      const olderHost = createJoyMcpServer(makeReadOnlyAdapter({ hostVersion: oldHostVersion }));
      expect(
        await olderHost.handleRequest({
          jsonrpc: '2.0',
          id: 130,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'c', version: '1.0' },
            joyMinVersion: '1.1.4',
          },
        }),
      ).toMatchObject({
        error: { code: -32602, data: { code: JOY_MCP_ERROR_CODES.JOY_HOST_INCOMPATIBLE } },
      });
    }
    const equalMinHost = createJoyMcpServer(makeReadOnlyAdapter({ hostVersion: '1.1.4' }));
    expect(
      await equalMinHost.handleRequest({
        jsonrpc: '2.0',
        id: 131,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'c', version: '1.0' },
          joyMinVersion: '1.1.4',
        },
      }),
    ).toMatchObject({
      result: { joyHost: { version: '1.1.4' } },
    });
    const unanchoredMinServer = createJoyMcpServer(makeReadOnlyAdapter({ hostVersion: '1.1.4' }));
    expect(
      await unanchoredMinServer.handleRequest({
        jsonrpc: '2.0',
        id: 132,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'c', version: '1.0' },
          joyHostVersion: '1.1.4 garbage',
        },
      }),
    ).toMatchObject({
      error: { code: -32602, data: { code: JOY_MCP_ERROR_CODES.JOY_HOST_INCOMPATIBLE } },
    });

    // Unavailable JOY host fails closed
    const unavailableHost = createJoyMcpServer(
      makeReadOnlyAdapter({ available: false, unavailableReason: 'SQLite host offline' }),
    );
    expect(
      await unavailableHost.handleRequest({
        jsonrpc: '2.0',
        id: 14,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'c', version: '1.0' },
        },
      }),
    ).toMatchObject({
      error: { code: -32002, data: { code: JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE } },
    });
  });

  it('negotiates 2024-11-05 and 2025-03-26 and serves bounded read-only capability/project/target tools', async () => {
    const server = createJoyMcpServer(makeReadOnlyAdapter());
    await initServer(server, '2024-11-05');

    const listed = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const toolNames = (listed?.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
    expect(toolNames).toEqual(
      expect.arrayContaining([
        'joy_capabilities',
        'joy_project_open',
        'joy_project_inspect',
        'joy_targets_discover',
        'joy_edit',
        'joy_undo',
        'joy_render',
        'joy_job_cancel',
      ]),
    );

    const capsCall = await server.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'joy_capabilities', arguments: {} },
    });
    const caps = JSON.parse(
      (capsCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
    );
    expect(caps).toMatchObject({
      ok: true,
      joyVersion: JOY_MCP_HOST_VERSION,
      confinement: {
        allowedProjectRoots: ['/confined/projects'],
        allowedOutputRoots: ['/confined/outputs'],
      },
    });
    expect(caps.operations.length).toBe(JOY_MCP_OPERATION_DEFINITIONS.length);
    expect(
      caps.operations.some((op: { readonly id: string }) => op.id === 'stock.importAndPlace'),
    ).toBe(true);
    const toolsByName = new Map(
      (
        listed?.result as {
          tools: Array<{ name: string; annotations?: { openWorldHint?: boolean } }>;
        }
      ).tools.map((t) => [t.name, t]),
    );
    expect(toolsByName.get('joy_targets_discover')?.annotations?.openWorldHint).toBe(true);
    expect(toolsByName.get('joy_edit')?.annotations?.openWorldHint).toBe(true);
    const invalidStockCall = await server.handleRequest({
      jsonrpc: '2.0',
      id: 301,
      method: 'tools/call',
      params: { name: 'joy_targets_discover', arguments: { kind: 'stock' } },
    });
    expect((invalidStockCall as { error?: { code?: number } } | null)?.error?.code).toBe(-32602);
    const invalidProjectCall = await server.handleRequest({
      jsonrpc: '2.0',
      id: 302,
      method: 'tools/call',
      params: { name: 'joy_targets_discover', arguments: { kind: 'clips' } },
    });
    expect((invalidProjectCall as { error?: { code?: number } } | null)?.error?.code).toBe(-32602);

    const invalidStockWithOffset = await server.handleRequest({
      jsonrpc: '2.0',
      id: 303,
      method: 'tools/call',
      params: {
        name: 'joy_targets_discover',
        arguments: { kind: 'stock', query: 'sunrise', offset: 0 },
      },
    });
    expect((invalidStockWithOffset as { error?: { code?: number } } | null)?.error?.code).toBe(
      -32602,
    );
    const invalidProjectWithQuery = await server.handleRequest({
      jsonrpc: '2.0',
      id: 304,
      method: 'tools/call',
      params: {
        name: 'joy_targets_discover',
        arguments: { projectId: 'proj-confined-1', kind: 'clips', query: 'sunrise' },
      },
    });
    expect((invalidProjectWithQuery as { error?: { code?: number } } | null)?.error?.code).toBe(
      -32602,
    );

    const openedCall = await server.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'joy_project_open',
        arguments: { projectPath: '/confined/projects/demo.joyproj' },
      },
    });
    const opened = JSON.parse(
      (openedCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
    );
    expect(opened).toMatchObject({
      ok: true,
      projectId: 'proj-confined-1',
      revision: 'revision-r1',
      sourceKind: 'joyproj-folder',
    });

    const inspectCall = await server.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'joy_project_inspect', arguments: { projectId: 'proj-confined-1' } },
    });
    const inspected = JSON.parse(
      (inspectCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
    );
    expect(inspected).toMatchObject({
      ok: true,
      title: 'طرح آزمایشی فارسی',
      tracks: expect.any(Array),
      clips: expect.any(Array),
      scenes: [{ sceneId: 'scene-1', nodeCount: 1 }],
    });

    const targetsCall = await server.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'joy_targets_discover',
        arguments: { projectId: 'proj-confined-1', kind: 'all', limit: 25 },
      },
    });
    const discovered = JSON.parse(
      (targetsCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
    );
    expect(discovered).toMatchObject({
      ok: true,
      clips: [expect.objectContaining({ id: 'clip-1' })],
      markers: [expect.objectContaining({ id: 'marker-1' })],
      captions: [expect.objectContaining({ documentId: 'doc-cap-1' })],
      scenes: [
        expect.objectContaining({
          sceneId: 'scene-1',
          nodes: [expect.objectContaining({ id: 'node-cube' })],
        }),
      ],
    });
  });

  it('rejects oversized frames, prototype pollution, unknown properties, SQL/shell/URL injection, and path escapes', async () => {
    const server = createJoyMcpServer(makeReadOnlyAdapter());
    await initServer(server);

    const oversized = ' '.repeat(JOY_MCP_MAX_MESSAGE_BYTES + 8);
    expect(await server.handleRawMessage(oversized)).toMatchObject({
      error: { code: -32600, data: { code: JOY_MCP_ERROR_CODES.MCP_MESSAGE_TOO_LARGE } },
    });

    // Prototype pollution via JSON.parse("__proto__")
    const protoRes = await server.handleRawMessage(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: JSON.parse(
          '{"name":"joy_project_open","arguments":{"projectId":"p1","__proto__":{"polluted":true}}}',
        ),
      }),
    );
    expect(protoRes).toMatchObject({
      error: { code: -32602, data: { code: JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS } },
    });

    // Unknown property rejected
    expect(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'joy_capabilities', arguments: { extra: 1 } },
      }),
    ).toMatchObject({
      error: { code: -32602, data: { code: JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS } },
    });

    // Raw SQL, shell, and URL strings rejected
    for (const badId of [
      'SELECT * FROM project_heads',
      '$(rm -rf /)',
      'https://evil.example/payload',
    ]) {
      expect(
        await server.handleRequest({
          jsonrpc: '2.0',
          id: 22,
          method: 'tools/call',
          params: { name: 'joy_project_open', arguments: { projectId: badId } },
        }),
      ).toMatchObject({
        error: { code: -32602, data: { code: JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS } },
      });
    }

    // Path traversal, UNC/device prefixes, drive-relative, and outside-root paths refused
    for (const badPath of [
      '/confined/projects/../outside/secret.joyproj',
      '/etc/passwd',
      '\\\\?\\C:\\Windows\\System32',
      '\\\\server\\share\\file',
      'C:relative.joyproj',
    ]) {
      expect(
        await server.handleRequest({
          jsonrpc: '2.0',
          id: 23,
          method: 'tools/call',
          params: { name: 'joy_project_open', arguments: { projectPath: badPath } },
        }),
      ).toMatchObject({
        error: { code: -32602, data: { code: JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION } },
      });
    }

    // NUL byte in path refused fail-closed before tool execution
    expect(
      await server.handleRequest({
        jsonrpc: '2.0',
        id: 24,
        method: 'tools/call',
        params: {
          name: 'joy_project_open',
          arguments: { projectPath: '/confined/projects/bad\0.joyproj' },
        },
      }),
    ).toMatchObject({
      error: { code: -32602, data: { code: JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS } },
    });
  });
});
