import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { buildPresetSceneDocument, EMPTY_ARTIFACT_STORE } from '@joy-media/commands';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  EMPTY_WORKFLOW_GRAPH,
  exportSceneDocumentToGlb,
} from '@joy-media/project-schema';
import { afterEach, describe, expect, it } from 'vitest';
import { MCP_PROTOCOL_VERSION } from './mcp-stdio.js';

const workspaceRoot = fileURLToPath(new URL('../../..', import.meta.url));
const cliEntrypoint = fileURLToPath(new URL('../bin/joy-media.mjs', import.meta.url));

async function startServer(sandboxDir: string, framing: 'ndjson' | 'content-length' = 'ndjson') {
  const child = spawn(
    process.execPath,
    [
      cliEntrypoint,
      'mcp',
      '--projects-root',
      join(sandboxDir, 'projects'),
      '--output-root',
      join(sandboxDir, 'outputs'),
      '--sqlite-path',
      join(sandboxDir, 'profile.sqlite'),
    ],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        HOME: sandboxDir,
        USERPROFILE: sandboxDir,
        APPDATA: join(sandboxDir, 'appdata'),
        LOCALAPPDATA: join(sandboxDir, 'localappdata'),
        JOY_MEDIA_HOME: join(sandboxDir, 'joy-home'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  if (framing === 'ndjson') {
    const lines = createInterface({ input: child.stdout });
    const iterator = lines[Symbol.asyncIterator]();
    return {
      child,
      async receive() {
        const next = await iterator.next();
        if (next.done) throw new Error(`MCP server closed stdout early: ${stderr}`);
        return JSON.parse(next.value) as Record<string, unknown>;
      },
      send(message: unknown) {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      },
      async close() {
        lines.close();
        child.stdin.end();
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once('error', reject);
          child.once('exit', (exitCode) => resolve(exitCode));
        });
        return { code, stderr };
      },
      async terminate() {
        lines.close();
        child.kill();
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once('exit', () => resolve());
        });
      },
    };
  }

  let buffer = Buffer.alloc(0);
  const queue: Record<string, unknown>[] = [];
  let pending: ((value: Record<string, unknown>) => void) | undefined;
  let streamEnded = false;

  const tryDrain = () => {
    while (true) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const headerText = buffer.subarray(0, headerEnd).toString('utf8');
      const match = /Content-Length:\s*(\d+)/iu.exec(headerText);
      if (!match) throw new Error(`Missing Content-Length header: ${headerText}`);
      const len = Number.parseInt(match[1]!, 10);
      const bodyStart = headerEnd + 4;
      if (buffer.byteLength < bodyStart + len) return;
      const jsonText = buffer.subarray(bodyStart, bodyStart + len).toString('utf8');
      buffer = buffer.subarray(bodyStart + len);
      const msg = JSON.parse(jsonText) as Record<string, unknown>;
      if (pending !== undefined) {
        const resolvePending = pending;
        pending = undefined;
        resolvePending(msg);
      } else {
        queue.push(msg);
      }
    }
  };

  child.stdout.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    tryDrain();
  });
  child.stdout.on('end', () => {
    streamEnded = true;
  });

  return {
    child,
    async receive() {
      if (queue.length > 0) return queue.shift()!;
      if (streamEnded) throw new Error(`Content-Length stream closed: ${stderr}`);
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        pending = resolve;
        child.once('exit', () => {
          if (pending !== undefined) {
            pending = undefined;
            reject(new Error(`MCP server exited early: ${stderr}`));
          }
        });
      });
    },
    send(message: unknown) {
      const payload = Buffer.from(JSON.stringify(message), 'utf8');
      child.stdin.write(`Content-Length: ${payload.byteLength}\r\n\r\n`);
      child.stdin.write(payload);
    },
    async close() {
      child.stdin.end();
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (exitCode) => resolve(exitCode));
      });
      return { code, stderr };
    },
    async terminate() {
      child.kill();
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
    },
  };
}

async function handshakeAndListTools(
  server: Awaited<ReturnType<typeof startServer>>,
  protocolVersion: '2025-03-26' | '2024-11-05' = MCP_PROTOCOL_VERSION,
) {
  server.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'joy-media-process-fixture', version: '1.0.0' },
    },
  });
  const initialized = await server.receive();
  expect(initialized).toMatchObject({
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'joy-media', version: '1.2.5' },
    },
  });

  server.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  server.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const listed = await server.receive();
  const names = (listed.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
  expect(names).toHaveLength(15);
  expect(names).toEqual([
    'joy_capabilities',
    'joy_project_open',
    'joy_project_inspect',
    'joy_targets_discover',
    'joy_edit',
    'joy_undo',
    'joy_render',
    'joy_job_cancel',
    'joy_list_operations',
    'joy_scene_write_html',
    'joy_scene_inspect_frame',
    'joy_bridges_status',
    'joy_generation_models',
    'joy_generation_submit',
    'joy_generation_status',
  ]);
}

function parseToolPayload(resp: Record<string, unknown>): Record<string, unknown> {
  const result = resp.result as { content?: Array<{ text: string }> } | undefined;
  return JSON.parse(result!.content![0]!.text) as Record<string, unknown>;
}

describe('built joy-media mcp stdio process', () => {
  let children: Awaited<ReturnType<typeof startServer>>[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(children.map((server) => server.terminate()));
    children = [];
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('handshakes, lists 11 tools on both 2025-03-26 NDJSON and 2024-11-05 Content-Length, and executes fused scene.importAndPlace / placePreset / undo', async () => {
    const sandboxDir = mkdtempSync(join(tmpdir(), 'joy-mcp-proc-'));
    tempDirs.push(sandboxDir);
    const projectsRoot = join(sandboxDir, 'projects');
    const sqlitePath = join(sandboxDir, 'profile.sqlite');
    mkdirSync(projectsRoot, { recursive: true });
    mkdirSync(join(sandboxDir, 'outputs'), { recursive: true });

    const projectId = 'proj-mcp-scene';
    const base = createEmptyEditorProject({
      projectId,
      title: 'MCP Scene Test',
      now: '2026-01-01T00:00:00Z',
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const seedStore = new SqliteProjectHeadStore(sqlitePath);
    const rev1 = seedStore.commit({
      projectId,
      expectedRevision: null,
      requestKey: 'seed-mcp',
      policyDigest: 'fixture',
      operationDigest: 'seed-mcp',
      bundle: {
        timeline: base.timeline,
        visual: base.visual,
        graph: EMPTY_WORKFLOW_GRAPH,
        artifacts: EMPTY_ARTIFACT_STORE,
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    }).resultingRevision;
    seedStore.close();

    // Check 2024-11-05 Content-Length exposes 9 tools cleanly
    const legacyServer = await startServer(sandboxDir, 'content-length');
    children.push(legacyServer);
    await handshakeAndListTools(legacyServer, '2024-11-05');
    expect(await legacyServer.close()).toEqual({ code: 0, stderr: '' });
    children = [];

    // Prepare confined GLB inside projectsRoot + verify outside-root rejection
    const presetScene = buildPresetSceneDocument('product-stage', { sceneId: 'mcp-glb-scene' });
    const glbBytes = exportSceneDocumentToGlb(presetScene);
    const glbSha256 = createHash('sha256').update(glbBytes).digest('hex');
    const confinedGlb = join(projectsRoot, 'hero-stage.glb');
    const outsideGlb = join(sandboxDir, 'escape-outside.glb');
    writeFileSync(confinedGlb, glbBytes);
    writeFileSync(outsideGlb, glbBytes);

    const serverA = await startServer(sandboxDir, 'ndjson');
    children.push(serverA);
    await handshakeAndListTools(serverA, '2025-03-26');

    // Fused Turn-1 Inspect returns capabilities & offline fonts alongside composition/tracks/scenes
    serverA.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'joy_project_inspect', arguments: { projectId } },
    });
    const inspected = parseToolPayload(await serverA.receive());
    expect(inspected).toMatchObject({
      ok: true,
      projectId,
      revision: rev1,
      capabilities: {
        supportedOperations: expect.arrayContaining([
          'scene.importAndPlace',
          'scene.placeScene',
          'scene.placePreset',
        ]),
        supports3dScenes: true,
        supportsHtmlScenes: true,
        geometry: expect.objectContaining({
          id: 'geometry',
          sidecar: 'sculta',
          tier: 'unavailable',
          available: false,
          probesAttempted: 0,
        }),
      },
      sidecars: {
        geometry: expect.objectContaining({
          id: 'geometry',
          sidecar: 'sculta',
          tier: 'unavailable',
          probesAttempted: 0,
        }),
      },
    });
    expect(
      (inspected.fonts as Array<{ family: string }>).some((f) => f.family === 'Vazirmatn Variable'),
    ).toBe(true);

    // Reject GLB escaping allowedProjectRoots
    serverA.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: rev1,
          idempotencyKey: 'escape-try',
          operation: {
            kind: 'scene.importAndPlace',
            glbPath: outsideGlb,
            targetTrack: 'new-visual-track',
            startUs: 0,
            durationUs: 3_000_000,
          },
        },
      },
    });
    const escapeResp = await serverA.receive();
    expect(escapeResp).toMatchObject({
      error: { data: { code: 'MCP_PATH_CONFINEMENT_VIOLATION' } },
    });

    // Apply fused scene.importAndPlace in one MCP turn
    serverA.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: rev1,
          idempotencyKey: 'mcp-import-1',
          operation: {
            kind: 'scene.importAndPlace',
            glbPath: confinedGlb,
            expectedSha256: glbSha256,
            sceneId: 'hero-stage',
            targetTrack: 'new-visual-track',
            startUs: 1_000_000,
            durationUs: 5_000_000,
            camera: 'fit',
            lighting: 'three-point',
            take: { animationId: 'turntable', loopDurationUs: 4_000_000 },
          },
        },
      },
    });
    const importPayload = parseToolPayload(await serverA.receive());
    expect(importPayload).toMatchObject({
      ok: true,
      projectId,
      previousRevision: rev1,
      operationKind: 'scene.importAndPlace',
      sceneId: 'hero-stage',
      sourceSha256: glbSha256,
      replayed: false,
    });
    const rev2 = importPayload.revision as string;
    const clipId = importPayload.clipId as string;
    const trackId = importPayload.trackId as string;
    expect(await serverA.close()).toEqual({ code: 0, stderr: '' });
    children = [];

    // Remove intake GLB on disk, reconnect fresh MCP server, verify idempotent replay + CAS conflict + undo
    unlinkSync(confinedGlb);
    expect(existsSync(confinedGlb)).toBe(false);

    const serverB = await startServer(sandboxDir, 'ndjson');
    children.push(serverB);
    await handshakeAndListTools(serverB, '2025-03-26');

    serverB.send({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: rev1,
          idempotencyKey: 'mcp-import-1',
          operation: {
            kind: 'scene.importAndPlace',
            glbPath: confinedGlb,
            expectedSha256: glbSha256,
            sceneId: 'hero-stage',
            targetTrack: 'new-visual-track',
            startUs: 1_000_000,
            durationUs: 5_000_000,
            camera: 'fit',
            lighting: 'three-point',
            take: { animationId: 'turntable', loopDurationUs: 4_000_000 },
          },
        },
      },
    });
    expect(parseToolPayload(await serverB.receive())).toMatchObject({
      ok: true,
      revision: rev2,
      replayed: true,
    });

    // Changed digest -> IDEMPOTENCY_CONFLICT
    serverB.send({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: rev1,
          idempotencyKey: 'mcp-import-1',
          operation: {
            kind: 'scene.importAndPlace',
            glbPath: confinedGlb,
            expectedSha256: 'a'.repeat(64),
            sceneId: 'hero-stage',
            targetTrack: 'new-visual-track',
            startUs: 1_000_000,
            durationUs: 5_000_000,
            camera: 'fit',
            lighting: 'three-point',
            take: { animationId: 'turntable', loopDurationUs: 4_000_000 },
          },
        },
      },
    });
    expect(parseToolPayload(await serverB.receive())).toMatchObject({
      ok: false,
      code: 'IDEMPOTENCY_CONFLICT',
    });

    // Stale expectedRevision -> REVISION_CONFLICT
    serverB.send({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: rev1,
          idempotencyKey: 'mcp-preset-stale',
          operation: {
            kind: 'scene.placePreset',
            presetId: 'default-cube',
            targetTrack: trackId,
            startUs: 7_000_000,
            durationUs: 3_000_000,
          },
        },
      },
    });
    expect(parseToolPayload(await serverB.receive())).toMatchObject({
      ok: false,
      code: 'REVISION_CONFLICT',
      actualRevision: rev2,
    });

    // Single joy_undo rolls back entire fused placement cleanly
    serverB.send({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'joy_undo',
        arguments: {
          projectId,
          expectedRevision: rev2,
          idempotencyKey: 'mcp-undo-1',
        },
      },
    });
    const undoPayload = parseToolPayload(await serverB.receive());
    expect(undoPayload).toMatchObject({
      ok: true,
      restoredRevision: rev1,
    });
    const revAfterUndo = undoPayload.revision as string;

    serverB.send({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'joy_project_inspect', arguments: { projectId } },
    });
    const afterUndoInspect = parseToolPayload(await serverB.receive());
    expect(afterUndoInspect).toMatchObject({
      ok: true,
      revision: revAfterUndo,
      scenes: [],
    });
    expect((afterUndoInspect.clips as Array<{ id: string }>).some((c) => c.id === clipId)).toBe(
      false,
    );

    // S5 MCP: confirm all 11 tools, geometry capability on joy_capabilities, and fused preset fallback + joy_undo
    serverB.send({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} });
    const toolsResp = (await serverB.receive()) as { result: { tools: Array<{ name: string }> } };
    expect(toolsResp.result.tools).toHaveLength(15);

    serverB.send({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'joy_capabilities', arguments: {} },
    });
    const capPayload = parseToolPayload(await serverB.receive());
    expect(capPayload).toMatchObject({
      ok: true,
      capabilities: {
        geometry: expect.objectContaining({
          id: 'geometry',
          sidecar: 'sculta',
          tier: 'unavailable',
          probesAttempted: 0,
        }),
      },
      sidecars: {
        geometry: expect.objectContaining({
          id: 'geometry',
          sidecar: 'sculta',
          tier: 'unavailable',
          probesAttempted: 0,
        }),
      },
    });

    serverB.send({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'joy_edit',
        arguments: {
          projectId,
          expectedRevision: revAfterUndo,
          idempotencyKey: 'mcp-sculta-fallback-1',
          operation: {
            kind: 'scene.importAndPlace',
            scultaInlineSource: 'prism(1, 2, 1);',
            presetFallback: 'wayfinder-beacon',
            targetTrack: 'new-visual-track',
            startUs: 0,
            durationUs: 4_000_000,
            camera: 'fit',
            lighting: 'three-point',
          },
        },
      },
    });
    const fallbackEdit = parseToolPayload(await serverB.receive());
    expect(fallbackEdit).toMatchObject({
      ok: true,
      operationKind: 'scene.importAndPlace',
      mode: 'preset-fallback',
      substitutedPreset: 'wayfinder-beacon',
      probesAttempted: 0,
      capabilityTier: 'unavailable',
      replayed: false,
    });
    expect(typeof fallbackEdit.fallbackReason).toBe('string');

    serverB.send({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'joy_undo',
        arguments: {
          projectId,
          expectedRevision: fallbackEdit.revision,
          idempotencyKey: 'mcp-sculta-fallback-undo-1',
        },
      },
    });
    const undoFallback = parseToolPayload(await serverB.receive());
    expect(undoFallback).toMatchObject({
      ok: true,
      restoredRevision: revAfterUndo,
    });

    expect(await serverB.close()).toEqual({ code: 0, stderr: '' });
    children = [];
  });
});
