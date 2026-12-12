import { describe, expect, it } from 'vitest';
import {
  assertJoyEditorOperationDefinitions,
  canAdvertiseOperation,
  type JoyEditorOperationDefinition,
  type JoyEditorOperationModelInputSchema,
} from './editor-operation-definition.js';
import {
  JOY_MCP_ERROR_CODES,
  JOY_MCP_HOST_VERSION,
  createJoyMcpServer,
  scrubMcpSecrets,
  type JoyMcpHostAdapter,
} from './mcp-server.js';

const verifiedEvidence = {
  id: 'test.verified',
  status: 'verified' as const,
  source: 'packages/example/src/operation.ts',
  tests: ['packages/example/src/operation.test.ts'],
};

const modelInputSchema: JoyEditorOperationModelInputSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    dependsOn: { type: 'array', items: { type: 'string' } },
    kind: { const: 'timeline.trimClip' },
    compositionId: { type: 'string' },
    trackId: { type: 'string' },
    clipId: { type: 'string' },
    newStartUs: { type: 'integer', minimum: 0 },
    newEndUs: { type: 'integer', minimum: 1 },
  },
  required: [
    'id',
    'dependsOn',
    'kind',
    'compositionId',
    'trackId',
    'clipId',
    'newStartUs',
    'newEndUs',
  ],
  additionalProperties: false,
};

const definition: JoyEditorOperationDefinition = {
  kind: 'timeline.trimClip',
  domain: 'timeline',
  surface: 'timeline',
  access: 'reversible-edit',
  description: 'Trim one existing clip.',
  requiredFields: ['compositionId', 'trackId', 'clipId', 'newStartUs', 'newEndUs'],
  outputRefs: [],
  evidence: verifiedEvidence,
  contextSelectors: ['project.timeline', 'project.assets'],
  targetResolver: 'timeline.clip-by-id',
  prepareAdapter: 'joy-code-compound-compiler',
  preview: 'compound-draft',
  policy: 'approval-required',
  postconditions: ['clip range remains valid'],
  modelInputSchema,
};

describe('JOY editor operation definitions', () => {
  it('advertises only verified operations with a concrete test reference', () => {
    expect(canAdvertiseOperation(verifiedEvidence)).toBe(true);
    expect(canAdvertiseOperation({ ...verifiedEvidence, status: 'unsupported', tests: [] })).toBe(
      false,
    );
    expect(canAdvertiseOperation({ ...verifiedEvidence, tests: [] })).toBe(false);
  });

  it('fails closed when verified evidence has blank identifiers or test references', () => {
    for (const evidence of [
      { ...verifiedEvidence, id: '  ' },
      { ...verifiedEvidence, source: '  ' },
      { ...verifiedEvidence, tests: [''] },
      { ...verifiedEvidence, tests: ['valid.test.ts', '  '] },
      { ...verifiedEvidence, tests: new Array<string>(1) },
    ]) {
      expect(canAdvertiseOperation(evidence)).toBe(false);
      expect(() => assertJoyEditorOperationDefinitions([{ ...definition, evidence }])).toThrow(
        'verified operation requires source and test evidence',
      );
    }
    expect(() => assertJoyEditorOperationDefinitions([definition])).not.toThrow();
  });

  it('rejects duplicate IDs and unsupported operations marked as verified', () => {
    expect(() => assertJoyEditorOperationDefinitions([definition, definition])).toThrow(
      'duplicate operation kind',
    );
    expect(() =>
      assertJoyEditorOperationDefinitions([
        {
          ...definition,
          evidence: { ...verifiedEvidence, source: '', tests: [] },
        },
      ]),
    ).toThrow('verified operation requires source and test evidence');
  });

  it('rejects a model input schema whose kind can drift from its definition', () => {
    expect(() =>
      assertJoyEditorOperationDefinitions([
        {
          ...definition,
          modelInputSchema: {
            ...modelInputSchema,
            properties: {
              ...modelInputSchema.properties,
              kind: { const: 'timeline.moveClip' },
            },
          },
        } as unknown as JoyEditorOperationDefinition,
      ]),
    ).toThrow('model input schema kind must match operation');
  });

  it('rejects a model input schema that omits a declared operation input', () => {
    expect(() =>
      assertJoyEditorOperationDefinitions([
        {
          ...definition,
          modelInputSchema: {
            ...modelInputSchema,
            required: ['id', 'dependsOn', 'kind', 'compositionId'],
          },
        } as unknown as JoyEditorOperationDefinition,
      ]),
    ).toThrow('model input schema missing required field: timeline.trimClip.trackId');
  });
});

describe('KIT-01-T2 CAS-guarded joy_edit, joy_undo, joy_render, joy_job_cancel', () => {
  function makeStatefulAdapter() {
    let revisionSeq = 1;
    let currentRevision = 'revision-1';
    let currentContent = 'Initial title';
    const history: Array<{ revision: string; content: string }> = [];
    const editReceipts = new Map<string, { digest: string; receipt: any }>();
    const undoReceipts = new Map<string, { digest: string; receipt: any }>();
    const renderReceipts = new Map<string, { digest: string; receipt: any }>();
    const activeJobs = new Map<
      string,
      {
        controller: AbortController;
        outputPath: string;
        status: 'running' | 'completed' | 'canceled';
        finish: () => void;
      }
    >();
    const publishedFiles = new Map<string, string>();

    const adapter: JoyMcpHostAdapter = {
      hostVersion: JOY_MCP_HOST_VERSION,
      available: true,
      platform: 'win32',
      allowedProjectRoots: ['/confined/projects'],
      allowedOutputRoots: ['/confined/outputs'],
      openProject: async () => ({
        projectId: 'proj-1',
        title: 'Demo',
        revision: currentRevision,
        sourceKind: 'sqlite-native',
        summary: {
          width: 640,
          height: 360,
          fps: 30,
          durationUs: 10_000_000,
          tracksCount: 1,
          clipsCount: 1,
          captionsCount: 0,
          scenesCount: 0,
          assetsCount: 0,
          visualObjectsCount: 1,
        },
      }),
      inspectProject: async () => ({
        projectId: 'proj-1',
        title: 'Demo',
        revision: currentRevision,
        sourceKind: 'sqlite-native',
        summary: {
          width: 640,
          height: 360,
          fps: 30,
          durationUs: 10_000_000,
          tracksCount: 1,
          clipsCount: 1,
          captionsCount: 0,
          scenesCount: 0,
          assetsCount: 0,
          visualObjectsCount: 1,
        },
        composition: { id: 'root', width: 640, height: 360, fps: 30, durationUs: 10_000_000 },
        tracks: [],
        clips: [],
        visualObjects: [{ id: 'title-1', kind: 'text', text: currentContent }],
        captions: [],
        scenes: [],
        assets: [],
      }),
      discoverTargets: async ({ kind, offset, limit }) => ({
        projectId: 'proj-1',
        revision: currentRevision,
        kind: kind === 'stock' ? 'all' : kind,
        offset,
        limit,
        tracks: [],
        clips: [],
        objects: [{ id: 'title-1', kind: 'text', text: currentContent }],
        markers: [],
        captions: [],
        scenes: [],
      }),
      applyEdit: async ({ projectId, expectedRevision, idempotencyKey, operation }) => {
        const key = `${projectId}:${idempotencyKey}`;
        const digest = JSON.stringify({ expectedRevision, operation });
        const existing = editReceipts.get(key);
        if (existing !== undefined) {
          if (existing.digest !== digest) {
            throw Object.assign(
              new Error('Idempotency key reused with different operation payload'),
              {
                code: JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT,
              },
            );
          }
          return { ...existing.receipt, replayed: true };
        }
        if (expectedRevision !== currentRevision) {
          const { JoyMcpError } = await import('./mcp-server.js');
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
            `Expected ${expectedRevision} but current is ${currentRevision}`,
            'tool',
            -32602,
            { actualRevision: currentRevision },
          );
        }
        history.push({ revision: currentRevision, content: currentContent });
        if (operation.kind === 'text.setContent') {
          currentContent = operation.content;
        }
        revisionSeq += 1;
        const nextRevision = `revision-${revisionSeq}`;
        const previousRevision = currentRevision;
        currentRevision = nextRevision;
        const receipt = {
          projectId,
          previousRevision,
          revision: nextRevision,
          receiptId: `rcpt-${revisionSeq}`,
          operationKind: operation.kind,
          replayed: false,
        };
        editReceipts.set(key, { digest, receipt });
        return receipt;
      },
      undoEdit: async ({ projectId, expectedRevision, idempotencyKey }) => {
        const key = `${projectId}:${idempotencyKey}`;
        const digest = JSON.stringify({ expectedRevision });
        const existing = undoReceipts.get(key);
        if (existing !== undefined) {
          if (existing.digest !== digest) {
            const { JoyMcpError } = await import('./mcp-server.js');
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT,
              'Undo idempotency conflict',
              'tool',
            );
          }
          return { ...existing.receipt, replayed: true };
        }
        if (expectedRevision !== currentRevision) {
          const { JoyMcpError } = await import('./mcp-server.js');
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
            'Stale revision for undo',
            'tool',
            -32602,
            { actualRevision: currentRevision },
          );
        }
        const prior = history.pop();
        if (prior === undefined) {
          const { JoyMcpError } = await import('./mcp-server.js');
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
            'Nothing to undo',
            'tool',
          );
        }
        currentContent = prior.content;
        revisionSeq += 1;
        const nextRevision = `revision-${revisionSeq}`;
        const previousRevision = currentRevision;
        currentRevision = nextRevision;
        const receipt = {
          projectId,
          previousRevision,
          revision: nextRevision,
          undoneRevision: previousRevision,
          restoredRevision: prior.revision,
          receiptId: `undo-${revisionSeq}`,
          replayed: false,
        };
        undoReceipts.set(key, { digest, receipt });
        return receipt;
      },
      renderProject: async ({
        projectId,
        expectedRevision,
        idempotencyKey,
        preset,
        format,
        outputPath,
        async: asyncMode,
      }) => {
        const key = `${projectId}:${idempotencyKey}`;
        const digest = JSON.stringify({ expectedRevision, preset, format, outputPath });
        const existing = renderReceipts.get(key);
        if (existing !== undefined) {
          if (existing.digest !== digest) {
            const { JoyMcpError } = await import('./mcp-server.js');
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT,
              'Render key conflict',
              'tool',
            );
          }
          return { ...existing.receipt, replayed: true };
        }
        if (expectedRevision !== currentRevision) {
          const { JoyMcpError } = await import('./mcp-server.js');
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
            'Stale revision for render',
            'tool',
            -32602,
            { actualRevision: currentRevision },
          );
        }
        const jobId = `job-${revisionSeq}-${renderReceipts.size + 1}`;
        const controller = new AbortController();
        let resolveJob!: () => void;
        const waitJob = new Promise<void>((resolve) => {
          resolveJob = resolve;
        });
        const entry = {
          controller,
          outputPath,
          status: 'running' as 'running' | 'completed' | 'canceled',
          finish: () => {
            if (controller.signal.aborted) {
              entry.status = 'canceled';
              resolveJob();
              return;
            }
            entry.status = 'completed';
            publishedFiles.set(outputPath, `${currentRevision}:${currentContent}`);
            resolveJob();
          },
        };
        activeJobs.set(jobId, entry);
        if (asyncMode) {
          return {
            jobId,
            status: 'running',
            projectId,
            revision: currentRevision,
            preset,
            format,
            outputPath,
            replayed: false,
          };
        }
        entry.finish();
        await waitJob;
        const receipt = {
          jobId,
          status: 'completed' as const,
          projectId,
          revision: currentRevision,
          preset,
          format,
          outputPath,
          bytes: 128,
          sha256: 'a'.repeat(64),
          replayed: false,
        };
        renderReceipts.set(key, { digest, receipt });
        return receipt;
      },
      cancelJob: async ({ jobId }) => {
        const job = activeJobs.get(jobId);
        if (job === undefined) {
          const { JoyMcpError } = await import('./mcp-server.js');
          throw new JoyMcpError(JOY_MCP_ERROR_CODES.JOB_NOT_FOUND, `Unknown job ${jobId}`, 'tool');
        }
        if (job.status === 'completed') {
          const { JoyMcpError } = await import('./mcp-server.js');
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.JOB_NOT_CANCELLABLE,
            'Job already completed',
            'tool',
          );
        }
        job.controller.abort();
        job.finish();
        publishedFiles.delete(job.outputPath);
        return {
          jobId,
          status: 'canceled',
          outputPath: job.outputPath,
          partialFilePresent: false,
        };
      },
    };
    return { adapter, publishedFiles, getContent: () => currentContent };
  }

  async function callTool(
    server: ReturnType<typeof createJoyMcpServer>,
    id: number,
    name: string,
    args: unknown,
  ) {
    return await server.handleRequest({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    });
  }

  function parseToolResult(response: Record<string, unknown> | null) {
    const result = response?.result as { isError?: boolean; content: Array<{ text: string }> };
    return {
      isError: result.isError === true,
      body: JSON.parse(result.content[0]!.text) as Record<string, unknown>,
    };
  }

  it('enforces CAS revision conflicts, idempotency replay/conflict, undo, render, cancel, and secret scrubbing', async () => {
    const { adapter, publishedFiles, getContent } = makeStatefulAdapter();
    // Fix error code propagation in mock adapter for plain Error with code -> map via JoyMcpError in tests
    const wrappedAdapter: JoyMcpHostAdapter = {
      ...adapter,
      applyEdit: async (input) => {
        try {
          return await adapter.applyEdit(input);
        } catch (err: any) {
          if (err?.code === JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT) {
            const { JoyMcpError } = await import('./mcp-server.js');
            throw new JoyMcpError(JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT, err.message, 'tool');
          }
          throw err;
        }
      },
    };
    const server = createJoyMcpServer(wrappedAdapter);
    await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'kit01-t2', version: '1.0' },
      },
    });
    await server.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' });

    // Rejects invalid operation schema before touching CAS
    const badOp = await callTool(server, 2, 'joy_edit', {
      projectId: 'proj-1',
      expectedRevision: 'revision-1',
      idempotencyKey: 'k-bad',
      operation: { kind: 'text.setContent', objectId: 'title-1', content: 'ok', extraProp: true },
    });
    expect(badOp).toMatchObject({
      error: { code: -32602, data: { code: JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED } },
    });

    // Apply edit r1 -> r2 with Persian text
    const edit1 = parseToolResult(
      await callTool(server, 3, 'joy_edit', {
        projectId: 'proj-1',
        expectedRevision: 'revision-1',
        idempotencyKey: 'k-edit-1',
        operation: { kind: 'text.setContent', objectId: 'title-1', content: 'سلام جوی' },
      }),
    );
    expect(edit1).toEqual({
      isError: false,
      body: {
        ok: true,
        projectId: 'proj-1',
        previousRevision: 'revision-1',
        revision: 'revision-2',
        receiptId: 'rcpt-2',
        operationKind: 'text.setContent',
        replayed: false,
      },
    });
    expect(getContent()).toBe('سلام جوی');

    // Stale CAS race on revision-1 returns REVISION_CONFLICT with actualRevision
    const staleEdit = parseToolResult(
      await callTool(server, 4, 'joy_edit', {
        projectId: 'proj-1',
        expectedRevision: 'revision-1',
        idempotencyKey: 'k-edit-stale',
        operation: { kind: 'text.setContent', objectId: 'title-1', content: 'Competing write' },
      }),
    );
    expect(staleEdit).toMatchObject({
      isError: true,
      body: {
        ok: false,
        code: JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
        actualRevision: 'revision-2',
      },
    });

    // Idempotent replay on same key + same payload returns original receipt with replayed: true
    const replayEdit = parseToolResult(
      await callTool(server, 5, 'joy_edit', {
        projectId: 'proj-1',
        expectedRevision: 'revision-1',
        idempotencyKey: 'k-edit-1',
        operation: { kind: 'text.setContent', objectId: 'title-1', content: 'سلام جوی' },
      }),
    );
    expect(replayEdit).toMatchObject({
      isError: false,
      body: { revision: 'revision-2', receiptId: 'rcpt-2', replayed: true },
    });

    // Reusing same idempotencyKey with different payload returns IDEMPOTENCY_CONFLICT
    const conflictKey = parseToolResult(
      await callTool(server, 6, 'joy_edit', {
        projectId: 'proj-1',
        expectedRevision: 'revision-1',
        idempotencyKey: 'k-edit-1',
        operation: { kind: 'text.setContent', objectId: 'title-1', content: 'Different text' },
      }),
    );
    expect(conflictKey).toMatchObject({
      isError: true,
      body: { ok: false, code: JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT },
    });

    // Render on stale revision fails closed; render on revision-2 succeeds; cancel async job removes partial output
    const staleRender = parseToolResult(
      await callTool(server, 7, 'joy_render', {
        projectId: 'proj-1',
        expectedRevision: 'revision-1',
        idempotencyKey: 'k-render-stale',
        preset: 'png',
        outputPath: '/confined/outputs/stale.png',
      }),
    );
    expect(staleRender).toMatchObject({
      isError: true,
      body: {
        ok: false,
        code: JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
        actualRevision: 'revision-2',
      },
    });

    // Escaping output root fails closed
    expect(
      await callTool(server, 8, 'joy_render', {
        projectId: 'proj-1',
        expectedRevision: 'revision-2',
        idempotencyKey: 'k-render-escape',
        preset: 'png',
        outputPath: '/outside/escape.png',
      }),
    ).toMatchObject({
      error: { code: -32602, data: { code: JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION } },
    });

    // Sync render + JOB_NOT_CANCELLABLE on completed job
    const completedRender = parseToolResult(
      await callTool(server, 9, 'joy_render', {
        projectId: 'proj-1',
        expectedRevision: 'revision-2',
        idempotencyKey: 'k-render-1',
        preset: 'png',
        outputPath: '/confined/outputs/frame.png',
      }),
    );
    expect(completedRender).toMatchObject({
      isError: false,
      body: { ok: true, status: 'completed', revision: 'revision-2', sha256: 'a'.repeat(64) },
    });
    const completedJobId = completedRender.body.jobId as string;
    expect(
      parseToolResult(await callTool(server, 10, 'joy_job_cancel', { jobId: completedJobId })),
    ).toMatchObject({
      isError: true,
      body: { ok: false, code: JOY_MCP_ERROR_CODES.JOB_NOT_CANCELLABLE },
    });

    // Async render + cancel guarantees terminal canceled and zero published file
    const asyncRender = parseToolResult(
      await callTool(server, 11, 'joy_render', {
        projectId: 'proj-1',
        expectedRevision: 'revision-2',
        idempotencyKey: 'k-render-async',
        preset: 'mp4',
        outputPath: '/confined/outputs/canceled.mp4',
        async: true,
      }),
    );
    expect(asyncRender).toMatchObject({
      isError: false,
      body: { ok: true, status: 'running' },
    });
    const canceled = parseToolResult(
      await callTool(server, 12, 'joy_job_cancel', { jobId: asyncRender.body.jobId }),
    );
    expect(canceled).toEqual({
      isError: false,
      body: {
        ok: true,
        jobId: asyncRender.body.jobId,
        status: 'canceled',
        outputPath: '/confined/outputs/canceled.mp4',
        partialFilePresent: false,
      },
    });
    expect(publishedFiles.has('/confined/outputs/canceled.mp4')).toBe(false);

    // Undo restores Initial title
    const undone = parseToolResult(
      await callTool(server, 13, 'joy_undo', {
        projectId: 'proj-1',
        expectedRevision: 'revision-2',
        idempotencyKey: 'k-undo-1',
      }),
    );
    expect(undone).toMatchObject({
      isError: false,
      body: {
        ok: true,
        previousRevision: 'revision-2',
        revision: 'revision-3',
        undoneRevision: 'revision-2',
        restoredRevision: 'revision-1',
        replayed: false,
      },
    });
    expect(getContent()).toBe('Initial title');

    // Secret scrubbing verification
    expect(
      scrubMcpSecrets(
        'Failed with Bearer abcdef123456 and sk-secret12345678 and apiKey=mySecretValue',
      ),
    ).toBe('Failed with Bearer ***REDACTED*** and ***REDACTED*** and apiKey=***REDACTED***');
  });
});
