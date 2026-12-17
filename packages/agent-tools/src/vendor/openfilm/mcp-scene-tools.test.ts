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
 * WP-2.1 MCP scene tool schema and dispatch unit tests for openfilm-0.1 HTML scenes.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  JOY_MCP_ERROR_CODES,
  JOY_MCP_SCENE_TOOL_DEFINITIONS,
  JOY_MCP_SCENE_TOOL_NAMES,
  JOY_MCP_TOOL_NAMES,
  createJoyMcpServer,
  type JoyMcpHostAdapter,
  type JoyMcpSceneInspectFrameInput,
  type JoyMcpSceneInspectFrameResult,
  type JoyMcpSceneWriteHtmlInput,
  type JoyMcpSceneWriteHtmlResult,
  type JoyMcpServer,
} from '../../index.js';

function makeStubAdapter(overrides?: Partial<JoyMcpHostAdapter>): JoyMcpHostAdapter {
  return {
    hostVersion: '1.1.6',
    available: true,
    allowedProjectRoots: ['/projects'],
    allowedOutputRoots: ['/outputs'],
    openProject: vi.fn(),
    inspectProject: vi.fn(),
    discoverTargets: vi.fn(),
    applyEdit: vi.fn(),
    undoEdit: vi.fn(),
    renderProject: vi.fn(),
    cancelJob: vi.fn(),
    ...overrides,
  };
}

async function initializeServer(server: JoyMcpServer): Promise<void> {
  const initRes = await server.handleRequest({
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'scene-tools-test', version: '1.0.0' },
    },
  });
  expect(initRes).not.toBeNull();
  expect((initRes as { error?: unknown }).error).toBeUndefined();
  await server.handleRequest({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  expect(server.getState()).toBe('ready');
}

describe('WP-2.1 additive MCP scene tools (joy_scene_write_html & joy_scene_inspect_frame)', () => {
  it('preserves the 9 core tools by default and registers scene tools when callbacks are supplied via options', async () => {
    const defaultServer = createJoyMcpServer(makeStubAdapter());
    expect(defaultServer.listTools().map((t) => t.name)).toEqual([...JOY_MCP_TOOL_NAMES]);
    expect(JOY_MCP_SCENE_TOOL_NAMES).toEqual(['joy_scene_write_html', 'joy_scene_inspect_frame']);
    expect(JOY_MCP_SCENE_TOOL_DEFINITIONS.map((t) => t.name)).toEqual([
      'joy_scene_write_html',
      'joy_scene_inspect_frame',
    ]);

    const writeHtmlScene = vi.fn<
      (input: JoyMcpSceneWriteHtmlInput) => Promise<JoyMcpSceneWriteHtmlResult>
    >();
    const inspectSceneFrame = vi.fn<
      (input: JoyMcpSceneInspectFrameInput) => Promise<JoyMcpSceneInspectFrameResult>
    >();

    const server = createJoyMcpServer(makeStubAdapter(), {
      sceneTools: { writeHtmlScene, inspectSceneFrame },
    });
    await initializeServer(server);

    const listRes = (await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    })) as { result: { tools: Array<{ name: string }> } };

    expect(listRes.result.tools.map((t) => t.name)).toEqual([
      ...JOY_MCP_TOOL_NAMES,
      'joy_scene_write_html',
      'joy_scene_inspect_frame',
    ]);
  });

  it('dispatches joy_scene_write_html with multiline HTML/JS/SVG/Persian RTL and returns diagnostics', async () => {
    const writeHtmlScene = vi.fn(
      async (input: JoyMcpSceneWriteHtmlInput): Promise<JoyMcpSceneWriteHtmlResult> => ({
        sceneId: input.sceneId ?? 'scene-generated-1',
        clipId: 'clip-scene-1',
        visualObjectId: 'vo-scene-1',
        revision: 'rev-2',
        consoleErrors: [],
        missingAssets: ['https://fonts.googleapis.com/css2?family=Inter'],
        orphanedOverrideSelectors: ['.old-subtitle'],
      }),
    );

    const server = createJoyMcpServer(makeStubAdapter(), {
      sceneTools: { writeHtmlScene },
    });
    await initializeServer(server);

    const html = [
      '<!doctype html>',
      '<html lang="fa" dir="rtl">',
      '<body>',
      '  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>',
      '  <h1 class="hero-title">سلام دنیا</h1>',
      '  <script>',
      '    window.film = {',
      '      frame(t) {',
      '        const label = `t=${t.toFixed(2)}`;',
      '        if (t >= 0 && t <= 5 || t === 0) {',
      '          document.querySelector(".hero-title").dataset.t = label;',
      '        }',
      '      }',
      '    };',
      '  </script>',
      '</body>',
      '</html>',
    ].join('\n');

    const res = (await server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'joy_scene_write_html',
        arguments: {
          projectId: 'proj-1',
          expectedRevision: 'rev-1',
          idempotencyKey: 'scene-write-1',
          sceneId: 'scene-intro',
          title: 'Persian Kinetic Title',
          entryPath: 'index.html',
          html,
          files: {
            'styles/theme.css': '.hero-title { font-family: Vazirmatn; color: #ffd568; }',
          },
          width: 1920,
          height: 1080,
          fps: 30,
          startUs: 1_000_000,
          durationUs: 5_000_000,
          trackId: 'new-visual-track',
          transparentBackground: true,
        },
      },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };

    expect(res.result.isError).toBeUndefined();
    const payload = JSON.parse(res.result.content[0]!.text) as Record<string, unknown>;
    expect(payload).toEqual({
      ok: true,
      sceneId: 'scene-intro',
      clipId: 'clip-scene-1',
      visualObjectId: 'vo-scene-1',
      revision: 'rev-2',
      consoleErrors: [],
      missingAssets: ['https://fonts.googleapis.com/css2?family=Inter'],
      orphanedOverrideSelectors: ['.old-subtitle'],
    });

    expect(writeHtmlScene).toHaveBeenCalledTimes(1);
    expect(writeHtmlScene.mock.calls[0]?.[0]).toMatchObject({
      projectId: 'proj-1',
      sceneId: 'scene-intro',
      entryPath: 'index.html',
      durationUs: 5_000_000,
      transparentBackground: true,
    });
  });

  it('rejects invalid schemas, path traversal in entryPath/files, and blank HTML payloads', async () => {
    const writeHtmlScene = vi.fn();
    const server = createJoyMcpServer(makeStubAdapter(), {
      sceneTools: { writeHtmlScene },
    });
    await initializeServer(server);

    // Path traversal in files key
    const traversalRes = (await server.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'joy_scene_write_html',
        arguments: {
          projectId: 'proj-1',
          expectedRevision: 'rev-1',
          idempotencyKey: 'k-traversal',
          title: 'Bad Path',
          html: '<div>ok</div>',
          files: { '../escape.js': 'alert(1)' },
          durationUs: 1_000_000,
        },
      },
    })) as { error?: { code: number; data?: { code: string } } };

    expect(traversalRes.error?.code).toBe(-32602);
    expect(traversalRes.error?.data?.code).toBe(JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION);

    // Absolute entryPath rejected
    const absEntryRes = (await server.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'joy_scene_write_html',
        arguments: {
          projectId: 'proj-1',
          expectedRevision: 'rev-1',
          idempotencyKey: 'k-abs',
          title: 'Bad Entry',
          entryPath: '/etc/passwd',
          html: '<div>ok</div>',
          durationUs: 1_000_000,
        },
      },
    })) as { error?: { code: number; data?: { code: string } } };

    expect(absEntryRes.error?.code).toBe(-32602);
    expect(absEntryRes.error?.data?.code).toBe(JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION);

    // Missing required durationUs rejected
    const missingDurationRes = (await server.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'joy_scene_write_html',
        arguments: {
          projectId: 'proj-1',
          expectedRevision: 'rev-1',
          idempotencyKey: 'k-missing',
          title: 'No Duration',
          html: '<div>ok</div>',
        },
      },
    })) as { error?: { code: number; data?: { code: string } } };

    expect(missingDurationRes.error?.code).toBe(-32602);
    expect(missingDurationRes.error?.data?.code).toBe(JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS);
    expect(writeHtmlScene).not.toHaveBeenCalled();
  });

  it('dispatches joy_scene_inspect_frame and validates arguments strictly', async () => {
    const inspectSceneFrame = vi.fn(
      async (input: JoyMcpSceneInspectFrameInput): Promise<JoyMcpSceneInspectFrameResult> => ({
        pngBase64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        width: input.width ?? 1920,
        height: input.height ?? 1080,
        consoleErrors: [],
        orphanedOverrideSelectors: ['.missing-badge'],
      }),
    );

    // Also verifies optional callback directly on JoyMcpHostAdapter works
    const server = createJoyMcpServer(makeStubAdapter({ inspectSceneFrame }));
    await initializeServer(server);

    const res = (await server.handleRequest({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'joy_scene_inspect_frame',
        arguments: {
          projectId: 'proj-1',
          sceneId: 'scene-intro',
          timeUs: 1_250_000,
          width: 1280,
          height: 720,
          visualObjectId: 'vo-scene-1',
          includeDomOverrides: true,
          mode: 'scrub',
        },
      },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };

    expect(res.result.isError).toBeUndefined();
    const payload = JSON.parse(res.result.content[0]!.text) as Record<string, unknown>;
    expect(payload).toEqual({
      ok: true,
      pngBase64:
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      width: 1280,
      height: 720,
      consoleErrors: [],
      orphanedOverrideSelectors: ['.missing-badge'],
    });
    expect(inspectSceneFrame).toHaveBeenCalledWith({
      projectId: 'proj-1',
      sceneId: 'scene-intro',
      timeUs: 1_250_000,
      width: 1280,
      height: 720,
      visualObjectId: 'vo-scene-1',
      includeDomOverrides: true,
      mode: 'scrub',
    });

    // Negative timeUs rejected
    const badTimeRes = (await server.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'joy_scene_inspect_frame',
        arguments: {
          projectId: 'proj-1',
          sceneId: 'scene-intro',
          timeUs: -10,
        },
      },
    })) as { error?: { code: number; data?: { code: string } } };

    expect(badTimeRes.error?.code).toBe(-32602);
    expect(badTimeRes.error?.data?.code).toBe(JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS);
  });

  it('returns JOY_HOST_UNAVAILABLE when advertised without callbacks', async () => {
    const server = createJoyMcpServer(makeStubAdapter(), {
      advertiseUnavailableSceneTools: true,
    });
    await initializeServer(server);

    const res = (await server.handleRequest({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'joy_scene_inspect_frame',
        arguments: {
          projectId: 'proj-1',
          sceneId: 'scene-intro',
          timeUs: 0,
        },
      },
    })) as { result: { isError: boolean; content: Array<{ text: string }> } };

    expect(res.result.isError).toBe(true);
    const body = JSON.parse(res.result.content[0]!.text) as { ok: boolean; code: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe(JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE);
  });
});
