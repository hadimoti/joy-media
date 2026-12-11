import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createJoyEditorOperationDescriptor,
  listJoyEditorOperations,
  listJoyPreparedCliOperations,
  type JoyEditorOperationDescriptor,
  type JoyEditorOperationDescriptorContract,
} from '@joy-media/agent-tools';
import type { CliFlags } from './cli.js';
import { handleOperationsCommand } from './commands/operations-cmd.js';
import { MCP_MAX_LINE_BYTES, MCP_PROTOCOL_VERSION, serveMcp } from './mcp-stdio.js';
import { withStructuredCliOutput } from './utils/logger.js';

const frame = (value: unknown): string => `${JSON.stringify(value)}\n`;
const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  },
};
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function session() {
  const root = mkdtempSync(join(tmpdir(), 'joy-mcp-stdio-unit-'));
  tempDirs.push(root);
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk: Buffer) => {
    text += chunk.toString('utf8');
  });
  const done = serveMcp(input, output, {
    sqlitePath: join(root, 'profile.sqlite'),
    allowedProjectRoots: [join(root, 'projects')],
    allowedOutputRoots: [join(root, 'outputs')],
  });
  return {
    input,
    done,
    rawText: () => text,
    responses: () =>
      text
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}

describe('local MCP stdio handshake', () => {
  it('handles fragmented and coalesced frames and lists typed JOY MCP tools', async () => {
    const s = session();
    const wire =
      frame(initialize) +
      frame(initialized) +
      frame({ jsonrpc: '2.0', id: 'ping', method: 'ping' }) +
      frame({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) +
      frame({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'shell' } });
    s.input.write(Buffer.from(wire).subarray(0, 13));
    s.input.end(Buffer.from(wire).subarray(13));
    await s.done;
    const responses = s.responses();
    expect(responses[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'joy-media', version: '1.1.4' },
      },
    });
    expect(responses[1]).toEqual({ jsonrpc: '2.0', id: 'ping', result: {} });
    expect(responses[2].result.tools.map((t: { name: string }) => t.name)).toEqual([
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
    expect(responses[3]).toEqual({
      jsonrpc: '2.0',
      id: 4,
      error: { code: -32602, message: 'Unknown tool', data: { code: 'MCP_INVALID_ARGUMENTS' } },
    });
  });

  it('enforces initialization state and rejects unsupported protocolVersion fail-closed', async () => {
    const s = session();
    s.input.end(
      frame({ jsonrpc: '2.0', id: 0, method: 'tools/list' }) +
        frame({
          ...initialize,
          id: 10,
          params: { ...initialize.params, protocolVersion: 'unknown' },
        }) +
        frame({ jsonrpc: '2.0', id: 2, method: 'ping' }) +
        frame({
          ...initialize,
          id: 1,
          params: { ...initialize.params, protocolVersion: '2024-11-05' },
        }) +
        frame(initialized) +
        frame({ ...initialize, id: 3 }) +
        frame({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    );
    await s.done;
    const responses = s.responses();
    expect(responses.map((r) => r.error?.code ?? r.result?.protocolVersion ?? 'ok')).toEqual([
      -32002,
      -32602,
      -32002,
      '2024-11-05',
      -32600,
      'ok',
    ]);
    expect(responses[5].result.tools.map((tool: { name: string }) => tool.name)).toContain(
      'joy_list_operations',
    );
  });

  it('supports Content-Length framing matching request framing on reply', async () => {
    const s = session();
    const cl = (obj: unknown) => {
      const body = JSON.stringify(obj);
      return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
    };
    s.input.end(cl(initialize) + cl(initialized) + cl({ jsonrpc: '2.0', id: 9, method: 'ping' }));
    await s.done;
    const raw = s.rawText();
    expect(raw).toContain('Content-Length:');
    expect(raw).toContain('"protocolVersion":"2025-03-26"');
    expect(raw).toContain('"id":9,"result":{}');
  });

  it('returns only static registry metadata and refuses project or execution inputs', async () => {
    const s = session();
    const call = (id: number, params: unknown) =>
      frame({ jsonrpc: '2.0', id, method: 'tools/call', params });
    s.input.end(
      frame(initialize) +
        frame(initialized) +
        call(2, { name: 'joy_list_operations', arguments: {} }) +
        call(3, { name: 'joy_list_operations' }) +
        call(4, { name: 'joy_list_operations', arguments: { project: 'synthetic' } }) +
        call(5, { name: 'joy_list_operations', arguments: [] }) +
        call(6, { name: 'joy_list_operations', arguments: null }) +
        call(7, { name: 'joy_list_operations', arguments: {}, extra: true }) +
        call(8, { name: 'timeline.trimClip', arguments: {} }) +
        call(9, { name: 'timeline.setTrackLabelColor', arguments: {} }),
    );
    await s.done;
    const responses = s.responses();
    const result = JSON.parse(responses[1].result.content[0].text);
    expect(result).toMatchObject({
      authority: 'static-editor-operation-registry',
      mcpExecution: 'not-supported',
      operations: listJoyEditorOperations().map(({ kind, domain, description, evidence }) => ({
        id: kind,
        domain,
        description,
        registryEvidenceStatus: evidence.status,
        mcpExecution: 'not-supported',
      })),
    });
    expect(result.operations.length).toBeGreaterThan(0);
    expect(responses[2].result).toEqual(responses[1].result);
    expect(responses.slice(3).map((response) => response.error.code)).toEqual([
      -32602, -32602, -32602, -32602, -32602, -32602,
    ]);
  });

  it('reports shared CLI and Studio discovery metadata without offering MCP execution', async () => {
    const s = session();
    s.input.end(
      frame(initialize) +
        frame(initialized) +
        frame({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'joy_list_operations', arguments: {} },
        }),
    );
    await s.done;

    const result = JSON.parse(s.responses()[1].result.content[0].text) as {
      descriptorSchemaVersion: number;
      availabilityScope: string;
      mcpExecution: string;
      operations: Array<
        Pick<JoyEditorOperationDescriptor, 'id' | 'availability' | 'preparedCli'> & {
          mcpExecution: string;
        }
      >;
      nativeOnlyCli: Array<
        JoyEditorOperationDescriptorContract['nativeOnlyCli'][number] & { mcpExecution: string }
      >;
    };
    const descriptor = createJoyEditorOperationDescriptor();
    let cliOutput: unknown;
    const cliCode = await withStructuredCliOutput(
      {
        emit: (value) => {
          cliOutput = value;
        },
        diagnostics: false,
      },
      () => handleOperationsCommand([], { json: true } as CliFlags),
    );
    expect(cliCode).toBe(0);
    expect(cliOutput).toEqual(descriptor);
    expect(result.descriptorSchemaVersion).toBe(descriptor.schemaVersion);
    expect(result.availabilityScope).toBe('static-descriptor');
    expect(result.mcpExecution).toBe('not-supported');
    expect(result.operations).toHaveLength(descriptor.operations.length);
    for (const operation of descriptor.operations) {
      const discovered = result.operations.find(({ id }) => id === operation.id);
      expect(discovered?.availability).toEqual(operation.availability);
      expect(discovered?.preparedCli).toEqual(operation.preparedCli);
      expect(discovered?.mcpExecution).toBe('not-supported');
    }
    expect(result.nativeOnlyCli).toEqual(
      descriptor.nativeOnlyCli.map((route) => ({ ...route, mcpExecution: 'not-supported' })),
    );

    const routes = [...result.operations, ...result.nativeOnlyCli];
    const studioIds = routes
      .filter(({ preparedCli }) => preparedCli?.terminalStudio === 'listed')
      .map(({ id }) => id)
      .sort();
    expect(studioIds).toEqual(
      listJoyPreparedCliOperations()
        .map(({ id }) => id)
        .sort(),
    );
    expect(result.operations.find(({ id }) => id === 'text.setContent')).toMatchObject({
      availability: { deterministicCli: 'prepared-native' },
      preparedCli: { terminalStudio: 'listed' },
      mcpExecution: 'not-supported',
    });
    expect(result.operations.find(({ id }) => id === 'caption.setTemplate')).toMatchObject({
      availability: { deterministicCli: 'not-supported' },
      mcpExecution: 'not-supported',
    });
    expect(
      result.operations.find(({ id }) => id === 'caption.setTemplate')?.preparedCli,
    ).toBeUndefined();
    expect(
      result.nativeOnlyCli.find(({ id }) => id === 'timeline.setTrackLabelColor'),
    ).toMatchObject({
      preparedCli: { terminalStudio: 'not-listed' },
      mcpExecution: 'not-supported',
    });
  });

  it('rejects malformed messages and never answers valid unknown notifications', async () => {
    const s = session();
    s.input.end(
      'not-json\n[]\n' +
        frame({ jsonrpc: '2.0', method: 'unknown' }) +
        frame({ jsonrpc: '2.0', id: null, method: 'ping' }) +
        '{',
    );
    await s.done;
    expect(s.responses().map((r) => r.error.code)).toEqual([-32700, -32600, -32600, -32700]);
  });

  it('bounds message bytes across chunks with MCP_MESSAGE_TOO_LARGE error', async () => {
    const s = session();
    s.input.write(Buffer.alloc(MCP_MAX_LINE_BYTES, 32));
    s.input.end(Buffer.concat([Buffer.from('x\n'), Buffer.from(frame(initialize))]));
    await s.done;
    expect(s.responses()[0]).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32600, data: { code: 'MCP_MESSAGE_TOO_LARGE' } },
    });
  });

  it('rejects invalid UTF-8 without echoing input', async () => {
    const s = session();
    s.input.end(Buffer.from([0xff, 10]));
    await s.done;
    expect(s.responses()).toEqual([
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
    ]);
  });
});
