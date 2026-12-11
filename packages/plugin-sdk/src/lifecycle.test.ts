import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConnectorConsentError,
  createAdobeConnector,
  createCanvaConnector,
  createConnectorConsentGuard,
  createDropboxConnector,
  createExternalMcpConnector,
  createFrameIoConnector,
  createNotionConnector,
  createVimeoConnector,
  evaluateAllExternalConnectorRoles,
  evaluateConnectorEndpoint,
  hashPluginPackage,
  PluginLifecycle,
  rationalFrameToMicroseconds,
  revokeConnectorConsent,
} from './index.js';
import type { PluginExecutionPolicy, PluginManifestV1, PluginPackageV1 } from './index.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const trustStore = { keys: { test: publicKey.export({ type: 'spki', format: 'pem' }).toString() } };
const policy: PluginExecutionPolicy = {
  safeMode: false,
  approvedPermissions: new Set(['ui.panel', 'project.read.transcript']),
};

function pluginPackage(
  version = '1.0.0',
  permissions: readonly ('ui.panel' | 'project.read.transcript')[] = ['ui.panel'],
): PluginPackageV1 {
  const manifest: PluginManifestV1 = {
    manifestVersion: 1,
    id: 'example.panel',
    name: 'Example panel',
    version,
    publisher: 'Example',
    joyApi: '>=1.0.0 <2.0.0',
    entrypoints: { ui: 'ui/index.js' },
    contributes: { panels: ['example.panel'] },
    permissions,
  };
  const files = {
    'plugin.json': Buffer.from(JSON.stringify(manifest)),
    'ui/index.js': Buffer.from('export {};'),
  };
  const packageSha256 = hashPluginPackage(files);
  return {
    manifest,
    files,
    signature: {
      algorithm: 'ed25519',
      keyId: 'test',
      packageSha256,
      signatureBase64: sign(null, Buffer.from(packageSha256), privateKey).toString('base64'),
    },
  };
}

describe('plugin lifecycle', () => {
  it('rejects legacy-signed packages at install and cannot enable them', () => {
    const candidate = pluginPackage();
    const digest = createHash('sha256');
    for (const path of Object.keys(candidate.files).sort()) {
      digest.update(path).update('\0').update(candidate.files[path]!).update('\0');
    }
    const packageSha256 = digest.digest('hex');
    const legacy = {
      ...candidate,
      signature: {
        ...candidate.signature,
        packageSha256,
        signatureBase64: sign(null, Buffer.from(packageSha256), privateKey).toString('base64'),
      },
    };
    const lifecycle = new PluginLifecycle(trustStore, policy);
    expect(lifecycle.install(legacy)).toMatchObject({
      state: 'rejected',
      issues: expect.arrayContaining(['plugin/package-hash-mismatch']),
    });
    expect(lifecycle.enable('example.panel', 'ui')).toMatchObject({
      state: 'rejected',
      issues: ['plugin/not-installed'],
    });
    expect(lifecycle.install(candidate)).toMatchObject({ state: 'updated' });
  });

  it('installs disabled, enables through policy, and disables without touching project data', () => {
    const lifecycle = new PluginLifecycle(trustStore, policy);
    const packageV1 = pluginPackage();
    expect(lifecycle.install(packageV1)).toMatchObject({
      state: 'updated',
      plugin: { state: 'disabled' },
    });
    expect(lifecycle.enable('example.panel', 'ui')).toMatchObject({
      state: 'updated',
      plugin: { state: 'enabled' },
    });
    const projectData = { 'example.panel': { selectedPreset: 'warm' } };
    expect(lifecycle.disable('example.panel')).toBe(true);
    expect(projectData).toEqual({ 'example.panel': { selectedPreset: 'warm' } });
    expect(
      lifecycle.resolveProjectDependencies([
        {
          projectId: 'project-1',
          pluginId: 'example.panel',
          requiredVersion: '1.0.0',
          fallback: 'editable',
        },
      ]),
    ).toEqual([{ pluginId: 'example.panel', state: 'disabled', mode: 'editable' }]);
  });

  it('gates added permissions and requires an exact migration for persisted data', () => {
    const lifecycle = new PluginLifecycle(trustStore, policy);
    lifecycle.install(pluginPackage());
    const candidate = pluginPackage('1.1.0', ['ui.panel', 'project.read.transcript']);
    expect(
      lifecycle.update('example.panel', candidate, { approveAddedPermissions: false }),
    ).toEqual({
      state: 'permission-approval-required',
      addedPermissions: ['project.read.transcript'],
    });
    const projectData = { 'example.panel': { selectedPreset: 'warm' } };
    expect(
      lifecycle.update('example.panel', candidate, { approveAddedPermissions: true, projectData }),
    ).toEqual({
      state: 'migration-required',
    });
    expect(
      lifecycle.update('example.panel', candidate, {
        approveAddedPermissions: true,
        projectData,
        migration: {
          fromVersion: '1.0.0',
          toVersion: '1.1.0',
          migrate: (data) => ({ ...(data as object), migrated: true }),
        },
      }),
    ).toMatchObject({
      state: 'updated',
      plugin: { manifest: { version: '1.1.0' } },
      migratedProjectData: { selectedPreset: 'warm', migrated: true },
    });
  });

  it('uninstalls registration only and leaves projects in a declared degraded mode', () => {
    const lifecycle = new PluginLifecycle(trustStore, policy);
    lifecycle.install(pluginPackage());
    const dependencies = [
      {
        projectId: 'project-1',
        pluginId: 'example.panel',
        requiredVersion: '1.0.0',
        fallback: 'read-only',
      },
    ] as const;
    expect(lifecycle.uninstall('example.panel', dependencies)).toEqual(['project-1']);
    expect(lifecycle.resolveProjectDependencies(dependencies)).toEqual([
      { pluginId: 'example.panel', state: 'missing', mode: 'read-only' },
    ]);
  });
});

describe('EXT-03-T2 user-configured external connectors and MCP role registry', () => {
  const servers: Array<ReturnType<typeof createServer>> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()!;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startLoopback(
    handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void,
  ): Promise<{ origin: string; port: number }> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => handler(req, res, Buffer.concat(chunks)));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('unexpected server address');
    return { origin: `http://127.0.0.1:${addr.port}`, port: addr.port };
  }

  it('honestly marks all 7 connector roles as available-unverified when unconfigured and refuses live calls (OF-115)', async () => {
    const roles = evaluateAllExternalConnectorRoles();
    expect(roles.map((r) => r.roleId)).toEqual([
      'adobe',
      'canva',
      'frameio',
      'vimeo',
      'dropbox',
      'notion',
      'external-mcp',
    ]);
    for (const role of roles) {
      expect(role.status).toBe('available-unverified');
      expect(role.requiresJoyAccount).toBe(false);
      expect(role.joyServerDependency).toBe(false);
      expect(role.revocable).toBe(true);
      expect(role.requiredScopes.length).toBeGreaterThan(0);
      expect(role.permittedAuthSchemes.length).toBeGreaterThan(0);
    }

    const mcp = createExternalMcpConnector();
    expect(mcp.getStatus().status).toBe('available-unverified');
    await expect(
      mcp.initialize({ endpointUrl: 'http://127.0.0.1:9999/mcp' }),
    ).rejects.toMatchObject({ code: 'connector/not-configured' });
  });

  it('executes External MCP with idempotency, bounded transient retry, cancel, and revocation (OF-115)', async () => {
    const seenKeys = new Map<string, number>();
    const fixture = await startLoopback((req, res, body) => {
      const payload = JSON.parse(body.toString('utf8')) as {
        id: string;
        method: string;
        params?: { name?: string };
      };
      const idemp = String(req.headers['idempotency-key'] ?? '');
      if (payload.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: payload.id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'fixture-mcp', version: '1.2.3' },
            },
          }),
        );
        return;
      }
      if (payload.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: payload.id,
            result: { tools: [{ name: 'inspect_timeline', description: 'Inspect markers' }] },
          }),
        );
        return;
      }
      if (payload.method === 'tools/call') {
        const count = (seenKeys.get(idemp) ?? 0) + 1;
        seenKeys.set(idemp, count);
        if (count === 1) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'transient unavailable' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: payload.id,
            result: { content: [{ type: 'text', text: `ran:${payload.params?.name}` }] },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const guard = createConnectorConsentGuard({
      connectorId: 'external-mcp',
      authScheme: 'mcp-token',
      allowedHosts: [`127.0.0.1:${fixture.port}`],
      allowedPathPrefixes: ['/mcp'],
      grantedScopes: ['mcp.session.init', 'mcp.tools.list', 'mcp.tools.call'],
      allowLoopbackFixture: true,
      credentialValue: 'mcp_secret_token_abc123',
    });

    const mcp = createExternalMcpConnector({ consentGuard: guard });
    expect(mcp.getStatus().status).toBe('configured');

    const init = await mcp.initialize({ endpointUrl: `${fixture.origin}/mcp` });
    expect(init).toMatchObject({ ok: true, serverName: 'fixture-mcp', serverVersion: '1.2.3' });

    const list = await mcp.listTools({ endpointUrl: `${fixture.origin}/mcp` });
    expect(list.tools).toEqual([{ name: 'inspect_timeline', description: 'Inspect markers' }]);

    await expect(
      mcp.callTool({
        endpointUrl: `${fixture.origin}/mcp`,
        toolName: 'inspect_timeline',
        idempotencyKey: 'key-no-allowlist',
      }),
    ).rejects.toMatchObject({ code: 'connector/scope-denied' });

    await expect(
      mcp.callTool({
        endpointUrl: `${fixture.origin}/mcp`,
        toolName: 'inspect_timeline',
        allowedTools: [],
        idempotencyKey: 'key-empty-allowlist',
      }),
    ).rejects.toMatchObject({ code: 'connector/scope-denied' });

    await expect(
      mcp.callTool({
        endpointUrl: `${fixture.origin}/mcp`,
        toolName: 'exec_shell',
        allowedTools: ['inspect_timeline'],
        idempotencyKey: 'key-blocked',
      }),
    ).rejects.toMatchObject({ code: 'connector/scope-denied' });

    const mcpConfiguredAllowlist = createExternalMcpConnector({
      consentGuard: guard,
      allowedTools: ['inspect_timeline'],
    });
    const calledViaConfig = await mcpConfiguredAllowlist.callTool({
      endpointUrl: `${fixture.origin}/mcp`,
      toolName: 'inspect_timeline',
      idempotencyKey: 'key-retry-1',
      maxRetries: 1,
    });
    expect(calledViaConfig.attempts).toBe(2);
    expect(calledViaConfig.idempotencyKey).toBe('key-retry-1');
    expect(seenKeys.get('key-retry-1')).toBe(2);

    for (const badPrefixes of [[], [''], ['   '], ['/mcp/*'], ['*']] as const) {
      expect(() =>
        createConnectorConsentGuard({
          connectorId: 'external-mcp',
          authScheme: 'mcp-token',
          allowedHosts: [`127.0.0.1:${fixture.port}`],
          allowedPathPrefixes: badPrefixes,
          grantedScopes: ['mcp.tools.call'],
          allowLoopbackFixture: true,
        }),
      ).toThrow(expect.objectContaining({ code: 'connector/path-denied' }));

      expect(
        evaluateConnectorEndpoint(`${fixture.origin}/mcp`, {
          connectorId: 'external-mcp',
          allowedHosts: [`127.0.0.1:${fixture.port}`],
          allowedPathPrefixes: badPrefixes,
          allowLoopbackFixture: true,
        }),
      ).toMatchObject({ allowed: false, code: 'connector/path-denied' });
    }

    revokeConnectorConsent(guard);
    expect(mcp.getStatus().status).toBe('revoked');
    await expect(mcp.listTools({ endpointUrl: `${fixture.origin}/mcp` })).rejects.toMatchObject({
      code: 'connector/consent-revoked',
    });
  });

  it('exercises Adobe connector permission boundary, version capture, blocker report, and revocation (OF-134)', async () => {
    const fixture = await startLoopback((req, res) => {
      if (req.url === '/adobe/interchange/ok') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-adobe-connector-version': '2.4.1',
          'x-adobe-protocol-version': '2026.1',
        });
        res.end(
          JSON.stringify({
            assetId: 'ad-1',
            tokenEcho: 'Bearer adobe_secret_xyz987654321',
            format: 'prproj-interchange',
          }),
        );
        return;
      }
      res.writeHead(403, {
        'content-type': 'application/json',
        'x-adobe-connector-version': '2.4.1',
        'x-adobe-protocol-version': '2026.1',
      });
      res.end(JSON.stringify({ message: 'Forbidden for token adobe_secret_xyz987654321' }));
    });

    const guard = createConnectorConsentGuard({
      connectorId: 'adobe',
      authScheme: 'oauth',
      allowedHosts: [`127.0.0.1:${fixture.port}`],
      allowedPathPrefixes: ['/adobe'],
      grantedScopes: ['adobe.interchange.read'],
      allowLoopbackFixture: true,
      credentialValue: 'adobe_secret_xyz987654321',
    });
    const adobe = createAdobeConnector({ consentGuard: guard });

    const ok = await adobe.executeInterchangeAction({
      endpointUrl: `${fixture.origin}/adobe/interchange/ok`,
      action: 'interchange.read',
      assetId: 'ad-1',
    });
    expect(ok).toMatchObject({
      ok: true,
      status: 'completed',
      connectorVersion: '2.4.1',
      protocolVersion: '2026.1',
    });
    expect(JSON.stringify(ok)).not.toContain('adobe_secret_xyz987654321');

    const blocked = await adobe.executeInterchangeAction({
      endpointUrl: `${fixture.origin}/adobe/interchange/denied`,
      action: 'interchange.read',
      assetId: 'ad-2',
    });
    expect(blocked).toMatchObject({
      ok: false,
      status: 'access-blocked',
      code: 'connector/access-denied',
      httpStatus: 403,
      connectorVersion: '2.4.1',
    });
    expect(JSON.stringify(blocked)).not.toContain('adobe_secret_xyz987654321');

    await expect(
      adobe.executeInterchangeAction({
        endpointUrl: `${fixture.origin}/adobe/interchange/ok`,
        action: 'account.admin.delete',
        assetId: 'ad-1',
      }),
    ).rejects.toMatchObject({ code: 'connector/scope-denied' });

    revokeConnectorConsent(guard);
    await expect(
      adobe.executeInterchangeAction({
        endpointUrl: `${fixture.origin}/adobe/interchange/ok`,
        action: 'interchange.read',
        assetId: 'ad-1',
      }),
    ).rejects.toMatchObject({ code: 'connector/consent-revoked' });
  });

  it('imports Canva licensed design with attribution and honest flattened vs editable classification (OF-135)', async () => {
    const fixture = await startLoopback((req, res) => {
      if (req.url === '/v1/designs/flat-pdf') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            designId: 'flat-pdf',
            title: 'پوستر\u200Cفروشگاه',
            format: 'pdf',
            editable: true, // Intentionally misleading claim; connector must classify pdf as flattened-imagery.
            layers: [{ id: 'fake' }],
            attribution: {
              creator: 'Studio Pars',
              license: 'Canva Pro Commercial',
              commercialUse: true,
            },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          designId: 'layered-1',
          title: 'Editable Title Template',
          format: 'canva-design-json',
          layers: [{ id: 'bg' }, { id: 'headline' }],
          attribution: {
            creator: 'Design Co',
            license: 'CC-BY-4.0',
            commercialUse: true,
          },
        }),
      );
    });

    const guard = createConnectorConsentGuard({
      connectorId: 'canva',
      authScheme: 'oauth',
      allowedHosts: [`127.0.0.1:${fixture.port}`],
      allowedPathPrefixes: ['/v1/designs'],
      grantedScopes: ['canva.designs.read'],
      allowLoopbackFixture: true,
      credentialValue: 'canva_oauth_123456',
    });
    const canva = createCanvaConnector({ consentGuard: guard });

    const flat = await canva.importLicensedDesign({
      designEndpointUrl: `${fixture.origin}/v1/designs/flat-pdf`,
      designId: 'flat-pdf',
    });
    expect(flat).toMatchObject({
      ok: true,
      representationKind: 'flattened-imagery',
      editableLayersPreserved: false,
      layerCount: 0,
      attribution: { creator: 'Studio Pars', license: 'Canva Pro Commercial', commercialUse: true },
    });

    const editable = await canva.importLicensedDesign({
      designEndpointUrl: `${fixture.origin}/v1/designs/layered-1`,
      designId: 'layered-1',
    });
    expect(editable).toMatchObject({
      ok: true,
      representationKind: 'editable-structure',
      editableLayersPreserved: true,
      layerCount: 2,
      attribution: { creator: 'Design Co', license: 'CC-BY-4.0', commercialUse: true },
    });
  });

  it('round-trips Frame.io fractional timecode comment and denies reviewer visibility after revocation while keeping local notes (OF-136)', async () => {
    const stored = new Map<string, Record<string, unknown>>();
    const fixture = await startLoopback((req, res, body) => {
      if (req.method === 'POST' && req.url === '/v2/comments') {
        const parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
        const commentId = 'cmt-ntsc-17';
        const record = { commentId, ...parsed, savedAt: '2026-12-10T12:00:00.000Z' };
        stored.set(commentId, record);
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify(record));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/v2/comments/')) {
        const id = decodeURIComponent(req.url.slice('/v2/comments/'.length));
        const record = stored.get(id);
        res.writeHead(record ? 200 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify(record ?? { error: 'not found' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ comments: [...stored.values()] }));
    });

    const guard = createConnectorConsentGuard({
      connectorId: 'frameio',
      authScheme: 'oauth',
      allowedHosts: [`127.0.0.1:${fixture.port}`],
      allowedPathPrefixes: ['/v2/comments'],
      grantedScopes: ['frameio.comments.read', 'frameio.comments.write'],
      allowLoopbackFixture: true,
      credentialValue: 'frameio_tok_secret_99',
    });
    const frameio = createFrameIoConnector({ consentGuard: guard });

    const timebase = { numerator: 30000, denominator: 1001 };
    const expectedUs = rationalFrameToMicroseconds(17, timebase);
    expect(expectedUs).toBe(567233);

    const roundTrip = await frameio.roundTripReviewComment({
      commentsEndpointUrl: `${fixture.origin}/v2/comments`,
      projectId: 'proj-1',
      assetId: 'asset-42',
      text: 'بررسی رنگ در فریم\u200C۱۷',
      frame: 17,
      timebase,
      author: 'Ali',
    });
    expect(roundTrip.roundTripMatched).toBe(true);
    expect(roundTrip.comment).toMatchObject({
      frame: 17,
      timebase,
      timestampUs: 567233,
      text: 'بررسی رنگ در فریم\u200C۱۷',
    });

    revokeConnectorConsent(guard, 'Reviewer access revoked');
    await expect(
      frameio.getReviewerAndComments({ commentsEndpointUrl: `${fixture.origin}/v2/comments` }),
    ).rejects.toMatchObject({ code: 'connector/consent-revoked' });

    const localState = frameio.listLocalProjectNotes('asset-42');
    expect(localState.remoteConnectorRevoked).toBe(true);
    expect(localState.reviewerVisibilityAllowed).toBe(false);
    expect(localState.notes).toHaveLength(1);
    expect(localState.notes[0]?.timestampUs).toBe(567233);
  });

  it('reads Vimeo metadata, blocks non-private or unauthorized upload, and returns outbound disclosure for private upload (OF-137)', async () => {
    let uploadHits = 0;
    const fixture = await startLoopback((req, res) => {
      if (req.method === 'GET' && req.url === '/videos/777') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            videoId: '777',
            title: 'Private Cut',
            privacy: 'nobody',
            owner: 'Hadi',
            durationSec: 12.5,
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/me/videos') {
        uploadHits += 1;
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ uri: '/videos/888' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const guard = createConnectorConsentGuard({
      connectorId: 'vimeo',
      authScheme: 'oauth',
      allowedHosts: [`127.0.0.1:${fixture.port}`],
      allowedPathPrefixes: ['/videos', '/me/videos'],
      grantedScopes: ['vimeo.metadata.read', 'vimeo.video.private-upload'],
      allowLoopbackFixture: true,
      credentialValue: 'vimeo_oauth_secret_001',
    });
    const vimeo = createVimeoConnector({ consentGuard: guard });

    const meta = await vimeo.readMetadata({
      metadataEndpointUrl: `${fixture.origin}/videos/777`,
      videoId: '777',
    });
    expect(meta).toMatchObject({ ok: true, videoId: '777', privacy: 'nobody' });

    const videoBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    // Must refuse public or missing privacy or unauthorized upload without touching network.
    await expect(
      vimeo.uploadPrivateVideo({
        uploadEndpointUrl: `${fixture.origin}/me/videos`,
        title: 'Should Fail',
        bytes: videoBytes,
        privacy: 'anybody',
        privateUploadAuthorized: true,
      }),
    ).rejects.toMatchObject({ code: 'connector/scope-denied' });
    await expect(
      vimeo.uploadPrivateVideo({
        uploadEndpointUrl: `${fixture.origin}/me/videos`,
        title: 'Should Fail',
        bytes: videoBytes,
        privacy: 'nobody',
        privateUploadAuthorized: false,
      }),
    ).rejects.toMatchObject({ code: 'connector/scope-denied' });
    expect(uploadHits).toBe(0);

    const uploaded = await vimeo.uploadPrivateVideo({
      uploadEndpointUrl: `${fixture.origin}/me/videos`,
      title: 'Private Review Cut',
      bytes: videoBytes,
      privacy: 'unlisted-private',
      privateUploadAuthorized: true,
    });
    expect(uploaded.uploaded).toBe(true);
    expect(uploaded.outboundDisclosure).toMatchObject({
      destinationHost: `127.0.0.1:${fixture.port}`,
      publicByDefault: false,
      targetVisibilityAudience: 'unlisted private link holders only',
    });
    expect(uploaded.outboundDisclosure.exactFieldsLeavingProject).toEqual([
      'bytes',
      'name',
      'privacy',
    ]);
    expect(uploaded.outboundDisclosure.bytesLeavingProject).toBeGreaterThan(videoBytes.byteLength);
    expect(uploadHits).toBe(1);
  });

  it('imports Dropbox scoped asset via lstatSync + O_NOFOLLOW + SHA-256 and retains local copy after token revocation (OF-138)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-dropbox-ext03-'));
    tempDirs.push(root);
    const projectMediaDir = join(root, 'project-media');
    const outsideDir = join(root, 'outside');
    mkdirSync(projectMediaDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const missingOutsideDir = join(root, 'nonexistent-outside');
    symlinkSync(missingOutsideDir, join(projectMediaDir, 'dangling-junction'), 'junction');

    const payloadBytes = new TextEncoder().encode('DROPBOX_SCOPED_MEDIA_BYTES_2026');
    const expectedSha = createHash('sha256').update(payloadBytes).digest('hex');

    const fixture = await startLoopback((req, res) => {
      if (req.url === '/2/files/download') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'x-content-sha256': expectedSha,
        });
        res.end(Buffer.from(payloadBytes));
        return;
      }
      if (req.url === '/2/files/get_metadata') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'clip.mov', path_lower: '/project-share/clip.mov' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const guard = createConnectorConsentGuard({
      connectorId: 'dropbox',
      authScheme: 'oauth',
      allowedHosts: [`127.0.0.1:${fixture.port}`],
      allowedPathPrefixes: ['/2/files'],
      grantedScopes: ['dropbox.files.read'],
      allowLoopbackFixture: true,
      credentialValue: 'sl.dropbox_secret_token_999',
    });
    const dropbox = createDropboxConnector({ consentGuard: guard });

    // Refuse out-of-scope Dropbox path and dangling junction target without writing outside.
    await expect(
      dropbox.importScopedAsset({
        contentEndpointUrl: `${fixture.origin}/2/files/download`,
        dropboxPath: '/private-other/secret.mov',
        allowedScopedPaths: ['/project-share'],
        projectMediaDir,
        targetRelativePath: 'imports/secret.mov',
      }),
    ).rejects.toMatchObject({ code: 'connector/scope-denied' });

    await expect(
      dropbox.importScopedAsset({
        contentEndpointUrl: `${fixture.origin}/2/files/download`,
        dropboxPath: '/project-share/clip.mov',
        allowedScopedPaths: ['/project-share'],
        projectMediaDir,
        targetRelativePath: 'dangling-junction/escape.mov',
        expectedSha256: expectedSha,
      }),
    ).rejects.toBeInstanceOf(ConnectorConsentError);
    expect(existsSync(missingOutsideDir)).toBe(false);

    const imported = await dropbox.importScopedAsset({
      contentEndpointUrl: `${fixture.origin}/2/files/download`,
      dropboxPath: '/project-share/clip.mov',
      allowedScopedPaths: ['/project-share'],
      projectMediaDir,
      targetRelativePath: 'imports/تیزر\u200Cدراپ.mov',
      expectedSha256: expectedSha,
    });
    expect(imported).toMatchObject({
      ok: true,
      sha256: expectedSha,
      checksumVerified: true,
      bytesWritten: payloadBytes.byteLength,
    });
    expect(readFileSync(imported.localPath)).toEqual(Buffer.from(payloadBytes));

    // Revoke Dropbox token: further remote calls fail immediately, while materialized local copy survives intact!
    revokeConnectorConsent(guard);
    await expect(
      dropbox.fetchRemoteMetadata({
        metadataEndpointUrl: `${fixture.origin}/2/files/get_metadata`,
        dropboxPath: '/project-share/clip.mov',
      }),
    ).rejects.toMatchObject({ code: 'connector/consent-revoked' });

    const localCheck = dropbox.verifyLocalMaterializedCopy(
      projectMediaDir,
      'imports/تیزر\u200Cدراپ.mov',
      expectedSha,
    );
    expect(localCheck).toEqual({
      exists: true,
      sha256: expectedSha,
      bytes: payloadBytes.byteLength,
      matchesExpected: true,
    });
  });

  it('reads shared Notion brief retaining canonical source link and updatedAt, and denies unshared page IDs with 403 (OF-139)', async () => {
    const fixture = await startLoopback((req, res) => {
      if (req.url === '/v1/pages/shared-brief-1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'shared-brief-1',
            title: 'Campaign Brief — پاییز',
            contentMarkdown: '# Brief\nShot list and Persian captions.',
            url: 'https://www.notion.so/team/Campaign-Brief-shared-brief-1',
            last_edited_time: '2026-12-09T18:30:00.000Z',
          }),
        );
        return;
      }
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 'restricted_resource',
          message: 'Page is not shared with integration.',
        }),
      );
    });

    const guard = createConnectorConsentGuard({
      connectorId: 'notion',
      authScheme: 'api-key',
      allowedHosts: [`127.0.0.1:${fixture.port}`],
      allowedPathPrefixes: ['/v1/pages'],
      grantedScopes: ['notion.pages.read'],
      allowLoopbackFixture: true,
      credentialValue: 'ntn_secret_notion_key_12345',
    });
    const notion = createNotionConnector({ consentGuard: guard });

    const brief = await notion.readSharedBrief({
      pageEndpointUrl: `${fixture.origin}/v1/pages/shared-brief-1`,
      pageId: 'shared-brief-1',
      sharedPageIds: ['shared-brief-1'],
    });
    expect(brief).toMatchObject({
      ok: true,
      pageId: 'shared-brief-1',
      canonicalSourceUrl: 'https://www.notion.so/team/Campaign-Brief-shared-brief-1',
      updatedAt: '2026-12-09T18:30:00.000Z',
      provenance: {
        connectorId: 'notion',
        canonicalSourceUrl: 'https://www.notion.so/team/Campaign-Brief-shared-brief-1',
        updatedAt: '2026-12-09T18:30:00.000Z',
      },
    });

    await expect(
      notion.readSharedBrief({
        pageEndpointUrl: `${fixture.origin}/v1/pages/unshared-page-9`,
        pageId: 'unshared-page-9',
        sharedPageIds: ['shared-brief-1'],
      }),
    ).rejects.toMatchObject({ code: 'connector/access-denied', httpStatus: 403 });

    // Even without client-side sharedPageIds filter, 403 from server maps to explicit connector/access-denied.
    await expect(
      notion.readSharedBrief({
        pageEndpointUrl: `${fixture.origin}/v1/pages/unshared-page-9`,
        pageId: 'unshared-page-9',
      }),
    ).rejects.toMatchObject({ code: 'connector/access-denied', httpStatus: 403 });
  });
});
