import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createConnectorConsentGuard,
  hashPluginPackage,
  planLocalAutomation,
  ReviewedCatalog,
  scanWatchFolderAndIngest,
  signPluginPackage,
  StaticCatalogAuthorization,
  triggerPostExportAutomation,
} from './index.js';
import type { PluginManifestV1 } from './index.js';
import { streamCopyConfinedFile } from './local-automation-node.js';
describe('reviewed catalog', () => {
  it('admits only verified publishers and immutable signed releases, then revokes them', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const manifest: PluginManifestV1 = {
      manifestVersion: 1,
      id: 'example.panel',
      name: 'Panel',
      version: '1.0.0',
      publisher: 'Example',
      joyApi: '>=1.0.0 <2.0.0',
      contributes: { panels: ['example.panel'] },
      permissions: [],
    };
    const files = { 'plugin.json': Buffer.from(JSON.stringify(manifest)) };
    const signature = signPluginPackage(
      files,
      'key',
      privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    );
    expect(signature.packageSha256).toBe(hashPluginPackage(files));
    const trust = { keys: { key: publicKey.export({ type: 'spki', format: 'pem' }).toString() } };
    const authorization = new StaticCatalogAuthorization({
      admin: ['publisher.register'],
      example: ['release.submit'],
      reviewer: ['release.review', 'release.revoke'],
    });
    const catalog = new ReviewedCatalog(trust, authorization);
    expect(
      catalog.registerPublisher('example', {
        id: 'unverified',
        displayName: 'Unverified',
        verified: false,
        signingKeyIds: ['key'],
      }),
    ).toBe(false);
    expect(
      catalog.registerPublisher('admin', {
        id: 'example',
        displayName: 'Example',
        verified: true,
        signingKeyIds: ['key'],
      }),
    ).toBe(true);
    expect(
      catalog.registerPublisher('admin', {
        id: 'example',
        displayName: 'Changed',
        verified: true,
        signingKeyIds: ['key'],
      }),
    ).toBe(false);
    expect(catalog.submit('unverified', 'example', { manifest, files, signature })).toBeUndefined();
    const release = catalog.submit('example', 'example', { manifest, files, signature })!;
    expect(release).toMatchObject({
      state: 'pending',
      permissions: [],
      compatibility: '>=1.0.0 <2.0.0',
    });
    expect(catalog.submit('example', 'example', { manifest, files, signature })).toBeUndefined();
    expect(catalog.list(true)).toEqual([]);
    expect(
      catalog.review('example', 'example', manifest.id, manifest.version, true),
    ).toBeUndefined();
    expect(
      catalog.review('reviewer', 'example', manifest.id, manifest.version, true),
    ).toMatchObject({ state: 'approved', reviewerId: 'reviewer' });
    expect(catalog.list(true)).toHaveLength(1);
    expect(
      catalog.revoke(
        'reviewer',
        'example',
        manifest.id,
        manifest.version,
        'security incident',
        true,
      ),
    ).toMatchObject({ state: 'quarantined' });
    expect(catalog.audit().some((entry) => entry.actorId === 'unverified' && !entry.allowed)).toBe(
      true,
    );
    const reopened = new ReviewedCatalog(trust, authorization, catalog.snapshot());
    expect(reopened.list()).toEqual([
      { ...catalog.list()[0], state: 'unverified', unverifiedOriginalState: 'quarantined' },
    ]);
    expect(reopened.audit()).toEqual(catalog.audit());
  });

  it('retains snapshot metadata without treating approved or pending releases as verified', () => {
    const authorization = new StaticCatalogAuthorization({ reviewer: ['release.review'] });
    const release = {
      publisherId: 'example',
      pluginId: 'example.panel',
      version: '1.0.0',
      packageSha256: 'legacy-digest',
      compatibility: '*',
      permissions: [],
      state: 'approved' as const,
      reviewerId: 'reviewer',
    };
    const snapshot = {
      publishers: [
        { id: 'example', displayName: 'Example', verified: true, signingKeyIds: ['key'] },
      ],
      releases: [release, { ...release, version: '2.0.0', state: 'pending' as const }],
      audit: [],
    };
    const original = structuredClone(snapshot);
    const catalog = new ReviewedCatalog({ keys: {} }, authorization, snapshot);
    expect(catalog.list(true)).toEqual([]);
    expect(catalog.list().map((item) => item.state)).toEqual(['unverified', 'unverified']);
    expect(catalog.review('reviewer', 'example', 'example.panel', '2.0.0', true)).toBeUndefined();
    expect(catalog.snapshot().releases).toEqual(
      original.releases.map((item) => ({
        ...item,
        state: 'unverified',
        unverifiedOriginalState: item.state,
      })),
    );
    expect(snapshot).toEqual(original);
    const reopened = new ReviewedCatalog({ keys: {} }, authorization, catalog.snapshot());
    expect(reopened.list(true)).toEqual([]);
    expect(reopened.snapshot().releases).toEqual(catalog.snapshot().releases);
  });

  it('plans project watch-folder ingest in dry-run mode and refuses traversal paths', () => {
    const config = { projectId: 'project-a', enabled: true, watchFolder: 'media/inbox' };
    expect(
      planLocalAutomation(config, { type: 'watch-file', relativePath: 'camera/clip.mp4' }),
    ).toEqual({
      mode: 'dry-run',
      execution: 'not-performed',
      projectId: 'project-a',
      operations: [{ type: 'ingest-candidate', sourcePath: 'media/inbox/camera/clip.mp4' }],
    });
    expect(
      planLocalAutomation(config, { type: 'watch-file', relativePath: '../outside.mp4' })
        .operations,
    ).toEqual([]);
    expect(
      planLocalAutomation(config, { type: 'watch-file', relativePath: 'C:\\outside.mp4' })
        .operations,
    ).toEqual([]);
    expect(
      planLocalAutomation(
        { ...config, enabled: false },
        { type: 'watch-file', relativePath: 'clip.mp4' },
      ).operations,
    ).toEqual([]);
  });

  it('describes post-export targets without invoking scripts or webhooks', () => {
    expect(
      planLocalAutomation(
        {
          projectId: 'project-b',
          enabled: true,
          postExportTargets: [
            { id: 'notify-1', kind: 'webhook' },
            { id: 'script-1', kind: 'script' },
          ],
        },
        { type: 'post-export', exportId: 'export-42' },
      ),
    ).toEqual({
      mode: 'dry-run',
      execution: 'not-performed',
      projectId: 'project-b',
      operations: [
        { type: 'notify-target', targetId: 'notify-1', kind: 'webhook', exportId: 'export-42' },
        { type: 'notify-target', targetId: 'script-1', kind: 'script', exportId: 'export-42' },
      ],
    });
  });
});

describe('EXT-03-T3 watch-folder auto-ingest and post-export webhook/script automation', () => {
  const tempDirs: string[] = [];
  const servers: Array<ReturnType<typeof createServer>> = [];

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

  it('auto-ingests confined watch-folder media with SHA-256 deduplication and rejects symlinks/unsupported/oversized files', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-watch-ext03-'));
    tempDirs.push(root);
    const watchDir = join(root, 'watch');
    const mediaDir = join(root, 'project-media');
    const outsideDir = join(root, 'outside');
    mkdirSync(join(watchDir, 'camera'), { recursive: true });
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const clipBytes = Buffer.from('ORIGINAL_CAMERA_CLIP_BYTES');
    const clipSha = createHash('sha256').update(clipBytes).digest('hex');
    writeFileSync(join(watchDir, 'camera', 'clip-1.mp4'), clipBytes);
    writeFileSync(join(watchDir, 'camera', 'duplicate-copy.mp4'), clipBytes); // Same SHA-256 -> deduplicated!
    writeFileSync(join(watchDir, 'bad-tool.exe'), Buffer.from('MZ_UNSUPPORTED'));
    writeFileSync(join(watchDir, 'huge.wav'), Buffer.alloc(4096, 7));
    writeFileSync(join(outsideDir, 'outside.mp4'), Buffer.from('OUTSIDE_SECRET'));
    symlinkSync(outsideDir, join(watchDir, 'escape-junction'), 'junction');

    // Dry-run reports candidate without creating any file in project-media.
    const dry = scanWatchFolderAndIngest({
      projectId: 'proj-watch',
      enabled: true,
      dryRun: true,
      watchFolderDir: watchDir,
      projectMediaDir: mediaDir,
      maxFileBytes: 1024,
    });
    expect(dry.mode).toBe('dry-run');
    expect(dry.filesWritten).toBe(0);
    expect(dry.ingested).toHaveLength(1);
    expect(dry.deduplicated).toHaveLength(1);
    expect(dry.rejected.map((r) => r.code).sort()).toEqual([
      'automation/file-too-large',
      'automation/symlink-denied',
      'automation/unsupported-file-type',
    ]);
    expect(readdirSync(mediaDir)).toEqual([]);

    // Live ingest copies clip-1.mp4, deduplicates duplicate-copy.mp4, and rejects symlink/exe/oversized.
    const first = scanWatchFolderAndIngest({
      projectId: 'proj-watch',
      enabled: true,
      watchFolderDir: watchDir,
      projectMediaDir: mediaDir,
      maxFileBytes: 1024,
    });
    expect(first.mode).toBe('live');
    expect(first.filesWritten).toBe(1);
    expect(first.ingested[0]).toMatchObject({
      sourceRelativePath: 'camera/clip-1.mp4',
      destinationRelativePath: 'camera/clip-1.mp4',
      sha256: clipSha,
      status: 'ingested',
    });
    expect(first.deduplicated).toHaveLength(1);
    expect(readFileSync(join(mediaDir, 'camera', 'clip-1.mp4'))).toEqual(clipBytes);

    // Repeated scan deduplicates against existing project-owned file without re-importing or overwriting.
    const second = scanWatchFolderAndIngest({
      projectId: 'proj-watch',
      enabled: true,
      watchFolderDir: watchDir,
      projectMediaDir: mediaDir,
      maxFileBytes: 1024,
    });
    expect(second.filesWritten).toBe(0);
    expect(second.ingested).toEqual([]);
    expect(second.deduplicated).toHaveLength(2);

    // Different bytes with colliding name never overwrite existing project-owned original.
    const updatedWatchClip = Buffer.from('DIFFERENT_BYTES_SAME_NAME');
    writeFileSync(join(watchDir, 'camera', 'clip-1.mp4'), updatedWatchClip);
    const third = scanWatchFolderAndIngest({
      projectId: 'proj-watch',
      enabled: true,
      watchFolderDir: watchDir,
      projectMediaDir: mediaDir,
      maxFileBytes: 1024,
    });
    expect(third.filesWritten).toBe(1);
    expect(third.ingested[0]?.destinationRelativePath).not.toBe('camera/clip-1.mp4');
    expect(readFileSync(join(mediaDir, 'camera', 'clip-1.mp4'))).toEqual(clipBytes);
    expect(readFileSync(join(mediaDir, third.ingested[0]!.destinationRelativePath))).toEqual(
      updatedWatchClip,
    );
  });

  it('supports zero-egress dry-run and live endpoint-consented webhook + shell:false script execution', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-postexport-ext03-'));
    tempDirs.push(root);
    const scriptDir = join(root, 'scripts');
    mkdirSync(scriptDir, { recursive: true });
    const markerFile = join(root, 'spawned-marker.txt');
    const scriptPath = join(scriptDir, 'notify.mjs');
    writeFileSync(
      scriptPath,
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify(process.argv.slice(2)), 'utf8');`,
        "console.log('processed token=' + (process.argv[3] ?? ''));",
      ].join('\n'),
      'utf8',
    );

    let webhookHits = 0;
    let verifiedHmac = false;
    const hmacSecret = 'whsec_super_secret_hmac_key_2026';
    const fixture = await startLoopback((req, res, body) => {
      if (req.url === '/hooks/export') {
        webhookHits += 1;
        const expectedSig = 'sha256=' + createHmac('sha256', hmacSecret).update(body).digest('hex');
        verifiedHmac = req.headers['x-joy-signature'] === expectedSig;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ accepted: true, key: req.headers['idempotency-key'] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const guard = createConnectorConsentGuard({
      connectorId: 'post-export-webhook',
      authScheme: 'api-key',
      allowedHosts: [`127.0.0.1:${fixture.port}`],
      allowedPathPrefixes: ['/hooks'],
      grantedScopes: ['automation.webhook.post'],
      allowLoopbackFixture: true,
      credentialValue: 'hook_bearer_secret_987654',
    });

    const targets = [
      {
        id: 'hook-1',
        kind: 'webhook' as const,
        url: `${fixture.origin}/hooks/export`,
        consentGuard: guard,
        hmacSecret,
      },
      {
        id: 'script-1',
        kind: 'script' as const,
        executable: process.execPath,
        args: [scriptPath, '--token', 'cli_secret_value_abc', '--literal', 'a&echo_not_shell'],
        cwd: scriptDir,
        allowedExecutables: [process.execPath],
        allowedCwdRoots: [scriptDir],
        extraSecretsToRedact: ['cli_secret_value_abc'],
      },
    ];

    // Dry-run must make 0 network requests and 0 process spawns, while returning redacted plan.
    const dry = await triggerPostExportAutomation({
      projectId: 'proj-exp',
      exportId: 'exp-101',
      enabled: true,
      dryRun: true,
      exportMetadata: { format: 'mp4', title: 'تیزر\u200Cنهایی' },
      targets,
    });
    expect(dry.mode).toBe('dry-run');
    expect(dry.executed).toBe(false);
    expect(dry.networkRequestsSent).toBe(0);
    expect(dry.processesSpawned).toBe(0);
    expect(webhookHits).toBe(0);
    expect(existsSync(markerFile)).toBe(false);
    expect(JSON.stringify(dry)).not.toContain(hmacSecret);
    expect(JSON.stringify(dry)).not.toContain('cli_secret_value_abc');
    expect(dry.results[0]).toMatchObject({
      kind: 'webhook',
      executed: false,
      ok: true,
      headers: expect.objectContaining({ 'x-joy-signature': '***REDACTED***' }),
    });
    expect(dry.results[1]).toMatchObject({
      kind: 'script',
      executed: false,
      ok: true,
      shell: false,
    });

    // Live execution delivers signed loopback webhook and runs shell:false script with redacted receipt.
    const live = await triggerPostExportAutomation({
      projectId: 'proj-exp',
      exportId: 'exp-101',
      enabled: true,
      dryRun: false,
      exportMetadata: { format: 'mp4', title: 'تیزر\u200Cنهایی' },
      targets,
    });
    expect(live.mode).toBe('live');
    expect(live.executed).toBe(true);
    expect(live.networkRequestsSent).toBe(1);
    expect(live.processesSpawned).toBe(1);
    expect(webhookHits).toBe(1);
    expect(verifiedHmac).toBe(true);
    expect(existsSync(markerFile)).toBe(true);
    expect(JSON.parse(readFileSync(markerFile, 'utf8'))).toEqual([
      '--token',
      'cli_secret_value_abc',
      '--literal',
      'a&echo_not_shell',
    ]);
    expect(JSON.stringify(live)).not.toContain(hmacSecret);
    expect(JSON.stringify(live)).not.toContain('cli_secret_value_abc');
    expect(live.results[1]).toMatchObject({
      kind: 'script',
      executed: true,
      ok: true,
      shell: false,
      exitCode: 0,
    });

    // Unallowed webhook host refuses before network egress.
    const blocked = await triggerPostExportAutomation({
      projectId: 'proj-exp',
      exportId: 'exp-102',
      enabled: true,
      dryRun: false,
      targets: [
        {
          id: 'bad-hook',
          kind: 'webhook',
          url: 'https://evil.example.com/hooks/export',
          consentGuard: guard,
        },
      ],
    });
    expect(blocked.networkRequestsSent).toBe(0);
    expect(blocked.results[0]).toMatchObject({ kind: 'webhook', ok: false, executed: false });

    // Negative script confinement checks: omitted allowlists, unallowlisted exe, junction/symlink exe, traversal, unconfined cwd.
    const symlinkExeDir = join(root, 'exe-junction');
    symlinkSync(dirname(process.execPath), symlinkExeDir, 'junction');
    const symlinkedExePath = join(symlinkExeDir, 'node.exe');
    const negativeScripts = [
      {
        id: 'missing-allowlist',
        kind: 'script' as const,
        executable: process.execPath,
        args: [scriptPath],
      },
      {
        id: 'empty-allowlist',
        kind: 'script' as const,
        executable: process.execPath,
        args: [scriptPath],
        allowedExecutables: [] as const,
      },
      {
        id: 'unallowlisted-exe',
        kind: 'script' as const,
        executable: process.execPath,
        args: [scriptPath],
        allowedExecutables: [scriptPath],
      },
      {
        id: 'junction-exe',
        kind: 'script' as const,
        executable: symlinkedExePath,
        args: [scriptPath],
        allowedExecutableRoots: [root],
      },
      {
        id: 'traversal-exe',
        kind: 'script' as const,
        executable: `${dirname(process.execPath)}\\..\\${basename(dirname(process.execPath))}\\${basename(process.execPath)}`,
        args: [],
        allowedExecutableRoots: [dirname(dirname(process.execPath))],
      },
      {
        id: 'cwd-without-roots',
        kind: 'script' as const,
        executable: process.execPath,
        args: [scriptPath],
        allowedExecutables: [process.execPath],
        cwd: scriptDir,
      },
      {
        id: 'cwd-outside-roots',
        kind: 'script' as const,
        executable: process.execPath,
        args: [scriptPath],
        allowedExecutables: [process.execPath],
        cwd: root,
        allowedCwdRoots: [scriptDir],
      },
    ];
    for (const badTarget of negativeScripts) {
      const res = await triggerPostExportAutomation({
        projectId: 'proj-exp',
        exportId: 'exp-neg',
        enabled: true,
        dryRun: false,
        targets: [badTarget],
      });
      expect(res.processesSpawned, badTarget.id).toBe(0);
      expect(res.results[0], badTarget.id).toMatchObject({
        kind: 'script',
        ok: false,
        executed: false,
      });
    }
  });

  it('closes source/dest FDs and unlinks unverified partial destination on copy/digest error', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-streamcopy-cleanup-'));
    tempDirs.push(root);
    const srcPath = join(root, 'source.mp4');
    const destDir = join(root, 'dest');
    mkdirSync(destDir, { recursive: true });
    writeFileSync(srcPath, Buffer.from('PARTIAL_COPY_TEST_BYTES'));

    // Mismatched expected SHA-256 must close both FDs and remove partial dest file.
    expect(() => streamCopyConfinedFile(srcPath, destDir, 'failed.mp4', '0'.repeat(64))).toThrow(
      /SHA-256 mismatch/,
    );
    expect(existsSync(join(destDir, 'failed.mp4'))).toBe(false);

    // Existing destination causes openSync(O_EXCL) to fail; srcFd must still be closed without deleting existing file.
    writeFileSync(join(destDir, 'existing.mp4'), Buffer.from('KEEP_ME'));
    expect(() => streamCopyConfinedFile(srcPath, destDir, 'existing.mp4', '0'.repeat(64))).toThrow(
      /Refusing overwrite|EEXIST/,
    );
    expect(readFileSync(join(destDir, 'existing.mp4'), 'utf8')).toBe('KEEP_ME');

    // Unlink source immediately on Windows — succeeds only if srcFd was not leaked.
    unlinkSync(srcPath);
    expect(existsSync(srcPath)).toBe(false);
  });
});
